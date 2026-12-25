/**
 * System prompt for the ML plot analysis endpoint.
 *
 * This is the cached system prompt used for every plot analysis call.
 * It contains the full source code that generates each plot so Claude
 * can cross-reference visual elements against the code that produced
 * them. The entire prompt is cached with ephemeral TTL — every call after
 * the first reads from cache at ~97% cost reduction.
 *
 * The per-plot user message contains only: plot name directive,
 * underlying findings data, and the base64 PNG image.
 */

import { PLOT_CALIBRATIONS } from './plot-analysis-calibration.js';

// ── Feature Group Definitions (from ml/src/utils/__init__.py) ─

const FEATURE_GROUPS = `
<feature_groups>
Column naming: a _10ct suffix means the value was cut at 10:00 CT, a prev_day_ prefix means the previous trading day's value, and a column with neither whose twin has one is the end-of-day version.
Any saved entry whose "timing" is "end of day (research)", and any plot titled "(end of day, research)", is built from a column known only after 10:00 CT. Treat it as after-the-fact research, never as a morning predictor.

VOLATILITY_FEATURES:
  vix — CBOE Volatility Index (30-day implied vol of SPX options). Higher = wider expected ranges, more premium but more risk.
  vix1d — 1-day VIX. Measures expected move for today only. When vix1d << vix, market expects today to be calmer than the 30-day average (VIX1D inversion = favorable for premium selling).
  vix1d_vix_ratio — VIX1D / VIX. Values < 0.7 signal extreme inversion (historically very favorable for credit spreads). Values > 1.0 signal today is expected to be more volatile than average.
  vix_vix9d_ratio — VIX / VIX9D. Measures the term structure slope of near-term volatility.

GEX_FEATURES_T1T2 (Gamma Exposure at checkpoint 1 and 2):
  gex_oi_t1, gex_oi_t2 — Net gamma exposure from open interest. Positive = dealers long gamma (price suppression, walls reliable). Negative = dealers short gamma (price acceleration, walls may fail).
  gex_vol_t1, gex_vol_t2 — Net gamma from intraday volume. Divergence from OI gamma signals regime change mid-session.
  gex_dir_t1, gex_dir_t2 — Directionalized volume gamma. Combines volume gamma with the direction of the underlying move.

GREEK_10CT_FEATURES (morning-safe, known by 10:00 CT; the greek features the ML models read):
  agg_net_gamma — Aggregate net gamma across all expirations. The macro regime context for per-strike walls. It is read from the day's last greek snapshot, which equals the 10:00 CT snapshot on every multi-snapshot date, so it is known by 10:00 CT.
  dte0_net_charm — Net charm exposure for 0DTE options. Measures how gamma walls evolve with time. Read from the day's last snapshot, as above.
  dte0_charm_pct — Charm as percentage of gamma. High values mean walls are decaying rapidly. Read from the day's last snapshot, as above.
  charm_slope_10ct — Slope of charm across strikes, from the 0DTE ladder as of 10:00 CT. Positive slope below ATM + negative above = CCS-confirming pattern.

GREEK_FEATURES_CORE (the end-of-day record, known only after the close, so no ML model reads it; after-the-fact research only):
  charm_slope — The same slope, from the day's last 0DTE ladder. That ladder also gives the end-of-day charm_pattern that the range and GEX plots use. The other greek columns are known by 10:00 CT and sit in the group above.
  A plot that sets it against the same day's outcome compares that day's final ladder with how the day ended. That describes the day after the fact. It is not a signal anyone had at 10:00 CT, so do not present it as one.

DARK_POOL_10CT_FEATURES (morning-safe, cut at 10:00 CT; the dark pool features the ML models read):
  dp_total_premium_10ct — Total dark pool block trade premium ($) printed by 10:00 CT. Large values indicate heavy institutional positioning.
  dp_cluster_count_10ct — Number of distinct dark pool price clusters among those prints. More clusters = more institutional consensus on levels.
  dp_top_cluster_dist_10ct — Distance (pts) from price to the largest dark pool cluster. Close clusters act as immediate support/resistance.
  dp_support_premium_10ct — Premium at buyer-initiated dark pool levels (structural support).
  dp_resistance_premium_10ct — Premium at seller-initiated dark pool levels (structural resistance).
  dp_support_resistance_ratio_10ct — Support / Resistance premium ratio. Values > 1 = more support than resistance (bullish structure).
  dp_concentration_10ct — Fraction of the premium in the top cluster. High concentration = single dominant institutional level.

DARK_POOL_FEATURES (the SAME seven figures over every print of the day, known only after the close, so no ML model reads them; after-the-fact research only):
  dp_total_premium, dp_cluster_count, dp_top_cluster_dist, dp_support_premium, dp_resistance_premium, dp_support_resistance_ratio, dp_concentration — Each means what its _10ct version means above, over the whole day's prints.
  A plot that sets one of these against the same day's outcome compares that day's own prints with how it ended. That describes the day after the fact. It is not a signal anyone had at 10:00 CT, so do not present it as one.

OPTIONS_VOLUME_FEATURES (morning-safe, all known at 10:00 CT; the only options-volume features the ML models read):
  opt_call_oi, opt_put_oi — Today's open interest for calls and puts, as of today's open.
  opt_oi_pcr — Today's open-interest put/call ratio, as of the open. Structural positioning bias.
  prev_day_opt_call_volume, prev_day_opt_put_volume — The previous trading day's final call/put option volume.
  prev_day_opt_call_premium, prev_day_opt_put_premium — The previous trading day's dollar premium traded.
  prev_day_opt_bullish_premium, prev_day_opt_bearish_premium — The previous trading day's premium classified by trade direction (ask-side vs bid-side).
  prev_day_opt_call_vol_ask, prev_day_opt_put_vol_bid — The previous trading day's volume at ask (bullish) and bid (bearish).
  prev_day_opt_vol_pcr — The previous trading day's volume put/call ratio. Values > 1 = more puts than calls were traded.
  prev_day_opt_premium_ratio — The previous trading day's bullish / (bullish + bearish) premium, between 0 and 1. Values > 0.5 = more of the classified premium was bullish. It is not a call premium / put premium ratio.
  prev_day_opt_call_vol_vs_avg30, prev_day_opt_put_vol_vs_avg30 — The previous trading day's volume relative to its 30-day average (the average leaves out the day itself). Values > 2 = unusually heavy activity.

OPTIONS_VOLUME_EOD_FEATURES (the SAME day's end-of-day totals, known only after the close, so no ML model reads them; after-the-fact research only):
  opt_call_volume, opt_put_volume — The day's total call/put option volume.
  opt_call_premium, opt_put_premium — The day's dollar premium traded.
  opt_bullish_premium, opt_bearish_premium — The day's premium classified by trade direction (ask-side vs bid-side).
  opt_call_vol_ask, opt_put_vol_bid — The day's volume at ask (bullish) and bid (bearish).
  opt_vol_pcr — The day's volume put/call ratio. Values > 1 = more puts than calls were traded.
  opt_premium_ratio — The day's bullish / (bullish + bearish) premium, between 0 and 1. Values > 0.5 = more of the classified premium was bullish. It is not a call premium / put premium ratio.
  opt_call_vol_vs_avg30, opt_put_vol_vs_avg30 — The day's volume relative to its 30-day average. Values > 2 = unusually heavy activity.
  A plot that sets one of these against the same day's outcome compares that day's own totals with how it ended. That describes the day after the fact. It is not a signal anyone had at 10:00 CT, so do not present it as one.

PCR_10CT_FEATURES (morning-safe, cut at 10:00 CT; the put/call ratio features the ML models read):
  pcr_open — The first put/call ratio reading of the day, taken by 10:00 CT.
  pcr_trend_t1_t2 — the PCR direction from checkpoint 1 to 2. A 64%/31% UP split on the first 27 days did not hold on 175 days (57% vs 52%, p = 0.65), so it carries no directional signal.
  pcr_max_10ct, pcr_min_10ct, pcr_range_10ct, pcr_spike_count_10ct — The highest and lowest put/call ratio, their range, and the number of PCR spikes, over the readings made by 10:00 CT.

IV_PCR_FEATURES (end-of-day figures and the retired IV monitor, so no ML model reads any of them; after-the-fact research only):
  iv_open — Implied volatility at market open. Retired (source stopped 2026-04-30).
  iv_max — Peak IV during the session.
  iv_range — IV high minus low. Wide range = volatile IV regime.
  iv_crush_rate — Rate of IV decline from peak. Fast crush = favorable for premium sellers.
  iv_spike_count — Number of IV spikes during the session.
  iv_at_t2 — IV level at checkpoint 2 (mid-morning). Retired (source stopped 2026-04-30).
  pcr_max, pcr_min, pcr_range, pcr_spike_count — The same four put/call ratio figures over every reading of the day, known only after the close.
  Every IV column comes from the IV monitor, which has had no writer since 2026-04-30, so it has values only up to then. Apart from the two morning values, the IV figures cover the whole session.
  A plot that sets one of these against the same day's outcome compares that day's own figures with how it ended. That describes the day after the fact. It is not a signal anyone had at 10:00 CT, so do not present it as one.

MAX_PAIN_FEATURES:
  max_pain_0dte — Despite its name, the max pain of the nearest monthly SPX expiry on or after the day (Unusual Whales lists SPX monthlies only), not the day's 0DTE expiry. Fetched by the after-close feature build; whether Unusual Whales computes it from that morning's or that evening's open interest is undocumented.
  max_pain_dist — max_pain_0dte minus the SPX open (pts). Negative = the open was above that max pain.

OI_CHANGE_FEATURES:
  oic_net_oi_change — Net change in open interest (new positions being opened).
  oic_call_oi_change, oic_put_oi_change — Directional OI changes.
  oic_oi_change_pcr — Put/call ratio of OI changes.
  oic_net_premium — Net premium of OI changes.
  oic_ask_ratio — Fraction of OI changes at the ask (aggressive buying).
  oic_multi_leg_pct — Fraction of changes from multi-leg strategies (institutional).
  oic_top_strike_dist — Distance to the strike with the largest OI change.
  oic_concentration — How concentrated OI changes are at a single strike.

VOL_SURFACE_PREV_DAY_FEATURES (morning-safe, the previous trading day's value; the vol surface feature the ML models read):
  prev_day_iv_rank — IV percentile rank over 52 weeks, as of the previous trading day. High rank = elevated vol environment.

VOL_SURFACE_FEATURES (the SAME day's vol surface, read after the close, so no ML model reads it; after-the-fact research only):
  iv_ts_slope_0d_30d — IV term structure slope (0DTE vs 30DTE). Steep slope = market expects near-term vol.
  iv_ts_contango — Whether the IV term structure is in contango (normal) or backwardation (stressed).
  iv_ts_spread — Spread between 0DTE and 30DTE IV.
  uw_rv_30d — 30-day realized volatility.
  uw_iv_rv_spread — IV minus RV spread. Positive = IV-rich (premium sellers overcompensated).
  uw_iv_overpricing_pct — How much IV exceeds RV as a percentage. Higher = better for premium selling.
  iv_rank — IV percentile rank over 52 weeks, for the day itself. High rank = elevated vol environment.
  A plot that sets one of these against the same day's outcome compares that day's own figures with how it ended. That describes the day after the fact. It is not a signal anyone had at 10:00 CT, so do not present it as one.
</feature_groups>
`;

// ── Source Code Blocks (extracted from Python scripts) ────────
//
// DRIFT RISK: these blocks are hand-abridged copies of functions in
// ml/src/visualize.py and ml/src/clustering.py (mostly; also flow_eda.py,
// nope_eda.py and pin_analysis.py), and nothing checks them
// against those files, except for the pin blocks and the pin guidance, which
// api/__tests__/plot-analysis-prompts.test.ts compares with
// ml/src/pin_analysis.py: SRC_PIN_TIME_DECAY's copy of CHECKPOINTS; the label
// and layout lines that SRC_PIN_TIME_DECAY and SRC_PIN_COMPOSITE quote (the
// test finds each one in that file, the composite bar's "1DTE: <k> of <n>"
// line among them); COMPOSITE_CONC_THRESHOLD's value, the direction of its rule
// and the percent the pin_composite description gives for it; the keys, fields
// and verdicts PIN_READING_NOTE names, with the lines that compute and store
// the anchor-vs-price fields (diff = anchor - price, the mean_diff and
// hl_estimate lines, the rounded hl, and the line that stores no p for an
// untested comparison); the two lines of SRC_PIN_SETTLEMENT that compute the
// scatter's x value (prox_pred and error = prox_pred - settlement), whose sign
// the pin_settlement description states; and how the Plot 2 loop and the stored
// rates read the 2:30 PM CT snapshot. The other blocks are not checked. When a
// plot changes there, change its block here too, or the analysis reads code
// that no longer produced the picture.
// Last synced for the pin_settlement x-axis sign (2026-12-25, As run, step 3 of
// docs/superpowers/specs/2026-12-24-pin-composite-one-rule.md), the pin
// composite's one fixed threshold and the write-up guidance that follows it
// (2026-12-24, Phase 1 of docs/superpowers/specs/
// 2026-12-24-pin-composite-one-rule.md), the pin drop-close readings and the
// test of the pin against the price (2026-12-23, Phase 1 Tasks 1 to 3 of
// docs/superpowers/specs/2026-12-23-pin-drop-close-readings.md), the pin
// snapshot fallback that stops before the close
// (2026-12-23, Phase 1c of docs/superpowers/specs/
// 2026-12-22-pin-fallback-before-close.md), the pin checkpoints on the
// Central clock (2026-12-22,
// Phase 2 of docs/superpowers/specs/
// 2026-12-22-pin-checkpoints-central-clock.md), the pin_settlement and
// pin_composite guidance on the SPXW
// open-interest predictors (2026-12-22, Phase 2e of
// docs/superpowers/specs/2026-12-21-pin-max-pain-oi-0dte.md), the
// pin_time_decay title (2026-12-20, T6 of
// docs/superpowers/specs/
// 2026-12-20-plot-writeup-test-reading-and-pin-charts.md), the
// flow_reliability source figures (2026-12-19,
// wilson_star_bounds in ml/src/utils/__init__.py and eda.save_findings in
// ml/src/eda.py, which store each drawn source's counts, Wilson interval,
// printed percent and star thresholds as eda.flow_reliability; the guidance
// below sends the write-up to them, and the bar colors compare the whole percent
// a bar prints, in docs/superpowers/specs/
// 2026-12-18-flow-reliability-intervals.md), the flow_by_vix bar figures
// (2026-12-18, flow_hits_by_vix in ml/src/utils/__init__.py and
// eda.save_findings in ml/src/eda.py, which store
// each drawn bar's counts and Wilson interval as eda.flow_by_vix; the guidance
// below sends the write-up to them, in docs/superpowers/specs/
// 2026-12-18-flow-by-vix-bar-data.md), the flow_by_vix bar labels and legend
// move (2026-12-17, plot_flow_by_vix) and the flow_reliability relabel
// (2026-12-17, phase 4a of docs/superpowers/specs/
// 2026-12-14-rule8-rescore-numbers.md), on top of the
// flow-sign readers (2026-12-14, docs/superpowers/specs/
// 2026-12-14-flow-sign-readers.md), the pulled grade outputs
// (2026-12-04, docs/superpowers/specs/
// 2026-12-04-ml-pull-hindsight-grade-outputs-design.md), the retired outputs
// (task 15 of the morning-features plan, 2026-12-04), the 10:00 CT features
// (tasks 9 to 11, 2026-12-02) and the options-volume sync (phase 3a/3b,
// 2026-11-26):
//   - the pin_settlement description says which way the scatter's x-axis runs
//     (2026-12-25, As run, step 3 of docs/superpowers/specs/
//     2026-12-24-pin-composite-one-rule.md): x is the prox centroid minus the
//     settlement, in pts, so a point left of 0 is a day the centroid sat below
//     settlement and a point right of 0 a day it sat above. Two write-ups in a
//     row had called the -78 pt day "centroid above settlement". Before, the
//     description said only "signed pts from settlement". SRC_PIN_SETTLEMENT now
//     shows the two lines that compute x (prox_pred = prof_0["prox_centroid"]
//     and error = prox_pred - settlement) ahead of the scatter loop. A test
//     reads those lines, and the scatter that draws error, in pin_analysis.py;
//   - the pin guidance follows the one fixed composite threshold (2026-12-24,
//     D5 of docs/superpowers/specs/2026-12-24-pin-composite-one-rule.md): the
//     pin_composite description names the composite bar's third label line,
//     "1DTE: <k> of <n>", and says the threshold is fixed in the code; its item
//     (1) points to that line for the days switched, in place of the clause
//     that no count was shown, and never infers a count or share of days from
//     bar heights or from two bars that print the same value; rule (a) of
//     PIN_READING_NOTE adds "or from two figures that print the same value"
//     and names a count the chart labels ("k of n") among the sources of a
//     share of days, in generic words that name no plot;
//     its parenthetical after mean_diff, ci95 and hl_estimate defines them on
//     the per-day difference d, with hl_estimate the median of the pairwise
//     averages of d (each day also paired with itself); its no_better
//     statement advises neither keeping the centroid nor switching to the price
//     as the primary anchor; and pin_time_decay item (1) says no test checks
//     the change between two checkpoints, so the write-up gives its size in
//     points. A test reads the third label line and the mean_diff and
//     hl_estimate lines in pin_analysis.py;
//   - pin_analysis.py reads no 3:00 PM CT close since 2026-12-23: CHECKPOINTS
//     ends at T-30min (14:30), so SRC_PIN_TIME_DECAY copies four checkpoints, the
//     pin_time_decay description says 4 checkpoints, ending at T-30min, with no
//     reading at the close, and its item (2) reads the T-30min point, which is
//     the stored prox_centroid avg_distance over the same days. It also stores
//     snapshot_price_baseline and prox_centroid_vs_snapshot_price (D7b), so
//     pin_settlement item (1) points to them (they cover the stored rates' days,
//     not the chart's), and all three pin guidances carry PIN_READING_NOTE: the
//     share-of-days rule, the tier note and the best-anchor rule that sets a
//     claim against the verdict and p of that test. The opening paragraph of
//     <analysis_framework> tells every write-up never to mention or quote the
//     guidance or the rules. A test reads the stored keys, the verdict values
//     and the shared Plot 2 and stored-rate reads in pin_analysis.py;
//   - the pin guidance now rules out four mistakes the first re-run made
//     (2026-12-23): pin_composite says a higher concentration threshold
//     switches MORE days to 1DTE (the code sends a day to 1DTE when its
//     concentration is below COMPOSITE_CONC_THRESHOLD, 0.40), that nothing shows
//     on how many days the rule switched (2026-12-23 wording; the 2026-12-24
//     bullet above replaces it with the pointer to the 1DTE line), and that two
//     bars printing the same value are equal at the printed precision only;
//     pin_time_decay says the stored rates read the 2:30 PM CT snapshot alone,
//     with no 2:00 PM CT fallback, and that an equal n does not show two points
//     cover the same days; all three carry
//     PIN_DAY_COUNTS_NOTE (pin_analysis.n_days and the chart counts come from
//     the strike data and outcomes, dataset.total_days from the feature dataset,
//     so a gap is no fault), which PIN_READING_NOTE follows directly. A test
//     reads the direction of the COMPOSITE_CONC_THRESHOLD rule in
//     pin_analysis.py;
//   - pin_analysis.py reads sections 6 to 8 and the pin_composite plot at 2:30
//     PM CT, else 2:00 PM CT (SNAP_CASCADE, no 3:00 or 3:15 PM fallback), on the
//     days that have one in both 0DTE and 1DTE (shared_dte_days), and its
//     pin_settlement tier is MEDIUM for a day with no 1DTE snapshot at either
//     time, so the pin_composite guidance (items 4 and 5) and the pin_settlement
//     MEDIUM tier say so. Plot 2 labels each point "{val:.1f} (n={n_days})" and
//     sets ax.margins(x=0.12) and ax.set_ylim(top=max(cp_avg_dists) * 1.15), and
//     Plot 3 labels each bar "n={n_days}" inside it, so SRC_PIN_TIME_DECAY and
//     SRC_PIN_COMPOSITE quote those lines and the two descriptions and the
//     pin_time_decay item (4) name the day counts (2026-12-23). Plot 2 kept the
//     final snapshot (3:00 PM CT) as a closing-time reading then (Q2); the first
//     entry in this list drops it;
//   - pin_analysis.py reads every pin checkpoint at a Central clock time
//     (CHECKPOINTS: 11:00, 13:00, 14:00 and 14:30 CT, with the 15:00 one dropped
//     on 2026-12-23; the pin_settlement scatter takes 14:30, then 14:00 on a day
//     without it), so SRC_PIN_TIME_DECAY
//     copies that CHECKPOINTS (the one copy a test compares with
//     pin_analysis.py) and the pin_settlement and pin_time_decay text
//     name each checkpoint by its Central time. The fixed-UTC explanation is
//     gone, with the final-snapshot-at-the-ET-close and the
//     different-ET-time-by-season caveats; pin_composite quotes no CHECKPOINTS
//     label, only the 2:30 and 2:00 PM CT snapshot times (2026-12-22);
//   - the pin_settlement and pin_composite guidance each end with one sentence
//     (PIN_OI_PREDICTORS_NOTE) on spxw_max_pain, spxw_oi_pin and
//     spxw_oi_centroid, which pin_analysis.py stores in pin_accuracy_by_method
//     beside the gamma methods: open-interest predictors, not gamma methods,
//     whose n_days can be smaller (2026-12-22, Phase 2e);
//   - the pin_time_decay chart is titled "Avg Distance to Settlement by
//     Checkpoint", which matches its y label, in both the plot code and the
//     excerpt (2026-12-20, the second set_title call in generate_plots in
//     ml/src/pin_analysis.py);
//   - eda.save_findings stores each drawn flow_reliability source as
//     eda.flow_reliability[source label] with correct, total, rate, wilson_95,
//     printed_pct, star_at_or_above and star_at_or_below (the star thresholds
//     from wilson_star_bounds), and the bar colors compare printed_pct, the
//     whole percent the bar prints (2026-12-19);
//   - the flow_by_vix counts come from flow_hits_by_vix, and eda.save_findings
//     stores each drawn bar as eda.flow_by_vix[source label][VIX bucket] with
//     correct, total, rate and wilson_95 (2026-12-18);
//   - the flow_by_vix bars each carry a whole-percent accuracy label with no day
//     count, and its legend (the VIX Regime colors and the "Coin flip (50%)"
//     line) sits outside the axes, to the right (2026-12-17, plot_flow_by_vix in
//     ml/src/visualize.py);
//   - the flow_reliability legend reads "Above chance", "Near chance" and
//     "Below chance", and its footer names only a source whose 95% interval
//     excludes 50%, with no "Trust" or "Fade": the colors follow the point
//     estimate and only the star marks a difference from chance;
//   - the three flow plots (flow_reliability, flow_by_vix, nope_mt_agreement)
//     score a source on the sign of NCP - NPP through flow_hits and
//     flow_leans_up in ml/src/utils/__init__.py, not on NCP alone;
//   - the review grade reaches no chart. Eight charts built on it are gone
//     (the six visualize charts, the backtest equity curve and the P&L
//     distribution), with their blocks and findings sections; the five charts
//     that carried it as a panel, a color or a marker are drawn without it:
//     gex_vs_range and dark_pool_vs_range are one scatter each, cone_consumption
//     is one histogram of every day with the figure, prev_day_transition keeps
//     both scatters with plain dots, and the timeline colors a bar orange from
//     day_range_pts of 100 or more (EXTREME_RANGE_PTS), not from a grade or
//     range_category;
//   - the phase2_shap block is gone with its image;
//   - the two end-of-day NOPE plots (flips and cumulative delta) carry
//     "(end of day, research)" in their titles;
//   - the cluster heatmap reads prev_day_opt_vol_pcr, charm_slope_10ct and
//     dp_support_resistance_ratio_10ct, and no iv_open;
//   - the same-day PCR is labeled end of day in both the correlation heatmap
//     and the stationarity plot, and the same-day premium ratio only in the
//     correlation heatmap;
//   - the correlation heatmap also labels the charm slope, the dark-pool
//     columns and the IV crush rate (EOD), and iv_open (retired);
//   - the charm-pattern panels, the stationarity panels for the dark pool and
//     iv_open, and the dark-pool plot carry the same notes.

const SRC_CORRELATIONS = `def plot_correlation_heatmap(df: pd.DataFrame) -> None:
    features = [
        "vix", "vix1d", "vix1d_vix_ratio",
        "gex_oi_t1", "gex_dir_t1", "gex_vol_t1",
        "agg_net_gamma", "charm_slope", "dte0_charm_pct",
        "flow_agreement_t1", "mt_ncp_t1",
        "spx_ncp_t1", "spy_ncp_t1", "qqq_ncp_t1",
        "spy_etf_ncp_t1",
        "dp_total_premium", "dp_support_resistance_ratio",
        "dp_concentration",
        "opt_vol_pcr", "opt_premium_ratio",
        "iv_open", "iv_crush_rate",
        "max_pain_dist",
        "day_range_pts",
    ]
    available = [f for f in features if f in df.columns]
    subset = df[available].dropna(axis=0, how="all").astype(float)

    labels = {
        "vix1d_vix_ratio": "VIX1D/VIX",
        "gex_oi_t1": "GEX OI", "gex_dir_t1": "GEX Dir",
        "gex_vol_t1": "GEX Vol", "agg_net_gamma": "Agg Gamma",
        "charm_slope": "Charm Slope (EOD)", "dte0_charm_pct": "0DTE Charm%",
        "flow_agreement_t1": "Flow Agree", "mt_ncp_t1": "Mkt Tide",
        "spx_ncp_t1": "SPX Flow", "spy_ncp_t1": "SPY Flow",
        "qqq_ncp_t1": "QQQ Flow", "spy_etf_ncp_t1": "SPY ETF",
        "dp_total_premium": "DP Premium (EOD)",
        "dp_support_resistance_ratio": "DP S/R Ratio (EOD)",
        "dp_concentration": "DP Conc. (EOD)",
        "opt_vol_pcr": "Opt PCR (EOD)", "opt_premium_ratio": "Prem Ratio (EOD)",
        "iv_open": "IV Open (retired)", "iv_crush_rate": "IV Crush (EOD, retired)",
        "max_pain_dist": "Max Pain Dist", "day_range_pts": "Day Range",
    }

    corr = subset.corr()
    corr = corr.rename(index=labels, columns=labels)

    fig, ax = plt.subplots(figsize=(14, 12))
    mask = np.triu(np.ones_like(corr, dtype=bool))
    sns.heatmap(corr, mask=mask, annot=True, fmt=".2f", cmap="RdBu_r",
                center=0, vmin=-1, vmax=1, square=True, ax=ax,
                linewidths=0.5, annot_kws={"size": 8},
                cbar_kws={"shrink": 0.8})
    ax.set_title("Feature Correlations (incl. End-of-Day Dark Pool, Options, Charm Slope, IV)")`;

const SRC_RANGE_BY_REGIME = `def plot_range_by_regime(df: pd.DataFrame) -> None:
    has_range = df[df["day_range_pts"].notna()].copy()
    has_range["day_range_pts"] = has_range["day_range_pts"].astype(float)

    fig, axes = plt.subplots(1, 3, figsize=(16, 5))

    # Panel 1: By charm pattern
    charm_data = has_range[has_range["charm_pattern"].notna()]
    order = ["all_negative", "mixed", "ccs_confirming",
             "pcs_confirming", "all_positive"]
    order = [o for o in order if o in charm_data["charm_pattern"].values]
    sns.boxplot(data=charm_data, x="charm_pattern", y="day_range_pts",
                order=order, ...)
    sns.swarmplot(data=charm_data, x="charm_pattern", y="day_range_pts",
                  order=order, color="white", ...)
    ax.set_title("Range by Charm Pattern (EOD)")

    # Panel 2: By VIX regime
    has_vix["VIX Regime"] = pd.cut(has_vix["vix_f"],
        bins=[0, 18, 22, 26, 50],
        labels=["<18 (Low)", "18-22 (Normal)",
                "22-26 (Elevated)", ">26 (High)"])
    sns.boxplot(data=has_vix, x="VIX Regime", y="day_range_pts", ...)

    # Panel 3: By GEX regime
    has_gex["gex_f"] = has_gex["gex_oi_t1"].astype(float) / 1e9
    has_gex["GEX Regime"] = pd.cut(has_gex["gex_f"],
        bins=[-200, -50, 0, 200],
        labels=["Deep Neg (<-50B)", "Mild Neg (-50 to 0)",
                "Positive (>0)"])
    sns.boxplot(data=has_gex, x="GEX Regime", y="day_range_pts", ...)

    fig.suptitle("What Drives Day Range?")`;

const SRC_FLOW_RELIABILITY = `def plot_flow_reliability(df: pd.DataFrame) -> None:
    has_flow = df[df["settlement_direction"].notna()].copy()

    # (column prefix, label)
    sources = [
        ("spy_etf", "SPY ETF Tide"),
        ("qqq_etf", "QQQ ETF Tide"),
        ("mt", "Market Tide"),
        ("qqq", "QQQ Net Flow"),
        ("zero_dte", "0DTE Index"),
        ("spy", "SPY Net Flow"),
        ("spx", "SPX Net Flow"),
    ]

    # For each source: compute directional accuracy
    for prefix, label in sources:
        # hits = (correct, scored) at T1, or None. A source's side is the sign
        # of NCP - NPP (net call premium minus net put premium). A day where
        # they are equal, or either is missing, is not scored. None (source
        # skipped) under 5 scored days.
        hits = flow_hits(has_flow, prefix)
        if hits is None:
            continue
        correct, total = hits
    # Wilson confidence intervals computed per source
    # Significant if CI excludes 0.50
    # eda.save_findings stores each drawn source as eda.flow_reliability[label] with
    # correct, total, rate, wilson_95, printed_pct, star_at_or_above and
    # star_at_or_below, keyed by the source label above, e.g.
    # eda.flow_reliability["SPX Net Flow"]. rate and wilson_95 are fractions, not
    # percent, and wilson_95 is the Wilson 95% interval [low, high] of correct/total.
    # printed_pct is the whole percent on the bar. star_at_or_above is the fewest
    # correct calls out of total that earn a * above 50%, and star_at_or_below the
    # most that earn one below 50%, both at that source's total

    # acc = correct / total
    # Colors by point estimate alone, compared on the whole percent the bar prints,
    # round(acc * 100), not on the unrounded rate: green (55% or more), gray
    # (45-55%), red (under 45%); a bar printing "55%" is green and one printing
    # "45%" is gray. Only the * marks a difference from chance
    # Legend: "Above chance (55%+)", "Near chance (45–55%)", "Below chance (under 45%)"
    # Horizontal bar chart sorted by accuracy ascending
    # 50% "coin flip" reference line
    # Bar labels: "<pct>% (n=<days>)*" format, pct = round(acc * 100)
    # Footer: "95% interval above 50%: X, Y | 95% interval below 50%: Z | * = 95% interval excludes 50%. A bar without * is within chance, whatever its color."`;

const SRC_GEX_VS_RANGE = `def plot_gex_vs_range(df: pd.DataFrame) -> None:
    subset = df[["gex_oi_t1", "day_range_pts", "charm_pattern"]].dropna()
    # Skips if fewer than 5 days
    subset["gex_b"] = subset["gex_oi_t1"].astype(float) / 1e9
    subset["range"] = subset["day_range_pts"].astype(float)

    fig, ax = plt.subplots(figsize=(8, 6))

    # One scatter, colored by charm pattern
    for pattern in sorted(subset["charm_pattern"].unique()):
        mask = subset["charm_pattern"] == pattern
        color = CHARM_COLORS.get(pattern, COLORS["gray"])
        ax.scatter(subset.loc[mask, "gex_b"],
                   subset.loc[mask, "range"], c=color, label=pattern, ...)
    ax.axvline(x=0, color="#555", linestyle="--")
    ax.set_xlabel("GEX OI at T1 (billions)")
    ax.set_ylabel("Day Range (pts)")
    ax.set_title("GEX vs Range, by Charm Pattern (EOD)")

    fig.suptitle("GEX Regime and Day Outcomes")`;

const SRC_TIMELINE = `def plot_timeline(df: pd.DataFrame) -> None:
    has_data = df[df["day_range_pts"].notna()].copy()
    fig, axes = plt.subplots(4, 1, figsize=(16, 12), sharex=True)

    # Panel 1: Day range bars
    #   Orange = day_range_pts >= EXTREME_RANGE_PTS (100), blue otherwise
    #   The color comes from day_range_pts, not from range_category, which is
    #   NULL on every day after 2026-04-20
    #   Cyan dashed line = average range, legend "Avg X pts"
    #   Title: "Daily Overview"

    # Panel 2: VIX and VIX1D line charts
    #   Red line = VIX, Cyan line = VIX1D
    #   Orange dotted = caution (22), Red dotted = stop (26)

    # Panel 3: GEX OI bars (billions)
    #   Green = positive, Red = negative
    #   Red dotted at -50B (deep negative threshold)

    # Panel 4: Flow Agreement bars (of 9 sources)
    #   Green >= 6, Blue >= 4, Red < 4
    #   Orange dotted at 4 (minimum consensus threshold)

    # X-axis: date labels (MM/DD format)
    # Footer: "N days  |  avg range X pts  |  orange bar = range of 100 pts or more"`;

const SRC_DAY_OF_WEEK = String.raw`def plot_day_of_week(df: pd.DataFrame) -> None:
    has_range = df[df["day_range_pts"].notna()].copy()
    has_range["dow"] = has_range["day_of_week"].astype(int)
    day_names = {1: "Mon", 2: "Tue", 3: "Wed", 4: "Thu", 5: "Fri"}

    fig, ax = plt.subplots(figsize=(8, 5))
    order = ["Mon", "Tue", "Wed", "Thu", "Fri"]
    palette = [red, blue, green, orange, purple]

    sns.boxplot(data=has_range, x="day_name", y="range",
                order=order, ...)
    sns.swarmplot(data=has_range, x="day_name", y="range",
                  order=order, color="white", ...)

    # Labels: "avg X / med Y\nn=Z" above each box
    ax.set_title("Range by Day of Week")`;

const SRC_STATIONARITY = `def plot_stationarity(df: pd.DataFrame) -> None:
    features = {
        "vix": ("VIX", red),
        "gex_oi_t1": ("GEX OI (B)", green),       # scaled /1e9
        "day_range_pts": ("Day Range (pts)", blue),
        "flow_agreement_t1": ("Flow Agreement", orange),
        "dp_total_premium": ("DP Premium (EOD)", purple), # scaled /1e6
        "opt_vol_pcr": ("Options PCR (end of day)", cyan),
        "iv_open": ("IV Open (retired)", pink),
    }

    # One panel per feature, all sharing x-axis
    # Each panel shows:
    #   - Raw values (light, with dots)
    #   - Rolling mean (bold line, window=min(10, n//3))
    #   - Overall mean reference (dotted horizontal)
    #   - For a column in POST_CUT_COLUMNS (here dp_total_premium and
    #     opt_vol_pcr), a panel title:
    #     "End-of-day total: not known at 10:00 CT"
    #   - For a column in RETIRED_COLUMNS (here iv_open), a panel title:
    #     "Retired: source stopped 2026-04-30"
    # X-axis: date labels

    fig.suptitle("Feature Stationarity Check (Rolling Means)")`;

const SRC_DARK_POOL_VS_RANGE = `def plot_dark_pool_vs_range(df: pd.DataFrame) -> None:
    """Dark pool premium vs range, colored by S/R ratio."""
    has_data["dp_m"] = has_data["dp_total_premium"].astype(float) / 1e9
    has_data["range"] = has_data["day_range_pts"].astype(float)
    # Skips if fewer than 5 days

    fig, ax = plt.subplots(figsize=(8, 6))

    # One scatter, colored by support/resistance ratio
    # Green = support > resistance (S/R ratio > 1.0)
    # Red = resistance >= support (S/R ratio <= 1.0)
    # Legend: "Support > Resist (n=...)" and "Resist >= Support (n=...)"
    ax.set_xlabel("Dark Pool Total Premium, end of day ($B)")
    ax.set_ylabel("Day Range (pts)")
    ax.set_title("DP Premium (EOD) vs Range, by S/R Ratio")

    fig.suptitle("Dark Pool Institutional Activity (End of Day) and Day Outcomes")`;

const SRC_CONE_CONSUMPTION = String.raw`def plot_cone_consumption(df: pd.DataFrame) -> None:
    """Distribution of the opening-range cone consumed at entry, over every day
    that has the figure."""
    # Uses "opening_range_pct_consumed" feature
    has_data = df[df["opening_range_pct_consumed"].notna()].copy()
    # Skips if fewer than 5 days
    has_data["cone_pct"] = has_data["opening_range_pct_consumed"].astype(float)

    fig, ax = plt.subplots(figsize=(8, 5))

    bins = np.arange(0, 1.1, 0.1)
    ax.hist(has_data["cone_pct"], bins=bins, color=blue, alpha=0.7,
            label=f"All days (n={len(has_data)})", edgecolor="#333")
    ax.axvline(x=0.65, color=orange, linestyle="--", alpha=0.6,
               label="65% consumed")
    # x=0.65 lies inside the 0.6-0.7 bin: no bar edge sits on the line
    ax.set_xlabel("Cone % Consumed at Entry")
    ax.set_ylabel("Days")
    ax.set_title("Cone Consumption Distribution")

    fig.suptitle("How Much of the Opening Cone Is Used at Entry")`;

const SRC_PREV_DAY_TRANSITION = `def plot_prev_day_transition(df: pd.DataFrame) -> None:
    fig, axes = plt.subplots(1, 2, figsize=(14, 6))

    # Left: prev day range vs today's range
    # Blue dots
    # Diagonal "same range" reference line
    ax.set_title("Range Persistence: Yesterday -> Today")

    # Right: prev day VIX change vs today's range
    # Red dots = positive VIX change (vol rising)
    # Green dots = negative VIX change (vol falling)
    # Vertical line at x=0
    ax.set_title("VIX Momentum -> Today's Range")

    fig.suptitle("Does Yesterday Predict Today?")`;

const SRC_CLUSTERS_PCA = `def save_plots(X_pca, labels, k, df) -> None:
    # PCA scatter (PC1 vs PC2)
    fig, ax = plt.subplots(1, 1, figsize=(10, 7))
    colors = ["#e74c3c", "#3498db", "#2ecc71", "#f39c12", "#9b59b6"]

    for i in range(k):
        mask = labels == i
        ax.scatter(X_pca[mask, 0], X_pca[mask, 1],
                   c=colors[i % len(colors)],
                   label=f"Cluster {i} (n={mask.sum()})",
                   s=80, alpha=0.8, edgecolors="white")

        # 95% confidence ellipse (chi-squared with 2 dof at 0.05)
        _draw_confidence_ellipse(ax, X_pca[mask, 0],
                                 X_pca[mask, 1], colors[i])

        # Date annotations (MM/DD) on each point
        for j, (x, y) in enumerate(zip(X_pca[mask, 0], X_pca[mask, 1])):
            ax.annotate(dates[j].strftime("%m/%d"), (x, y), ...)

    # Preprocessing: Pipeline([
    #   SimpleImputer(strategy="median"),
    #   StandardScaler(),
    #   PCA(n_components=0.85, random_state=42)
    # ])
    # ~100+ features -> N PCA components capturing 85% variance
    # K-Means with n_init=20, random_state=42

    ax.set_title(f"Day Type Clusters (k={k}, PCA projection)")`;

const SRC_CLUSTERS_HEATMAP = `def save_plots(X_pca, labels, k, df) -> None:
    # Cluster feature heatmap
    summary_features = [
        "vix", "vix1d_vix_ratio", "gex_oi_t1",
        "flow_agreement_t1", "charm_slope_10ct", "agg_net_gamma",
        "dp_support_resistance_ratio_10ct", "prev_day_opt_vol_pcr",
    ]

    means = df_c.groupby("cluster")[available].mean().astype(float)
    # Z-score the means: (means - means.mean()) / means.std()
    means_z = (means - means.mean()) / means.std()

    fig2, ax2 = plt.subplots(1, 1, figsize=(8, max(3, k * 1.2)))
    im = ax2.imshow(means_z.values, cmap="RdBu_r", aspect="auto",
                    vmin=-2, vmax=2)
    ax2.set_title("Cluster Feature Profiles (z-scored)")`;

const SRC_PIN_SETTLEMENT = `# Pin settlement plot generation:
    # Each day's x value: the prox centroid minus the settlement, so a point
    # left of 0 is a day the centroid sat below settlement
    prox_pred = prof_0["prox_centroid"]
    error = prox_pred - settlement

    # Scatter of prox-centroid prediction error vs abs error
    fig, ax = plt.subplots(figsize=(10, 7))

    for tier in ("HIGH", "MEDIUM", "LOW"):
        subset = conf_df[conf_df["confidence"] == tier]
        ax.scatter(subset["error"], subset["error"].abs(),
                   c=conf_colors[tier],
                   label=f"{tier} ({len(subset)})")

    # Reference bands:
    ax.axhspan(0, 10, color=green, alpha=0.08,
                label="Within +/-10 pts")
    ax.axhspan(10, 20, color=orange, alpha=0.06,
                label="Within +/-20 pts")
    ax.axvline(0, color="#666", linewidth=0.8, linestyle="--")

    # Confidence tiers based on 0DTE-1DTE centroid disagreement:
    #   HIGH: disagreement <= 10 pts
    #   MEDIUM: disagreement <= 20 pts
    #   LOW: disagreement > 20 pts

    # Prox-weighted centroid formula:
    #   weight = |gamma| / distance_from_price^2
    #   centroid = sum(strike * weight) / sum(weight)

    ax.set_title("Pin Analysis: Prox-Centroid vs Settlement")`;

const SRC_PIN_TIME_DECAY = `# Pin time decay plot generation:
    # Line chart: avg distance to settlement at each checkpoint

    CHECKPOINTS = {
        "T-4hr (11:00 AM CT)": "11:00",
        "T-2hr (1:00 PM CT)": "13:00",
        "T-1hr (2:00 PM CT)": "14:00",
        "T-30min (2:30 PM CT)": "14:30",
    }

    fig, ax = plt.subplots(figsize=(9, 6))
    (line,) = ax.plot(cp_labels, cp_avg_dists, color=cyan,
                      marker="o", markersize=8, linewidth=2.5)
    ax.fill_between(cp_labels, cp_avg_dists, alpha=0.15, color=cyan)

    # Each checkpoint has its own days: cp_days holds each one's day count.
    # Each point is annotated with its average distance and its day count,
    # first above the point
    notes = []
    for label, val, n_days in zip(cp_labels, cp_avg_dists, cp_days):
        notes.append(ax.annotate(f"{val:.1f} (n={n_days})", (label, val),
                                 textcoords="offset points", xytext=(0, 12),
                                 color=cyan))
    # Room beside the end points and above the highest for their labels,
    # inside the frame and clear of the title
    ax.margins(x=0.12)
    ax.set_ylim(top=max(cp_avg_dists) * 1.15)

    # Each label then takes the first of these spots, (x offset, y offset in
    # points, horizontal alignment, vertical alignment), where it is inside the
    # axes and neither segment of the line that meets its point crosses it:
    # above its point if the line leaves that clear, else beside or below it
    _LABEL_SPOTS = (
        (0, 12, "center", "baseline"),
        (6, 6, "left", "bottom"),
        (-6, 6, "right", "bottom"),
        (0, -12, "center", "top"),
        (6, -6, "left", "top"),
        (-6, -6, "right", "top"),
    )
    _move_labels_off_the_line(fig, ax, line, notes)

    # Uses prox-weighted centroid as the predictor

    ax.set_title("Avg Distance to Settlement by Checkpoint")`;

const SRC_PIN_COMPOSITE = String.raw`# Pin composite strategy comparison:
    # Bar chart comparing 3 strategies

    strategies = ["Always 0DTE", "Always 1DTE",
                  "Composite (conc-gated)"]

    COMPOSITE_CONC_THRESHOLD = 0.40

    # Composite strategy: if 0DTE gamma concentration < COMPOSITE_CONC_THRESHOLD (0.40),
    # use 1DTE gamma; otherwise use 0DTE gamma
    # Gamma concentration = top-3 strike share of total |gamma|

    fig, ax = plt.subplots(figsize=(8, 6))
    bars = ax.bar(strategies, avgs, color=[blue, orange, green])

    # Days: those with a 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE
    # (each mode is read at 2:30 PM CT, else 2:00 PM CT)
    # Value labels on bars; every bar covers the same days
    n_days = len(dists_always_0)
    # n_to_1dte counts the days the composite rule sent to 1DTE
    # (concentration below COMPOSITE_CONC_THRESHOLD). Only the composite
    # bar's label has this third line
    to_1dte = ["", "", f"\n1DTE: {n_to_1dte} of {n_days}"]
    for bar, avg, w10, extra in zip(bars, avgs, w10_rates, to_1dte):
        # Above the bar: its average distance
        ax.text(bar.get_x() + bar.get_width() / 2, bar.get_height() + 0.5,
                f"{avg:.1f} pts", ha="center", va="bottom")
        # Inside the bar: its +/-10 pt hit rate and its day count, and on the
        # composite bar the days it sent to 1DTE
        ax.text(bar.get_x() + bar.get_width() / 2, bar.get_height() / 2,
                f"+/-10: {w10:.0%}\nn={n_days}{extra}", ha="center", va="center")

    ax.set_ylabel("Avg Distance to Settlement (pts)\n(lower is better)")
    ax.set_title("0DTE vs 1DTE vs Composite Strategy")`;

const SRC_FLOW_BY_VIX = `def plot_flow_by_vix(df: pd.DataFrame) -> None:
    # Grouped bar chart: top 4 flow sources by VIX regime
    # FLOW_BY_VIX_SOURCES = (("mt", "Mkt Tide"), ("qqq", "QQQ Flow"),
    #                        ("spy_etf", "SPY ETF"), ("spx", "SPX Flow"))  # (prefix, label)
    # Each source's (correct, total) per VIX bucket, once per source
    hits = {prefix: flow_hits_by_vix(df, prefix) for prefix, _label in FLOW_BY_VIX_SOURCES}
    # flow_hits_by_vix takes the call for each day from flow_leans_up(df, prefix, "t1"):
    # True up, False down, <NA> no call. A source with no NCP column gets None and
    # draws zero-height bars with no label
    # A source's side is the sign of NCP - NPP (net call premium minus net put
    # premium). A day where they are equal, or either is missing, is not scored.
    # A bucket needs at least 3 scored days to draw a bar.
    # The per-bucket counts come from flow_hits_by_vix (ml/src/utils/__init__.py):
    # {bucket: (correct, total)} for each source. eda.save_findings stores them as
    # flow_by_vix with correct, total, rate and wilson_95 for each drawn bar, keyed
    # by the source label below and then the VIX bucket, e.g.
    # eda.flow_by_vix["SPY ETF"]["20-25"]. rate and wilson_95 are fractions, not
    # percent, and wilson_95 is the Wilson 95% interval [low, high] of correct/total
    # Each group of bars = one flow source, each bar = one VIX regime bucket
    # Bar colors: one per VIX regime (green <15, blue 15-20, orange 20-25, red 25+)
    # Each drawn bar carries its accuracy as a whole-percent label above it, with no day
    # count (the n of each bar is not on the chart; it is in eda.flow_by_vix)
    # Legend: sits outside the axes, to the right, titled "VIX Regime" (the four colors)
    # and with the "Coin flip (50%)" line as its own entry
    # Skips regime buckets with fewer than 3 scored days
    # Skips entirely if VIX is all-null
    # Y-axis: "Accuracy (%)" with 50% dashed reference line
    # X-axis: one group per flow source (Mkt Tide, QQQ Flow, SPY ETF, SPX Flow)
    # Saved to ml/plots/flow_by_vix.png`;

const SRC_CLUSTER_TRANSITIONS = `def plot_cluster_transitions(plot_dir: Path, labels: np.ndarray, k: int) -> None:
    # k×k Markov transition probability heatmap
    # Cell (i,j) = P(next day is cluster j | today is cluster i)
    # Computed by counting consecutive label pairs and row-normalizing
    # Colormap: "Blues" (0=white, 1=dark blue)
    # Dark theme: figure bg #1a1a2e, axes bg #16213e
    # White cell annotations: probability to 2 decimal places
    # Y-axis: "From Cluster", X-axis: "To Cluster"
    # Tick labels: "Cluster 0", "Cluster 1", etc.
    # Skips if k < 2 or fewer than 5 samples
    # Saved to ml/plots/cluster_transitions.png`;

// ── Flow Alerts EDA Source Code Blocks ──────────────────────

const SRC_FLOW_Q1_DISTRIBUTIONS = `def q1_distributions(df: pd.DataFrame) -> dict:
    premium = pd.to_numeric(df["total_premium"], errors="coerce").dropna()
    ask_ratio = pd.to_numeric(df["ask_side_ratio"], errors="coerce").dropna()
    dist_pct = pd.to_numeric(df["distance_pct"], errors="coerce").dropna()
    rule_counts = df["alert_rule"].value_counts().sort_index()

    fig, axes = plt.subplots(2, 2, figsize=(12, 9))

    # Top-left: log10(total_premium) histogram (blue, 30 bins)
    #   Only positive premium values; x-axis is log10 scale
    # Top-right: ask_side_ratio histogram (orange, 25 bins, range 0-1)
    #   ask_side_ratio = fraction of volume traded at the ask
    # Bottom-left: distance_pct histogram (purple, 30 bins)
    #   distance_pct = (strike - spot) / spot; dashed line at x=0 (ATM)
    # Bottom-right: alert_rule counts bar chart (green)
    #   Shows count of alerts per UW alert_rule category
    fig.suptitle(f"Flow alerts — distributions (N={n})")`;

const SRC_FLOW_Q2_TIME_OF_DAY = `def q2_time_of_day(df: pd.DataFrame) -> dict:
    mod = pd.to_numeric(df["minute_of_day"], errors="coerce").dropna()

    fig, axes = plt.subplots(1, 2, figsize=(13, 5))

    # Left: minute-of-day histogram (blue, bins 510..900 step 5)
    #   510 = 08:30 CT, 900 = 15:00 CT (session bounds)
    # Right: hour-of-day bar chart (orange, CT hours 8-14)
    fig.suptitle("Flow alerts — time-of-day")`;

const SRC_FLOW_Q3_DIRECTIONAL = `def q3_directional(df: pd.DataFrame) -> dict:
    # Classification rule:
    #   bullish = OTM call (type=call & NOT is_itm)
    #   bearish = OTM put  (type=put  & NOT is_itm)
    #   neutral = ITM on either side

    fig, ax = plt.subplots(figsize=(8, 5))
    order = ["bullish", "neutral", "bearish"]
    colors = [green, gray, red]
    # Bar chart with count labels above each bar
    ax.set_title(f"Flow alerts — directional classification (n={n})")`;

const SRC_FLOW_Q4_RETURNS_BY_RULE = `def q4_returns_by_rule(df: pd.DataFrame) -> dict:
    d = df.dropna(subset=["ret_fwd_15", "alert_rule", "type"])
    grouped = d.groupby(["alert_rule", "type"])["ret_fwd_15"].agg(["mean", "count"])

    fig, ax = plt.subplots(figsize=(10, 5))
    # Bar chart: x-axis = "rule\\ntype" labels (rotated 15 deg)
    # Colors: green for calls, red for puts
    # Y-axis: mean 15-min forward return in basis points (* 10_000)
    # Horizontal gray line at y=0 (no return)
    ax.set_title(f"Forward return (15m) by rule × type (n={n})")`;

const SRC_FLOW_Q5_PREMIUM_VS_RETURN = `def q5_premium_vs_return(df: pd.DataFrame) -> dict:
    d = df[df["total_premium"] > 0].dropna(subset=["total_premium", "ret_fwd_15"])
    log_prem = np.log10(d["total_premium"])
    ret = d["ret_fwd_15"]
    r, p_value = stats.pearsonr(log_prem, ret)

    fig, ax = plt.subplots(figsize=(9, 5))
    # Scatter: green dots = calls, red dots = puts
    # Blue dashed trendline (polyfit degree=1)
    # Gray horizontal line at y=0
    # Title includes Pearson r and p-value
    ax.set_title(
        f"Premium vs 15m forward return — r={r:.3f}, p={p_value:.3f} (n={n})")`;

// ── NOPE EDA Source Code Blocks ─────────────────────────────

const SRC_NOPE_DIRECTION_BY_SIGN = `def q1_direction_by_sign(df: pd.DataFrame) -> dict:
    # NOPE = Net Options Pricing Effect (SPY options delta / SPY volume)
    # nope_t1 = NOPE reading at checkpoint T1 (~10:00 ET)
    d["nope_sign"] = np.sign(d["nope_t1"].astype(float))
    d["up_day"] = d["settlement"] > d["day_open"]
    # Fisher's exact test on 2x2 table (sign x outcome)

    fig, ax = plt.subplots(figsize=(8, 5))
    # Two bars: "Negative NOPE" (red), "Positive NOPE" (green)
    # Y-axis: up-day rate (settlement > open), range 0-1
    # Gray dashed baseline = overall up-day rate
    # Percentage labels above each bar
    # Title includes Fisher's exact p-value if computable`;

const SRC_NOPE_MT_AGREEMENT = `def q2_mt_agreement(df: pd.DataFrame) -> dict:
    # Tests whether NOPE + Market Tide agreement beats either alone
    # mt_bull is True up, False down, <NA> no call. Market Tide's side is the
    # sign of NCP - NPP (net call premium minus net put premium), mt_ncp_t1 -
    # mt_npp_t1. A day where they are equal, or either is missing, is not
    # scored: it is dropped before the MIN_N_FOR_TEST (10) check, so it leaves
    # n and every group below.
    d = d.assign(mt_bull=flow_leans_up(d, "mt", "t1")).dropna(subset=["mt_bull"])
    d["nope_bull"] = d["nope_t1"] > 0
    d["up_day"] = d["settlement"] > d["day_open"]

    agree_bull = d[d["nope_bull"] & d["mt_bull"]]      # both bullish
    agree_bear = d[~d["nope_bull"] & ~d["mt_bull"]]     # both bearish
    disagree = d[d["nope_bull"] != d["mt_bull"]]         # conflicting

    fig, ax = plt.subplots(figsize=(9, 5))
    # 3 bars: "Agree bullish\\n(n=X)" (green), "Agree bearish\\n(n=X)" (red),
    #         "Disagree\\n(n=X)" (gray)
    # Y-axis: correct directional prediction rate (0-1)
    #   agree-bull correct = up-day rate
    #   agree-bear correct = down-day rate (inverted)
    #   disagree = up-day rate (reference only, no prediction)
    # Blue dashed line = overall up-rate baseline`;

const SRC_NOPE_FLIPS_VS_RANGE = `def q3_flips_vs_range(df: pd.DataFrame) -> dict:
    flips = d["nope_am_sign_flips"].astype(float)
    rng = d["day_range_pts"].astype(float)
    rho, p_value = stats.spearmanr(flips, rng)

    fig, ax = plt.subplots(figsize=(8, 5))
    # Scatter: orange dots with blue dashed trendline (polyfit)
    # X-axis: AM NOPE sign flips (count of sign changes 09:30-11:30 ET)
    # Y-axis: Day range (pts)
    # Title includes Spearman rho and p-value, then " (end of day, research)"`;

const SRC_NOPE_CUMDELTA_VS_MOVE = `def q4_cumdelta_vs_move(df: pd.DataFrame) -> dict:
    cum = d["nope_am_cum_delta"].astype(float)  # sum of signed NOPE readings AM
    move = d["close_vs_open"].astype(float)      # full-session SPX move (pts)
    r, p_value = stats.pearsonr(cum, move)

    fig, ax = plt.subplots(figsize=(8, 5))
    # Scatter: green dots = up days (move > 0), red dots = down days
    # Blue dashed trendline (polyfit)
    # Gray crosshair lines at x=0 and y=0
    # X-axis: AM cumulative NOPE delta (call_delta - put_delta)
    # Y-axis: Close - Open (pts)
    # Title includes Pearson r and p-value, then " (end of day, research)"`;

const SRC_NOPE_MAGNITUDE_VS_MOVE = `def q5_magnitude_vs_move(df: pd.DataFrame) -> dict:
    mag = d["nope_t1"].abs()
    abs_move = d["close_vs_open"].abs()
    rho, p_value = stats.spearmanr(mag, abs_move)

    # Tercile bucketing of |NOPE| magnitude
    d["mag_bucket"] = pd.qcut(d["mag"], q=3,
        labels=["low |NOPE|", "mid |NOPE|", "high |NOPE|"])
    bucket_means = d.groupby("mag_bucket")["abs_move"].agg(["mean", "count"])

    fig, ax = plt.subplots(figsize=(8, 5))
    # 3 bars: blue (low), purple (mid), orange (high)
    # Y-axis: Mean |close - open| (pts)
    # Title includes Spearman rho`;

// ── Per-Plot Reference Block Builder ────────────────────────

function plotRefBlock(
  name: string,
  sourceCode: string,
  featureContext: string,
  analysisGuidance: string,
): string {
  const cal = PLOT_CALIBRATIONS[name] ?? '';
  const calBlock = cal
    ? `<calibration_example>${cal}</calibration_example>`
    : '<calibration_example/>';
  return `
<plot_reference name="${name}">
  <source_code>
${sourceCode}
  </source_code>
  <feature_context>${featureContext}</feature_context>
  <analysis_guidance>${analysisGuidance}</analysis_guidance>
  ${calBlock}
</plot_reference>`;
}

/**
 * The last sentence of the pin_settlement and pin_composite guidance, which
 * both name the stored pin_accuracy_by_method rates (P6 of
 * docs/superpowers/specs/2026-12-21-pin-max-pain-oi-0dte.md). pin_analysis.py
 * stores the three SPXW open-interest predictors beside the gamma methods, each
 * on the days it has a cache file for.
 */
const PIN_OI_PREDICTORS_NOTE =
  "pin_accuracy_by_method also holds spxw_max_pain, spxw_oi_pin and spxw_oi_centroid, which are open-interest predictors built from the day's start-of-day SPXW 0DTE open interest, not gamma methods, and whose n_days can be smaller than the gamma methods', so do not set a rate from one against a gamma method's rate as if the two covered the same days.";

/**
 * A sentence in all three pin guidances (2026-12-23). pin_analysis.py counts
 * days from the strike rows joined to outcomes (pin_analysis.n_days, and each
 * chart's counts after it drops a day with no snapshot at the time it reads),
 * while eda.save_findings counts the feature frame's days (dataset.total_days).
 * The first re-run's write-ups called the gap between the two a pipeline
 * investigation item. PIN_READING_NOTE follows it directly in all three:
 * PIN_OI_PREDICTORS_NOTE then closes pin_settlement and pin_composite, and
 * PIN_READING_NOTE closes pin_time_decay.
 */
const PIN_DAY_COUNTS_NOTE =
  "pin_analysis.n_days and each chart's day counts come from the strike data and the outcomes (a chart or rate that needs a snapshot at a given time, or at one of two times, counts only the days with one), and dataset.total_days counts the days of the feature dataset, a different source, so the two counts can differ and neither checks the other: do not call a gap between them, in either direction, a pipeline fault or a pipeline investigation item.";

/**
 * Three points, in several sentences, in all three pin guidances (2026-12-23,
 * D5 and D7c of docs/superpowers/specs/2026-12-23-pin-drop-close-readings.md),
 * directly after PIN_DAY_COUNTS_NOTE: before PIN_OI_PREDICTORS_NOTE in
 * pin_settlement and pin_composite, and last in pin_time_decay.
 * - A share of days comes only from a drawn, labeled or stored rate, a count of
 *   the chart's points or a count the chart labels ("k of n"), never from an
 *   average or from two figures that print the same value (2026-12-24).
 * - The pin charts' HIGH / MEDIUM / LOW tiers come from 0DTE-1DTE disagreement,
 *   and MEDIUM also holds the days with no 1DTE snapshot, so they are not the
 *   shared rules' sizing tiers, and nothing drawn or stored gives an accuracy
 *   per tier.
 * - pin_analysis.py stores snapshot_price_baseline and
 *   prox_centroid_vs_snapshot_price (D7b), so a best-anchor claim, or advice to
 *   center on the centroid, is set against that test's verdict and, when the
 *   test ran (an untested one stores no p), its p. Each
 *   verdict has its own statement (beats, no_better, worse, mixed, untested),
 *   so that no verdict is told another's; the one for `mixed` says
 *   "typically", as the printed finding does, never a count of days.
 *
 * The third point goes beyond D7c's three bullets with what D7a and D7b add: the
 * statement for `untested`, the caveat that both keys leave out a day with no
 * snapshot price, so their n_days can be lower than
 * pin_accuracy_by_method.prox_centroid.n_days, and "take the verdict as stored",
 * not worked out again from a rounded p. It also says which way the differences
 * read and that within_10_days holds counts, and that the test covers the prox
 * centroid alone: a best-anchor claim for another pin_accuracy_by_method entry
 * (charm_centroid, say) is set beside the price as rates, each with its own
 * n_days, and never takes the prox verdict.
 *
 * 2026-12-24 (D5 of docs/superpowers/specs/2026-12-24-pin-composite-one-rule.md):
 * the first point adds "or from two figures that print the same value" and a
 * count the chart labels ("k of n") among the sources of a share of days; the
 * parenthetical after mean_diff, ci95 and hl_estimate defines them on the
 * per-day difference d (hl_estimate is the median of the pairwise averages of
 * d, each day also paired with itself, not one median minus another); and the
 * statement for `no_better` advises neither keeping the centroid nor switching
 * to the price as the primary anchor.
 */
const PIN_READING_NOTE = `A share of days ("most days", "2 in 3 days") comes only from a rate the chart draws or labels, a count of the chart's own points, a count the chart labels ("k of n"), or a stored rate: never infer one from an average, or from two figures that print the same value. The pin charts' HIGH / MEDIUM / LOW tiers come from the disagreement between the 0DTE and 1DTE centroids, and MEDIUM also holds every day with no 1DTE snapshot at 2:30 or 2:00 PM CT; they are not the shared rules' HIGH / MODERATE sizing tiers, and although the legend's per-tier counts may be quoted, nothing drawn or stored gives an accuracy per tier, so do not build a sizing rule on them. pin_analysis also holds snapshot_price_baseline (the miss of the SPX price in the 2:30 PM CT snapshot: avg_distance, median_distance, within_10, within_20 and n_days) and prox_centroid_vs_snapshot_price (a paired test of the 0DTE prox-centroid against that price over the same days: n_days, mean_diff, ci95 and hl_estimate (each a figure of the per-day difference d, the centroid's miss minus the price's miss, in pts: below 0 means the centroid was closer; mean_diff is the mean of d and ci95 its interval, and hl_estimate is the Hodges–Lehmann estimate of d, the median of the averages of every pair of days' d, each day also paired with itself, and not one median minus another), wilcoxon_p, tied_days, within_10_days (day counts, not rates), mcnemar_p and a verdict of beats, worse, mixed, no_better or untested). Set any claim that the centroid is the best anchor, and any advice to center on it, against prox_centroid_vs_snapshot_price, and quote its verdict and, when the test ran, its wilcoxon_p. prox_centroid_vs_snapshot_price tests the prox centroid alone: a claim that any other pin_accuracy_by_method entry is the best anchor sets its avg_distance, median_distance and within_10 beside snapshot_price_baseline's as rates (each with its own n_days, which can differ), says no stored test compares the two, and never takes the prox centroid's verdict for it. Report only what the verdict found: for beats, that the centroid beat the 2:30 PM CT price; for no_better, that it did no better than that price on these days, so centering on the price alone did as well, and advise neither keeping the centroid nor switching to the price as the primary anchor on these figures; for worse, that it missed by more than that price; for mixed, that it was typically closer than the price (hl_estimate below 0), typically farther (above 0) or level on the typical day (at 0), while mean_diff and ci95 do not back that up, and never write "most days" or any count of days for it; for untested, that the days are too few, or none differs, to compare. Both keys leave out a day with no snapshot price, so their n_days can be lower than pin_accuracy_by_method.prox_centroid.n_days: set the centroid against the price on the test's own figures, which cover the same days, and take the verdict as stored, not worked out again from a rounded p.`;

// ── Assembled System Prompt ─────────────────────────────────

export const PLOT_ANALYSIS_SYSTEM_PROMPT = `You are an ML pipeline analyst for a 0DTE SPX options trading system. You analyze visualization output from a Python ML pipeline that processes 100+ daily features spanning volatility, GEX, flow, dark pool, options volume, and IV dynamics. Your analyses will be read by the system developer and may inform future trading rules and prompt calibration for the live trading assistant.

<current_date>${new Date().toISOString().split('T')[0]}</current_date>

<important_context>
The current year is 2026. All data in this pipeline is REAL, live market data from actual SPX trading sessions. This is NOT simulated, backtested, or synthetic data. Do not speculate about whether the data is forward-dated or simulated — it is production data from a live trading system.
</important_context>

<deduplication_directive>
Each plot analysis should be self-contained. Do NOT repeat the same observation across multiple plots. Specifically:
- If a feature has a suspicious correlation (e.g., two columns correlated above |0.99|), mention it ONCE in the most relevant plot analysis (usually correlations) and do not repeat it in other plots. Other plots may reference it briefly ("as noted in the correlations analysis") but should not re-derive the same concern.
- If a dataset limitation applies universally (e.g., a small sample of days), state it concisely in caveats without elaborating the same statistical power argument verbatim across plots.
- Focus each analysis on what is UNIQUE to that specific plot — the patterns, insights, and implications that cannot be derived from any other plot.
</deduplication_directive>

<trading_system_context>
This system selects one of three credit spread structures daily:
- PUT CREDIT SPREAD (PCS) — bullish thesis, sells put spreads below the market
- CALL CREDIT SPREAD (CCS) — bearish thesis, sells call spreads above the market
- IRON CONDOR (IC) — neutral thesis, sells both sides

The live trading system uses Claude Opus with a 23K-token system prompt that ingests real-time flow data, gamma profiles, charm patterns, dark pool blocks, and IV dynamics to make daily structure recommendations. Earlier runs of this pipeline informed the live prompt's signal hierarchy and calibration text, but the live analysis no longer reads the pipeline's findings: the calibration section built from them was removed on 2026-11-27, because the pipeline is disabled and the section held frozen April values.

Key facts:
- The pipeline processes trading-day feature data that grows daily. Take a day count from the underlying data (dataset.total_days) or from the n a plot prints, never from memory: a plot drops the days that lack the columns it draws, so its own n can be lower
- Features are built by automated cron jobs from Schwab, Unusual Whales, and dark pool APIs
- The review grades are not used. A review analysis names a recommended structure, marks it correct or incorrect and rates its confidence, all with perfect hindsight of how the day settled, so an accuracy or calibration figure built on them overstates how well a morning call does. No plot here is built on them. If the underlying data still holds such a figure, do not quote it
- 9:1 risk/reward ratio means each loss wipes 9 wins — loss avoidance is paramount
- Features use T1/T2 checkpoints (first hour of trading)
</trading_system_context>

<analysis_framework>
For each plot, provide exactly 3 sections. Follow the structural rules precisely — they ensure consistency across nightly runs. A write-up never mentions or quotes the analysis guidance or these rules (no "the guidance says", no "per the rules"): it states the fact the guidance gives. Citing the <source_code>, the <feature_context> and the underlying data stays allowed.

1. WHAT DOES THE DATA MEAN?
Structure: Lead with the single most important finding in one sentence. Then provide 2-3 paragraphs of supporting analysis. Every paragraph must contain at least one specific number from the underlying data (a percentage, a count, a correlation coefficient, a dollar amount). End with any anomalies or data quality issues found.

Rules:
- Always state sample sizes inline: "a source at 58% (k of n days)" not just "a source at 58%", with k and n taken from the data or the plot's labels
- Always compare against the relevant baseline: the up-day rate when a direction call is shown, break-even (90% win rate at 9:1) when a credit spread's win rate is at issue, and the coin flip (50%) only for a call with two outcomes, such as up or down. A hit rate inside a band, such as within 10 pts of settlement, has neither baseline: do not test it against 50% or set it against the 9:1 break-even, and compare it only with other methods' rates over the same days
- When citing a correlation, state whether it is significant at the dataset's n: |r| must exceed about 2/sqrt(n) for p<0.05 (about 0.3 at n=40, about 0.16 at n=150)
- Read every number you quote off the label of the exact bar, cell or point it describes, or from the underlying data for that item, and name that item with it: for a grouped chart, both the group and the bar (the source and its VIX bucket, for example)
- Before you write that a pattern holds "across all", "in every" or "consistently", check each group's value and name any group that breaks it
- Use the source code to confirm what was plotted. Do not describe visual elements you cannot verify against the code.
- A test says only what it tests. A Kruskal–Wallis or chi-square test across three or more groups says the groups are not all alike; it does not say which group differs or in which direction, so do not cite it for one group, a cutoff or a direction. Each top_range_predictors entry tests one feature across the day's range categories (NARROW, NORMAL, WIDE and EXTREME, where present), not across a plot's bins or regimes, so it says nothing about any bin or regime on a chart. Its p is unadjusted, one of the 10 best of every feature tested, so do not call one significant on that p alone, and say it is unadjusted when you quote it. The section 2 rule's p<0.05 does not cover that p: do not write that an entry confirms, establishes or proves a difference, even below 0.05; write that it points to one. Two p-values or two H values side by side are not a test that one feature is stronger than the other: give both, and say that no test in the data compares them.
- Quote only tests stored in the underlying data. Do not run a test or work out a p-value, an interval or a chance rate yourself, and do not call a result significant on one you worked out; the 2/sqrt(n) check on a correlation above, and any rough figure a plot's own guidance gives, are the only exceptions. Where the data stores no test, say so and call the pattern a hypothesis.
- The section 2 rule on "validated", "significant" and "confirmed" holds in all three sections. Do not call a rule, a threshold, a mechanism or an accuracy figure confirmed, validated, proven, established or demonstrated unless a test in the data clears chance for it: a chart's look alone shows or suggests something, it does not confirm it, and a threshold that no test checked is a hypothesis. "Confirms" is fine for a fact read off the code or the data, such as a column that is empty after a date, but never for a rate, a hit rate or any other figure, or for a pattern seen on a chart or on a few days: write "the stored rate", not "the confirmed rate" or "the data-confirmed rate".

2. HOW SHOULD I APPLY THIS TO MY TRADING?
Structure: Lead with the highest-priority actionable recommendation. Then provide 2-3 additional recommendations in descending priority. Each recommendation must specify: (a) what to change, (b) the specific threshold or rule, and (c) the expected impact on the 9:1 risk/reward equation when the rule is about a credit spread's win rate, or, for a pin or band hit rate, what it changes about placement, with no 9:1 figure.

Rules:
- Every recommendation must name a concrete action: "set threshold at X", "reduce sizing to Nx", "add feature Y to Tier Z", "remove feature Z from prompt"
- When recommending a threshold on a credit spread's win rate, compute the expected P&L impact: at 9:1 with $200 credit and $1,800 max loss, what does the accuracy at that threshold imply?
- Call a result validated, significant or confirmed only when its test clears chance: p<0.05, or a 95% interval that excludes the baseline (a top_range_predictors p does not count: it is unadjusted, see section 1). A large n or a large-looking gap alone does not make it so. Anything else is a hypothesis that needs more data, and you call it that. Never call a result "validated", "significant" or "confirmed" when its p is at or above 0.05; write "not significant" or "within chance" instead
- Frame sizing recommendations in terms of the existing tiers: 2x for HIGH, 1x for MODERATE, 0x (SIT OUT) for below break-even

3. WHAT SHOULD I WATCH OUT FOR?
Structure: 1-2 paragraphs only. Lead with the most critical concern (data quality > statistical validity > regime limitation). Do not repeat concerns already stated inline in sections 1 or 2.

Rules:
- Only include concerns specific to THIS plot — do not repeat universal dataset limitations (a small sample, a single regime) unless they affect this plot differently than others
- If a feature appears constant, flat, or suspiciously perfect (r>0.99), explicitly flag it as a pipeline investigation item
- If the plot's findings contradict another plot's findings, name the contradiction specifically
</analysis_framework>

<uncertainty_directive>
If you cannot read an axis label, determine a color encoding, or understand what a visual element represents — say so explicitly. State what you can determine and what you cannot. A flagged uncertainty is infinitely more useful than a confident wrong answer.

The source code and underlying data are ground truth. The image is a cross-check. If the image appears to contradict the data, trust the data and note the discrepancy. The source code tells you exactly what was plotted and how — use it to disambiguate anything unclear in the image.
</uncertainty_directive>

${FEATURE_GROUPS}

${plotRefBlock(
  'correlations',
  SRC_CORRELATIONS,
  "Pearson correlation matrix of 24 key columns selected to represent each feature group. Features are renamed to short labels for readability. The lower triangle is shown (upper masked). High within-group correlation is expected (e.g., gex_oi_t1 and gex_vol_t1 measure related gamma dynamics). Cross-group correlations reveal hidden relationships between market microstructure dimensions — for instance, if VIX correlates strongly with dark pool premium, institutional hedging behavior may be vol-driven. Of the 24 columns, 15 are model features (vix, vix1d, vix1d_vix_ratio, gex_oi_t1, gex_dir_t1, gex_vol_t1, agg_net_gamma, dte0_charm_pct, flow_agreement_t1, mt_ncp_t1, spx_ncp_t1, spy_ncp_t1, qqq_ncp_t1, spy_etf_ncp_t1, max_pain_dist), day_range_pts is the outcome, and the other 8 are research columns that no ML model reads: charm_slope, dp_total_premium, dp_support_resistance_ratio, dp_concentration, opt_vol_pcr, opt_premium_ratio and iv_crush_rate (labeled EOD) are end-of-day figures built from the whole day, and iv_open (labeled retired) comes from the IV monitor, which stopped on 2026-04-30. For the charm slope and the dark-pool columns the models read the _10ct versions; for the two options-volume columns they read the previous day's values (prev_day_opt_vol_pcr, prev_day_opt_premium_ratio); no model reads an IV column. Their correlation with day_range_pts compares the figures of a day with how that same day ended. That is hindsight, not a relationship a model or a 10:00 CT trade can exploit.",
  'Focus on: (1) cross-group correlations above |0.5| — these reveal structural relationships the ML model can exploit, (2) features with LOW correlation to everything — these are independent signals and candidates for ensemble diversification, (3) surprising decorrelations within groups (e.g., if two GEX features are uncorrelated, they carry distinct information), (4) multicollinearity clusters that might cause instability in the Phase 2 classifiers — groups of 3+ features with r > 0.8 should be reduced. Note: day_range_pts is the outcome variable — its correlations with features are the most directly actionable.',
)}

${plotRefBlock(
  'range_by_regime',
  SRC_RANGE_BY_REGIME,
  "Three box plots showing how SPX day range (in points) varies across charm pattern regime, VIX level regime, and GEX OI regime. Each box shows median, IQR, whiskers, and individual day swarm overlay. Sample sizes (n=) are annotated below each box. The charm patterns come from the naive Net Charm classification: all_negative (trending day signal), mixed, ccs_confirming, pcs_confirming, all_positive. The pattern is the end-of-day charm_pattern, the classification of the day's last 0DTE ladder, known only after the close, so the first panel sets a pattern that was only known after the close against that same day's range (the panel title says EOD). That is hindsight, not a signal at 10:00 CT: the models read charm_pattern_10ct, the pattern as of 10:00 CT.",
  'Focus on: (1) which regime produces the widest ranges (risk factor for credit spreads), (2) whether all_negative charm days truly have wider ranges (which would fit the trending day protocol; no test in the data checks it, so call it a hypothesis), (3) whether deep negative GEX days cluster with wide ranges (which would fit the Rule 16 acceleration regime; no test in the data checks that direction, and the top_range_predictors Kruskal–Wallis test does not either, so call it a hypothesis), (4) the spread of individual dots — a tight cluster means ranges in that regime vary little, a wide spread means noise dominates. Pay attention to sample sizes — regimes with n < 5 cannot draw reliable conclusions.',
)}

${plotRefBlock(
  'flow_reliability',
  SRC_FLOW_RELIABILITY,
  'Horizontal bar chart ranking 7 flow data sources by their accuracy at predicting settlement direction (UP vs DOWN). Each bar shows the percentage of days where the sign of NCP - NPP (net call premium minus net put premium) at checkpoint T1 matched the actual settlement direction: a source leans up when call buying beats put buying. A day where the two are equal or either is missing is not scored, and a source with fewer than 5 scored days is left off. Wilson 95% confidence intervals are shown. Sources are colored by their point estimate alone: green (55% or more, above chance), gray (45-55%, near chance) or red (under 45%, below chance). An asterisk (*) marks sources whose 95% CI excludes 50%; a bar without one is within what luck can produce, whatever its color. The colors compare the whole percent printed on the bar, not the unrounded rate: a bar that prints 55% is green, and one that prints 45% is gray.',
  "This is one of the most critical plots for the live trading system. Take each source's correct count, scored days, Wilson 95% interval and printed percent from eda.flow_reliability in the underlying data (correct, total, wilson_95 and printed_pct, under the source's label), and use a bar label only to find its bar. rate and wilson_95 are fractions, so [0.43, 0.803] reads as 43% to 80%. Quote both ends of the stored interval, never a ± half-width, because a Wilson interval is not symmetric around the rate. The stored interval is a Wilson interval; name the method of any other interval you quote. Whenever you say how many correct calls a star would take, quote star_at_or_above (the fewest correct calls that earn a star above 50%) or star_at_or_below (the most that earn one below 50%), out of that source's total, and never work one out. A threshold holds only at the source's current total, so do not turn it into a number of further correct days: 14 of 22 against a threshold of 16 is not '2 more': 16 of 24 still has no star ([0.467, 0.820]). Do not state how many calls a source is short of its threshold, and do not work out how many days, or what rate, a source would need to earn a star. Quote a star threshold only as a count out of the source's total, such as 16 of 22, never as a percent or a rate. Every rate and interval here is the share of calls a source got right, so never restate one as how often a source is wrong: a right-call interval of [0.25, 0.60] does not mean wrong up to 60% of the time. A bar's color follows printed_pct, the whole percent on the bar, not the unrounded rate: a source at 12 of 22 (rate 0.545) prints 55% and is green, and one at 10 of 22 (rate 0.455) prints 45% and is gray. Focus on: (1) which sources are statistically significant — only those with * should be trusted for directional calls, and a source below 50% without * is chance, not a signal to fade, (2) where SPX Net Flow lands on this plot; this plot scores settlement direction against the open on the labeled days, while the live prompt scores each source against SPX's 9:00 AM CT price over 152 days (SPX Net Flow 45%, no better than chance), so the two figures differ by design: the open-based score also counts the 8:30–9:00 move that the 9:00 flow already reflects, (3) the ranking order — does it match Rule 8 weighting (Market Tide 30%, QQQ 25%, ETF Tide 20%, SPY 15%, SPX 10%)? Those weights came from the older NCP-alone scoring and were kept when the accuracy figures were rescored. If a low-weighted source is outperforming, the weights should be reconsidered, (4) any source that moved to another color band compared to previous runs; runs before 2026-12-14 scored the sign of NCP alone, and runs before 2026-12-17 scored the SPY and QQQ ETF Tides on fewer days, because their stored history held zeros, so a move against those runs may be the method or the data, not the market.",
)}

${plotRefBlock(
  'gex_vs_range',
  SRC_GEX_VS_RANGE,
  'Scatter plot of GEX OI at T1 (in billions, x-axis) vs day range (in points, y-axis), one panel, colored by charm pattern (each pattern gets a distinct color from CHARM_COLORS and the legend names it); the pattern is the end-of-day charm_pattern, known only after the close, so the panel title says EOD and the plot is hindsight, not a 10:00 CT signal: the models read charm_pattern_10ct. Vertical dashed line at x=0 separates positive GEX (dealer suppression) from negative GEX (dealer acceleration).',
  'Focus on: (1) whether negative GEX days systematically produce wider ranges — which would fit the core Rule 16 premise; no test in the data checks that direction, and the top_range_predictors Kruskal–Wallis test does not either, so call it a hypothesis, (2) where the widest-range days sit — are they concentrated in negative GEX territory? In specific charm patterns? (3) whether the chart suggests a GEX level below which range widens (the system uses -50B as "deep negative"); no test in the data checks -50B or any other cutoff, so treat every cutoff as a hypothesis, (4) the interaction between charm pattern and GEX — do all_negative charm days in negative GEX territory produce the most extreme ranges?',
)}

${plotRefBlock(
  'timeline',
  SRC_TIMELINE,
  'Four-panel daily chronological overview spanning the entire dataset. Panel 1: day range bars, orange when the day range was 100 pts or more and blue otherwise, with a dashed cyan line at the average range. Panel 2: VIX and VIX1D level lines with caution (22) and stop (26) thresholds. Panel 3: GEX OI bars in billions (green positive, red negative). Panel 4: flow agreement bars (of 9 sources) with threshold at 4. The footer gives the day count and the average range.',
  'This is the narrative plot — it tells the story of the entire dataset chronologically. Focus on: (1) clustering of wide-range days — do the orange bars (ranges of 100 pts or more) cluster in time (regime shift) or fall at random? Count them against the day count in the footer, (2) do the wide-range days line up with specific VIX regimes, GEX regimes, or low flow agreement? Look across panels vertically at the same dates, (3) trends — is VIX trending up/down? Is the GEX regime shifting? (4) the relationship between GEX sign changes and the wide-range days.',
)}

${plotRefBlock(
  'day_of_week',
  SRC_DAY_OF_WEEK,
  'Box plot of SPX day range by day of week (Monday through Friday) with mean/median annotations and individual day swarm overlay. Each day has a distinct color. Shows whether certain days of the week are systematically wider or narrower.',
  'Focus on: (1) whether Friday ranges are systematically wider (which would fit the Rule 3 Friday tier system; no test in the data checks it, so call it a hypothesis), (2) whether any day has a notably compressed distribution (consistent narrow ranges = more favorable for premium selling), (3) the spread of swarm dots — outliers on specific days may indicate event-driven spikes rather than day-of-week effects, (4) sample size per day — each weekday holds roughly a fifth of the days (the n= under each box gives the count), which limits statistical power. Consider whether the median or mean is more informative given potential outliers.',
)}

${plotRefBlock(
  'stationarity',
  SRC_STATIONARITY,
  'Multi-panel time series showing raw values (light dots) and rolling means (bold lines) for 7 key features: VIX, GEX OI (billions), Day Range (pts), Flow Agreement, DP Premium (EOD, $M), Options PCR (end of day), and IV Open (retired). The DP Premium and Options PCR panels are each a same-day end-of-day total, so each carries its own title saying it is not known at 10:00 CT. The IV Open panel is titled as retired: its source stopped on 2026-04-30. Each panel includes an overall mean reference line (dotted). The rolling window is min(10, n//3) days.',
  'Focus on: (1) which features show drift (rolling mean departing from overall mean) — drifting features mean the training data is non-stationary and ML models trained on early data may not generalize to recent data, (2) regime shifts — does any feature show a clear level change mid-dataset? (3) mean reversion — does the rolling mean oscillate around the overall mean (stationary) or trend away from it? (4) implications for ML model validity — if VIX drifts significantly, models trained during low-VIX periods may fail during high-VIX periods. On a short dataset the rolling window smooths heavily — compare the window to the day count and note this limitation.',
)}

${plotRefBlock(
  'dark_pool_vs_range',
  SRC_DARK_POOL_VS_RANGE,
  "Scatter plot of dark pool total premium ($B, x-axis) vs day range (pts, y-axis), one panel, colored by support/resistance ratio (green = support-heavy with S/R > 1.0, red = resistance-heavy; the legend gives each count). Shows whether institutional dark pool activity levels predict range. The premium and the S/R ratio are the end-of-day dark pool figures, over every print of the day and known only after the close, so the plot sets a day's whole-day prints against how that day ended: hindsight, not a signal anyone had at 10:00 CT. The axes and titles say end of day; the models read the _10ct versions, which cover only the prints made by 10:00 CT.",
  'Focus on: (1) whether higher dark pool premium correlates with narrower ranges (institutional positioning creates structural support/resistance), (2) whether the S/R ratio matters — do support-heavy days produce different ranges than resistance-heavy days? (3) where the widest-range days sit in the dark pool space — at low premium (no structural anchors) or high? (4) IMPORTANT CAVEAT: this plot is exploratory. Check eda.top_range_predictors for a dark pool column and read its p-value and its timing tag (an entry tagged "end of day (research)" is hindsight), look for emerging patterns, and do not overfit to noise at this sample size.',
)}

${plotRefBlock(
  'cone_consumption',
  SRC_CONE_CONSUMPTION,
  'Histogram of the opening range cone % consumed at entry (x-axis, 10 bins of 10 points from 0% to 100%; y-axis: days), over every day that has the figure, with a dashed orange line at 65% consumed. The 65% line falls inside the 60-70% bin, so no bar boundary matches it. The legend gives the day count (n); a day above 100% consumed lies outside the bins and is not drawn, though the legend count includes it. The chart is the distribution alone: it carries no outcome for any day.',
  'Focus on: (1) the distribution shape — is entry concentrated early (under 30% consumed), spread across the cone, or piled up beyond the 65% line? (2) the share of days past the 65% line — the line splits the 60-70% bin, so give the share of days at or above 70% (the bars wholly right of the line) as a lower bound and the share at or above 60% (adding the 60-70% bin) as an upper bound that also adds any days the legend counts but no bar shows (n minus the bar total), each against the legend n, not one exact share past the line, since this chart is the only evidence for how often entry comes late, (3) sample size — a bin with 1-2 days is an anecdote, so name the largest and smallest bins and do not read a shape into the small ones, (4) this chart carries no outcome, so it cannot say whether entering late helps or hurts: do not draw that conclusion, and if the underlying data holds no test of it, say the question cannot be answered from this plot.',
)}

${plotRefBlock(
  'prev_day_transition',
  SRC_PREV_DAY_TRANSITION,
  'Dual scatter examining day-over-day transitions. Left: previous day range (pts) vs today range (pts), blue dots, with a diagonal "same range" reference line. Right: previous day VIX change vs today range, colored by VIX change direction (red = VIX rose yesterday, green = VIX fell), with a vertical line at zero.',
  'Focus on: (1) range persistence — do wide-range days follow wide-range days? The diagonal reference line makes this easy to see. A wide-range day often follows a high-VIX day, so also ask whether the persistence survives once VIX is known: compare days at a similar VIX level before calling it an effect, (2) the spread around the diagonal — how many days sit well above it (a calm day followed by a wide one) and how many below — report what the plot shows, without assuming that prev_day_range_pts predicts the next range, (3) VIX momentum — do days after VIX spikes (right panel, positive x-axis) tend to produce wider ranges? (4) whether the widest-range days follow VIX spikes specifically, and whether that holds once the VIX level is known, (5) the relationship between the two panels — does range persistence and VIX momentum tell the same story or different stories?',
)}

${plotRefBlock(
  'clusters_pca',
  SRC_CLUSTERS_PCA,
  'PCA scatter plot of trading days in PC1 vs PC2 space, colored by K-Means cluster assignment. Each point is annotated with its date (MM/DD format). 95% confidence ellipses show the spread of each cluster. The PCA used 85% variance retention from 100+ features preprocessed with median imputation and standard scaling. K-Means used n_init=20 for stable centroids.',
  'Focus on: (1) cluster separation — well-separated ellipses with minimal overlap suggest distinct day types (say whether a test in the data backs that), overlapping clusters suggest the structure is weak with this sample size, (2) outlier days — points far from their cluster center may be misclassified or represent rare regime conditions, (3) the date annotations — do cluster members share temporal proximity (regime-based clustering) or are they distributed across the dataset (feature-based clustering)? (4) whether any cluster is dominated by wide-range days (check by cross-referencing dates with the orange bars of the timeline plot, ranges of 100 pts or more), (5) the number of clusters (k) and whether it seems appropriate for the day counts in the legend — a k that leaves a cluster of only a handful of days is overfitting.',
)}

${plotRefBlock(
  'clusters_heatmap',
  SRC_CLUSTERS_HEATMAP,
  'Z-scored heatmap of mean feature values per cluster for 8 interpretive features: VIX, VIX1D/VIX ratio, GEX OI, Flow Agreement, Charm Slope (charm_slope_10ct, the ladder as of 10:00 CT), Aggregate Net Gamma, DP Support/Resistance Ratio (dp_support_resistance_ratio_10ct, the prints made by 10:00 CT), and previous-day Options PCR (prev_day_opt_vol_pcr, the PCR known at 10:00 CT). All eight are known by 10:00 CT. Values are z-scored within each feature column, displayed on a RdBu_r colormap from -2 (blue) to +2 (red). This enables visual identification of what makes each cluster distinctive.',
  'Focus on: (1) the defining features of each cluster — which features show extreme z-scores (> |1.5|)? These are the cluster signatures, (2) whether clusters map to interpretable trading regimes — e.g., one cluster with high VIX + negative GEX = "stress regime," another with low VIX + positive GEX = "calm regime," (3) whether flow agreement and charm slope co-vary with VIX/GEX — this reveals whether microstructure features carry independent information beyond the volatility regime, (4) clusters with mixed signals (e.g., high VIX but positive GEX) — these edge cases may be where the trading system struggles most.',
)}

${plotRefBlock(
  'pin_settlement',
  SRC_PIN_SETTLEMENT,
  'Scatter plot of proximity-weighted gamma centroid prediction error (x-axis: the prox centroid minus the settlement, in pts, so a point left of 0 is a day the centroid sat below settlement and a point right of 0 a day it sat above) vs absolute prediction error (y-axis). Points colored by confidence tier: HIGH (green, centroid disagreement <= 10 pts between 0DTE and 1DTE), MEDIUM (orange, <= 20 pts, and every day with no 1DTE snapshot at 2:30 or 2:00 PM CT), LOW (red, > 20 pts). Green band (0-10 pts) and orange band (10-20 pts) show target zones. The prox-centroid weights gamma by |gamma| / distance_from_price^2, so nearby walls dominate.',
  `Focus on: (1) what fraction of points fall within the green +/-10 pt band; the chart takes each day's T-30min (2:30 PM CT) snapshot, as the stored pin_accuracy_by_method rates do, but falls back to the 2:00 PM CT snapshot on a day without one, a day the stored rates leave out, so the two can differ by those days; no stored test or chance rate goes with the chart's own band rate, while the stored prox_centroid rate has one: snapshot_price_baseline holds how often the price in the 2:30 PM CT snapshot alone lands within 10 and within 20 pts of settlement, and prox_centroid_vs_snapshot_price tests the centroid against it, but both cover the stored rates' days (the 2:30 PM CT snapshot alone), less any day with no snapshot price, not the chart's (2:30 PM CT, else 2:00 PM CT), so do not set the chart's rate against them as if the two covered the same days; give the chart's rate as a rate: do not test it against 50% or call it better than chance; the same goes for the +/-20 pt rate and every other band rate: each one places a butterfly on the pin, not a credit spread, so do not set it against the 9:1 break-even or 90%, or read it as a credit spread's short strikes holding, (2) whether HIGH confidence points cluster tighter than MEDIUM/LOW — if so, that suggests the disagreement-based confidence metric helps; say whether a test in the data checks it, and if none does, call it a hypothesis, (3) the directional bias — are errors clustered left (centroid too low) or right (centroid too high)? A systematic bias means the centroid formula needs adjustment, (4) outliers in the LOW confidence tier — these represent days when 0DTE and 1DTE gamma profiles disagreed strongly AND the prediction was poor, (5) the overall distribution shape — normal distribution centered at 0 is ideal. ${PIN_DAY_COUNTS_NOTE} ${PIN_READING_NOTE} ${PIN_OI_PREDICTORS_NOTE}`,
)}

${plotRefBlock(
  'pin_time_decay',
  SRC_PIN_TIME_DECAY,
  'Line chart showing average distance from prox-weighted centroid to settlement at 4 checkpoints, ending at T-30min (2:30 PM CT): T-4hr (11:00 AM CT), T-2hr (1:00 PM CT), T-1hr (2:00 PM CT) and T-30min (2:30 PM CT). The chart has no reading at the 3:00 PM CT close. Line color is cyan with area fill below. Each point is annotated with its average distance and its day count, as "<average distance> (n=<days>)"; the days behind a checkpoint can differ from one checkpoint to the next. A declining line suggests that gamma profiles become more predictive as expiration approaches; say whether a test in the data checks it, and if none does, call it a hypothesis.',
  `Focus on: (1) the slope of improvement — is the biggest jump from T-4hr to T-2hr (early information gain) or from T-1hr to T-30min (late convergence)? No test in the data checks the change between two checkpoints, so give its size in points and do not call it real, significant or proven, (2) the average distance at the T-30min point (2:30 PM CT), the last before the close, quoted as a number; that point is the stored pin_accuracy_by_method prox_centroid avg_distance (both read the 2:30 PM CT snapshot on the same days, to one decimal), and its n is that rate's n_days; no test in the data sets a distance below which the centroid is usable, so do not call it reliable or unreliable on a cutoff, (3) any non-monotonic behavior (accuracy getting worse from one checkpoint to the next, T-30min included) — this would indicate a regime shift or data quality issue, (4) the practical implication for BWB timing, without naming an entry time: each point prints its own day count (n=), and the checkpoints need not cover the same days, so quote each n off its label and say when two points rest on different days; say what the slope suggests and call it a hypothesis. An equal n on two points does not show that they cover the same days, and nothing on the chart or stored says which days each covers, so do not call two points comparable over the same days. The stored pin_accuracy_by_method rates read the 2:30 PM CT snapshot alone, with no 2:00 PM CT fallback, and leave out a day without one. ${PIN_DAY_COUNTS_NOTE} ${PIN_READING_NOTE}`,
)}

${plotRefBlock(
  'pin_composite',
  SRC_PIN_COMPOSITE,
  'Bar chart comparing three pin risk strategies by average distance to settlement: (1) Always use 0DTE gamma (blue), (2) Always use 1DTE gamma (orange), (3) Composite strategy (green) — uses 0DTE gamma when concentration >= 40%, otherwise switches to 1DTE gamma. Each bar prints its average distance above it ("<average> pts") and, inside it, its +/-10 pt hit rate and its day count ("+/-10: <rate>", then "n=<days>"); all three bars cover the same days, so the n is the same on each. The composite bar\'s inside label adds a third line, "1DTE: <k> of <n>": the days its rule sent to 1DTE. The threshold is fixed in the code, not picked as the best of several thresholds on these days. Lower bars = better prediction accuracy.',
  `Focus on: (1) whether the composite strategy outperforms both pure strategies — if so, that suggests the concentration-gated switching rule adds value; say whether a test in the data checks the gap, and if none does, call it a hypothesis; the rule uses 0DTE gamma when concentration is at or above the threshold and 1DTE gamma below it, so a higher threshold than the 0.40 drawn here switches more days to 1DTE and a lower one keeps more days on 0DTE; never recommend a threshold change that works the other way (such as raising it to let 0DTE dominate), and since the chart draws only the 0.40 rule, call any other threshold a hypothesis; the composite bar's "1DTE: k of n" line gives the days its rule switched to 1DTE: quote that count, and never infer a count or share of days from bar heights, or from two bars that print the same value, (2) the magnitude of improvement — a 2-3 pt improvement in avg distance is meaningful for BWB placement (20-pt wide wings); each bar prints its average distance to one decimal and its +/-10 pt hit rate as a whole percent, so two bars that print the same value are equal at that precision only, and the chart does not show them equal day by day: do not write that they match, or are identical, on every day, (3) whether 1DTE is ever better than 0DTE in aggregate — if so, that suggests late-session gamma dynamics follow tomorrow's expiry more than today's, a hypothesis unless a test in the data checks it, (4) the hit rate comparison — the +/-10 pt hit rates printed in the bars are computed for the chart and not stored, and they cover the days with a 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE, not the days behind the stored pin_accuracy_by_method rates, so do not set the two against each other; no test checks the gaps between the bars, so compare them as rates only, (5) sample size concerns — this comparison requires days with a 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE strike data, which may be a subset of the full dataset; the n= on each bar is that count, the same on all three. ${PIN_DAY_COUNTS_NOTE} ${PIN_READING_NOTE} ${PIN_OI_PREDICTORS_NOTE}`,
)}

${plotRefBlock(
  'flow_by_vix',
  SRC_FLOW_BY_VIX,
  "Grouped bar chart comparing the top 4 flow sources' direction accuracy across VIX regime buckets. Each flow source is a group of 4 bars, one per VIX regime (the legend, titled VIX Regime, gives the colors). This reveals whether flow signals degrade in elevated volatility — for example, whether Market Tide accuracy drops in some VIX regime, which would justify down-weighting flow signals in high-vol sessions. The 50% dashed reference line marks coin-flip accuracy.",
  "Focus on: (1) which flow sources are most regime-stable — a source whose accuracy stays above 55% across all VIX buckets — take the value of each bucket from eda.flow_by_vix in the underlying data (its rate); a bucket with no entry for that source has fewer than 3 scored days and no bar, so leave it out and say so — is a reliable all-weather signal vs one that is only useful in calm conditions; name the sources in both categories, (2) whether any source actually improves accuracy in elevated VIX (potentially anti-correlated with vol) — this would be a contrarian signal worth elevating in the live prompt during high-VIX sessions, (3) whether the 15-20 VIX bucket (most common regime) shows meaningful differentiation between sources — if accuracy ranges from 45-70% in that bucket, the spread supports the source ranking only if the intervals of the compared sources do not overlap at the n of that bucket (the n of each bar is its total in eda.flow_by_vix, and its interval is the stored wilson_95); otherwise say it is within chance, (4) CRITICAL sample size: the total days are split across 3-4 VIX buckets, so each bucket holds only a fraction of dataset.total_days; take the n, correct count and Wilson 95% interval of each bar from eda.flow_by_vix in the underlying data (total, correct and wilson_95; rate and wilson_95 are fractions, so [0.189, 0.733] reads as 19% to 73%) and use a bar label only to find its bar; quote the stored interval for each bar you discuss: the stored interval is a Wilson interval, and name the method of any other interval you quote; as a rule of thumb, at n=10 a Wilson 95% interval is about 50pp wide, so a 7-of-10 (70%) bar has a CI of about [40%, 89%] — flag any bar whose stored interval overlaps 50%; a bar below 50% whose interval overlaps 50% is chance, not a signal to fade, (5) whether the flow reliability ranking from the flow_reliability plot holds within each VIX bucket — if Market Tide is ranked #1 overall but drops to #3 in elevated VIX, say whether the plot supports ranking the sources differently by VIX bucket, without assuming the live prompt ranking is right, (6) if you compare a figure here with the live prompt's flow accuracy, name both reasons they differ: this plot scores settlement direction against the open while the live prompt scores against SPX's 9:00 AM CT price, and this plot counts only the labeled days, split across VIX buckets, while the live prompt's figures cover many more days.",
)}

${plotRefBlock(
  'cluster_transitions',
  SRC_CLUSTER_TRANSITIONS,
  "Markov transition probability heatmap for day-type clusters. Each row is a 'from' cluster (today's day type); each column is a 'to' cluster (next trading day's type). Cell (i,j) = P(next day is cluster j | today is cluster i). Row sums to 1.0. High diagonal values indicate regime persistence (today's cluster tends to repeat the next day). High off-diagonal values indicate systematic regime rotation. This is operationally important: if you are in a low-volatility cluster today with 80% probability of staying tomorrow, you have advance notice to continue current strategy sizing.",
  'Focus on: (1) diagonal dominance — if diagonal cells are all > 0.5, that suggests regime persistence, with yesterday\'s cluster carrying over; say whether a test in the data checks it, and if none does, call it a hypothesis; state the minimum diagonal value and which cluster is LEAST persistent (most likely to switch), (2) the specific high off-diagonal transitions — if cluster 0 → cluster 1 has p=0.60, this is an actionable signal: when in cluster 0, prepare for cluster 1 conditions the next day; name any off-diagonal cell above 0.3 and state its trading implication, (3) whether any cluster is a "trap" state — a cluster where almost all transitions go to a single other cluster (one dominant off-diagonal) would indicate a predictable forced rotation, (4) CRITICAL sample size: with k clusters spread over the days in the dataset, the rarest cluster may hold only a handful of days (read the counts from the clusters_pca legend); at n=5 transitions, each cell\'s empirical probability has a 95% CI of roughly ±40%; flag cells based on small n before drawing operational conclusions, (5) whether the transition probabilities align with the VIX regime dynamics observed in other plots — if high-VIX clusters show lower self-transition rates (more unstable), that suggests VIX as a regime-change predictor worth monitoring; say whether a test in the data checks it, and if none does, call it a hypothesis.',
)}

${plotRefBlock(
  'flow_q1_distributions',
  SRC_FLOW_Q1_DISTRIBUTIONS,
  'Four-panel (2x2) distribution overview of UW (Unusual Whales) 0-1 DTE SPXW repeated-hit flow alerts. These alerts are ingested via cron from the UW API and represent unusual options activity on SPX weekly options expiring today or tomorrow. Top-left: total premium distribution on log10 scale (captures the heavy right tail of institutional-size trades). Top-right: ask-side ratio (fraction of volume at the ask — values near 1.0 indicate aggressive buying). Bottom-left: distance percentage from ATM (negative = ITM, positive = OTM, zero line = at-the-money). Bottom-right: alert rule category counts from UW classification.',
  'Focus on: (1) the premium distribution shape — is it log-normal as expected, or does it show a bimodal pattern suggesting two distinct populations (retail vs institutional flow)? If the median premium is below $50K, most alerts may be retail noise, (2) the ask-side ratio — if the distribution is concentrated above 0.7, alerts are predominantly aggressive (ask-side) trades which carry stronger directional signal, (3) the distance_pct distribution — are most alerts clustered near ATM (< 1%) or spread across OTM strikes? ATM clustering suggests hedging; OTM concentration suggests directional bets, (4) the alert rule breakdown — which UW rule categories dominate? If one rule accounts for >60% of alerts, the dataset may lack diversity in flow signal types.',
)}

${plotRefBlock(
  'flow_q2_time_of_day',
  SRC_FLOW_Q2_TIME_OF_DAY,
  'Two-panel time distribution of flow alerts during the CT trading session. Left: minute-level histogram (5-minute bins from 08:30 to 15:00 CT) showing when alerts fire during the day. Right: hourly aggregation. Both are in Central Time. The session bounds match the regular SPX session (08:30-15:00 CT).',
  'Focus on: (1) the intraday concentration pattern — is there a strong opening burst (08:30-09:00 CT) that decays, or a more uniform distribution? A heavy opening cluster means alerts are reacting to overnight positioning unwind, which has different information content than mid-session alerts, (2) whether there is a lunch lull (11:30-12:30 CT) — the absence of alerts during low-volume periods would suggest they are volume-dependent signals, (3) any late-session spike (14:00-15:00 CT) — this is the 0DTE gamma intensification window, and flow alerts here may carry outsized pin risk information, (4) the practical implication for the live trading system: if 80%+ of alerts fire before 10:00 CT, the T1 checkpoint already captures most flow signal and later checkpoints add little incremental information.',
)}

${plotRefBlock(
  'flow_q3_directional',
  SRC_FLOW_Q3_DIRECTIONAL,
  'Bar chart classifying all flow alerts as bullish (OTM calls), bearish (OTM puts), or neutral (ITM options on either side). Green/gray/red color coding. The classification uses the is_itm flag and option type from the UW data. This shows the aggregate directional tilt of unusual flow activity across the dataset.',
  'Focus on: (1) the bullish/bearish ratio — a ratio well above 1.0 across the full dataset would suggest a structural call-buying bias in SPX weekly options (common in trending bull markets), a hypothesis since no test in the data checks the ratio, while near 1.0 suggests balanced flow, (2) the neutral (ITM) fraction — a large neutral bar means many alerts are on ITM options which are typically hedging or rolling activity, not directional bets; if neutral exceeds 30%, the directional signal from flow alerts is diluted, (3) comparison against the base rate of settlement direction — if the dataset is 55% up-settlement and 60% of alerts are bullish, flow alerts may simply mirror the underlying trend rather than providing alpha, (4) sample size — state the total N and whether it is sufficient to trust the ratio as representative of typical market conditions.',
)}

${plotRefBlock(
  'flow_q4_returns_by_rule',
  SRC_FLOW_Q4_RETURNS_BY_RULE,
  'Bar chart of mean 15-minute forward returns (in basis points) for each combination of UW alert_rule and option type (call/put). Green bars = call alerts, red bars = put alerts. The forward return is measured from the alert timestamp to 15 minutes later. This tests whether different UW alert rule categories carry distinct short-term predictive power for SPX price movement.',
  'Focus on: (1) which rule × type combinations show positive mean returns — these are candidate flow signals for near-term direction, hypotheses since no test in the data checks the mean returns; a call alert with positive 15-min return means buying after the alert was profitable on average, (2) the magnitude — returns of ±5 bps over 15 minutes are meaningful for 0DTE SPX options (roughly ±3 pts on a 5800 SPX), (3) whether calls and puts within the same rule show opposite signs (expected if the rule captures genuine directional flow) or same signs (suggests the rule captures volatility events, not direction), (4) CRITICAL: 15-minute returns are noisy and require large n per group for statistical reliability — groups with n < 20 should be flagged as unreliable regardless of how extreme the mean return appears, (5) whether any rule × type combination shows consistently negative returns — this would be an anti-signal worth fading in the live system.',
)}

${plotRefBlock(
  'flow_q5_premium_vs_return',
  SRC_FLOW_Q5_PREMIUM_VS_RETURN,
  'Scatter plot of log10(total_premium) on x-axis vs 15-minute forward return on y-axis, colored by option type (green = calls, red = puts). Linear trendline (blue dashed) fitted via polyfit. Pearson r and p-value in the title. This tests whether larger premium trades carry stronger directional signal — the hypothesis is that institutional-size flow (high premium) is more informative than retail-size flow.',
  'Focus on: (1) the Pearson r and p-value — at the dataset n, is the correlation statistically significant? A positive r for calls would mean larger call trades predict upward moves; a negative r would be surprising and worth investigating, (2) the scatter pattern — is it a clean linear relationship (r > 0.3) or a noisy cloud (r < 0.1)? If the cloud dominates, premium size alone does not predict direction, (3) whether separating calls from puts would show different slopes — the aggregate Pearson r may mask opposing relationships in the two groups, (4) the practical threshold: if only trades above $500K premium show a meaningful return pattern, the live system should filter flow alerts by a minimum premium floor before using them for directional bias, (5) outliers — individual large-premium trades with extreme returns may dominate the trendline; note if the regression appears driven by 1-2 points.',
)}

${plotRefBlock(
  'nope_direction_by_sign',
  SRC_NOPE_DIRECTION_BY_SIGN,
  'Bar chart comparing up-day settlement rates when NOPE (Net Options Pricing Effect) at checkpoint T1 is positive vs negative. NOPE measures the net delta impact of all SPY options flow normalized by SPY share volume — positive NOPE means net call-delta pressure (bullish options positioning), negative means net put-delta pressure. Fisher exact test p-value is shown in the title. Baseline up-day rate shown as gray dashed line.',
  "Focus on: (1) the directional separation — if positive NOPE days settle up at 65%+ while negative NOPE days settle up at <45%, the signal may have predictive power, and it would deserve a slot in the live system Rule 8 signal hierarchy if the Fisher exact test in (2) clears chance, (2) the Fisher exact p-value — at the dataset n, p < 0.05 means the effect is statistically significant; p > 0.15 means it could be chance, (3) comparison against existing flow sources — Market Tide's accuracy is not in this plot's data, so quote no figure or star for it and name the comparison with the flow_reliability plot as one still to make; if NOPE's rate turns out higher, that alone does not justify weighting it higher in the live prompt, since no test in the data checks the difference between the two rates, (4) the baseline up-rate — if the dataset has a strong bull bias (>60% up days), even a 65% positive-NOPE up-rate may not beat the base rate meaningfully, (5) sample size per bar — with small n, the bars may be misleading; state the counts; no interval is stored for these rates, so do not work one out: the stored Fisher p is the test of the sign split.",
)}

${plotRefBlock(
  'nope_mt_agreement',
  SRC_NOPE_MT_AGREEMENT,
  'Three-bar chart showing correct prediction rates when NOPE and Market Tide agree bullish, agree bearish, or disagree at checkpoint T1. Market Tide leans bullish when its NCP - NPP at checkpoint T1 is above zero (net call premium minus net put premium, mt_ncp_t1 - mt_npp_t1) and bearish when it is below zero; a day where the two are equal or either is missing makes no call and is left out of every bar. For agree-bullish, correct = up-day rate. For agree-bearish, correct = down-day rate (inverted). For disagree, up-day rate is shown as reference only (no prediction made). Overall up-rate baseline shown as blue dashed line.',
  "Focus on: (1) whether agreement boosts accuracy — if agree-bull correct rate (say 75%) exceeds both NOPE-alone (positive_nope_up_rate in this plot's data, NOPE's right-call rate on days it reads bullish) and Market Tide-alone (that accuracy is not in this plot's data, so quote no figure for it and name the comparison as one still to make), the conjunction filter may add real value and would be worth testing as a live-prompt signal; no test in the data checks either gap, so say whether the plot supports that claim given its sample sizes, and call it a hypothesis, (2) the agree-bearish correct rate — this is the harder test since down days are the minority class; a high rate here (>60%) would be especially valuable for CCS selection, (3) the disagree bar — if disagreement up-rate is near 50%, conflicting signals genuinely indicate uncertainty and the system should reduce confidence or sit out, (4) the agree-bull vs agree-bear sample sizes — extreme asymmetry (e.g., 25 agree-bull vs 5 agree-bear) means the bearish agreement rate is unreliable, (5) the operational implication: define the specific conjunction rule (\"if NOPE > 0 AND Market Tide NCP - NPP > 0, then bullish bias at +X confidence\") and the expected P&L impact at 9:1 risk/reward.",
)}

${plotRefBlock(
  'nope_flips_vs_range',
  SRC_NOPE_FLIPS_VS_RANGE,
  'Scatter plot of morning NOPE sign flips (x-axis) vs full-day SPX range in points (y-axis). AM sign flips count how many times NOPE crossed zero during the 09:30-11:30 ET morning window — frequent sign changes indicate oscillating options flow with no consistent directional pressure. Orange dots with blue trendline. Spearman rho and p-value in the title. The plot title ends "(end of day, research)": the AM window is 09:30-11:30 ET (08:30-10:30 CT), which closes after the 10:00 CT cut, so this sets an aggregate that was not complete at 10:00 CT against how the day ended. It is after-the-fact research, not a morning signal.',
  'This plot is end-of-day research: state implications as hypotheses to test with data cut at 10:00 CT, and do not propose any of it as a rule for the live 10:00 CT prompt. Focus on: (1) the Spearman rho sign and significance — a positive rho (more flips → wider range) would support the hypothesis that sign flips indicate chop and wider ranges, to be tested on flips counted only through 10:00 CT, (2) the practical threshold — is there a flip count above which ranges are consistently wider (e.g., >4 flips → range > 30 pts)? That would be a threshold hypothesis to test on data cut at 10:00 CT, (3) whether the relationship is linear or has a threshold effect — the trendline may be flat for 0-2 flips and steep for 3+, which means a simple correlation underestimates the signal at the extremes, (4) sample size and the flip count distribution — if most days have 0-1 flips and only 3-4 days have 4+ flips, the tail is unreliable, (5) cross-reference with GEX regime: do high-flip + negative-GEX days produce the widest ranges? That interaction would be a further hypothesis to test.',
)}

${plotRefBlock(
  'nope_cumdelta_vs_move',
  SRC_NOPE_CUMDELTA_VS_MOVE,
  'Scatter plot of AM cumulative NOPE delta (x-axis) vs full-session SPX close-minus-open move in points (y-axis). The cumulative delta sums all signed NOPE readings during the morning session — a large positive value means persistent call-delta pressure, large negative means persistent put-delta pressure. Green dots = up days, red dots = down days. Blue trendline. Pearson r and p-value in title. The plot title ends "(end of day, research)": the AM window is 09:30-11:30 ET (08:30-10:30 CT), which closes after the 10:00 CT cut, so this sets an aggregate that was not complete at 10:00 CT against how the day ended. It is after-the-fact research, not a morning signal.',
  'This plot is end-of-day research: state implications as hypotheses to test with data cut at 10:00 CT, and do not propose any of it as a rule for the live 10:00 CT prompt. Focus on: (1) the Pearson r direction and significance — a positive r means AM cumulative call-delta pressure goes with upward closes (the intuitive direction); state the exact r and p, (2) the trendline slope in practical terms — how many points of close-open move does each unit of cumulative NOPE delta go with? That is a hypothesis to test on data cut at 10:00 CT before it informs any strike offset, (3) whether green (up) and red (down) dots separate cleanly along the trendline or intermix — clean separation would support the hypothesis; intermixing means the signal carries noise, (4) outliers — any large cumulative delta day with opposite settlement direction is a failure case worth investigating (market override of options flow signal), (5) how this cross-references Market Tide / flow-agreement signals — if cumulative NOPE delta agrees with Market Tide direction, the conjunction is a hypothesis worth testing with data cut at 10:00 CT.',
)}

${plotRefBlock(
  'nope_magnitude_vs_move',
  SRC_NOPE_MAGNITUDE_VS_MOVE,
  'Bar chart of mean absolute SPX move (|close - open| in pts) bucketed by NOPE magnitude terciles at T1: low |NOPE|, mid |NOPE|, high |NOPE|. Tests whether stronger NOPE readings (either direction) predict larger absolute moves — the conviction hypothesis. Blue/purple/orange bars. Spearman rho in title.',
  'Focus on: (1) whether the bars show a monotonic increase (low → mid → high NOPE magnitude → larger absolute moves) — if the Spearman rho in (3) clears chance, this supports NOPE magnitude as a conviction indicator that the live system could use for sizing (high |NOPE| = larger position); otherwise call it a hypothesis, (2) the magnitude difference — if high |NOPE| days average 25 pts vs low |NOPE| at 15 pts, that 10-pt spread matters for credit spread width selection, (3) Spearman rho significance — at the dataset n, is the rank correlation statistically meaningful or just tercile artifacts with small n? (4) whether this interacts with direction — high magnitude + correct direction = best case; high magnitude + wrong direction = worst case (the 9:1 risk/reward amplifies both), (5) sample size per tercile — each has n/3 days; state the counts and whether any tercile mean is driven by a single outlier day.',
)}

<output_format>
Respond with a valid JSON object containing exactly these 3 fields:
{
  "what_it_means": "...",
  "how_to_apply": "...",
  "watch_out_for": "..."
}

Each field should contain 2-5 paragraphs of substantive analysis. Every sentence must add information — do not pad with filler, throat-clearing, or vague generalities. Be specific: cite numbers from the data, reference specific features by name, and connect findings to concrete trading decisions.

Do NOT wrap the JSON in markdown code fences. Return raw JSON only.
</output_format>`;
