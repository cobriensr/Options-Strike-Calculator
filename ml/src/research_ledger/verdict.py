"""Verdicts, computed from the daily file a run wrote.

A study never supplies a p-value. A run records, for each variant and each session,
how many trades it took, their summed return in percent and how many won
(`Run.add_daily`). This module reads that file back (`read_daily`) and computes
everything after it, so one set of rules gives every verdict.

The three rules (`RULES`), each one-sided and each given as plan thresholds:

- `rate_above`: the share of observation days that are hits beats `min_rate`
  (exact binomial test).
- `mean_return_above`: the mean day return beats `min_mean` (block bootstrap).
- `beats_rival`: the mean of variant minus rival, session by session, beats
  `margin` (block bootstrap).

An observation is a day with at least one trade. Its return is
`sum_return_pct / n_trades`, and it is a hit when that is at or above the hit
threshold. A day with no trades is not an observation.

`historical_verdict` judges the candidates on the plan's holdout sessions and
corrects for how many candidates were tried (`survivors`). `pick_candidates`
chooses which of them go forward, and `forward_verdict` judges one of those on
the sessions after the lock (`forward.select_set`).

This module imports numpy at the top, and scipy and statsmodels inside the functions
that use them. No module the nightly image runs imports it, so the image never needs
them. pyarrow is imported inside `read_daily`.
"""

from __future__ import annotations

import datetime as dt
import io
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Literal

import numpy as np

from . import constants, forward, ledger
from .store import LedgerError

HISTORICAL_ALPHA = 0.05  # the level when one candidate is judged with no correction
# The forward level that a family's Bonferroni split divides (0.05 / m), and so the
# loosest alpha a forward verdict takes. `family`'s threshold will use it.
FORWARD_ALPHA = 0.05
BH_DEFAULT_Q = 0.10  # the false discovery rate when a plan names `bh` without a q
BOOTSTRAP_RESAMPLES = 10_000

# A computed value within this far below a threshold counts as reaching it: a +10%
# exit on a 0.10 entry and a 0.11 exit computes as 9.999999999999995.
_FLOAT_TIE = 1e-9
# The same idea for a resample mean against the observed mean. It is far below
# anything a return can differ by, and above the rounding of a mean of resampled
# floats for day returns up to about +-500%. That rounding grows with the size of the
# return, and the scale widens it by up to sqrt(2). Past about +-500% a tie can flip,
# because the tolerance clears rounding only up to there: a series of identical
# returns that sits exactly on the null can exceed it, and p then comes out below
# 1.0, as low as 1/10001. That needs a series with no spread at all and a threshold
# equal to it, which no real series is.
_MEAN_TIE = 1e-12
# Resamples scored at a time, so a long series does not need all 10,000 at once.
# Each resample's mean is its own, so the chunking changes no result.
_CHUNK_ROWS = 500

_DAILY_COLUMNS = ("date", "variant", "n_trades", "sum_return_pct", "n_wins")
# The columns `ledger._daily_table` takes: the file's, without `variant`.
_ROW_COLUMNS = ["date", "n_trades", "sum_return_pct", "n_wins"]


class DailyFileInvalid(LedgerError):
    """The bytes are not the daily file the ledger writes."""


class DailyIncomplete(LedgerError):
    """The daily file does not cover what the plan names: a holdout or forward
    session or a variant is missing from it, its forward set is not complete, or a
    historical verdict finds a variant that is neither a candidate nor a rival."""


@dataclass(frozen=True)
class Day:
    """One variant on one session, as the run recorded it."""

    date: dt.date
    n_trades: int
    sum_return_pct: float
    n_wins: int


# ── reading the daily file ──────────────────────────────────────────────────


def read_daily(body: bytes) -> dict[str, tuple[Day, ...]]:
    """The days of each variant in a daily file, dates ascending.

    Accepts the columns `ledger._daily_parquet` writes, with the columns and the
    rows in any order, and nothing else: exactly date (date32), variant (string),
    n_trades (int64), sum_return_pct (float64) and n_wins (int64), with no missing
    value. Each variant's rows then
    pass `ledger._daily_table`, the check `Run.add_daily` applies, so a file written
    some other way cannot carry a row the writer refuses (a return that is not
    finite, a negative count, more wins than trades, a return on a day with no
    trades, a date twice). Anything else raises `DailyFileInvalid` naming the problem.
    """
    import pyarrow as pa
    import pyarrow.parquet as pq

    if len(body) > constants.DAILY_MAX_BYTES:
        raise DailyFileInvalid(
            f"the daily file is over the {constants.DAILY_MAX_BYTES}-byte limit"
        )
    try:
        table = pq.read_table(io.BytesIO(body))
    except (pa.ArrowException, OSError) as error:
        raise DailyFileInvalid(
            f"the daily file is not readable Parquet ({type(error).__name__})"
        ) from None
    expected = {
        "date": pa.date32(),
        "variant": pa.string(),
        "n_trades": pa.int64(),
        "sum_return_pct": pa.float64(),
        "n_wins": pa.int64(),
    }
    found = table.column_names
    if len(set(found)) != len(found) or set(found) != set(expected):
        shown = ", ".join(name[:40] for name in found[:12])
        raise DailyFileInvalid(
            f"the daily file's columns must be exactly {', '.join(_DAILY_COLUMNS)}; "
            f"it has {shown}"
        )
    for name, kind in expected.items():
        actual = table.schema.field(name).type
        if actual != kind:
            raise DailyFileInvalid(f"column {name} must be {kind}, not {actual}")
        if table.column(name).null_count:
            raise DailyFileInvalid(f"column {name} has a missing value")

    positions: dict[str, list[int]] = {}
    for position, name in enumerate(table.column("variant").to_pylist()):
        positions.setdefault(name, []).append(position)
    days: dict[str, tuple[Day, ...]] = {}
    for name in sorted(positions):
        if not constants.VARIANT_RE.fullmatch(name):
            raise DailyFileInvalid(
                "the daily file has a variant name that does not match "
                f"{constants.VARIANT_RE.pattern}"
            )
        rows = table.take(pa.array(positions[name], type=pa.int64())).select(
            _ROW_COLUMNS
        )
        try:
            checked = ledger._daily_table(name, rows, (None, None))
        except LedgerError as error:
            raise DailyFileInvalid(f"variant {name!r}: {error}") from None
        assert checked is not None  # a variant listed here has at least one row
        columns = checked[0].to_pydict()
        days[name] = tuple(
            sorted(
                (
                    Day(day, trades, total, wins)
                    for day, trades, total, wins in zip(
                        columns["date"],
                        columns["n_trades"],
                        columns["sum_return_pct"],
                        columns["n_wins"],
                    )
                ),
                key=lambda one: one.date,
            )
        )
    return days


# ── the rules ───────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Rule:
    """One verdict rule: its name, the thresholds it takes, and whether it bootstraps."""

    name: str
    keys: frozenset[str]  # the thresholds a plan must give, no more and no fewer
    bootstrap: bool


RULES: Mapping[str, Rule] = MappingProxyType(
    {
        rule.name: rule
        for rule in (
            Rule("rate_above", frozenset({"min_rate", "min_n"}), False),
            Rule(
                "mean_return_above",
                frozenset({"min_mean", "min_n", "block_days"}),
                True,
            ),
            Rule(
                "beats_rival",
                frozenset({"rival", "margin", "min_n", "block_days"}),
                True,
            ),
        )
    }
)


@dataclass(frozen=True)
class RuleResult:
    """What one rule found for one variant."""

    variant: str
    rule: str
    n: int  # observations, or paired sessions for `beats_rival`
    enough_n: bool
    p_value: float  # one-sided; 1.0 when there is nothing to test
    numbers: Mapping[str, Any]  # every number behind the result, JSON-ready


@dataclass(frozen=True)
class Correction:
    """How a plan corrects for the candidates tried (see `survivors`)."""

    method: Literal["none", "bh", "bonferroni"]
    q: float | None  # the false discovery rate of `bh`; None means BH_DEFAULT_Q


def _check_keys(spec: Rule, thresholds: Mapping[str, Any]) -> None:
    given = set(thresholds)
    if given == spec.keys:
        return
    raise LedgerError(
        f"rule {spec.name!r} takes exactly the thresholds {sorted(spec.keys)}, "
        f"but the plan gives {sorted(map(str, given))} "
        f"(missing {sorted(spec.keys - given)}, "
        f"extra {sorted(map(str, given - spec.keys))})"
    )


def _real(thresholds: Mapping[str, Any], key: str) -> float:
    """A threshold that is a finite number. A NaN would compare false against every
    mean and let a rule pass, so it is refused here."""
    value = thresholds[key]
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
    ):
        raise LedgerError(f"threshold {key} must be a finite number")
    return float(value)


def _whole(thresholds: Mapping[str, Any], key: str) -> int:
    """A threshold that is a whole number of at least 1."""
    value = thresholds[key]
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise LedgerError(f"threshold {key} must be a whole number of at least 1")
    return value


def _first_repeat(names: Sequence[str]) -> str | None:
    """The first name that appears a second time, or None."""
    seen: set[str] = set()
    for name in names:
        if name in seen:
            return name
        seen.add(name)
    return None


def _by_date(days: Sequence[Day], variant: str) -> dict[dt.date, Day]:
    found: dict[dt.date, Day] = {}
    for day in days:
        if day.date in found:
            raise LedgerError(
                f"variant {variant!r} has two rows for {day.date.isoformat()}"
            )
        found[day.date] = day
    return found


def _on_sessions(
    days: Mapping[str, Sequence[Day]], variant: str, sessions: Sequence[dt.date]
) -> tuple[Day, ...]:
    """The variant's day on each of `sessions`, in that order. Raises
    `DailyIncomplete` for the first session it has no row for."""
    rows = _by_date(days.get(variant, ()), variant)
    for session in sessions:
        if session not in rows:
            raise DailyIncomplete(
                f"variant {variant!r} has no row for the session {session.isoformat()}"
            )
    return tuple(rows[session] for session in sessions)


def _returns_by_date(days: Mapping[dt.date, Day], variant: str) -> dict[dt.date, float]:
    """The return of each observation day (one with trades): total over trades.

    `read_daily` only gives finite returns, but `evaluate` takes any `Day`s. A NaN
    would compare false against every resample mean and make p 1/10001, so a return
    that is not finite is refused here.
    """
    returns = {
        date: day.sum_return_pct / day.n_trades
        for date, day in days.items()
        if day.n_trades > 0
    }
    if not all(math.isfinite(value) for value in returns.values()):
        raise LedgerError(f"variant {variant!r} has a day return that is not finite")
    return returns


def evaluate(
    rule: str,
    thresholds: Mapping[str, Any],
    days: Mapping[str, Sequence[Day]],
    variant: str,
    *,
    hit_threshold_pct: float,
    seed: int,
) -> RuleResult:
    """Run one rule on one variant.

    `thresholds` must hold exactly `RULES[rule].keys`: a missing key or an extra one
    raises `LedgerError` naming both lists. A threshold that is not a finite number
    (or, for a count, a whole number) raises too. `hit_threshold_pct` only matters to
    `rate_above`. `seed` seeds the bootstrap, freshly for each call, so a result does
    not depend on which variants were evaluated before it.
    """
    spec = RULES.get(rule)
    if spec is None:
        raise LedgerError(f"unknown rule {rule!r}; the rules are {sorted(RULES)}")
    _check_keys(spec, thresholds)
    if variant not in days:
        raise LedgerError(f"variant {variant!r} is not in the daily file")
    if not math.isfinite(hit_threshold_pct):
        raise LedgerError("hit_threshold_pct must be a finite number")
    if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0:
        raise LedgerError("seed must be a whole number of at least 0")
    own = _returns_by_date(_by_date(days[variant], variant), variant)
    if rule == "rate_above":
        returns = [own[date] for date in sorted(own)]
        return _rate_above(variant, thresholds, returns, hit_threshold_pct)
    if rule == "mean_return_above":
        returns = [own[date] for date in sorted(own)]
        return _mean_return_above(variant, thresholds, returns, seed)
    return _beats_rival(variant, thresholds, own, days, seed)


def _rate_above(
    variant: str,
    thresholds: Mapping[str, Any],
    returns: Sequence[float],
    hit_threshold_pct: float,
) -> RuleResult:
    min_rate = _real(thresholds, "min_rate")
    if not 0.0 <= min_rate <= 1.0:
        raise LedgerError("threshold min_rate must be between 0 and 1")
    min_n = _whole(thresholds, "min_n")
    n = len(returns)
    k = sum(1 for value in returns if value >= hit_threshold_pct - _FLOAT_TIE)
    numbers: dict[str, Any] = {
        "k": k,
        "n": n,
        "rate": None,
        "wilson_low": None,
        "wilson_high": None,
        "min_rate": min_rate,
    }
    p_value = 1.0
    if n > 0:
        from scipy.stats import binomtest
        from statsmodels.stats.proportion import proportion_confint

        p_value = float(binomtest(k, n, min_rate, alternative="greater").pvalue)
        low, high = proportion_confint(k, n, 0.05, "wilson")
        numbers.update(rate=k / n, wilson_low=float(low), wilson_high=float(high))
    return RuleResult(variant, "rate_above", n, n >= min_n, p_value, numbers)


def _mean_return_above(
    variant: str,
    thresholds: Mapping[str, Any],
    returns: Sequence[float],
    seed: int,
) -> RuleResult:
    min_mean = _real(thresholds, "min_mean")
    min_n = _whole(thresholds, "min_n")
    block_days = _whole(thresholds, "block_days")
    series = np.asarray(returns, dtype=float)
    p_value, enough_n, too_few, scale = _bootstrap_outcome(
        series, min_mean, block_days, min_n, seed
    )
    drawn = 0 if too_few else BOOTSTRAP_RESAMPLES  # none are drawn under the floor
    numbers: dict[str, Any] = {
        "n": len(series),
        "mean": float(series.mean()) if len(series) else None,
        "min_mean": min_mean,
        "block_days": block_days,
        "resamples": drawn,
        "scale": scale,
        "seed": seed,
    }
    if too_few:
        numbers["too_few_for_blocks"] = True
    return RuleResult(
        variant, "mean_return_above", len(series), enough_n, p_value, numbers
    )


def _beats_rival(
    variant: str,
    thresholds: Mapping[str, Any],
    own: Mapping[dt.date, float],
    days: Mapping[str, Sequence[Day]],
    seed: int,
) -> RuleResult:
    rival = thresholds["rival"]
    if not isinstance(rival, str) or rival not in days:
        raise LedgerError(
            f"rival {rival!r:.60} is not a variant in the days given "
            "(in a verdict it must be one of the plan's rivals)"
        )
    if rival == variant:
        raise LedgerError(f"variant {variant!r} cannot be its own rival")
    margin = _real(thresholds, "margin")
    min_n = _whole(thresholds, "min_n")
    block_days = _whole(thresholds, "block_days")
    theirs = _returns_by_date(_by_date(days[rival], rival), rival)
    # A session counts when either variant traded. A side that did not trade scores
    # 0.0% there, so skipping a rival's losing day is a win by that loss.
    sessions = sorted(own.keys() | theirs.keys())
    series = np.asarray(
        [own.get(date, 0.0) - theirs.get(date, 0.0) for date in sessions], dtype=float
    )
    p_value, enough_n, too_few, scale = _bootstrap_outcome(
        series, margin, block_days, min_n, seed
    )
    drawn = 0 if too_few else BOOTSTRAP_RESAMPLES  # none are drawn under the floor
    numbers: dict[str, Any] = {
        "n": len(series),
        "mean_difference": float(series.mean()) if len(series) else None,
        "margin": margin,
        "rival": rival,
        "block_days": block_days,
        "resamples": drawn,
        "scale": scale,
        "seed": seed,
    }
    if too_few:
        numbers["too_few_for_blocks"] = True
    return RuleResult(variant, "beats_rival", len(series), enough_n, p_value, numbers)


def _bootstrap_outcome(
    series: np.ndarray, null_mean: float, block_days: int, min_n: int, seed: int
) -> tuple[float, bool, bool, float | None]:
    """`(p_value, enough_n, too_few_for_blocks, scale)` of a bootstrap rule.

    The series needs at least 2 x `block_days` points. Below that it has no p (1.0),
    is not enough, nothing is drawn and the scale is None.

    Why a floor (a methodology call, for the owner's read): when only one block fits,
    every resample is a rotation of the whole series, so every resample mean equals
    `null_mean` exactly and p is 1/10001 for any mean above it. The 2 x is a
    convention, the one `spread_regime/report_rules.py` uses (`MIN_DAYS = 10` with
    `BLOCK_DAYS = 5`), not a derived bound.

    Why the scale (owner decision, 2026-12-28, plan decision P9): the block
    bootstrap's variance of the mean runs about (1 - b/n) of the true one, for n
    points and blocks of b days. So the code widens each resample mean's distance from
    `null_mean` by sqrt(n / (n - b)). For independent days this puts the variance
    back on average; days that move together keep some shortfall. The floor leaves
    n - b at b or more, so the factor is at most sqrt(2).
    """
    n = len(series)
    if n < 2 * block_days:
        return 1.0, False, True, None
    scale = math.sqrt(n / (n - block_days))
    p_value = _block_bootstrap_p(series, null_mean, block_days, scale, seed)
    return p_value, n >= min_n, False, scale


def _block_bootstrap_p(
    series: np.ndarray, null_mean: float, block_days: int, scale: float, seed: int
) -> float:
    """One-sided p that the mean of `series` is above `null_mean`, by a circular
    moving-block bootstrap of the series in date order.

    The series is moved so its mean is `null_mean`. Each resample draws
    ceil(n / block_days) block starts anywhere in 0 .. n-1; a block is `block_days`
    consecutive points and wraps from the last to the first. The blocks are joined
    in draw order and cut to n points. The resample's mean then moves from
    `null_mean` by `scale` times its distance (why: `_bootstrap_outcome`).
    p = (1 + resamples whose scaled mean reaches the series' own mean) /
    (resamples + 1).

    Why circular (a methodology call, for the owner's read): with the wrap, every
    point is drawn equally often, so the resample mean is centred on `null_mean`.
    Blocks that may not wrap draw the points near the ends less often, so the
    resample mean drifts off the null by an amount that depends on the series, and p
    comes out too small or too large. `spread_regime/report_stats.py`
    (`block_resamples`) uses the same circular form.
    """
    n = len(series)
    resamples = BOOTSTRAP_RESAMPLES
    observed = float(series.mean())
    shifted = series - observed + null_mean
    rng = np.random.default_rng(seed)
    starts = rng.integers(0, n, size=(resamples, math.ceil(n / block_days)))
    offsets = np.arange(block_days)
    reached = 0
    for low in range(0, resamples, _CHUNK_ROWS):
        chunk = starts[low : low + _CHUNK_ROWS]
        index = (chunk[:, :, None] + offsets) % n
        sample = shifted[index.reshape(len(chunk), -1)[:, :n]]
        scaled = null_mean + (sample.mean(axis=1) - null_mean) * scale
        reached += int(np.count_nonzero(scaled >= observed - _MEAN_TIE))
    return (1 + reached) / (resamples + 1)


# ── correcting for the candidates tried ─────────────────────────────────────


def _counted_p(result: RuleResult) -> float:
    """The p a correction or a ranking uses: 1.0 for a result below its minimum n."""
    return result.p_value if result.enough_n else 1.0


def _corrected(
    results: Sequence[RuleResult], correction: Correction
) -> tuple[dict[str, float], frozenset[str]]:
    """The corrected p of each result, and the variants that survive.

    m is `len(results)`. A result with `enough_n` False is in m and enters the
    correction with p = 1.0, and never survives.

    Why (a methodology call, for the owner's read): under BH a thin variant's small
    p would lower the bar for the others. With p = [0.001 (thin), 0.002 (thin),
    0.09] at q 0.10, BH passes all three, so the 0.09 candidate survives; with the
    thin two at 1.0, nothing does. Ten hits in ten against 0.5 gives p of about
    0.001, so a thin variant's p is easily that small.
    """
    method = correction.method
    if method not in ("none", "bh", "bonferroni"):
        raise LedgerError(f"unknown correction {method!r}")
    names = [result.variant for result in results]
    repeated = _first_repeat(names)
    if repeated is not None:
        raise LedgerError(f"two results are for the same variant {repeated!r}")
    if not results:
        return {}, frozenset()
    m = len(results)
    p_values = [_counted_p(result) for result in results]
    if method == "none":
        adjusted = p_values
        passed = [p <= HISTORICAL_ALPHA for p in p_values]
    elif method == "bonferroni":
        adjusted = [min(1.0, p * m) for p in p_values]
        passed = [p <= HISTORICAL_ALPHA / m for p in p_values]
    else:
        from statsmodels.stats.multitest import multipletests

        q = BH_DEFAULT_Q if correction.q is None else correction.q
        if not 0.0 < q < 1.0:
            raise LedgerError("the BH q must be between 0 and 1")
        rejected, corrected, _, _ = multipletests(p_values, alpha=q, method="fdr_bh")
        adjusted = [float(p) for p in corrected]
        passed = [bool(flag) for flag in rejected]
    # A thin result entered at p = 1.0, which no level below 1 lets through.
    survived = frozenset(name for name, ok in zip(names, passed) if ok)
    return dict(zip(names, adjusted)), survived


def survivors(results: Sequence[RuleResult], correction: Correction) -> frozenset[str]:
    """The variants whose result survives the correction.

    `none` (for one candidate) takes p <= `HISTORICAL_ALPHA`. `bonferroni` takes
    p <= 0.05 / m. `bh` takes the false discovery rate rejections at q (BH_DEFAULT_Q
    when q is None).
    """
    return _corrected(results, correction)[1]


def adjusted_p(
    results: Sequence[RuleResult], correction: Correction
) -> dict[str, float]:
    """The corrected p of each variant: BH-adjusted, `min(1, p * m)` for Bonferroni,
    or p itself for `none`. A result below its minimum n shows 1.0."""
    return _corrected(results, correction)[0]


# ── the historical verdict ──────────────────────────────────────────────────


@dataclass(frozen=True)
class HistoricalVerdict:
    """The verdict on a plan's holdout, with every result behind it."""

    label: Literal["pass", "fail", "capped-pass", "capped-fail", "n/a"]
    results: tuple[RuleResult, ...]
    survivors: frozenset[str]
    m: int
    adjusted: Mapping[str, float]  # corrected p per candidate
    correction: Correction
    n_sessions: int


def historical_verdict(
    days: Mapping[str, Sequence[Day]],
    *,
    rule: str,
    thresholds: Mapping[str, Any],
    hit_threshold_pct: float,
    correction: Correction,
    candidates: Sequence[str],
    rivals: Sequence[str],
    holdout_sessions: Sequence[dt.date] | None,
    seed: int,
    seen: bool,
) -> HistoricalVerdict:
    """The verdict on a plan's holdout: each candidate through `rule` on the
    holdout sessions only, then the correction over the candidates.

    `holdout_sessions` None means the plan has no holdout: the label is `n/a`. An
    empty list is a holdout with no trading session in it, and raises
    `DailyIncomplete`, so a plan cannot escape the rule with a weekend holdout.

    Every holdout session needs a day for every candidate and every rival, or
    `DailyIncomplete` names the variant and the first session it lacks; no session
    is skipped. Rows outside the holdout are ignored. A variant in `days` that is
    neither a candidate nor a rival also raises `DailyIncomplete`: the plan gives it
    no part, and a variant left out of the correction would lower m. Rivals are used
    only through `beats_rival` and are not in m.

    The label is `pass` when a candidate survives, else `fail`; with `seen` (the
    holdout was read before the plan was locked) it is `capped-pass` or
    `capped-fail`.
    """
    if holdout_sessions is None:
        return HistoricalVerdict("n/a", (), frozenset(), 0, {}, correction, 0)
    sessions = sorted(set(holdout_sessions))
    if not sessions:
        raise DailyIncomplete("the holdout holds no trading session")
    if not candidates:
        raise DailyIncomplete("no candidate variant")
    named = [*candidates, *rivals]
    repeated = _first_repeat(named)
    if repeated is not None:
        raise LedgerError(
            f"variant {repeated!r} is named twice among the candidates and rivals"
        )
    if correction.method == "none" and len(candidates) > 1:
        raise LedgerError(
            "more than one candidate needs the bh or bonferroni correction, not none"
        )
    unnamed = sorted(set(days) - set(named))
    if unnamed:
        raise DailyIncomplete(
            f"the daily file holds variant {unnamed[0]!r}, "
            "which is neither a candidate nor a rival"
        )
    holdout = {name: _on_sessions(days, name, sessions) for name in named}
    results = tuple(
        evaluate(
            rule,
            thresholds,
            {name: holdout[name], **{rival: holdout[rival] for rival in rivals}},
            name,
            hit_threshold_pct=hit_threshold_pct,
            seed=seed,
        )
        for name in candidates
    )
    adjusted, survived = _corrected(results, correction)
    if seen:
        label = "capped-pass" if survived else "capped-fail"
    else:
        label = "pass" if survived else "fail"
    return HistoricalVerdict(
        label, results, survived, len(results), adjusted, correction, len(sessions)
    )


# ── the forward verdict ─────────────────────────────────────────────────────


def pick_candidates(
    result: HistoricalVerdict, recorded: Sequence[str], k: int
) -> tuple[str, ...]:
    """The candidates that go to the forward test.

    `recorded` names the candidates the counted run recorded, and `k`, at least 1,
    is how many go forward. With a holdout, `recorded` must be the variants of
    `result.results`, each once. They are ranked by historical p, a result below
    its minimum n as p = 1.0 and ties by name, and the best `k` are returned, best
    first, or all of them when there are fewer. With no holdout (`result.label` is
    `n/a`) there is no p to rank by, so all of `recorded` is returned as given.
    """
    if k < 1:
        raise LedgerError("k must be at least 1")
    if result.label == "n/a":
        return tuple(recorded)
    repeated = _first_repeat(recorded)
    if repeated is not None:
        raise LedgerError(f"variant {repeated!r} is recorded twice")
    unmatched = sorted({one.variant for one in result.results} ^ set(recorded))
    if unmatched:
        raise LedgerError(
            f"variant {unmatched[0]!r} is in only one of the recorded candidates "
            "and the historical results"
        )
    ranked = sorted(result.results, key=lambda one: (_counted_p(one), one.variant))
    return tuple(one.variant for one in ranked[:k])


@dataclass(frozen=True)
class ForwardVerdict:
    """The verdict on one candidate's forward set."""

    variant: str
    label: Literal["pass", "fail", "inconclusive"]
    state: Literal["complete", "starved"]
    sessions: tuple[dt.date, ...]  # the set, in order
    result: RuleResult | None  # None when starved
    alpha: float


def forward_verdict(
    days: Mapping[str, Sequence[Day]],
    *,
    rule: str,
    thresholds: Mapping[str, Any],
    hit_threshold_pct: float,
    candidate: str,
    rivals: Sequence[str],
    eligible: Sequence[dt.date],
    n_sessions: int,
    min_trades: int,
    alpha: float,
    seed: int,
) -> ForwardVerdict:
    """The verdict on one candidate: `rule` on its forward set, at level `alpha`.

    `eligible` is the consecutive sessions after the lock, ascending. The candidate
    and every rival need a day for each of them, also past the end of the set, or
    `DailyIncomplete` names the variant and the first session it lacks. Rows on
    other dates, and variants in `days` that are neither, are ignored.

    The candidate's own trade counts fix the set (`forward.select_set`), and the
    rule sees only the rows of its sessions, the rivals' too. A set that is not yet
    complete raises `DailyIncomplete`. A starved one runs no rule and is
    `inconclusive`. Otherwise the label is `pass` when the result has its minimum n
    and p <= `alpha`, else `fail`.
    """
    if not 0.0 < alpha <= FORWARD_ALPHA:
        raise LedgerError(f"alpha must be above 0 and at most {FORWARD_ALPHA}")
    rows = {name: _on_sessions(days, name, eligible) for name in (candidate, *rivals)}
    chosen = forward.select_set(
        [(day.date, day.n_trades) for day in rows[candidate]],
        n_sessions=n_sessions,
        min_trades=min_trades,
    )
    if chosen.state == "growing":
        raise DailyIncomplete("the forward set is not complete")
    if chosen.state == "starved":
        return ForwardVerdict(
            candidate, "inconclusive", "starved", chosen.sessions, None, alpha
        )
    # The set is a prefix of the eligible sessions, so it is also a prefix of each
    # variant's rows, which is what this slice relies on.
    in_set = {name: own[: len(chosen.sessions)] for name, own in rows.items()}
    result = evaluate(
        rule,
        thresholds,
        in_set,
        candidate,
        hit_threshold_pct=hit_threshold_pct,
        seed=seed,
    )
    passed = result.enough_n and result.p_value <= alpha
    return ForwardVerdict(
        candidate,
        "pass" if passed else "fail",
        "complete",
        chosen.sessions,
        result,
        alpha,
    )
