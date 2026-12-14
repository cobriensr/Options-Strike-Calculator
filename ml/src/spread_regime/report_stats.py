"""The spread-regime report's statistics: the circular-block bootstrap, the
sensitivity line, the four hypotheses' tests, Benjamini-Hochberg and the verdict.

The rules they follow are in report_rules.py.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
import pandas as pd
from scipy import stats
from statsmodels.stats.multitest import multipletests
from statsmodels.stats.power import tt_ind_solve_power, tt_solve_power

from src.spread_regime import manage
from src.spread_regime.pricing import NAN
from src.spread_regime.report_rules import (
    ALPHA,
    BH_Q,
    BLOCK_DAYS,
    DEEP,
    MIN_DAYS,
    MISSING,
    NOT_SUPPORTED,
    POSITIVE,
    POWER,
    RESAMPLES,
    SEED,
    SUGGESTIVE,
    SUPPORTED,
    TAIL_PCT,
    TOP_DAYS,
    ZERO_TOLERANCE,
    col,
)
from src.spread_regime.simulate import HOLD_1430

# ── The block bootstrap and the sensitivity line ────────────────────────────


def block_resamples(series: pd.Series, rng: np.random.Generator) -> np.ndarray:
    """`RESAMPLES` circular-block resamples of `series` in date (index) order.

    Each draws ceil(n / 5) blocks of 5 consecutive days, each starting on any of
    the n days; a block that runs past the last day wraps to the first. The
    blocks are joined and cut to n. With the wrap every day sits in five
    possible blocks, so each carries the same weight. Shape (RESAMPLES, n).
    """
    values = series.sort_index().to_numpy(dtype=float)
    n = len(values)
    blocks = math.ceil(n / BLOCK_DAYS)
    starts = rng.integers(0, n, size=(RESAMPLES, blocks))
    index = (starts[:, :, None] + np.arange(BLOCK_DAYS)) % n
    return values[index.reshape(RESAMPLES, -1)[:, :n]]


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
    paired: bool  # A and B on the same dates (Wilcoxon), or two groups of days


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
        False,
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
        True,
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
        False,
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
        True,
    ),
}


@dataclass(frozen=True)
class Typical:
    """How the typical day compares, beside a mean difference. Descriptive, not
    a test: no p-value of its own, since a sign test here would sit outside the
    BH family."""

    median: float  # paired: the median per-day difference; unpaired: A - B medians
    median_a: float  # unpaired: group A's median day; NaN when paired
    median_b: float
    worse: int  # paired: days A was worse than B; 0 when unpaired
    better: int
    tied: int  # within ZERO_TOLERANCE, as Wilcoxon counts its zeros
    top_share: float  # paired: % of the summed difference from the TOP_DAYS
    # largest days by size; NaN when unpaired or the sum is 0


def typical_sign(typical: Typical) -> int:
    """The sign of the typical day's difference; 0 within ZERO_TOLERANCE."""
    if math.isnan(typical.median) or abs(typical.median) <= ZERO_TOLERANCE:
        return 0
    return 1 if typical.median > 0 else -1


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
    gross_diff: float  # the same on the gross day P&L, before fees; untested
    p: float
    interval: tuple[float, float] | None
    centre: float  # the mean of the resampled differences; NaN with no interval
    sd: float  # pooled (unpaired) or of the differences (paired)
    sensitivity: float
    typical: Typical


def mean_or_nan(values: pd.Series) -> float:
    return float(values.mean()) if len(values) else NAN


def _summarize(means: np.ndarray | None) -> tuple[tuple[float, float] | None, float]:
    """The interval and the centre of a set of resampled differences."""
    if means is None:
        return None, NAN
    return _interval(means), float(means.mean())


def ranks_disagree(result: Result, claimed_sign: int) -> bool:
    """Whether the mean difference and the one-sided rank test point opposite
    ways: the mean has the claimed sign while p > 0.5, or the other sign while
    p < 0.5. A mean weighs each day by its size, the rank tests weigh every day
    alike; `Result.typical` says which way the typical day went."""
    if math.isnan(result.p) or math.isnan(result.diff) or result.p == 0.5:
        return False
    return bool(np.sign(result.diff) == claimed_sign) != bool(result.p < 0.5)


def interval_without_ranks(result: Result, claimed_sign: int) -> bool:
    """Whether the 90% interval lies wholly on the claimed side of 0 while the
    one-sided rank test does not reject (p >= 0.05). The interval resamples the
    mean, which large days move; the rank test weighs every day alike. Which
    way the typical day went is in `Result.typical`, measured, not assumed."""
    if result.interval is None or math.isnan(result.p):
        return False
    low, high = result.interval
    clear = low > 0 if claimed_sign > 0 else high < 0
    return clear and result.p >= ALPHA


def evaluate(key: str, days: pd.DataFrame) -> Result:
    """One hypothesis on one sample's day frame (one row per date, its G
    `bucket`, the net and gross day P&L columns and `h3_fired`). Each
    hypothesis filters only on the readings it uses: a missing-G day is out of
    H1a, H1b and H2, and in H3 when H3 fired on it. The test reads mid, net;
    the gross difference is beside it."""
    hypothesis = HYPOTHESES[key]
    days = days.sort_index()
    a, b = _groups(key, days, "mid")
    gross_a, gross_b = _groups(key, days, "gross")
    if hypothesis.paired:
        return _paired(hypothesis, a, b, mean_or_nan(gross_a - gross_b))
    return _unpaired(hypothesis, a, b, mean_or_nan(gross_a) - mean_or_nan(gross_b))


def group_dates(key: str, days: pd.DataFrame) -> pd.Index:
    """The dates in either group of one hypothesis on one sample's day frame:
    the days whose P&L its printed group means carry."""
    a, b = _groups(key, days, "mid")
    return a.index.union(b.index)


def _groups(key: str, days: pd.DataFrame, pricing: str) -> tuple[pd.Series, pd.Series]:
    """Group A and group B of one hypothesis, from the day P&L at `pricing`
    ("mid" net, or "gross"). A paired hypothesis's groups share their dates.
    The G tests' other group is the other days with a G reading."""
    put = days[col("put_spread", HOLD_1430, pricing)]
    bucket = days["bucket"]
    read = bucket != MISSING
    if key == "H1a":
        deep = bucket == DEEP
        return put[deep], put[read & ~deep]
    if key == "H1b":
        deep = bucket == DEEP
        return put[deep], days.loc[deep, col("call_spread", HOLD_1430, pricing)]
    if key == "H2":
        condor = days[col("condor", HOLD_1430, pricing)]
        positive = bucket == POSITIVE
        return condor[positive], condor[read & ~positive]
    fired = days["h3_fired"].astype(bool)
    managed = days.loc[fired, col("put_spread", manage.H3_MANAGED, pricing)]
    return managed, put[fired]


def _unpaired(
    hypothesis: Hypothesis, a: pd.Series, b: pd.Series, gross_diff: float
) -> Result:
    p = NAN
    if len(a) and len(b):
        p = float(stats.mannwhitneyu(a, b, alternative=hypothesis.alternative).pvalue)
    interval, centre = _summarize(unpaired_resamples(a, b))
    median_a, median_b = float(a.median()), float(b.median())
    return Result(
        hypothesis.key,
        False,
        len(a),
        len(b),
        0,
        mean_or_nan(a),
        mean_or_nan(b),
        mean_or_nan(a) - mean_or_nan(b),
        gross_diff,
        p,
        interval,
        centre,
        pooled_sd(a, b),
        unpaired_sensitivity(a, b),
        Typical(median_a - median_b, median_a, median_b, 0, 0, 0, NAN),
    )


def _paired(
    hypothesis: Hypothesis, a: pd.Series, b: pd.Series, gross_diff: float
) -> Result:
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
        mean_or_nan(a),
        mean_or_nan(b),
        mean_or_nan(diff),
        gross_diff,
        p,
        interval,
        centre,
        float(diff.std(ddof=1)) if len(diff) > 1 else NAN,
        paired_sensitivity(diff),
        _paired_typical(diff, zeros),
    )


def _paired_typical(diff: pd.Series, zeros: int) -> Typical:
    """The typical day of a paired series whose near-zero differences are 0."""
    total = float(diff.sum())
    largest = diff.loc[diff.abs().nlargest(TOP_DAYS).index]
    share = 100 * float(largest.sum()) / total if abs(total) > ZERO_TOLERANCE else NAN
    return Typical(
        float(diff.median()),
        NAN,
        NAN,
        int((diff < 0).sum()),
        int((diff > 0).sum()),
        zeros,
        share,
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
