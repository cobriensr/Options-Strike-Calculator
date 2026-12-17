# Presenting the ML Data: A Storytelling Guide

> How to read, present, and act on the outputs from clustering.py, eda.py, and visualize.py.
> Written for the system's owner and anyone reviewing these results.
>
> Since 2026-12-04 none of these outputs draws the Claude review grade (`recommended_structure`, `structure_correct`, `confidence`). The review prompt asks for the best trade "with perfect hindsight", so any accuracy or calibration figure built on it overstates how well a morning call does. What was pulled is noted where it used to appear.

---

## How to Read This Guide

Each section below maps to one script's output. For every analysis, you'll find:

1. **The headline** -- what the analysis answers in plain English
2. **How to read the output** -- what each number, chart, or table means
3. **What actions to take** -- specific trading decisions the data supports
4. **When to distrust it** -- where the data is thin or inconclusive

---

## Part 1: The EDA Report (eda.py)

Run: `make eda` or `python3 eda.py`

The EDA report tests whether your 16 trading rules hold up against actual market outcomes. It answers one meta-question: **"Is what I believe about the market actually true in my data?"**

### Section 1: Rule Validation

**What it answers:** Do the heuristic rules (negative GEX = wider range, VIX1D inversion = tighter range, etc.) hold in practice?

**How to read it:**

```text
  Positive GEX days (n=5):   62 pts avg range
  Negative GEX days (n=27):  87 pts avg range
  Effect size: Cohen's d = 0.85 (large)
  >> CONFIRMED -- negative GEX adds +25 pts to avg range
```

- **n=** is the sample count. Below 10, treat any finding as a hypothesis, not a conclusion.
- **Cohen's d** measures practical significance, not just statistical significance:
  - Small (d < 0.5): The difference exists but isn't large enough to change your trading
  - Medium (0.5-0.8): Worth adjusting strike width or position size
  - Large (d > 0.8): Strong enough to drive structure selection
- **CONFIRMED / NOT CONFIRMED** tells you whether the direction matches the rule. A confirmed rule with small effect size still holds -- it just doesn't move the needle much.

**Actions:**

- Rules marked CONFIRMED with large effect size: continue relying on them
- Rules marked NOT CONFIRMED: investigate why. Small sample? The rule may be downstream of Periscope Charm data that naive charm doesn't capture.
- Rules with n < 5 on one side: no action yet -- wait for more data

> **Pulled 2026-12-04:** the Confidence Calibration and Structure Outcomes sections (accuracy by structure, confidence calibration, failure days) were removed from `eda.py`. Both scored the review grade, which carries hindsight.

### Section 2: Feature Importance

**What it answers:** Which market features best predict the day's range category (NARROW / NORMAL / WIDE / EXTREME)?

**How to read it:**

```text
  gex_dir_t1                         H= 11.42  p=0.003  q=0.041 **
  dp_total_premium [after 10:00 CT]  H=  8.90  p=0.012  q=0.068 *
```

- **H=** is the Kruskal-Wallis test statistic -- higher means the feature separates NARROW/NORMAL/WIDE/EXTREME days more cleanly.
- **p** = raw p-value (chance of seeing this separation by luck).
- **q** = FDR-adjusted p-value (corrected for testing many features at once). **This is the number that matters.**
  - q < 0.05 (\*\*): strong evidence
  - q < 0.10 (\*): suggestive evidence
  - q > 0.10: could be noise -- don't act on it
- A name tagged `[after 10:00 CT]` is built from data after 10:00 CT, and one tagged `retired` comes from a source that stopped. They are fair research against the day's range, but no morning decision can read them.

**Actions:**

- Features with q < 0.10: prioritize these in your pre-analysis scan. If GEX direction is the top predictor, always check it first.
- Features with high H-scores for range: use these to set strike width expectations before entering.
- Features that rank low despite seeming important: the feature engineering may not capture the right signal. Consider revising how it's computed.

### Section 3: Charm Pattern Deep Dive

**What it answers:** Does the naive charm pattern (all-negative, all-positive, mixed, etc.) predict the day's range and direction? `charm_pattern` is the day's last 0DTE ladder, so this is after-the-fact research.

**How to read it:**

```text
  all_negative           n= 8   range  68 pts   bearish  (2U/6D)
  pcs_confirming         n= 5   range  91 pts   bullish  (4U/1D)
```

- **range** = average day range in points for days with that charm pattern
- **bias** = settlement direction tendency (bullish/bearish/neutral)

The **Charm + GEX interaction** table is especially valuable. It shows which combinations produce the widest and narrowest ranges:

```text
  all_negative + neg GEX  n= 6   range 95 pts avg
  mixed        + pos GEX  n= 4   range 55 pts avg
```

**Actions:**

- Wide-range combos: widen strikes, consider IC → directional spread
- Narrow-range combos: tighten strikes, favor IC
- If all-negative charm is surprisingly NARROW: this confirms that naive charm is unreliable -- Periscope Charm likely contradicts it. Always wait for Periscope before applying all-negative protocols.

### Section 4: Flow Source Reliability

**What it answers:** Which flow data sources actually predict where SPX settles?

**How to read it:**

```text
  Market Tide          14/22 (64%)  CI [43%-80%]  WITHIN CHANCE
  SPX Net Flow          9/22 (41%)  CI [23%-61%]  WITHIN CHANCE
```

These two lines are from the 2026-12-14 run. Each source's call is the sign of NCP − NPP at 10:00 ET (09:00 CT), scored against the settlement direction on the 22 labeled days. On those days no source's interval excludes 50%, so neither line is starred. Runs before 2026-12-14 read NCP alone; their SPY Net Flow "25% anti-signal" does not survive the NCP − NPP reading (it scores 50%).

- **ABOVE CHANCE \*** = the 95% confidence interval is entirely above 50%. The source differs from chance, in the right direction.
- **BELOW CHANCE \*** = the 95% confidence interval is entirely below 50%. The source differs from chance, in the wrong direction.
- **WITHIN CHANCE** = the interval still includes 50%. The point estimate (64%, 41%) can look good or bad, but it could be luck. Monitor as data grows.

Only the starred ratings name a source. The `TAKEAWAY` line under the table lists the sources whose interval is above 50% and those whose interval is below it (`none` when a list is empty), then says that any other source is within chance: not a signal to trust or fade. The end-of-run Key Findings repeat this under `FLOW RELIABILITY (at T1)` for five of the seven sources (SPX Net Flow, SPY ETF Tide, QQQ ETF Tide, Market Tide and QQQ Net Flow, not SPY Net Flow or 0DTE Index), as `95% interval above 50%`, `95% interval below 50%`, or `No source's 95% interval excludes 50%.`

**Actions:**

- **ABOVE CHANCE \*** sources: can be weighed for direction.
- **BELOW CHANCE \*** sources: point the wrong way on that sample. Don't lean on them for direction.
- **WITHIN CHANCE** sources: neither trusted nor faded. Don't take directional conviction from them, and keep tracking.

`eda.py` also prints three end-of-day sections after these (5 Dark Pool Signal, 6 Options Volume & Premium, 7 IV & PCR Dynamics); `ml/README.md` describes them.

### Key Findings Summary

The final summary section gives you the headline numbers computed dynamically from current data: the day and label counts and the flow-source reliability. No hardcoded stats -- every number reflects the actual dataset.

---

## Part 2: The Clustering Report (clustering.py)

Run: `make cluster` or `python3 clustering.py --plot`

Clustering answers: **"Are there natural types of trading days that my rules don't explicitly name?"**

### The Metrics Table

```text
    k  K-Means       GMM     Hier.          CH        DB     GMM BIC           Sizes (KM)
  ---  ----------  ----------  ----------  ----------  --------  ------------  --------------------
    2       0.185       0.193       0.172       18.5     1.432      4521.3          [23, 8]
    3       0.162       0.158       0.149       15.2     1.589      4612.7        [15, 10, 6]
```

**How to read it:**

| Metric                           | What it measures                           | Good values                                       |
| -------------------------------- | ------------------------------------------ | ------------------------------------------------- |
| Silhouette (K-Means, GMM, Hier.) | How well-separated the clusters are        | > 0.25 = meaningful, > 0.50 = strong              |
| CH (Calinski-Harabasz)           | Between-cluster vs within-cluster variance | Higher is better (compare across k, not absolute) |
| DB (Davies-Bouldin)              | Average cluster similarity                 | Lower is better (< 1.0 is good)                   |
| GMM BIC                          | Model complexity penalty                   | Lower is better (compare across k)                |
| Sizes                            | How many days in each cluster              | Avoid clusters with < 5 days                      |

**The "best k" is selected by average silhouette across all 3 algorithms.** If the best silhouette is < 0.20, the clusters are weak -- treat them as hypotheses.

### Cluster Profiles

```text
  --- Cluster 0 (23 days, 74%) ---
  VIX: 20.3 avg (14.2-28.5)
  GEX OI (T1): -35.2B avg
  Flow Agreement (T1): 5.1 avg
  Charm: mixed=10, all_negative=8, ccs_confirming=5
  Range: NORMAL=12, WIDE=6, NARROW=3, EXTREME=2
  Settlement: UP=11, DOWN=12
```

Read each cluster as a "day type recipe." Cluster 0 above is a "typical mixed day" -- moderate VIX, negative GEX, middling flow agreement, variety of charm patterns, mostly NORMAL ranges.

> **Pulled 2026-12-04:** the profile no longer prints the recommended structure or a correct/total line per cluster, and the chi-squared tests no longer run against the recommended structure. They scored the review grade, which carries hindsight.

**Naming your clusters:** After reading the profiles, assign descriptive names:

- "Calm Range Day" (low VIX, positive GEX, high flow agreement, mostly NARROW)
- "Volatility Expansion Day" (high VIX, deeply negative GEX, low agreement, WIDE/EXTREME)
- "Directional Breakout" (moderate VIX, mixed GEX, strong flow agreement one way)

### Validity Tests

```text
  Stability: 81% of days keep their cluster assignment
  Permutation p: 0.030
  Chi-squared: range_category  chi2=8.42  p=0.038  Cramer's V=0.35 (moderate) *
```

- **Stability > 70%:** Clusters are robust. Removing any single day doesn't reshuffle everything.
- **Stability < 70%:** Clusters are fragile. Wait for more data.
- **Permutation p < 0.05:** The clusters are significantly better than random groupings. Real structure exists.
- **Permutation p > 0.10:** The observed clusters could arise from noise. Don't trust them yet.
- **Chi-squared with \*:** Cluster membership is significantly associated with that outcome. The clusters predict something real.
- **Cramer's V:** Effect size for the association. Weak (< 0.3), moderate (0.3-0.5), strong (> 0.5).

**Actions:**

- If permutation p < 0.05 AND outcomes differ across clusters: use cluster assignment as a feature in Phase 2 classification
- If permutation p > 0.10: clusters are not reliable. Skip cluster features in Phase 2. Wait for 50+ days and re-run.
- Cluster profiles with extreme characteristics (most EXTREME-range days in one cluster, say): add these as named regimes to your pre-analysis checklist

---

## Part 3: The Plots (visualize.py)

Run: `make visualize` or `python3 visualize.py`

### Plot-by-Plot Reading Guide

#### 1. correlations.png -- Feature Correlation Heatmap

**What to look for:**

- **Dark red squares (r > 0.7):** These features are near-duplicates. Using both in a model wastes information. Example: SPY ETF ↔ SPX Flow at r=0.93 -- one is redundant.
- **Dark blue squares (r < -0.5):** Inverse relationships. VIX ↔ GEX OI at r=-0.55 confirms that high VIX correlates with negative gamma exposure.
- **Row/column for Day Range:** Which features correlate most with range? These are your best predictors for setting strike width.

**Action:** If two features you rely on are r > 0.8, pick the one that's available earlier in the trading day (T1 > T2) and drop the other from your mental model.

#### 2. range_by_regime.png -- What Drives Day Range?

**Three panels, one question: "What market conditions produce wide vs narrow days?"**

- **Left (Charm Pattern):** Compare box heights. If "all_negative" produces the narrowest box, your rule that "all-negative = trending day" may need Periscope confirmation.
- **Center (VIX Regime):** The expected staircase -- higher VIX = wider range. Check if the jumps between regimes are proportional to your strike width adjustments.
- **Right (GEX Regime):** Deep negative GEX should show the widest box. If "Mild Negative" and "Positive" look similar, the GEX threshold between them may be wrong.

**White dots are individual days** (spread via swarmplot so they don't overlap). With small samples, the dots matter more than the box. A box with 3 dots and one outlier is unreliable. Each group shows an **n= label** at the bottom so you immediately know the sample size.

**Action:** If a regime shows a range box entirely above your typical IC width (e.g., all dots above 80 pts when your IC width is 70 pts), that regime should NOT get IC structures. Groups with n < 5 should be treated as anecdotal.

#### 3. flow_reliability.png -- Flow Source Accuracy

**Horizontal bars with error bars (Wilson 95% CI).**

- Bars with `*` have CIs that don't include 50% -- the signal is statistically significant.
- The vertical dashed line at 50% is the "coin flip" boundary.
- Error bars that cross the 50% line mean: "this source might be random."

**The footer** names only the sources whose 95% interval excludes 50%, as above or below 50%, and says a bar without `*` is within chance, whatever its color.

**Action:** Check the starred sources first. Only a starred source differs from chance; a bar below 50% without `*` is chance, not a signal to fade.

#### 4. gex_vs_range.png -- GEX Regime and Outcomes

**One scatter of GEX (x) against day range (y), colored by charm pattern (end of day).**

- Look for clusters of colors. If all red (all-negative charm) dots are in the upper-left (negative GEX + wide range), the charm-GEX interaction is real.
- A second panel that split the days into correct and incorrect structure calls was pulled on 2026-12-04 with the rest of the review-grade outputs.

**Action:** Note where the widest days sit on the GEX axis. When today's GEX falls in that zone, widen strikes or reduce position size.

#### 5. timeline.png -- Daily Overview

**Four aligned panels showing how regime features evolve across trading days.**

This is your narrative chart -- read it left to right as a story:

- **Panel 1 (Range bars):** Height = day range. Blue = a day under 100 points, orange = 100 points or more (the EXTREME range cut). Look for whether the wide days cluster in time (regime shift?) or are evenly scattered (random noise).
- **Panel 2 (VIX/VIX1D lines):** Watch for crossovers and divergences. When VIX1D dips far below VIX (inversion), the next few days should show narrower ranges.
- **Panel 3 (GEX bars):** Green = positive gamma, red = negative. Persistent red runs suggest extended volatility regimes.
- **Panel 4 (Flow Agreement):** Green bars (6+) = strong consensus. Red bars (< 4) = confusion. Look for whether high-agreement days (green) correspond to smaller range bars above.

**The footer** shows total days, average range, and what orange means.

**Action:** Look for **temporal patterns** that your point-in-time analysis misses. Scan down the orange bars to see the VIX, GEX, and flow conditions on the widest days. Do wide days follow regime transitions? Do several red GEX days in a row produce wider ranges than isolated ones?

> **Pulled 2026-12-04:** six charts that drew the review grade (structure accuracy by VIX regime, rolling accuracy, structure and confidence performance, the failure heatmap, confidence over time, and the feature-importance comparison) and the two backtest charts (equity curve and P&L distribution) were deleted. The review grade carries hindsight, so any accuracy they showed overstated how well a morning call does.

#### 6. day_of_week.png -- Range by Day of Week

**Boxplots with individual dots (swarmplot) and dual statistics.**

Each day shows three pieces of information above its box:

- **avg** = mean range (sensitive to outliers)
- **med** = median range (robust to outliers -- trust this more)
- **n=** = sample count

When avg and median diverge significantly (e.g., "avg 98 / med 88"), outliers are pulling the mean up. The median is a more reliable guide for setting default strike widths.

**Action:** If one day consistently shows wider median range (not just mean), either widen your strikes on that day or reduce position size. Days with n < 5 should not drive decisions.

#### 7. stationarity.png -- Feature Stationarity Check

**Multi-panel rolling means for VIX, GEX, Range, and Flow Agreement.**

This is the most important diagnostic plot for knowing whether your data is trustworthy.

- **Flat rolling mean:** The feature is stationary. Models trained on this data should generalize.
- **Trending rolling mean:** The feature's distribution is shifting. Models trained on the early data may not work on recent data.
- **Step change:** A regime shift happened. Check if this corresponds to a market event (tariffs, Fed, etc.). Consider splitting your analysis into before/after periods.

**Action:** If you see a clear trend in any feature's rolling mean, your clustering and EDA results may be capturing the trend rather than stable patterns. Re-run the analysis after 20+ more days to see if the finding persists or was a temporary regime artifact.

---

## Part 4: The Phase 2 Early Experiment (phase2_early.py)

Run: `make early` or `python3 phase2_early.py` (add `--shap` for SHAP plots)

This answers: **"Can any model predict the review-graded structure better than always guessing the majority class?"**

> **Read with care (2026-12-04):** the target is the review grade's `recommended_structure`, which comes from review-mode analyses written with hindsight, and no label exists after 2026-04-20, so the model cannot train now (22 labeled days, under its 25-day minimum). The 2026-12-04 pull left `phase2_early.py` as it was; whether and how calls are graded is a separate decision. The numbers below are illustrative.

### The Model Comparison Table

```text
  Model                      Acc    Lift  LogLoss  Per-Class F1
  ────────────────────── ─────── ─────── ────────  ──────────────────────
  Majority Baseline       80.0%       —         —  (always predict CCS)
  Previous-Day            80.0%  +0.0%         —  (repeat yesterday)
  ────────────────────── ─────── ─────── ────────  ──────────────────────
  XGBoost                 80.0%  +0.0%   0.7023  CCS=0.89  PCS=0.00  IC=0.00
  Logistic Reg (L2)       60.0% -20.0%   8.5278  CCS=0.75  PCS=0.00  IC=0.00
```

**How to read it:**

- **Acc** — walk-forward accuracy. Each day is predicted using only data from prior days. No future leakage.
- **Lift** — accuracy minus the majority baseline. Positive = model adds value. Negative = model is worse than always guessing.
- **LogLoss** — probability calibration. Lower is better. The random baseline for 3-class is 1.099. A model with LogLoss > 1.099 has worse-than-random probability estimates.
- **Per-Class F1** — F1 score per structure. 0.00 means the model never predicted that class (common when one class dominates and n is small).
- **`<-- best`** — marks the top-performing model.

**How to interpret the results:**

| Scenario                              | What it means                                  | Action                                               |
| ------------------------------------- | ---------------------------------------------- | ---------------------------------------------------- |
| Best model has Lift > +5%             | Model finds exploitable patterns               | Consider using as a pre-analysis prior               |
| Best model ties majority (Lift ≈ 0%)  | No model adds signal yet                       | Keep accumulating data, re-run weekly                |
| All models have Lift < 0%             | Models are overfitting or features lack signal | Wait for 60+ days or revisit feature engineering     |
| A simple model (LogReg) beats XGBoost | Simpler model generalizes better at small n    | Use the simpler model — it's also more interpretable |

**When to re-run:** Weekly as new labeled days accumulate. The comparison becomes meaningful at ~45 labeled days (25+ predictions) and actionable at 60+ days.

### Experiment Tracking

Each run saves a JSON file to `ml/experiments/` with full metrics for all models. Compare across dates to see if models improve as data grows:

```bash
# View latest experiment
cat ml/experiments/phase2_early_*.json | python3 -m json.tool

# Compare accuracy across runs
grep '"accuracy"' ml/experiments/phase2_early_*.json
```

---

## Part 5: How to Present Results to Others

### The 5-Minute Briefing

When sharing these results with another trader, follow this structure:

**1. The Headline (30 seconds)**

> "We've analyzed 150+ days of 0DTE trading data. Negative GEX days run wider than positive ones. No single flow source yet calls the settlement direction better than chance on the labeled days."

**2. What's Working (1 minute)**

> Show `range_by_regime.png`. Point to the VIX and GEX regimes that separate wide days from narrow ones, and any flow source whose bar in `flow_reliability.png` carries a `*` above 50%.

**3. What's Not Working (1 minute)**

> Show `flow_reliability.png`. Point to the error bars that cross the 50% line: in the 2026-12-14 run every source's interval crosses it, so none carries a `*` and every source is within chance, whether its bar sits above or below 50%.

**4. What We Don't Know Yet (1 minute)**

> "Every group with fewer than 5 days is anecdotal, and the confidence intervals on the rest are wide. The charm pattern rule appears contradicted but may reflect naive vs. Periscope divergence."

**5. Recommended Actions (1.5 minutes)**

> "Three changes: (1) Don't take a directional read from one flow source until its interval clears 50%. (2) Widen strikes when GEX is negative. (3) Re-run at 50+ labeled days before changing anything else."

### The Written Report

When documenting findings for future reference:

```markdown
# ML Analysis Report — [Date]

## Dataset: [N] trading days ([start] to [end])

## Summary

- Widest-range condition: [condition] ([avg] pts, n = [n])
- Most predictive feature of range: [name] (q = [value])

## Key Findings

1. [Rule name] is [CONFIRMED/NOT CONFIRMED] (Cohen's d = X, [size])
2. [Flow source] is [ABOVE CHANCE */BELOW CHANCE */WITHIN CHANCE] (CI [lo%-hi%])
3. Clusters [are/are not] meaningful (permutation p = X)

## Actionable Changes

- [ ] Change 1 (supported by: [evidence])
- [ ] Change 2 (supported by: [evidence])
- [ ] Change 3 (supported by: [evidence])

## Data Gaps

- [Feature] needs N more days before conclusions
- [Cluster/finding] is unstable (stability = X%)

## Next Milestone

- Phase 2 ready at [N] labeled days (est. [date])
```

---

## Part 6: When Not to Trust the Numbers

### Red Flags

| Signal                          | What it means                                       | What to do                                  |
| ------------------------------- | --------------------------------------------------- | ------------------------------------------- |
| n < 10 for any group            | Sample too small for reliable statistics            | Report the finding but don't act on it      |
| CI spans > 40 percentage points | Massive uncertainty                                 | Wait for more data before changing behavior |
| q > 0.10 (FDR-adjusted)         | Could be chance after correcting for multiple tests | Treat as hypothesis, not finding            |
| Permutation p > 0.10            | Clusters no better than random                      | Don't use cluster labels as features        |
| Stability < 70%                 | Removing one day reshuffles clusters                | Clusters are fragile; re-run at 50+ days    |
| Stationarity plot shows trend   | Data regime is shifting                             | Findings may not generalize forward         |

### The Small-n Mindset

At 30 days, every finding is provisional. The right mental model:

- **Strong evidence:** Multiple tests agree, effect is large (d > 0.8), CI is narrow, q < 0.05
- **Suggestive evidence:** Direction is clear but CI is wide, q between 0.05-0.10, moderate effect
- **Hypothesis only:** n < 10, wide CI, q > 0.10, small effect size

As data accumulates (50, 100, 200 days), re-run and watch which findings strengthen vs. vanish.

---

## Part 7: The Pipeline at a Glance

```text
                    ┌──────────────────────────────────────────────────────┐
                    │              14 API Sources (every 5 min)           │
                    │   Market Tide, SPX/SPY/QQQ Flow, ETF Tide, GEX,    │
                    │   Greek Exposure, 0DTE Flow, Strike Profiles        │
                    └────────────────────┬─────────────────────────────────┘
                                         │
                                         v
                    ┌──────────────────────────────────────────────────────┐
                    │          build-features.ts (daily cron)             │
                    │   Raw time series -> T1/T2/T3/T4 checkpoint values  │
                    │   -> flow agreement, GEX regime, charm pattern     │
                    │   -> 80-100 engineered features per day             │
                    └────────────────────┬─────────────────────────────────┘
                                         │
                    ┌────────────────────┼─────────────────────────────────┐
                    │                    │                                 │
                    v                    v                                 v
          ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────────────┐
          │ training_features│  │    outcomes      │  │      day_labels         │
          │  (daily features)│  │ (settlement,     │  │ (range + settlement     │
          │                  │  │  range, VIX      │  │  labels, flow           │
          │                  │  │  close)          │  │  signals)               │
          └────────┬─────────┘  └────────┬─────────┘  └────────┬──────────────┘
                   │                     │                      │
                   └─────────────────────┼──────────────────────┘
                                         │
                                         v
                    ┌──────────────────────────────────────────────────────┐
                    │                 Python ML Scripts                    │
                    │                                                      │
                    │   eda.py ──────> Console report (rule validation,    │
                    │                  feature importance, charm           │
                    │                  patterns, flow reliability)         │
                    │                                                      │
                    │   clustering.py ──> Console report + 2 PNG plots     │
                    │                     (PCA scatter, feature heatmap)   │
                    │                                                      │
                    │   visualize.py ──> 11 PNG plots (correlations,       │
                    │                    regime analysis, timeline,        │
                    │                    stationarity)                     │
                    │                                                      │
                    │   phase2_early.py ──> 5-model walk-forward           │
                    │                       comparison table + experiment  │
                    │                       JSON + SHAP plot (optional)    │
                    └──────────────────────────────────────────────────────┘

    Run analysis:   cd ml && make all        (eda + clustering + visualize)
    Run experiment: cd ml && make early       (Phase 2 multi-model comparison)
    Run everything: cd ml && make full        (health + all + milestones)
```

---

## Milestones Ahead

| Days Accumulated | What Unlocks                   | Action                                                        |
| ---------------- | ------------------------------ | ------------------------------------------------------------- |
| **30 (now)**     | Clustering + EDA (provisional) | Review this guide. Identify 2-3 actionable changes.           |
| **45**           | Phase 2 early experiment       | On hold: it trains on the review grade (see Part 4).          |
| **50**           | Re-run clustering              | Do clusters stabilize? Does permutation p hold?               |
| **60-80**        | Phase 2 full training          | On hold with the grading decision.                            |
| **100**          | Intraday Range Regression      | Enough API-enriched days for range prediction.                |
| **200**          | All models mature              | Clusters are stable, CIs are narrow, Phase 2 calibrated.      |
