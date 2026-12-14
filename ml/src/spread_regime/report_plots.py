"""The spread-regime report's three aggregate plots, in ml/plots/spread-regime/."""

from __future__ import annotations

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import seaborn as sns

from src.spread_regime.extract import REPO_ROOT
from src.spread_regime.pricing import EXIT_CLOCK
from src.spread_regime.report_analysis import Analysis
from src.spread_regime.report_rules import (
    BUCKET_LABELS,
    DEEP,
    G_BUCKETS,
    MILD,
    PLOT_FILES,
    POSITIVE,
    SAMPLES,
    STRUCTURE_LABELS,
    Sample,
    col,
)
from src.spread_regime.report_stats import mean_or_nan
from src.spread_regime.simulate import (
    HOLD_1430,
    SETTLEMENT,
    STRUCTURES,
)

PLOT_DIR = REPO_ROOT / "ml" / "plots" / "spread-regime"


def _log(line: str = "") -> None:
    print(line, flush=True)


# ── Plots ───────────────────────────────────────────────────────────────────

# ml/src/visualize.py's dark style, mirrored: importing it from ml/ fails on its
# bare `from utils import ...`, and it would pull in its database loaders.
DARK_RC = {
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
BUCKET_COLORS = {POSITIVE: "#2ecc71", MILD: "#f39c12", DEEP: "#e74c3c"}
ALL_COLOR = "#95a5a6"
LINE_COLOR = "#aaaaaa"  # whiskers, caps and tails, visible on the dark axes
HOLD_COLOR = "#3498db"
SETTLE_COLOR = "#9b59b6"


def _style() -> dict:
    return {
        **sns.plotting_context("notebook"),
        **sns.axes_style("darkgrid"),
        **DARK_RC,
    }


def save(fig: plt.Figure, name: str) -> None:
    """visualize.py's save(), into this study's plot folder."""
    PLOT_DIR.mkdir(parents=True, exist_ok=True)
    path = PLOT_DIR / name
    fig.savefig(path, dpi=150, bbox_inches="tight")
    plt.close(fig)
    _log(f"  Saved: {path}")


def write_plots(analysis: Analysis) -> None:
    with plt.rc_context(_style()):
        _plot_cumulative(analysis.days)
        _plot_distribution(analysis.days)
        _plot_hold_vs_settlement(analysis.days)


def _sample_days(days: pd.DataFrame, sample: Sample) -> pd.DataFrame:
    return days.loc[days["sample"] == sample.name].sort_index()


def _plot_cumulative(days: pd.DataFrame) -> None:
    fig, axes = plt.subplots(
        2, 3, figsize=(17, 9), sharey="row", constrained_layout=True, squeeze=False
    )
    for r, sample in enumerate(SAMPLES):
        here = _sample_days(days, sample)
        x = np.arange(1, len(here) + 1)
        for c, structure in enumerate(STRUCTURES):
            ax = axes[r, c]
            pnl = here[col(structure, HOLD_1430)].to_numpy(dtype=float)
            for bucket in G_BUCKETS:
                mask = (here["bucket"] == bucket).to_numpy()
                ax.step(
                    x,
                    np.cumsum(np.where(mask, pnl, 0.0)),
                    where="post",
                    color=BUCKET_COLORS[bucket],
                    label=f"{BUCKET_LABELS[bucket]} (n={int(mask.sum())})",
                )
            ax.step(
                x,
                np.cumsum(pnl),
                where="post",
                color=ALL_COLOR,
                linestyle="--",
                label=f"all days (n={len(here)})",
            )
            ax.axhline(0.0, color="#777", linewidth=0.8)
            ax.set(
                title=f"{sample.name}: {STRUCTURE_LABELS[structure]}",
                xlabel=f"trading day of the {sample.name} sample",
                ylabel=f"cumulative day P&L, $ ({EXIT_CLOCK} mid, net)",
            )
            ax.legend(fontsize=8, loc="best")
    fig.suptitle(
        "Cumulative day P&L by G bucket (each bucket accumulates on its own days)"
    )
    save(fig, PLOT_FILES[0])


def _plot_distribution(days: pd.DataFrame) -> None:
    fig, axes = plt.subplots(
        2, 3, figsize=(17, 9), sharey="row", constrained_layout=True, squeeze=False
    )
    for r, sample in enumerate(SAMPLES):
        here = _sample_days(days, sample)
        for c, structure in enumerate(STRUCTURES):
            ax = axes[r, c]
            groups = [
                (bucket, here.loc[here["bucket"] == bucket, col(structure, HOLD_1430)])
                for bucket in G_BUCKETS
            ]
            groups = [(bucket, values) for bucket, values in groups if len(values)]
            if groups:
                box = ax.boxplot(
                    [values.to_numpy(dtype=float) for _, values in groups],
                    tick_labels=[
                        f"{BUCKET_LABELS[bucket]}\nn={len(values)}"
                        for bucket, values in groups
                    ],
                    showmeans=True,
                    patch_artist=True,
                    whiskerprops={"color": LINE_COLOR},
                    capprops={"color": LINE_COLOR},
                    medianprops={"color": "#ffffff"},
                    flierprops={"markeredgecolor": LINE_COLOR},
                    meanprops={
                        "markerfacecolor": "#ffffff",
                        "markeredgecolor": "#ffffff",
                    },
                )
                for patch, (bucket, _) in zip(box["boxes"], groups):
                    patch.set_facecolor(BUCKET_COLORS[bucket])
                    patch.set_alpha(0.6)
            ax.axhline(0.0, color="#777", linewidth=0.8)
            ax.set(
                title=f"{sample.name}: {STRUCTURE_LABELS[structure]}",
                ylabel=f"day P&L, $ ({EXIT_CLOCK} mid, net)",
            )
    fig.suptitle(
        "Day P&L by G bucket (box: quartiles; line: median; triangle: mean; "
        "circles: tails)"
    )
    save(fig, PLOT_FILES[1])


def _plot_hold_vs_settlement(days: pd.DataFrame) -> None:
    fig, axes = plt.subplots(
        2, 3, figsize=(17, 9), sharey="row", constrained_layout=True, squeeze=False
    )
    groups = (*G_BUCKETS, None)
    x = np.arange(len(groups))
    for r, sample in enumerate(SAMPLES):
        here = _sample_days(days, sample)
        for c, structure in enumerate(STRUCTURES):
            ax = axes[r, c]
            hold, settle, labels = [], [], []
            for bucket in groups:
                rows = here if bucket is None else here.loc[here["bucket"] == bucket]
                hold.append(mean_or_nan(rows[col(structure, HOLD_1430)]))
                settle.append(mean_or_nan(rows[col(structure, SETTLEMENT)]))
                name = "all days" if bucket is None else BUCKET_LABELS[bucket]
                labels.append(f"{name}\nn={len(rows)}")
            ax.bar(
                x - 0.2,
                np.nan_to_num(hold),
                0.4,
                color=HOLD_COLOR,
                label=f"{EXIT_CLOCK} exit (mid, net)",
            )
            ax.bar(
                x + 0.2,
                np.nan_to_num(settle),
                0.4,
                color=SETTLE_COLOR,
                label="settlement (intrinsic, no exit fee)",
            )
            ax.axhline(0.0, color="#777", linewidth=0.8)
            ax.set_xticks(x, labels)
            ax.set(
                title=f"{sample.name}: {STRUCTURE_LABELS[structure]}",
                ylabel="mean day P&L, $",
            )
            ax.legend(fontsize=8, loc="best")
    fig.suptitle(f"Mean day P&L: the {EXIT_CLOCK} exit against settlement, by G bucket")
    save(fig, PLOT_FILES[2])
