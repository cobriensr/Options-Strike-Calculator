"""
Phase 1.5: Exploratory Data Analysis

Validates trading rules, ranks features against the day's range, and
identifies patterns in structured trading data. It reads no review grade
(recommended_structure, structure_correct, confidence): those come from
review-mode analyses written with hindsight.

Usage:
    python3 ml/eda.py

Requires: pip install psycopg2-binary pandas scipy statsmodels
"""

import sys
import warnings

try:
    import numpy as np
    import pandas as pd
    from scipy import stats
    from statsmodels.stats.multitest import multipletests
    from statsmodels.stats.proportion import proportion_confint
except ImportError:
    print("Missing dependencies. Run:")
    print("  ml/.venv/Scripts/pip install psycopg2-binary pandas scipy statsmodels")
    sys.exit(1)

from research_ledger import research_run
from utils import (
    DARK_POOL_FEATURES,
    EOD_TIMING,
    FLOW_BY_VIX_MIN_DAYS,
    FLOW_BY_VIX_SOURCES,
    IV_PCR_FEATURES,
    OPTIONS_VOLUME_EOD_FEATURES,
    POST_CUT_COLUMNS,
    RETIRED_COLUMNS,
    filter_by_completeness,
    flow_hits,
    flow_hits_by_vix,
    load_data,
    save_section_findings,
    section,
    subsection,
    takeaway,
    validate_dataframe,
    verdict,
    wilson_star_bounds,
)

# The IV monitor (iv_monitor) has had no writer since this date.
IV_RETIRED = "retired (source stopped 2026-04-30)"


def _timing_tag(col: str) -> str:
    """What to print after a column's name when no 10:00 CT model may read it.

    A column built from data after 10:00 CT, or one whose source stopped, is
    still fair research against the day's outcome, as long as the output says
    so. A morning column gets no tag.
    """
    if col in RETIRED_COLUMNS:
        return f" [{IV_RETIRED}]"
    if col in POST_CUT_COLUMNS:
        return " [after 10:00 CT]"
    return ""


def _saved_predictor(entry: dict) -> dict:
    """Tag a saved ranked-feature entry whose column no 10:00 CT model may read.

    The printed report tags such a column (`_timing_tag`); the saved JSON gets
    the same fact as a `timing` field, so a reader of findings.json cannot take
    an end-of-day predictor for a morning one. A morning column is left as is.
    """
    if entry["feature"] in POST_CUT_COLUMNS:
        entry["timing"] = EOD_TIMING
    return entry


def _not_enough_labeled(n: int) -> str:
    """What a predictor table with no rows prints, and its saved list's note."""
    return f"Not enough labeled days for this test ({n} labeled)."


# Numeric columns the range ranking never ranks: the day's outcomes, the
# bookkeeping columns, the calendar, and the review grade (structure_correct),
# which carries hindsight.
_NOT_FEATURES = frozenset(
    {
        "feature_completeness",
        "day_range_pts",
        "day_range_pct",
        "settlement",
        "day_open",
        "day_high",
        "day_low",
        "close_vs_open",
        "vix_close",
        "vix1d_close",
        "structure_correct",
        "label_completeness",
        "day_of_week",
        "is_friday",
        "is_event_day",
    }
)


def _feature_columns(frame: pd.DataFrame) -> list[str]:
    """The numeric columns of frame that the range ranking may rank."""
    numeric_cols = frame.select_dtypes(include=[np.number]).columns
    return [c for c in numeric_cols if c not in _NOT_FEATURES]


# ── Data Loading ─────────────────────────────────────────────


def load_data_eda() -> pd.DataFrame:
    """Every analysis here reads this frame: days at 80% completeness or more.

    Like every other reader, the EDA drops days below that (the holidays, the
    days with no 10:00 view and the January 2026 days whose snapshot values are
    leftovers of unknown time of day) rather than read them against the day's
    outcome.
    """
    return filter_by_completeness(
        load_data("""
        SELECT f.*, o.settlement, o.day_open, o.day_high, o.day_low,
               o.day_range_pts, o.day_range_pct, o.close_vs_open,
               o.vix_close, o.vix1d_close,
               l.recommended_structure, l.structure_correct,
               l.confidence AS label_confidence,
               l.charm_diverged, l.naive_charm_signal,
               l.spx_flow_signal, l.market_tide_signal,
               l.spy_flow_signal, l.gex_signal,
               l.range_category, l.settlement_direction,
               l.flow_was_directional
        FROM training_features f
        LEFT JOIN outcomes o ON o.date = f.date
        LEFT JOIN day_labels l ON l.date = f.date
        ORDER BY f.date ASC
    """)
    )


# ── Analysis 1: Rule Validation ──────────────────────────────


def rule_validation(df: pd.DataFrame) -> None:
    section("1. RULE VALIDATION")
    print("  Testing whether your 16 rules hold against actual outcomes.\n")

    has_range = df["day_range_pts"].notna()
    dr = df.loc[has_range].copy()
    dr["day_range_pts"] = dr["day_range_pts"].astype(float)

    # Rule 16: Negative GEX → wider ranges
    subsection("Rule 16: Negative GEX should produce wider ranges")
    if "gex_oi_t1" in dr.columns:
        pos_gex = dr[dr["gex_oi_t1"].astype(float) > 0]["day_range_pts"]
        neg_gex = dr[dr["gex_oi_t1"].astype(float) <= 0]["day_range_pts"]
        if len(pos_gex) > 1 and len(neg_gex) > 1:
            print(
                f"  Positive GEX days (n={len(pos_gex)}):  {pos_gex.mean():.0f} pts avg range"
            )
            print(
                f"  Negative GEX days (n={len(neg_gex)}):  {neg_gex.mean():.0f} pts avg range"
            )
            diff = neg_gex.mean() - pos_gex.mean()
            # Compute Cohen's d effect size
            pooled_std = np.sqrt(
                (
                    (len(pos_gex) - 1) * pos_gex.std() ** 2
                    + (len(neg_gex) - 1) * neg_gex.std() ** 2
                )
                / (len(pos_gex) + len(neg_gex) - 2)
            )
            cohens_d = (
                (neg_gex.mean() - pos_gex.mean()) / pooled_std if pooled_std > 0 else 0
            )
            print(
                f"  Effect size: Cohen's d = {cohens_d:.2f} ({'large' if abs(cohens_d) >= 0.8 else 'medium' if abs(cohens_d) >= 0.5 else 'small'})"
            )
            confirmed = neg_gex.mean() > pos_gex.mean()
            print(
                verdict(
                    confirmed,
                    f"only {len(pos_gex)} positive GEX days in sample"
                    if len(pos_gex) < 5
                    else f"negative GEX adds {diff:+.0f} pts to avg range",
                )
            )
        else:
            print("  Not enough data to split by GEX sign")

    # VIX1D inversion → range-bound
    subsection("VIX1D Inversion: VIX1D << VIX should mean tighter range")
    if "vix1d_vix_ratio" in dr.columns:
        inverted = dr[dr["vix1d_vix_ratio"].astype(float) < 0.80]["day_range_pts"]
        normal = dr[dr["vix1d_vix_ratio"].astype(float) >= 0.80]["day_range_pts"]
        if len(inverted) > 1 and len(normal) > 1:
            print(
                f"  Inverted days  (VIX1D/VIX < 0.80, n={len(inverted)}):  {inverted.mean():.0f} pts avg"
            )
            print(
                f"  Normal days    (VIX1D/VIX >= 0.80, n={len(normal)}):  {normal.mean():.0f} pts avg"
            )
            confirmed = inverted.mean() < normal.mean()
            if confirmed:
                print(
                    verdict(
                        True,
                        f"inverted days are {normal.mean() - inverted.mean():.0f} pts tighter",
                    )
                )
            else:
                print(
                    verdict(
                        False,
                        f"inverted days are actually {inverted.mean() - normal.mean():.0f} pts WIDER",
                    )
                )

    # Charm pattern → range. charm_pattern is the day's last 0DTE ladder, so
    # this compares a pattern known only after the close with that day's range.
    subsection(
        "All-Negative Charm (end of day): Should produce larger ranges (trending days)"
    )
    if "charm_pattern" in dr.columns:
        patterns = {}
        for pattern in sorted(dr["charm_pattern"].dropna().unique()):
            subset = dr[dr["charm_pattern"] == pattern]["day_range_pts"]
            if len(subset) > 0:
                patterns[pattern] = (len(subset), subset.mean(), subset.median())
                print(
                    f"  {pattern:20s}  n={len(subset):2d}   avg={subset.mean():.0f} pts   median={subset.median():.0f} pts"
                )

        if "all_negative" in patterns and len(patterns) > 1:
            neg_avg = patterns["all_negative"][1]
            other_avgs = [v[1] for k, v in patterns.items() if k != "all_negative"]
            overall_other = np.mean(other_avgs)
            confirmed = neg_avg > overall_other
            if confirmed:
                print(
                    verdict(
                        True,
                        f"all-negative averages {neg_avg:.0f} pts vs {overall_other:.0f} pts for others",
                    )
                )
            else:
                print(
                    verdict(
                        False,
                        f"all-negative is actually the NARROWEST at {neg_avg:.0f} pts",
                    )
                )
                takeaway(
                    "This contradicts the rule. All-negative charm (naive) may be\n"
                    "            unreliable -- Periscope Charm often contradicts it. With only\n"
                    f"            {patterns['all_negative'][0]} samples, monitor as data grows."
                )

    # Flow agreement → directionality
    subsection("Flow Agreement: High agreement should predict direction")
    if "flow_agreement_t1" in dr.columns and "settlement_direction" in dr.columns:
        high_agree = dr[dr["flow_agreement_t1"].astype(float) >= 4]
        low_agree = dr[dr["flow_agreement_t1"].astype(float) < 4]

        if len(high_agree) > 0:
            ha_correct = (high_agree["flow_was_directional"] == True).sum()
            ha_pct = ha_correct / len(high_agree)
            print(
                f"  High agreement (>=4 sources, n={len(high_agree)}):  "
                f"predicted direction {ha_correct}/{len(high_agree)} ({ha_pct:.0%})"
            )
        if len(low_agree) > 0:
            la_correct = (low_agree["flow_was_directional"] == True).sum()
            la_pct = la_correct / len(low_agree)
            print(
                f"  Low agreement  (<4 sources, n={len(low_agree)}):  "
                f"predicted direction {la_correct}/{len(low_agree)} ({la_pct:.0%})"
            )

        if len(high_agree) > 0 and len(low_agree) > 0:
            confirmed = ha_pct > la_pct
            print(
                verdict(
                    confirmed,
                    f"high agreement is {ha_pct - la_pct:+.0%} more accurate"
                    if confirmed
                    else "no meaningful difference",
                )
            )

    # Day of week
    subsection("Day of Week Effect")
    if "day_of_week" in dr.columns:
        day_names = {
            0: "Sun",
            1: "Mon",
            2: "Tue",
            3: "Wed",
            4: "Thu",
            5: "Fri",
            6: "Sat",
        }
        dow_data = []
        dr_dow = dr[dr["day_of_week"].notna()].copy()
        dr_dow["day_of_week"] = dr_dow["day_of_week"].astype(int)
        for dow in sorted(dr_dow["day_of_week"].unique()):
            subset = dr_dow[dr_dow["day_of_week"] == dow]["day_range_pts"]
            if len(subset) > 0:
                name = day_names.get(dow, str(dow))
                dow_data.append((name, len(subset), subset.mean(), subset.median()))
                print(
                    f"  {name}  (n={len(subset):2d}):  {subset.mean():.0f} pts avg,  {subset.median():.0f} median"
                )

        if dow_data:
            widest = max(dow_data, key=lambda x: x[2])
            narrowest = min(dow_data, key=lambda x: x[2])
            takeaway(
                f"{widest[0]} has the widest ranges ({widest[2]:.0f} pts), "
                f"{narrowest[0]} the narrowest ({narrowest[2]:.0f} pts).\n"
                f"            Consider sizing down on {widest[0]}s or widening strikes."
            )


# ── Analysis 2: Feature Importance ───────────────────────────


def feature_importance(df: pd.DataFrame) -> None:
    section("2. FEATURE IMPORTANCE")
    print("  Which features best predict the day's range category?\n")

    has_range = df[df["range_category"].notna()].copy()
    feature_cols = _feature_columns(has_range)

    # Range prediction
    subsection("Top predictors of RANGE CATEGORY (narrow vs wide vs extreme)")
    if len(has_range) < 10:
        print(f"  {_not_enough_labeled(len(has_range))}")
        return

    categories = has_range["range_category"].unique()
    f_scores = []

    for col in feature_cols:
        groups = []
        for cat in categories:
            vals = (
                has_range[has_range["range_category"] == cat][col]
                .dropna()
                .astype(float)
            )
            if len(vals) >= 2:
                groups.append(vals.values)
        if len(groups) >= 2:
            with warnings.catch_warnings():
                warnings.filterwarnings(
                    "ignore", message="invalid value", category=RuntimeWarning
                )
                h_stat, p = stats.kruskal(*groups)
            if not np.isnan(h_stat):
                f_scores.append((col, h_stat, p))

    f_scores.sort(key=lambda x: x[1], reverse=True)

    if len(f_scores) > 1:
        raw_pvals = np.array([s[2] for s in f_scores])
        valid_mask = ~np.isnan(raw_pvals)
        pvals_adj = np.full(len(raw_pvals), np.nan)
        if valid_mask.sum() > 1:
            _, pvals_adj[valid_mask], _, _ = multipletests(
                raw_pvals[valid_mask], method="fdr_bh"
            )
        elif valid_mask.sum() == 1:
            pvals_adj[valid_mask] = raw_pvals[valid_mask]
        f_scores = [
            (col, h, p_raw, p_adj)
            for (col, h, p_raw), p_adj in zip(f_scores, pvals_adj)
        ]

    for item in f_scores[:10]:
        col, h_stat, p_raw = item[0], item[1], item[2]
        p_adj = item[3] if len(item) > 3 else p_raw
        sig = " **" if p_adj < 0.05 else " *" if p_adj < 0.10 else ""
        tagged = col + _timing_tag(col)
        print(f"  {tagged:35s}  H={h_stat:6.2f}  p={p_raw:.3f}  q={p_adj:.3f}{sig}")
    if not f_scores:
        print(f"  {_not_enough_labeled(len(has_range))}")

    strong = [c[0] for c in f_scores if (c[3] if len(c) > 3 else c[2]) < 0.05]
    if strong:
        named = ", ".join(c + _timing_tag(c) for c in strong[:4])
        takeaway(
            f"Strongest range predictors: {named}.\n"
            "            These features meaningfully separate NORMAL/WIDE/EXTREME days.\n"
            "            Use these to gauge expected range before entering."
        )


# ── Analysis 3: Charm Pattern Deep Dive ──────────────────────


def charm_analysis(df: pd.DataFrame) -> None:
    section("3. CHARM PATTERN DEEP DIVE (END OF DAY)")
    print("  How does naive charm pattern relate to outcomes?")
    print(
        "  After-the-fact research: charm_pattern comes from the day's last 0DTE "
        "ladder, so it is not known at 10:00 CT.\n"
    )

    has_charm = df[df["charm_pattern"].notna()].copy()
    if len(has_charm) < 5:
        print("  Not enough charm data")
        return

    for pattern in sorted(has_charm["charm_pattern"].unique()):
        subset = has_charm[has_charm["charm_pattern"] == pattern]
        n = len(subset)

        rng = subset["day_range_pts"].dropna().astype(float)

        settlement = subset["settlement_direction"].value_counts()
        up = settlement.get("UP", 0)
        down = settlement.get("DOWN", 0)
        bias = "bullish" if up > down else "bearish" if down > up else "neutral"

        range_str = f"{rng.mean():.0f} pts" if len(rng) > 0 else "?"

        print(
            f"  {pattern:20s}  n={n:2d}   range {range_str:>7s}   "
            f"{bias:8s} ({up}U/{down}D)"
        )

    # Actionable charm insights
    if (
        "all_negative" in has_charm["charm_pattern"].values
        and "all_positive" in has_charm["charm_pattern"].values
    ):
        neg_range = (
            has_charm[has_charm["charm_pattern"] == "all_negative"]["day_range_pts"]
            .dropna()
            .astype(float)
            .mean()
        )
        pos_range = (
            has_charm[has_charm["charm_pattern"] == "all_positive"]["day_range_pts"]
            .dropna()
            .astype(float)
            .mean()
        )
        neg_n = (has_charm["charm_pattern"] == "all_negative").sum()

        if neg_range < pos_range:
            takeaway(
                f"SURPRISING: All-negative charm days are NARROWER ({neg_range:.0f} pts)\n"
                f"            than all-positive ({pos_range:.0f} pts). This contradicts the\n"
                f"            'all-negative = trending day' rule. Possible explanation:\n"
                f"            naive charm is often wrong (Periscope contradicts it).\n"
                f"            Sample size is small (n={neg_n}), so keep watching."
            )
        else:
            takeaway(
                f"All-negative charm days ARE wider ({neg_range:.0f} pts vs {pos_range:.0f} pts).\n"
                "            The trending day rule holds in the data."
            )

    # Charm x GEX interaction
    subsection(
        "Charm + GEX Interaction (end of day; which combos produce the widest ranges?)"
    )
    if "gex_oi_t1" in has_charm.columns:
        has_both = has_charm[has_charm["gex_oi_t1"].notna()].copy()
        has_both["neg_gex"] = has_both["gex_oi_t1"].astype(float) < 0
        has_both["drp"] = has_both["day_range_pts"].astype(float)

        combos = []
        for charm in sorted(has_both["charm_pattern"].unique()):
            for gex_label, gex_val in [("neg GEX", True), ("pos GEX", False)]:
                subset = has_both[
                    (has_both["charm_pattern"] == charm)
                    & (has_both["neg_gex"] == gex_val)
                ]
                if len(subset) >= 2:
                    rng = subset["drp"].mean()
                    combos.append((charm, gex_label, len(subset), rng))
                    print(
                        f"  {charm:20s} + {gex_label:7s}  n={len(subset):2d}   range {rng:.0f} pts avg"
                    )

        if combos:
            widest = max(combos, key=lambda x: x[3])
            narrowest = min(combos, key=lambda x: x[3])
            takeaway(
                f"Widest range combo: {widest[0]} + {widest[1]} ({widest[3]:.0f} pts, n={widest[2]})\n"
                f"            Narrowest combo: {narrowest[0]} + {narrowest[1]} ({narrowest[3]:.0f} pts, n={narrowest[2]})\n"
                f"            Size positions accordingly."
            )


# ── Analysis 4: Flow Agreement ───────────────────────────────


def flow_analysis(df: pd.DataFrame) -> None:
    section("4. FLOW SOURCE RELIABILITY")
    print("  Which flow sources actually predict settlement direction?\n")

    has_flow = df[df["flow_agreement_t1"].notna()].copy()

    # Per-source reliability (the most actionable table)
    # (column prefix, label). A source is scored on the sign of NCP - NPP.
    sources = [
        ("mt", "Market Tide"),
        ("spx", "SPX Net Flow"),
        ("spy", "SPY Net Flow"),
        ("qqq", "QQQ Net Flow"),
        ("spy_etf", "SPY ETF Tide"),
        ("qqq_etf", "QQQ ETF Tide"),
        ("zero_dte", "0DTE Index"),
    ]

    source_results = []
    for prefix, label in sources:
        hits = flow_hits(has_flow, prefix)
        if hits is None:
            continue
        correct, total = hits
        pct = correct / total

        # Only the interval says whether a source differs from chance: the
        # point estimate alone (60% on 50 days, 42% on 50) does not.
        lo, hi = proportion_confint(correct, total, method="wilson")
        if lo > 0.50:  # CI entirely above chance
            rating = "ABOVE CHANCE *"
        elif hi < 0.50:  # CI entirely below chance
            rating = "BELOW CHANCE *"
        else:
            rating = "WITHIN CHANCE"

        source_results.append((label, correct, total, pct, rating))
        print(
            f"  {label:20s}  {correct}/{total} ({pct:.0%})  CI [{lo:.0%}-{hi:.0%}]  {rating}"
        )

    # Summarize: name only the starred sources
    above = [s[0] for s in source_results if s[4] == "ABOVE CHANCE *"]
    below = [s[0] for s in source_results if s[4] == "BELOW CHANCE *"]

    if source_results:
        takeaway(
            f"Interval above 50%: {', '.join(above) if above else 'none'}\n"
            f"            Interval below 50%: {', '.join(below) if below else 'none'}\n"
            "            Any other source is within chance: not a signal to trust or fade."
        )

    # Flow agreement vs range
    subsection("Does high flow agreement predict range?")
    has_flow["fa1"] = has_flow["flow_agreement_t1"].astype(float)
    high = has_flow[has_flow["fa1"] >= 6]["day_range_pts"].dropna().astype(float)
    low = has_flow[has_flow["fa1"] < 6]["day_range_pts"].dropna().astype(float)
    if len(high) >= 2 and len(low) >= 2:
        print(
            f"  High agreement (>=6 sources, n={len(high)}):  {high.mean():.0f} pts avg"
        )
        print(f"  Low agreement  (<6 sources, n={len(low)}):  {low.mean():.0f} pts avg")
        if high.mean() < low.mean():
            takeaway(
                "Higher agreement = NARROWER ranges. When sources agree,\n"
                "            the market is more orderly -- good for premium selling."
            )
        else:
            takeaway(
                "Higher agreement = WIDER ranges. When sources agree,\n"
                "            the market moves more directionally."
            )


# ── Analysis 5: Dark Pool Signal ────────────────────────────


def dark_pool_analysis(df: pd.DataFrame) -> None:
    """Compare a day's dark-pool prints with that day's outcome.

    After-the-fact research: the `dp_*` columns hold every print of the day, so
    they are not known at 10:00 CT and no model reads them (the models read the
    `dp_*_10ct` columns). The analysis says "end of day" wherever it prints.
    """
    section("5. DARK POOL SIGNAL (END OF DAY)")
    print("  Does a day's end-of-day dark pool activity relate to range or direction?")
    print(
        "  After-the-fact research: the dp_* columns hold every print of the day, "
        "so they are not known at 10:00 CT.\n"
    )

    dp_cols = [c for c in DARK_POOL_FEATURES if c in df.columns]
    if not dp_cols:
        print("  No end-of-day dark pool features available yet")
        return

    has_dp = (
        df[df["dp_total_premium"].notna()].copy()
        if "dp_total_premium" in df.columns
        else df.head(0)
    )
    if len(has_dp) < 5:
        print(
            f"  Only {len(has_dp)} days with end-of-day dark pool data "
            "-- need at least 5"
        )
        return

    # Support/resistance ratio vs range
    subsection("DP Support/Resistance Ratio (end of day) vs Range")
    if (
        "dp_support_resistance_ratio" in has_dp.columns
        and "day_range_pts" in has_dp.columns
    ):
        sr = has_dp[["dp_support_resistance_ratio", "day_range_pts"]].dropna()
        sr = sr.astype(float)
        if len(sr) >= 5:
            high_support = sr[sr["dp_support_resistance_ratio"] > 1.0]["day_range_pts"]
            high_resist = sr[sr["dp_support_resistance_ratio"] <= 1.0]["day_range_pts"]
            if len(high_support) > 0 and len(high_resist) > 0:
                print(
                    f"  Support > Resistance (n={len(high_support)}):  {high_support.mean():.0f} pts avg range"
                )
                print(
                    f"  Resistance >= Support (n={len(high_resist)}):  {high_resist.mean():.0f} pts avg range"
                )

    # DP concentration vs range
    subsection("DP Concentration (end of day) vs Range")
    if "dp_concentration" in has_dp.columns and "day_range_pts" in has_dp.columns:
        conc = has_dp[["dp_concentration", "day_range_pts"]].dropna().astype(float)
        if len(conc) >= 5:
            median_conc = conc["dp_concentration"].median()
            high_conc = conc[conc["dp_concentration"] > median_conc]["day_range_pts"]
            low_conc = conc[conc["dp_concentration"] <= median_conc]["day_range_pts"]
            if len(high_conc) > 0 and len(low_conc) > 0:
                print(
                    f"  High concentration (n={len(high_conc)}):  {high_conc.mean():.0f} pts avg range"
                )
                print(
                    f"  Low concentration  (n={len(low_conc)}):  {low_conc.mean():.0f} pts avg range"
                )
                takeaway(
                    "Concentrated dark pool activity may signal institutional conviction "
                    "about support/resistance levels."
                )


# ── Analysis 6: Options Volume & Premium (end of day) ───────


def options_volume_analysis(df: pd.DataFrame) -> None:
    """Compare a day's own options-volume totals with that day's outcome.

    After-the-fact research: the same-day totals (`opt_*`) are end-of-day
    figures, not known at 10:00 CT, so no model reads them (see
    OPTIONS_VOLUME_EOD_FEATURES). That is why the analysis gates on that group
    and says "end of day" wherever it prints.
    """
    section("6. OPTIONS VOLUME & PREMIUM (END OF DAY, SAME-DAY TOTALS)")
    print("  Do a day's end-of-day options flow totals relate to structure or range?")
    print("  After-the-fact research: these totals are not known at 10:00 CT.\n")

    opt_cols = [c for c in OPTIONS_VOLUME_EOD_FEATURES if c in df.columns]
    if not opt_cols:
        print("  No end-of-day options volume features available yet")
        return

    has_opt = (
        df[df["opt_vol_pcr"].notna()].copy()
        if "opt_vol_pcr" in df.columns
        else df.head(0)
    )
    if len(has_opt) < 5:
        print(
            f"  Only {len(has_opt)} days with end-of-day options volume data "
            "-- need at least 5"
        )
        return

    # PCR vs settlement direction
    subsection("Put/Call Volume Ratio (end of day) vs Settlement Direction")
    if "opt_vol_pcr" in has_opt.columns and "settlement_direction" in has_opt.columns:
        has_both = has_opt[["opt_vol_pcr", "settlement_direction"]].dropna()
        has_both["opt_vol_pcr"] = has_both["opt_vol_pcr"].astype(float)
        if len(has_both) >= 5:
            high_pcr = has_both[has_both["opt_vol_pcr"] > 1.0]
            low_pcr = has_both[has_both["opt_vol_pcr"] <= 1.0]
            if len(high_pcr) > 0:
                up_pct = (high_pcr["settlement_direction"] == "UP").mean()
                print(
                    f"  High PCR >1.0 (n={len(high_pcr)}):  {up_pct:.0%} settled UP (contrarian signal?)"
                )
            if len(low_pcr) > 0:
                up_pct = (low_pcr["settlement_direction"] == "UP").mean()
                print(f"  Low PCR <=1.0 (n={len(low_pcr)}):  {up_pct:.0%} settled UP")

    # Bullish vs bearish premium and outcomes
    subsection("Bullish vs Bearish Premium (end of day) vs Range")
    if (
        "opt_bullish_premium" in has_opt.columns
        and "opt_bearish_premium" in has_opt.columns
    ):
        prem = (
            has_opt[["opt_bullish_premium", "opt_bearish_premium", "day_range_pts"]]
            .dropna()
            .astype(float)
        )
        if len(prem) >= 5:
            prem["bull_bear_ratio"] = prem["opt_bullish_premium"] / prem[
                "opt_bearish_premium"
            ].replace(0, float("nan"))
            median_ratio = prem["bull_bear_ratio"].median()
            bull_heavy = prem[prem["bull_bear_ratio"] > median_ratio]["day_range_pts"]
            bear_heavy = prem[prem["bull_bear_ratio"] <= median_ratio]["day_range_pts"]
            if len(bull_heavy) > 0 and len(bear_heavy) > 0:
                print(
                    f"  Bullish-heavy days (n={len(bull_heavy)}):  {bull_heavy.mean():.0f} pts avg range"
                )
                print(
                    f"  Bearish-heavy days (n={len(bear_heavy)}):  {bear_heavy.mean():.0f} pts avg range"
                )

    # Volume vs 30-day average
    subsection("Unusual Volume (end of day, vs 30-day avg)")
    if "opt_call_vol_vs_avg30" in has_opt.columns:
        vol_ratio = (
            has_opt[["opt_call_vol_vs_avg30", "opt_put_vol_vs_avg30", "day_range_pts"]]
            .dropna()
            .astype(float)
        )
        if len(vol_ratio) >= 5:
            high_call = vol_ratio[vol_ratio["opt_call_vol_vs_avg30"] > 1.5][
                "day_range_pts"
            ]
            normal = vol_ratio[vol_ratio["opt_call_vol_vs_avg30"] <= 1.5][
                "day_range_pts"
            ]
            if len(high_call) > 0 and len(normal) > 0:
                print(
                    f"  High call volume (>1.5x avg, n={len(high_call)}):  {high_call.mean():.0f} pts range"
                )
                print(
                    f"  Normal call volume (n={len(normal)}):  {normal.mean():.0f} pts range"
                )


# ── Analysis 7: IV & PCR Dynamics ───────────────────────────


def iv_pcr_analysis(df: pd.DataFrame) -> None:
    section("7. IV & PCR DYNAMICS (IV MONITOR RETIRED)")
    print("  How do intraday IV and PCR patterns relate to outcomes?")
    print(f"  The IV monitor is {IV_RETIRED}, so every day below is from before then.")
    print(
        "  iv_crush_rate and iv_spike_count are end-of-day figures, not known at "
        "10:00 CT.\n"
    )

    iv_cols = [c for c in IV_PCR_FEATURES if c in df.columns]
    if not iv_cols:
        print("  No IV/PCR features available yet")
        return

    has_iv = df[df["iv_open"].notna()].copy() if "iv_open" in df.columns else df.head(0)
    if len(has_iv) < 5:
        print(
            f"  Only {len(has_iv)} days with IV monitor data ({IV_RETIRED}) "
            "-- need at least 5"
        )
        return

    # IV spike count vs range
    subsection(f"IV Spike Count (end of day) vs Range: {IV_RETIRED}")
    if "iv_spike_count" in has_iv.columns and "day_range_pts" in has_iv.columns:
        spikes = has_iv[["iv_spike_count", "day_range_pts"]].dropna().astype(float)
        if len(spikes) >= 5:
            has_spikes = spikes[spikes["iv_spike_count"] > 0]["day_range_pts"]
            no_spikes = spikes[spikes["iv_spike_count"] == 0]["day_range_pts"]
            if len(has_spikes) > 0 and len(no_spikes) > 0:
                print(
                    f"  Days with IV spikes (n={len(has_spikes)}):  {has_spikes.mean():.0f} pts avg range"
                )
                print(
                    f"  Days without spikes (n={len(no_spikes)}):  {no_spikes.mean():.0f} pts avg range"
                )
                if has_spikes.mean() > no_spikes.mean() * 1.2:
                    takeaway(
                        "IV spikes are associated with wider ranges. "
                        "Consider widening strikes when IV spikes early."
                    )

    # PCR trend
    subsection("PCR Trend (T1 to T2) vs Settlement")
    if "pcr_trend_t1_t2" in has_iv.columns and "settlement_direction" in has_iv.columns:
        pcr = has_iv[["pcr_trend_t1_t2", "settlement_direction"]].dropna()
        pcr["pcr_trend_t1_t2"] = pcr["pcr_trend_t1_t2"].astype(float)
        if len(pcr) >= 5:
            rising = pcr[pcr["pcr_trend_t1_t2"] > 0]
            falling = pcr[pcr["pcr_trend_t1_t2"] <= 0]
            if len(rising) > 0:
                up_pct = (rising["settlement_direction"] == "UP").mean()
                print(f"  Rising PCR (n={len(rising)}):  {up_pct:.0%} settled UP")
            if len(falling) > 0:
                up_pct = (falling["settlement_direction"] == "UP").mean()
                print(f"  Falling PCR (n={len(falling)}):  {up_pct:.0%} settled UP")


# ── Key Findings Summary ─────────────────────────────────────


def key_findings(df: pd.DataFrame) -> None:
    section("KEY FINDINGS SUMMARY")

    n_days = len(df)
    n_labeled = int(df["range_category"].notna().sum())

    print(f"\n  Dataset: {n_days} trading days, {n_labeled} with outcome labels")

    # Flow reliability summary
    if "settlement_direction" in df.columns:
        has_flow = df[df["settlement_direction"].notna()]
        # (column prefix, label). A source is scored on the sign of NCP - NPP.
        sources = [
            ("spx", "SPX Net Flow"),
            ("spy_etf", "SPY ETF Tide"),
            ("qqq_etf", "QQQ ETF Tide"),
            ("mt", "Market Tide"),
            ("qqq", "QQQ Net Flow"),
        ]
        # Names only a source whose Wilson 95% interval excludes 50%: a
        # point estimate alone does not separate a source from chance.
        scored = False
        above = []
        below = []
        for prefix, label in sources:
            hits = flow_hits(has_flow, prefix)
            if hits is None:
                continue
            scored = True
            correct, total = hits
            pct = correct / total
            lo, hi = proportion_confint(correct, total, method="wilson")
            if lo > 0.50:
                above.append(f"{label} ({pct:.0%})")
            elif hi < 0.50:
                below.append(f"{label} ({pct:.0%})")

        if scored:
            print("\n  FLOW RELIABILITY (at T1):")
            if above:
                print(f"  - 95% interval above 50%: {', '.join(above)}")
            if below:
                print(f"  - 95% interval below 50%: {', '.join(below)}")
            if not above and not below:
                print("  - No source's 95% interval excludes 50%.")
    print()


# ── Persistence ─────────────────────────────────────────────


def _saved_flow_rate(correct: int, total: int) -> dict:
    """One flow rate as saved, for a `flow_reliability` source and a
    `flow_by_vix` bar: the counts, the rate and its Wilson 95% interval, with
    the rate and the interval rounded to 3 places."""
    lo, hi = proportion_confint(correct, total, method="wilson")
    return {
        "correct": correct,
        "total": total,
        "rate": round(correct / total, 3),
        "wilson_95": [round(float(lo), 3), round(float(hi), 3)],
    }


def save_findings(df: pd.DataFrame) -> dict[str, dict]:
    """Compute key metrics and save via shared helper.

    Returns the sections it saved, by name ("dataset" and "eda").
    """

    n_days = len(df)
    has_range = df[df["range_category"].notna()].copy()
    n_labeled = len(has_range)

    # ── EDA-specific data ──────────────────────────────────
    eda_data: dict = {}

    # Flow reliability
    flow_rel = {}
    if "settlement_direction" in df.columns:
        has_flow = df[df["settlement_direction"].notna()]
        # (column prefix, label). A source is scored on the sign of NCP - NPP.
        sources = [
            ("mt", "Market Tide"),
            ("spx", "SPX Net Flow"),
            ("spy", "SPY Net Flow"),
            ("qqq", "QQQ Net Flow"),
            ("spy_etf", "SPY ETF Tide"),
            ("qqq_etf", "QQQ ETF Tide"),
            ("zero_dte", "0DTE Index"),
        ]
        for prefix, label in sources:
            hits = flow_hits(has_flow, prefix)
            if hits is None:
                continue
            correct, total = hits
            # What flow_reliability.png prints: the whole percent from the
            # counts (not the rounded rate), and the star at these counts.
            above, below = wilson_star_bounds(total)
            flow_rel[label] = {
                **_saved_flow_rate(correct, total),
                "printed_pct": round(correct / total * 100),
                "star_at_or_above": above,
                "star_at_or_below": below,
            }
    eda_data["flow_reliability"] = flow_rel

    # Flow reliability by VIX regime: the bars flow_by_vix.png draws (a bucket
    # with 3+ scored days), from the same counts, keyed by the chart's labels.
    flow_by_vix: dict[str, dict] = {}
    if {"settlement_direction", "vix"} <= set(df.columns):
        for prefix, label in FLOW_BY_VIX_SOURCES:
            by_bucket = flow_hits_by_vix(df, prefix)
            if by_bucket is None:
                continue
            flow_by_vix[label] = {
                bucket: _saved_flow_rate(correct, total)
                for bucket, (correct, total) in by_bucket.items()
                if total >= FLOW_BY_VIX_MIN_DAYS
            }
    eda_data["flow_by_vix"] = flow_by_vix

    # Top range predictors (Kruskal-Wallis H)
    feature_cols = _feature_columns(has_range)
    f_scores = []
    if len(has_range) >= 10:
        categories = has_range["range_category"].unique()
        for col in feature_cols:
            groups = []
            for cat in categories:
                vals = (
                    has_range[has_range["range_category"] == cat][col]
                    .dropna()
                    .astype(float)
                )
                if len(vals) >= 2:
                    groups.append(vals.values)
            if len(groups) >= 2:
                with warnings.catch_warnings():
                    warnings.filterwarnings(
                        "ignore", message="invalid value", category=RuntimeWarning
                    )
                    h_stat, p = stats.kruskal(*groups)
                if not np.isnan(h_stat):
                    f_scores.append((col, float(h_stat), float(p)))

    f_scores.sort(key=lambda x: x[1], reverse=True)
    eda_data["top_range_predictors"] = [
        _saved_predictor({"feature": col, "H": round(h, 2), "p": round(p, 3)})
        for col, h, p in f_scores[:10]
    ]
    if not f_scores:
        eda_data["top_range_predictors_note"] = _not_enough_labeled(n_labeled)

    # ── Save dataset metadata as top-level key ─────────────
    # labeled_days: the days with a day_labels row, those with a range_category.
    dataset_data = {
        "total_days": n_days,
        "labeled_days": n_labeled,
        "date_range": [
            f"{df.index.min():%Y-%m-%d}",
            f"{df.index.max():%Y-%m-%d}",
        ],
    }
    save_section_findings("dataset", dataset_data)

    # ── Save EDA section ───────────────────────────────────
    save_section_findings("eda", eda_data)
    return {"dataset": dataset_data, "eda": eda_data}


# ── Main ─────────────────────────────────────────────────────


def main() -> None:
    # Every run is recorded in the research ledger; see research_ledger/README.md.
    with research_run("eda", params={}, declared_window=(None, None), seed=None) as run:
        print("Loading data ...")
        df = load_data_eda()
        # load_data_eda drops the days under 80% completeness before this study sees
        # a row, so the dates of the rows left would understate what was read. The
        # plan records the ml loaders as all history.
        run.observe_all_history()
        # No day at all has no date range to print: validate_dataframe below exits
        # with its message, and formatting a NaT would raise first.
        span = (
            f"{df.index.min():%Y-%m-%d} to {df.index.max():%Y-%m-%d}"
            if len(df)
            else "no day complete enough"
        )
        print(f"  {len(df)} days loaded ({span})")
        print(f"  {df['range_category'].notna().sum()} days with outcome labels")
        print(f"  {df['day_range_pts'].notna().sum()} days with outcomes")

        validate_dataframe(
            df,
            min_rows=5,
            required_columns=["day_range_pts"],
            range_checks={"vix": (9, 90)},
        )

        rule_validation(df)
        feature_importance(df)
        charm_analysis(df)
        flow_analysis(df)
        dark_pool_analysis(df)
        options_volume_analysis(df)
        iv_pcr_analysis(df)
        key_findings(df)

        # The metrics are the findings the run saved, so a run that stopped before
        # this point records none.
        run.metrics(save_findings(df))


if __name__ == "__main__":
    main()
