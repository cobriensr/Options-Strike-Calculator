"""The spread-regime report's three aggregate plots, in ml/plots/spread-regime/,
and the dated day curve that sits beside the local companion.

The three plots are public like the tracked report, so they read its tracked
days (`report_analysis.tracked`) and carry no dated per-day value. The
distribution plot and the cumulative plot both show undated per-day P&L: the
distribution plot as its points, and the cumulative plot as each G bucket's
steps over its own days. A group of fewer than `MIN_TRACKED_DAYS` days is left
out: its line, box or bars would draw one or two days' own values.

The day curve steps over every day in date order, so it is as private as the
companion and is written only where the companion may go.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import seaborn as sns

from src.spread_regime.extract import REPO_ROOT
from src.spread_regime.pricing import EXIT_CLOCK
from src.spread_regime.report_analysis import Analysis, tracked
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


def save(fig: plt.Figure, path: Path) -> Path:
    """visualize.py's save(), to `path`, making its folder. Returns `path`."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(path, dpi=150, bbox_inches="tight")
    plt.close(fig)
    _log(f"  Saved: {path}")
    return path


def write_plots(analysis: Analysis) -> list[Path]:
    """The three tracked plots, over the tracked days. Returns the paths it
    wrote, in the order of `report_rules.PLOT_FILES`."""
    days = tracked(analysis).days
    with plt.rc_context(_style()):
        return [
            _plot_cumulative(days),
            _plot_distribution(days),
            _plot_hold_vs_settlement(days),
        ]


def write_day_curve(analysis: Analysis, path: Path) -> None:
    """Each sample's cumulative day P&L over every day, in date order, to
    `path`. It dates each day's P&L: the caller writes it only where the
    companion may go."""
    with plt.rc_context(_style()):
        fig, axes = plt.subplots(
            2, 3, figsize=(17, 9), sharey="row", constrained_layout=True, squeeze=False
        )
        for r, sample in enumerate(SAMPLES):
            here = _sample_days(analysis.days, sample)
            dates = pd.to_datetime(here.index)
            for c, structure in enumerate(STRUCTURES):
                ax = axes[r, c]
                pnl = here[col(structure, HOLD_1430)].to_numpy(dtype=float)
                ax.step(
                    dates,
                    np.cumsum(pnl),
                    where="post",
                    color=ALL_COLOR,
                    label=f"all days (n={len(here)})",
                )
                ax.axhline(0.0, color="#777", linewidth=0.8)
                ax.set(
                    title=f"{sample.name}: {STRUCTURE_LABELS[structure]}",
                    xlabel="date",
                    ylabel=f"cumulative day P&L, $ ({EXIT_CLOCK} mid, net)",
                )
                ax.tick_params(axis="x", labelrotation=30)
                ax.legend(fontsize=8, loc="best")
        fig.suptitle(
            "Cumulative day P&L over every day, in date order (local only: it "
            "dates each day)"
        )
        save(fig, path)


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


def _plot_cumulative(days: pd.DataFrame) -> Path:
    fig, axes = plt.subplots(
        2, 3, figsize=(17, 9), sharey="row", constrained_layout=True, squeeze=False
    )
    for r, sample in enumerate(SAMPLES):
        here = _sample_days(days, sample)
        for c, structure in enumerate(STRUCTURES):
            ax = axes[r, c]
            for bucket in G_BUCKETS:
                pnl = here.loc[
                    here["bucket"] == bucket, col(structure, HOLD_1430)
                ].to_numpy(dtype=float)
                if not drawn(len(pnl)):
                    continue
                ax.step(
                    np.arange(1, len(pnl) + 1),
                    np.cumsum(pnl),
                    where="post",
                    color=BUCKET_COLORS[bucket],
                    label=f"{BUCKET_LABELS[bucket]} (n={len(pnl)})",
                )
            ax.axhline(0.0, color="#777", linewidth=0.8)
            ax.set(
                title=f"{sample.name}: {STRUCTURE_LABELS[structure]}",
                xlabel="day within the bucket, in date order",
                ylabel=f"cumulative day P&L, $ ({EXIT_CLOCK} mid, net)",
            )
            ax.legend(fontsize=8, loc="best")
    fig.suptitle(
        "Cumulative day P&L by G bucket (each bucket steps over its own days; "
        f"a bucket under {MIN_TRACKED_DAYS} days is left out)"
    )
    return save(fig, PLOT_DIR / CUMULATIVE_PLOT)


def _plot_distribution(days: pd.DataFrame) -> Path:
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
    return save(fig, PLOT_DIR / DISTRIBUTION_PLOT)


def _plot_hold_vs_settlement(days: pd.DataFrame) -> Path:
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
    return save(fig, PLOT_DIR / SETTLEMENT_PLOT)
