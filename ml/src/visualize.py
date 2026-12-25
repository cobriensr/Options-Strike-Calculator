"""
ML Data Visualizations

Generates plots that make trading patterns and feature relationships
visually obvious. Saves all plots to ml/plots/.

Usage:
    python3 ml/visualize.py

Requires: pip install psycopg2-binary pandas matplotlib seaborn
"""

import sys
from pathlib import Path

try:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.patches as mpatches
    import matplotlib.pyplot as plt
    import numpy as np
    import pandas as pd
    import seaborn as sns
except ImportError:
    print("Missing dependencies. Run:")
    print("  ml/.venv/Scripts/pip install psycopg2-binary pandas matplotlib seaborn")
    sys.exit(1)

from statsmodels.stats.proportion import proportion_confint

from research_ledger import research_run
from utils import (
    FLOW_BY_VIX_MIN_DAYS,
    FLOW_BY_VIX_SOURCES,
    FLOW_VIX_BUCKETS,
    ML_ROOT,
    POST_CUT_COLUMNS,
    RETIRED_COLUMNS,
    filter_by_completeness,
    flow_hits,
    flow_hits_by_vix,
    load_data,
    save_section_findings,
    validate_dataframe,
)

PLOT_DIR = ML_ROOT / "plots"
PLOT_DIR.mkdir(exist_ok=True)

# ── Style ────────────────────────────────────────────────────

sns.set_theme(style="darkgrid", palette="muted")
plt.rcParams.update(
    {
        "figure.facecolor": "#1a1a2e",
        "axes.facecolor": "#16213e",
        "axes.edgecolor": "#555",
        "axes.labelcolor": "#ccc",
        "text.color": "#ccc",
        "xtick.color": "#aaa",
        "ytick.color": "#aaa",
        "grid.color": "#333",
        "grid.alpha": 0.5,
        "font.size": 11,
    }
)

COLORS = {
    "green": "#2ecc71",
    "red": "#e74c3c",
    "blue": "#3498db",
    "orange": "#f39c12",
    "purple": "#9b59b6",
    "cyan": "#1abc9c",
    "pink": "#e91e63",
    "gray": "#95a5a6",
}

CHARM_COLORS = {
    "all_negative": COLORS["red"],
    "all_positive": COLORS["green"],
    "pcs_confirming": COLORS["cyan"],
    "ccs_confirming": COLORS["orange"],
    "mixed": COLORS["gray"],
}

RANGE_COLORS = {
    "NARROW": COLORS["green"],
    "NORMAL": COLORS["blue"],
    "WIDE": COLORS["orange"],
    "EXTREME": COLORS["red"],
}

# The day range, in points, from which the timeline draws a bar orange. The
# same cut as the EXTREME range_category in api/_lib/build-features-labels.ts.
EXTREME_RANGE_PTS = 100.0


# ── Data Loading ─────────────────────────────────────────────


def load_data_viz() -> pd.DataFrame:
    """Every plot here draws this frame: days at 80% completeness or more.

    Like every other reader, the plots drop days below that (the holidays, the
    days with no 10:00 view and the January 2026 days whose snapshot values are
    leftovers of unknown time of day) rather than draw them against the day's
    outcome.
    """
    return filter_by_completeness(
        load_data("""
        SELECT f.*, o.settlement, o.day_open, o.day_high, o.day_low,
               o.day_range_pts, o.day_range_pct, o.close_vs_open,
               o.vix_close, o.vix1d_close,
               l.recommended_structure, l.structure_correct,
               l.confidence AS label_confidence,
               l.range_category, l.settlement_direction
        FROM training_features f
        LEFT JOIN outcomes o ON o.date = f.date
        LEFT JOIN day_labels l ON l.date = f.date
        ORDER BY f.date ASC
    """)
    )


def save(fig: plt.Figure, name: str) -> Path:
    """Write the figure to PLOT_DIR and return the path it was written to."""
    path = PLOT_DIR / name
    fig.savefig(path, dpi=150, bbox_inches="tight")
    plt.close(fig)
    print(f"  Saved: ml/plots/{name}")
    return path


# ── Plot 1: Feature Correlation Heatmap ──────────────────────


def plot_correlation_heatmap(df: pd.DataFrame) -> Path | None:
    features = [
        "vix",
        "vix1d",
        "vix1d_vix_ratio",
        "gex_oi_t1",
        "gex_dir_t1",
        "gex_vol_t1",
        "agg_net_gamma",
        "charm_slope",
        "dte0_charm_pct",
        "flow_agreement_t1",
        "mt_ncp_t1",
        "spx_ncp_t1",
        "spy_ncp_t1",
        "qqq_ncp_t1",
        "spy_etf_ncp_t1",
        "dp_total_premium",
        "dp_support_resistance_ratio",
        "dp_concentration",
        "opt_vol_pcr",
        "opt_premium_ratio",
        "iv_open",
        "iv_crush_rate",
        "max_pain_dist",
        "day_range_pts",
    ]
    available = [f for f in features if f in df.columns]
    subset = df[available].dropna(axis=0, how="all").astype(float)

    if len(subset) < 5:
        return None

    # Shorter labels for readability
    labels = {
        "vix1d_vix_ratio": "VIX1D/VIX",
        "gex_oi_t1": "GEX OI",
        "gex_dir_t1": "GEX Dir",
        "gex_vol_t1": "GEX Vol",
        "agg_net_gamma": "Agg Gamma",
        # Built from the day's last 0DTE ladder, the whole day's dark-pool
        # prints, and the IV monitor's full-day figures: known only after the
        # close, or from a source that stopped. After-the-fact research, so the
        # labels say so.
        "charm_slope": "Charm Slope (EOD)",
        "dte0_charm_pct": "0DTE Charm%",
        "flow_agreement_t1": "Flow Agree",
        "mt_ncp_t1": "Mkt Tide",
        "spx_ncp_t1": "SPX Flow",
        "spy_ncp_t1": "SPY Flow",
        "qqq_ncp_t1": "QQQ Flow",
        "spy_etf_ncp_t1": "SPY ETF",
        "dp_total_premium": "DP Premium (EOD)",
        "dp_support_resistance_ratio": "DP S/R Ratio (EOD)",
        "dp_concentration": "DP Conc. (EOD)",
        # The same day's totals, known only after the close: after-the-fact
        # research, so the labels say so.
        "opt_vol_pcr": "Opt PCR (EOD)",
        "opt_premium_ratio": "Prem Ratio (EOD)",
        "iv_open": "IV Open (retired)",
        "iv_crush_rate": "IV Crush (EOD, retired)",
        "max_pain_dist": "Max Pain Dist",
        "day_range_pts": "Day Range",
    }

    corr = subset.corr()
    corr = corr.rename(index=labels, columns=labels)

    fig, ax = plt.subplots(figsize=(14, 12))
    mask = np.triu(np.ones_like(corr, dtype=bool))
    sns.heatmap(
        corr,
        mask=mask,
        annot=True,
        fmt=".2f",
        cmap="RdBu_r",
        center=0,
        vmin=-1,
        vmax=1,
        square=True,
        ax=ax,
        linewidths=0.5,
        annot_kws={"size": 8},
        cbar_kws={"shrink": 0.8},
    )
    ax.set_title(
        "Feature Correlations (incl. End-of-Day Dark Pool, Options, Charm Slope, IV)",
        fontsize=14,
        pad=15,
    )
    return save(fig, "correlations.png")


# ── Plot 2: Range by Regime ──────────────────────────────────


def plot_range_by_regime(df: pd.DataFrame) -> Path | None:
    has_range = df[df["day_range_pts"].notna()].copy()
    has_range["day_range_pts"] = has_range["day_range_pts"].astype(float)

    fig, axes = plt.subplots(1, 3, figsize=(16, 5))

    # Helper to add n= labels below each box
    def _add_n_labels(ax, data, col, categories):
        for i, cat in enumerate(categories):
            n = len(data[data[col] == cat])
            ax.text(
                i, ax.get_ylim()[0] + 2, f"n={n}", ha="center", fontsize=8, color="#aaa"
            )

    # By charm pattern
    ax = axes[0]
    charm_data = has_range[has_range["charm_pattern"].notna()]
    if len(charm_data) > 0:
        order = [
            "all_negative",
            "mixed",
            "ccs_confirming",
            "pcs_confirming",
            "all_positive",
        ]
        order = [o for o in order if o in charm_data["charm_pattern"].values]
        palette = [CHARM_COLORS.get(o, COLORS["gray"]) for o in order]
        sns.boxplot(
            data=charm_data,
            x="charm_pattern",
            y="day_range_pts",
            order=order,
            hue="charm_pattern",
            hue_order=order,
            palette=palette,
            ax=ax,
            width=0.6,
            legend=False,
        )
        sns.swarmplot(
            data=charm_data,
            x="charm_pattern",
            y="day_range_pts",
            order=order,
            color="white",
            size=5,
            alpha=0.6,
            ax=ax,
        )
        _add_n_labels(ax, charm_data, "charm_pattern", order)
        ax.set_xlabel("")
        ax.set_ylabel("Day Range (pts)")
        ax.set_title("Range by Charm Pattern (EOD)")
        ax.tick_params(axis="x", rotation=30)

    # By VIX regime
    ax = axes[1]
    has_vix = has_range[has_range["vix"].notna()].copy()
    if len(has_vix) > 0:
        has_vix["vix_f"] = has_vix["vix"].astype(float)
        has_vix["VIX Regime"] = pd.cut(
            has_vix["vix_f"],
            bins=[0, 18, 22, 26, 50],
            labels=[
                "<18\n(Low)",
                "18-22\n(Normal)",
                "22-26\n(Elevated)",
                ">26\n(High)",
            ],
        )
        palette = [COLORS["green"], COLORS["blue"], COLORS["orange"], COLORS["red"]]
        sns.boxplot(
            data=has_vix,
            x="VIX Regime",
            y="day_range_pts",
            hue="VIX Regime",
            palette=palette,
            ax=ax,
            width=0.6,
            legend=False,
        )
        sns.swarmplot(
            data=has_vix,
            x="VIX Regime",
            y="day_range_pts",
            color="white",
            size=5,
            alpha=0.6,
            ax=ax,
        )
        _add_n_labels(
            ax,
            has_vix,
            "VIX Regime",
            ["<18\n(Low)", "18-22\n(Normal)", "22-26\n(Elevated)", ">26\n(High)"],
        )
        ax.set_xlabel("")
        ax.set_ylabel("")
        ax.set_title("Range by VIX Regime")

    # By GEX regime
    ax = axes[2]
    has_gex = has_range[has_range["gex_oi_t1"].notna()].copy()
    if len(has_gex) > 0:
        has_gex["gex_f"] = has_gex["gex_oi_t1"].astype(float) / 1e9
        has_gex["GEX Regime"] = pd.cut(
            has_gex["gex_f"],
            bins=[-200, -50, 0, 200],
            labels=["Deep Neg\n(<-50B)", "Mild Neg\n(-50 to 0)", "Positive\n(>0)"],
        )
        palette = [COLORS["red"], COLORS["orange"], COLORS["green"]]
        sns.boxplot(
            data=has_gex,
            x="GEX Regime",
            y="day_range_pts",
            hue="GEX Regime",
            palette=palette,
            ax=ax,
            width=0.6,
            legend=False,
        )
        sns.swarmplot(
            data=has_gex,
            x="GEX Regime",
            y="day_range_pts",
            color="white",
            size=5,
            alpha=0.6,
            ax=ax,
        )
        _add_n_labels(
            ax,
            has_gex,
            "GEX Regime",
            ["Deep Neg\n(<-50B)", "Mild Neg\n(-50 to 0)", "Positive\n(>0)"],
        )
        ax.set_xlabel("")
        ax.set_ylabel("")
        ax.set_title("Range by GEX Regime")

    fig.suptitle("What Drives Day Range?", fontsize=14, y=1.02)
    fig.tight_layout()
    return save(fig, "range_by_regime.png")


# ── Plot 3: Flow Source Reliability ──────────────────────────


def plot_flow_reliability(df: pd.DataFrame) -> Path | None:
    """How often each flow source's T1 call matched the settlement direction.

    A source's call is the sign of NCP - NPP (`flow_hits`), the same count
    eda.save_findings stores as flow_reliability.

    The colors follow the point estimate alone, as the whole percent the bar
    prints (green at 55% or more, gray from 45% to 55%, red under 45%). Only the
    star marks a source whose 95% interval excludes 50%; a bar without one is
    within chance, whatever its color.
    """
    has_flow = df[df["settlement_direction"].notna()].copy()

    # (column prefix, label). A source is scored on the sign of NCP - NPP.
    sources = [
        ("spy_etf", "SPY ETF Tide"),
        ("qqq_etf", "QQQ ETF Tide"),
        ("mt", "Market Tide"),
        ("qqq", "QQQ Net Flow"),
        ("zero_dte", "0DTE Index"),
        ("spy", "SPY Net Flow"),
        ("spx", "SPX Net Flow"),
    ]

    results = []
    for prefix, label in sources:
        hits = flow_hits(has_flow, prefix)
        if hits is None:
            continue
        correct, total = hits
        results.append((label, correct / total, total))

    if not results:
        return None

    results.sort(key=lambda x: x[1])
    labels = [r[0] for r in results]
    accuracies = [r[1] for r in results]
    counts = [r[2] for r in results]

    fig, ax = plt.subplots(figsize=(10, 5))
    # The whole percent each bar prints. The colors compare it, so a bar that
    # prints "55%" is green and one that prints "45%" is gray, as the legend says.
    printed = [round(acc * 100) for acc in accuracies]
    colors = []
    for pct in printed:
        if pct >= 55:
            colors.append(COLORS["green"])
        elif pct >= 45:
            colors.append(COLORS["gray"])
        else:
            colors.append(COLORS["red"])

    ci_errors = []
    sig_markers = []
    above_names = []
    below_names = []
    for label, acc, n in results:
        correct_count = int(round(acc * n))
        lo, hi = proportion_confint(correct_count, n, method="wilson")
        ci_errors.append([acc - lo, hi - acc])
        # Starred only if the CI excludes 0.50, on whichever side
        if hi < 0.50:
            sig_markers.append("*")
            below_names.append(label)
        elif lo > 0.50:
            sig_markers.append("*")
            above_names.append(label)
        else:
            sig_markers.append("")

    xerr = [[e[0] for e in ci_errors], [e[1] for e in ci_errors]]
    bars = ax.barh(
        labels,
        accuracies,
        color=colors,
        height=0.6,
        edgecolor="#333",
        xerr=xerr,
        capsize=4,
        error_kw={"color": "#aaa", "linewidth": 1},
    )

    # Add 50% reference line
    ax.axvline(x=0.5, color="#fff", linestyle="--", alpha=0.5, linewidth=1)
    ax.text(0.505, len(labels) - 0.3, "coin flip", color="#aaa", fontsize=9, va="top")

    # Add accuracy labels on bars
    for bar, pct, n, sig in zip(bars, printed, counts, sig_markers):
        x = bar.get_width()
        label_text = f" {pct}% (n={n}){sig}"
        ax.text(
            x + 0.02,
            bar.get_y() + bar.get_height() / 2,
            label_text,
            va="center",
            fontsize=10,
            color="#eee",
        )

    ax.set_xlim(0, 0.85)
    ax.set_xlabel("Direction Prediction Accuracy")
    ax.set_title(
        "Flow Source Reliability: Which Sources Predict Settlement Direction?",
        fontsize=13,
        pad=15,
    )

    # Legend
    patches = [
        mpatches.Patch(color=COLORS["green"], label="Above chance (55%+)"),
        mpatches.Patch(color=COLORS["gray"], label="Near chance (45–55%)"),
        mpatches.Patch(color=COLORS["red"], label="Below chance (under 45%)"),
    ]
    ax.legend(handles=patches, loc="lower right", fontsize=9)

    # Footer: names only the sources whose interval excludes 50%
    footer_parts = []
    if above_names:
        footer_parts.append(f"95% interval above 50%: {', '.join(above_names)}")
    if below_names:
        footer_parts.append(f"95% interval below 50%: {', '.join(below_names)}")
    footer_parts.append(
        "* = 95% interval excludes 50%. A bar without * is within chance, "
        "whatever its color."
    )
    fig.text(
        0.5, -0.04, "  |  ".join(footer_parts), ha="center", fontsize=8, color="#888"
    )

    fig.tight_layout()
    return save(fig, "flow_reliability.png")


# ── Plot: Flow Signal Reliability by VIX Regime ─────────────


def plot_flow_by_vix(df: pd.DataFrame) -> Path | None:
    """Flow signal reliability broken down by VIX regime bucket.

    A source's call is the sign of NCP - NPP at T1 (`flow_leans_up`). A day with
    no call (either premium missing, or the two equal) is not scored, and a
    bucket needs at least FLOW_BY_VIX_MIN_DAYS scored days to draw a bar. The
    counts come from `flow_hits_by_vix`, the same counts `eda.save_findings`
    stores as `flow_by_vix`, so a bar's height is its stored `rate`.
    """
    if df["vix"].isna().all():
        return None

    VIX_COLORS = {
        "<15": "#2ecc71",
        "15-20": "#3498db",
        "20-25": "#f39c12",
        "25+": "#e74c3c",
    }

    # Each source's (correct, total) per bucket. A source with no NCP column is
    # absent and draws a zero-height bar; an NCP column without its NPP column
    # raises KeyError.
    hits = {
        prefix: flow_hits_by_vix(df, prefix) for prefix, _label in FLOW_BY_VIX_SOURCES
    }

    fig, ax = plt.subplots(figsize=(11, 5))
    bar_width = 0.18

    for v_idx, vix_label in enumerate(FLOW_VIX_BUCKETS):
        color = VIX_COLORS[vix_label]
        x_positions = []
        heights = []
        acc_labels = []

        for s_idx, (prefix, _label) in enumerate(FLOW_BY_VIX_SOURCES):
            x_positions.append(s_idx + v_idx * bar_width)
            by_bucket = hits[prefix]
            correct, n = (0, 0) if by_bucket is None else by_bucket[vix_label]

            if n >= FLOW_BY_VIX_MIN_DAYS:
                acc = correct / n
                heights.append(acc * 100)
                acc_labels.append((f"{acc:.0%}", n))
            else:
                heights.append(0.0)
                acc_labels.append(None)

        bars = ax.bar(
            x_positions,
            heights,
            width=bar_width,
            color=color,
            edgecolor="#333",
            label=vix_label,
        )

        for bar, info in zip(bars, acc_labels):
            if info is not None:
                lbl, _n = info
                x = bar.get_x() + bar.get_width() / 2
                ax.text(
                    x,
                    bar.get_height() + 1.5,
                    lbl,
                    ha="center",
                    va="bottom",
                    fontsize=7,
                    color="#eee",
                )

    # Coin-flip reference
    ax.axhline(
        y=50,
        color="white",
        linestyle="--",
        alpha=0.4,
        linewidth=1,
        label="Coin flip (50%)",
    )

    # X-axis ticks centered on each source group
    group_centers = [
        s_idx + bar_width * 1.5 for s_idx in range(len(FLOW_BY_VIX_SOURCES))
    ]
    source_names = [lbl for _col, lbl in FLOW_BY_VIX_SOURCES]
    ax.set_xticks(group_centers)
    ax.set_xticklabels(source_names)
    ax.set_xlabel("Flow Source")
    ax.set_ylim(0, 110)
    ax.set_ylabel("Accuracy (%)")
    ax.set_title("Flow Signal Reliability by VIX Regime", fontsize=13, pad=15)
    # Outside the axes, to the right: a corner inside could sit on a tall bar
    # or its label, whatever the day's accuracies are. tight_layout makes room.
    ax.legend(
        fontsize=9,
        loc="upper left",
        bbox_to_anchor=(1.01, 1.0),
        borderaxespad=0,
        title="VIX Regime",
    )

    fig.tight_layout()
    return save(fig, "flow_by_vix.png")


# ── Plot 4: GEX vs Range Scatter ─────────────────────────────


def plot_gex_vs_range(df: pd.DataFrame) -> Path | None:
    subset = df[["gex_oi_t1", "day_range_pts", "charm_pattern"]].dropna()
    if len(subset) < 5:
        return None

    subset = subset.copy()
    subset["gex_b"] = subset["gex_oi_t1"].astype(float) / 1e9
    subset["range"] = subset["day_range_pts"].astype(float)

    fig, ax = plt.subplots(figsize=(8, 6))

    # Colored by charm pattern
    for pattern in sorted(subset["charm_pattern"].unique()):
        mask = subset["charm_pattern"] == pattern
        color = CHARM_COLORS.get(pattern, COLORS["gray"])
        ax.scatter(
            subset.loc[mask, "gex_b"],
            subset.loc[mask, "range"],
            c=color,
            label=pattern,
            s=70,
            alpha=0.8,
            edgecolors="white",
            linewidth=0.5,
        )
    ax.axvline(x=0, color="#555", linestyle="--", alpha=0.5)
    ax.set_xlabel("GEX OI at T1 (billions)")
    ax.set_ylabel("Day Range (pts)")
    ax.set_title("GEX vs Range, by Charm Pattern (EOD)")
    ax.legend(fontsize=8, loc="upper right")

    fig.suptitle("GEX Regime and Day Outcomes", fontsize=14, y=1.02)
    fig.tight_layout()
    return save(fig, "gex_vs_range.png")


# ── Plot 5: Daily Timeline ──────────────────────────────────


def plot_timeline(df: pd.DataFrame) -> Path | None:
    has_data = df[df["day_range_pts"].notna()].copy()
    has_data["range"] = has_data["day_range_pts"].astype(float)

    fig, axes = plt.subplots(4, 1, figsize=(16, 12), sharex=True)

    dates = has_data.index
    x = range(len(dates))

    # Panel 1: Day range, orange from EXTREME_RANGE_PTS. The colour comes from
    # day_range_pts, not from range_category: that label lives only on
    # day_labels and is NULL on every day after 2026-04-20.
    ax = axes[0]
    range_colors = np.where(
        has_data["range"] >= EXTREME_RANGE_PTS, COLORS["orange"], COLORS["blue"]
    ).tolist()

    ax.bar(x, has_data["range"], color=range_colors, width=0.7, edgecolor="#333")
    ax.axhline(
        y=has_data["range"].mean(),
        color=COLORS["cyan"],
        linestyle="--",
        alpha=0.5,
        label=f"Avg {has_data['range'].mean():.0f} pts",
    )
    ax.set_ylabel("Day Range (pts)")
    ax.set_title("Daily Overview", fontsize=13)
    ax.legend(fontsize=9)

    # Panel 2: VIX and VIX1D
    ax = axes[1]
    if "vix" in has_data.columns:
        vix = has_data["vix"].astype(float)
        ax.plot(
            x,
            vix,
            color=COLORS["red"],
            linewidth=1.5,
            label="VIX",
            marker="o",
            markersize=4,
        )
    if "vix1d" in has_data.columns:
        vix1d = has_data["vix1d"].dropna().astype(float)
        vix1d_x = [i for i, d in enumerate(dates) if d in vix1d.index]
        ax.plot(
            vix1d_x,
            vix1d.values,
            color=COLORS["cyan"],
            linewidth=1.5,
            label="VIX1D",
            marker="s",
            markersize=4,
        )
    ax.axhline(
        y=22, color=COLORS["orange"], linestyle=":", alpha=0.4, label="Caution (22)"
    )
    ax.axhline(y=26, color=COLORS["red"], linestyle=":", alpha=0.4, label="Stop (26)")
    ax.set_ylabel("Level")
    ax.legend(fontsize=8, ncol=4)

    # Panel 3: GEX OI
    ax = axes[2]
    if "gex_oi_t1" in has_data.columns:
        gex = has_data["gex_oi_t1"].dropna().astype(float) / 1e9
        gex_x = [i for i, d in enumerate(dates) if d in gex.index]
        gex_colors = [COLORS["green"] if v > 0 else COLORS["red"] for v in gex.values]
        ax.bar(gex_x, gex.values, color=gex_colors, width=0.7, edgecolor="#333")
        ax.axhline(y=0, color="#555", linewidth=0.5)
        ax.axhline(
            y=-50,
            color=COLORS["red"],
            linestyle=":",
            alpha=0.4,
            label="Deep Neg (-50B)",
        )
    ax.set_ylabel("GEX OI (B)")
    ax.legend(fontsize=8)

    # Panel 4: Flow Agreement
    ax = axes[3]
    if "flow_agreement_t1" in has_data.columns:
        fa = has_data["flow_agreement_t1"].astype(float)
        fa_colors = [
            COLORS["green"] if v >= 6 else COLORS["blue"] if v >= 4 else COLORS["red"]
            for v in fa.values
        ]
        ax.bar(x, fa, color=fa_colors, width=0.7, edgecolor="#333")
        ax.axhline(y=4, color=COLORS["orange"], linestyle=":", alpha=0.4)
    ax.set_ylabel("Agreement\n(of 9)")
    ax.set_ylim(0, 9)

    # X-axis labels
    ax.set_xticks(x)
    ax.set_xticklabels(
        [d.strftime("%m/%d") for d in dates], rotation=45, ha="right", fontsize=8
    )

    # Summary footer
    n_days = len(has_data)
    avg_range = has_data["range"].mean()
    footer = (
        f"{n_days} days  |  avg range {avg_range:.0f} pts  |  "
        f"orange bar = range of {EXTREME_RANGE_PTS:.0f} pts or more"
    )
    fig.text(0.5, -0.02, footer, ha="center", fontsize=9, color="#888")

    fig.tight_layout()
    return save(fig, "timeline.png")


# ── Plot 7: Day of Week ─────────────────────────────────────


def plot_day_of_week(df: pd.DataFrame) -> Path | None:
    has_range = df[df["day_range_pts"].notna() & df["day_of_week"].notna()].copy()
    has_range["range"] = has_range["day_range_pts"].astype(float)
    has_range["dow"] = has_range["day_of_week"].astype(int)

    day_names = {1: "Mon", 2: "Tue", 3: "Wed", 4: "Thu", 5: "Fri"}
    has_range["day_name"] = has_range["dow"].map(day_names)
    has_range = has_range[has_range["day_name"].notna()]

    if len(has_range) < 5:
        return None

    fig, ax = plt.subplots(figsize=(8, 5))

    order = ["Mon", "Tue", "Wed", "Thu", "Fri"]
    palette = [
        COLORS["red"],
        COLORS["blue"],
        COLORS["green"],
        COLORS["orange"],
        COLORS["purple"],
    ]

    sns.boxplot(
        data=has_range,
        x="day_name",
        y="range",
        order=order,
        hue="day_name",
        hue_order=order,
        palette=palette,
        ax=ax,
        width=0.5,
        legend=False,
    )
    sns.swarmplot(
        data=has_range,
        x="day_name",
        y="range",
        order=order,
        color="white",
        size=6,
        alpha=0.6,
        ax=ax,
    )

    # Add mean, median, and n= labels
    for i, day in enumerate(order):
        subset = has_range[has_range["day_name"] == day]["range"]
        if len(subset) > 0:
            mean_val = subset.mean()
            median_val = subset.median()
            n = len(subset)
            ax.text(
                i,
                subset.max() + 3,
                f"avg {mean_val:.0f} / med {median_val:.0f}\nn={n}",
                ha="center",
                fontsize=8,
                color="#ccc",
                linespacing=1.4,
            )

    ax.set_xlabel("")
    ax.set_ylabel("Day Range (pts)")
    ax.set_title("Range by Day of Week", fontsize=13)
    fig.tight_layout()
    return save(fig, "day_of_week.png")


# ── Plot 8: Feature Stationarity ───────────────────────────


def plot_stationarity(df: pd.DataFrame) -> Path | None:
    """Plot rolling means of key features to assess stationarity."""
    features = {
        "vix": ("VIX", COLORS["red"]),
        "gex_oi_t1": ("GEX OI (B)", COLORS["green"]),
        "day_range_pts": ("Day Range (pts)", COLORS["blue"]),
        "flow_agreement_t1": ("Flow Agreement", COLORS["orange"]),
        "dp_total_premium": ("DP Premium (EOD)", COLORS["purple"]),
        "opt_vol_pcr": ("Options PCR (end of day)", COLORS["cyan"]),
        "iv_open": ("IV Open (retired)", COLORS["pink"]),
    }

    available = {k: v for k, v in features.items() if k in df.columns}
    if len(available) < 2:
        return None

    # Decided before the figure exists: a window too short to plot returns here with
    # nothing open to close.
    window = min(10, len(df) // 3)
    if window < 3:
        return None

    n_panels = len(available)
    fig, axes = plt.subplots(n_panels, 1, figsize=(14, 3 * n_panels), sharex=True)
    if n_panels == 1:
        axes = [axes]

    for ax, (col, (label, color)) in zip(axes, available.items()):
        vals = df[col].dropna().astype(float)
        if col == "gex_oi_t1":
            vals = vals / 1e9
        elif col == "dp_total_premium":
            vals = vals / 1e6

        # Raw values
        ax.plot(
            range(len(vals)),
            vals.values,
            color=color,
            alpha=0.4,
            linewidth=1,
            marker="o",
            markersize=3,
        )

        # Rolling mean
        rolling = vals.rolling(window, min_periods=max(2, window // 2)).mean()
        ax.plot(
            range(len(rolling)),
            rolling.values,
            color=color,
            linewidth=2.5,
            label=f"{window}-day rolling mean",
        )

        # Overall mean reference
        ax.axhline(
            y=vals.mean(),
            color="#555",
            linestyle=":",
            alpha=0.5,
            label=f"Overall mean ({vals.mean():.1f})",
        )

        ax.set_ylabel(label, fontsize=10)
        if col in POST_CUT_COLUMNS:
            ax.set_title(
                "End-of-day total: not known at 10:00 CT",
                fontsize=9,
                loc="left",
                color="#aaa",
            )
        elif col in RETIRED_COLUMNS:
            ax.set_title(
                "Retired: source stopped 2026-04-30",
                fontsize=9,
                loc="left",
                color="#aaa",
            )
        ax.legend(fontsize=8, loc="upper right")

    # X-axis labels
    dates = df.index
    ax = axes[-1]
    tick_step = max(1, len(dates) // 15)
    ax.set_xticks(range(0, len(dates), tick_step))
    ax.set_xticklabels(
        [d.strftime("%m/%d") for d in dates[::tick_step]],
        rotation=45,
        ha="right",
        fontsize=8,
    )

    fig.suptitle("Feature Stationarity Check (Rolling Means)", fontsize=14, y=1.02)
    fig.tight_layout()
    return save(fig, "stationarity.png")


# ── Plot 10: Dark Pool Premium vs Range ─────────────────────


def plot_dark_pool_vs_range(df: pd.DataFrame) -> Path | None:
    """Dark pool premium vs range, colored by S/R ratio."""
    cols = [
        "dp_total_premium",
        "day_range_pts",
        "dp_support_resistance_ratio",
    ]
    has_data = df[[c for c in cols if c in df.columns]].dropna(
        subset=["dp_total_premium", "day_range_pts"],
    )
    if len(has_data) < 5:
        return None

    has_data = has_data.copy()
    has_data["dp_m"] = has_data["dp_total_premium"].astype(float) / 1e9
    has_data["range"] = has_data["day_range_pts"].astype(float)

    fig, ax = plt.subplots(figsize=(8, 6))

    # Colored by S/R ratio
    if "dp_support_resistance_ratio" in has_data.columns:
        sr = has_data["dp_support_resistance_ratio"].astype(float)
        has_sr = has_data[sr.notna()].copy()
        if len(has_sr) >= 3:
            sr_vals = has_sr["dp_support_resistance_ratio"].astype(float)
            support_heavy = has_sr[sr_vals > 1.0]
            resist_heavy = has_sr[sr_vals <= 1.0]
            ax.scatter(
                support_heavy["dp_m"],
                support_heavy["range"],
                c=COLORS["green"],
                label=f"Support > Resist (n={len(support_heavy)})",
                s=80,
                alpha=0.8,
                edgecolors="white",
                linewidth=0.5,
            )
            ax.scatter(
                resist_heavy["dp_m"],
                resist_heavy["range"],
                c=COLORS["red"],
                label=f"Resist >= Support (n={len(resist_heavy)})",
                s=80,
                alpha=0.8,
                edgecolors="white",
                linewidth=0.5,
            )
            ax.legend(fontsize=9, loc="upper right")
    else:
        ax.scatter(
            has_data["dp_m"],
            has_data["range"],
            c=COLORS["blue"],
            s=80,
            alpha=0.8,
            edgecolors="white",
        )
    ax.set_xlabel("Dark Pool Total Premium, end of day ($B)")
    ax.set_ylabel("Day Range (pts)")
    ax.set_title("DP Premium (EOD) vs Range, by S/R Ratio")

    fig.suptitle(
        "Dark Pool Institutional Activity (End of Day) and Day Outcomes",
        fontsize=14,
        y=1.02,
    )
    fig.tight_layout()
    return save(fig, "dark_pool_vs_range.png")


# ── Plot 11: Cone Consumption Distribution ──────────────────


def plot_cone_consumption(df: pd.DataFrame) -> Path | None:
    """Distribution of the opening-range cone consumed at entry, over every day
    that has the figure."""
    if "opening_range_pct_consumed" not in df.columns:
        return None

    has_data = df[df["opening_range_pct_consumed"].notna()].copy()
    if len(has_data) < 5:
        return None

    has_data["cone_pct"] = has_data["opening_range_pct_consumed"].astype(float)

    fig, ax = plt.subplots(figsize=(8, 5))

    bins = np.arange(0, 1.1, 0.1)
    ax.hist(
        has_data["cone_pct"],
        bins=bins,
        color=COLORS["blue"],
        alpha=0.7,
        label=f"All days (n={len(has_data)})",
        edgecolor="#333",
    )
    ax.axvline(
        x=0.65,
        color=COLORS["orange"],
        linestyle="--",
        alpha=0.6,
        label="65% consumed",
    )
    ax.set_xlabel("Cone % Consumed at Entry")
    ax.set_ylabel("Days")
    ax.set_title("Cone Consumption Distribution")
    ax.legend(fontsize=9)

    fig.suptitle("How Much of the Opening Cone Is Used at Entry", fontsize=14, y=1.02)
    fig.tight_layout()
    return save(fig, "cone_consumption.png")


# ── Plot 12: Previous Day → Current Day ─────────────────────


def plot_prev_day_transition(df: pd.DataFrame) -> Path | None:
    """Previous day range/VIX change vs current day outcomes."""
    cols_needed = ["prev_day_range_pts", "day_range_pts", "prev_day_vix_change"]
    available = [c for c in cols_needed if c in df.columns]
    if len(available) < 2 or "day_range_pts" not in available:
        return None

    has_data = df[df["day_range_pts"].notna()].copy()
    has_data["range"] = has_data["day_range_pts"].astype(float)

    fig, axes = plt.subplots(1, 2, figsize=(14, 6))

    # Left: prev day range vs today's range
    ax = axes[0]
    if "prev_day_range_pts" in has_data.columns:
        sub = has_data[has_data["prev_day_range_pts"].notna()].copy()
        sub["prev_range"] = sub["prev_day_range_pts"].astype(float)
        if len(sub) >= 5:
            ax.scatter(
                sub["prev_range"], sub["range"], c=COLORS["blue"], s=80, alpha=0.8
            )

            # Add diagonal reference
            lims = [
                min(sub["prev_range"].min(), sub["range"].min()),
                max(sub["prev_range"].max(), sub["range"].max()),
            ]
            ax.plot(
                lims, lims, color="#555", linestyle="--", alpha=0.4, label="same range"
            )
    ax.set_xlabel("Previous Day Range (pts)")
    ax.set_ylabel("Today's Range (pts)")
    ax.set_title("Range Persistence: Yesterday → Today")

    # Right: prev day VIX change vs today's range
    ax = axes[1]
    if "prev_day_vix_change" in has_data.columns:
        sub = has_data[has_data["prev_day_vix_change"].notna()].copy()
        sub["prev_vix_chg"] = sub["prev_day_vix_change"].astype(float)
        if len(sub) >= 5:
            colors = [
                COLORS["red"] if v > 0 else COLORS["green"] for v in sub["prev_vix_chg"]
            ]
            ax.scatter(
                sub["prev_vix_chg"],
                sub["range"],
                c=colors,
                s=80,
                alpha=0.8,
                edgecolors="white",
                linewidth=0.5,
            )
            ax.axvline(x=0, color="#555", linestyle="--", alpha=0.4)
    ax.set_xlabel("Previous Day VIX Change")
    ax.set_ylabel("")
    ax.set_title("VIX Momentum → Today's Range")

    fig.suptitle("Does Yesterday Predict Today?", fontsize=14, y=1.02)
    fig.tight_layout()
    return save(fig, "prev_day_transition.png")


# ── Main ─────────────────────────────────────────────────────


def main() -> None:
    # No arguments to parse. The run's metrics stay empty: the manifest saved below
    # lists every PNG in the folder, including those an older run drew, so it says
    # nothing about this run.
    with research_run(
        "visualize", params={}, declared_window=(None, None), seed=None
    ) as run:
        print("Loading data ...")
        df = load_data_viz()
        # load_data_viz drops the days under 80% completeness before this study sees
        # a row, so the dates of the rows left would understate what was read. The
        # plan records the ml loaders as all history.
        run.observe_all_history()
        validate_dataframe(
            df,
            min_rows=5,
            required_columns=["day_range_pts"],
            range_checks={"vix": (9, 90)},
        )
        print(f"  {len(df)} days loaded\n")

        print("Generating plots ...")
        plots = (
            plot_correlation_heatmap,
            plot_range_by_regime,
            plot_flow_reliability,
            plot_flow_by_vix,
            plot_gex_vs_range,
            plot_timeline,
            plot_day_of_week,
            plot_stationarity,
            plot_dark_pool_vs_range,
            plot_cone_consumption,
            plot_prev_day_transition,
        )
        for plot in plots:
            # Keep each file as it is drawn, so a plot that fails keeps the ones
            # before it. A plot that skips for too few rows returns None and
            # leaves any older file of its name alone, so it keeps nothing.
            path = plot(df)
            if path is not None:
                run.attach(path)

        print("\nAll plots saved to ml/plots/")

        # Save plot manifest as findings
        import os

        manifest = []
        for png in sorted(PLOT_DIR.glob("*.png")):
            size_kb = os.path.getsize(png) / 1024
            manifest.append(
                {
                    "name": png.stem,
                    "generated": True,
                    "file_size_kb": round(size_kb, 1),
                }
            )
        save_section_findings("plots", {"files": manifest, "count": len(manifest)})


if __name__ == "__main__":
    main()
