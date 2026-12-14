"""The spread-regime report's analysis: day P&L, the G buckets and VIX1D
terciles, the trailing-cut check, `analyze` (every hypothesis on both samples)
and the helpers the descriptive sections share.
"""

from __future__ import annotations

import dataclasses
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
    G_BUCKETS,
    IS_SAMPLE,
    LEFT_OUT,
    MILD,
    MIN_TRACKED_DAYS,
    MISSING,
    OOS_SAMPLE,
    PATH_POLICIES,
    PERCENTILE_METHOD,
    PORT_DEEP_NEG,
    POSITIVE,
    SAMPLES,
    SETTLE_GAP_POINTS,
    TERCILE_PERCENTILES,
    TRACKED_PARTITIONS,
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
    mean_or_nan,
    verdict,
)
from src.spread_regime.simulate import (
    HOLD_1430,
    SETTLEMENT,
    STRUCTURES,
)

# ── Day P&L, buckets and terciles ───────────────────────────────────────────


def day_pnl(trades: pd.DataFrame) -> pd.DataFrame:
    """Per (date, structure, exit_policy): the mid and natural P&L, net and
    gross, summed over the entries (a skipped entry carries $0), with the entry
    and traded counts."""
    grouped = trades.assign(traded=~trades["skipped"]).groupby(
        ["date", "structure", "exit_policy"], sort=True
    )
    out = grouped.agg(
        pnl_mid=("pnl_net_mid", "sum"),
        pnl_nat=("pnl_net_nat", "sum"),
        pnl_gross=("pnl_gross_mid", "sum"),
        pnl_gross_nat=("pnl_gross_nat", "sum"),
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
    held_out: pd.Index  # the dates the tracked report's descriptive P&L leaves out


def held_out_days(days: pd.DataFrame) -> pd.Index:
    """The dates the tracked report's descriptive P&L leaves out: each sits, within
    its sample, in a group of fewer than MIN_TRACKED_DAYS days of one of the
    TRACKED_PARTITIONS. Otherwise a total over all days, less the groups shown,
    would give that group's own P&L. Leaving a day out can shrink another
    group under the floor, so it repeats until no group is."""
    held = days.index[:0]
    while True:
        kept = days.drop(held)
        small = kept.index[:0]
        for column in TRACKED_PARTITIONS:
            size = kept.groupby(["sample", column])[column].transform("size")
            small = small.union(kept.index[size < MIN_TRACKED_DAYS])
        if small.empty:
            return held
        held = held.union(small)


def tracked(analysis: Analysis) -> Analysis:
    """The analysis over the tracked population: every day and trade but the
    held-out days. The descriptive tables, the headline, the win rates and the
    plots read it; the tests keep their own days (`results` is unchanged)."""
    return dataclasses.replace(
        analysis,
        trades=analysis.trades.loc[~analysis.trades["date"].isin(analysis.held_out)],
        days=analysis.days.drop(analysis.held_out, errors="ignore"),
    )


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
        held_out_days(days),
    )


def _day_table(trades: pd.DataFrame, day_features: pd.DataFrame) -> pd.DataFrame:
    """One row per simulated date: every structure x policy day P&L (mid and
    natural, net and gross), when H3 fired, and the day's readings."""
    pnl = day_pnl(trades)
    pricings = {
        "pnl_mid": "mid",
        "pnl_nat": "nat",
        "pnl_gross": "gross",
        "pnl_gross_nat": "gross_nat",
    }
    wide = pnl.pivot(
        index="date",
        columns=["structure", "exit_policy"],
        values=list(pricings),
    )
    wide.columns = [
        col(structure, policy, pricings[value])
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


@dataclass(frozen=True)
class DayMasks:
    """Masks over a day frame's rows, shared by the port and trailing sections
    and the companion's day lists."""

    port_deep: pd.Series  # the whole-day G at or below the old cut (-0.15)
    g_deep: pd.Series  # G_norm deep negative
    signed: pd.Series  # g_raw and the whole-day G both present
    agree: pd.Series  # signed, and of the same sign
    disagree: pd.Series  # signed, and of opposite signs (a 0 has no sign)
    compared: pd.Series  # in a G bucket under both G_norm and the trailing cut
    changed: pd.Series  # compared, and the two buckets differ


def day_masks(days: pd.DataFrame) -> DayMasks:
    """The old-study port's and the trailing cut's masks over `days` (which
    carries `bucket`, `trailing_bucket`, `g_raw` and `port_g_whole_day`)."""
    port = days["port_g_whole_day"]
    signed = days["g_raw"].notna() & port.notna()
    same = np.sign(days["g_raw"]) == np.sign(port)
    bucket, trailing = days["bucket"], days["trailing_bucket"]
    compared = bucket.isin(G_BUCKETS) & trailing.isin(G_BUCKETS)
    return DayMasks(
        port_deep=port <= PORT_DEEP_NEG,
        g_deep=bucket == DEEP,
        signed=signed,
        agree=signed & same,
        disagree=signed & ~same,
        compared=compared,
        changed=compared & (bucket != trailing),
    )


def port_summary(days: pd.DataFrame) -> dict[str, int]:
    """The old-study port against G_norm: the whole-day G's deep-negative days
    (<= -0.15, the old cut), G_norm's, their overlap, and how often the open
    window's g_raw and the whole-day G share a sign."""
    masks = day_masks(days)
    return {
        "days": len(days),
        "port_days": int(days["port_g_whole_day"].notna().sum()),
        "port_deep": int(masks.port_deep.sum()),
        "g_norm_deep": int(masks.g_deep.sum()),
        "both_deep": int((masks.port_deep & masks.g_deep).sum()),
        "sign_days": int(masks.signed.sum()),
        "sign_agree": int(masks.agree.sum()),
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
    P&L: net totals and gross totals (net + fees), net per-trade means, and the
    rows moving more than 1 point."""
    held = trades.loc[(trades["exit_policy"] == HOLD_1430) & ~trades["skipped"]]
    move = held["pnl_net_mid"] - held["pnl_net_mid_unaligned"]
    frame = held.assign(
        move=move,
        moved=move.abs() > ALIGN_MOVE_POINTS * POINT_DOLLARS,
        gross_unaligned=held["pnl_net_mid_unaligned"] + held["fees"],
    )
    return frame.groupby("structure").agg(
        trades=("pnl_net_mid", "size"),
        total_aligned=("pnl_net_mid", "sum"),
        total_unaligned=("pnl_net_mid_unaligned", "sum"),
        total_aligned_gross=("pnl_gross_mid", "sum"),
        total_unaligned_gross=("gross_unaligned", "sum"),
        mean_aligned=("pnl_net_mid", "mean"),
        mean_unaligned=("pnl_net_mid_unaligned", "mean"),
        mean_move=("move", "mean"),
        moved=("moved", "sum"),
    )


def exit_quality(trades: pd.DataFrame) -> pd.DataFrame:
    """Per (sample, exit_policy, structure), over the traded rows of the policies
    that close on quotes (hold_1430, stop_2x, h3_managed): the rows; the rows
    with a stale exit leg, an exit leg alignment could not shift, and an exit
    shift over 0.5 point; and the marked and unmarked minutes with the marks'
    unshifted legs."""
    traded = trades.loc[trades["exit_policy"].isin(PATH_POLICIES) & ~trades["skipped"]]
    frame = traded.assign(
        stale=traded["exit_stale_legs"] > 0,
        exit_unshifted=traded["exit_unshifted_legs"] > 0,
        exit_large_shift=traded["exit_large_shift_legs"] > 0,
    )
    out = frame.groupby(["sample", "exit_policy", "structure"]).agg(
        rows=("entry", "size"),
        stale=("stale", "sum"),
        exit_unshifted=("exit_unshifted", "sum"),
        exit_large_shift=("exit_large_shift", "sum"),
        marked_minutes=("marked_minutes", "sum"),
        unmarked_minutes=("unmarked_minutes", "sum"),
        mark_unshifted_legs=("mark_unshifted_legs", "sum"),
    )
    return out.astype(int)


def entry_quality(trades: pd.DataFrame) -> pd.DataFrame:
    """Per (sample, structure), over every entry once (its hold_1430 row, traded
    or skipped): the entries and the traded; the rows with an entry leg
    alignment could not shift or shifted over 0.5 point; and the strikes the
    short search dropped only for an old delta, on the structure's own sides
    (a put spread's row also carries the call search's drops)."""
    held = trades.loc[trades["exit_policy"] == HOLD_1430]
    own = pd.Series(0, index=held.index)
    for structure, sides in STRUCTURES.items():
        mine = held["structure"] == structure
        own[mine] = sum(held.loc[mine, f"{side}_old_delta_drops"] for side in sides)
    frame = held.assign(
        traded=~held["skipped"],
        entry_unshifted=held["entry_unshifted_legs"] > 0,
        entry_large_shift=held["entry_large_shift_legs"] > 0,
        drop_entries=own > 0,
        strikes_dropped=own,
    )
    out = frame.groupby(["sample", "structure"]).agg(
        entries=("entry", "size"),
        traded=("traded", "sum"),
        entry_unshifted=("entry_unshifted", "sum"),
        entry_large_shift=("entry_large_shift", "sum"),
        drop_entries=("drop_entries", "sum"),
        strikes_dropped=("strikes_dropped", "sum"),
    )
    return out.astype(int)


@dataclass(frozen=True)
class Cell:
    """One descriptive row: the net and gross day P&L over its days, its trades'
    mean net % of max risk, and their win rate."""

    days: int
    mean: float  # net day P&L
    median: float  # net day P&L
    gross_mean: float  # gross day P&L, before fees
    risk_pct: float  # the traded entries' mean net P&L as a % of max risk
    wins: int
    trades: int


def cell(rows: pd.DataFrame, pricing: str = "mid") -> Cell:
    """`rows` are trade rows at one `pricing` ("mid" or "nat"); the day P&L sums
    them per date (skips carry $0), and a win is a traded row whose net P&L is
    >= 0. The % of risk averages the traded rows that have one."""
    net, gross = f"pnl_net_{pricing}", f"pnl_gross_{pricing}"
    per_day = rows.groupby("date")[[net, gross]].sum()
    traded = rows.loc[~rows["skipped"]]
    return Cell(
        len(per_day),
        float(per_day[net].mean()),
        float(per_day[net].median()),
        float(per_day[gross].mean()),
        mean_or_nan(traded[f"pnl_pct_risk_{pricing}"].dropna()),
        int((traded[net] >= 0).sum()),
        len(traded),
    )
