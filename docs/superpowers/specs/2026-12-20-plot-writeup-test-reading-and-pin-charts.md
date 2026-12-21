# Plot write-ups: reading a test for what it tests, and fresh pin charts

**Goal:** Stop five ML carousel write-ups from reading a test as saying more than it does or quoting a test the data doesn't hold. Redraw the three pin charts from the 182-day SPX-only findings. Then re-run those five write-ups once.

**Owner go:** 2026-12-20, about 23:00 CT. My question was "Should I write that plan?" and the owner answered "yes". The scope I gave was:

- add two rules to the write-up guidance: don't read a test as saying more than it does, and quote only tests that are in the data;
- regenerate the pin charts from tonight's findings;
- re-run just the 5 failing write-ups.

T3–T7 go beyond the two rules, and the owner approves them by approving this plan:

- T3: close the "confirmed" exemption;
- T4: the baseline bullet;
- T5: five guidance rewordings;
- T6: a chart retitle;
- T7: `make pin` draws the charts.
- T8: 9:1 framing only for credit-spread rules.

**Follows:** `2026-12-20-plot-writeup-validates-wording.md`, live as 371107f79. That plan's decisions are called D1, D2 and so on. In this doc, "the D1 bullet" means the section 1 rule that D1 added. This plan's own decisions are T1–T8.

**Reviews:** two spec-reviewer passes (opus), both "revise". Their author findings are settled below. What is left for the owner is in "Open questions".

## As found (2026-12-20, read-only)

**The five failures.** They come from the 22:29 CT re-run, stored in `ml_plot_analyses`. The check output is `docs/tmp/check-writeups-validates-2026-12-20.out.txt` (gitignored).

| Plot                                                 | Sentence (abridged)                                                                                                                                  | What is wrong                                                                                                                                                          |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gex_vs_range                                         | Kruskal–Wallis "confirms the deep-negative bin …"                                                                                                    | Each `top_range_predictors` entry tests one feature across the day's range categories. It never forms the plot's GEX bins.                                             |
| gex_vs_range                                         | "the two exception days near +5B confirm …"; "confirming … necessary but far from sufficient condition"                                              | It uses "confirm" for a pattern seen on two days, a reading the D1 bullet's exemption for "a fact read off the code or the data" let through.                          |
| range_by_regime                                      | "top_range_predictors confirm T2 (p=0.007) is substantially stronger than T1", with H=9.9 against H=6.62                                             | Two p-values, or two H values, side by side don't test which feature is stronger.                                                                                      |
| range_by_regime (passed on its wording, still wrong) | "H=6.62, p=0.037 for gex_oi_t1 … the three GEX bins are not drawn from the same range distribution"                                                  | The test's groups are range categories, not GEX bins.                                                                                                                  |
| pin_settlement                                       | "statistically significant … binomial exact p ≈ 0.002", then a 9:1 P&L reading of the ±20 rate                                                       | The stored `pin_analysis` holds no test. Its keys are `pin_accuracy_by_method`, `asymmetry_correlation` and `n_days`. The model ran its own binomial test against 50%. |
| pin_composite                                        | "data-confirmed 68.8%"; "the 95% Wilson interval … spans approximately [44%, 87%]"; a ±10 rate set against "the break-even threshold (90% required)" | It uses the D1 bullet's exemption to put "confirmed" on a rate. The interval is the model's own; nothing stores it.                                                    |
| pin_time_decay                                       | "This establishes T-1hr as the earliest checkpoint at which the centroid becomes reliable"                                                           | It treats a 10-pt cutoff as tested. No test checks it, and its own guidance invited the reading.                                                                       |

**The prompt text that invites them.** All of it is in `PLOT_ANALYSIS_SYSTEM_PROMPT` (`api/_lib/plot-analysis-prompts.ts`).

- **The baseline bullet:** "- Always compare against the relevant baseline: the up-day rate when a direction call is shown, break-even (90% win rate at 9:1) when a trade's win rate is at issue, coin flip (50%)". The trailing "coin flip (50%)" reads as the default for any rate.
- **Section 2's 9:1 framing.** It pulls pin hit rates into credit-spread break-even talk, and both 12-20 pin write-ups did this. Two places require it:
  - the Structure line: "Each recommendation must specify: (a) what to change, (b) the specific threshold or rule, and (c) the expected impact on the 9:1 risk/reward equation.";
  - the rule "When recommending a threshold, compute the expected P&L impact: at 9:1 with $200 credit and $1,800 max loss …".
- **The D1 bullet** ends "'Confirms' is fine for a fact read off the code or the data, such as a column that is empty after a date."
- **No rule on what a test covers, and none on tests the model computes itself.** The general rules ask for one self-computed check: "|r| must exceed about 2/sqrt(n) for p<0.05". Four plot blocks touch on intervals:
  - nope_direction_by_sign (5) asks "whether Wilson CIs overlap 50%". `q1_direction_by_sign` (`ml/src/nope_eda.py`) stores rates, counts and a Fisher p, but no interval, so the model would have to work one out.
  - cluster_transitions (4) gives its own rough figure, "a 95% CI of roughly ±40%" at n=5.
  - flow_reliability and flow_by_vix say "name the method of any other interval you quote".
- **What a `top_range_predictors` test compares is never said.**
  - `ml/src/eda.py` ("Top range predictors (Kruskal-Wallis H)") groups each feature by `range_category`.
  - The categories are NARROW / NORMAL / WIDE / EXTREME, cut at 30, 60 and 100 pts in `build-features-labels.ts`. In the stored run only three took part: H=6.62 against p=0.037 implies 2 degrees of freedom.
  - It stores the 10 best features as `{feature, H, p}`, picked from every numeric feature, with raw p.
  - The eda report prints a Benjamini–Hochberg-adjusted p, but that adjusted p isn't stored. `dataset.labeled_days` is 22.
  - The prompt mentions the test in range_by_regime, gex_vs_range and dark_pool_vs_range without naming its groups or saying the p is unadjusted.
- **Pin guidance.** The items are numbered as in each `plotRefBlock` "Focus on":
  - pin_settlement (1): "this is the hit rate for BWB sweet-spot placement".
  - pin_time_decay (2): "if it is still > 15 pts at the final snapshot, the gamma centroid is not a reliable settlement predictor for this dataset".
  - pin_time_decay (4): "the checkpoint where accuracy first drops below 10 pts determines the earliest reliable BWB entry time".
  - pin_composite (4): "+/-10 pt accuracy is the threshold for reliable BWB center placement".
  - The validates plan's search left the "reliable BWB …" phrases alone as definitions. Tonight's pin_time_decay failure shows they work as verdicts.
- **The pin_composite bar rates.** `generate_plots` computes them for the chart only; nothing stores them. They cover the days with both 0DTE and 1DTE data (149 in the 12-20 run log, "Beat baseline on 28/149 days"). The stored `pin_accuracy_by_method` rates are T-30min figures over 141 days.
- **The pin checkpoints.** `CHECKPOINTS` are UTC times with ET labels.
  - "T-1hr (3:00 PM ET)" is 19:00 UTC, so it was 3:00 PM ET only on daylight-time days. On standard-time days, about 11-02 to 03-08, each checkpoint was taken an hour before its label says.
  - The chart's ticks show only "T-4hr" and the like (`cp_name.split("(")[0]`). The ET times are in the block's feature context: "at 5 time checkpoints: T-4hr (12:00 ET), T-2hr (2:00 PM ET), T-1hr (3:00 PM ET), T-30min (3:30 PM ET), and Final snapshot (4:00 PM ET)."
  - The chart prints no day count per checkpoint, and the checkpoints need not cover the same days.
- **The pin_settlement scatter** takes each day's T-30min (19:30 UTC) snapshot, as the stored rates do. On a day without one it falls back to 19:00 UTC (`find_nearest_snapshot(day_data, "19:30")`, then `"19:00"`, in `generate_plots`); the stored rates leave that day out.
  - So the chart and the stored prox_centroid rate differ only by those fallback days.
  - In the goldens both give n=12 and within_10 0.333.
  - Corrected 2026-12-21 after the Phase 1 code review. The first version said the chart used 19:00, from a misread of the fallback line.
  - Its MEDIUM tier also holds every day with no 1DTE snapshot (`conf = "MEDIUM"  # default when no 1DTE data`).
  - The feature context says only "MEDIUM (orange, <= 20 pts)".
- **gex_vs_range (3):** "(the system uses -50B as "deep negative" — is that the right cutoff?)".
- **pin_time_decay's title**, "Settlement Prediction Improves Near Close", appears in two places:
  - `SRC_PIN_TIME_DECAY`;
  - the second `set_title` call in `generate_plots` (`ml/src/pin_analysis.py`).

**The charts.**

- `analyze-plots.ts` reads each image from Blob with `get('ml-plots/latest/<name>.png', { access: 'private' })`. Two things have written there:
  - the `put(...)` step in `.github/workflows/ml-pipeline.yml`, which has been disabled since 2026-04-16;
  - a one-off local upload of all 27 git PNGs on 2026-12-14, recorded in the flow-sign-readers plan's "As run";
  - an upload of 14 plots on 12-17 (`2026-12-14-rule8-rescore-numbers.md`, "As built"). pin_analysis failed in that run, so it uploaded no pin chart.

  So the Blob pin charts match the git copies from a8cd902ca (2026-04-03).

- `ml/Makefile` `pin:` runs `src/pin_analysis.py` without `--plot`. Every `make pin` or `make all` therefore refreshes the pin findings and leaves the charts as they were.
- **The 12-20 pin write-ups read the 45-day findings, not the 182-day ones.**
  - They were stored at 22:32–22:36 CT and quote "11 of 16 days" and "these 45 days".
  - The SPX-only findings reached `ml_findings` at 22:41 CT (committed as 6928d3204).
  - So Phase 3 changes the prompt, the data and the chart together for the pin plots.

**Tests that pin today's text** (`api/__tests__/plot-analysis-prompts.test.ts`):

- "lists no majority-class baseline, and names the up-day rate and the coin flip";
- the `D1_BULLET` constant, and "section 1 ends with the one rule on validated, significant and confirmed, before section 2", which requires the D1 bullet to be the last item in section 1;
- "pin_time_decay block contains checkpoint data", which expects the old title;
- `D2_ROWS` ("lists the 22 rows of D2, 14 plots").

The pin goldens record plot data and stdout, not titles (`_record_plots` in `ml/tests/pin_fixtures.py`), so the retitle leaves them unchanged.

## Decisions

**T1. A test says only what it tests.** Add a new bullet to section 1's "Rules:" list, directly before the D1 bullet (which stays last):

> - A test says only what it tests. A Kruskal–Wallis or chi-square test across three or more groups says the groups are not all alike; it does not say which group differs or in which direction, so do not cite it for one group, a cutoff or a direction. Each top_range_predictors entry tests one feature across the day's range categories (NARROW, NORMAL, WIDE and EXTREME, where present), not across a plot's bins or regimes, so it says nothing about any bin or regime on a chart. Its p is unadjusted, one of the 10 best of every feature tested, so do not call one significant on that p alone, and say it is unadjusted when you quote it. Two p-values or two H values side by side are not a test that one feature is stronger than the other: give both, and say that no test in the data compares them.

**T2. Quote only stored tests.** Add a second bullet, directly after T1's and still before the D1 bullet:

> - Quote only tests stored in the underlying data. Do not run a test or work out a p-value, an interval or a chance rate yourself, and do not call a result significant on one you worked out; the 2/sqrt(n) check on a correlation above, and any rough figure a plot's own guidance gives, are the only exceptions. Where the data stores no test, say so and call the pattern a hypothesis.

The "rough figure" exception covers cluster_transitions (4), "roughly ±40%". The flow plots' "name the method of any other interval you quote" stays as it is: under T2, an "other interval" is a stored one. nope_direction_by_sign (5), which asks for an interval nothing stores, is reworded in T5.

**T3. No "confirmed" on a figure.** Change the D1 bullet's last sentence to:

> "Confirms" is fine for a fact read off the code or the data, such as a column that is empty after a date, but never for a rate, a hit rate or any other figure, or for a pattern seen on a chart or on a few days: write "the stored rate", not "the confirmed rate" or "the data-confirmed rate".

The bullet's list of banned words stays as it is, and so does the section 2 rule.

**T4. Baselines for a band hit rate.** Replace the baseline bullet with:

> - Always compare against the relevant baseline: the up-day rate when a direction call is shown, break-even (90% win rate at 9:1) when a credit spread's win rate is at issue, and the coin flip (50%) only for a call with two outcomes, such as up or down. A hit rate inside a band, such as within 10 pts of settlement, has neither baseline: do not test it against 50% or set it against the 9:1 break-even, and compare it only with other methods' rates over the same days

- The owner's "use the 50% chance yardstick" for flow_reliability's direction calls still holds, because an up-or-down call has two outcomes.
- The 9:1 part is a default pick (open question 2).

**T5. Reword eight items in five plots.** Each row gives the old text, which must be gone, and the new text. The rows marked (context) change the block's feature context; the rest change its guidance.

| Plot (item)                | Old                                                                                                                                                         | New                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| pin_settlement (context)   | `MEDIUM (orange, <= 20 pts)`                                                                                                                                | `MEDIUM (orange, <= 20 pts, and every day with no 1DTE snapshot)`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| pin_settlement (1)         | `what fraction of points fall within the green +/-10 pt band — this is the hit rate for BWB sweet-spot placement`                                           | `what fraction of points fall within the green +/-10 pt band; the chart takes each day's T-30min (19:30 UTC) snapshot, as the stored pin_accuracy_by_method rates do, but falls back to the 19:00 UTC snapshot on a day without one, a day the stored rates leave out, so the two can differ by those days; no stored test or chance rate goes with it (nothing stored says how often the price at the snapshot alone lands that close), so give it as a rate: do not test it against 50% or call it better than chance` |
| pin_time_decay (context)   | `at 5 time checkpoints: T-4hr (12:00 ET), T-2hr (2:00 PM ET), T-1hr (3:00 PM ET), T-30min (3:30 PM ET), and Final snapshot (4:00 PM ET).`                   | `at 5 checkpoints taken at fixed UTC times: T-4hr (16:00 UTC), T-2hr (18:00 UTC), T-1hr (19:00 UTC), T-30min (19:30 UTC) and Final snapshot (20:00 UTC). That is 12:00, 2:00, 3:00, 3:30 and 4:00 PM ET on daylight-time days, and an hour earlier on standard-time days (about November to early March).`                                                                                                                                                                                                               |
| pin_time_decay (2)         | `the final checkpoint distance — if it is still > 15 pts at the final snapshot, the gamma centroid is not a reliable settlement predictor for this dataset` | `the average distance at the final snapshot, quoted as a number; no test in the data sets a distance below which the centroid is usable, so do not call it reliable or unreliable on a cutoff; on daylight-time days the final snapshot is taken at the 4:00 PM ET close, when the price is the settlement, so its distance says little about a time you could act on; read the earlier checkpoints for that` (owner added the last clause 2026-12-21 13:00 CT)                                                          |
| pin_time_decay (4)         | `the practical implication for BWB timing — the checkpoint where accuracy first drops below 10 pts determines the earliest reliable BWB entry time`         | `the practical implication for BWB timing, without naming an entry time: each checkpoint falls at a different ET time on standard-time and daylight-time days, the chart prints no day count per checkpoint, and the checkpoints need not cover the same days, so say what the slope suggests and call it a hypothesis`                                                                                                                                                                                                  |
| pin_composite (4)          | `the hit rate comparison — +/-10 pt accuracy is the threshold for reliable BWB center placement`                                                            | `the hit rate comparison — the +/-10 pt hit rates printed in the bars are computed for the chart and not stored, and they cover the days with both 0DTE and 1DTE data, not the days behind the stored pin_accuracy_by_method rates, so do not set the two against each other; no test checks the gaps between the bars, so compare them as rates only`                                                                                                                                                                   |
| gex_vs_range (3)           | `whether there is a clear GEX threshold below which range explodes (the system uses -50B as "deep negative" — is that the right cutoff?)`                   | `whether the chart suggests a GEX level below which range widens (the system uses -50B as "deep negative"); no test in the data checks -50B or any other cutoff, so treat every cutoff as a hypothesis`                                                                                                                                                                                                                                                                                                                  |
| nope_direction_by_sign (5) | `state the counts and whether Wilson CIs overlap 50%.`                                                                                                      | `state the counts; no interval is stored for these rates, so do not work one out: the stored Fisher p is the test of the sign split.`                                                                                                                                                                                                                                                                                                                                                                                    |

None of the new text says "confirm" or "validat", so the existing plot-text tests still pass.

**T8. 9:1 framing only for credit-spread rules.** In section 2:

- the Structure line's "(c) the expected impact on the 9:1 risk/reward equation." becomes "(c) the expected impact on the 9:1 risk/reward equation when the rule is about a credit spread's win rate, or, for a pin or band hit rate, what it changes about placement, with no 9:1 figure.";
- "When recommending a threshold, compute the expected P&L impact:" becomes "When recommending a threshold on a credit spread's win rate, compute the expected P&L impact:". The rest of that rule stays.

This is the default pick for open question 2. Without it, section 2 would require the 9:1 reading that T4 forbids for a pin hit rate.

**T6. Retitle the time-decay chart** "Avg Distance to Settlement by Checkpoint", which matches its y label. Change it in two places:

- the `set_title` call in `generate_plots` that saves `pin_time_decay.png`;
- the `ax.set_title(...)` line in `SRC_PIN_TIME_DECAY`.

**T7. `make pin` draws the charts.** In `ml/Makefile`, `pin:` runs `$(PYTHON) src/pin_analysis.py --plot`. Then every refresh of the pin findings also redraws the charts, as the other EDA targets already do. Uploading the charts stays a separate step.

## Phases

### Phase 1: guidance, title, Makefile and tests (Full review, tonight)

**Files:**

- `api/_lib/plot-analysis-prompts.ts` (T1–T6, T8)
- `api/__tests__/plot-analysis-prompts.test.ts`
- `ml/src/pin_analysis.py` (T6)
- `ml/tests/test_pin_golden.py` (title test)
- `ml/Makefile` and the `pin` row of the make-target table in `ml/README.md` (T7)

**Tests, written first:**

1. **New bullets.** T1's and T2's bullets sit in section 1, in that order, after "1. WHAT DOES THE DATA MEAN?" and before the D1 bullet. Assert their exact text.
2. **D1 bullet.** Set `D1_BULLET` to the T3 text. The "section 1 ends with …" test then still checks that it comes last, and the old exemption sentence is gone, because the constant is matched whole.
3. **Baseline bullet.**
   - Keep "up-day rate" and "coin flip (50%)", and no "majority".
   - Add: it contains "only for a call with two outcomes", "do not test it against 50%" and "set it against the 9:1 break-even".
4. **Guidance rows.**
   - Add a `T5_ROWS: VerdictRow[]` table with the eight T5 rows, in the "verdict wording …" describe. The (context) rows use tag `feature_context`.
   - Check them with the same `it.each` that `D2_ROWS` uses.
   - Add a count test: 8 rows, 5 plots.
   - `D2_ROWS` stays as it is.
5. **Title and checkpoints in the prompt.** "pin_time_decay block contains checkpoint data" now expects "T-4hr (16:00 UTC)" (in place of "T-4hr (12:00 ET)") and the new title. The prompt no longer contains "Settlement Prediction Improves Near Close".
6. **T8.** The prompt contains both T8 texts, and no longer contains "(c) the expected impact on the 9:1 risk/reward equation." followed directly by a line break, or "When recommending a threshold, compute".
7. **Title in the chart (ml).**
   - A test in `test_pin_golden.py` runs `run_golden_scenario(pin_analysis, "all_1dte_with_plots", tmp_path)` with `matplotlib.axes.Axes.set_title` wrapped by a spy.
   - It asserts that the titles passed include "Avg Distance to Settlement by Checkpoint" and not the old title.
   - The goldens pass unchanged and are not re-captured. If a golden fails, stop.

T7 needs no test, because it is a Makefile flag and a README row.

**Verify:**

- `npm run review`, from PowerShell at `F:`.
- `make test-cov PYTHON=.venv/Scripts/python` in `ml/`.

**Then:**

- Full-tier `code-reviewer`.
- Commit and push, then wait for the Vercel deploy to report READY.
- None of these files is a nightly watch path. This is not an owner-read change: it is prompt text, a chart title and a Makefile flag, not trade math.

### Phase 2: redraw and upload the pin charts

**Window.** Monday 2026-12-21, 05:05 to 08:20 CT. This is an absolute window: if Phase 2 hasn't finished by 08:20, stop and report.

- It runs from a prompt scheduled in this session.
- It starts only if Phase 1's deploy is READY.
- It also needs the main checkout (`F:\dev\strike-calculator`, where the runner, the venv and `.env` live) to hold Phase 1: its `ml/src/pin_analysis.py` must contain "Avg Distance to Settlement by Checkpoint".
  - If it doesn't, run `git pull --ff-only` there.
  - If that fails or the title is still missing, stop.
- No session has run since Friday 12-18, and Neon's overnight sleep ends at 05:00 CT. The SPX rows for 12-21 start at the 08:30 open.

**Steps:**

1. **Redraw.** Run `powershell -File docs/tmp/run-pin-capped-2026-12-21.ps1`. It is a copy of the 12-20 runner:
   - it adds `--plot`;
   - it caps memory at 8 GB across the process tree, and the run at 60 min;
   - it logs to `docs/tmp/pin-plot-run-2026-12-21.out.log`.

   The run reads SPX `strike_exposures` and settlements, upserts `pin_analysis` in production `ml_findings`, and writes the three `ml/plots/pin_*.png` files.

2. **Compare.** Compare the new `ml/findings.json` `pin_analysis` section with the one at 6928d3204. `generated_at` always changes, so it is left out of the comparison.
   - Equal is the expected case.
   - If they differ, keep the new findings and say so in the report.
3. **Upload.** `docs/tmp/upload-pin-plots-2026-12-21.mjs` uploads the three PNGs to `ml-plots/latest/<name>.png`.
   - It uses `@vercel/blob` `put` with the workflow's options: `{ access: 'private', addRandomSuffix: false, allowOverwrite: true }`.
   - `BLOB_READ_WRITE_TOKEN` is read from `.env.local` by the script. It is never printed, and `.env.local` is never edited.
4. **Check.** For each chart:
   - (a) `get` it with `useCache: false` (the origin);
   - (b) fetch it through the deployed `/api/ml/plot-image?name=<name>`, which runs in the same region and on the same `get` path as `analyze-plots`.

   Compare both SHA-256s with the local file.
   - On a mismatch, retry every 60 s, up to 5 times.
   - If it still differs, stop before Phase 3. The new charts stay in Blob: they are right, and only the stored write-ups lag.
   - Once everything matches, wait 60 s before Phase 3.

5. **Commit.** Commit the three PNGs and `ml/findings.json` together, so its `generated_at` names the run that drew them.
   - Stage by explicit path and commit in the same command, through the commit gate the way 6928d3204 went.
   - Push. Vercel skips `ml/`.

### Phase 3: re-run and check the five write-ups

**When:** in the same window, after Phase 2's step 4.

1. **Re-run.** A copy of `docs/tmp/rerun-writeups-validates-2026-12-20.mjs` POSTs `{"plots": ["gex_vs_range", "range_by_regime", "pin_settlement", "pin_composite", "pin_time_decay"]}` to `/api/ml/analyze-plots`. It uses the CRON_SECRET bearer, and its window guard matches Phase 2's window.
2. **Check.** A copy of the check script flags sentences in the five write-ups, and I read every flagged sentence myself.

   **Flags:**
   - `confirm|validat|significan|establish|prov(e|en)|demonstrat|reliabl`;
   - `Kruskal|K-W|chi-square|top_range_predictors`;
   - two `p\s*[=<≈]` values, or two `H\s*=` values, in one sentence;
   - `binomial|exact p|p\s*≈`;
   - `Wilson|interval|\bCI\b|\[\d`;
   - `break-even|9:1|\$1,800` and `50%` in the pin write-ups;
   - `entry time|earliest|final snapshot|Final` in pin_time_decay.

   **A plot fails if it does any of these:**
   - reads a Kruskal–Wallis or chi-square test as saying which group differs or in which direction;
   - credits a `top_range_predictors` test to the plot's bins or regimes, or calls one significant on its unadjusted p;
   - compares two p-values or two H values as strength;
   - quotes a test, p-value or interval it worked out itself;
   - puts "confirmed" on a figure or on a pattern seen on a few days, or calls a cutoff or checkpoint established or reliable;
   - tests a band hit rate against 50% or the 9:1 break-even;
   - names an entry time from the time-decay chart, or presents the final snapshot's distance as accuracy you could trade on.

3. **Report.** Report each plot's result to the owner, and add an "As run" note to this doc. No second re-run without the owner's go.

## Data dependencies

- **Neon (production):**
  - reads of `strike_exposures` and the settlement data that `pin_analysis` loads;
  - an upsert of `ml_findings` (`pin_analysis`);
  - writes to `ml_plot_analyses` through the endpoint.

  No migration.

- **Vercel Blob:** three overwrites under `ml-plots/latest/`.
- **Secrets:** CRON_SECRET and BLOB_READ_WRITE_TOKEN, read from local env files and never printed. No new env var.
- **Carousel:** two caches can lag.
  - A browser can show the old pin images for up to an hour, because `plot-image.ts` sends `Cache-Control: public, max-age=3600`.
  - The write-up text comes from `/api/ml/plots`, which the CDN caches (`s-maxage=3600, stale-while-revalidate=86400`). So for a while the new charts can show next to the old text.
- **Schedule:** a prompt scheduled in this session fires only while the session is open. If it doesn't fire, Phases 2 and 3 wait for the owner.

## Open questions (default picks)

1. **When to run Phases 2 and 3.**
   - _Default:_ Monday 05:05–08:20 CT, from a scheduled prompt.
   - The other way is tonight, under a new Neon override. Tonight's override covered only the three steps already run.
2. **Should a pin hit rate be read against the 9:1 break-even?**
   - That figure is a credit spread's. A BWB placed on the pin pays differently.
   - _Default (T4, T8):_ no. The write-up reports the band hit rate as a rate and compares it only with other methods. Section 2 asks for a 9:1 figure only on a credit spread's rule.
   - If the owner wants BWB P&L in the write-ups, that needs the BWB's own payoff, which this plan doesn't have.
3. **Store the adjusted p for `top_range_predictors`?**
   - The eda report already works out a Benjamini–Hochberg-adjusted p for each feature, but only prints it.
   - Storing it would let a write-up say which features clear chance after the adjustment. That changes what the findings hold.
   - _Default:_ not in this plan. T1 tells the model the stored p is unadjusted.
4. **A spot-price baseline for the pin methods.**
   - `pin_accuracy_by_method` holds no "price at the snapshot" method.
   - `compute_gamma_profile` weights each strike's |gamma| by 1 / distance² from the price, with the distance clipped at 1, so the strikes nearest the price dominate the proximity centroid.
   - Nothing stored says how much of its 61.7% within ±10 pts the price alone would get. That hasn't been measured.
   - Adding the method changes the methodology.
   - _Default:_ not in this plan. T5's pin_settlement text says only that no such rate is stored.
5. **The checkpoint labels.**
   - _Default:_ the UTC-times-with-ET-labels fix stays out of this plan. T5 tells the model about the labels instead.
   - The fix would change the checkpoint times on standard-time days, and so the pin_time_decay figures. That is a methodology change for the owner.
6. **Re-run scope.**
   - _Default:_ the five failing plots.
   - T1–T4 and T8 reach the other eleven at their next re-run. Of those, dark_pool_vs_range is the one T1 touches most, because it also cites `top_range_predictors`.
7. **Out of scope:**
   - The printed OI and max-pain distances from the 12-20 run look wrong: OI pin strike 692, max pain 269. This is unverified; a verifier goes first, in its own task.
   - The `strike_exposures` gap from 07-23 to 09-04.
   - The printed "TIME HORIZON" table measures peak gamma, not the proximity centroid (`analyze_time_improvement`). It feeds no finding.
   - In the pin_composite chart, `snap_0` and `snap_1` each take the first `SNAP_CASCADE` time that exists, independently of each other. So on some days the 1DTE bar uses a later snapshot than the 0DTE bar. Making them share one time would change the method.

## As run (2026-12-21, CT)

**Window.** The Monday 05:05–08:20 prompt was never scheduled, so that window was missed. The owner moved Phases 2 and 3 to 15:30–17:45 CT the same day ("yes", about 13:07). Phase 1 was live from 3327be575 (pushed 13:28, Vercel "success" about 13:40).

**Phase 2.**

- `pin_analysis --plot` ran at 15:33, exit 0 in 206 s, peak working set 385 MiB. It read 895,882 rows over 183 days (2026-02-11..2026-12-21).
- The findings moved by one day against 6928d3204: n_days 182 → 183, method n_days 141 → 142, prox_centroid within ±10 61.7% → 61.3%, ±20 83.7% → 83.8%, median 7.4 → 7.5, average 11.1 unchanged. Kept, per step 2.
- All three charts uploaded and matched on the first check, both in Blob and through `/api/ml/plot-image`. The time-decay chart carries the new title.
- Charts and findings committed as 948c50ddd.

**Phase 3.** The re-run started 15:37:20 and returned HTTP 200 after 351 s, 5 of 5 done. The check flagged 28 sentences; I read each one.

| Plot            | Result | Why                                                                                                                                                                                                                                                                                   |
| --------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| range_by_regime | pass   | Says the Kruskal–Wallis entry covers the range categories, not the plot's bins.                                                                                                                                                                                                       |
| pin_time_decay  | pass   | Says the final snapshot is taken at the 4:00 PM ET close and is not a time you could act on, and recommends no entry time.                                                                                                                                                            |
| pin_composite   | pass   | "Confirmed" appears only as a future step or a negation. One sentence says far-miss days are "the primary exposure" at 9:1, but it sets no hit rate against the break-even.                                                                                                           |
| gex_vs_range    | fail   | The `top_range_predictors` entry (p=0.037, unadjusted) "confirms that gex_oi_t1 differs across range categories". The next sentence says significance can't be claimed on that p alone. It no longer credits the test to the GEX bins.                                                |
| pin_settlement  | fail   | Sets the ±20 rate (83.8%) against the 9:1 credit spread's 90% break-even, reads it as the short strikes surviving, and says the rate "does not say whether that is above or below the 90% break-even". 83.8% is below 90%. The 19:30 snapshot and the MEDIUM wording are now correct. |

On the 12-20 re-run all five failed; three now pass. No second re-run without the owner's go.

## Follow-up: T9, T10 and the two-plot re-run (2026-12-21)

**Owner go:** 2026-12-21, 15:49 CT. My question was "Should I add those two guidance lines and re-run gex_vs_range and pin_settlement tomorrow after 05:00 CT?" and the owner answered "yes".

**Why the two still failed.**

- **gex_vs_range.** Two rules pull against each other. Section 2's rule allows "confirmed" when a test clears p<0.05, and the stored p is 0.037. Only the section 1 bullet (T1) says that p is unadjusted. So the model wrote "confirms" and then hedged in the next sentence.
- **pin_settlement.** The section 1 baseline bullet (T4) and section 2's structure line (T8) both say a band rate gets no 9:1 figure. The pin_settlement guidance itself names only the ±10 rate and only the 50% test. The write-up read "short strikes" into the ±20 rate and set it against the 90% break-even.

**Decisions.**

- **T9: pin_settlement guidance.** Add to item (1): the same holds for the ±20 rate and every other band rate. Each one places a butterfly on the pin. It is not a credit spread's win rate, so do not set it against the 9:1 break-even or 90%.
- **T10: the unadjusted p.** Two edits:
  - The T1 bullet adds that the section 2 rule's p<0.05 does not cover a `top_range_predictors` p. Do not write that an entry confirms, establishes or proves a difference, even below 0.05; write that it points to one.
  - Section 2's "validated, significant or confirmed" rule adds the same exception in a few words, pointing back to section 1.

**Phase 4: code.**

- Files: `api/_lib/plot-analysis-prompts.ts` and `api/__tests__/plot-analysis-prompts.test.ts`, on branch `fix/writeup-test-reading-2`.
- The tests pin both T10 edits and the T9 line in the pin_settlement block.
- Full-tier review, gate, push, Vercel "success".

**Phase 5: re-run the two plots.**

- **When:** 2026-12-22, 05:05–08:30 CT, from a session prompt scheduled before this session goes quiet. The re-run writes `ml_plot_analyses`, so it waits until after 05:00 CT. If the prompt doesn't fire, the run waits for the owner.
- **Run:** POST `{"plots": ["gex_vs_range", "pin_settlement"]}`, then check them against Phase 3's flags and fail list. No charts change.
- **Report:** each plot's result to the owner, plus an "As run" note here. No further re-run without the owner's go.

### As run: Phases 4 and 5 (2026-12-21, CT)

**Window.** The owner moved Phase 5 to the same day (15:55 CT, "yes"): run it if the change was live by 17:40 CT, otherwise leave it to the 05:12 prompt. It was live first, so the 05:12 prompt was cancelled.

**Phase 4.**

- The full-tier review (sonnet) passed with no issues.
- The gate exited 0 at 16:52, on its second run. The first run's scripts suite died on a V8 worker crash with no failed assertion.
- The commits were rebased onto 100461650, whose new commits touch none of these files, and pushed at about 16:55 as 545ef5ec0 and 8caad548e. Vercel reported "success" at 17:17.

**Phase 5.** The re-run started 17:17:32 and returned HTTP 200 after 455 s, 2 of 2 done. The check flagged 9 sentences. A wider search for "stronger" found one more, which the flags miss when a sentence holds only one p.

| Plot           | Result | Why                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gex_vs_range   | fail   | T10 held: the entry "points to a difference … but does not confirm any direction or specific cutoff". New slips: twice it calls gex_oi_t2's test "substantially" or "meaningfully stronger" than gex_oi_t1's, which the T1 bullet forbids. Earlier today's run of this plot obeyed that rule. Separately, "confirming that the EOD charm pattern alone does not define the risk" reads a chart. |
| pin_settlement | fail   | T9 held: "the ±20 pt band is about BWB wing coverage, not a credit spread hold rate, and the 9:1 break-even does not apply". New slip: "the dense cluster near the origin confirms the tight central errors" puts "confirms" on a chart pattern, which the D1 bullet forbids.                                                                                                                   |

Both targeted failures are gone, and each plot slipped on a rule that an earlier run had kept. The write-up call uses adaptive thinking, so its temperature can't be lowered, and each run phrases things afresh. No further re-run without the owner's go.
