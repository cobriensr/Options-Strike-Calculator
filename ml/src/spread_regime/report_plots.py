"""The spread-regime report's three aggregate plots, in ml/plots/spread-regime/.

Like the tracked report they are public, so a group of fewer than
`MIN_TRACKED_DAYS` days is left out: its line, box or bars would draw one or
two days' own values.
"""

from __future__ import annotations

import math
from collections.abc import Sequence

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
    CUMULATIVE_PLOT,
    DEEP,
    DISTRIBUTION_PLOT,
    G_BUCKETS,
    MILD,
    MIN_TRACKED_DAYS,
    POSITIVE,
    SAMPLES,
    SETTLEMENT_PLOT,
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


def drawn(days: int) -> bool:
    """Whether a group of `days` days is drawn: from 3 days up."""
    return days >= MIN_TRACKED_DAYS


def bars_drawn(means: Sequence[float], days: Sequence[int]) -> np.ndarray:
    """Which bars to draw: a group with a mean, over enough days. An empty
    group has no mean, and draws no bar rather than one at 0."""
    return np.array(
        [drawn(n) and not math.isnan(mean) for mean, n in zip(means, days)], dtype=bool
    )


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
                if not drawn(int(mask.sum())):
                    continue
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
        "Cumulative day P&L by G bucket (each bucket accumulates on its own days; "
        f"a bucket under {MIN_TRACKED_DAYS} days is left out)"
    )
    save(fig, CUMULATIVE_PLOT)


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
            groups = [
                (bucket, values) for bucket, values in groups if drawn(len(values))
            ]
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
        f"circles: tails; a bucket under {MIN_TRACKED_DAYS} days is left out)"
    )
    save(fig, DISTRIBUTION_PLOT)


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
            hold, settle, labels, sizes = [], [], [], []
            for bucket in groups:
                rows = here if bucket is None else here.loc[here["bucket"] == bucket]
                hold.append(mean_or_nan(rows[col(structure, HOLD_1430)]))
                settle.append(mean_or_nan(rows[col(structure, SETTLEMENT)]))
                sizes.append(len(rows))
                name = "all days" if bucket is None else BUCKET_LABELS[bucket]
                shown = "" if drawn(len(rows)) else " (not drawn)"
                labels.append(f"{name}\nn={len(rows)}{shown}")
            for offset, means, color, label in (
                (-0.2, hold, HOLD_COLOR, f"{EXIT_CLOCK} exit (mid, net)"),
                (0.2, settle, SETTLE_COLOR, "settlement (intrinsic, no exit fee)"),
            ):
                keep = bars_drawn(means, sizes)
                ax.bar(
                    x[keep] + offset,
                    np.asarray(means)[keep],
                    0.4,
                    color=color,
                    label=label,
                )
            ax.axhline(0.0, color="#777", linewidth=0.8)
            ax.set_xticks(x, labels)
            ax.set(
                title=f"{sample.name}: {STRUCTURE_LABELS[structure]}",
                ylabel="mean day P&L, $",
            )
            ax.legend(fontsize=8, loc="best")
    fig.suptitle(f"Mean day P&L: the {EXIT_CLOCK} exit against settlement, by G bucket")
    save(fig, SETTLEMENT_PLOT)
