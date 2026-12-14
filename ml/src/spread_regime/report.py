"""Phase 4 of the credit-spread backtest: test the regime hypotheses, write the report.

Spec: docs/superpowers/specs/2026-12-11-credit-spread-regime-backtest.md
("Samples", "Regime readings", "Hypotheses", "Phase 4"), with the Task 4 brief's
rulings folded into the rules below.

Inputs, read-only local files in `<data-dir>`: `trades.parquet` (Phase 3),
`day_features.parquet` (Phase 2) and `manifest.csv` (Phase 1). VIX1D arrives as
day_features' `vix1d_open` (Phase 2 read vix1d.csv), so the CSV is not read here.

Outputs:
  <out-dir>/credit-spread-regime-backtest-<run date>.md       aggregates only; it is
      force-added to git, and the repo is public
  <out-dir>/credit-spread-regime-backtest-<run date>-days.md  every per-day table;
      docs/tmp/ is gitignored and this file is never added
  ml/plots/spread-regime/*.png                                 three aggregate plots

Run from `ml/`:

    .venv/Scripts/python -m src.spread_regime.report run \
        --data-dir <dir> --out-dir <repo>/docs/tmp

The run date is today's CT date. It reads local files only, in one process.

  Samples     IS 2026-01-02..06-05 ("where the idea came from") and OOS
              2026-06-08..12-10 (the headline). A day is in a sample only when it
              was simulated; a manifest day in a range with no trades is listed
              as excluded, with its reason.
  Day P&L     per (date, structure, exit_policy) the sum of `pnl_net_mid` over
              the three entries (`pnl_net_nat` for the cost check); a skipped
              entry carries $0. Every hypothesis reads hold_1430 at mid, net; H3
              pairs h3_managed against hold_1430.
  G bucket    positive: g_norm > 0; deep negative: g_norm <= the cut, the 12th
              percentile (numpy `linear`) of the IS days' non-null g_norm, frozen;
              mild negative: in between; missing: g_norm null, counted and kept out
              of every test, H3 included.
  V tercile   the 1/3 and 2/3 percentiles (`linear`) of IS `vix1d_open`, frozen:
              low <= c1 < middle <= c2 < high; missing with no VIX1D open.
  Tests       H1a Mann-Whitney, less: put-spread day P&L, deep negative against
              the other non-missing days. H1b Wilcoxon, less: put - call on deep
              days, paired by date. H2 Mann-Whitney, greater: condor, positive
              against mild + deep. H3 Wilcoxon, greater: managed - held put
              spread, paired, on the days H3 fired. Wilcoxon keeps scipy's
              zero_method="wilcox"; a difference within 1e-9 of 0 is a zero, and
              the zeros are counted. BH over the four OOS p at q = 0.10; IS has
              raw p only.
  Effect      the difference in mean day P&L, A - B (paired: the mean of the
              differences), with a 90% percentile interval from 10,000 resamples
              of 5-day moving blocks in date order (seed 20261211): ceil(n/5)
              blocks, each starting at any of the first n - 4 days, joined and
              cut to n. Under 10 days in a group or a paired series: no interval.
  Sensitivity the smallest mean difference detectable at one-sided alpha 0.05 and
              80% power: `tt_ind_solve_power` x the pooled SD (unpaired),
              `tt_solve_power` x the SD of the differences (paired). Approximate.
  Verdict     Supported: passes BH on OOS, and the OOS and IS mean differences
              both have the claimed sign. Suggestive: both have the claimed sign
              but no BH pass. Not supported: anything else.

The tracked report carries no date-level value: no date but the sample bounds
and the run date, no per-day P&L or reading, and no cell over fewer than
`MIN_TRACKED_DAYS` days (its values would be one or two days').

Exit codes: 0 ok; 1 a missing or inconsistent input (no file, a column missing,
a trade day with no day_features row, a skipped row with P&L, a traded row
without it), found before anything is written; 2 a bad argument.
"""

from __future__ import annotations

import argparse
import math
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import pyarrow.parquet as pq
import seaborn as sns
from scipy import stats
from statsmodels.stats.multitest import multipletests
from statsmodels.stats.power import tt_ind_solve_power, tt_solve_power

from src.spread_regime import manage
from src.spread_regime.extract import (
    CHICAGO,
    DEFAULT_DATA_DIR,
    REPO_ROOT,
    STATUS_OK,
    load_manifest,
    utc_now,
)
from src.spread_regime.features import FEATURES_FILE
from src.spread_regime.pricing import EXIT_CLOCK, NAN, POINT_DOLLARS, WIDTH
from src.spread_regime.simulate import (
    ENTRIES,
    FEE_PER_CONTRACT,
    HOLD_1430,
    SETTLEMENT,
    STRUCTURES,
    TRADES_FILE,
)

MANIFEST_FILE = "manifest.csv"
REPORT_STEM = "credit-spread-regime-backtest"
DEFAULT_OUT_DIR = REPO_ROOT / "docs" / "tmp"
PLOT_DIR = REPO_ROOT / "ml" / "plots" / "spread-regime"
PLOT_FILES = (
    "cumulative-day-pnl-by-g-bucket.png",
    "day-pnl-distribution-by-g-bucket.png",
    "hold-1430-vs-settlement.png",
)

EXIT_ERROR = 1

# ── Samples ─────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Sample:
    name: str
    start: str
    end: str
    label: str

    def holds(self, dates) -> np.ndarray:
        """Which of `dates` ("YYYY-MM-DD") fall in the sample, bounds included."""
        values = np.asarray(dates, dtype=str)
        return (values >= self.start) & (values <= self.end)


IS_SAMPLE = Sample("IS", "2026-01-02", "2026-06-05", "where the idea came from")
OOS_SAMPLE = Sample("OOS", "2026-06-08", "2026-12-10", "the headline")
SAMPLES = (OOS_SAMPLE, IS_SAMPLE)  # OOS first: it is the headline

# ── Rules (spec "Thresholds and constants" and the Task 4 brief) ────────────

PERCENTILE_METHOD = "linear"  # numpy's default, named so it cannot drift
DEEP_PERCENTILE = 12.0  # of IS g_norm: how GATE_DEEP_NEG was set
TERCILE_PERCENTILES = (100 / 3, 200 / 3)  # of IS vix1d_open
BH_Q = 0.10
SEED = 20261211
RESAMPLES = 10_000
BLOCK_DAYS = 5
MIN_DAYS = 10  # fewer days in a group or paired series: no interval
INTERVAL_PCT = 90.0
TAIL_PCT = (100.0 - INTERVAL_PCT) / 2
ALPHA = 0.05  # one-sided, for the sensitivity line
POWER = 0.80
ZERO_TOLERANCE = 1e-9  # dollars: a paired difference this close to 0 is a zero
TRAILING_DAYS = 60  # the robustness check's window of prior simulated days
# The old study's deep-negative cut on its whole-day G (gex_pm1pct_b): the
# `gex_bin` cut in docs/tmp/crash-autopsy/validate_persist.py, 13 of its 106 days.
PORT_DEEP_NEG = -0.15
SETTLE_GAP_POINTS = 1.0  # spec open question 7: within a point of a short strike
ALIGN_MOVE_POINTS = 1.0  # alignment sensitivity: rows moving more than this
MIN_TRACKED_DAYS = 3  # the tracked report shows no values over fewer days

# ── Labels ──────────────────────────────────────────────────────────────────

POSITIVE = "positive"
MILD = "mild_negative"
DEEP = "deep_negative"
MISSING = "missing"
LEFT_OUT = "left_out"
G_BUCKETS = (POSITIVE, MILD, DEEP)
BUCKET_LABELS = {
    POSITIVE: "positive",
    MILD: "mild negative",
    DEEP: "deep negative",
    MISSING: "missing",
    LEFT_OUT: "left out",
}
V_LOW = "low"
V_MIDDLE = "middle"
V_HIGH = "high"
V_TERCILES = (V_LOW, V_MIDDLE, V_HIGH)

STRUCTURE_LABELS = {
    "put_spread": "put spread",
    "call_spread": "call spread",
    "condor": "iron condor",
}
POLICY_LABELS = {
    HOLD_1430: f"{EXIT_CLOCK} exit",
    SETTLEMENT: "settlement",
    manage.STOP_2X: f"{manage.STOP_MULTIPLE:g}x stop",
    manage.H3_MANAGED: "H3 managed",
}
PATH_POLICIES = (HOLD_1430, manage.STOP_2X, manage.H3_MANAGED)

SUPPORTED = "Supported"
SUGGESTIVE = "Suggestive"
NOT_SUPPORTED = "Not supported"
TOO_FEW = "too few days"

# ── Columns read ────────────────────────────────────────────────────────────

TRADE_READ_COLUMNS = [
    "date",
    "entry",
    "structure",
    "exit_policy",
    "skipped",
    "skip_reason",
    "spot_entry",
    "put_short",
    "put_long",
    "call_short",
    "call_long",
    "credit_mid",
    "credit_nat",
    "debit_mid",
    "debit_nat",
    "fees",
    "pnl_net_mid",
    "pnl_net_nat",
    "pnl_net_mid_unaligned",
    "mae_mid",
    "clipped_mid",
    "clipped_nat",
    "clips_below_0_mid",
    "clips_above_10_mid",
    "clips_below_0_nat",
    "clips_above_10_nat",
    "put_stopped",
    "call_stopped",
    "h3_fire_time",
    "h3_fire_reason",
]
DAY_READ_COLUMNS = [
    "date",
    "early_close",
    "close_ct",
    "s0",
    "g_raw",
    "g_norm",
    "vix1d_open",
    "port_g_whole_day",
    "settle_s",
    "r_fires",
    "i_known_at",
]


def col(structure: str, policy: str, pricing: str = "mid") -> str:
    """A day-frame column: one structure's day P&L under one policy and pricing."""
    return f"{pricing}:{structure}:{policy}"


def _log(line: str = "") -> None:
    print(line, flush=True)


# ── Inputs ──────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Inputs:
    trades: pd.DataFrame
    features: pd.DataFrame
    manifest: dict[str, dict[str, str]]


def load_inputs(data_dir: Path) -> Inputs | None:
    """The three inputs, or None (after logging why) when one is missing or
    inconsistent. Each parquet's schema is read before any of its rows."""
    for name, columns, hint in (
        (TRADES_FILE, TRADE_READ_COLUMNS, "run simulate"),
        (FEATURES_FILE, DAY_READ_COLUMNS, "run features build"),
    ):
        path = data_dir / name
        if not path.exists():
            _log(f"no {name} at {path}: {hint} first")
            return None
        present = set(pq.read_schema(path).names)
        missing = [column for column in columns if column not in present]
        if missing:
            _log(f"{name} at {path} lacks {', '.join(missing)}: {hint}")
            return None
    manifest_path = data_dir / MANIFEST_FILE
    if not manifest_path.exists():
        _log(f"no {MANIFEST_FILE} at {manifest_path}: run extract first")
        return None
    try:
        manifest = load_manifest(manifest_path)
    except ValueError as error:
        _log(str(error))
        return None
    trades = pd.read_parquet(data_dir / TRADES_FILE, columns=TRADE_READ_COLUMNS)
    day_features = pd.read_parquet(data_dir / FEATURES_FILE, columns=DAY_READ_COLUMNS)
    problems = _inconsistencies(trades, day_features)
    for problem in problems:
        _log(problem)
    return None if problems else Inputs(trades, day_features, manifest)


def _inconsistencies(trades: pd.DataFrame, day_features: pd.DataFrame) -> list[str]:
    """What makes the inputs unusable for a plain day sum and a reading join."""
    problems = []
    orphans = sorted(set(trades["date"]) - set(day_features["date"]))
    if orphans:
        problems.append(
            f"{TRADES_FILE}: trade days with no {FEATURES_FILE} row: {len(orphans)} "
            f"(first {orphans[0]}): run features build"
        )
    pnl = trades[["pnl_net_mid", "pnl_net_nat"]]
    stray = trades["skipped"] & (pnl != 0).any(axis=1)
    if stray.any():
        problems.append(
            f"{TRADES_FILE}: skipped rows with a non-zero P&L: {int(stray.sum())}; "
            "a skipped entry must carry $0 so a day's P&L is a plain sum"
        )
    blank = ~trades["skipped"] & pnl.isna().any(axis=1)
    if blank.any():
        problems.append(
            f"{TRADES_FILE}: traded rows with a missing P&L: {int(blank.sum())}"
        )
    return problems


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


# ── The block bootstrap and the sensitivity line ────────────────────────────


def block_resamples(series: pd.Series, rng: np.random.Generator) -> np.ndarray:
    """`RESAMPLES` moving-block resamples of `series` in date (index) order.

    Each draws ceil(n / 5) blocks of 5 consecutive days, each starting at any of
    the first n - 4 days, joins them and cuts the result to n. Shape
    (RESAMPLES, n). Needs n >= 5.
    """
    values = series.sort_index().to_numpy(dtype=float)
    n = len(values)
    blocks = math.ceil(n / BLOCK_DAYS)
    starts = rng.integers(0, n - BLOCK_DAYS + 1, size=(RESAMPLES, blocks))
    index = (starts[:, :, None] + np.arange(BLOCK_DAYS)).reshape(RESAMPLES, -1)
    return values[index[:, :n]]


def _interval(means: np.ndarray) -> tuple[float, float]:
    low, high = np.percentile(means, [TAIL_PCT, 100.0 - TAIL_PCT])
    return float(low), float(high)


def unpaired_resamples(a: pd.Series, b: pd.Series) -> np.ndarray | None:
    """The resampled mean(a) - mean(b), each group resampled on its own; None
    when either group has fewer than 10 days."""
    if min(len(a), len(b)) < MIN_DAYS:
        return None
    rng = np.random.default_rng(SEED)
    means_a = block_resamples(a, rng).mean(axis=1)
    means_b = block_resamples(b, rng).mean(axis=1)
    return means_a - means_b


def paired_resamples(diff: pd.Series) -> np.ndarray | None:
    """The resampled mean of one per-day difference series; None under 10 days."""
    if len(diff) < MIN_DAYS:
        return None
    rng = np.random.default_rng(SEED)
    return block_resamples(diff, rng).mean(axis=1)


def unpaired_interval(a: pd.Series, b: pd.Series) -> tuple[float, float] | None:
    """The 90% interval of mean(a) - mean(b); None when a group is under 10 days."""
    means = unpaired_resamples(a, b)
    return None if means is None else _interval(means)


def paired_interval(diff: pd.Series) -> tuple[float, float] | None:
    """The 90% interval of the mean difference; None under 10 days."""
    means = paired_resamples(diff)
    return None if means is None else _interval(means)


def format_interval(interval: tuple[float, float] | None) -> str:
    if interval is None:
        return TOO_FEW
    low, high = interval
    return f"[{_money(low)}, {_money(high)}]"


def pooled_sd(a: pd.Series, b: pd.Series) -> float:
    n1, n2 = len(a), len(b)
    if min(n1, n2) < 2:
        return NAN
    pooled = ((n1 - 1) * a.var(ddof=1) + (n2 - 1) * b.var(ddof=1)) / (n1 + n2 - 2)
    return math.sqrt(pooled)


def unpaired_sensitivity(a: pd.Series, b: pd.Series) -> float:
    """The smallest mean difference a two-sample t test would detect (one-sided
    alpha 0.05, 80% power), in dollars a day; NaN under 2 days in a group."""
    sd = pooled_sd(a, b)
    if math.isnan(sd):
        return NAN
    d = tt_ind_solve_power(
        effect_size=None,
        nobs1=len(a),
        alpha=ALPHA,
        power=POWER,
        ratio=len(b) / len(a),
        alternative="larger",
    )
    return float(d) * sd


def paired_sensitivity(diff: pd.Series) -> float:
    """The same for a one-sample t test on the per-day differences."""
    if len(diff) < 2:
        return NAN
    d = tt_solve_power(
        effect_size=None, nobs=len(diff), alpha=ALPHA, power=POWER, alternative="larger"
    )
    return float(d) * float(diff.std(ddof=1))


# ── Hypotheses ──────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Hypothesis:
    key: str
    claim: str
    test: str
    alternative: str  # scipy's, for the one-sided test of A against B
    claimed_sign: int  # the sign of mean(A) - mean(B) the claim predicts
    a_label: str
    b_label: str
    effect: str  # what the mean difference measures, in words


HYPOTHESES = {
    "H1a": Hypothesis(
        "H1a",
        "Put spreads do worse on deep-negative G days than on the other days",
        "Mann-Whitney U",
        "less",
        -1,
        "deep negative",
        "other days",
        "mean put-spread day P&L on deep-negative days minus the other days'",
    ),
    "H1b": Hypothesis(
        "H1b",
        "On deep-negative G days, put spreads do worse than call spreads",
        "Wilcoxon signed-rank",
        "less",
        -1,
        "put spread",
        "call spread",
        "mean of put minus call day P&L on deep-negative days",
    ),
    "H2": Hypothesis(
        "H2",
        "Condors do better on positive-G days than on negative-G days",
        "Mann-Whitney U",
        "greater",
        1,
        "positive",
        "negative",
        "mean condor day P&L on positive days minus negative days'",
    ),
    "H3": Hypothesis(
        "H3",
        "The H3 management rule beats holding put spreads to 14:30",
        "Wilcoxon signed-rank",
        "greater",
        1,
        "managed",
        "held",
        "mean of managed minus held put-spread day P&L on the days H3 fired",
    ),
}


@dataclass(frozen=True)
class Result:
    key: str
    paired: bool
    n: int  # group A's days, or the pairs
    n_b: int  # group B's days; 0 when paired
    n_zero: int  # zero differences Wilcoxon drops; 0 when unpaired
    mean_a: float
    mean_b: float
    diff: float  # mean(A) - mean(B); paired: the mean difference
    p: float
    interval: tuple[float, float] | None
    centre: float  # the mean of the resampled differences; NaN with no interval
    sd: float  # pooled (unpaired) or of the differences (paired)
    sensitivity: float


def _mean(values: pd.Series) -> float:
    return float(values.mean()) if len(values) else NAN


def _summarize(means: np.ndarray | None) -> tuple[tuple[float, float] | None, float]:
    """The interval and the centre of a set of resampled differences."""
    if means is None:
        return None, NAN
    return _interval(means), float(means.mean())


def ranks_disagree(result: Result, claimed_sign: int) -> bool:
    """Whether the mean difference and the one-sided rank test point opposite
    ways: the mean has the claimed sign while p > 0.5, or the other sign while
    p < 0.5. A few large days set a mean; the rank tests weigh every day alike."""
    if math.isnan(result.p) or math.isnan(result.diff) or result.p == 0.5:
        return False
    return bool(np.sign(result.diff) == claimed_sign) != bool(result.p < 0.5)


def evaluate(key: str, days: pd.DataFrame) -> Result:
    """One hypothesis on one sample's day frame (one row per date, its G
    `bucket`, the day P&L columns and `h3_fired`). Missing-G days never count."""
    hypothesis = HYPOTHESES[key]
    days = days.loc[days["bucket"] != MISSING].sort_index()
    put = days[col("put_spread", HOLD_1430)]
    if key == "H1a":
        deep = days["bucket"] == DEEP
        return _unpaired(hypothesis, put[deep], put[~deep])
    if key == "H1b":
        deep = days["bucket"] == DEEP
        return _paired(
            hypothesis, put[deep], days.loc[deep, col("call_spread", HOLD_1430)]
        )
    if key == "H2":
        condor = days[col("condor", HOLD_1430)]
        positive = days["bucket"] == POSITIVE
        return _unpaired(hypothesis, condor[positive], condor[~positive])
    fired = days["h3_fired"].astype(bool)
    managed = days.loc[fired, col("put_spread", manage.H3_MANAGED)]
    return _paired(hypothesis, managed, put[fired])


def _unpaired(hypothesis: Hypothesis, a: pd.Series, b: pd.Series) -> Result:
    p = NAN
    if len(a) and len(b):
        p = float(stats.mannwhitneyu(a, b, alternative=hypothesis.alternative).pvalue)
    interval, centre = _summarize(unpaired_resamples(a, b))
    return Result(
        hypothesis.key,
        False,
        len(a),
        len(b),
        0,
        _mean(a),
        _mean(b),
        _mean(a) - _mean(b),
        p,
        interval,
        centre,
        pooled_sd(a, b),
        unpaired_sensitivity(a, b),
    )


def _paired(hypothesis: Hypothesis, a: pd.Series, b: pd.Series) -> Result:
    diff = a - b
    diff = diff.mask(diff.abs() <= ZERO_TOLERANCE, 0.0)
    zeros = int((diff == 0).sum())
    p = NAN
    if len(diff) > zeros:
        p = float(
            stats.wilcoxon(
                diff, zero_method="wilcox", alternative=hypothesis.alternative
            ).pvalue
        )
    interval, centre = _summarize(paired_resamples(diff))
    return Result(
        hypothesis.key,
        True,
        len(diff),
        0,
        zeros,
        _mean(a),
        _mean(b),
        _mean(diff),
        p,
        interval,
        centre,
        float(diff.std(ddof=1)) if len(diff) > 1 else NAN,
        paired_sensitivity(diff),
    )


def bh(pvalues: Sequence[float]) -> tuple[list[float], list[bool]]:
    """Benjamini-Hochberg q-values and passes at q = 0.10. A missing p is left
    out of the family and fails."""
    p = np.asarray(pvalues, dtype=float)
    q = np.full(len(p), NAN)
    passes = [False] * len(p)
    present = np.flatnonzero(~np.isnan(p))
    if len(present):
        reject, adjusted, _, _ = multipletests(p[present], alpha=BH_Q, method="fdr_bh")
        q[present] = adjusted
        for position, passed in zip(present, reject):
            passes[position] = bool(passed)
    return q.tolist(), passes


def verdict(passes: bool, oos_diff: float, is_diff: float, claimed_sign: int) -> str:
    """The spec's fixed verdict. "Same sign" is read as the sign the claim
    predicts, on both samples: an effect against the claim on both is not
    suggestive of it."""
    if not all(np.sign(diff) == claimed_sign for diff in (oos_diff, is_diff)):
        return NOT_SUPPORTED
    return SUPPORTED if passes else SUGGESTIVE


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


# ── Formatting ──────────────────────────────────────────────────────────────


def _money(value: float) -> str:
    return "n/a" if pd.isna(value) else f"{value:,.2f}"


def _dollars(value: float) -> str:
    if pd.isna(value):
        return "n/a"
    return f"{'-' if value < 0 else ''}${abs(value):,.2f}"


def _share(part: int, whole: int) -> str:
    return "n/a" if whole == 0 else f"{100 * part / whole:.1f}%"


def _pvalue(p: float) -> str:
    if pd.isna(p):
        return "n/a"
    return "<0.001" if p < 0.001 else f"{p:.3f}"


def _table(headers: Sequence[str], rows: Sequence[Sequence[str]]) -> list[str]:
    lines = [
        "| " + " | ".join(headers) + " |",
        "|" + "|".join("---" for _ in headers) + "|",
    ]
    lines += ["| " + " | ".join(row) + " |" for row in rows]
    return [*lines, ""]


def _win(c: Cell) -> str:
    return f"{_share(c.wins, c.trades)} of {c.trades}"


def _cell_values(c: Cell) -> list[str]:
    """Days, mean, median and win rate; a cell over fewer than 3 days shows its
    day count only, since its values would be one or two days'."""
    if 0 < c.days < MIN_TRACKED_DAYS:
        return [str(c.days), "–", "–", "–"]
    return [str(c.days), _money(c.mean), _money(c.median), _win(c)]


def _rows(trades: pd.DataFrame, **match) -> pd.DataFrame:
    mask = np.ones(len(trades), dtype=bool)
    for name, value in match.items():
        if isinstance(value, (list, tuple, set)):
            mask &= trades[name].isin(list(value)).to_numpy()
        else:
            mask &= (trades[name] == value).to_numpy()
    return trades.loc[mask]


def _v_label(tercile: str, cuts: tuple[float, float]) -> str:
    low, high = cuts
    return {
        V_LOW: f"low (≤ {low:.2f})",
        V_MIDDLE: f"middle ({low:.2f}–{high:.2f}]",
        V_HIGH: f"high (> {high:.2f})",
        MISSING: "missing",
    }[tercile]


DAY_HEADERS = ["Days", "Mean $/day", "Median $/day", "Win (definition 3)"]
WIN_NOTE = (
    "Win is definition 3: a trade's net P&L ≥ 0 at the 14:30 mid exit, over the "
    "traded entries. Mean and median are of the day P&L (the sum of the day's "
    "three entries, a skipped entry counting $0)."
)


# ── The tracked report ──────────────────────────────────────────────────────


def tracked_report(analysis: Analysis, run_date: str) -> str:
    """The public report: aggregates only, no date but the bounds and run date."""
    lines = [
        f"# Credit-spread backtest by morning regime: report, run {run_date}",
        "",
        "Built by `ml/src/spread_regime/report.py` from the Phase 3 trades and the "
        "Phase 2 day readings, under the credit-spread regime backtest spec in "
        "`docs/superpowers/specs/`. Aggregates only: the repo is public, so every "
        "per-day table is in a local companion file that is never committed.",
        "",
    ]
    lines += _plain_language(analysis)
    lines += _worked_example(analysis)
    lines += _setup(analysis)
    lines += _hypotheses(analysis)
    lines += [
        "## Descriptive sections",
        "",
        "Every section below is descriptive, no test. " + WIN_NOTE + " A cell over "
        f"fewer than {MIN_TRACKED_DAYS} days shows its day count only (–), since its "
        "values would be one or two days' own.",
        "",
    ]
    for section in (
        _by_entry_and_bucket,
        _by_v_tercile,
        _hold_vs_settlement,
        _stop_vs_hold,
        _cost,
        _mae,
        _skips,
        _strike_distance,
        _alignment,
        _clips,
        _trailing,
        _port,
        _settlement_gap,
    ):
        lines += section(analysis)
    lines += _notes()
    return "\n".join(lines).rstrip() + "\n"


def _headline(analysis: Analysis, sample: Sample, structure: str) -> Cell:
    rows = _rows(
        analysis.trades, sample=sample.name, structure=structure, exit_policy=HOLD_1430
    )
    return cell(rows)


def _plain_language(analysis: Analysis) -> list[str]:
    oos = OOS_SAMPLE
    n_oos = int((analysis.days["sample"] == oos.name).sum())
    lines = [
        "## In plain words",
        "",
        "Each trading day, three 0DTE SPXW trades were sold at 9:00, 10:00 and "
        "11:00 CT: a put credit spread with its short leg nearest 10 delta, the "
        "same on the call side, and the two together as an iron condor, each 10 "
        f"points wide. Each was bought back at {EXIT_CLOCK} CT at mid, paying "
        f"${FEE_PER_CONTRACT:.2f} a contract each way. A day's result is the sum of "
        "its three entries. The question: does the morning gamma reading (G, known "
        "at 08:50) separate the days that paid from the days that gave it back?",
        "",
        f"Out of sample ({oos.start} to {oos.end}, {n_oos} days), held to "
        f"{EXIT_CLOCK} at mid, net of fees:",
        "",
    ]
    for structure in STRUCTURES:
        c = _headline(analysis, oos, structure)
        lines.append(
            f"- the {STRUCTURE_LABELS[structure]} averaged {_dollars(c.mean)} a day "
            f"(median {_dollars(c.median)}); {_share(c.wins, c.trades)} of its "
            f"{c.trades} trades were wins (net ≥ 0)."
        )
    lines += ["", "The four regime hypotheses, one-sided, judged out of sample:", ""]
    for key, hypothesis in HYPOTHESES.items():
        oos_result = analysis.results[(oos.name, key)]
        is_result = analysis.results[(IS_SAMPLE.name, key)]
        line = (
            f"- **{key}**: {hypothesis.claim}. Out of sample the {hypothesis.effect} "
            f"was {_dollars(oos_result.diff)} (one-sided p {_pvalue(oos_result.p)}, "
            f"BH q {_pvalue(analysis.q[key])}); in sample it was "
            f"{_dollars(is_result.diff)} (p {_pvalue(is_result.p)}). Verdict: "
            f"**{analysis.verdicts[key]}**."
        )
        split = [
            f"{sample.name} (p {_pvalue(analysis.results[(sample.name, key)].p)})"
            for sample in SAMPLES
            if ranks_disagree(
                analysis.results[(sample.name, key)], hypothesis.claimed_sign
            )
        ]
        if split:
            line += (
                " Its mean and its rank test point opposite ways in "
                + " and ".join(split)
                + ": a few large days set the mean."
            )
        lines.append(line)
    lines += [
        "",
        "The verdict reads the sign of each mean difference, as the rule fixes it, "
        "while the tests rank the days. A verdict of not supported on a small "
        "bucket means too little data as often as no effect: the sensitivity "
        "lines under the hypotheses table say what each sample size could have "
        "detected.",
        "",
    ]
    return lines


def _worked_example(analysis: Analysis) -> list[str]:
    held = _rows(
        analysis.trades,
        sample=OOS_SAMPLE.name,
        structure="put_spread",
        exit_policy=HOLD_1430,
        skipped=False,
    )
    lines = [
        "## Worked example",
        "",
        "Built from out-of-sample aggregates, not from any one day's trade (the "
        "companion file walks through a real one).",
        "",
    ]
    if held.empty:
        return [*lines, "No out-of-sample put spread traded.", ""]
    wins = held.loc[held["pnl_net_mid"] >= 0]
    losses = held.loc[held["pnl_net_mid"] < 0]
    credit = float(held["credit_mid"].median())
    fees = 2 * 2 * FEE_PER_CONTRACT
    text = (
        f"The median out-of-sample put spread sold for {credit:.2f} points at mid, "
        f"{_dollars(credit * POINT_DOLLARS)} on a 1-lot. Its two legs, opened and "
        f"closed at ${FEE_PER_CONTRACT:.2f} a contract, cost {_dollars(fees)}. Its "
        f"risk is the {WIDTH:g}-point width less the credit, "
        f"{_dollars((WIDTH - credit) * POINT_DOLLARS)}. Of the {len(held)} put "
        f"spreads held to {EXIT_CLOCK}, {_share(len(wins), len(held))} were wins."
    )
    if len(wins):
        text += (
            f" The median winner was bought back for "
            f"{float(wins['debit_mid'].median()):.2f} points and netted "
            f"{_dollars(float(wins['pnl_net_mid'].median()))}."
        )
    if len(losses):
        text += (
            " The median loser netted "
            f"{_dollars(float(losses['pnl_net_mid'].median()))}"
            f" (its 10th percentile {_dollars(float(losses['pnl_net_mid'].quantile(0.1)))})."
        )
    text += (
        f" Over all of them the mean trade netted "
        f"{_dollars(float(held['pnl_net_mid'].mean()))}."
    )
    return [*lines, text, ""]


def _setup(analysis: Analysis) -> list[str]:
    days = analysis.days
    low, high = analysis.v_cuts
    is_g = int(((days["sample"] == IS_SAMPLE.name) & days["g_norm"].notna()).sum())
    lines = [
        "## Setup",
        "",
        *_table(
            ["Item", "Value"],
            [
                [
                    "Win",
                    "definition 3: a trade's net P&L ≥ 0 at the 14:30 mid exit",
                ],
                [
                    "Exit",
                    f"buy back at {EXIT_CLOCK} CT at mid (the comparison exits, "
                    "settlement, the 2x stop and H3, are labeled where they appear)",
                ],
                [
                    "Fills",
                    "mid is the headline; natural (sell at the bid, buy at the ask) "
                    "is the cost check",
                ],
                [
                    "Fee",
                    f"${FEE_PER_CONTRACT:.2f} per contract per open or close: "
                    f"${4 * FEE_PER_CONTRACT:.2f} a spread and "
                    f"${8 * FEE_PER_CONTRACT:.2f} a condor held to {EXIT_CLOCK}; "
                    "no exit fee at settlement",
                ],
                ["Day unit", "the sum of the 3 entries; a skipped entry is $0"],
                *[
                    [
                        f"{sample.name} ({sample.label})",
                        f"{sample.start} to {sample.end}: "
                        f"{int((days['sample'] == sample.name).sum())} simulated days",
                    ]
                    for sample in SAMPLES
                ],
                ["Excluded", _excluded_text(analysis.excluded)],
                [
                    "Deep-negative cut",
                    f"G_norm ≤ {analysis.deep_cut:.4f}, the 12th percentile "
                    f"(numpy linear) of the {is_g} IS days with a G reading, frozen",
                ],
                [
                    "VIX1D terciles",
                    f"open ≤ {low:.2f} / ≤ {high:.2f} / above, from the IS days "
                    "(numpy linear), frozen",
                ],
                [
                    "Pricing alignment",
                    "every leg's bid and ask is moved to the spot at the pricing "
                    "minute by its quote trade's delta x (spot now − spot at that "
                    "trade), floored at 0 (the owner's ruling); strikes, stale and "
                    "unusable checks use raw quotes. The unaligned 14:30 P&L is "
                    "kept as a sensitivity (section 9)",
                ],
            ],
        ),
        "G buckets: positive is G_norm > 0, deep negative is at or below the cut, "
        "mild negative is in between. A day with no G reading is `missing`: it is "
        "counted and kept out of every test, H3 included, and out of the "
        "by-bucket tables.",
        "",
    ]
    rows = []
    for sample in SAMPLES:
        here = days.loc[days["sample"] == sample.name]
        counts = here["bucket"].value_counts()
        terciles = here["v_tercile"].value_counts()
        rows.append(
            [
                sample.name,
                *[str(int(counts.get(b, 0))) for b in (*G_BUCKETS, MISSING)],
                *[str(int(terciles.get(t, 0))) for t in (*V_TERCILES, MISSING)],
                str(len(here)),
            ]
        )
    lines += _table(
        [
            "Sample",
            "G positive",
            "G mild negative",
            "G deep negative",
            "G missing",
            "V low",
            "V middle",
            "V high",
            "V missing",
            "Days",
        ],
        rows,
    )
    return lines


def _excluded_text(excluded: pd.DataFrame) -> str:
    if excluded.empty:
        return "none"
    counts = excluded.groupby(["sample", "reason"], sort=True).size()
    return "; ".join(
        f"{sample}: {reason}, {int(n)} day{'s' if n != 1 else ''}"
        for (sample, reason), n in counts.items()
    )


def _hypotheses(analysis: Analysis) -> list[str]:
    oos, is_ = OOS_SAMPLE.name, IS_SAMPLE.name
    rows = []
    for key, hypothesis in HYPOTHESES.items():
        out = analysis.results[(oos, key)]
        ins = analysis.results[(is_, key)]
        rows.append(
            [
                key,
                hypothesis.claim,
                f"{hypothesis.test}, {hypothesis.alternative}",
                _sizes(out),
                _money(out.diff),
                format_interval(out.interval),
                _pvalue(out.p),
                _pvalue(analysis.q[key]),
                "pass" if analysis.passes[key] else "fail",
                _sizes(ins),
                _money(ins.diff),
                format_interval(ins.interval),
                _pvalue(ins.p),
                analysis.verdicts[key],
            ]
        )
    lines = [
        "## Hypotheses",
        "",
        "Hold to 14:30 at mid, net; H3 pairs the managed put spread with the held "
        f"one. OOS is the headline; IS ({IS_SAMPLE.label}) is beside it. Mean "
        "difference = mean(A) − mean(B) in $/day (paired: the mean per-day "
        f"difference); the interval is a {INTERVAL_PCT:g}% moving-block bootstrap "
        f"({RESAMPLES:,} resamples, {BLOCK_DAYS}-day blocks, seed {SEED}). "
        f"BH runs over the four OOS p-values at q = {BH_Q:.2f}; IS shows raw p only.",
        "",
        *_table(
            [
                "#",
                "Claim",
                "Test (one-sided)",
                "OOS days",
                "OOS mean diff $/day",
                "OOS 90% interval",
                "OOS p",
                "OOS q (BH)",
                f"BH q ≤ {BH_Q:.2f}",
                "IS days",
                "IS mean diff $/day",
                "IS 90% interval",
                "IS p",
                "Verdict",
            ],
            rows,
        ),
        "Group means ($/day), A against B:",
        "",
    ]
    for key, hypothesis in HYPOTHESES.items():
        parts = []
        for sample in SAMPLES:
            r = analysis.results[(sample.name, key)]
            parts.append(
                f"{sample.name} {hypothesis.a_label} {_money(r.mean_a)}, "
                f"{hypothesis.b_label} {_money(r.mean_b)}"
            )
        lines.append(f"- {key}: " + "; ".join(parts) + ".")
    lines += ["", "Sensitivity (approximate), out of sample:", ""]
    for key in HYPOTHESES:
        r = analysis.results[(oos, key)]
        if r.paired:
            basis = "a one-sample t on the per-day differences, whose SD is"
            size = f"{r.n} paired days"
        else:
            basis = "a two-sample t with the pooled SD of the two groups,"
            size = f"{r.n} against {r.n_b} days"
        lines.append(
            f"- {key}: with {size}, the smallest difference in mean day P&L "
            f"detectable at one-sided α = {ALPHA:.2f} and {POWER:.0%} power is about "
            f"{_dollars(r.sensitivity)} a day ({basis} {_dollars(r.sd)})."
        )
    lines += _bootstrap_check(analysis)
    lines += _means_and_ranks(analysis)
    lines += [
        'Wilcoxon drops zero differences (scipy\'s zero_method="wilcox"; a '
        f"difference within {ZERO_TOLERANCE:g} dollars of 0 counts as zero): "
        + "; ".join(
            f"{key} {sample.name} {analysis.results[(sample.name, key)].n_zero} of "
            f"{analysis.results[(sample.name, key)].n}"
            for key in HYPOTHESES
            if HYPOTHESES[key].test.startswith("Wilcoxon")
            for sample in SAMPLES
        )
        + ". Under H3 a day whose put entries all skipped before the fire differs "
        "by zero.",
        "",
        *_h3_fires(analysis),
        "Verdict rule, fixed before the run: **Supported** passes BH on OOS and "
        "its OOS and IS mean differences have the same sign; **Suggestive** has the "
        "same sign on both but does not pass; **Not supported** is anything else. "
        '"The same sign" is read as the sign the claim predicts: an effect that '
        "runs against the claim in both samples is not suggestive of it.",
        "",
        "The I series that drives H3 is built from trade IVs near spot, not the "
        "live panel's Schwab mid IVs, and the optional live comparison was not run, "
        "so H3 tests the tape-built rule, not the panel's.",
        "",
    ]
    return lines


def _bootstrap_check(analysis: Analysis) -> list[str]:
    """Each interval's resampled centre beside its mean difference."""
    lines = [
        "",
        "Bootstrap check. A block starts at any of the first n − 4 days of a "
        "group in date order, so a day among the first or last four sits in fewer "
        "blocks than a middle day (the first and last day in one start each, a "
        "middle day in five). A large day near either end of a small group then "
        "weighs less in the resamples than in the mean, and the interval sits off "
        "the mean difference. The resampled centre (the mean of the resampled "
        "differences) shows where that happens:",
        "",
    ]
    for key in HYPOTHESES:
        parts = []
        for sample in SAMPLES:
            r = analysis.results[(sample.name, key)]
            centre = "no interval" if r.interval is None else _money(r.centre)
            parts.append(
                f"{sample.name} mean difference {_money(r.diff)}, centre {centre}"
            )
        lines.append(f"- {key}: " + "; ".join(parts) + ".")
    return [*lines, ""]


def _means_and_ranks(analysis: Analysis) -> list[str]:
    """The samples where a mean difference and its rank test point opposite ways."""
    split = []
    for key, hypothesis in HYPOTHESES.items():
        for sample in SAMPLES:
            r = analysis.results[(sample.name, key)]
            if ranks_disagree(r, hypothesis.claimed_sign):
                split.append(
                    f"{key} {sample.name} (mean difference {_money(r.diff)}, "
                    f"one-sided p {_pvalue(r.p)})"
                )
    if not split:
        return ["Every mean difference points the same way as its rank test.", ""]
    return [
        "Means and ranks point opposite ways on "
        + "; ".join(split)
        + ". There the mean has the claimed sign while the one-sided rank test "
        "leans the other way (p > 0.5), or the reverse: a few large days set the "
        "mean, while the rank test weighs every day alike. The verdict reads the "
        "means' signs, as the rule fixes it.",
        "",
    ]


def _sizes(result: Result) -> str:
    if result.paired:
        return f"{result.n} pairs ({result.n_zero} zero)"
    return f"{result.n} vs {result.n_b}"


def _h3_fires(analysis: Analysis) -> list[str]:
    rows = []
    for sample in SAMPLES:
        days = analysis.days.loc[analysis.days["sample"] == sample.name]
        reasons = days["h3_fire_reason"].value_counts()
        h3 = _rows(analysis.trades, sample=sample.name, exit_policy=manage.H3_MANAGED)
        closed = int((~h3["skipped"] & h3["h3_fire_time"].notna()).sum())
        rows.append(
            [
                sample.name,
                str(len(days)),
                str(int(days["h3_fired"].sum())),
                *[str(int(reasons.get(r, 0))) for r in ("R", "I", "R+I")],
                str(int((h3["skip_reason"] == manage.H3_SKIP).sum())),
                str(closed),
            ]
        )
    return [
        "H3 fires (descriptive): the firing time is 11:00 for R and the minute "
        "after an I break.",
        "",
        *_table(
            [
                "Sample",
                "Days",
                "H3 fired",
                "R",
                "I",
                "R and I at once",
                "Put entries skipped (h3_skip)",
                "Put spreads closed early",
            ],
            rows,
        ),
    ]


# ── Descriptive sections (tracked) ──────────────────────────────────────────


def _section(number: int, title: str, note: str = "") -> list[str]:
    lines = [f"### {number}. {title} (descriptive, no test)", ""]
    return [*lines, note, ""] if note else lines


def _by_entry_and_bucket(analysis: Analysis) -> list[str]:
    lines = _section(
        1,
        "Each structure × entry time × G bucket",
        f'Held to {EXIT_CLOCK} at mid, net. "All three" is the day P&L.',
    )
    for sample in SAMPLES:
        rows = []
        here = _rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for structure in STRUCTURES:
            for entry in (*ENTRIES, None):
                for bucket in G_BUCKETS:
                    match = {"structure": structure, "bucket": bucket}
                    if entry is not None:
                        match["entry"] = entry
                    rows.append(
                        [
                            STRUCTURE_LABELS[structure],
                            entry or "all three",
                            BUCKET_LABELS[bucket],
                            *_cell_values(cell(_rows(here, **match))),
                        ]
                    )
        lines += [f"{sample.name} ({sample.start} to {sample.end}):", ""]
        lines += _table(["Structure", "Entry", "G bucket", *DAY_HEADERS], rows)
    return lines


def _by_v_tercile(analysis: Analysis) -> list[str]:
    low, high = analysis.v_cuts
    lines = _section(
        2,
        "VIX1D open terciles",
        f"Cuts from the IS days, frozen: {low:.2f} and {high:.2f}. Day P&L held "
        f"to {EXIT_CLOCK} at mid, net.",
    )
    rows = []
    for sample in SAMPLES:
        here = _rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for tercile in (*V_TERCILES, MISSING):
            if tercile == MISSING and not (here["v_tercile"] == MISSING).any():
                continue
            for structure in STRUCTURES:
                c = cell(_rows(here, structure=structure, v_tercile=tercile))
                rows.append(
                    [
                        sample.name,
                        _v_label(tercile, analysis.v_cuts),
                        STRUCTURE_LABELS[structure],
                        *_cell_values(c),
                    ]
                )
    return lines + _table(["Sample", "VIX1D open", "Structure", *DAY_HEADERS], rows)


def _hold_vs_settlement(analysis: Analysis) -> list[str]:
    lines = _section(
        3,
        f"{EXIT_CLOCK} exit against settlement, by G bucket",
        "Settlement values each spread at its intrinsic value at the tape's last "
        "SPX print before 15:00, with no exit fee; it is a comparison exit. Its win "
        "column is net ≥ 0 at settlement, not definition 3.",
    )
    rows = []
    for sample in SAMPLES:
        here = _rows(analysis.trades, sample=sample.name)
        for bucket in (*G_BUCKETS, None):
            for structure in STRUCTURES:
                match = {"structure": structure}
                if bucket is not None:
                    match["bucket"] = bucket
                hold = cell(_rows(here, exit_policy=HOLD_1430, **match))
                settle = cell(_rows(here, exit_policy=SETTLEMENT, **match))
                values = _cell_values(hold) + _cell_values(settle)[1:]
                shown = hold.days >= MIN_TRACKED_DAYS
                rows.append(
                    [
                        sample.name,
                        BUCKET_LABELS[bucket] if bucket else "all days",
                        STRUCTURE_LABELS[structure],
                        *values,
                        _money(settle.mean - hold.mean) if shown else "–",
                    ]
                )
    headers = [
        "Sample",
        "G bucket",
        "Structure",
        "Days",
        "14:30 mean",
        "14:30 median",
        "14:30 win (def. 3)",
        "Settlement mean",
        "Settlement median",
        "Settlement net ≥ 0",
        "Settlement − 14:30 mean",
    ]
    return lines + _table(headers, rows)


def _stop_vs_hold(analysis: Analysis) -> list[str]:
    lines = _section(
        4,
        f"The {manage.STOP_MULTIPLE:g}x stop against holding to {EXIT_CLOCK}",
        "The stop closes each spread (each side of a condor too) at mid at the "
        f"first marked minute whose mid debit is ≥ {manage.STOP_MULTIPLE:g}x its "
        f"mid entry credit, else at {EXIT_CLOCK}. Its win column is net ≥ 0 under "
        "the stop, not definition 3. Stopped counts spreads (condor sides).",
    )
    rows = []
    for sample in SAMPLES:
        here = _rows(analysis.trades, sample=sample.name)
        for structure, sides in STRUCTURES.items():
            hold = cell(_rows(here, structure=structure, exit_policy=HOLD_1430))
            stop_rows = _rows(here, structure=structure, exit_policy=manage.STOP_2X)
            stop = cell(stop_rows)
            traded = stop_rows.loc[~stop_rows["skipped"]]
            stopped = sum(int(traded[f"{side}_stopped"].sum()) for side in sides)
            spreads = len(traded) * len(sides)
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    *_cell_values(hold),
                    *_cell_values(stop)[1:],
                    f"{stopped} of {spreads} ({_share(stopped, spreads)})",
                ]
            )
    headers = [
        "Sample",
        "Structure",
        "Days",
        "14:30 mean",
        "14:30 median",
        "14:30 win (def. 3)",
        "Stop mean",
        "Stop median",
        "Stop net ≥ 0",
        "Stopped",
    ]
    return lines + _table(headers, rows)


def _cost(analysis: Analysis) -> list[str]:
    lines = _section(
        5,
        "Mid against natural fills, and the headline at natural",
        "Natural sells at the bid and buys at the ask on both ends. Mid − natural "
        "is the bid/ask cost a day would give back with fills at the far side. "
        "The natural win column is net ≥ 0 at natural, not definition 3.",
    )
    rows = []
    for sample in SAMPLES:
        here = _rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for structure in STRUCTURES:
            rows_s = _rows(here, structure=structure)
            mid = cell(rows_s)
            nat = cell(rows_s, "pnl_net_nat")
            traded = rows_s.loc[~rows_s["skipped"]]
            per_trade = _mean(traded["pnl_net_mid"] - traded["pnl_net_nat"])
            shown = mid.days >= MIN_TRACKED_DAYS
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    *_cell_values(mid),
                    *_cell_values(nat)[1:],
                    _money(mid.mean - nat.mean) if shown else "–",
                    _money(per_trade) if shown else "–",
                ]
            )
    headers = [
        "Sample",
        "Structure",
        "Days",
        "Mid mean",
        "Mid median",
        "Mid win (def. 3)",
        "Natural mean",
        "Natural median",
        "Natural net ≥ 0",
        "Cost $/day",
        "Cost $/trade",
    ]
    return lines + _table(headers, rows)


def _mae(analysis: Analysis) -> list[str]:
    lines = _section(
        6,
        "MAE by structure and G bucket",
        "MAE is the worst marked mid P&L (gross) between entry and the "
        f"{EXIT_CLOCK} exit, over the traded entries; a condor sums its sides.",
    )
    rows = []
    for sample in SAMPLES:
        here = _rows(
            analysis.trades, sample=sample.name, exit_policy=HOLD_1430, skipped=False
        )
        for structure in STRUCTURES:
            for bucket in G_BUCKETS:
                cell_rows = _rows(here, structure=structure, bucket=bucket)
                mae = cell_rows["mae_mid"].dropna()
                c = cell(cell_rows)
                days_n = cell_rows["date"].nunique()
                if 0 < days_n < MIN_TRACKED_DAYS or mae.empty:
                    values = ["–", "–", "–", "–"]
                else:
                    values = [
                        _money(float(mae.mean())),
                        _money(float(mae.median())),
                        _money(float(mae.quantile(0.10))),
                        _win(c),
                    ]
                rows.append(
                    [
                        sample.name,
                        STRUCTURE_LABELS[structure],
                        BUCKET_LABELS[bucket],
                        str(days_n),
                        str(len(cell_rows)),
                        *values,
                    ]
                )
    headers = [
        "Sample",
        "Structure",
        "G bucket",
        "Days",
        "Trades",
        "Mean MAE $",
        "Median MAE $",
        "p10 MAE $",
        "Win (def. 3)",
    ]
    return lines + _table(headers, rows)


def _skips(analysis: Analysis) -> list[str]:
    lines = _section(
        7,
        "Skip counts by reason",
        f"The {EXIT_CLOCK} rows carry every entry skip; the other policies repeat "
        "them, so they list only the skips of their own (an entry that traded under "
        f"{EXIT_CLOCK}). A condor's reason names the side that skipped it.",
    )
    trades = analysis.trades
    names = [sample.name for sample in SAMPLES]
    skipped = trades.loc[trades["skipped"] & trades["sample"].isin(names)]
    hold_keys = pd.MultiIndex.from_frame(
        skipped.loc[skipped["exit_policy"] == HOLD_1430, ["date", "entry", "structure"]]
    )
    own = pd.MultiIndex.from_frame(skipped[["date", "entry", "structure"]])
    keep = (skipped["exit_policy"] == HOLD_1430).to_numpy() | ~own.isin(hold_keys)
    skipped = skipped.loc[keep]
    rows = []
    groups = skipped.groupby(
        ["sample", "exit_policy", "structure", "skip_reason"], sort=False
    )
    order = {name: i for i, name in enumerate(s.name for s in SAMPLES)}
    policy_order = {name: i for i, name in enumerate(POLICY_LABELS)}
    structure_order = {name: i for i, name in enumerate(STRUCTURES)}
    keys = sorted(
        groups.groups,
        key=lambda k: (order[k[0]], policy_order[k[1]], structure_order[k[2]], k[3]),
    )
    for sample, policy, structure, reason in keys:
        group = groups.get_group((sample, policy, structure, reason))
        counts = group["entry"].value_counts()
        rows.append(
            [
                sample,
                POLICY_LABELS[policy],
                STRUCTURE_LABELS[structure],
                reason,
                *[str(int(counts.get(entry, 0))) for entry in ENTRIES],
                str(len(group)),
            ]
        )
    if not rows:
        return [*lines, "No entry skipped.", ""]
    headers = ["Sample", "Policy", "Structure", "Reason", *ENTRIES, "Total"]
    return lines + _table(headers, rows)


def _strike_distance(analysis: Analysis) -> list[str]:
    lines = _section(
        8,
        "Chosen short strikes' distance from spot",
        "Points between the short strike chosen at the entry and the entry spot, "
        "a check on UW's deltas; every entry that found a short, traded or not.",
    )
    rows = []
    for sample in SAMPLES:
        here = _rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for side in ("put", "call"):
            spreads = _rows(here, structure=f"{side}_spread")
            for entry in ENTRIES:
                at = _rows(spreads, entry=entry)
                distance = (at[f"{side}_short"] - at["spot_entry"]).abs().dropna()
                if distance.empty:
                    rows.append([sample.name, side, entry, "0", "n/a", "n/a"])
                    continue
                q1, median, q3 = distance.quantile([0.25, 0.5, 0.75])
                rows.append(
                    [
                        sample.name,
                        side,
                        entry,
                        str(len(distance)),
                        f"{median:.1f}",
                        f"{q1:.1f}–{q3:.1f}",
                    ]
                )
    headers = ["Sample", "Side", "Entry", "Strikes", "Median pts", "IQR pts"]
    return lines + _table(headers, rows)


def _alignment(analysis: Analysis) -> list[str]:
    lines = _section(
        9,
        "Alignment sensitivity",
        f"Traded {EXIT_CLOCK} rows priced with the spot alignment (the headline) "
        "against the same mid prices without it. A row moves when its net P&L "
        f"changes by more than {ALIGN_MOVE_POINTS:g} point "
        f"({_dollars(ALIGN_MOVE_POINTS * POINT_DOLLARS)}).",
    )
    rows = []
    for sample in SAMPLES:
        summary = alignment_summary(_rows(analysis.trades, sample=sample.name))
        for structure in STRUCTURES:
            if structure not in summary.index:
                continue
            s = summary.loc[structure]
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    str(int(s["trades"])),
                    _money(s["total_aligned"]),
                    _money(s["total_unaligned"]),
                    _money(s["mean_aligned"]),
                    _money(s["mean_unaligned"]),
                    _money(s["mean_move"]),
                    str(int(s["moved"])),
                ]
            )
    headers = [
        "Sample",
        "Structure",
        "Trades",
        "Total aligned $",
        "Total unaligned $",
        "Mean aligned $/trade",
        "Mean unaligned $/trade",
        "Mean aligned − unaligned",
        f"Moving > {ALIGN_MOVE_POINTS:g} pt",
    ]
    return lines + _table(headers, rows)


def _clips(analysis: Analysis) -> list[str]:
    lines = _section(
        10,
        "Clipped closes",
        f"A debit to close is clipped to [0, {WIDTH:g}] points. Rows counts the "
        "rows with a clip (the per-row flags); the below-0 and above-10 columns "
        "count clip events, where a condor counts each clipped side and then its "
        "total.",
    )
    rows = []
    for sample in SAMPLES:
        here = _rows(analysis.trades, sample=sample.name)
        for policy in PATH_POLICIES:
            for structure in STRUCTURES:
                r = _rows(here, exit_policy=policy, structure=structure)
                if r.empty:
                    continue
                rows.append(
                    [
                        sample.name,
                        POLICY_LABELS[policy],
                        STRUCTURE_LABELS[structure],
                        str(len(r)),
                        str(int(r["clipped_mid"].sum())),
                        str(int(r["clipped_nat"].sum())),
                        *[
                            str(int(r[f"clips_{edge}_{pricing}"].sum()))
                            for pricing in ("mid", "nat")
                            for edge in ("below_0", "above_10")
                        ],
                    ]
                )
    headers = [
        "Sample",
        "Policy",
        "Structure",
        "Rows",
        "Rows clipped, mid",
        "Rows clipped, natural",
        "Events below 0, mid",
        "Events above 10, mid",
        "Events below 0, natural",
        "Events above 10, natural",
    ]
    return lines + _table(headers, rows)


def _trailing(analysis: Analysis) -> list[str]:
    days = analysis.days
    left_out = days["trailing_bucket"] == LEFT_OUT
    by_sample = days.loc[left_out, "sample"].value_counts()
    covered = days.loc[~left_out, "trailing_cut"].dropna()
    lines = _section(
        11,
        f"G buckets under a trailing {TRAILING_DAYS}-day cut on G_raw",
        f"Point in time: each day's cut is the 12th percentile of G_raw over the "
        f"{TRAILING_DAYS} simulated days before it, and the buckets follow the G "
        f"rules on G_raw. Days left out (fewer than {TRAILING_DAYS} prior days): "
        f"{int(left_out.sum())} ("
        + ", ".join(f"{s.name} {int(by_sample.get(s.name, 0))}" for s in SAMPLES)
        + "). Median cut over the days it covers: "
        + (f"{float(covered.median()):.4f}" if len(covered) else "n/a")
        + f". Day P&L held to {EXIT_CLOCK} at mid, net.",
    )
    rows = []
    for sample in SAMPLES:
        here = _rows(analysis.trades, sample=sample.name, exit_policy=HOLD_1430)
        for bucket in G_BUCKETS:
            for structure in STRUCTURES:
                c = cell(_rows(here, structure=structure, trailing_bucket=bucket))
                if c.days == 0:
                    continue
                rows.append(
                    [
                        sample.name,
                        BUCKET_LABELS[bucket],
                        STRUCTURE_LABELS[structure],
                        *_cell_values(c),
                    ]
                )
    lines += _table(["Sample", "Trailing bucket", "Structure", *DAY_HEADERS], rows)
    rows = []
    for sample in SAMPLES:
        here = days.loc[(days["sample"] == sample.name) & ~left_out]
        table = pd.crosstab(here["bucket"], here["trailing_bucket"])
        compared = here.loc[
            here["bucket"].isin(G_BUCKETS) & here["trailing_bucket"].isin(G_BUCKETS)
        ]
        changed = int((compared["bucket"] != compared["trailing_bucket"]).sum())
        for bucket in (*G_BUCKETS, MISSING):
            if bucket not in table.index:
                continue
            rows.append(
                [
                    sample.name,
                    BUCKET_LABELS[bucket],
                    *[
                        str(int(table.loc[bucket].get(t, 0)))
                        for t in (*G_BUCKETS, MISSING)
                    ],
                ]
            )
        rows.append(
            [sample.name, f"changed: {changed} of {len(compared)}", "", "", "", ""]
        )
    lines += [
        "G_norm bucket (rows) against the trailing bucket (columns), over the days "
        "the trailing cut covers:",
        "",
    ]
    headers = [
        "Sample",
        "G_norm bucket",
        "Trailing positive",
        "Trailing mild negative",
        "Trailing deep negative",
        "Trailing missing",
    ]
    return lines + _table(headers, rows)


def _port(analysis: Analysis) -> list[str]:
    lines = _section(
        12,
        "The old-study port",
        "The old study's whole-day G (its `gex_pm1pct_b`, rebuilt from the tape) "
        f"called a day deep negative at ≤ {PORT_DEEP_NEG:g}. It used the whole "
        "session, so it was not knowable at the open; it never splits a result. "
        "The day lists are in the companion.",
    )
    rows = []
    for sample in SAMPLES:
        s = port_summary(analysis.days.loc[analysis.days["sample"] == sample.name])
        rows.append(
            [
                sample.name,
                str(s["days"]),
                str(s["port_days"]),
                str(s["port_deep"]),
                str(s["g_norm_deep"]),
                str(s["both_deep"]),
                f"{s['sign_agree']} of {s['sign_days']} "
                f"({_share(s['sign_agree'], s['sign_days'])})",
            ]
        )
    headers = [
        "Sample",
        "Days",
        "With whole-day G",
        f"Whole-day deep (≤ {PORT_DEEP_NEG:g})",
        "G_norm deep",
        "Both",
        "Sign agreement, G_raw vs whole-day G",
    ]
    return lines + _table(headers, rows)


def _settlement_gap(analysis: Analysis) -> list[str]:
    lines = _section(
        13,
        "Settlement-gap exposure",
        "Settlement uses the tape's last SPX print before 15:00, not the official "
        "PM settlement (spec open question 7). The gap matters only for a spread "
        f"that finishes within {SETTLE_GAP_POINTS:g} point of a short strike; "
        "these are counted here, and listed in the companion.",
    )
    gap = settlement_gap(analysis.trades)
    rows = []
    for sample in SAMPLES:
        here = _rows(
            analysis.trades, sample=sample.name, exit_policy=SETTLEMENT, skipped=False
        )
        flagged = gap.loc[gap["date"].isin(set(here["date"]))]
        for structure in STRUCTURES:
            traded = int((here["structure"] == structure).sum())
            near = flagged.loc[flagged["structure"] == structure]
            spreads = len(near.drop_duplicates(["date", "entry"]))
            rows.append(
                [
                    sample.name,
                    STRUCTURE_LABELS[structure],
                    str(traded),
                    str(spreads),
                    _share(spreads, traded),
                ]
            )
    headers = [
        "Sample",
        "Structure",
        "Traded, held to settlement",
        f"Within {SETTLE_GAP_POINTS:g} pt of a short strike",
        "Share",
    ]
    return lines + _table(headers, rows)


def _notes() -> list[str]:
    return [
        "## Notes",
        "",
        "- Plots, in `ml/plots/spread-regime/`: "
        + ", ".join(f"`{name}`" for name in PLOT_FILES)
        + ". They draw lines and distributions over days, with no per-day labels.",
        "- The plots mirror the dark rcParams and `save()` of `ml/src/visualize.py` "
        "rather than import it: from `ml/` its bare `from utils import ...` fails, "
        "and it pulls in that module's database loaders.",
        "- Quotes come from trades, not a quote feed, so a leg's NBBO is only as "
        "fresh as its last trade; strikes trust the tape's deltas (section 8).",
        "- One year, mostly one volatility regime; the OOS window is about six "
        "months. Nothing here covers a 2022-style bear market.",
        "",
    ]


# ── The companion (local only) ──────────────────────────────────────────────


def companion_report(analysis: Analysis, run_date: str) -> str:
    """Every per-day table. Never commit this file: it holds per-day values
    computed from Unusual Whales data, and the repo is public."""
    lines = [
        f"# Credit-spread backtest by morning regime: per-day companion, run {run_date}",
        "",
        "**Local only. Never add this file to git**: it holds per-day values "
        "computed from Unusual Whales data, and the repo is public. The tracked "
        "report beside it carries the aggregates.",
        "",
        "## Excluded days",
        "",
    ]
    excluded = analysis.excluded
    if excluded.empty:
        lines += ["None.", ""]
    else:
        lines += _table(
            ["Date", "Sample", "Reason", "Detail"],
            excluded[["date", "sample", "reason", "detail"]].astype(str).to_numpy(),
        )
    lines += _day_readings(analysis)
    lines += _day_pnl_table(analysis)
    lines += _day_lists(analysis)
    lines += _real_trade(analysis)
    return "\n".join(lines).rstrip() + "\n"


def _fmt(value, digits: int = 4) -> str:
    if value is None or pd.isna(value):
        return ""
    if isinstance(value, (bool, np.bool_)):
        return "yes" if value else "no"
    if isinstance(value, (int, np.integer)):
        return str(value)
    if isinstance(value, (float, np.floating)):
        return f"{value:.{digits}f}"
    return str(value)


def _day_readings(analysis: Analysis) -> list[str]:
    days = analysis.days
    rows = [
        [
            day,
            row["sample"],
            _fmt(row["g_raw"]),
            _fmt(row["g_norm"]),
            BUCKET_LABELS[row["bucket"]],
            _fmt(row["trailing_cut"]),
            BUCKET_LABELS[row["trailing_bucket"]],
            _fmt(row["vix1d_open"], 2),
            row["v_tercile"],
            _fmt(row["r_fires"]),
            _fmt(row["i_known_at"]),
            _fmt(row["h3_fire_time"]),
            _fmt(row["h3_fire_reason"]),
            _fmt(row["settle_s"], 2),
            _fmt(row["port_g_whole_day"], 3),
        ]
        for day, row in days.iterrows()
    ]
    headers = [
        "Date",
        "Sample",
        "G_raw",
        "G_norm",
        "G bucket",
        "Trailing cut",
        "Trailing bucket",
        "VIX1D open",
        "V tercile",
        "R fires",
        "I known at",
        "H3 fire",
        "H3 reason",
        "Settle S",
        "Whole-day G",
    ]
    return ["## Day readings", "", *_table(headers, rows)]


PNL_COLUMNS = [
    ("put_spread", HOLD_1430, "mid"),
    ("put_spread", HOLD_1430, "nat"),
    ("put_spread", SETTLEMENT, "mid"),
    ("put_spread", manage.STOP_2X, "mid"),
    ("put_spread", manage.H3_MANAGED, "mid"),
    ("call_spread", HOLD_1430, "mid"),
    ("call_spread", HOLD_1430, "nat"),
    ("call_spread", SETTLEMENT, "mid"),
    ("call_spread", manage.STOP_2X, "mid"),
    ("condor", HOLD_1430, "mid"),
    ("condor", HOLD_1430, "nat"),
    ("condor", SETTLEMENT, "mid"),
    ("condor", manage.STOP_2X, "mid"),
]


def _day_pnl_table(analysis: Analysis) -> list[str]:
    days = analysis.days
    present = [spec for spec in PNL_COLUMNS if col(*spec) in days.columns]
    rows = [
        [
            day,
            row["sample"],
            BUCKET_LABELS[row["bucket"]],
            *[_money(row[col(*spec)]) for spec in present],
        ]
        for day, row in days.iterrows()
    ]
    headers = [
        "Date",
        "Sample",
        "G bucket",
        *[
            f"{STRUCTURE_LABELS[s]} {POLICY_LABELS[p]}{' natural' if q == 'nat' else ''}"
            for s, p, q in present
        ],
    ]
    return [
        "## Day P&L",
        "",
        "Dollars a day, net, the sum of the three entries (a skip is $0); mid "
        "unless marked natural.",
        "",
        *_table(headers, rows),
    ]


def _day_lists(analysis: Analysis) -> list[str]:
    days = analysis.days
    lines = ["## Day lists", ""]
    for sample in SAMPLES:
        here = days.loc[days["sample"] == sample.name]
        port_deep = here["port_g_whole_day"] <= PORT_DEEP_NEG
        g_deep = here["bucket"] == DEEP
        both = here["g_raw"].notna() & here["port_g_whole_day"].notna()
        disagree = both & (np.sign(here["g_raw"]) != np.sign(here["port_g_whole_day"]))
        covered = here.loc[
            here["bucket"].isin(G_BUCKETS) & here["trailing_bucket"].isin(G_BUCKETS)
        ]
        changed = covered.loc[covered["bucket"] != covered["trailing_bucket"]]
        lines += [
            f"### {sample.name}",
            "",
            f"- G_norm deep negative: {_dates(here.index[g_deep])}",
            f"- Whole-day G deep (≤ {PORT_DEEP_NEG:g}): "
            f"{_dates(here.index[port_deep])}",
            f"- Both: {_dates(here.index[g_deep & port_deep])}",
            f"- G_raw and whole-day G of opposite sign: {_dates(here.index[disagree])}",
            f"- G missing: {_dates(here.index[here['bucket'] == MISSING])}",
            "- Bucket changed under the trailing cut: "
            + (
                ", ".join(
                    f"{day} ({BUCKET_LABELS[r['bucket']]} → "
                    f"{BUCKET_LABELS[r['trailing_bucket']]})"
                    for day, r in changed.iterrows()
                )
                or "none"
            ),
            f"- H3 fired: {_dates(here.index[here['h3_fired'].astype(bool)])}",
            "",
        ]
    gap = settlement_gap(analysis.trades)
    lines += ["### Settlement-gap spreads", ""]
    if gap.empty:
        lines += ["None.", ""]
    else:
        lines += _table(
            ["Date", "Entry", "Structure", "Side", "Short", "Settle S", "Distance"],
            [
                [
                    r["date"],
                    r["entry"],
                    STRUCTURE_LABELS[r["structure"]],
                    r["side"],
                    _fmt(r["short"], 0),
                    _fmt(r["settle_s"], 2),
                    _fmt(r["distance"], 2),
                ]
                for _, r in gap.iterrows()
            ],
        )
    return lines


def _dates(index) -> str:
    values = list(index)
    return ", ".join(values) if values else "none"


def _real_trade(analysis: Analysis) -> list[str]:
    """The worked example on a real trade: the OOS put spread held to 14:30 whose
    mid credit is closest to the OOS median (the earliest on a tie)."""
    trades = analysis.trades
    held = _rows(
        trades,
        sample=OOS_SAMPLE.name,
        structure="put_spread",
        exit_policy=HOLD_1430,
        skipped=False,
    ).sort_values(["date", "entry"])
    lines = ["## Worked example on a real trade", ""]
    if held.empty:
        return [*lines, "No out-of-sample put spread traded.", ""]
    median = float(held["credit_mid"].median())
    row = held.loc[(held["credit_mid"] - median).abs().idxmin()]
    settled = _rows(
        trades,
        date=row["date"],
        entry=row["entry"],
        structure="put_spread",
        exit_policy=SETTLEMENT,
    )
    settle_net = float(settled["pnl_net_mid"].iloc[0]) if len(settled) else NAN
    text = (
        f"On {row['date']} at {row['entry']} CT, with SPX at {row['spot_entry']:.2f}, "
        f"the {row['put_short']:.0f}/{row['put_long']:.0f} put spread sold for "
        f"{row['credit_mid']:.2f} at mid ({row['credit_nat']:.2f} natural), the "
        f"closest credit to the OOS median of {median:.2f}. At {EXIT_CLOCK} it was "
        f"bought back for {row['debit_mid']:.2f} at mid ({row['debit_nat']:.2f} "
        f"natural). Fees were {_dollars(row['fees'])}, so it netted "
        f"{_dollars(row['pnl_net_mid'])} at mid and {_dollars(row['pnl_net_nat'])} "
        f"at natural. Held to settlement it would have netted {_dollars(settle_net)}."
    )
    return [*lines, text, ""]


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
                hold.append(_mean(rows[col(structure, HOLD_1430)]))
                settle.append(_mean(rows[col(structure, SETTLEMENT)]))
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


# ── Run ─────────────────────────────────────────────────────────────────────


def summary_lines(analysis: Analysis) -> list[str]:
    """The run's closing lines: aggregates only."""
    days = analysis.days
    low, high = analysis.v_cuts
    lines = [
        "deep-negative cut (12th percentile of IS g_norm, numpy linear): "
        f"{analysis.deep_cut:.4f}",
        f"VIX1D tercile cuts (IS, numpy linear): {low:.2f}, {high:.2f}",
    ]
    for sample in SAMPLES:
        here = days.loc[days["sample"] == sample.name]
        counts = here["bucket"].value_counts()
        lines.append(
            f"{sample.name}: {len(here)} days; "
            + ", ".join(
                f"{BUCKET_LABELS[b]} {int(counts.get(b, 0))}"
                for b in (*G_BUCKETS, MISSING)
            )
        )
    lines.append(f"excluded: {_excluded_text(analysis.excluded)}")
    for key in HYPOTHESES:
        lines.append(f"{key}: {analysis.verdicts[key]}")
    return lines


def run_date() -> str:
    """Today's date in Chicago, "YYYY-MM-DD"."""
    return utc_now().astimezone(CHICAGO).date().isoformat()


def run(data_dir: Path, out_dir: Path) -> int:
    """Write the tracked report, its companion and the plots. Returns the exit
    code; an input problem stops it before anything is written."""
    inputs = load_inputs(data_dir)
    if inputs is None:
        return EXIT_ERROR
    try:
        analysis = analyze(inputs.trades, inputs.features, inputs.manifest)
    except ValueError as error:
        _log(str(error))
        return EXIT_ERROR
    today = run_date()
    out_dir.mkdir(parents=True, exist_ok=True)
    tracked = out_dir / f"{REPORT_STEM}-{today}.md"
    companion = out_dir / f"{REPORT_STEM}-{today}-days.md"
    tracked.write_text(tracked_report(analysis, today), encoding="utf-8", newline="\n")
    companion.write_text(
        companion_report(analysis, today), encoding="utf-8", newline="\n"
    )
    _log(f"wrote {tracked}")
    _log(f"wrote {companion} (local only: never add it to git)")
    write_plots(analysis)
    for line in summary_lines(analysis):
        _log(line)
    return 0


# ── Command line ────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Test the regime hypotheses and write the report "
        "(spread-regime Phase 4)."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser(
        "run", help="write the report, its companion and the plots"
    )
    command.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    command.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    args = parser.parse_args(argv)
    return run(args.data_dir, args.out_dir)


if __name__ == "__main__":
    sys.exit(main())
