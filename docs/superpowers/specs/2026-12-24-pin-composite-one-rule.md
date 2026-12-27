# Pin composite: one rule for section 8 and the chart, and tighter pin write-up guidance

**Goal:** make section 8's printed "Composite (conc-gated)" and Plot 3's composite bar the same strategy, show on how many days it switched to 1DTE, and close the four slips the 2026-12-24 pin write-ups made.

**Status:** APPROVED by the owner 2026-12-24 ~18:35 CT ("Approve (Recommended)"), after one review (spec-reviewer, opus, ~18:05 CT) whose blocker and should-fix findings are settled in this text. Q1 and Q3 answered below. Follows the owner's "Keep, spec the fix (Recommended)" (2026-12-24, about 17:45 CT) on `2026-12-23-pin-drop-close-readings.md` (its "As run", step 5 and "Found"). Today's three pin write-ups stay live until Phase 2 re-runs them.

**Phase 1 LIVE 2026-12-24** (pushed `c90641acd..fa4dcb149` at ~22:58 CT, Vercel ~23:21 CT; final-review fixes live 12-25 ~01:53 CT through `efd306389`). **Phase 2 RUN 2026-12-25 05:07–15:10 CT** (see "As run"). **`pin_settlement` sign fix LIVE 2026-12-25 ~16:48 CT** (`d92426116`), and that write-up re-ran 16:51–16:57 CT.

## Owner decisions

- **Q1, 2026-12-24 ~18:15 CT: "40% (Recommended)".** `COMPOSITE_CONC_THRESHOLD = 0.40` for section 8 and Plot 3.
- **Q3, same time: "Yes, print it (Recommended)".** D4's three gap lines go in Task 1.

## Background

**Two strategies under one label** (`ml/src/pin_analysis.py`):

- `backtest_composite_strategy` (section 8) sweeps nine thresholds, 0.40 to 0.85, over the days `shared_dte_days` returns. `best_thresh` starts at 0.0 and `best_avg` at the always-0DTE average. A sweep row replaces them only when its average is lower. The strategy detail, summary, confidence tiers and takeaway then run at `best_thresh`.
- On 12-24 no row beat always-0DTE: every row averaged 10.3 or 10.4 pts against 10.2. So `best_thresh` stayed 0.0 and the run printed "Best threshold: 0%". `conc < 0.0` is never true, so the "Composite (conc-gated)" summary row is always-0DTE under another name: 10.2 pts, 64% within ±10, "Beat baseline on 0/125 days".
- Plot 3 in `generate_plots` hard-codes `if conc < 0.65:`. Its comment reads "use 0.65 as a reasonable default; the exact best threshold was computed in backtest but we use a sensible middle value here". At 0.65 the sweep row switches on 92% of days, and the bar reads 10.4 pts and 62%.
- Both read the same 125 days. Each takes `shared_dte_days` and skips a day whose 0DTE or 1DTE profile is empty (the 12-24 chart prints n=125, and section 8 says "0/125 days").
- Nothing on the chart or in the printed output says the two use different thresholds. The `pin_composite` write-up sees the chart and not section 8. It guessed that a "large majority" of days switched, because the composite bar matched always-1DTE.
- 0.65 came into Plot 3 in `a8cd902ca` (2026-04-03 17:27 CT). That commit also put a 40% rule into the analyze prompt's pin-risk block (`api/_lib/analyze-prompts.ts`): "When 0DTE gamma concentration (top-3 strike share) drops below 40%, switching to 1DTE prox-centroid improves accuracy by ~1 pt avg … only triggers on ~12% of days". The first section 8 day in the 12-24 log is 2026-04-06, so both values were set before all 125 days. The sweep's winner, when there is one, is picked on the same days it is scored on.
- On 12-24, 0.65 switched on 92% of days, so that "composite" is nearly always-1DTE: its bar matches always-1DTE at 10.4 pts and 62%. 0.40 switched on 23% and averaged 10.3.

**The write-up slips** (all four from the parent spec's "As run", step 5):

1. `pin_composite` inferred a share of days from equal bar heights. `PIN_READING_NOTE` rule (a) forbids inferring a share from an average, but doesn't name two values that print the same.
2. `pin_composite` described `hl_estimate` as the centroid's median miss minus the price's. `PIN_READING_NOTE` names `hl_estimate` without defining it. The parent spec's D7a defines it as the median of the pairwise Walsh averages of the per-day differences.
3. `pin_composite` said to keep anchoring on the 0DTE prox centroid. `pin_settlement` said to treat the 2:30 PM CT price as the primary anchor. The verdict was `no_better`, and D7a's wording for that is "centering on the price alone does as well here". Neither write-up's advice follows from it.
4. `pin_time_decay` called the last step (11.9 to 10.1 pts, T-1hr to T-30min) "real". No test checks a step between two checkpoints.

**Why the composite can barely move (hypothesis, unchecked).** On most days the 0DTE and 1DTE prox centroids may sit close to each other and to the snapshot price.

- `compute_gamma_profile` weights each strike by |gamma| / d². Here d is the strike's distance from the snapshot price, clipped at 1 pt. SPXW strikes are 5 pts apart, so the two strikes either side of the price carry most of the weight unless a farther strike holds much more gamma.
- On 12-24, all 125 section 8 days fell in the HIGH tier, where the 0DTE and 1DTE centroids are within 10 pts of each other. The nine sweep rows differ by at most 0.1 pts. The centroid's paired mean miss differs from the price's by −0.09 pts (`prox_centroid_vs_snapshot_price.mean_diff`).
- If this holds, the composite switches between two numbers that are both close to the price, so no threshold can do much. D4 prints a check over section 8's own days (Q3).

## Decisions

- **D1. One rule: a fixed threshold.**
  - A module constant in `pin_analysis.py`, `COMPOSITE_CONC_THRESHOLD`, set to the value Q1 settles (**default 0.40**), is the only threshold section 8's strategy detail, summary, tiers and takeaway use, and the only one Plot 3 uses. The `0.65` literal in Plot 3 and its comment go.
  - Why fixed, and not the sweep's best: the best of nine is picked on the days it is scored on, so it flatters the composite. And when no row beats always-0DTE, the sweep's best is not a rule at all.
  - Why 0.40 by default: it is the rule the analyze prompt gives the trader today, so the study tests the rule in use. Like 0.65, it was set before all 125 days. 0.65 has no recorded basis ("a sensible middle value"), and on 12-24 it switched on 92% of days, which makes the composite nearly always-1DTE.
  - The sweep table still prints, unchanged apart from its header line, which says the rows are in-sample: "Strategy: if 0 DTE conc < threshold, use 1 DTE; else 0 DTE (in-sample: scored on the same days)".
  - The "Best threshold" line becomes one of two lines:
    - when a row beat always-0DTE: `Lowest in-sample average: {t:.0%} (avg {a:.1f} pts), picked on these same days`;
    - otherwise: `No threshold beat always 0 DTE on these days.`
    The ◀ marker stays.
  - The detail header reads `Strategy detail (fixed threshold = {COMPOSITE_CONC_THRESHOLD:.0%})`.
  - Both takeaway branches that name a rule print the constant where they print `best_thresh` today: the `improvement > 0.5` branch's "Rule: if 0 DTE concentration < …" line and the `improvement > 0` branch's "Tentative rule: switch to 1 DTE when 0 DTE conc < …" line. `improvement` is measured at the constant, so its rule line must name the constant. The `else` branch and the D7d anchor line are unchanged.
  - After D1, nothing outside the sweep reads `best_thresh` or `best_avg`.
- **D2. The switch count shows in both places.**
  - Section 8 prints this line right after the strategy summary table: `Composite switched to 1 DTE on {k} of {n} days ({k/n:.0%}).`
  - Plot 3's composite bar gets a third line in its inside label: `+/-10: {w10:.0%}`, `n={n_days}`, `1DTE: {k} of {n_days}`. The other two bars keep two lines.
  - k is the number of days with `conc < COMPOSITE_CONC_THRESHOLD`, over the days the bar covers.
  - Nothing new is stored in `findings.json` (Q2).
- **D3. One figure, two places.** Section 8 and Plot 3 read the same days with the same threshold, so the summary's composite average, its ±10 rate and its k must equal the bar's. A test pins this on synthetic data.
- **D4. A printed check of the hypothesis, if the owner says yes to Q3.**
  - Section 8 prints three lines at the end of its "Baselines" subsection, over its own days (those in `day_profiles`), headed `Centroid gaps (pts), median / 90th percentile / max:`. Each line is one gap, measured per day:
    - `0 DTE centroid to price: {m} / {p90} / {mx}`, the gap |c0 − price|;
    - `1 DTE centroid to price: …`, the gap |c1 − price|;
    - `0 DTE to 1 DTE centroid: …`, the gap |c0 − c1|.
  - c0 and c1 are the `prox_centroid`s section 8 already computes. The price is the 0DTE snapshot's `price`, the value `compute_gamma_profile` measures distance from. All figures print to 1 decimal.
  - A day with no 0DTE snapshot price is left out of the two price lines. When that leaves them fewer days than the third line, each price line ends with its own `(n={n})`.
  - It is print only. It is not stored, and no guidance reads it.
- **D5. Write-up guidance** (`api/_lib/plot-analysis-prompts.ts`):
  - **`SRC_PIN_COMPOSITE`** copies the new code: the constant and its value in the rule comment, and the composite bar's third label line. (Task 1, with the drift tests; see Phase 1.)
  - **The `pin_composite` description** gives the constant's value in place of "65%". It says the composite bar's inside label also prints `1DTE: k of n`, the number of days the rule switched to 1DTE, and that the threshold is fixed in the code, not picked as the best of several thresholds.
  - **Item (1) of the `pin_composite` guidance:**
    - "a higher threshold than the 0.65 drawn here" names the constant's value;
    - it drops "neither the chart nor anything stored says on how many days the rule switched to 1DTE, so give no count or share of days for it". In its place: quote the days switched from the composite bar's `1DTE: k of n` line, and never infer a count or share of days from bar heights, or from two bars that print the same value.
  - **`PIN_READING_NOTE`:**
    - rule (a)'s "never infer one from an average" becomes "never infer one from an average, or from two figures that print the same value";
    - the parenthetical after `mean_diff, ci95 and hl_estimate`, today "each the centroid's miss minus the price's, in pts: below 0 means the centroid was closer", becomes one that defines all three on the per-day difference: "each a figure of the per-day difference d, the centroid's miss minus the price's miss, in pts: below 0 means the centroid was closer; mean_diff is the mean of d and ci95 its interval, and hl_estimate is the Hodges–Lehmann estimate of d, the median of the averages of every pair of days' d (each day also paired with itself), not one median minus another". The test constant `DIFFERENCE_SIGN` follows it;
    - the `no_better` statement becomes: the centroid did no better than that price on these days, so centering on the price alone did as well. Do not advise keeping the centroid, or switching to the price, as the primary anchor on these figures. "did no better" still appears once per guidance, as the existing test requires.
  - **The `pin_time_decay` guidance, item (1):** no test in the data checks the change between two checkpoints. Give its size in points, and do not call it real, significant or proven.
  - **The file's header** gets a "Last synced" bullet for this spec.

## Phases

### Phase 1: code, guidance and tests, one push

Two tasks, one implementer at a time, in the `fix/pin-checkpoints-central` worktree.

- **Task 1:** `ml/src/pin_analysis.py`: D1 to D3, and D4 if Q3 is yes. Tests in `ml/tests/test_pin.py`. Goldens recaptured (`ml/tests/fixtures/pin_analysis_golden.json`, `ml/tests/capture_pin_goldens.py`), with `ml/tests/test_pin_golden.py`'s docstring updated.
  - **One coupled change, 6 files.** The gate runs `api/__tests__/plot-analysis-prompts.test.ts` whenever `pin_analysis.py` changes (`RULES` in `scripts/_lib/gate-plan.mjs`). Two of its drift tests read `pin_analysis.py` itself. The direction test ("pin_analysis.py sends a day to 1DTE when its concentration is below 0.65…") matches the `if conc < 0\.65:` literal that D1 removes. `DRAWN_LABEL_LINES` requires the literal `f"+/-10: {w10:.0%}\nn={n_days}"`, which D2 may rewrite. So Task 1 also updates those two tests to the new code and copies the new code into `SRC_PIN_COMPOSITE` in `api/_lib/plot-analysis-prompts.ts`, as the parent spec's Task 1 did for its excerpt. The direction test then checks the constant's definition and `if conc < COMPOSITE_CONC_THRESHOLD:`.
- **Task 2:** the rest of D5 in `api/_lib/plot-analysis-prompts.ts` (the description, the guidance items, `PIN_READING_NOTE`, the header), with tests in `api/__tests__/plot-analysis-prompts.test.ts`.

**Tests** (each fails before its change):

- Synthetic days on which the sweep's lowest row is a threshold other than the constant. Section 8's detail header prints the constant, and its composite summary row equals the constant's rule worked out by hand.
- Synthetic days on which no row beats always-0DTE. The run prints `No threshold beat always 0 DTE on these days.`, and the composite row still uses the constant. Today it would equal always-0DTE.
- The two takeaway branches that name a rule: synthetic days giving `improvement > 0.5`, and days giving `0 < improvement ≤ 0.5` where a different sweep row has the lowest average. Each prints the constant in its rule line, never the sweep's pick.
- The switch line, including k = 0 and k = n.
- Plot 3's composite bar label holds `1DTE: {k} of {n}`, and the other bars have no third line. Its average and k equal section 8's on the same synthetic data (D3).
- D4's three lines, if Q3 is yes, with a hand-computed median, 90th percentile and max for each, and a day with no price left out of the two price lines only.
- Task 1, TS side: the direction test and `DRAWN_LABEL_LINES` pass against the new `pin_analysis.py`, and `SRC_PIN_COMPOSITE` holds the constant and the third label line.
- Task 2: the new sentences are present; the "neither the chart nor anything stored says on how many days" test is inverted to check the `1DTE: k of n` pointer; the constants that embed the note's text (`READING_NOTE_SHARE`, `DIFFERENCE_SIGN`, `READING_NOTE_PRICE`, and `READING_NOTE` built from them) are updated to the new wording; each pin guidance keeps its order: day counts, then the reading note, then the open-interest note where it has one.

**Goldens.** Moves expected in Task 1, and nothing else:

- in section 8: the sweep header, the "Best threshold" line, the detail header and each detail row's Regime, Anchor, Dist and Better? columns, the summary's composite row, the improvement and beat lines, the tier lines (their averages move with the distances), the new switch line, D4's three lines if Q3 is yes, and the takeaway;
- Plot 3's composite bar data, unless Q1 settles on 0.65.

Conf never moves: it comes only from the 0DTE–1DTE disagreement. The always-0DTE and always-1DTE bars never move, and the goldens record no annotations. Diff old against new; anything else that moved is a defect to explain before the commit.

**Review and gate:**

- Task 1 changes what section 8 tells the owner about switching anchors. By the parent spec's Q6 precedent it gets a Strict review, and the owner sees the `pin_analysis.py` diff before the push.
- Task 2 gets a Full review.
- Gates: `npm run review`, and `make review` in `ml/`.
- `pin_analysis.py` is not one of `nightly/README.md`'s watch paths (search: `pin_analysis`), so the nightly push windows don't apply. The prompt file deploys with Vercel.

### Phase 2: the re-run (needs Phase 1 live and Vercel Ready)

**Window:** the earliest time after Phase 1 is live, as the owner asked runs to go "sooner than later". The run reads Neon, so it stays inside 05:00–18:00 CT. If a trading day has closed since 12-24, the cache needs filling first. `fill` in `ml/src/pin_0dte_cache.py` makes no UW request in 08:30–15:00 CT and never fetches the current CT date, so then the window is 05:00–08:30 or 15:00–18:00 CT, and a day that closed today joins the next run. With no day to fill, any time in 05:00–18:00 CT will do.

1. Fill the cache if the window note above says to, then run `pin_analysis --plot`. Check that:
   - section 8 prints the fixed threshold and the switch line;
   - the summary's composite row equals the Plot 3 bar;
   - D4's three lines print, if Q3 is yes.
2. Commit and push `ml/findings.json` and `ml/plots/pin_*.png`. Upload the PNGs and check them as in the parent spec's step 4.
3. Re-run the three pin write-ups. Run the check script with the parent spec's flags plus four new ones, and read every flagged sentence:
   - a count or share of days switched that is not quoted from the `1DTE: k of n` line;
   - `hl_estimate` described as a difference of medians;
   - anchor advice under `no_better`;
   - "real", "significant" or "proven" said of a step between checkpoints.
4. Record an "As run" note here and a ledger entry.

### As built (2026-12-24)

Commits: Task 1 `9743b6e88` (`pin_analysis.py`, byte-identical to the owner-approved `057a48053`), `ddb3f34ed` (goldens) and `579a00f65`; Task 2 `49150b782` and `fa4dcb149`; final-review fixes `5ee519d18` and `efd306389`. Corrections to the text above, settled in the task and final reviews:

- **Task 1 / Task 2 split:** the three phrases that state the composite's threshold (in the `pin_composite` description and item (1)) went with Task 1's code, so each commit stayed true.
- **D4:** the median and 90th percentile are `np.median` and `np.percentile(x, 90)` (numpy's default linear method). A gap line with no day to measure prints `n/a (n=0)`.
- **D5, rule (a):** a share of days may also come from "a count the chart labels ("k of n")", so the `1DTE: k of n` line is a lawful source.
- **Drift tests:** Task 2 added one pinning `pin_analysis.py`'s `mean_diff` and `hl_estimate` lines and `np.triu_indices(n)`; the DRIFT RISK header lists the seven pin drift checks.
- **`api/bwb-anchor.ts`** uses the same rule (`concentration < 0.4 && has1dte`). No test ties it to `COMPOSITE_CONC_THRESHOLD`: that couples a live trade-math constant, so it is the owner's call.
  - **Status 2026-12-25:** the owner chose "0DTE centroid only (Recommended)". "fix(api): Anchor the BWB sweet spot on the 0DTE centroid alone" drops the 0.4 switch, the 1DTE fetch and the HIGH / MEDIUM / LOW fields, which nothing on screen showed. That change is an owner read.
  - **Status 2026-12-25 ~21:00 CT:** the owner asked for a morning test first. A read-only probe found the switch moves the 5-pt BWB strike on at most 8 days of about 110 at any of 9, 10, 11 AM and 1 PM CT, counting days whose 0DTE and 1DTE prices agree. The record is `2026-12-25-pin-anchor-by-time-of-day.md`, "Outcome". The owner then approved the change ("Approve and push (Recommended)").

### As run (2026-12-25)

- **Live check (05:04 CT):** `efd306389` is in `origin/main`; its CI passed and Vercel Production finished ~01:53 CT.
- **Step 1 (05:07–05:10 CT):** the cache fill fetched 1 day (12-24, 728 contracts; 217 cached). `pin_analysis --plot` exited 0 in 140 s, peak 1.3 GB. Every check passed:
  - section 8's detail header reads "fixed threshold = 40%"; the sweep still prints, then "No threshold beat always 0 DTE on these days.";
  - the switch line reads "Composite switched to 1 DTE on 29 of 125 days (23%).";
  - the composite row (10.3 pts, 64% within ±10) equals the Plot 3 bar (10.3 pts, "+/-10: 64%", "n=125", "1DTE: 29 of 125");
  - D4: 0 DTE centroid to price 0.2 / 0.7 / 2.9 pts (median / p90 / max), 1 DTE centroid to price 0.3 / 2.4 / 9.2, 0 DTE to 1 DTE centroid 0.4 / 1.9 / 9.3.
  - No stored figure moved: `findings.json` changed only `generated_at`. 12-24 has a T-4hr snapshot only, so it joins no 2:30 PM figure.
- **Step 2 (05:17 CT):** `2f3892ff5` (findings and `pin_composite.png`; the other two charts were byte-identical), pushed `828853cee..2f3892ff5`. The upload matched at the origin and through `/api/ml/plot-image` (the composite's endpoint copy on the second read).
- **Step 3 (14:17–15:10 CT):** the write-up call waited about 9 hours before it ran, and the script refused at 14:17 CT, outside its 05:00–08:30 CT window. It was re-windowed to 14:15–17:45 CT: the 08:30–15:00 CT bar is for the UW cache fill only, and the window note above allows any time in 05:00–18:00 CT with no day to fill. `pin_settlement` and `pin_time_decay` ran at 14:25 CT; `pin_composite` failed once on malformed model JSON and passed on a single retry at 15:02 CT. All 72 flagged sentences were read:
  - `pin_composite` passes, the four new flags included. It quotes "29 of 125 days (23%)" from the 1DTE line, doesn't mention the Hodges–Lehmann figure, advises neither keeping the centroid nor switching under `no_better`, and calls the gaps between the bars untested. The 12-24 write-up's three slips are gone.
  - `pin_time_decay` passes the new flags: "No test in the data checks whether any between-checkpoint drop is statistically real". Minor slips: it names "the analysis guidance" (rule (c)); it asks for a pipeline check on the T-4hr day (145 vs 144), which is 12-24's half day; it reads "most days settle closer than the average" off the median, not a stored rate (rule (a)); and it says the two anchors "performed equivalently".
  - `pin_settlement` passes the new flags but has one factual error, verified by a read-only check: it calls the −78-pt outlier "centroid above settlement". Plot 1 draws `error = prox_pred - settlement`, and that day (12-09) had the centroid at 7180, below the 7257.4 settlement. Its "large errors skew toward anchoring too high" rests on that reversed outlier, although the other large misses (+41, +38.5, +35, +30) do lean high. The 12-24 write-up made the same sign error: the description gives the x-axis only as "signed pts from settlement". Minor slips: "the guidance notes" (rule (c)); a date range, 02-11 to 12-18, taken from `findings.dataset` rather than the chart's days; "perform equivalently"; and a conditional switch to `charm_centroid` "if it clears p<0.05 with a no-better-or-better verdict".
- **Sign fix and re-run (16:37–16:57 CT):** the owner chose "Fix now, re-run (Recommended)". `d92426116` adds one phrase to `pin_settlement`'s description, "a point left of 0 is a day the centroid sat below settlement", and the two lines that compute the plotted value to `SRC_PIN_SETTLEMENT`, with 4 tests. It was pushed at 16:37 CT; the Deploy Gate passed at 16:48 CT and Vercel Production was Ready. `pin_settlement` alone re-ran from 16:51 to 16:57 CT (HTTP 200, 372 s).
  - The sign is now right throughout: "−78 pts (centroid ~78 pts below settlement)" and "right-side extremes (centroid above settlement) reach approximately 40 pts". The "skew toward anchoring too high" claim is gone.
  - One new factual slip, verifier-CONFIRMED. The re-run calls the 19 MEDIUM days "disagreement 10–20 pts". They are Plot 1's default MEDIUM, days with no usable 1DTE snapshot: the legend reads HIGH 125, MEDIUM 19, LOW 0, and the largest 0DTE-to-1DTE gap among days with both is 9.3 pts. Building on that, it calls the absence of LOW "a data quality flag warranting pipeline investigation" and guesses that MEDIUM days "may use a 2:00 PM CT snapshot". The guidance has said MEDIUM also holds every day with no 1DTE snapshot since `1cb26ee4d` (12-24), so this is a model slip, not missing guidance.
  - Fixed 12-26 (owner picked the fix and one re-run): `6ca009e12` adds one sentence to `pin_settlement`'s item (2), saying never to describe MEDIUM by a points band alone and to give the MEDIUM split between its two rules only from a printed or stored figure (none exists). `413cbadd0` corrects `SRC_PIN_SETTLEMENT`, whose tier comment read "MEDIUM: disagreement <= 20 pts" with no no-1DTE default. That comment was the likely cause, so "not missing guidance" above is only half right. The `pin_settlement` write-up re-runs once after the deploy.
- **Items 1–4 (2026-12-27; the owner chose "Items 1–4 together (Recommended)"):**
  - **What changed:**
    - `25e5c8c9b` draws Plot 1's two bands in gray, at alpha 0.16 and 0.07. They were green and orange, the HIGH and MEDIUM point colors.
    - The same commit adds to `pin_settlement` item (4) that an empty tier means no day met its rule, not a fault.
    - It also gives the MEDIUM default as "no usable 1DTE snapshot" in the description, `SRC_PIN_SETTLEMENT` and `PIN_READING_NOTE`, and gives MEDIUM's lower bound ("above 10").
    - `8c8a9544d` corrects "darker/lighter" to "brighter/fainter". The gray is light over the dark axes face, so the higher alpha is the brighter band.
    - `e296da9b8` is the redraw (research-ledger run `20261227T202248619Z-4d135daa`). The findings are unchanged apart from `generated_at`, and `pin_time_decay` and `pin_composite` came out byte-identical.
  - **The 7.3-pt figure:** the suspected mislabel was not one. The stored median miss is 7.3 pts for both the prox centroid and the 2:30 PM price.
  - **Shipped:** pushed `86e260e42..e296da9b8`; Vercel production `dpl_Ap52y8FKun1bS6gsZwPchGLDVsjE`. The PNG was uploaded and its SHA-256 checked both ways. `pin_settlement` re-ran 14:40–14:46 CT (HTTP 200, 350 s).
  - **The re-run** reads the empty LOW tier as "consistent with the data, not a pipeline gap", and gives MEDIUM by both rules. Its new slips are left for the owner:
    - It says to "pull the date from the scatter's annotations", but the chart has none.
    - It asks for a pipeline check because `charm_centroid` and `prox_centroid` share avg_distance 10.1. Their stored within_10 (0.639 vs 0.632) and medians (7.1 vs 7.3) differ.
    - It says the 74 left-out days lacked "the 2:30 or 2:00 PM CT" snapshot, but the stored rates use 2:30 alone.

## Data dependencies

- **Read:** `strike_exposures` and `outcomes` (Neon, read-only), and the `ml/data/pin_0dte` cache.
- **Written in Phase 2:** the `ml_findings` `pin_analysis` row, which `save_section_findings` writes on every run; `ml/findings.json` and `ml/plots/pin_*.png` in git; the plot images, through the existing upload; and the three `pin_*` write-up rows.
- No new findings key, migration, env var or API.

## Constants

- `COMPOSITE_CONC_THRESHOLD`: the value Q1 settles, **0.40** by default.
- The sweep's nine thresholds are unchanged: 0.40, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85.

## Open questions (defaults in bold)

- **Q1 (owner).** Which rule do both composites share?
  - **A fixed 0.40 (D1).** It is the analyze prompt's rule, so the study tests the rule in use. On 12-24 it switched on 23% of days and averaged 10.3 pts.
  - A fixed 0.65, the chart's value today. It has no recorded basis, and on 12-24 it switched on 92% of days, which makes the composite nearly always-1DTE (10.4 pts).
  - The sweep's best for both. The chart would then draw always-0DTE whenever nothing beats it, and the winner is picked on the same days it is scored on.
  - Drop the composite from section 8 and Plot 3. If the hypothesis holds, it has little to switch between.
- **Q2.** Store the switch count in `findings.json`? **No.** The write-up reads it off the chart label, and no other reader needs it.
- **Q3 (owner).** Add D4's three printed gaps (each centroid to the price, and the two centroids to each other)? **Yes, print only.** They test the hypothesis on section 8's own days, and they change no stored figure and no verdict.
- **Q4.** Should the bootstrap resample blocks of days? This is the parent spec's Q5 revisit: on 12-24 the prox interval [−0.18, −0.02] stops just short of zero while p = 0.1311. **No change.** When p ≥ 0.05 the verdict comes from the rank test, so a wider interval would change no verdict, and a 0.09-pt mean is far below the 5-pt strike spacing. Revisit if a `beats`, `worse` or `mixed` verdict ever rests on the interval.
- **Q5.** Add a paired test of the composite against always-0DTE? **No.** On 12-24 the gap is 0.2 pts, and the guidance already calls any untested gap a hypothesis.

## Not in this spec

- **The analyze prompt's pin figures.** `api/_lib/analyze-prompts.ts`'s pin-risk block quotes a 16-day run: 94% within ±10, 5.9 pts average, a 40% switch threshold, and the centroid as "the best single anchor". The 12-24 run reads 63%, 10.1 pts, no threshold that beats always-0DTE, and `no_better` against the price. The owner reworks that prompt (memory `analyze-prompt-owner-rework`), so this spec only flags it. `pin_time_decay`'s advice to edit "the live prompt" probably points at this block.
  - **Status 2026-12-25:** restated from the 12-25 run in `a895bd414`, in six lines the owner approved word for word ("Approve this wording (Recommended)", after "lets update that"). Tests pin those lines and check the old figures are gone; the tests were tightened in `2081dd7eb`. `api/bwb-anchor.ts` and the `docs/FEATURES.md` confidence claim follow the owner's 0DTE-only choice (see the `api/bwb-anchor.ts` bullet under "As built"). The prompt's "LATE-SESSION 1DTE TRANSITION" line, which paired 1DTE with butterfly targeting, was replaced on 12-26 in `0d0afeb0d` with text the owner approved word for word ("New wording (Recommended)"). It keeps the 1DTE switch for walls beyond 15 pts, and says the 1DTE centroid is not a better settlement anchor (10.4 vs 10.2 pts over 125 days), so the BWB sweet spot stays on the 0DTE centroid.
- Two earlier offers stay parked: relabeling the RECOMMENDATION's "Best BWB anchor" unless the verdict is `beats`, and a printed "too few days to reach 0.05" line when n ≤ 5.
- Max-pain Phases 3 and 4 stay held.
