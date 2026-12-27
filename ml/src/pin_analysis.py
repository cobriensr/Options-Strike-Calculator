"""
Settlement Pin Risk Analysis

Correlates per-strike gamma exposure profiles with actual settlement
to measure how strongly settlement gravitates toward gamma concentration.
Directly informs BWB sweet-spot placement near close.

Questions this script answers:
1. How often does settlement land within N pts of the peak gamma strike?
2. Does the gamma magnet become more predictive in the last hour?
3. Is the gamma-weighted centroid a better predictor than peak gamma?
4. How does gamma asymmetry (above vs below ATM) predict settlement direction?
5. Do the 0DTE expiry's own open-interest figures (max pain, the OI pin and
   the OI centroid, from the cache pin_0dte_cache.py fills) predict it better,
   and does any of it beat the plain snapshot price (the baseline)?

Usage:
    python3 ml/pin_analysis.py            # Analysis only
    python3 ml/pin_analysis.py --plot     # Analysis + save plots to ml/plots/

Requires: pip install psycopg2-binary pandas sqlalchemy numpy scikit-learn matplotlib seaborn
"""

import argparse
import sys
from collections.abc import Iterable
from dataclasses import dataclass

try:
    import numpy as np
    import pandas as pd
    from scipy.stats import binomtest, wilcoxon
    from sklearn.impute import SimpleImputer
    from sklearn.model_selection import TimeSeriesSplit, cross_val_score
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import LabelEncoder, StandardScaler
    from sklearn.tree import DecisionTreeClassifier
    from sqlalchemy import text
except ImportError:
    print("Missing dependencies. Run:")
    print(
        "  ml/.venv/Scripts/pip install psycopg2-binary pandas sqlalchemy numpy scikit-learn"
    )
    sys.exit(1)

from pin_0dte_cache import load_day
from research_ledger import research_run
from research_ledger.ledger import Run
from utils import (
    MIN_FEATURE_COMPLETENESS,
    ML_ROOT,
    load_env,
    make_engine,
    save_section_findings,
    section,
    subsection,
    takeaway,
)

PLOT_DIR = ML_ROOT / "plots"


# ── Time checkpoints (Central time) for analysis ─────────────
# Market hours: 8:30 AM - 3:00 PM CT. Every lookup time below is a clock time
# in MARKET_TZ on the day being read, so a checkpoint is the same market time
# in standard time and in daylight time (11:00 AM CT is 17:00Z in winter and
# 16:00Z in summer). We analyze gamma profiles at several horizons before close.
# The last is T-30min: no analysis reads the 3:00 PM CT close, where UW prices a
# snapshot at the closing price.

MARKET_TZ = "America/Chicago"

CHECKPOINTS = {
    "T-4hr (11:00 AM CT)": "11:00",
    "T-2hr (1:00 PM CT)": "13:00",
    "T-1hr (2:00 PM CT)": "14:00",
    "T-30min (2:30 PM CT)": "14:30",
}

# The times, in order, at which the 0 DTE vs 1 DTE sections (6 to 8) and the
# plots read a day's 0 DTE and 1 DTE gamma: 2:30 PM CT, else 2:00 PM CT. Both
# are before the 3:00 PM CT close. A backfilled day has only a 3:10 PM CT
# snapshot, priced at the close, so those sections leave it out rather than
# score it on a picture taken after the close (shared_dte_days).
SNAP_CASCADE = ("14:30", "14:00")

# Every time of day an analysis looks a snapshot up at. load_strike_data keeps
# only the snapshots nearest these times, so a lookup at any other time would
# find a farther snapshot or none: add the time here first. A test fails on a
# quoted "HH:MM" in this file that is not in this tuple.
SNAPSHOT_TIMES = tuple(sorted({*CHECKPOINTS.values(), *SNAP_CASCADE}))

# Section 1's seven gamma predictors, as (label, column of its distance table), in
# the order it prints them at each checkpoint. It names a "Best" at every
# checkpoint, so each checkpoint's seven are candidates the run declares.
GRAVITY_PREDICTORS = (
    ("Pos γ peak (pin)", "pos_peak_dist"),
    ("Neg γ peak (repel)", "neg_peak_dist"),
    ("Abs γ peak", "abs_peak_dist"),
    ("All-γ centroid", "centroid_dist"),
    ("Pos-γ centroid", "pos_centroid_dist"),
    ("Prox-wt centroid", "prox_centroid_dist"),
    ("Charm-wt centroid", "charm_centroid_dist"),
)

# The time of day section 3 reads a day's gamma asymmetry at.
DIRECTION_CHECKPOINT = "13:00"

# Section 6's three DTE modes, as (the key of its strike data, its label), in the
# order it prints them, and the three predictors it scores each mode with, as
# (label, key of the gamma profile). It names a "Best" mode for each predictor, so
# each of the nine pairs is a candidate the run declares.
DTE_COMPARISON_MODES = (
    ("0dte", "0 DTE"),
    ("1dte", "1 DTE"),
    ("combined", "Combined"),
)
DTE_COMPARISON_PREDICTORS = (
    ("Prox-wt centroid", "prox_centroid"),
    ("All-gamma centroid", "gamma_centroid"),
    ("Pos-gamma peak", "pos_peak_strike"),
)

# The one composite rule, in section 8 (its detail, summary, tiers and takeaway)
# and in Plot 3's composite bar: a day whose 0 DTE gamma concentration
# (gamma_concentration, the top-3 strike share) is below this uses the 1 DTE
# prox-centroid, and any other day the 0 DTE one. It is fixed, not the best row
# of section 8's threshold sweep: that best is picked on the days it is scored
# on, and when no row beats always 0 DTE it is no rule at all. 0.40 was the rule
# api/bwb-anchor.ts used and the analyze prompt gave until 2026-12-25, so the
# composite tests the rule that was in use (owner decision 2026-12-24).
COMPOSITE_CONC_THRESHOLD = 0.40

# The cut-offs section 7 tries for each threshold rule, in the order it tries them.
# Each rule picks 1 DTE when its feature is on the stated side of a cut-off, so
# `analyze_dte_regime` loops over these and `regime_rules` lists the same rules for
# the run's variants. A section-7 rule never read from here would go unrecorded.
REGIME_CONC_CUTOFFS = (0.10, 0.15, 0.20, 0.25, 0.30)  # conc_0dte below a cut-off
REGIME_MAG_RATIO_CUTOFFS = (0.5, 1.0, 2.0, 5.0, 10.0)  # mag_ratio above a cut-off
REGIME_DISAGREE_CUTOFFS = (10, 20, 30, 50, 75)  # peak_disagree above a cut-off

# The numeric features section 7 compares between the days 0 DTE won and the days
# 1 DTE won, as (label, column, description), in the order it prints them. Each is
# labelled STRONG, moderate or weak under "Detected signals", so each is a candidate
# the run declares.
REGIME_FEATURES = (
    ("0 DTE γ concentration", "conc_0dte", "Top-3 strike share of total |gamma|"),
    ("1 DTE γ concentration", "conc_1dte", "Top-3 strike share of total |gamma|"),
    ("0 DTE γ spread (std)", "spread_0dte", "Dispersion of gamma across strikes"),
    ("1 DTE / 0 DTE peak ratio", "mag_ratio", "Relative strength of 1 DTE peak"),
    (
        "Peak disagreement (pts)",
        "peak_disagree",
        "Distance between 0 DTE and 1 DTE centroids",
    ),
    ("VIX", "vix", "Implied volatility level"),
    ("Agg net gamma", "agg_net_gamma", "Market-wide net gamma (Rule 16)"),
    ("Gamma asymmetry", "gamma_asymmetry", "Above-vs-below ATM gamma skew"),
)

# The columns section 7's depth-1 cross-validated tree may split on, in its order;
# the tree keeps those present in the day table.
REGIME_TREE_COLUMNS = (
    "conc_0dte",
    "conc_1dte",
    "spread_0dte",
    "spread_1dte",
    "mag_ratio",
    "peak_disagree",
    "vix",
    "agg_net_gamma",
    "gamma_asymmetry",
)

# Section 8's sweep: the concentration thresholds it prints a row for, lowest first.
CONC_SWEEP_THRESHOLDS = (0.40, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85)

# The two seeds of a run, which main records with its research ledger run: the
# regime tree's random_state (section 7) and the bootstrap of compare_to_price.
REGIME_TREE_SEED = 42
PRICE_COMPARISON_SEED = 20261223


# ── Data Loading ─────────────────────────────────────────────


@dataclass(frozen=True)
class StrikeData:
    """One DTE mode's strike rows, cut down to the snapshots the analyses read.

    `rows` holds, for each day, every row of each snapshot find_nearest_snapshot
    returns for a time in SNAPSHOT_TIMES, in the query's order. Every analysis
    reads a day through those lookups and its first row (settlement and
    day_open, the same on every row of the day), so it computes on `rows` what
    it computed on the full read. A day with no snapshot near any of those
    times keeps its first snapshot taken on its own Central date (its first
    snapshot when none was), so that it still counts as a day.
    `n_source_rows` is how many rows the read returned, for the printed counts.
    """

    rows: pd.DataFrame
    n_source_rows: int


class StrikeDataByMode:
    """The run's strike data per DTE mode, each mode read at most once.

    main() hands one to sections 6 to 8 and the plots, which share the reads,
    and releases a mode once no later step reads it.
    """

    def __init__(self) -> None:
        self._loaded: dict[str, StrikeData] = {}

    def get(self, dte_filter: str) -> StrikeData:
        if dte_filter not in self._loaded:
            self._loaded[dte_filter] = load_strike_data(dte_filter)
        return self._loaded[dte_filter]

    def release(self, dte_filter: str) -> None:
        """Let a mode's rows go; a later get reads the mode again."""
        self._loaded.pop(dte_filter, None)


def load_strike_data(dte_filter: str = "0dte") -> StrikeData:
    """Stream strike exposures with settlement outcomes, cut day by day.

    The rows come through a server-side cursor 50,000 at a time, so neither
    the driver nor pandas ever holds the whole result, and each day is cut to
    the snapshots the analyses read once its last row has arrived
    (reduce_strike_chunks).

    Args:
        dte_filter: '0dte' (expiry == date), '1dte' (next trading day),
                    or 'combined' (both 0 DTE and 1 DTE rows merged).
    """
    env = load_env()
    database_url = env.get("DATABASE_URL", "")
    if not database_url:
        print("Error: DATABASE_URL not found in .env")
        sys.exit(1)

    expiry_clauses = {
        "0dte": "se.expiry = se.date",
        "1dte": ("se.expiry > se.date AND se.expiry <= se.date + INTERVAL '3 days'"),
        "combined": (
            "se.expiry >= se.date AND se.expiry <= se.date + INTERVAL '3 days'"
        ),
    }
    expiry_clause = expiry_clauses.get(dte_filter)
    if expiry_clause is None:
        raise ValueError(
            f"Invalid dte_filter: {dte_filter!r}. "
            "Expected '0dte', '1dte', or 'combined'."
        )
    # SPX rows only. strike_exposures holds many tickers, so without this SPY,
    # QQQ and other strikes would land in the same snapshot as SPX's. 'SPXW'
    # rows are the per-minute websocket rollup of the same chain: reading both
    # would count a strike twice where their timestamps meet.
    where = f"se.ticker = 'SPX' AND {expiry_clause}"

    engine = make_engine(database_url)
    try:
        # stream_results has psycopg2 open a named (server-side) cursor, and
        # chunksize has pandas fetch that many rows into each frame.
        with engine.connect().execution_options(stream_results=True) as conn:
            chunks = pd.read_sql_query(
                text(f"""
                SELECT
                    se.date, se.timestamp, se.strike, se.price,
                    se.call_gamma_oi, se.put_gamma_oi,
                    se.call_charm_oi, se.put_charm_oi,
                    o.settlement, o.day_open
                FROM strike_exposures se
                JOIN outcomes o ON o.date = se.date
                WHERE {where}
                ORDER BY se.date, se.timestamp, se.strike
            """),
                conn,
                chunksize=50_000,
                # Float in every chunk, as in one whole read: a chunk in which
                # a column is all NULL would otherwise come back as object.
                dtype=dict.fromkeys(
                    (
                        "strike",
                        "price",
                        "call_gamma_oi",
                        "put_gamma_oi",
                        "call_charm_oi",
                        "put_charm_oi",
                        "settlement",
                        "day_open",
                    ),
                    "float64",
                ),
            )
            return reduce_strike_chunks(chunks)
    finally:
        engine.dispose()


def reduce_strike_chunks(chunks: Iterable[pd.DataFrame]) -> StrikeData:
    """Cut streamed strike rows, ordered by date, to the snapshots read.

    Holds one day's rows at a time: a day is cut once the stream has moved on
    to the next date, so a day split across chunks is cut whole. A date that
    comes back in a later chunk, after another date's rows, raises ValueError,
    because that day would be cut on part of its rows. Within one chunk
    groupby gathers a day's rows, so a chunk whose dates are out of order is
    still cut right and passes.
    """
    kept: list[pd.DataFrame] = []
    day_parts: list[pd.DataFrame] = []
    day_date = None
    cut_dates: set[pd.Timestamp] = set()
    n_source_rows = 0
    empty = pd.DataFrame()
    for chunk in chunks:
        chunk["date"] = pd.to_datetime(chunk["date"])
        chunk["timestamp"] = pd.to_datetime(chunk["timestamp"], utc=True)
        empty = chunk.iloc[:0].copy()  # a copy: a view would keep the chunk
        n_source_rows += len(chunk)
        for date, part in chunk.groupby("date", sort=False):
            if date != day_date:
                if day_parts:
                    kept.append(_read_snapshots(pd.concat(day_parts)))
                    cut_dates.add(day_date)
                    day_parts = []
                if date in cut_dates:
                    raise ValueError(
                        f"strike rows are not ordered by date: {date:%Y-%m-%d} "
                        "came back after another date"
                    )
                day_date = date
            day_parts.append(part)
    if day_parts:
        kept.append(_read_snapshots(pd.concat(day_parts)))
    rows = pd.concat(kept, ignore_index=True) if kept else empty
    return StrikeData(rows, n_source_rows)


def _read_snapshots(day: pd.DataFrame) -> pd.DataFrame:
    """One day's rows, cut to the snapshots a lookup at SNAPSHOT_TIMES returns.

    find_nearest_snapshot picks the first timestamp, in row order, nearest the
    target on the day's Central clock. The nearest one for each time is kept
    and every kept timestamp is one of the day's, so on the cut rows each of
    those lookups returns the same snapshot, or none, as on the full day. A
    snapshot an earlier session took is never near a time on this day, so it
    is never kept by a lookup. A day with no snapshot near any of the times
    keeps its first snapshot taken on its own Central date, or with none its
    first, which no lookup returns either.
    """
    timestamps = day["timestamp"].unique()
    session = day["date"].iat[0]
    read = {
        ts
        for target in SNAPSHOT_TIMES
        if (ts := _nearest_timestamp(timestamps, session, target)) is not None
    }
    return day[
        day["timestamp"].isin(read or {_first_own_timestamp(timestamps, session)})
    ]


# ── Gamma Profile Analysis ───────────────────────────────────


def compute_gamma_profile(snapshot: pd.DataFrame) -> dict:
    """
    From a single timestamp's strike data, compute gamma metrics.

    Returns dict with:
      peak_gamma_strike: strike with highest total gamma exposure
      peak_gamma_mag: magnitude at that strike
      gamma_centroid: gamma-weighted average strike
      positive_gamma_above: total positive gamma above ATM
      positive_gamma_below: total positive gamma below ATM
    """
    if len(snapshot) == 0:
        return {}

    df = snapshot.copy()
    df["call_gamma_oi"] = pd.to_numeric(df["call_gamma_oi"], errors="coerce")
    df["put_gamma_oi"] = pd.to_numeric(df["put_gamma_oi"], errors="coerce")
    df["net_gamma"] = df["call_gamma_oi"].fillna(0) + df["put_gamma_oi"].fillna(0)
    df["abs_gamma"] = df["net_gamma"].abs()

    if df["abs_gamma"].sum() == 0:
        return {}

    # Peak absolute gamma (could be positive or negative)
    peak_idx = df["abs_gamma"].idxmax()
    peak_strike = df.loc[peak_idx, "strike"]
    peak_mag = df.loc[peak_idx, "abs_gamma"]

    # Peak POSITIVE gamma — the pinning force (MM mean-reversion hedging)
    pos_gamma = df[df["net_gamma"] > 0]
    if len(pos_gamma) > 0:
        pos_peak_idx = pos_gamma["net_gamma"].idxmax()
        pos_peak_strike = pos_gamma.loc[pos_peak_idx, "strike"]
        pos_peak_mag = pos_gamma.loc[pos_peak_idx, "net_gamma"]
    else:
        pos_peak_strike = peak_strike
        pos_peak_mag = 0.0

    # Peak NEGATIVE gamma — the repelling force (MM acceleration hedging)
    neg_gamma = df[df["net_gamma"] < 0]
    if len(neg_gamma) > 0:
        neg_peak_idx = neg_gamma["net_gamma"].abs().idxmax()
        neg_peak_strike = neg_gamma.loc[neg_peak_idx, "strike"]
        neg_peak_mag = neg_gamma.loc[neg_peak_idx, "net_gamma"]
    else:
        neg_peak_strike = peak_strike
        neg_peak_mag = 0.0

    # Gamma-weighted centroid (absolute weights)
    weights = df["abs_gamma"]
    total_weight = weights.sum()
    centroid = (df["strike"] * weights).sum() / total_weight if total_weight > 0 else 0

    # Positive-gamma-only centroid (pinning centroid)
    if len(pos_gamma) > 0:
        pos_weights = pos_gamma["net_gamma"]
        pos_centroid = (pos_gamma["strike"] * pos_weights).sum() / pos_weights.sum()
    else:
        pos_centroid = centroid

    # Proximity-weighted gamma centroid: gamma / distance^2 from price
    # Closer walls have exponentially more influence on settlement
    price = float(df["price"].iloc[0])
    df["dist_from_price"] = (df["strike"].astype(float) - price).abs().clip(lower=1)
    df["prox_weight"] = df["abs_gamma"] / (df["dist_from_price"] ** 2)
    prox_total = df["prox_weight"].sum()
    prox_centroid = (
        (df["strike"].astype(float) * df["prox_weight"]).sum() / prox_total
        if prox_total > 0
        else centroid
    )

    # Charm-adjusted proximity-weighted centroid
    # Interaction matrix: +γ +charm → 1.5×, +γ -charm → 0.75×,
    #                     -γ +charm → 0.5×, -γ -charm → 1.0×, zero charm → 1.0×
    if "call_charm_oi" in df.columns and "put_charm_oi" in df.columns:
        df["call_charm_oi"] = pd.to_numeric(df["call_charm_oi"], errors="coerce")
        df["put_charm_oi"] = pd.to_numeric(df["put_charm_oi"], errors="coerce")
        df["net_charm"] = df["call_charm_oi"].fillna(0) + df["put_charm_oi"].fillna(0)
    else:
        df["net_charm"] = 0.0

    def _charm_boost(row):
        nc = row["net_charm"]
        ng = row["net_gamma"]
        if nc == 0:
            return 1.0
        if ng > 0 and nc > 0:
            return 1.5
        if ng > 0 and nc < 0:
            return 0.75
        if ng < 0 and nc > 0:
            return 0.5
        # ng < 0 and nc < 0, or ng == 0
        return 1.0

    df["charm_boost"] = df.apply(_charm_boost, axis=1)
    df["charm_weight"] = (
        df["abs_gamma"] * df["charm_boost"] / (df["dist_from_price"] ** 2)
    )
    charm_total = df["charm_weight"].sum()
    charm_centroid = (
        (df["strike"].astype(float) * df["charm_weight"]).sum() / charm_total
        if charm_total > 0
        else centroid
    )

    # Gamma above/below current price
    above = df[df["strike"].astype(float) > price]
    below = df[df["strike"].astype(float) <= price]

    pos_gamma_above = above.loc[above["net_gamma"] > 0, "net_gamma"].sum()
    pos_gamma_below = below.loc[below["net_gamma"] > 0, "net_gamma"].sum()

    return {
        "peak_gamma_strike": float(peak_strike),
        "peak_gamma_mag": float(peak_mag),
        "pos_peak_strike": float(pos_peak_strike),
        "pos_peak_mag": float(pos_peak_mag),
        "neg_peak_strike": float(neg_peak_strike),
        "neg_peak_mag": float(neg_peak_mag),
        "gamma_centroid": float(centroid),
        "pos_centroid": float(pos_centroid),
        "prox_centroid": float(prox_centroid),
        "charm_centroid": float(charm_centroid),
        "pos_gamma_above": float(pos_gamma_above),
        "pos_gamma_below": float(pos_gamma_below),
        "price": price,
    }


def find_nearest_snapshot(
    day_data: pd.DataFrame,
    target_time: str,
) -> pd.DataFrame | None:
    """Find the snapshot closest to target_time (HH:MM Central time) on a day.

    The day is the frame's `date` column, which holds one date: the lookup
    targets that Central clock time on that date, so a snapshot taken on
    another date is never near it.
    """
    if len(day_data) == 0:
        return None

    best_ts = _nearest_timestamp(
        day_data["timestamp"].unique(), day_data["date"].iat[0], target_time
    )
    if best_ts is None:
        return None

    return day_data[day_data["timestamp"] == best_ts]


def _nearest_timestamp(timestamps, day, target_time: str):
    """The first of `timestamps` nearest target_time (HH:MM Central) on `day`.

    The target is the instant `day` at that time by the Central clock;
    `timestamps` are UTC-aware. Each timestamp is floored to its minute, and the
    distance is whole minutes, so a timestamp 15 minutes before the target to
    the end of the 15th minute after it is within reach. None when none is. The
    first in row order wins a tie. find_nearest_snapshot and the cut in
    load_strike_data both pick through this, so they cannot disagree.
    """
    target = _central_instant(day, target_time)
    whole_minutes = pd.DatetimeIndex(timestamps).floor("min") - target
    minutes_off = np.abs(whole_minutes / pd.Timedelta("1min")).to_numpy()
    best = int(np.argmin(minutes_off))  # the first of equal minima
    if minutes_off[best] > 15:  # within 15 min tolerance
        return None
    return timestamps[best]


def _snapshot_before_close(day_data: pd.DataFrame) -> pd.DataFrame | None:
    """The day's snapshot at the first time in SNAP_CASCADE that has one."""
    for clock in SNAP_CASCADE:
        snapshot = find_nearest_snapshot(day_data, clock)
        if snapshot is not None:
            return snapshot
    return None


@dataclass(frozen=True)
class SharedDay:
    """A day of the set sections 6 to 8 and Plot 3 score, with the snapshot
    of each mode read before the close (SNAP_CASCADE)."""

    date: pd.Timestamp
    settlement: float
    snap_0dte: pd.DataFrame
    snap_1dte: pd.DataFrame


def shared_dte_days(
    df_0dte: pd.DataFrame, df_1dte: pd.DataFrame
) -> tuple[list[SharedDay], list]:
    """The days sections 6 to 8 and Plot 3 read, and the days they leave out.

    Of the days both modes have, a day is read when each mode has a snapshot
    within reach of 2:30 or 2:00 PM CT, and left out otherwise, so every one
    of those outputs covers the same days. Both lists run in date order. Each
    section still skips a day of the set whose gamma profile is empty.
    """
    dates = sorted(set(df_0dte["date"].unique()) & set(df_1dte["date"].unique()))
    days: list[SharedDay] = []
    left_out = []
    for date in dates:
        day_0 = df_0dte[df_0dte["date"] == date]
        snap_0 = _snapshot_before_close(day_0)
        snap_1 = _snapshot_before_close(df_1dte[df_1dte["date"] == date])
        if snap_0 is None or snap_1 is None:
            left_out.append(date)
        else:
            days.append(
                SharedDay(date, float(day_0["settlement"].iloc[0]), snap_0, snap_1)
            )
    return days, left_out


def left_out_line(left_out: list) -> str:
    """The line sections 6, 7 and 8 print for the days shared_dte_days leaves
    out: their count, then up to 10 of their dates and a count of the rest."""
    days = "day" if len(left_out) == 1 else "days"
    line = (
        f"{len(left_out)} {days} left out: "
        "no 2:30 or 2:00 PM CT snapshot in both 0DTE and 1DTE"
    )
    if not left_out:
        return line
    shown = [f"{pd.Timestamp(date):%Y-%m-%d}" for date in left_out[:10]]
    if len(left_out) > 10:
        shown.append(f"+{len(left_out) - 10} more")
    return f"{line} ({', '.join(shown)})"


def _central_instant(day, clock: str) -> pd.Timestamp:
    """The instant `clock` (HH:MM) on `day` (a date or Timestamp) in MARKET_TZ."""
    hour, minute = (int(x) for x in clock.split(":"))
    wall = pd.Timestamp(day).normalize() + pd.Timedelta(hours=hour, minutes=minute)
    return wall.tz_localize(MARKET_TZ)


def _first_own_timestamp(timestamps, day):
    """The first of `timestamps` taken on `day` by the Central clock.

    The day's first timestamp when none was: the day then keeps the snapshot it
    came with, so that it still counts as a day.
    """
    local = pd.DatetimeIndex(timestamps).tz_convert(MARKET_TZ).tz_localize(None)
    own = local.normalize() == pd.Timestamp(day).normalize()
    # argmax of a mask with no True is 0: the first timestamp
    return timestamps[int(np.argmax(own))]


# ── SPXW 0DTE open-interest predictors ───────────────────────
#
# Each reads a day's cached SPXW contracts (pin_0dte_cache.load_day: strike,
# side and open_interest, UW's start-of-day figure; prev_oi is never used) and
# gives a predicted settlement strike, or NaN when the day has no value: no
# cache file, a day cached as empty, or no open interest to weigh.


def _cached_oi(date) -> pd.DataFrame | None:
    """A day's cached SPXW 0DTE contracts, or None when it has no file.

    `date` comes from a frame's date column (a Timestamp or numpy datetime);
    load_day names the day's file from datetime.date.isoformat(), so it takes
    the plain date.
    """
    return load_day(pd.Timestamp(date).date())


def spxw_max_pain(oi: pd.DataFrame | None) -> float:
    """The cached strike K that minimizes what the day's holders are owed.

    Over every cached strike (calls and puts together), K owes each call
    open_interest * max(0, K - strike) and each put open_interest *
    max(0, strike - K). Not confined to a range. A tie takes the lowest strike.
    NaN when there is no file or the total open interest is 0.
    """
    if oi is None or oi["open_interest"].sum() == 0:
        return float("nan")
    candidates = np.sort(oi["strike"].unique())[:, None]
    calls = oi[oi["side"] == "C"]
    puts = oi[oi["side"] == "P"]
    owed = (
        calls["open_interest"].to_numpy()
        * np.maximum(0, candidates - calls["strike"].to_numpy())
    ).sum(axis=1) + (
        puts["open_interest"].to_numpy()
        * np.maximum(0, puts["strike"].to_numpy() - candidates)
    ).sum(axis=1)
    # argmin takes the first minimum, and the candidates ascend: the lowest tie.
    return float(candidates[np.argmin(owed), 0])


def _oi_per_strike(oi: pd.DataFrame | None, low: float, high: float) -> pd.Series:
    """Call + put open interest by strike, over the cached strikes in
    [low, high], ascending by strike. Empty when there is no file or no
    strike in the range."""
    if oi is None:
        return pd.Series(dtype="int64")
    inside = oi[(oi["strike"] >= low) & (oi["strike"] <= high)]
    return inside.groupby("strike")["open_interest"].sum()


def spxw_oi_pin(oi: pd.DataFrame | None, low: float, high: float) -> float:
    """The strike in [low, high] with the most call + put open interest.

    A tie takes the lowest strike. NaN when there is no file, no cached strike
    in the range, or no open interest in it.
    """
    per_strike = _oi_per_strike(oi, low, high)
    if per_strike.sum() == 0:
        return float("nan")
    # idxmax takes the first maximum, and the strikes ascend: the lowest tie.
    return float(per_strike.idxmax())


def spxw_oi_centroid(oi: pd.DataFrame | None, low: float, high: float) -> float:
    """The open-interest-weighted mean strike over the cached strikes in
    [low, high], calls and puts together. NaN when there is no file, no cached
    strike in the range, or no open interest in it."""
    per_strike = _oi_per_strike(oi, low, high)
    if per_strike.sum() == 0:
        return float("nan")
    return float(
        (per_strike.index.to_numpy() * per_strike.to_numpy()).sum() / per_strike.sum()
    )


def spxw_oi_predictions(oi: pd.DataFrame | None, snapshot: pd.DataFrame) -> dict:
    """The three predicted strikes for one day, over the strikes the gamma
    profile of `snapshot` was computed on (the pin and centroid; max pain
    takes every cached strike). A predictor with no value is NaN."""
    low = float(snapshot["strike"].min())
    high = float(snapshot["strike"].max())
    return {
        "spxw_max_pain": spxw_max_pain(oi),
        "spxw_oi_pin": spxw_oi_pin(oi, low, high),
        "spxw_oi_centroid": spxw_oi_centroid(oi, low, high),
    }


# ── An anchor against the snapshot price ─────────────────────
#
# Does an anchor land closer to settlement than the SPX price in the snapshot it
# was read from? Both are read off the same snapshot each day, so their misses
# are paired by day.


@dataclass(frozen=True)
class PriceComparison:
    """An anchor's misses against the snapshot price's, day by day.

    A miss is a distance from settlement in points. A day's difference d is the
    anchor's miss minus the price's, so d < 0 means the anchor was closer. The
    figures are unrounded; as_findings rounds them for storage. A figure the
    set has no value for is None: every figure of a set with no day, and each p
    value of a set its test cannot run on or is not called on.

    verdict is "beats", "worse", "mixed", "no_better" or "untested";
    compare_to_price says when.
    """

    n_days: int
    mean_anchor: float | None = None
    mean_price: float | None = None
    mean_diff: float | None = None
    ci95: tuple[float, float] | None = None
    hl_estimate: float | None = None
    wilcoxon_p: float | None = None
    tied_days: int | None = None
    within_10_anchor: int | None = None
    within_10_price: int | None = None
    mcnemar_p: float | None = None
    verdict: str = "untested"

    def as_findings(self) -> dict:
        """The value stored as prox_centroid_vs_snapshot_price: differences and
        the interval to 2 decimals, p values to 4 significant figures."""

        def rounded(value: float | None) -> float | None:
            # + 0.0 turns a -0.0 (float noise rounded away) into 0.0
            return None if value is None else round(value, 2) + 0.0

        def four_figures(p: float | None) -> float | None:
            return None if p is None else float(f"{p:.4g}")

        return {
            "n_days": self.n_days,
            "mean_diff": rounded(self.mean_diff),
            "ci95": None if self.ci95 is None else [rounded(x) for x in self.ci95],
            "hl_estimate": rounded(self.hl_estimate),
            "wilcoxon_p": four_figures(self.wilcoxon_p),
            "tied_days": self.tied_days,
            "within_10_days": (
                None
                if self.within_10_anchor is None
                else {
                    "prox_centroid": self.within_10_anchor,
                    "snapshot_price": self.within_10_price,
                }
            ),
            "mcnemar_p": four_figures(self.mcnemar_p),
            "verdict": self.verdict,
        }


def compare_to_price(
    anchor_miss,
    price_miss,
    *,
    resamples: int = 10_000,
    seed: int = PRICE_COMPARISON_SEED,
) -> PriceComparison:
    """Test an anchor against the snapshot price over the same days (D7a).

    `anchor_miss` and `price_miss` are each day's distance in points from
    settlement of the anchor and of the snapshot price, in the same order, with
    no NaN. It raises ValueError when the two differ in length or either holds
    a NaN, so that a day the caller meant to drop cannot slip into the figures.
    The figures, all on unrounded values:

    - the mean of each miss, and of d = anchor miss - price miss, with a 95%
      percentile bootstrap interval of that mean (`resamples` resamples of the
      days, from `seed`; the days are taken as independent);
    - the Hodges-Lehmann estimate of d: the median of its Walsh averages, the
      mean of each pair of days (a day with itself too). It points the way the
      signed-rank test leans;
    - the two-sided Wilcoxon signed-rank p of d, which drops the days with
      d = 0, and how many days those are;
    - the days each is within 10 pts, and the exact McNemar p over the days
      where only one of them is (a two-sided binomial test at 0.5). With no such
      day the test is not called, since binomtest(0, 0) raises.

    The verdict: no_better when the Wilcoxon p is 0.05 or more; otherwise beats
    when the estimate and the interval's upper end are both below 0, worse when
    both the estimate and the interval's lower end are above 0, and mixed when
    the interval does not agree with the test. untested, with neither test
    called, for fewer than 2 days or when every d is 0.
    """
    anchor = np.asarray(anchor_miss, dtype=float)
    price = np.asarray(price_miss, dtype=float)
    n = len(anchor)
    if len(price) != n:
        raise ValueError(
            f"compare_to_price: {n} anchor misses but {len(price)} price misses"
        )
    if np.isnan(anchor).any() or np.isnan(price).any():
        raise ValueError("compare_to_price: a miss is NaN; drop that day first")
    if n == 0:
        return PriceComparison(n_days=0)

    diff = anchor - price
    days = np.random.default_rng(seed).integers(0, n, size=(resamples, n))
    low, high = (float(q) for q in np.percentile(diff[days].mean(axis=1), [2.5, 97.5]))
    first, second = np.triu_indices(n)
    near_anchor, near_price = anchor <= 10, price <= 10
    tied = int((diff == 0).sum())
    figures = {
        "n_days": n,
        "mean_anchor": float(anchor.mean()),
        "mean_price": float(price.mean()),
        "mean_diff": float(diff.mean()),
        "ci95": (low, high),
        "hl_estimate": float(np.median((diff[first] + diff[second]) / 2)),
        "tied_days": tied,
        "within_10_anchor": int(near_anchor.sum()),
        "within_10_price": int(near_price.sum()),
    }
    if n < 2 or tied == n:
        return PriceComparison(
            **figures, wilcoxon_p=None, mcnemar_p=None, verdict="untested"
        )

    p = float(wilcoxon(diff).pvalue)
    only_anchor = int((near_anchor & ~near_price).sum())
    only_price = int((~near_anchor & near_price).sum())
    discordant = only_anchor + only_price
    mcnemar_p = (
        float(binomtest(only_anchor, discordant, 0.5).pvalue) if discordant else None
    )
    hl = figures["hl_estimate"]
    if p >= 0.05:
        verdict = "no_better"
    elif hl < 0 and high < 0:
        verdict = "beats"
    elif hl > 0 and low > 0:
        verdict = "worse"
    else:
        verdict = "mixed"
    return PriceComparison(
        **figures, wilcoxon_p=p, mcnemar_p=mcnemar_p, verdict=verdict
    )


def _days(n: int) -> str:
    return f"{n} day" if n == 1 else f"{n} days"


def _signed(value: float, digits: int = 2) -> str:
    """`value` to `digits` decimals with its sign, as the stored findings round it:
    float noise too small to show prints +0.00 (or +0.0), never -0.00. `float()`
    first: a numpy float rounds by scale-and-rint, which near a decimal tie
    disagrees with the format this replaced (0.35 to 0.4, not 0.3)."""
    return f"{round(float(value), digits) + 0.0:+.{digits}f}"


def _verdict_sentence(comparison: PriceComparison, subject: str, price: str) -> str:
    """What `comparison` found for `subject` against `price`: a sentence with no
    full stop, giving both means, the days, the Wilcoxon p and the verdict (with
    no day, only the verdict: there are no means)."""
    c = comparison
    if c.verdict == "untested":
        if c.n_days == 0:
            reason = "there is no day with both readings"
            shown = "verdict untested"
        else:
            if c.n_days == 1:
                reason = "1 day is too few"
            else:
                reason = (
                    "the two miss by the same distance on every one of the "
                    f"{c.n_days} days"
                )
            shown = (
                f"{c.mean_anchor:.1f} vs {c.mean_price:.1f} pts avg over "
                f"{_days(c.n_days)}, Wilcoxon p not tested, verdict untested"
            )
        return f"{subject} could not be compared with {price}: {reason} ({shown})"
    figures = (
        f"{c.mean_anchor:.1f} vs {c.mean_price:.1f} pts avg over {_days(c.n_days)}, "
        f"Wilcoxon p = {c.wilcoxon_p:.4g}, verdict {c.verdict}"
    )
    if c.verdict == "beats":
        return f"{subject} beats {price} ({figures})"
    if c.verdict == "worse":
        return f"{subject} misses by more than {price} ({figures})"
    if c.verdict == "no_better":
        return f"{subject} did no better than {price} ({figures})"
    # mixed: the signed-rank test leans one way and the average gap does not follow.
    # The Hodges-Lehmann estimate is the typical day's difference, not a count of
    # days: the lean is read from it as printed, so that +0.00 is "level".
    hl = round(c.hl_estimate, 2)
    if hl < 0:
        lean = f"typically closer than {price}"
    elif hl > 0:
        lean = f"typically farther than {price}"
    else:
        lean = f"level with {price} on the typical day"
    low, high = c.ci95
    return (
        f"{subject} was {lean} (Hodges-Lehmann {_signed(hl)} pts), "
        f"but its average gap, {_signed(c.mean_diff)} pts "
        f"(95% interval {_signed(low)} to {_signed(high)}), "
        f"does not back that up ({figures})"
    )


def _prox_finding(price_comparison: PriceComparison) -> str:
    """What the stored comparison found for the 0 DTE prox-centroid (D7d)."""
    return (
        _verdict_sentence(
            price_comparison, "The 0 DTE prox-centroid", "the 2:30 PM CT price"
        )
        + "."
    )


def _prox_anchor_line(price_comparison: PriceComparison, if_beats: str) -> str:
    """The line of a takeaway that names the 0 DTE prox-centroid as the BWB
    anchor: `if_beats` when it beat the 2:30 PM CT price, else what the stored
    comparison found."""
    if price_comparison.verdict == "beats":
        return if_beats
    return _prox_finding(price_comparison)


def _print_price_comparison(anchor: str, c: PriceComparison) -> None:
    """Section 4's block under its Best line: `anchor`, the Best predictor,
    against the snapshot price over the same days (D7a)."""
    if c.n_days == 0:
        return
    low, high = c.ci95
    print(
        f"\n  Against the snapshot price over the same {_days(c.n_days)} "
        f"(difference = {anchor} miss minus price miss, in pts):"
    )
    print(
        f"    Avg miss: {anchor} {c.mean_anchor:.1f}, snapshot price {c.mean_price:.1f}"
    )
    print(
        f"    Mean difference {_signed(c.mean_diff)}, "
        f"95% bootstrap interval {_signed(low)} to {_signed(high)}"
    )
    print(f"    Hodges-Lehmann difference {_signed(c.hl_estimate)}")
    if c.wilcoxon_p is None:
        why = "fewer than 2 days" if c.n_days < 2 else "no day differs"
        print(f"    Wilcoxon signed-rank: not run ({why})")
    else:
        print(
            f"    Wilcoxon signed-rank p = {c.wilcoxon_p:.4g}; "
            f"days with no difference (dropped by the test): {c.tied_days}"
        )
    print(
        f"    Within ±10 pts: {anchor} on {_days(c.within_10_anchor)}, "
        f"snapshot price on {_days(c.within_10_price)}"
    )
    if c.verdict == "untested":
        print("    McNemar: not run")
    elif c.mcnemar_p is None:
        print(
            "    McNemar: no discordant days "
            "(the two were within ±10 pts on exactly the same days)"
        )
    else:
        print(
            f"    McNemar p = {c.mcnemar_p:.4g} "
            "(exact, over the days where only one was within ±10 pts)"
        )


def _distance_summary(dists: list[float]) -> dict:
    """A method's stored accuracy over its days' distances to settlement."""
    arr = np.array(dists)
    return {
        "avg_distance": round(float(arr.mean()), 1),
        "median_distance": round(float(np.median(arr)), 1),
        "within_10": round(float((arr <= 10).mean()), 3),
        "within_20": round(float((arr <= 20).mean()), 3),
        "n_days": len(dists),
    }


def compute_pin_findings(
    df: pd.DataFrame,
) -> tuple[dict[str, dict], dict | None, PriceComparison]:
    """What main stores in the pin_analysis findings, at the 2:30 PM CT snapshot.

    Returns pin_accuracy_by_method, snapshot_price_baseline and the comparison
    behind prox_centroid_vs_snapshot_price. main computes them before section 1
    prints, so that the key findings and sections 7 and 8 can follow the
    comparison's verdict (D7d).

    A day counts when it has a 2:30 PM CT snapshot (no 2:00 PM CT fallback, as
    section 4 has) and a non-empty gamma profile. The SPXW 0DTE open-interest
    predictors join the gamma methods on those days, each on the days it has a
    value for; one with no day is left out. The baseline, the distance from the
    snapshot price to settlement, and the comparison of the prox centroid with
    it leave out a day whose price is NaN: when there is one, the run prints how
    many. With no day with a price the baseline is None.
    """
    predictor_methods = {
        "peak_gamma": "peak_gamma_strike",
        "pos_peak": "pos_peak_strike",
        "pos_centroid": "pos_centroid",
        "prox_centroid": "prox_centroid",
        "charm_centroid": "charm_centroid",
        "gamma_centroid": "gamma_centroid",
    }
    method_dists: dict[str, list[float]] = {k: [] for k in predictor_methods}
    price_dists: list[float] = []
    prox_on_price_days: list[float] = []
    for date in sorted(df["date"].unique()):
        day_data = df[df["date"] == date]
        settlement = float(day_data["settlement"].iloc[0])
        snapshot = find_nearest_snapshot(day_data, "14:30")
        if snapshot is None:
            continue
        profile = compute_gamma_profile(snapshot)
        if not profile:
            continue
        for method_name, key in predictor_methods.items():
            method_dists[method_name].append(abs(settlement - profile[key]))
        for method_name, strike in spxw_oi_predictions(
            _cached_oi(date), snapshot
        ).items():
            if not np.isnan(strike):
                method_dists.setdefault(method_name, []).append(
                    abs(settlement - strike)
                )
        price_miss = abs(settlement - profile["price"])
        if not np.isnan(price_miss):
            price_dists.append(price_miss)
            prox_on_price_days.append(abs(settlement - profile["prox_centroid"]))

    n_profiles = len(method_dists["prox_centroid"])
    if n_profiles > len(price_dists):
        print(
            f"  {n_profiles - len(price_dists)} of {n_profiles} days with a "
            "2:30 PM CT gamma profile have no snapshot price: left out of "
            "snapshot_price_baseline and prox_centroid_vs_snapshot_price"
        )
    return (
        {
            name: _distance_summary(dists)
            for name, dists in method_dists.items()
            if dists
        },
        _distance_summary(price_dists) if price_dists else None,
        compare_to_price(prox_on_price_days, price_dists),
    )


# ── Main Analysis ────────────────────────────────────────────


def analyze_settlement_gravity(df: pd.DataFrame) -> None:
    """Core analysis: does settlement gravitate toward gamma concentration?"""
    section("1. SETTLEMENT vs GAMMA PREDICTORS")
    print("  Comparing positive gamma peak, negative gamma peak, and centroids\n")
    print("  Positive gamma = MM pinning force (mean-reversion hedging)")
    print("  Negative gamma = MM acceleration force (pushes price away)\n")

    dates = sorted(df["date"].unique())
    n_days = len(dates)
    print(f"  Analyzing {n_days} trading days with 0DTE strike data + outcomes\n")

    for cp_name, cp_time in CHECKPOINTS.items():
        subsection(f"{cp_name}")

        rows = []
        for date in dates:
            day_data = df[df["date"] == date]
            settlement = float(day_data["settlement"].iloc[0])

            snapshot = find_nearest_snapshot(day_data, cp_time)
            if snapshot is None:
                continue

            profile = compute_gamma_profile(snapshot)
            if not profile:
                continue

            rows.append(
                {
                    "date": date,
                    "settlement": settlement,
                    "pos_peak_dist": abs(settlement - profile["pos_peak_strike"]),
                    "neg_peak_dist": abs(settlement - profile["neg_peak_strike"]),
                    "abs_peak_dist": abs(settlement - profile["peak_gamma_strike"]),
                    "centroid_dist": abs(settlement - profile["gamma_centroid"]),
                    "pos_centroid_dist": abs(settlement - profile["pos_centroid"]),
                    "prox_centroid_dist": abs(settlement - profile["prox_centroid"]),
                    "charm_centroid_dist": abs(settlement - profile["charm_centroid"]),
                }
            )

        if not rows:
            print("  No data available at this checkpoint")
            continue

        dists = pd.DataFrame(rows)
        print(f"  n = {len(dists)} days\n")

        print(
            f"  {'Predictor':<22s} {'Avg':>7s} {'Med':>7s} "
            f"{'±10':>5s} {'±20':>5s} {'±30':>5s}"
        )
        print(f"  {'─' * 22} {'─' * 7} {'─' * 7} {'─' * 5} {'─' * 5} {'─' * 5}")

        best_name = ""
        best_avg = float("inf")

        for name, col in GRAVITY_PREDICTORS:
            vals = dists[col]
            avg = vals.mean()
            med = vals.median()
            w10 = (vals <= 10).mean()
            w20 = (vals <= 20).mean()
            w30 = (vals <= 30).mean()
            if avg < best_avg:
                best_avg = avg
                best_name = name
            print(
                f"  {name:<22s} {avg:>6.1f} {med:>6.1f} "
                f"{w10:>4.0%} {w20:>4.0%} {w30:>4.0%}"
            )

        print(f"\n  Best: {best_name} ({best_avg:.1f} pts avg)")


def analyze_time_improvement(df: pd.DataFrame) -> None:
    """Does the gamma magnet become more predictive closer to expiration?"""
    section("2. TIME HORIZON: DOES ACCURACY IMPROVE NEAR CLOSE?")
    print("  Comparing gamma-to-settlement distance across time horizons\n")

    dates = sorted(df["date"].unique())

    results = {}
    by_day: dict[str, dict] = {}  # checkpoint -> {date: distance}
    for cp_name, cp_time in CHECKPOINTS.items():
        by_day[cp_name] = {}
        for date in dates:
            day_data = df[df["date"] == date]
            settlement = day_data["settlement"].iloc[0]
            snapshot = find_nearest_snapshot(day_data, cp_time)
            if snapshot is None:
                continue
            profile = compute_gamma_profile(snapshot)
            if not profile:
                continue
            by_day[cp_name][date] = abs(settlement - profile["peak_gamma_strike"])

        dists = list(by_day[cp_name].values())
        if dists:
            results[cp_name] = {
                "avg": np.mean(dists),
                "median": np.median(dists),
                "within_10": sum(1 for d in dists if d <= 10) / len(dists),
                "within_20": sum(1 for d in dists if d <= 20) / len(dists),
                "n": len(dists),
            }

    if not results:
        print("  No data available")
        return

    print(
        f"  {'Checkpoint':<25s} {'Avg Dist':>9s} {'Med Dist':>9s} "
        f"{'±10 pts':>8s} {'±20 pts':>8s} {'n':>4s}"
    )
    print(f"  {'─' * 25} {'─' * 9} {'─' * 9} {'─' * 8} {'─' * 8} {'─' * 4}")

    for cp_name, r in results.items():
        print(
            f"  {cp_name:<25s} {r['avg']:>8.1f} {r['median']:>8.1f} "
            f"{r['within_10']:>7.0%} {r['within_20']:>7.0%} {r['n']:>4d}"
        )

    # Does accuracy improve from T-4hr to T-30min, the last checkpoint before
    # the close? Both averages are taken over the days that have both
    # readings, so they cover the same days.
    first, last = "T-4hr (11:00 AM CT)", "T-30min (2:30 PM CT)"
    shared = sorted(by_day[first].keys() & by_day[last].keys())
    if not shared:
        takeaway("No day has both a T-4hr and a T-30min reading")
        return
    first_avg = np.mean([by_day[first][date] for date in shared])
    last_avg = np.mean([by_day[last][date] for date in shared])
    over = f"\n            over the days with both readings (n={len(shared)}).\n"
    if last_avg < first_avg:
        takeaway(
            f"Gamma magnet improves by {first_avg - last_avg:.1f} pts from "
            f"{first} to {last},{over}"
            "            The closer to expiration, the more predictive "
            "peak gamma is for settlement."
        )
    else:
        takeaway(
            f"Gamma magnet does NOT improve from {first} to {last},{over}"
            "            Peak gamma may not be a reliable settlement "
            "predictor in this dataset."
        )


def analyze_directional_bias(df: pd.DataFrame) -> None:
    """Does gamma asymmetry predict whether settlement is above/below open?"""
    section("3. GAMMA ASYMMETRY vs SETTLEMENT DIRECTION")
    print("  Does more positive gamma above ATM predict upward settlement?\n")

    dates = sorted(df["date"].unique())
    rows = []

    for date in dates:
        day_data = df[df["date"] == date]
        settlement = float(day_data["settlement"].iloc[0])
        day_open = float(day_data["day_open"].iloc[0])

        # Use T-2hr snapshot (1 PM CT) — before close but
        # after enough intraday data accumulates
        snapshot = find_nearest_snapshot(day_data, DIRECTION_CHECKPOINT)
        if snapshot is None:
            continue
        profile = compute_gamma_profile(snapshot)
        if not profile:
            continue

        settled_up = settlement > day_open
        more_gamma_above = profile["pos_gamma_above"] > profile["pos_gamma_below"]

        rows.append(
            {
                "date": date,
                "settled_up": settled_up,
                "more_gamma_above": more_gamma_above,
                "gamma_above": profile["pos_gamma_above"],
                "gamma_below": profile["pos_gamma_below"],
                "settlement_vs_open": settlement - day_open,
            }
        )

    if not rows:
        print("  No data available")
        return

    results = pd.DataFrame(rows)
    n = len(results)

    # Does gamma asymmetry predict direction?
    correct = (results["more_gamma_above"] == results["settled_up"]).sum()
    print(
        f"  Gamma asymmetry predicts settlement direction: "
        f"{correct}/{n} ({correct / n:.0%})"
    )

    # Break down
    above_heavy = results[results["more_gamma_above"]]
    below_heavy = results[~results["more_gamma_above"]]

    if len(above_heavy) > 0:
        up_pct = above_heavy["settled_up"].mean()
        print(
            f"  When more gamma ABOVE ATM (n={len(above_heavy)}): "
            f"settled UP {up_pct:.0%}"
        )
    if len(below_heavy) > 0:
        up_pct = below_heavy["settled_up"].mean()
        print(
            f"  When more gamma BELOW ATM (n={len(below_heavy)}): "
            f"settled UP {up_pct:.0%}"
        )

    if correct / n > 0.55:
        takeaway(
            "Gamma asymmetry has directional predictive power.\n"
            "            Place BWB sweet spot biased toward the side "
            "with MORE positive gamma."
        )
    elif correct / n < 0.45:
        takeaway(
            "Gamma asymmetry is an ANTI-SIGNAL for direction.\n"
            "            Settlement tends to move AWAY from the gamma-heavy "
            "side — possibly because MM hedging creates resistance."
        )
    else:
        takeaway(
            "Gamma asymmetry is not directionally predictive.\n"
            "            Use peak gamma strike for BWB center placement,\n"
            "            not for directional bias."
        )


#: Section 4's predictors in print order: the label and the column of the
#: results frame that holds each one's distance to settlement.
_PREDICTORS = [
    ("Pos γ Peak (pin)", "pp_dist"),
    ("Neg γ Peak (repel)", "np_dist"),
    ("Abs γ Peak", "pg_dist"),
    ("All-γ Centroid", "gc_dist"),
    ("Pos-γ Centroid", "pc_dist"),
    ("Prox-wt Centroid", "prox_dist"),
    ("Charm-wt Centroid", "charm_dist"),
    ("SPXW 0DTE max pain", "spxw_max_pain_dist"),
    ("SPXW 0DTE OI pin", "spxw_oi_pin_dist"),
    ("SPXW 0DTE OI centroid", "spxw_oi_centroid_dist"),
]
#: The snapshot-price baseline: printed after the predictors. It is never a
#: candidate for "Best" or the takeaway and never in the winner counts, but its
#: days count toward the days every printed row shares, which "Best" and the
#: takeaway are taken over: while its row is printed, a day with no snapshot
#: price is not one of them.
_BASELINE = ("Snapshot price (baseline)", "snapshot_price_dist")
#: The name column of section 4's tables is as wide as the longest label, so
#: every number lines up under its heading.
_NAME_WIDTH = max(len(name) for name, _ in [*_PREDICTORS, _BASELINE])


def _print_distance_header() -> None:
    """The column headings of section 4's tables."""
    print(
        f"  {'Predictor':<{_NAME_WIDTH}s} {'Avg':>7s} {'Med':>7s} "
        f"{'±10':>5s} {'±20':>5s} {'±30':>5s} {'n':>4s}"
    )
    print(
        f"  {'─' * _NAME_WIDTH} {'─' * 7} {'─' * 7} {'─' * 5} {'─' * 5} {'─' * 5} "
        f"{'─' * 4}"
    )


def _print_distance_row(name: str, valid: pd.Series) -> None:
    """One row of section 4's tables, from a predictor's distances to
    settlement (no NaN)."""
    print(
        f"  {name:<{_NAME_WIDTH}s} {valid.mean():>6.1f} {valid.median():>6.1f} "
        f"{(valid <= 10).mean():>4.0%} {(valid <= 20).mean():>4.0%} "
        f"{(valid <= 30).mean():>4.0%} {len(valid):>4d}"
    )


def analyze_all_predictors(df: pd.DataFrame) -> None:
    """Compare the settlement predictors head to head at T-30min.

    The gamma methods, then the three SPXW 0DTE open-interest predictors, each
    on its own days, then a snapshot-price baseline: the distance from
    settlement to the price the gamma methods read. The baseline is no
    predictor, so it is never "Best", never in the winner counts and never the
    takeaway's predictor. A second table repeats the rows over the days they
    all share, the baseline's days included: while its row is printed, a day
    with no snapshot price is not shared. "Best" and the takeaway are taken
    over those shared days, so a predictor scored on fewer days is not ranked
    on days the others lack; with no shared day, the table gives way to one
    line and none is named. The winner counts stay per day. "Best" is then
    tested against the baseline over the same days, and the takeaway follows
    that verdict.
    """
    section("4. ALL PREDICTORS HEAD-TO-HEAD")
    print("  Pin predictors at T-30min\n")

    dates = sorted(df["date"].unique())
    # Read once per analysis day, so the line below counts every day, one the
    # gamma methods skip included.
    oi_by_day = {date: _cached_oi(date) for date in dates}
    n_missing = sum(oi is None for oi in oi_by_day.values())
    print(
        f"  SPXW 0DTE cache: {n_missing} of {len(dates)} analysis days "
        "have no cache file\n"
    )
    rows = []

    for date in dates:
        day_data = df[df["date"] == date]
        settlement = float(day_data["settlement"].iloc[0])

        # T-30min gamma snapshot
        snapshot = find_nearest_snapshot(day_data, "14:30")
        if snapshot is None:
            snapshot = find_nearest_snapshot(day_data, "14:00")
        if snapshot is None:
            continue

        profile = compute_gamma_profile(snapshot)
        if not profile:
            continue

        row = {
            "date": date,
            "settlement": settlement,
            "pp_dist": abs(settlement - profile["pos_peak_strike"]),
            "np_dist": abs(settlement - profile["neg_peak_strike"]),
            "pg_dist": abs(settlement - profile["peak_gamma_strike"]),
            "gc_dist": abs(settlement - profile["gamma_centroid"]),
            "pc_dist": abs(settlement - profile["pos_centroid"]),
            "prox_dist": abs(settlement - profile["prox_centroid"]),
            "charm_dist": abs(settlement - profile["charm_centroid"]),
            "snapshot_price_dist": abs(settlement - profile["price"]),
        }
        # NaN where the day has no value; the table drops it from that row's n.
        for key, strike in spxw_oi_predictions(oi_by_day[date], snapshot).items():
            row[f"{key}_dist"] = abs(settlement - strike)
        rows.append(row)

    if not rows:
        print("  No days with strike data at T-30min.")
        return

    results = pd.DataFrame(rows)
    n = len(results)

    # Head-to-head comparison: filter to predictors that have data
    predictors = {
        name: (col, results[col])
        for name, col in _PREDICTORS
        if col in results.columns and results[col].notna().sum() > 0
    }

    if not predictors:
        print("  No predictor data available.")
        return

    # The baseline is printed after the predictors. It is never a candidate for
    # "Best" or the takeaway and never in the winner counts, but its days count
    # toward the shared days below.
    baseline_name, baseline_col = _BASELINE
    printed = dict(predictors)
    if results[baseline_col].notna().sum() > 0:
        printed[baseline_name] = (baseline_col, results[baseline_col])

    _print_distance_header()

    for name, (_col, dists) in printed.items():
        valid = dists.dropna()
        if len(valid) == 0:
            continue
        _print_distance_row(name, valid)

    # The same rows over the days every printed row has a value on
    shared = results[[col for col, _ in printed.values()]].notna().all(axis=1)
    n_shared = int(shared.sum())
    subsection(f"Days shared by every row (n={n_shared})")
    if n_shared:
        _print_distance_header()
        for name, (col, _) in printed.items():
            _print_distance_row(name, results.loc[shared, col])
    else:
        print("  No day has a value for every row.")

    # "Best" and the takeaway rank the predictors on those days alone, so one
    # scored on fewer days is not compared on days the others have no value
    # for. Strict <: a tie keeps the earlier row of _PREDICTORS. With no shared
    # day nothing is ranked.
    best_name = ""
    best_col = ""
    best_avg = float("inf")
    if n_shared:
        for name, (col, _) in predictors.items():
            avg = results.loc[shared, col].mean()
            if avg < best_avg:
                best_avg = avg
                best_name = name
                best_col = col
        print(
            f"\n  Best over the {n_shared} shared days: "
            f"{best_name} ({best_avg:.1f} pts avg)"
        )
        # Best against the snapshot price over those days. With no price on any
        # of them the baseline row is not printed and nothing is compared.
        pair = results.loc[shared, [best_col, baseline_col]].dropna()
        comparison = compare_to_price(pair[best_col], pair[baseline_col])
        _print_price_comparison(best_name, comparison)
    else:
        print("\n  Best: none (no day has a value for every row)")

    # Per-day winner count
    subsection("Which predictor won each day?")
    winner_counts = dict.fromkeys(predictors.keys(), 0)
    for _, row in results.iterrows():
        best_col = None
        best_val = float("inf")
        for name, (col, _) in predictors.items():
            val = row.get(col)
            if pd.notna(val) and val < best_val:
                best_val = val
                best_col = name
        if best_col:
            winner_counts[best_col] += 1

    for name, count in sorted(winner_counts.items(), key=lambda x: -x[1]):
        if count > 0:
            print(f"  {name:<22s}  won {count}/{n} days ({count / n:.0%})")

    if n_shared:
        lines = [
            f"{best_name} is the best predictor by avg distance over the "
            f"{n_shared} days every row shares ({best_avg:.1f} pts).",
            _verdict_sentence(comparison, best_name, "the snapshot price") + ".",
        ]
        if comparison.verdict == "beats":
            lines += [
                "Use it as the primary BWB sweet-spot anchor.",
                f"{best_name} was picked as the lowest of {len(predictors)} "
                "averages over these same days, so its p overstates the evidence.",
            ]
        elif comparison.verdict == "worse":
            lines.append("Centering on the snapshot price alone does better here.")
        elif comparison.verdict == "no_better":
            lines.append("Centering on the snapshot price alone does as well here.")
        takeaway("\n            ".join(lines))
    else:
        takeaway("No predictor can be ranked: no day has a value for every row.")


def analyze_per_day_detail(df: pd.DataFrame) -> None:
    """Show per-day detail for the most recent 10 days with a reading."""
    section("5. RECENT DAY DETAIL")
    print("  Per-day settlement attractors for the last 10 trading days with a reading")
    print("  (read at 2:30 PM CT, else 2:00 PM CT)\n")

    print(
        f"  {'Date':<12s} {'Settle':>8s} {'+γ Peak':>8s} {'Dist':>6s} "
        f"{'-γ Peak':>8s} {'Dist':>6s}"
    )
    print(f"  {'─' * 12} {'─' * 8} {'─' * 8} {'─' * 6} {'─' * 8} {'─' * 6}")

    # Newest date first. A date with no snapshot before the close, or with no
    # gamma profile, is passed over, so the table holds 10 rows whenever 10 dates
    # have a reading.
    rows = []
    for date in sorted(df["date"].unique(), reverse=True):
        if len(rows) == 10:
            break
        day_data = df[df["date"] == date]
        settlement = float(day_data["settlement"].iloc[0])

        snapshot = _snapshot_before_close(day_data)
        if snapshot is None:
            continue

        profile = compute_gamma_profile(snapshot)
        if not profile:
            continue

        pos_peak = profile["pos_peak_strike"]
        neg_peak = profile["neg_peak_strike"]
        pp_dist = abs(settlement - pos_peak)
        np_dist = abs(settlement - neg_peak)

        date_str = pd.Timestamp(date).strftime("%Y-%m-%d")
        rows.append(
            f"  {date_str:<12s} {settlement:>8.1f} {pos_peak:>8.0f} "
            f"{pp_dist:>5.1f} {neg_peak:>8.0f} {np_dist:>5.1f}"
        )

    for row in reversed(rows):  # oldest first
        print(row)


def key_findings(df: pd.DataFrame, *, price_comparison: PriceComparison) -> None:
    """Print actionable summary.

    price_comparison is the stored prox-centroid-vs-price verdict. Only a
    beats verdict tells the reader to compute the centroid; any other verdict
    prints the finding instead.
    """
    section("KEY FINDINGS — BWB PLACEMENT")

    dates = sorted(df["date"].unique())

    # Compute T-30min stats for all gamma predictors
    gc_dists = []
    prox_dists = []
    charm_dists = []
    for date in dates:
        day_data = df[df["date"] == date]
        settlement = float(day_data["settlement"].iloc[0])
        snapshot = find_nearest_snapshot(day_data, "14:30")
        if snapshot is None:
            continue
        profile = compute_gamma_profile(snapshot)
        if not profile:
            continue
        gc_dists.append(abs(settlement - profile["gamma_centroid"]))
        prox_dists.append(abs(settlement - profile["prox_centroid"]))
        charm_dists.append(abs(settlement - profile["charm_centroid"]))

    print(f"\n  PROX-WEIGHTED CENTROID (at T-30min, n={len(prox_dists)}):")
    if prox_dists:
        avg_prox = np.mean(prox_dists)
        w10_prox = sum(1 for d in prox_dists if d <= 10) / len(prox_dists)
        w20_prox = sum(1 for d in prox_dists if d <= 20) / len(prox_dists)
        print(f"    Within ±10 pts: {w10_prox:.0%}")
        print(f"    Within ±20 pts: {w20_prox:.0%}")
        print(f"    Avg distance:   {avg_prox:.1f} pts")
    else:
        print("    No data at T-30min checkpoint")

    print(f"\n  CHARM-WEIGHTED CENTROID (at T-30min, n={len(charm_dists)}):")
    if charm_dists:
        charm_avg = np.mean(charm_dists)
        w10_charm = sum(1 for d in charm_dists if d <= 10) / len(charm_dists)
        w20_charm = sum(1 for d in charm_dists if d <= 20) / len(charm_dists)
        print(f"    Within ±10 pts: {w10_charm:.0%}")
        print(f"    Within ±20 pts: {w20_charm:.0%}")
        print(f"    Avg distance:   {charm_avg:.1f} pts")
    else:
        print("    No data at T-30min checkpoint")

    print(f"\n  ALL-GAMMA CENTROID (at T-30min, n={len(gc_dists)}):")
    if gc_dists:
        avg_gc = np.mean(gc_dists)
        w10_gc = sum(1 for d in gc_dists if d <= 10) / len(gc_dists)
        w20_gc = sum(1 for d in gc_dists if d <= 20) / len(gc_dists)
        print(f"    Within ±10 pts: {w10_gc:.0%}")
        print(f"    Within ±20 pts: {w20_gc:.0%}")
        print(f"    Avg distance:   {avg_gc:.1f} pts")

    # Recommendation
    print("\n  RECOMMENDATION:")
    if prox_dists:
        prox_avg = np.mean(prox_dists)
        charm_avg = np.mean(charm_dists) if charm_dists else float("inf")
        gc_avg = np.mean(gc_dists) if gc_dists else float("inf")

        candidates = [
            ("Prox-weighted centroid", prox_avg),
            ("Charm-weighted centroid", charm_avg),
            ("All-gamma centroid", gc_avg),
        ]

        best_name, best_val = min(candidates, key=lambda x: x[1])
        print(f"  Best BWB anchor: {best_name} ({best_val:.1f} pts avg)")
        if price_comparison.verdict == "beats":
            print("  Compute the proximity-weighted gamma centroid at 2:30 PM CT:")
            print("    weight = |gamma| / distance_from_price²")
            print("    centroid = sum(strike * weight) / sum(weight)")
        else:
            print(f"  {_prox_finding(price_comparison)}")
    else:
        print(
            "  Insufficient data. Accumulate more trading days with "
            "dense intraday strike coverage."
        )


def analyze_dte_comparison(strike_data: StrikeDataByMode) -> None:
    """Compare 0 DTE, 1 DTE, and combined gamma as settlement predictors."""
    section("6. 0 DTE vs 1 DTE vs COMBINED GAMMA")
    print("  Does 1 DTE gamma predict settlement better than 0 DTE?\n")

    # Load all three datasets (main has read 0 DTE already)
    datasets: dict[str, pd.DataFrame] = {}
    for mode, _label in DTE_COMPARISON_MODES:
        print(f"  Loading {mode} strike data ...")
        loaded = strike_data.get(mode)
        d = loaded.rows
        n = d["date"].nunique() if len(d) > 0 else 0
        print(f"    {loaded.n_source_rows:,} rows across {n} days")
        datasets[mode] = d

    # Check 1 DTE data availability
    if len(datasets["1dte"]) == 0:
        print("\n  No 1 DTE data yet — skipping comparison.")
        print("  Once strike_exposures has rows with expiry > date,")
        print("  re-run this script to see the comparison.")
        return

    n_1dte = datasets["1dte"]["date"].nunique()
    if n_1dte < 3:
        print(f"\n  Only {n_1dte} days with 1 DTE data — need at least 3.")
        print("  Accumulate more data, then re-run.")
        return

    # The three modes are ranked on one set of days (shared_dte_days), and a
    # day any mode cannot score is left out of all three.
    days, left_out = shared_dte_days(datasets["0dte"], datasets["1dte"])
    print(f"\n  {left_out_line(left_out)}")

    mode_keys = [mode for mode, _label in DTE_COMPARISON_MODES]
    header_modes = [label for _mode, label in DTE_COMPARISON_MODES]
    combined = datasets["combined"]
    scored: list[tuple[float, dict[str, dict]]] = []  # (settlement, profiles)
    for day in days:
        # The combined cut always keeps a timestamp within reach of 2:30 or
        # 2:00 PM CT (the day's 0 DTE snapshot is one), so this never returns
        # None. The one it finds may be a 1 DTE-only timestamp.
        snap_combined = _snapshot_before_close(combined[combined["date"] == day.date])
        profiles = {
            "0dte": compute_gamma_profile(day.snap_0dte),
            "1dte": compute_gamma_profile(day.snap_1dte),
            "combined": compute_gamma_profile(snap_combined),
        }
        if all(profiles.values()):
            scored.append((day.settlement, profiles))

    if len(scored) < 3:
        print(f"  Only {len(scored)} common dates across all 3 modes")
        print("  — need at least 3. Accumulate more data, then re-run.")
        return

    print(f"  {len(scored)} common dates for comparison\n")

    predictor_defs = DTE_COMPARISON_PREDICTORS

    # Collect distances: {mode: {predictor_name: [dists]}}
    mode_results: dict[str, dict[str, list[float]]] = {
        mode: {name: [] for name, _ in predictor_defs} for mode in mode_keys
    }
    # Each day's winner by prox-centroid; the earlier mode wins a tie
    day_winners: list[str] = []

    for settlement, profiles in scored:
        for mode in mode_keys:
            for name, key in predictor_defs:
                mode_results[mode][name].append(abs(settlement - profiles[mode][key]))
        prox_dists = {
            mode: abs(settlement - profiles[mode]["prox_centroid"])
            for mode in mode_keys
        }
        day_winners.append(min(prox_dists, key=prox_dists.get))

    # ── Comparison table ──
    subsection("Comparison: Avg distance to settlement (2:30 PM CT, else 2:00 PM CT)")

    for pred_name, _ in predictor_defs:
        print(f"\n  {pred_name}:")
        print(
            f"  {'DTE Mode':<12s} {'Avg':>7s} {'Med':>7s} "
            f"{'+-10':>5s} {'+-20':>5s} {'n':>4s}"
        )
        print(
            f"  {'---' * 4:<12s} {'---':>7s} {'---':>7s} "
            f"{'---':>5s} {'---':>5s} {'---':>4s}"
        )

        best_mode_name = ""
        best_avg = float("inf")

        for mode_key, mode_label in zip(mode_keys, header_modes):
            vals = np.array(mode_results[mode_key][pred_name])
            avg = vals.mean()
            med = float(np.median(vals))
            w10 = (vals <= 10).mean()
            w20 = (vals <= 20).mean()
            n = len(vals)
            if avg < best_avg:
                best_avg = avg
                best_mode_name = mode_label
            print(
                f"  {mode_label:<12s} {avg:>6.1f} {med:>6.1f} "
                f"{w10:>4.0%} {w20:>4.0%} {n:>4d}"
            )

        print(f"  Best: {best_mode_name} ({best_avg:.1f} pts avg)")

    # ── Per-day winner breakdown ──
    subsection("Per-day winner (prox-weighted centroid)")

    total = len(day_winners)
    for mode_key, mode_label in zip(mode_keys, header_modes):
        count = day_winners.count(mode_key)
        print(f"  {mode_label:<12s}  won {count}/{total} days ({count / total:.0%})")

    # ── Takeaway ──
    # Rank the modes by prox-centroid avg; sorted keeps the earlier of a tie
    ranked = sorted(
        (
            (mode_label, np.mean(mode_results[mode_key]["Prox-wt centroid"]))
            for mode_key, mode_label in zip(mode_keys, header_modes)
        ),
        key=lambda x: x[1],
    )
    (best_label, best_val), (second_label, second_val) = ranked[:2]
    takeaway(
        f"{best_label} gamma is the best settlement predictor "
        f"by prox-centroid ({best_val:.1f} pts avg, "
        f"{second_val - best_val:.1f} pts better than {second_label}).\n"
        "            If 1 DTE wins, consider using tomorrow's "
        "gamma profile for BWB placement."
    )


def load_regime_context() -> pd.DataFrame:
    """Load the VIX and regime context of each day from training_features.

    The result only decorates the days of the 0 DTE and 1 DTE strike data, and
    has a row for every training_features day. The market context (VIX, gamma,
    regime) is given only on a day at 80% completeness or more that has a VIX,
    like every other reader; any other day has it NULL (NaN, and the regime
    "unknown", downstream), so it keeps its place in the winner count without
    those values. `is_friday` and `is_opex` are calendar facts, not features of
    unknown time of day, so they come from every day, whatever its completeness.
    """
    env = load_env()
    database_url = env.get("DATABASE_URL", "")
    engine = make_engine(database_url)
    try:
        tf = pd.read_sql_query(
            text("""
            WITH days AS (
                SELECT date, vix, vix1d, agg_net_gamma, gamma_asymmetry,
                       dte0_net_charm, regime_zone, is_friday, is_opex,
                       gex_oi_t1, gex_oi_t2,
                       (vix IS NOT NULL
                        AND feature_completeness >= :min_completeness)
                           AS has_context
                FROM training_features
            )
            SELECT date,
                   CASE WHEN has_context THEN vix END AS vix,
                   CASE WHEN has_context THEN vix1d END AS vix1d,
                   CASE WHEN has_context THEN agg_net_gamma END
                       AS agg_net_gamma,
                   CASE WHEN has_context THEN gamma_asymmetry END
                       AS gamma_asymmetry,
                   CASE WHEN has_context THEN dte0_net_charm END
                       AS dte0_net_charm,
                   CASE WHEN has_context THEN regime_zone END AS regime_zone,
                   is_friday, is_opex,
                   CASE WHEN has_context THEN gex_oi_t1 END AS gex_oi_t1,
                   CASE WHEN has_context THEN gex_oi_t2 END AS gex_oi_t2
            FROM days
            ORDER BY date
        """),
            engine,
            params={"min_completeness": MIN_FEATURE_COMPLETENESS},
        )
    finally:
        engine.dispose()
    tf["date"] = pd.to_datetime(tf["date"])
    return tf


def _regime_median_text(median: float) -> str:
    """A median in section 7's regime table: 4 significant digits, and an
    exponent from a million up. Below 0.0001, where 4 significant digits would
    turn to an exponent, it prints to 4 places, so float noise around zero
    reads 0.0000, not 1.388e-17."""
    if abs(median) >= 1e6:
        return f"{median:.2e}"
    if abs(median) < 1e-4:
        text = f"{median:.4f}"
        return "0.0000" if text == "-0.0000" else text
    return f"{median:.4g}"


def analyze_dte_regime(
    strike_data: StrikeDataByMode, *, price_comparison: PriceComparison
) -> None:
    """What distinguishes days when 1 DTE gamma wins from 0 DTE wins?

    price_comparison is the stored prox-centroid-vs-price verdict: it decides
    whether the "Stick with 0 DTE prox-centroid" lines keep their wording.
    """
    section("7. REGIME ANALYSIS: WHEN DOES 1 DTE WIN?")
    print("  Identifying features that predict which gamma profile to trust\n")

    df_0dte = strike_data.get("0dte").rows
    df_1dte = strike_data.get("1dte").rows

    if len(df_1dte) == 0 or df_1dte["date"].nunique() < 3:
        print("  Insufficient 1 DTE data — skipping regime analysis.")
        return

    # Load training_features for VIX and regime context
    tf = load_regime_context()
    tf_dates = set(tf["date"].values)

    # The days sections 6 to 8 share, each read before the close
    days, left_out = shared_dte_days(df_0dte, df_1dte)
    print(f"  {left_out_line(left_out)}")

    if len(days) < 5:
        print(f"  Only {len(days)} common dates — need at least 5.")
        return

    # Label each day and compute features
    rows = []
    for day in days:
        date, settlement = day.date, day.settlement
        snap_0, snap_1 = day.snap_0dte, day.snap_1dte

        prof_0 = compute_gamma_profile(snap_0)
        prof_1 = compute_gamma_profile(snap_1)
        if not prof_0 or not prof_1:
            continue

        # Settlement distances
        dist_0 = abs(settlement - prof_0["prox_centroid"])
        dist_1 = abs(settlement - prof_1["prox_centroid"])
        winner = "1dte" if dist_1 < dist_0 else "0dte"

        # ── Feature extraction ──

        # 1. Gamma concentration: what fraction of total |gamma| is in top 3
        def gamma_concentration(snap: pd.DataFrame) -> float:
            s = snap.copy()
            s["call_gamma_oi"] = pd.to_numeric(s["call_gamma_oi"], errors="coerce")
            s["put_gamma_oi"] = pd.to_numeric(s["put_gamma_oi"], errors="coerce")
            s["abs_g"] = (
                s["call_gamma_oi"].fillna(0) + s["put_gamma_oi"].fillna(0)
            ).abs()
            total = s["abs_g"].sum()
            if total == 0:
                return 0.0
            top3 = s.nlargest(3, "abs_g")["abs_g"].sum()
            return float(top3 / total)

        # 2. Gamma spread: std dev of net gamma across strikes
        def gamma_spread(snap: pd.DataFrame) -> float:
            s = snap.copy()
            s["call_gamma_oi"] = pd.to_numeric(s["call_gamma_oi"], errors="coerce")
            s["put_gamma_oi"] = pd.to_numeric(s["put_gamma_oi"], errors="coerce")
            s["net_g"] = s["call_gamma_oi"].fillna(0) + s["put_gamma_oi"].fillna(0)
            return float(s["net_g"].std()) if len(s) > 1 else 0.0

        conc_0 = gamma_concentration(snap_0)
        conc_1 = gamma_concentration(snap_1)
        spread_0 = gamma_spread(snap_0)
        spread_1 = gamma_spread(snap_1)

        # 3. Peak magnitude ratio (1 DTE / 0 DTE)
        mag_0 = prof_0["peak_gamma_mag"]
        mag_1 = prof_1["peak_gamma_mag"]
        mag_ratio = mag_1 / mag_0 if mag_0 > 0 else 0.0

        # 4. Peak agreement: distance between 0 DTE and 1 DTE prox centroids
        peak_disagreement = abs(prof_0["prox_centroid"] - prof_1["prox_centroid"])

        # 5. Net gamma sign for 0 DTE (positive = pinning, negative = accel)
        net_g_0 = float(
            snap_0["call_gamma_oi"].astype(float).sum()
            + snap_0["put_gamma_oi"].astype(float).sum()
        )
        net_g_sign_0 = "positive" if net_g_0 > 0 else "negative"

        row = {
            "date": date,
            "winner": winner,
            "dist_0dte": dist_0,
            "dist_1dte": dist_1,
            "margin": abs(dist_0 - dist_1),
            "conc_0dte": conc_0,
            "conc_1dte": conc_1,
            "spread_0dte": spread_0,
            "spread_1dte": spread_1,
            "mag_ratio": mag_ratio,
            "peak_disagree": peak_disagreement,
            "net_gamma_sign": net_g_sign_0,
        }

        # Add training_features if available
        if date in tf_dates:
            tf_row = tf[tf["date"] == date].iloc[0]
            row["vix"] = float(tf_row["vix"]) if pd.notna(tf_row["vix"]) else np.nan
            row["agg_net_gamma"] = (
                float(tf_row["agg_net_gamma"])
                if pd.notna(tf_row["agg_net_gamma"])
                else np.nan
            )
            row["gamma_asymmetry"] = (
                float(tf_row["gamma_asymmetry"])
                if pd.notna(tf_row["gamma_asymmetry"])
                else np.nan
            )
            row["regime_zone"] = (
                str(tf_row["regime_zone"])
                if pd.notna(tf_row["regime_zone"])
                else "unknown"
            )
            row["is_friday"] = (
                bool(tf_row["is_friday"]) if pd.notna(tf_row["is_friday"]) else False
            )
            row["is_opex"] = (
                bool(tf_row["is_opex"]) if pd.notna(tf_row["is_opex"]) else False
            )
        else:
            row["vix"] = np.nan
            row["agg_net_gamma"] = np.nan
            row["gamma_asymmetry"] = np.nan
            row["regime_zone"] = "unknown"
            row["is_friday"] = False
            row["is_opex"] = False

        rows.append(row)

    if len(rows) < 5:
        print(f"  Only {len(rows)} days with both snapshots — need 5+.")
        return

    results = pd.DataFrame(rows)
    wins_0 = results[results["winner"] == "0dte"]
    wins_1 = results[results["winner"] == "1dte"]
    n = len(results)

    print(
        f"  {len(wins_0)} days 0 DTE won, {len(wins_1)} days 1 DTE won (out of {n})\n"
    )

    if len(wins_1) == 0:
        print("  1 DTE never won — no regime to analyze yet.")
        return

    # ── Feature comparison ──
    subsection("Feature comparison: 0 DTE wins vs 1 DTE wins")

    print(f"  {'Feature':<28s} {'0DTE wins':>11s} {'1DTE wins':>11s} {'Signal?':>8s}")
    print(f"  {'─' * 28} {'─' * 11} {'─' * 11} {'─' * 8}")

    signals = []
    for label, col, desc in REGIME_FEATURES:
        if col not in results.columns:
            continue
        v0 = wins_0[col].dropna()
        v1 = wins_1[col].dropna()
        if len(v0) < 2 or len(v1) < 2:
            print(f"  {label:<28s}  insufficient data")
            continue

        m0 = v0.median()
        m1 = v1.median()

        # Effect size: difference of medians / pooled std
        pooled = pd.concat([v0, v1])
        pooled_std = pooled.std()
        if pooled_std > 0:
            effect = abs(m1 - m0) / pooled_std
        else:
            effect = 0.0

        sig = ""
        if effect > 0.8:
            sig = "STRONG"
        elif effect > 0.5:
            sig = "moderate"
        elif effect > 0.3:
            sig = "weak"

        fmt_0 = _regime_median_text(m0)
        fmt_1 = _regime_median_text(m1)
        print(f"  {label:<28s} {fmt_0:>11s} {fmt_1:>11s} {sig:>8s}")

        if sig:
            direction = "higher" if m1 > m0 else "lower"
            signals.append((label, direction, sig, desc))

    # ── Categorical features ──
    subsection("Categorical splits")

    # Net gamma sign
    for sign in ("positive", "negative"):
        subset = results[results["net_gamma_sign"] == sign]
        if len(subset) == 0:
            continue
        w1 = (subset["winner"] == "1dte").sum()
        pct = w1 / len(subset) if len(subset) > 0 else 0
        print(f"  Net gamma {sign}: 1 DTE won {w1}/{len(subset)} ({pct:.0%})")

    # Regime zone
    print()
    for zone in sorted(results["regime_zone"].unique()):
        subset = results[results["regime_zone"] == zone]
        if len(subset) < 2:
            continue
        w1 = (subset["winner"] == "1dte").sum()
        pct = w1 / len(subset) if len(subset) > 0 else 0
        print(f"  Regime '{zone}': 1 DTE won {w1}/{len(subset)} ({pct:.0%})")

    # Friday / OPEX
    for label, col in [("Friday", "is_friday"), ("OPEX", "is_opex")]:
        yes = results[results[col] == True]  # noqa: E712
        no = results[results[col] == False]  # noqa: E712
        if len(yes) > 0:
            w1_yes = (yes["winner"] == "1dte").sum()
            pct_yes = w1_yes / len(yes)
            print(f"  {label}: 1 DTE won {w1_yes}/{len(yes)} ({pct_yes:.0%})")
        if len(no) > 0:
            w1_no = (no["winner"] == "1dte").sum()
            pct_no = w1_no / len(no)
            print(f"  Non-{label}: 1 DTE won {w1_no}/{len(no)} ({pct_no:.0%})")

    # ── Per-day detail ──
    subsection("Per-day detail")
    print(
        f"  {'Date':<12s} {'Winner':>7s} {'0DTE':>6s} {'1DTE':>6s} "
        f"{'Margin':>7s} {'Conc0':>6s} {'Conc1':>6s} "
        f"{'MagR':>6s} {'Disagr':>7s} {'VIX':>5s}"
    )
    print(
        f"  {'─' * 12} {'─' * 7} {'─' * 6} {'─' * 6} "
        f"{'─' * 7} {'─' * 6} {'─' * 6} "
        f"{'─' * 6} {'─' * 7} {'─' * 5}"
    )

    for _, r in results.iterrows():
        date_str = pd.Timestamp(r["date"]).strftime("%Y-%m-%d")
        vix_str = f"{r['vix']:.1f}" if pd.notna(r.get("vix")) else "—"
        print(
            f"  {date_str:<12s} {r['winner']:>7s} "
            f"{r['dist_0dte']:>5.1f} {r['dist_1dte']:>5.1f} "
            f"{r['margin']:>6.1f} {r['conc_0dte']:>5.1%} "
            f"{r['conc_1dte']:>5.1%} "
            f"{r['mag_ratio']:>5.2f} {r['peak_disagree']:>6.1f} "
            f"{vix_str:>5s}"
        )

    # ── Summary & decision rule ──
    subsection("Potential decision rules")

    if signals:
        print("  Detected signals:")
        for label, direction, strength, desc in signals:
            print(f"    {strength.upper()}: {label} is {direction} when 1 DTE wins")
            print(f"           ({desc})")
        print()

    # Test simple threshold rules
    best_rule = None
    best_accuracy = 0.5  # baseline = always pick 0 DTE

    # Rule 1: Low 0 DTE concentration → 1 DTE
    if "conc_0dte" in results.columns:
        for threshold in REGIME_CONC_CUTOFFS:
            pred = results["conc_0dte"].apply(
                lambda x, t=threshold: "1dte" if x < t else "0dte"
            )
            acc = (pred == results["winner"]).mean()
            if acc > best_accuracy:
                best_accuracy = acc
                best_rule = (
                    f"If 0 DTE concentration < {threshold:.0%}, use 1 DTE",
                    acc,
                )

    # Rule 2: High magnitude ratio → 1 DTE
    if "mag_ratio" in results.columns:
        for threshold in REGIME_MAG_RATIO_CUTOFFS:
            pred = results["mag_ratio"].apply(
                lambda x, t=threshold: "1dte" if x > t else "0dte"
            )
            acc = (pred == results["winner"]).mean()
            if acc > best_accuracy:
                best_accuracy = acc
                best_rule = (
                    f"If 1DTE/0DTE peak ratio > {threshold:.1f}, use 1 DTE",
                    acc,
                )

    # Rule 3: High peak disagreement → 1 DTE
    if "peak_disagree" in results.columns:
        for threshold in REGIME_DISAGREE_CUTOFFS:
            pred = results["peak_disagree"].apply(
                lambda x, t=threshold: "1dte" if x > t else "0dte"
            )
            acc = (pred == results["winner"]).mean()
            if acc > best_accuracy:
                best_accuracy = acc
                best_rule = (
                    f"If peak disagreement > {threshold} pts, use 1 DTE",
                    acc,
                )

    # Rule 4: Negative net gamma → 1 DTE
    if "net_gamma_sign" in results.columns:
        pred = results["net_gamma_sign"].apply(
            lambda x: "1dte" if x == "negative" else "0dte"
        )
        acc = (pred == results["winner"]).mean()
        if acc > best_accuracy:
            best_accuracy = acc
            best_rule = (
                "If net gamma is negative, use 1 DTE",
                acc,
            )

    baseline_acc = (results["winner"] == "0dte").mean()
    print(f"  Baseline (always use 0 DTE): {baseline_acc:.0%} accuracy")

    if best_rule:
        rule_text, rule_acc = best_rule
        lift = rule_acc - baseline_acc
        print(f"  Best rule: {rule_text}")
        print(f"  Accuracy:  {rule_acc:.0%} (+{lift:.0%} over baseline)")

        if lift > 0.10:
            takeaway(
                f"'{rule_text}' improves accuracy by {lift:.0%}.\n"
                "            When this condition is met, anchor BWB "
                "to the 1 DTE prox-centroid instead."
            )
        elif lift > 0.0:
            takeaway(
                f"Best rule adds {lift:.0%} — marginal improvement.\n"
                "            Accumulate more data before relying on "
                "this rule for live trading."
            )
        else:
            takeaway(
                "No simple rule beats always using 0 DTE.\n"
                + "            "
                + _prox_anchor_line(
                    price_comparison,
                    "Stick with 0 DTE prox-centroid as the primary BWB anchor.",
                )
            )
    else:
        takeaway(
            "No decision rule found that beats baseline.\n"
            + "            "
            + _prox_anchor_line(
                price_comparison, "Stick with 0 DTE prox-centroid for now."
            )
        )

    # ── Cross-validated sklearn decision tree ──
    _sklearn_regime_model(results, baseline_acc, price_comparison=price_comparison)


def _sklearn_regime_model(
    results: pd.DataFrame,
    baseline_acc: float,
    *,
    price_comparison: PriceComparison,
) -> None:
    """
    Train a DecisionTreeClassifier (depth=1) with TimeSeriesSplit
    cross-validation to predict which DTE gamma profile wins.

    This provides out-of-sample accuracy estimates, unlike the manual
    threshold rules above which evaluate on the same data they're fit on.
    """
    subsection("Cross-validated decision tree (out-of-sample)")

    feature_cols = [c for c in REGIME_TREE_COLUMNS if c in results.columns]

    if len(feature_cols) < 2:
        print("  Insufficient features for sklearn model — skipping.")
        return

    X = results[feature_cols].copy()
    le = LabelEncoder()
    y = le.fit_transform(results["winner"])  # 0dte=0, 1dte=1

    n_samples = len(X)
    if n_samples < 10:
        print(f"  Only {n_samples} samples — need 10+ for cross-validation.")
        return

    n_splits = min(3, n_samples // 3)
    if n_splits < 2:
        print("  Too few samples for TimeSeriesSplit — skipping.")
        return

    pipe = make_pipeline(
        SimpleImputer(strategy="median"),
        StandardScaler(),
        DecisionTreeClassifier(
            max_depth=1,
            random_state=REGIME_TREE_SEED,
            class_weight="balanced",
        ),
        memory=None,
    )

    tscv = TimeSeriesSplit(n_splits=n_splits)
    scores = cross_val_score(pipe, X, y, cv=tscv, scoring="accuracy")

    cv_mean = scores.mean()
    cv_std = scores.std()
    print(f"  Features: {', '.join(feature_cols)}")
    print(f"  TimeSeriesSplit folds: {n_splits}")
    print(f"  CV accuracy: {cv_mean:.0%} ± {cv_std:.0%}")
    print(f"  Baseline:    {baseline_acc:.0%} (always 0 DTE)")

    lift = cv_mean - baseline_acc
    if lift > 0.05:
        # Fit on all data to inspect the learned rule
        pipe.fit(X, y)
        tree = pipe[-1]
        if tree.tree_.feature[0] >= 0:
            feat_idx = tree.tree_.feature[0]
            feat_name = feature_cols[feat_idx]
            # Inverse-transform the split threshold back to original scale
            row = np.zeros((1, len(feature_cols)))
            row[0, feat_idx] = tree.tree_.threshold[0]
            threshold = pipe[1].inverse_transform(row)[0][feat_idx]
            print(f"  Learned split: {feat_name} ≤ {threshold:.4g}")

        takeaway(
            f"Cross-validated tree adds {lift:+.0%} over baseline.\n"
            "            This is out-of-sample — more reliable than\n"
            "            the in-sample threshold rules above."
        )
    elif lift > 0.0:
        takeaway(
            f"CV tree adds only {lift:+.0%} — marginal.\n"
            "            More data needed before trusting this model."
        )
    else:
        takeaway(
            "CV tree does not beat baseline out-of-sample.\n"
            + "            "
            + _prox_anchor_line(price_comparison, "Stick with 0 DTE prox-centroid.")
        )


def gamma_concentration(snapshot: pd.DataFrame) -> float:
    """Fraction of total |gamma| in the top 3 strikes."""
    s = snapshot.copy()
    s["call_gamma_oi"] = pd.to_numeric(s["call_gamma_oi"], errors="coerce")
    s["put_gamma_oi"] = pd.to_numeric(s["put_gamma_oi"], errors="coerce")
    s["abs_g"] = (s["call_gamma_oi"].fillna(0) + s["put_gamma_oi"].fillna(0)).abs()
    total = s["abs_g"].sum()
    if total == 0:
        return 0.0
    top3 = s.nlargest(3, "abs_g")["abs_g"].sum()
    return float(top3 / total)


def _gap_line(label: str, gaps: pd.Series, n_days: int) -> str:
    """One of section 8's centroid-gap lines: the median, the 90th percentile and
    the max of `gaps`, in pts to one decimal.

    `gaps` has a NaN for a day it cannot measure. Such a day is left out, and a
    line over fewer than `n_days` days ends with its own day count, "n/a" when
    no day is left.
    """
    gaps = gaps.dropna()
    figures = (
        f"{np.median(gaps):.1f} / {np.percentile(gaps, 90):.1f} / {gaps.max():.1f}"
        if len(gaps) > 0
        else "n/a"
    )
    n_note = f" (n={len(gaps)})" if len(gaps) < n_days else ""
    return f"    {label}: {figures}{n_note}"


def backtest_composite_strategy(
    strike_data: StrikeDataByMode, *, price_comparison: PriceComparison
) -> None:
    """
    Backtest the concentration-gated composite strategy.

    price_comparison is the stored prox-centroid-vs-price verdict: it decides
    whether the closing "Stick with 0 DTE prox-centroid" line keeps its wording.

    Strategy:
      1. Compute 0 DTE gamma concentration (top-3 share)
      2. HIGH concentration (≥ COMPOSITE_CONC_THRESHOLD): trust 0 DTE prox-centroid
      3. LOW concentration (< COMPOSITE_CONC_THRESHOLD): switch to 1 DTE
         prox-centroid
      4. Confidence tiers based on alignment of 0 DTE and 1 DTE centroids

    The threshold is that one fixed constant, the one Plot 3 uses. The sweep of
    thresholds is printed for comparison and its best row, picked on the days it
    is scored on, runs nothing.

    Compares against baselines:
      A) Always use 0 DTE prox-centroid
      B) Always use 1 DTE prox-centroid
    """
    section("8. COMPOSITE STRATEGY BACKTEST")
    print("  Concentration-gated 0 DTE / 1 DTE switching strategy\n")

    df_0dte = strike_data.get("0dte").rows
    df_1dte = strike_data.get("1dte").rows

    if len(df_1dte) == 0 or df_1dte["date"].nunique() < 3:
        print("  Insufficient 1 DTE data — skipping backtest.")
        return

    # The days sections 6 to 8 share, each read before the close
    days, left_out = shared_dte_days(df_0dte, df_1dte)
    print(f"  {left_out_line(left_out)}")

    if len(days) < 5:
        print(f"  Only {len(days)} common dates — need 5+.")
        return

    # ── Collect per-day profiles ──
    day_profiles: list[dict] = []

    for day in days:
        date, settlement = day.date, day.settlement
        snap_0, snap_1 = day.snap_0dte, day.snap_1dte

        prof_0 = compute_gamma_profile(snap_0)
        prof_1 = compute_gamma_profile(snap_1)
        if not prof_0 or not prof_1:
            continue

        conc = gamma_concentration(snap_0)
        centroid_0 = prof_0["prox_centroid"]
        centroid_1 = prof_1["prox_centroid"]
        disagreement = abs(centroid_0 - centroid_1)

        dist_0 = abs(settlement - centroid_0)
        dist_1 = abs(settlement - centroid_1)

        # Find 1 DTE gamma wall (pos peak) nearest the 0 DTE centroid
        wall_1dte_near_0dte = prof_1["pos_peak_strike"]
        # If the 1 DTE prox centroid is closer to the 0 DTE centroid
        # than the 1 DTE pos peak, use the centroid instead
        if abs(centroid_1 - centroid_0) < abs(prof_1["pos_peak_strike"] - centroid_0):
            wall_1dte_near_0dte = centroid_1
        dist_1_anchored = abs(settlement - wall_1dte_near_0dte)

        day_profiles.append(
            {
                "date": date,
                "settlement": settlement,
                "conc_0dte": conc,
                "price_0dte": prof_0["price"],
                "centroid_0dte": centroid_0,
                "centroid_1dte": centroid_1,
                "disagreement": disagreement,
                "dist_0dte": dist_0,
                "dist_1dte": dist_1,
                "dist_1dte_anchored": dist_1_anchored,
                "actual_winner": "1dte" if dist_1 < dist_0 else "0dte",
            }
        )

    if len(day_profiles) < 5:
        print(f"  Only {len(day_profiles)} usable days — need 5+.")
        return

    results = pd.DataFrame(day_profiles)
    n = len(results)

    # ── Baselines ──
    subsection("Baselines")

    baseline_0 = results["dist_0dte"].mean()
    baseline_1 = results["dist_1dte"].mean()
    baseline_0_w10 = (results["dist_0dte"] <= 10).mean()
    baseline_1_w10 = (results["dist_1dte"] <= 10).mean()

    print(
        f"  Always 0 DTE prox-centroid:  "
        f"avg {baseline_0:.1f} pts, {baseline_0_w10:.0%} within ±10"
    )
    print(
        f"  Always 1 DTE prox-centroid:  "
        f"avg {baseline_1:.1f} pts, {baseline_1_w10:.0%} within ±10"
    )

    # How far each centroid sits from the 0 DTE snapshot's price and from the other
    # centroid, a check on whether the composite has two close numbers to choose
    # between. Printed only: nothing stores it and no guidance reads it.
    price = results["price_0dte"]
    print("\n  Centroid gaps (pts), median / 90th percentile / max:")
    print(
        _gap_line(
            "0 DTE centroid to price", (results["centroid_0dte"] - price).abs(), n
        )
    )
    print(
        _gap_line(
            "1 DTE centroid to price", (results["centroid_1dte"] - price).abs(), n
        )
    )
    print(_gap_line("0 DTE to 1 DTE centroid", results["disagreement"], n))

    # ── Sweep concentration thresholds ──
    subsection("Concentration threshold sweep")
    print(
        "  Strategy: if 0 DTE conc < threshold, use 1 DTE; else 0 DTE "
        "(in-sample: scored on the same days)\n"
    )

    print(
        f"  {'Threshold':>10s} {'Avg Dist':>9s} {'±10':>5s} {'±20':>5s} "
        f"{'Switch%':>8s} {'vs Base':>8s}"
    )
    print(f"  {'─' * 10} {'─' * 9} {'─' * 5} {'─' * 5} {'─' * 8} {'─' * 8}")

    # The sweep's lowest row, when one beats always-0-DTE. Only the lines below
    # read it: the strategy detail, summary and takeaway run the fixed threshold.
    best_thresh: float | None = None
    best_avg = baseline_0  # must beat always-0-DTE

    for thresh in CONC_SWEEP_THRESHOLDS:
        dists = []
        switches = 0
        for _, r in results.iterrows():
            if r["conc_0dte"] < thresh:
                dists.append(r["dist_1dte"])
                switches += 1
            else:
                dists.append(r["dist_0dte"])

        arr = np.array(dists)
        avg = arr.mean()
        w10 = (arr <= 10).mean()
        w20 = (arr <= 20).mean()
        switch_pct = switches / n
        delta = baseline_0 - avg

        marker = " ◀" if avg < best_avg else ""
        if avg < best_avg:
            best_avg = avg
            best_thresh = thresh

        print(
            f"  {thresh:>9.0%} {avg:>8.1f} {w10:>4.0%} {w20:>4.0%} "
            f"{switch_pct:>7.0%} {_signed(delta, 1):>7}{marker}"
        )

    if best_thresh is None:
        print("\n  No threshold beat always 0 DTE on these days.")
    else:
        print(
            f"\n  Lowest in-sample average: {best_thresh:.0%} "
            f"(avg {best_avg:.1f} pts), picked on these same days"
        )

    # ── Run the fixed-threshold strategy with confidence tiers ──
    subsection(f"Strategy detail (fixed threshold = {COMPOSITE_CONC_THRESHOLD:.0%})")

    CONFIDENCE_TIERS = [
        ("HIGH — aligned", 10),
        ("MEDIUM — mild disagreement", 20),
        ("LOW — strong disagreement", float("inf")),
    ]

    print(
        f"  {'Date':<12s} {'Settle':>7s} {'Conc':>6s} {'Regime':>8s} "
        f"{'Anchor':>8s} {'Dist':>6s} {'0DTE':>6s} {'1DTE':>6s} "
        f"{'Conf':>6s} {'Better?':>8s}"
    )
    print(
        f"  {'─' * 12} {'─' * 7} {'─' * 6} {'─' * 8} "
        f"{'─' * 8} {'─' * 6} {'─' * 6} {'─' * 6} "
        f"{'─' * 6} {'─' * 8}"
    )

    strat_dists = []
    n_to_1dte = 0
    confidence_results = {"HIGH": [], "MEDIUM": [], "LOW": []}

    for _, r in results.iterrows():
        date_str = pd.Timestamp(r["date"]).strftime("%Y-%m-%d")
        conc = r["conc_0dte"]

        if conc < COMPOSITE_CONC_THRESHOLD:
            regime = "1DTE"
            anchor = r["centroid_1dte"]
            n_to_1dte += 1
        else:
            regime = "0DTE"
            anchor = r["centroid_0dte"]

        dist = abs(r["settlement"] - anchor)
        strat_dists.append(dist)

        # Confidence tier
        disagree = r["disagreement"]
        conf = "LOW"
        for tier_name, tier_max in CONFIDENCE_TIERS:
            if disagree <= tier_max:
                conf = tier_name.split(" —")[0]
                break

        confidence_results[conf].append(dist)

        # Did the strategy beat always-0DTE?
        better = dist < r["dist_0dte"]
        same = abs(dist - r["dist_0dte"]) < 0.01
        marker = "✓" if better else ("=" if same else "✗")

        print(
            f"  {date_str:<12s} {r['settlement']:>7.1f} "
            f"{conc:>5.0%} {regime:>8s} "
            f"{anchor:>7.0f} {dist:>5.1f} "
            f"{r['dist_0dte']:>5.1f} {r['dist_1dte']:>5.1f} "
            f"{conf:>6s} {marker:>8s}"
        )

    # ── Summary ──
    subsection("Strategy summary")

    strat_arr = np.array(strat_dists)
    strat_avg = strat_arr.mean()
    strat_w10 = (strat_arr <= 10).mean()
    strat_w20 = (strat_arr <= 20).mean()
    improvement = baseline_0 - strat_avg
    beat_count = sum(1 for s, b in zip(strat_dists, results["dist_0dte"]) if s < b)

    print(f"  {'Strategy':<28s} {'Avg':>7s} {'±10':>5s} {'±20':>5s}")
    print(f"  {'─' * 28} {'─' * 7} {'─' * 5} {'─' * 5}")
    print(
        f"  {'Always 0 DTE':<28s} {baseline_0:>6.1f} "
        f"{baseline_0_w10:>4.0%} "
        f"{(results['dist_0dte'] <= 20).mean():>4.0%}"
    )
    print(
        f"  {'Always 1 DTE':<28s} {baseline_1:>6.1f} "
        f"{baseline_1_w10:>4.0%} "
        f"{(results['dist_1dte'] <= 20).mean():>4.0%}"
    )
    print(
        f"  {'Composite (conc-gated)':<28s} {strat_avg:>6.1f} "
        f"{strat_w10:>4.0%} {strat_w20:>4.0%}"
    )

    print(
        f"\n  Composite switched to 1 DTE on {n_to_1dte} of {n} days "
        f"({n_to_1dte / n:.0%})."
    )
    print(f"  Improvement over baseline: {_signed(improvement, 1)} pts avg")
    print(f"  Beat baseline on {beat_count}/{n} days ({beat_count / n:.0%})")

    # Confidence tier breakdown
    print("\n  Confidence tier accuracy:")
    for tier in ("HIGH", "MEDIUM", "LOW"):
        tier_dists = confidence_results[tier]
        if tier_dists:
            tier_avg = np.mean(tier_dists)
            tier_w10 = sum(1 for d in tier_dists if d <= 10) / len(tier_dists)
            print(
                f"    {tier:<8s}  n={len(tier_dists):<3d}  "
                f"avg {tier_avg:.1f} pts, {tier_w10:.0%} within ±10"
            )
        else:
            print(f"    {tier:<8s}  n=0")

    # ── Final recommendation ──
    if improvement > 0.5:
        takeaway(
            f"Composite strategy beats always-0-DTE by "
            f"{improvement:.1f} pts.\n"
            "            Rule: if 0 DTE concentration < "
            f"{COMPOSITE_CONC_THRESHOLD:.0%}, "
            f"switch to 1 DTE prox-centroid.\n"
            "            When 0 DTE and 1 DTE centroids align within 10 pts,"
            " highest confidence."
        )
    elif improvement > 0:
        takeaway(
            f"Composite strategy is marginally better "
            f"({_signed(improvement, 1)} pts).\n"
            "            The signal exists but needs more data to confirm.\n"
            f"            Tentative rule: switch to 1 DTE when "
            f"0 DTE conc < {COMPOSITE_CONC_THRESHOLD:.0%}."
        )
    else:
        takeaway(
            "Composite strategy does not beat always-0-DTE.\n"
            + "            "
            + _prox_anchor_line(
                price_comparison,
                "Stick with 0 DTE prox-centroid as primary anchor.",
            )
        )


# ── Plotting ──────────────────────────────────────────────────

# Where Plot 2 may put a point's label, in the order tried: above the point,
# then above it to its right and to its left, then the same below it. Each is
# (x offset, y offset, horizontal alignment, vertical alignment), the offsets in
# points from the point.
_LABEL_SPOTS = (
    (0, 12, "center", "baseline"),
    (6, 6, "left", "bottom"),
    (-6, 6, "right", "bottom"),
    (0, -12, "center", "top"),
    (6, -6, "left", "top"),
    (-6, -6, "right", "top"),
)


def _move_labels_off_the_line(fig, ax, line, notes) -> None:
    """Put each label of a line plot where its line does not cross it.

    `notes` holds one annotation, with offset-point text coordinates, for each
    point of `line`, in order. Each takes the first of _LABEL_SPOTS where its box,
    padded by 3 pixels (a line's half width and a little more), lies inside the
    axes and crosses neither of the segments that meet at its point, the ones to
    the point before it and the point after it. With no such spot it stays above
    its point. The boxes are measured as drawn, in whatever font the figure has.
    """
    from matplotlib.path import Path

    def put(note, spot) -> None:
        x, y, ha, va = spot
        note.xyann = (x, y)
        note.set_horizontalalignment(ha)
        note.set_verticalalignment(va)

    renderer = fig.canvas.get_renderer()
    frame = ax.get_window_extent(renderer)
    points = ax.transData.transform(line.get_xydata())
    for i, note in enumerate(notes):
        segments = [
            Path([points[i], points[j]]) for j in (i - 1, i + 1) if 0 <= j < len(points)
        ]
        for spot in _LABEL_SPOTS:
            put(note, spot)
            box = note.get_window_extent(renderer).padded(3)
            if (
                frame.x0 <= box.x0
                and box.x1 <= frame.x1
                and frame.y0 <= box.y0
                and box.y1 <= frame.y1
                and not any(s.intersects_bbox(box, filled=False) for s in segments)
            ):
                break
        else:  # no spot is clear: back above the point
            put(note, _LABEL_SPOTS[0])


def generate_plots(df: pd.DataFrame, strike_data: StrikeDataByMode) -> list[str]:
    """Generate visualization plots from the 0DTE strike data.

    `df` is the 0 DTE rows; the 1 DTE rows come from `strike_data`. Returns the
    file names, in PLOT_DIR, of the plots this call saved, in the order it saved
    them: a plot it skips ("Skipped ..." in its output) is not among them, and a
    file an earlier run left in PLOT_DIR is not either.
    """
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import seaborn as sns

    # ── Style (matches visualize.py) ──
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

    PLOT_DIR.mkdir(exist_ok=True)
    saved: list[str] = []
    dates = sorted(df["date"].unique())

    # ── Plot 1: Prox-Centroid vs Settlement Scatter ──────────

    # Recompute per-day prox-centroid predictions at T-30min
    scatter_rows = []
    for date in dates:
        day_data = df[df["date"] == date]
        settlement = float(day_data["settlement"].iloc[0])

        snapshot = find_nearest_snapshot(day_data, "14:30")
        if snapshot is None:
            snapshot = find_nearest_snapshot(day_data, "14:00")
        if snapshot is None:
            continue

        profile = compute_gamma_profile(snapshot)
        if not profile:
            continue

        prox_pred = profile["prox_centroid"]
        scatter_rows.append(
            {
                "prediction_error": prox_pred - settlement,
                "settlement_dist": settlement - prox_pred,
            }
        )

    if len(scatter_rows) >= 3:
        # Compute confidence tiers: need both 0DTE and 1DTE data.
        # Load 1DTE for confidence tiers.
        try:
            df_1dte = strike_data.get("1dte").rows
            dates_1 = set(df_1dte["date"].unique())
        except Exception:
            df_1dte = pd.DataFrame()
            dates_1 = set()

        conf_rows = []
        for date in dates:
            day_data = df[df["date"] == date]
            settlement = float(day_data["settlement"].iloc[0])

            snap_0 = _snapshot_before_close(day_data)
            if snap_0 is None:
                continue

            prof_0 = compute_gamma_profile(snap_0)
            if not prof_0:
                continue

            prox_pred = prof_0["prox_centroid"]
            error = prox_pred - settlement

            # Determine confidence tier from centroid disagreement
            conf = "MEDIUM"  # default when no usable 1DTE snapshot before the close
            if date in dates_1 and len(df_1dte) > 0:
                snap_1 = _snapshot_before_close(df_1dte[df_1dte["date"] == date])
                if snap_1 is not None:
                    prof_1 = compute_gamma_profile(snap_1)
                    if prof_1:
                        disagree = abs(
                            prof_0["prox_centroid"] - prof_1["prox_centroid"]
                        )
                        if disagree <= 10:
                            conf = "HIGH"
                        elif disagree <= 20:
                            conf = "MEDIUM"
                        else:
                            conf = "LOW"

            conf_rows.append(
                {
                    "error": error,
                    "confidence": conf,
                }
            )

        conf_df = pd.DataFrame(conf_rows)

        conf_colors = {
            "HIGH": COLORS["green"],
            "MEDIUM": COLORS["orange"],
            "LOW": COLORS["red"],
        }

        fig, ax = plt.subplots(figsize=(10, 7))

        for tier in ("HIGH", "MEDIUM", "LOW"):
            subset = conf_df[conf_df["confidence"] == tier]
            if len(subset) == 0:
                continue
            ax.scatter(
                subset["error"],
                subset["error"].abs(),
                c=conf_colors[tier],
                label=f"{tier} ({len(subset)})",
                alpha=0.7,
                s=50,
                edgecolors="white",
                linewidths=0.3,
            )

        # Reference bands, in gray so that no point sits in a band of its own color
        ax.axhspan(0, 10, color=COLORS["gray"], alpha=0.16, label="Within +/-10 pts")
        ax.axhspan(10, 20, color=COLORS["gray"], alpha=0.07, label="Within +/-20 pts")

        ax.axvline(0, color="#666", linewidth=0.8, linestyle="--")

        ax.set_xlabel("Prox-Centroid Prediction Error (pts from settlement)")
        ax.set_ylabel("|Prediction Error| (abs distance)")
        ax.set_title(
            "Pin Analysis: Prox-Centroid vs Settlement",
            fontsize=14,
            fontweight="bold",
        )
        ax.legend(loc="upper right", framealpha=0.8)

        fig.savefig(
            PLOT_DIR / "pin_settlement.png",
            dpi=150,
            bbox_inches="tight",
        )
        plt.close(fig)
        saved.append("pin_settlement.png")
        print("  Saved: ml/plots/pin_settlement.png")
    else:
        print("  Skipped pin_settlement.png (insufficient data)")

    # ── Plot 2: Time-Decay Curve ─────────────────────────────

    cp_labels = []
    cp_avg_dists = []
    cp_days = []  # each checkpoint has its own days

    for cp_name, cp_time in CHECKPOINTS.items():
        dists = []
        for date in dates:
            day_data = df[df["date"] == date]
            settlement = float(day_data["settlement"].iloc[0])
            snapshot = find_nearest_snapshot(day_data, cp_time)
            if snapshot is None:
                continue
            profile = compute_gamma_profile(snapshot)
            if not profile:
                continue
            # Use best predictor (prox-centroid) for time decay
            dists.append(abs(settlement - profile["prox_centroid"]))

        if dists:
            # Short label from checkpoint name
            short = cp_name.split("(")[0].strip()
            cp_labels.append(short)
            cp_avg_dists.append(np.mean(dists))
            cp_days.append(len(dists))

    if len(cp_labels) >= 2:
        fig, ax = plt.subplots(figsize=(9, 6))

        (line,) = ax.plot(
            cp_labels,
            cp_avg_dists,
            color=COLORS["cyan"],
            marker="o",
            markersize=8,
            linewidth=2.5,
            markeredgecolor="white",
            markeredgewidth=1,
        )

        # Fill area under curve
        ax.fill_between(
            cp_labels,
            cp_avg_dists,
            alpha=0.15,
            color=COLORS["cyan"],
        )

        # Annotate each point with its average distance and day count, first
        # above the point (_move_labels_off_the_line may move it)
        notes = []
        for label, val, n_days in zip(cp_labels, cp_avg_dists, cp_days):
            notes.append(
                ax.annotate(
                    f"{val:.1f} (n={n_days})",
                    (label, val),
                    textcoords="offset points",
                    xytext=(0, 12),
                    fontsize=10,
                    color=COLORS["cyan"],
                    fontweight="bold",
                )
            )
        # Room beside the end points and above the highest for their labels,
        # inside the frame and clear of the title
        ax.margins(x=0.12)
        ax.set_ylim(top=max(cp_avg_dists) * 1.15)
        # Each label then takes the first of _LABEL_SPOTS clear of the line
        _move_labels_off_the_line(fig, ax, line, notes)

        ax.set_xlabel("Time Checkpoint")
        ax.set_ylabel("Avg Distance to Settlement (pts)")
        ax.set_title(
            "Avg Distance to Settlement by Checkpoint",
            fontsize=14,
            fontweight="bold",
        )

        # Rotate x labels if needed
        plt.xticks(rotation=15, ha="right")

        fig.savefig(
            PLOT_DIR / "pin_time_decay.png",
            dpi=150,
            bbox_inches="tight",
        )
        plt.close(fig)
        saved.append("pin_time_decay.png")
        print("  Saved: ml/plots/pin_time_decay.png")
    else:
        print("  Skipped pin_time_decay.png (insufficient data)")

    # ── Plot 3: Composite Strategy Comparison ────────────────

    # Need both 0DTE and 1DTE data for composite comparison.
    # Recompute baselines and composite strategy distances.
    try:
        df_1dte_comp = strike_data.get("1dte").rows
    except Exception:
        df_1dte_comp = pd.DataFrame()

    if len(df_1dte_comp) > 0 and df_1dte_comp["date"].nunique() >= 3:
        # The days sections 6 to 8 share, each read before the close
        common_days, _ = shared_dte_days(df, df_1dte_comp)

        if len(common_days) >= 5:
            dists_always_0 = []
            dists_always_1 = []
            dists_composite = []
            composite_w10_list = []
            n_to_1dte = 0

            for day in common_days:
                settlement = day.settlement
                snap_0, snap_1 = day.snap_0dte, day.snap_1dte

                prof_0 = compute_gamma_profile(snap_0)
                prof_1 = compute_gamma_profile(snap_1)
                if not prof_0 or not prof_1:
                    continue

                conc = gamma_concentration(snap_0)
                dist_0 = abs(settlement - prof_0["prox_centroid"])
                dist_1 = abs(settlement - prof_1["prox_centroid"])

                dists_always_0.append(dist_0)
                dists_always_1.append(dist_1)

                # Composite: the one fixed rule section 8 runs too
                if conc < COMPOSITE_CONC_THRESHOLD:
                    dists_composite.append(dist_1)
                    composite_w10_list.append(dist_1 <= 10)
                    n_to_1dte += 1
                else:
                    dists_composite.append(dist_0)
                    composite_w10_list.append(dist_0 <= 10)

            if len(dists_always_0) >= 3:
                strategies = ["Always 0DTE", "Always 1DTE", "Composite\n(conc-gated)"]
                avgs = [
                    np.mean(dists_always_0),
                    np.mean(dists_always_1),
                    np.mean(dists_composite),
                ]
                w10_rates = [
                    np.mean([d <= 10 for d in dists_always_0]),
                    np.mean([d <= 10 for d in dists_always_1]),
                    np.mean(composite_w10_list),
                ]

                fig, ax = plt.subplots(figsize=(8, 6))

                bar_colors = [
                    COLORS["blue"],
                    COLORS["orange"],
                    COLORS["green"],
                ]

                bars = ax.bar(
                    strategies,
                    avgs,
                    color=bar_colors,
                    edgecolor="white",
                    linewidth=0.5,
                    width=0.55,
                )

                # Value labels on bars; every bar covers the same days
                n_days = len(dists_always_0)
                # The composite bar's label adds a line: how many of its days its
                # rule sent to 1 DTE. The other two bars have no such line.
                to_1dte = ["", "", f"\n1DTE: {n_to_1dte} of {n_days}"]
                for bar, avg, w10, extra in zip(bars, avgs, w10_rates, to_1dte):
                    ax.text(
                        bar.get_x() + bar.get_width() / 2,
                        bar.get_height() + 0.5,
                        f"{avg:.1f} pts",
                        ha="center",
                        va="bottom",
                        fontsize=12,
                        fontweight="bold",
                        color="#ccc",
                    )
                    ax.text(
                        bar.get_x() + bar.get_width() / 2,
                        bar.get_height() / 2,
                        f"+/-10: {w10:.0%}\nn={n_days}{extra}",
                        ha="center",
                        va="center",
                        fontsize=10,
                        color="white",
                        fontweight="bold",
                    )

                ax.set_ylabel("Avg Distance to Settlement (pts)\n(lower is better)")
                ax.set_ylim(0, max(avgs) * 1.35)
                ax.set_title(
                    "0DTE vs 1DTE vs Composite Strategy",
                    fontsize=14,
                    fontweight="bold",
                )

                # Add "lower is better" arrow annotation
                ax.annotate(
                    "lower is better",
                    xy=(0.02, 0.95),
                    xycoords="axes fraction",
                    fontsize=9,
                    color=COLORS["gray"],
                    fontstyle="italic",
                )

                fig.savefig(
                    PLOT_DIR / "pin_composite.png",
                    dpi=150,
                    bbox_inches="tight",
                )
                plt.close(fig)
                saved.append("pin_composite.png")
                print("  Saved: ml/plots/pin_composite.png")
            else:
                print("  Skipped pin_composite.png (insufficient common data)")
        else:
            print("  Skipped pin_composite.png (< 5 common dates)")
    else:
        print("  Skipped pin_composite.png (insufficient 1DTE data)")

    plt.close("all")
    return saved


# ── Main ─────────────────────────────────────────────────────


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Settlement Pin Risk Analysis",
    )
    parser.add_argument(
        "--plot",
        action="store_true",
        help="Save plots to ml/plots/",
    )
    args = parser.parse_args()
    # Every run is recorded in the research ledger; see research_ledger/README.md.
    with research_run(
        "pin-analysis",
        params=vars(args),
        declared_window=(None, None),
        seed=(REGIME_TREE_SEED, PRICE_COMPARISON_SEED),
    ) as run:
        run_analysis(args.plot, run)


def regime_rules() -> list[tuple[str, str, float | str]]:
    """Section 7's 16 threshold rules in the order `analyze_dte_regime` tries them,
    each as (feature, comparison, cut-off): the rule picks 1 DTE when the feature
    is below (`<`), above (`>`) or equal to (`==`) the cut-off."""
    return [
        *(("conc_0dte", "<", cut) for cut in REGIME_CONC_CUTOFFS),
        *(("mag_ratio", ">", cut) for cut in REGIME_MAG_RATIO_CUTOFFS),
        *(("peak_disagree", ">", cut) for cut in REGIME_DISAGREE_CUTOFFS),
        ("net_gamma_sign", "==", "negative"),
    ]


def declare_variants(run: Run) -> None:
    """Declare every candidate the analysis scores, before it scores any (owner
    decisions D1 and D2, 2026-12-25, and the round-2 and round-3 rulings), in the
    order the sections take them: section 1's seven predictors at each of four
    checkpoints; section 3's direction rule; section 4's ten predictors and the
    snapshot-price baseline they are compared against; section 6's three
    predictors in each of three DTE modes; section 7's eight compared features,
    sixteen threshold rules and depth-1 cross-validated tree; then section 8's two
    baselines, the sweep's thresholds and the composite. A candidate's own label is
    no variant name, so each is named `<kind>-<ordinal>`, with the label in its
    params.

    What no variant names is a breakdown of one rule's own results, with no rank
    or rival: section 2 (peak gamma by checkpoint, the `gravity-<time>-3` rule; its
    takeaway compares two cells already named, `gravity-1100-3` and
    `gravity-1430-3`), section 5's day list, section 7's splits of the winner by
    net-gamma sign, regime zone, Friday and OPEX, section 8's confidence tiers, and
    plots 1 and 2.
    The key findings' "Best BWB anchor" and plot 3's bars rank candidates named
    above (`gravity-1430-4`, `-6` and `-7`; `always-0dte`, `always-1dte` and
    `composite`)."""
    for checkpoint, clock in CHECKPOINTS.items():
        for ordinal, (label, column) in enumerate(GRAVITY_PREDICTORS, start=1):
            run.variant(
                f"gravity-{clock.replace(':', '')}-{ordinal}",
                params={"checkpoint": checkpoint, "label": label, "column": column},
            )
    run.variant("direction-asymmetry", params={"checkpoint": DIRECTION_CHECKPOINT})
    for ordinal, (label, column) in enumerate(_PREDICTORS, start=1):
        run.variant(f"predictor-{ordinal}", params={"label": label, "column": column})
    baseline_label, baseline_column = _BASELINE
    run.variant(
        "snapshot-price",
        params={"label": baseline_label, "column": baseline_column},
    )
    for ordinal, (predictor, key) in enumerate(DTE_COMPARISON_PREDICTORS, start=1):
        for mode, mode_label in DTE_COMPARISON_MODES:
            run.variant(
                f"dte-mode-{mode}-{ordinal}",
                params={
                    "mode": mode,
                    "label": mode_label,
                    "predictor": predictor,
                    "key": key,
                },
            )
    for ordinal, (_label, column, _description) in enumerate(REGIME_FEATURES, start=1):
        run.variant(f"feature-{ordinal}", params={"feature": column})
    for ordinal, (feature, comparison, cutoff) in enumerate(regime_rules(), start=1):
        run.variant(
            f"rule-{ordinal}",
            params={"feature": feature, "op": comparison, "threshold": cutoff},
        )
    run.variant(
        "cv-tree-depth-1",
        params={"max_depth": 1, "columns": list(REGIME_TREE_COLUMNS)},
    )
    run.variant("always-0dte")
    run.variant("always-1dte")
    for threshold in CONC_SWEEP_THRESHOLDS:
        run.variant(f"conc-threshold={threshold:.2f}", params={"threshold": threshold})
    run.variant("composite", params={"conc_threshold": COMPOSITE_CONC_THRESHOLD})


def run_analysis(with_plots: bool, run: Run) -> None:
    """The analysis `main` records as one ledger run: `with_plots` is --plot."""
    # No load gives the study dates to observe: the strike read is cut to the
    # snapshots as it streams, the regime context only decorates those days, and
    # the open-interest cache is one file a day. The call is sticky, so one
    # covers every load.
    run.observe_all_history()

    # Each DTE mode is read once, here and in section 6, and kept only while a
    # later step reads it. The 0 DTE rows serve every step to the findings.
    strike_data = StrikeDataByMode()

    print("Loading strike exposure + settlement data ...")
    loaded_0dte = strike_data.get("0dte")
    df = loaded_0dte.rows

    n_days = df["date"].nunique()
    date_range = f"{df['date'].min():%Y-%m-%d} to {df['date'].max():%Y-%m-%d}"
    n_rows = loaded_0dte.n_source_rows
    print(f"  {n_rows:,} strike exposure rows across {n_days} days ({date_range})")

    if n_days < 3:
        print("Error: Need at least 3 days with strike + settlement data.")
        sys.exit(1)

    declare_variants(run)

    # The findings are computed first: the key findings and sections 7 and 8
    # follow the verdict of the prox-centroid-vs-price comparison.
    pin_accuracy, price_baseline, price_comparison = compute_pin_findings(df)

    analyze_settlement_gravity(df)
    analyze_time_improvement(df)
    analyze_directional_bias(df)
    analyze_all_predictors(df)
    analyze_per_day_detail(df)
    key_findings(df, price_comparison=price_comparison)
    analyze_dte_comparison(strike_data)
    strike_data.release("combined")  # read by section 6 only
    analyze_dte_regime(strike_data, price_comparison=price_comparison)
    backtest_composite_strategy(strike_data, price_comparison=price_comparison)

    if with_plots:
        section("GENERATING PLOTS")
        for name in generate_plots(df, strike_data):
            run.attach(PLOT_DIR / name)
    strike_data.release("1dte")  # nothing below reads it

    findings = {
        "pin_accuracy_by_method": pin_accuracy,
        "snapshot_price_baseline": price_baseline,
        "prox_centroid_vs_snapshot_price": price_comparison.as_findings(),
        # Never computed: the block that would have filled it ran only when
        # the strike rows had a settlement_direction column, which the
        # query never selects. The key stays for the section's readers.
        "asymmetry_correlation": None,
        "n_days": n_days,
    }
    save_section_findings("pin_analysis", findings)
    run.metrics(findings)

    print()


if __name__ == "__main__":
    main()
