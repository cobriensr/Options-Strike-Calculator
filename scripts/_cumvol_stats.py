"""The volume-gate study's statistics: the comparison unit, the cohorts, the
day-paired bootstrap and the reading.

Pure numpy / pandas / scipy, no I/O. It reads the frame `replay_day` returns,
one row per fire. Columns used: `version`, `group`, `date` (ISO string),
`option_chain_id`, `is_first`, and per pricing rule (`known_at`, `cron`,
`detector`) `{rule}_status` ('priced' | 'no_print' | 'no_timely_entry' |
'no_ask', null on a non-first row) and `{rule}_ret_pct` (percent, null unless
priced). `cohorts` also carries `trigger_ms` through. Other columns pass
through untouched.

The unit is a contract-day, keyed on (`date`, `option_chain_id`): a looser gate
moves later fire times through the 5-minute cooldown, so a fire is matched
across versions by contract-day, never by trigger time.

`compare` is the 11-06 payoff study's statistic. For each date d, m(d) is the
mean return over a version's priced first fires that day. On the days both
versions have a priced fire, D(d) = m_X(d) - m_W(d). The decision number is
mean(D), every day weighted equally. A bootstrap over those days gives its
interval, Bonferroni-adjusted over the three versions compared with `window7`
(ALPHA = 0.05 / 3, a 98.33% interval). The pooled per-trade difference (X's
mean return over the paired days' fires minus W's) is reported beside it, on
the same resampled day sets (a day-block bootstrap); the two differ when fire
counts vary a lot by day.

Spec: docs/superpowers/specs/2026-12-27-lottery-cumvol-gate-study-design.md
("Primary comparisons").
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

import numpy as np
import pandas as pd
from scipy.stats import norm

ALPHA = 0.05 / 3  # Bonferroni over the three versions compared with window7
N_BOOT = 10_000
BOOTSTRAP_SEED = 20261227
MARGIN_PP = 1.0  # owner decision: the no-worse margin, percentage points per trade
POWER = 0.80
UNPRICED_FLAG_PP = 2.0  # the report flags versions whose unpriced shares differ by more

Reading = Literal["better", "no worse", "worse", "inconclusive"]

_KEY = ["date", "option_chain_id"]


@dataclass(frozen=True)
class Comparison:
    n_days: int
    diff: float
    lo: float
    hi: float
    se: float
    mde: float
    reading: Reading
    pooled_diff: float
    pooled_lo: float
    pooled_hi: float


def first_fires(fires: pd.DataFrame, version: str, group: str = "main") -> pd.DataFrame:
    """One version's first fires in one group ('main' or 'index')."""
    keep = (
        (fires["version"] == version)
        & (fires["group"] == group)
        & fires["is_first"].eq(True)
    )
    return fires[keep].reset_index(drop=True)


def cohorts(
    x_first: pd.DataFrame, w_first: pd.DataFrame
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Split two versions' first fires by contract-day: (kept, added, dropped).

    kept: a first fire under both. Every column of both sides is carried, the
    X side's suffixed `_x` and the W side's `_w`, so trigger times and returns
    can be set side by side.
    added: X's own rows for contract-days W has no first fire on.
    dropped: W's own rows for contract-days X has no first fire on.
    """
    _refuse_repeated_contract_day(x_first)
    _refuse_repeated_contract_day(w_first)
    x_keys = pd.MultiIndex.from_frame(x_first[_KEY])
    w_keys = pd.MultiIndex.from_frame(w_first[_KEY])
    kept = x_first.merge(w_first, on=_KEY, how="inner", suffixes=("_x", "_w"))
    added = x_first[~x_keys.isin(w_keys)]
    dropped = w_first[~w_keys.isin(x_keys)]
    return (
        kept.reset_index(drop=True),
        added.reset_index(drop=True),
        dropped.reset_index(drop=True),
    )


def _refuse_repeated_contract_day(frame: pd.DataFrame) -> None:
    # A frame of first fires holds one row per contract-day. A repeat means a
    # re-fire or a second version slipped in, and would pool into the same
    # day's mean (compare) or multiply rows in the merge (cohorts).
    if frame.duplicated(subset=_KEY).any():
        raise ValueError(
            "first fires must be one row per contract-day: a (date, option_chain_id) repeats"
        )


def is_priced(frame: pd.DataFrame, rule: str) -> pd.Series:
    """Which rows the rule priced, as a plain boolean Series."""
    # `.eq(...).fillna(False)`: a null status is not priced in any dtype (under
    # the nullable `string` dtype the comparison itself returns NA).
    return frame[f"{rule}_status"].eq("priced").fillna(False).astype(bool)


def _by_day(frame: pd.DataFrame, rule: str) -> pd.DataFrame:
    """Per date, the sum and count of the priced first fires' returns."""
    _refuse_repeated_contract_day(frame)
    rows = frame[is_priced(frame, rule)]
    no_date = rows["date"].isna()
    if no_date.any():
        # groupby would drop the row without a trace
        chain = rows.loc[no_date, "option_chain_id"].iloc[0]
        raise ValueError(f"a priced row has a null date (option_chain_id {chain!r})")
    ret = rows[f"{rule}_ret_pct"].astype("float64")
    if not np.isfinite(ret).all():
        raise ValueError(f"a priced row has a non-finite {rule}_ret_pct")
    return ret.groupby(rows["date"], observed=True).agg(["sum", "count"])


def _nan_comparison() -> Comparison:
    nan = float("nan")
    return Comparison(
        n_days=0,
        diff=nan,
        lo=nan,
        hi=nan,
        se=nan,
        mde=nan,
        reading="inconclusive",
        pooled_diff=nan,
        pooled_lo=nan,
        pooled_hi=nan,
    )


def compare(
    x: pd.DataFrame, w: pd.DataFrame, rule: str, seed_key: int, n_boot: int = N_BOOT
) -> Comparison:
    """X minus W, day-paired, on the rule's priced first fires.

    `x` and `w` are frames of first fires (one row per contract-day). The
    whole-feed comparison is `compare(first_fires(X), first_fires(window7), ...)`;
    the added fires' is `compare(added, first_fires(window7), ...)`.

    The bootstrap draws `n_boot` resamples of the paired days with replacement
    from `default_rng([BOOTSTRAP_SEED, seed_key])`. The interval is the
    ALPHA/2 and 1 - ALPHA/2 percentiles of the resampled means of D; `se` is
    their sample standard deviation (ddof = 1). The pooled interval comes from
    the same resampled day sets. No paired days gives `n_days = 0`, NaN
    everywhere and the reading `inconclusive`.

    Raises ValueError for input that would otherwise be averaged in silently: a
    repeated contract-day in either frame (a re-fire, or two versions mixed), a
    priced row with a null date, or a priced row with a non-finite return.
    """
    x_day = _by_day(x, rule)
    w_day = _by_day(w, rule)
    paired = x_day.index.intersection(w_day.index)
    if len(paired) == 0:
        return _nan_comparison()
    x_day = x_day.loc[paired]
    w_day = w_day.loc[paired]

    x_sum, x_n = x_day["sum"].to_numpy(), x_day["count"].to_numpy()
    w_sum, w_n = w_day["sum"].to_numpy(), w_day["count"].to_numpy()
    day_diff = x_sum / x_n - w_sum / w_n  # D(d)
    n_days = len(paired)

    rng = np.random.default_rng([BOOTSTRAP_SEED, seed_key])
    draws = rng.integers(0, n_days, size=(n_boot, n_days))
    resampled = day_diff[draws].mean(axis=1)
    x_mean = x_sum[draws].sum(axis=1) / x_n[draws].sum(axis=1)
    w_mean = w_sum[draws].sum(axis=1) / w_n[draws].sum(axis=1)
    resampled_pooled = x_mean - w_mean

    q = [100 * ALPHA / 2, 100 * (1 - ALPHA / 2)]
    lo, hi = np.percentile(resampled, q)
    pooled_lo, pooled_hi = np.percentile(resampled_pooled, q)
    se = float(np.std(resampled, ddof=1))
    return Comparison(
        n_days=n_days,
        diff=float(day_diff.mean()),
        lo=float(lo),
        hi=float(hi),
        se=se,
        mde=mde(se),
        reading=reading(float(lo), float(hi)),
        pooled_diff=float(x_sum.sum() / x_n.sum() - w_sum.sum() / w_n.sum()),
        pooled_lo=float(pooled_lo),
        pooled_hi=float(pooled_hi),
    )


def mde(se: float, alpha: float = ALPHA, power: float = POWER) -> float:
    """The smallest true difference a test at this level detects with this power."""
    return float((norm.ppf(1 - alpha / 2) + norm.ppf(power)) * se)


def reading(lo: float, hi: float, margin: float = MARGIN_PP) -> Reading:
    """Read the whole-feed interval against 0 and the no-worse margin."""
    if np.isnan(lo) or np.isnan(hi):
        return "inconclusive"
    if lo > 0:
        return "better"
    if lo > -margin:
        return "no worse"
    if hi < -margin:
        return "worse"
    return "inconclusive"


def unpriced_share(first: pd.DataFrame, rule: str) -> float:
    """The share of first fires the rule left unpriced (NaN for no fires)."""
    if len(first) == 0:
        return float("nan")
    return float(1.0 - is_priced(first, rule).mean())
