"""The spread-regime report's analysis: day P&L, the G buckets and VIX1D
terciles, the trailing-cut check, `analyze` (every hypothesis on both samples)
and the helpers the descriptive sections share.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd

from src.spread_regime import manage
from src.spread_regime.extract import STATUS_OK
from src.spread_regime.features import FEATURES_FILE
from src.spread_regime.pricing import EXIT_CLOCK, NAN, POINT_DOLLARS
from src.spread_regime.report_rules import (
    ALIGN_MOVE_POINTS,
    DAY_READ_COLUMNS,
    DEEP,
    DEEP_PERCENTILE,
    IS_SAMPLE,
    LEFT_OUT,
    MILD,
    MISSING,
    OOS_SAMPLE,
    PERCENTILE_METHOD,
    PORT_DEEP_NEG,
    POSITIVE,
    SAMPLES,
    SETTLE_GAP_POINTS,
    TERCILE_PERCENTILES,
    TRAILING_DAYS,
    V_HIGH,
    V_LOW,
    V_MIDDLE,
    col,
)
from src.spread_regime.report_stats import (
    HYPOTHESES,
    Result,
    bh,
    evaluate,
    verdict,
)
from src.spread_regime.simulate import (
    HOLD_1430,
    SETTLEMENT,
    STRUCTURES,
)

# ── Day P&L, buckets and terciles ───────────────────────────────────────────


def day_pnl(trades: pd.DataFrame) -> pd.DataFrame:
    """Per (date, structure, exit_policy): the mid and natural net P&L summed over
    the entries (a skipped entry carries $0), with the entry and traded counts."""
    grouped = trades.assign(traded=~trades["skipped"]).groupby(
        ["date", "structure", "exit_policy"], sort=True
    )
    out = grouped.agg(
        pnl_mid=("pnl_net_mid", "sum"),
        pnl_nat=("pnl_net_nat", "sum"),
        entries=("entry", "size"),
        traded=("traded", "sum"),
    )
    return out.reset_index()


def deep_cut(values: pd.Series) -> float:
    """The frozen deep-negative cut: the 12th percentile of the non-null values."""
    present = values.dropna().to_numpy(dtype=float)
    if not len(present):
        raise ValueError("no IS day has a g_norm reading: no deep-negative cut")
    return float(np.percentile(present, DEEP_PERCENTILE, method=PERCENTILE_METHOD))


def g_bucket(values: pd.Series, cut) -> pd.Series:
    """Each value's G bucket under `cut` (a number, or a Series on the same index)."""
    bucket = np.select(
        [values.isna(), values > 0, values <= cut],
        [MISSING, POSITIVE, DEEP],
        default=MILD,
    )
    return pd.Series(bucket, index=values.index, dtype="str")


def tercile_cuts(values: pd.Series) -> tuple[float, float]:
    present = values.dropna().to_numpy(dtype=float)
    if not len(present):
        raise ValueError("no IS day has a VIX1D open: no tercile cuts")
    low, high = np.percentile(present, TERCILE_PERCENTILES, method=PERCENTILE_METHOD)
    return float(low), float(high)


def v_tercile(values: pd.Series, cuts: tuple[float, float]) -> pd.Series:
    low, high = cuts
    tercile = np.select(
        [values.isna(), values <= low, values <= high],
        [MISSING, V_LOW, V_MIDDLE],
        default=V_HIGH,
    )
    return pd.Series(tercile, index=values.index, dtype="str")


def trailing_buckets(g_raw: pd.Series) -> pd.DataFrame:
    """The point-in-time robustness check: each day's cut is the 12th percentile
    of g_raw over the 60 simulated days before it (their non-null values), and
    its bucket follows the G rules on g_raw. A day with fewer than 60 prior days
    is `left_out`. Returns `cut` and `bucket`, in date order."""
    ordered = g_raw.sort_index()
    values = ordered.to_numpy(dtype=float)
    cuts = np.full(len(values), NAN)
    for i in range(TRAILING_DAYS, len(values)):
        window = values[i - TRAILING_DAYS : i]
        window = window[~np.isnan(window)]
        if len(window):
            cuts[i] = np.percentile(window, DEEP_PERCENTILE, method=PERCENTILE_METHOD)
    cut = pd.Series(cuts, index=ordered.index)
    bucket = g_bucket(ordered, cut)
    bucket[cut.isna() & ordered.notna()] = LEFT_OUT
    bucket.iloc[: min(TRAILING_DAYS, len(bucket))] = LEFT_OUT
    return pd.DataFrame({"cut": cut, "bucket": bucket})


# ── The analysis ────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Analysis:
    trades: pd.DataFrame  # the trades, with their day's sample, buckets and S
    days: pd.DataFrame  # one row per simulated date: readings, buckets, day P&L
    deep_cut: float
    v_cuts: tuple[float, float]
    excluded: pd.DataFrame  # date, sample, reason, detail
    results: dict[tuple[str, str], Result]  # (sample name, hypothesis key)
    q: dict[str, float]
    passes: dict[str, bool]
    verdicts: dict[str, str]


def analyze(
    trades: pd.DataFrame,
    day_features: pd.DataFrame,
    manifest: dict[str, dict[str, str]],
) -> Analysis:
    days = _day_table(trades, day_features)
    days["sample"] = np.select(
        [IS_SAMPLE.holds(days.index), OOS_SAMPLE.holds(days.index)],
        [IS_SAMPLE.name, OOS_SAMPLE.name],
        default="",
    )
    in_is = days["sample"] == IS_SAMPLE.name
    cut = deep_cut(days.loc[in_is, "g_norm"])
    v_cuts = tercile_cuts(days.loc[in_is, "vix1d_open"])
    days["bucket"] = g_bucket(days["g_norm"], cut)
    days["v_tercile"] = v_tercile(days["vix1d_open"], v_cuts)
    trailing = trailing_buckets(days["g_raw"])
    days["trailing_cut"] = trailing["cut"]
    days["trailing_bucket"] = trailing["bucket"]

    attached = days[["sample", "bucket", "v_tercile", "trailing_bucket", "settle_s"]]
    trades = trades.merge(
        attached, left_on="date", right_index=True, how="left", validate="m:1"
    )

    results = {
        (sample.name, key): evaluate(key, days.loc[days["sample"] == sample.name])
        for sample in SAMPLES
        for key in HYPOTHESES
    }
    q_values, passed = bh([results[(OOS_SAMPLE.name, key)].p for key in HYPOTHESES])
    q = dict(zip(HYPOTHESES, q_values))
    passes = dict(zip(HYPOTHESES, passed))
    verdicts = {
        key: verdict(
            passes[key],
            results[(OOS_SAMPLE.name, key)].diff,
            results[(IS_SAMPLE.name, key)].diff,
            hypothesis.claimed_sign,
        )
        for key, hypothesis in HYPOTHESES.items()
    }
    return Analysis(
        trades,
        days,
        cut,
        v_cuts,
        _excluded(manifest, day_features, set(days.index)),
        results,
        q,
        passes,
        verdicts,
    )


def _day_table(trades: pd.DataFrame, day_features: pd.DataFrame) -> pd.DataFrame:
    """One row per simulated date: every structure x policy day P&L (mid and
    natural), when H3 fired, and the day's readings."""
    pnl = day_pnl(trades)
    wide = pnl.pivot(
        index="date",
        columns=["structure", "exit_policy"],
        values=["pnl_mid", "pnl_nat"],
    )
    wide.columns = [
        col(structure, policy, "mid" if value == "pnl_mid" else "nat")
        for value, structure, policy in wide.columns
    ]
    h3 = trades.loc[
        (trades["exit_policy"] == manage.H3_MANAGED) & trades["h3_fire_time"].notna()
    ]
    fires = h3.drop_duplicates("date").set_index("date")[
        ["h3_fire_time", "h3_fire_reason"]
    ]
    wide = wide.join(fires, how="left")
    wide["h3_fired"] = wide["h3_fire_time"].notna()
    readings = day_features.set_index("date")[
        [name for name in DAY_READ_COLUMNS if name not in ("date", "early_close")]
    ]
    days = wide.join(readings, how="left", validate="1:1")
    days.index.name = "date"
    return days.sort_index()


def _sample_of(day: str) -> str:
    for sample in SAMPLES:
        if sample.start <= day <= sample.end:
            return sample.name
    return ""


def _excluded(
    manifest: dict[str, dict[str, str]],
    day_features: pd.DataFrame,
    simulated: set[str],
) -> pd.DataFrame:
    """Every manifest day inside a sample range that has no trades, with a
    reason (a category, for the tracked report) and its detail (companion)."""
    readings = day_features.set_index("date")
    rows = []
    for day in sorted(manifest):
        sample = _sample_of(day)
        if not sample or day in simulated:
            continue
        entry = manifest[day]
        if entry["status"] != STATUS_OK:
            reason = f"manifest {entry['status']}"
            detail = entry["reason"] or reason
        elif day not in readings.index:
            reason = detail = f"no {FEATURES_FILE} row"
        elif bool(readings.at[day, "early_close"]):
            reason = f"early close (closes before the {EXIT_CLOCK} exit)"
            detail = f"closes at {readings.at[day, 'close_ct']} CT"
        else:
            reason = detail = "not simulated"
        rows.append({"date": day, "sample": sample, "reason": reason, "detail": detail})
    return pd.DataFrame(rows, columns=["date", "sample", "reason", "detail"])


# ── Descriptive helpers ─────────────────────────────────────────────────────


def port_summary(days: pd.DataFrame) -> dict[str, int]:
    """The old-study port against G_norm: the whole-day G's deep-negative days
    (<= -0.15, the old cut), G_norm's, their overlap, and how often the open
    window's g_raw and the whole-day G share a sign."""
    port = days["port_g_whole_day"]
    port_deep = port <= PORT_DEEP_NEG
    g_deep = days["bucket"] == DEEP
    both = days["g_raw"].notna() & port.notna()
    agree = np.sign(days.loc[both, "g_raw"]) == np.sign(port[both])
    return {
        "days": len(days),
        "port_days": int(port.notna().sum()),
        "port_deep": int(port_deep.sum()),
        "g_norm_deep": int(g_deep.sum()),
        "both_deep": int((port_deep & g_deep).sum()),
        "sign_days": int(both.sum()),
        "sign_agree": int(agree.sum()),
    }


def settlement_gap(trades: pd.DataFrame) -> pd.DataFrame:
    """Each traded spread held to settlement whose settlement S finishes within
    1 point of a short strike, one row per side (`trades` carries `settle_s`)."""
    held = trades.loc[(trades["exit_policy"] == SETTLEMENT) & ~trades["skipped"]]
    found = []
    for structure, sides in STRUCTURES.items():
        rows = held.loc[held["structure"] == structure]
        for side in sides:
            distance = (rows["settle_s"] - rows[f"{side}_short"]).abs()
            near = rows.loc[distance <= SETTLE_GAP_POINTS]
            found.append(
                pd.DataFrame(
                    {
                        "date": near["date"],
                        "entry": near["entry"],
                        "structure": structure,
                        "side": side,
                        "short": near[f"{side}_short"],
                        "settle_s": near["settle_s"],
                        "distance": distance[near.index],
                    }
                )
            )
    out = pd.concat(found)
    return out.sort_index().reset_index(drop=True)


def alignment_summary(trades: pd.DataFrame) -> pd.DataFrame:
    """Per structure, the traded hold_1430 rows' aligned against unaligned mid
    net P&L: totals, per-trade means, and the rows moving more than 1 point."""
    held = trades.loc[(trades["exit_policy"] == HOLD_1430) & ~trades["skipped"]]
    move = held["pnl_net_mid"] - held["pnl_net_mid_unaligned"]
    frame = held.assign(move=move, moved=move.abs() > ALIGN_MOVE_POINTS * POINT_DOLLARS)
    return frame.groupby("structure").agg(
        trades=("pnl_net_mid", "size"),
        total_aligned=("pnl_net_mid", "sum"),
        total_unaligned=("pnl_net_mid_unaligned", "sum"),
        mean_aligned=("pnl_net_mid", "mean"),
        mean_unaligned=("pnl_net_mid_unaligned", "mean"),
        mean_move=("move", "mean"),
        moved=("moved", "sum"),
    )


@dataclass(frozen=True)
class Cell:
    """One descriptive row: the day P&L over its days, and its trades' win rate."""

    days: int
    mean: float
    median: float
    wins: int
    trades: int


def cell(rows: pd.DataFrame, pnl: str = "pnl_net_mid") -> Cell:
    """`rows` are trade rows; the day P&L sums them per date (skips carry $0),
    and a win is a traded row whose `pnl` is >= 0."""
    per_day = rows.groupby("date")[pnl].sum()
    traded = rows.loc[~rows["skipped"], pnl]
    return Cell(
        len(per_day),
        float(per_day.mean()),
        float(per_day.median()),
        int((traded >= 0).sum()),
        len(traded),
    )
