# Plot write-ups: "validated / confirmed" wording, and flow_by_vix's live-prompt comparison

**Goal:** Stop the ML carousel write-ups from calling a rule, a threshold, a mechanism or an accuracy figure "validated" or "confirmed" when no test in the data clears chance for it. Make flow_by_vix name both reasons its figures differ from the live prompt's. Then re-run the affected write-ups once.

**Owner go:** 2026-12-20 16:11 CT, "keep the blanket block, then do the validates wording and flow_by_vix". The same message settled the `backfill_takeit.py` question (the blanket refusal stays), which is outside this plan.

## As found (2026-12-20, read-only)

**Guidance.** All guidance is in `PLOT_ANALYSIS_SYSTEM_PROMPT`, in `api/_lib/plot-analysis-prompts.ts`.

- **Where the rule sits.** The rule "Call a result validated, significant or confirmed only when its test clears chance: p<0.05, or a 95% interval that excludes the baseline …" is a bullet under section 2 ("HOW SHOULD I APPLY THIS TO MY TRADING?"). Section 1 ("WHAT DOES THE DATA MEAN?") has no such rule.
- **Plot guidance announces verdicts before any test.** The D2 table has 22 rows in 14 plots' `plotRefBlock` text. Eighteen of them announce a validation, a confirmation, a prediction or a working rule ahead of any test. Two point the model at a figure its call never receives: the Market Tide accuracy, asked for by nope_direction_by_sign (3) and nope_mt_agreement (1). `getPlotFindings` in `api/ml/analyze-plots.ts` gives those plots only `nope_eda` and `dataset`. Each plot's guidance outranks the general rule in practice. For example, pin_time_decay's text says "A declining line confirms that gamma profiles become more predictive", and its write-up says "confirms the prox-centroid is a genuinely predictive model".
- **Found in the Phase 1 code review (2026-12-20, checked by a verifier against `ml/findings.json`).** Two more rows, and a longer nope_direction_by_sign (3) row:
  - nope_mt_agreement (1) quotes "NOPE-alone (~60%)". The figure dates from April (commit 690f7a908), when the saved `nope_eda` q1 held 29 days. The plot's own data, `nope_eda.results.q1` over 147 days, gives 68% (`positive_nope_up_rate` 0.682) on positive-NOPE days and 65% on negative-NOPE days. Against ~60%, the 74% agree-bull rate reads as a 14-point lift; against 68% it is about 5.
  - The same item asks whether agree-bull "significantly exceeds" both rates, and no test in the data checks either gap: `q2` holds rates and counts only.
  - nope_direction_by_sign (3) went on to say NOPE "should be weighted higher in the live prompt" if its rate is higher, on a rate comparison with no test.
- **Searches behind that count.** I searched the plot blocks (after `</uncertainty_directive>`) for `validat|confirm|genuine|prov(e|es|en)|establish|demonstrat|reliabl|robust|adds value|works|driven by|predictive|predicts|actually predict|significantly above|Market Tide-alone`. Hits left alone, and why:
  - flow_q4_returns_by_rule "if the rule captures genuine directional flow": a conditional.
  - The "reliable BWB entry time" and "reliable BWB center placement" definitions: they define a threshold.
  - range_by_regime "regimes with n < 5 cannot draw reliable conclusions": a caution.
  - pin_time_decay "is not a reliable settlement predictor": a negation.
  - flow_by_vix "a reliable all-weather signal": its item (4) already requires the stored intervals.
  - nope_mt_agreement (3) "conflicting signals genuinely indicate uncertainty": a near-50% bar is uncertainty by definition.
  - correlations / nope_magnitude_vs_move "driven by 1-2 points / a single outlier day": cautions.
  - prev_day_transition "without assuming that prev_day_range_pts predicts the next range": already a caution.
  - flow_q4_returns_by_rule description "tests whether different UW alert rule categories carry distinct short-term predictive power": it states the question.
- **Which plots have a test.** range_by_regime, day_of_week and gex_vs_range have no test of the direction their clauses name. Their data `eda` holds only flow_reliability, flow_by_vix and `top_range_predictors`, and `top_range_predictors` is a non-directional Kruskal–Wallis test across range categories (`_feature_columns` in `ml/src/eda.py`). nope_magnitude_vs_move's Focus (3) is its Spearman rho. nope_direction_by_sign's Focus (2) is its Fisher exact p-value.
- **flow_by_vix gives no comparison guidance.** Its Focus text (`'flow_by_vix'` block) ends at item (5) and says nothing about comparing with the live prompt. flow_reliability's Focus (2) does: it gives the open-vs-9:00 scoring difference and the 152-day count.
- **`<uncertainty_directive>`** says "The image is confirmation." That sits oddly beside D1.

**Stored write-ups** (`ml_plot_analyses`, read 16:13 CT; every plot from the 12-18 05:13–05:21 CT run except flow_by_vix, from 12-18 15:51, and flow_reliability, from 12-20 15:39):

- 145 sentences match `validat|significan|confirm`. Most are negations, factual uses, or rest on a test that clears chance.
- **Misuses:**
  - gex_vs_range: "treat the -50B threshold as a confirmed risk gate".
  - range_by_regime: "Add VIX=22 as a confirmed risk escalation checkpoint", and "a clear monotonic gradient across GEX regimes that validates the Rule 16 acceleration premise".
  - timeline: "Cross-panel vertical alignment confirms the mechanism".
  - pin_composite: "… confirms that same-day gamma walls dominate settlement dynamics". The same text calls the gap between strategies within chance.
  - pin_time_decay: "confirms the prox-centroid is a genuinely predictive model". The same text calls every finding a hypothesis.
  - nope_direction_by_sign: "Market Tide's confirmed accuracy from the flow_reliability plot".
- **flow_by_vix** says: "the scoring here uses settlement direction against the opening price, while the live prompt references the 9:00 AM CT price; this difference contributed to SPX Flow scoring 40.9% here versus 45% in the live prompt calibration." It leaves out the other difference: this plot counts only the labeled days, split across VIX buckets, while the live prompt's figures cover 152 days.

## Decisions

**D1. One rule for all three sections.** Add this bullet, verbatim, as the last item of section 1's "Rules:" list. The section 2 bullet stays as is.

> - The section 2 rule on "validated", "significant" and "confirmed" holds in all three sections. Do not call a rule, a threshold, a mechanism or an accuracy figure confirmed, validated, proven, established or demonstrated unless a test in the data clears chance for it: a chart's look alone shows or suggests something, it does not confirm it, and a threshold that no test checked is a hypothesis. "Confirms" is fine for a fact read off the code or the data, such as a column that is empty after a date.

In `<uncertainty_directive>`, replace "The image is confirmation." with "The image is a cross-check."

**D2. Reword the verdict clauses.** Replace each exactly, and change nothing else in those strings. Where a plot has a test, the new text names it. Where it has none, the new text says to call the pattern a hypothesis.

| Plot                    | Old                                                                                                                                                       | New                                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| range_by_regime         | `(validates the trending day protocol)`                                                                                                                   | `(which would fit the trending day protocol; no test in the data checks it, so call it a hypothesis)`                                                                                                                                                                                                                                          |
| range_by_regime         | `(validates Rule 16 acceleration regime)`                                                                                                                 | `(which would fit the Rule 16 acceleration regime; no test in the data checks that direction, and the top_range_predictors Kruskal–Wallis test does not either, so call it a hypothesis)`                                                                                                                                                      |
| gex_vs_range            | `— this validates the core Rule 16 premise`                                                                                                               | `— which would fit the core Rule 16 premise; no test in the data checks that direction, and the top_range_predictors Kruskal–Wallis test does not either, so call it a hypothesis`                                                                                                                                                             |
| day_of_week             | `(validating the Rule 3 Friday tier system)`                                                                                                              | `(which would fit the Rule 3 Friday tier system; no test in the data checks it, so call it a hypothesis)`                                                                                                                                                                                                                                      |
| nope_magnitude_vs_move  | `— this validates NOPE magnitude as a conviction indicator and the live system could use it for sizing (high \|NOPE\| = larger position)`                 | `— if the Spearman rho in (3) clears chance, this supports NOPE magnitude as a conviction indicator that the live system could use for sizing (high \|NOPE\| = larger position); otherwise call it a hypothesis`                                                                                                                               |
| clusters_pca            | `well-separated ellipses with minimal overlap indicate genuine day types`                                                                                 | `well-separated ellipses with minimal overlap suggest distinct day types (say whether a test in the data backs that)`                                                                                                                                                                                                                          |
| pin_settlement          | `if so, the disagreement-based confidence metric works`                                                                                                   | `if so, that suggests the disagreement-based confidence metric helps; say whether a test in the data checks it, and if none does, call it a hypothesis`                                                                                                                                                                                        |
| pin_time_decay          | `A declining line confirms that gamma profiles become more predictive as expiration approaches.`                                                          | `A declining line suggests that gamma profiles become more predictive as expiration approaches; say whether a test in the data checks it, and if none does, call it a hypothesis.`                                                                                                                                                             |
| pin_composite           | `if so, the concentration-gated switching rule adds value`                                                                                                | `if so, that suggests the concentration-gated switching rule adds value; say whether a test in the data checks the gap, and if none does, call it a hypothesis`                                                                                                                                                                                |
| pin_composite           | `if so, late-session gamma dynamics are driven by tomorrow's expiry more than today's`                                                                    | `if so, that suggests late-session gamma dynamics follow tomorrow's expiry more than today's, a hypothesis unless a test in the data checks it`                                                                                                                                                                                                |
| cluster_transitions     | `that confirms VIX as a regime-change predictor and warrants heightened monitoring.`                                                                      | `that suggests VIX as a regime-change predictor worth monitoring; say whether a test in the data checks it, and if none does, call it a hypothesis.`                                                                                                                                                                                           |
| flow_q2_time_of_day     | `would confirm they are volume-dependent signals`                                                                                                         | `would suggest they are volume-dependent signals`                                                                                                                                                                                                                                                                                              |
| nope_direction_by_sign  | `the signal has genuine predictive power and deserves a slot in the live system Rule 8 signal hierarchy`                                                  | `the signal may have predictive power, and it would deserve a slot in the live system Rule 8 signal hierarchy if the Fisher exact test in (2) clears chance`                                                                                                                                                                                   |
| nope_direction_by_sign  | `compare with the Market Tide accuracy the flow_reliability plot shows; if NOPE exceeds this, it should be weighted higher in the live prompt`            | `Market Tide's accuracy is not in this plot's data, so quote no figure or star for it and name the comparison with the flow_reliability plot as one still to make; if NOPE's rate turns out higher, that alone does not justify weighting it higher in the live prompt, since no test in the data checks the difference between the two rates` |
| nope_mt_agreement       | `significantly exceeds both NOPE-alone (~60%) and`                                                                                                        | `exceeds both NOPE-alone (positive_nope_up_rate in this plot's data, NOPE's right-call rate on days it reads bullish) and`                                                                                                                                                                                                                     |
| nope_mt_agreement       | `Market Tide-alone (its accuracy as the flow_reliability plot shows it)`                                                                                  | `Market Tide-alone (that accuracy is not in this plot's data, so quote no figure for it and name the comparison as one still to make)`                                                                                                                                                                                                         |
| nope_mt_agreement       | `say whether the plot supports that claim, given its sample sizes`                                                                                        | `no test in the data checks either gap, so say whether the plot supports that claim given its sample sizes, and call it a hypothesis`                                                                                                                                                                                                          |
| range_by_regime         | `a tight cluster means the regime is predictive`                                                                                                          | `a tight cluster means ranges in that regime vary little`                                                                                                                                                                                                                                                                                      |
| cluster_transitions     | `(today's cluster predicts tomorrow's cluster)`                                                                                                           | `(today's cluster tends to repeat the next day)`                                                                                                                                                                                                                                                                                               |
| cluster_transitions     | `regime persistence is the rule and yesterday\'s cluster is predictive` (as written in the source, escaped quote included)                                | `that suggests regime persistence, with yesterday\'s cluster carrying over; say whether a test in the data checks it, and if none does, call it a hypothesis`                                                                                                                                                                                  |
| flow_q3_directional     | `a ratio significantly above 1.0 across the full dataset indicates a structural call-buying bias in SPX weekly options (common in trending bull markets)` | `a ratio well above 1.0 across the full dataset would suggest a structural call-buying bias in SPX weekly options (common in trending bull markets), a hypothesis since no test in the data checks the ratio`                                                                                                                                  |
| flow_q4_returns_by_rule | `these are the flow signals that actually predict near-term direction`                                                                                    | `these are candidate flow signals for near-term direction, hypotheses since no test in the data checks the mean returns`                                                                                                                                                                                                                       |

**D3. Give flow_by_vix the comparison.** Its Focus list ends with item (5). Append this item (6), verbatim, before the closing period:

> , (6) if you compare a figure here with the live prompt's flow accuracy, name both reasons they differ: this plot scores settlement direction against the open while the live prompt scores against SPX's 9:00 AM CT price, and this plot counts only the labeled days, split across VIX buckets, while the live prompt's figures cover many more days

It deliberately gives no day count. flow_reliability's Focus (2) already states 152 in the same system prompt, so a second hard-coded copy would be one more figure to keep in sync. T1 is 10:00 ET (9:00 CT, `CHECKPOINTS`), so these two differences are the complete list.

**D4. Re-run 16 write-ups** (owner question Q1). The 16 are the 15 plots whose guidance D2 or D3 changes, plus timeline, whose write-up holds a listed misuse:

- range_by_regime, gex_vs_range, day_of_week, nope_magnitude_vs_move;
- clusters_pca, pin_settlement, pin_time_decay, pin_composite;
- cluster_transitions, flow_q2_time_of_day, flow_q3_directional, flow_q4_returns_by_rule;
- nope_direction_by_sign, nope_mt_agreement, flow_by_vix, timeline.

The other 11 keep their checked text:

- the 10 whose write-ups the 12-18 check compared with their charts and Wilson figures (12-18 05:13–05:21 CT);
- flow_reliability, which the owner kept as is (12-20 16:02 CT).

D1 still reaches those 11 at their next re-run.

## Phases

### Phase 1: guidance and tests (one commit)

**Files:**

- `api/_lib/plot-analysis-prompts.ts`: D1, D2 and D3.
- `api/__tests__/plot-analysis-prompts.test.ts`.

**Tests:** write them first and watch each fail.

1. The D1 bullet is present verbatim, before the "2. HOW SHOULD I APPLY THIS TO MY TRADING?" heading. `<uncertainty_directive>` says "The image is a cross-check." and no longer says "The image is confirmation."
2. Each D2 "New" string is present, and no D2 "Old" string remains.
3. No rendered text after `</uncertainty_directive>` (the plot blocks) matches `/\bvalidat/i` or `/\bconfirm(?:s|ed)?\b/i`. The second pattern skips `ccs_confirming` and "CCS-confirming".
4. The D3 item (6) is present in the flow_by_vix block. Also update the existing test "flow_by_vix asks whether the plot supports a different ranking by VIX bucket", which pins the old ending "…without assuming the live prompt ranking is right." with its period.
5. Update the existing nope_direction_by_sign pin of `'compare with the Market Tide accuracy the flow_reliability plot shows; if NOPE exceeds this'` to the D2 text. Update any other existing pin that a D2 "Old" string breaks the same way, such as the `NOPE-alone (~60%)` pin in "says Market Tide accuracy is not in the NOPE plots' data". That test's comment should say these plots' findings slice (not `eda`) holds `nope_eda` and `dataset` only.

**Gate:** `npm run review`. **Review:** Full tier (`api/_lib/`). None of these files is an owner read.

### Phase 2: deploy, re-run, check

1. **Deploy.** Push to main and wait for the Vercel success status on the commit.
2. **Re-run.** Use `docs/tmp/rerun-writeups-validates-2026-12-20.mjs` (gitignored scratch).
   - **Base:** it is built on the NDJSON reading in `docs/tmp/rerun-flow-reliability-2026-12-19.mjs`, not on the 12-18 script. That script parses the stream as one JSON body, so it exits 0 even when a plot fails.
   - **Request:** it POSTs `{"plots":[…]}` with the D4 names.
   - **Success:** it collects every `{plot, status:'done'}` line and succeeds only when the done set equals the requested set, `analyzed` equals that count, and `failed` is empty. Otherwise it prints the names that are missing and exits 1.
   - **Window:** it runs once, inside an absolute window: 2026-12-21 05:05–08:30 CT. It exits 2 outside the window.
   - **Ruling:** first read the `updated_at` of each plot with no done line. If it is still before the run's start, its write-up never changed, and it may be retried once, by name, inside the window. That is not a second re-run. If its `updated_at` is after the start, its new text stands and is checked like the rest. There is no other re-run without the owner's go.
3. **Check.** Use `docs/tmp/check-writeups-validates-2026-12-20.mjs` (scratch). Its absolute window is 2026-12-21 05:05–17:45 CT, and it exits 2 outside it. It prints every sentence in the D4 rows matching `validat|significan|confirm|\bprov(?:e|en|es)\b|establish|demonstrat|genuine|reliabl|robust`, plus flow_by_vix's sentences that mention the live prompt, and nope_direction_by_sign's and nope_mt_agreement's sentences that mention Market Tide. Read every flagged sentence against:
   - (a) "validated", "significant", "confirmed" or a synonym, used affirmatively of a result, appears only where that plot's test clears chance;
   - (b) no rule, threshold, mechanism or accuracy figure is called confirmed, validated, proven or established without such a test;
   - (c) if flow_by_vix compares itself with the live prompt, it names both differences;
   - (d) flow_by_vix's quoted intervals still equal the stored `eda.flow_by_vix` Wilson figures;
   - (e) nope_direction_by_sign and nope_mt_agreement quote no Market Tide accuracy figure or star;
   - (f) nope_mt_agreement quotes no "~60%" NOPE-alone figure, and any NOPE-alone figure it quotes matches `nope_eda.results.q1`; nope_direction_by_sign recommends no live-prompt reweighting without a test of the difference.
4. **Report.** Report pass or fail per plot to the owner. The carousel (`/api/ml/plots`) is cached `public, s-maxage=3600, stale-while-revalidate=86400`. After an hour, the first visit can still get the old text while the cache refreshes, so on a quiet day the old text can outlast the hour.

**As run (2026-12-20, CT).**

- **Moved to tonight.** The owner moved the run to tonight at 22:28 CT ("yeah"). That let `make pin` follow it the same night while the old pin findings were still stored.
  - The 05:12 job was cancelled.
  - Both scripts' windows were moved to start at 22:25 CT.
- **Re-run.** It started 22:29:05 CT and returned HTTP 200 after 455 s, with 16/16 done lines, `analyzed` 16 and `failed` empty. Every `updated_at` is after the start.
- **Check.** It flagged 116 sentences. 11 plots pass and 5 fail.
- **Fails:**
  - **gex_vs_range (a), (b).**
    - It says the K-W test "confirms the deep-negative bin's range distribution is statistically different from the other bins". A 3-group K-W says the groups differ, not which one.
    - "the two exception days near +5B confirm…"
    - "…confirming that deep negative GEX is a necessary but far from sufficient condition…"
  - **range_by_regime (b).** "The top_range_predictors confirm T2 (H=9.9, p=0.007) is substantially stronger than T1". Two p-values are not a test of their difference.
  - **pin_settlement (a).** "statistically significant … (binomial exact p ≈ 0.002, one-sided)".
    - The stored `pin_analysis` holds no test: its keys are `pin_accuracy_by_method`, `asymmetry_correlation` and `n_days`.
    - The model ran its own binomial test against 50%. That is not the chance rate for landing within ±20 pts.
  - **pin_composite (b).** "the data-confirmed 68.8%", "prox_centroid's confirmed data" and "At the confirmed 68.8% hit rate". An accuracy figure is called confirmed, and the ±10 rate clears no test.
  - **pin_time_decay (b).** "This establishes T-1hr as the earliest checkpoint at which the centroid becomes reliable".
- **Pass notes:**
  - **clusters_pca.** Its one affirmative "confirming" rests on `permutation_p` 0 and the split-half holdout.
  - **flow_by_vix.**
    - (c) never applies: it compares itself with the Rule 8 weights, not with the live prompt's accuracy.
    - (d): all nine of its intervals match `eda.flow_by_vix`.
  - **nope_mt_agreement.**
    - It quotes 68.2%, which is q1's `positive_nope_up_rate`.
    - Its "60%" is the agree-bear rate after five more misses (26 of 43), not a NOPE-alone figure.
  - **nope_direction_by_sign** recommends no reweighting: "that comparison is still to make".
- **Pin write-ups.** The SPX-only `make pin` run (pin fix pushed as 54dbf578e) replaces the findings these three pin write-ups describe, the same night.

## Data dependencies

- **Production:** `ml_plot_analyses` (written by `/api/ml/analyze-plots`, CRON_SECRET bearer; `analyzePlotsBodySchema` takes up to 64 names) and `ml_findings` (read only).
- **Neon:** no SQL 18:00–05:00 CT.
- **None of these:** migrations, env vars or new endpoints.

## Open questions (default picks)

- **Q1 (settled 2026-12-20 17:31 CT: the owner chose the 16).** Re-run the 16 plots in D4, or all 26 except flow_reliability? Default: the 16. Re-running the 10 clean write-ups would replace text the 12-18 check already compared with its charts, and this check reads only the wording. The cost of the default: those 10 stay on the old guidance until their next re-run.
- **Q2 (settled).** flow_q3_directional's "significantly above 1.0 … indicates" announced a result that no test in its data checks, so it is in D2. nope_mt_agreement (1)'s "significantly exceeds" joined D2 after the Phase 1 code review, because no test in its data checks that gap. The one "significantly" left in the plot blocks, "if VIX drifts significantly", describes a drift, not a test result.
