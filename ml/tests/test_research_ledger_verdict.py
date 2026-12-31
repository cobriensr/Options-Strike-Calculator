"""The verdict library: reads the daily file back and computes every verdict from it.

No test touches R2: the daily files are built in memory, by the ledger's own
writer functions or by pyarrow, and the conftest's autouse in-memory ledger stays
in place. Every variant name, date and number here is made up. The bootstrap
tests use the full 10,000 resamples only on series of at most 60 points; the test
that checks the draw itself shrinks it to 200 so a plain-Python reference loop can
follow it.
"""

from __future__ import annotations

import ast
import io
import json
import math
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from research_ledger import constants, ledger, verdict
from research_ledger.store import LedgerError
from research_ledger.verdict import (
    BH_DEFAULT_Q,
    RULES,
    Correction,
    DailyFileInvalid,
    DailyIncomplete,
    Day,
    ForwardVerdict,
    RuleResult,
    adjusted_p,
    evaluate,
    forward_verdict,
    historical_verdict,
    pick_candidates,
    read_daily,
    survivors,
)

START = date(2026, 3, 2)
BH = Correction("bh", 0.10)
BONFERRONI = Correction("bonferroni", None)
NONE = Correction("none", None)

RATE = {"min_rate": 0.5, "min_n": 30}
MEAN = {"min_mean": 0.0, "min_n": 20, "block_days": 5}
RIVAL = {"rival": "rival", "margin": 0.0, "min_n": 20, "block_days": 5}
THRESHOLDS = {"rate_above": RATE, "mean_return_above": MEAN, "beats_rival": RIVAL}


def session(i: int) -> date:
    return START + timedelta(days=i)


def traded(i: int, average_return: float, trades: int = 1) -> Day:
    """A session where `trades` trades each returned `average_return` percent."""
    wins = trades if average_return > 0 else 0
    return Day(session(i), trades, average_return * trades, wins)


def idle(i: int) -> Day:
    return Day(session(i), 0, 0.0, 0)


def series(returns: list[float | None], first: int = 0) -> tuple[Day, ...]:
    """One day per entry from session `first`: a return, or None for no trades."""
    return tuple(
        idle(i) if value is None else traded(i, value)
        for i, value in enumerate(returns, first)
    )


def hits(k: int, n: int) -> list[float | None]:
    """`n` observation days, `k` of them +1.0 (a hit) and the rest -1.0."""
    return [1.0] * k + [-1.0] * (n - k)


def run_rule(
    rule: str,
    thresholds: dict[str, Any],
    days: dict[str, tuple[Day, ...]],
    variant: str = "a",
    *,
    hit: float = 0.0,
    seed: int = 7,
) -> RuleResult:
    return evaluate(rule, thresholds, days, variant, hit_threshold_pct=hit, seed=seed)


def result(name: str, p_value: float, *, enough_n: bool = True) -> RuleResult:
    return RuleResult(name, "rate_above", 50, enough_n, p_value, {})


# ── rate_above ──────────────────────────────────────────────────────────────


def test_rate_above_matches_the_exact_binomial() -> None:
    days = {"a": series(hits(29, 40))}

    found = run_rule("rate_above", RATE, days)

    assert found.n == 40
    assert found.enough_n is True
    assert found.p_value == pytest.approx(0.003213, abs=1e-6)
    assert found.numbers["k"] == 29
    assert found.numbers["n"] == 40
    assert found.numbers["rate"] == pytest.approx(0.725)
    assert found.numbers["wilson_low"] == pytest.approx(0.57165, abs=1e-5)
    assert found.numbers["wilson_high"] == pytest.approx(0.83892, abs=1e-5)
    assert found.numbers["min_rate"] == 0.5

    stricter = run_rule(
        "rate_above", {"min_rate": 0.6, "min_n": 30}, {"a": series(hits(30, 40))}
    )
    assert stricter.p_value == pytest.approx(0.035222, abs=1e-6)


@pytest.mark.parametrize(
    ("threshold", "total", "trades", "is_hit"),
    [
        (0.0, 0.0, 1, True),
        (0.0, -0.0001, 1, False),
        (0.0, 0.0, 3, True),  # three trades that net to nothing
        (0.0, -0.0004, 4, False),  # -0.0001 a trade
        # +10% on 0.10 in and 0.11 out computes just under 10.
        (10.0, (0.11 - 0.10) / 0.10 * 100, 1, True),
        (10.0, 9.99, 1, False),
    ],
)
def test_a_day_exactly_at_the_threshold_is_a_hit(
    threshold: float, total: float, trades: int, is_hit: bool
) -> None:
    assert (0.11 - 0.10) / 0.10 * 100 < 10.0  # the float the 1e-9 slack is for
    days = {"a": (Day(session(0), trades, total, 0),)}

    found = run_rule("rate_above", {"min_rate": 0.5, "min_n": 1}, days, hit=threshold)

    assert found.numbers["k"] == (1 if is_hit else 0)


def test_days_without_trades_are_not_observations() -> None:
    days = {"a": series([1.0, -1.0] * 20 + [None] * 10)}

    found = run_rule("rate_above", RATE, days)

    assert found.n == 40
    assert found.numbers["n"] == 40
    assert found.numbers["k"] == 20


@pytest.mark.parametrize("rule", sorted(RULES))
def test_no_observations_gives_p_one(rule: str) -> None:
    days = {"a": series([None] * 10), "rival": ()}

    found = run_rule(rule, THRESHOLDS[rule], days)

    assert found.n == 0
    assert found.p_value == 1.0
    assert found.enough_n is False
    json.dumps(found.numbers, allow_nan=False)
    for key in ("rate", "wilson_low", "wilson_high", "mean", "mean_difference"):
        if key in found.numbers:
            assert found.numbers[key] is None
    if RULES[rule].bootstrap:
        assert found.numbers["resamples"] == 0  # nothing was drawn
        assert found.numbers["scale"] is None


# ── the block bootstrap ─────────────────────────────────────────────────────


def spread(n: int, mean: float, seed: int = 3) -> list[float | None]:
    """`n` made-up returns with exactly this mean."""
    noise = np.random.default_rng(seed).normal(0.0, 1.0, n)
    return list(noise - noise.mean() + mean)


def test_too_few_observations_for_the_blocks_never_pass(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    days = {"a": series(spread(40, 0.5))}

    enough = run_rule(
        "mean_return_above", {"min_mean": 0.0, "min_n": 30, "block_days": 20}, days
    )
    assert enough.enough_n is True
    assert "too_few_for_blocks" not in enough.numbers
    assert enough.numbers["resamples"] == 10_000
    assert enough.numbers["scale"] == pytest.approx(2**0.5)  # 40 points, blocks of 20
    assert enough.p_value < 0.5

    def no_draw(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("a series under the floor must draw nothing")

    # 40 points with blocks of 21, and 39 points with blocks of 20: one short of 2 x b.
    below_floor = [(21, series(spread(40, 0.5))), (20, series(spread(39, 0.5)))]
    monkeypatch.setattr(np.random, "default_rng", no_draw)
    for block_days, thin_series in below_floor:
        thin = run_rule(
            "mean_return_above",
            {"min_mean": 0.0, "min_n": 30, "block_days": block_days},
            {"a": thin_series},
        )
        assert thin.p_value == 1.0
        assert thin.enough_n is False
        assert thin.numbers["too_few_for_blocks"] is True
        assert thin.numbers["resamples"] == 0  # nothing was drawn
        assert thin.numbers["scale"] is None

    five = {"a": series([1.0, -30.0, 25.0, -10.0, 15.0])}
    floor_five = run_rule(
        "mean_return_above", {"min_mean": 0.0, "min_n": 1, "block_days": 5}, five
    )
    assert floor_five.p_value == 1.0
    assert floor_five.numbers["resamples"] == 0
    assert floor_five.numbers["scale"] is None
    for correction in (BH, BONFERRONI, NONE):
        assert survivors([floor_five], correction) == frozenset()


def test_the_floor_applies_to_beats_rival_too() -> None:
    days = {"a": series([1.0] * 9), "rival": series([0.0] * 9)}

    found = run_rule(
        "beats_rival",
        {"rival": "rival", "margin": 0.0, "min_n": 1, "block_days": 5},
        days,
    )

    assert found.p_value == 1.0
    assert found.enough_n is False
    assert found.numbers["too_few_for_blocks"] is True
    assert found.numbers["resamples"] == 0
    assert found.numbers["scale"] is None


@pytest.mark.parametrize("rule", ["mean_return_above", "beats_rival"])
def test_above_the_floor_but_below_min_n_still_computes_p_and_is_not_enough(
    rule: str,
) -> None:
    days = {"a": series(spread(12, 1.5)), "rival": series(spread(12, 0.0, seed=4))}

    found = run_rule(rule, THRESHOLDS[rule], days)  # min_n is 20, blocks are 5

    assert found.n == 12
    assert found.enough_n is False
    assert found.p_value < 1.0
    assert "too_few_for_blocks" not in found.numbers
    assert found.numbers["resamples"] == 10_000
    assert found.numbers["scale"] == pytest.approx((12 / 7) ** 0.5)


@pytest.mark.parametrize("rule", ["mean_return_above", "beats_rival"])
def test_the_bootstrap_is_pinned(rule: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """A plain loop over the same draw gives the same p. n = 12 and blocks of 5, so
    the last block is cut to fit and a block that starts late wraps to the front."""
    resamples = 200
    monkeypatch.setattr(verdict, "BOOTSTRAP_RESAMPLES", resamples)
    own = [1.2, -0.4, 0.9, 2.1, -1.5, 0.3, 0.8, -0.2, 1.7, 0.5, -0.9, 1.1]
    theirs = [0.1, 0.3, -0.5, 0.4, 0.2, -0.1, 0.0, 0.6, -0.3, 0.2, 0.1, 0.5]
    days = {"a": series(own), "rival": series(theirs)}
    if rule == "mean_return_above":
        thresholds = {"min_mean": 0.3, "min_n": 5, "block_days": 5}
        values, null_mean = own, 0.3
    else:
        thresholds = {"rival": "rival", "margin": 0.2, "min_n": 5, "block_days": 5}
        values = [a - b for a, b in zip(own, theirs)]
        null_mean = 0.2

    found = run_rule(rule, thresholds, days, seed=11)

    n, block_days = len(values), 5
    mean = float(np.mean(values))
    scale = math.sqrt(n / (n - block_days))
    shifted = [value - mean + null_mean for value in values]
    starts = np.random.default_rng(11).integers(
        0, n, size=(resamples, math.ceil(n / block_days))
    )
    reached = 0
    reached_unscaled = 0
    for row in starts:
        sample = [shifted[(int(s) + j) % n] for s in row for j in range(block_days)]
        resample_mean = sum(sample[:n]) / n
        if null_mean + (resample_mean - null_mean) * scale >= mean - 1e-12:
            reached += 1
        if resample_mean >= mean - 1e-12:
            reached_unscaled += 1
    assert found.p_value == (1 + reached) / (resamples + 1)
    assert 0 < reached < resamples  # the check can tell a wrong draw from the right one
    assert reached != reached_unscaled  # and the scaled draw from the unscaled one
    assert found.numbers["resamples"] == resamples
    assert found.numbers["scale"] == pytest.approx(scale)
    assert found.numbers["seed"] == 11


@pytest.mark.parametrize("rule", ["mean_return_above", "beats_rival"])
@pytest.mark.parametrize(
    ("n", "block_days", "scale"),
    [(20, 10, 2**0.5), (30, 5, 1.2**0.5), (40, 5, (40 / 35) ** 0.5)],
)
def test_the_scale_is_the_square_root_of_n_over_n_minus_b(
    rule: str, n: int, block_days: int, scale: float
) -> None:
    """The block bootstrap's variance of the mean runs about (1 - b/n) of the true
    one, so each resample's distance from the null is widened by sqrt(n / (n - b)).
    At n = 2b that is the largest the floor allows, sqrt(2)."""
    days = {"a": series(spread(n, 0.5)), "rival": series(spread(n, 0.0, seed=4))}
    thresholds = {
        "mean_return_above": {"min_mean": 0.0, "min_n": 5, "block_days": block_days},
        "beats_rival": {
            "rival": "rival",
            "margin": 0.0,
            "min_n": 5,
            "block_days": block_days,
        },
    }[rule]

    found = run_rule(rule, thresholds, days)

    assert found.numbers["scale"] == pytest.approx(scale)
    json.dumps(found.numbers, allow_nan=False)


def test_bootstrap_extremes() -> None:
    every_return_five = run_rule("mean_return_above", MEAN, {"a": series([5.0] * 30)})
    assert every_return_five.p_value == 1 / 10001

    # Float noise in the resample means stays inside the 1e-12 tolerance, also after
    # the scale widens it (40 points with blocks of 20 is the largest scale, sqrt 2).
    for value in (0.1, 250.7, -250.7, 500.123):
        for n, block_days in ((30, 5), (40, 20)):
            on_the_null = run_rule(
                "mean_return_above",
                {"min_mean": value, "min_n": 20, "block_days": block_days},
                {"a": series([value] * n)},
            )
            assert on_the_null.p_value == 1.0, (value, n, block_days)


def test_bootstrap_is_deterministic_and_order_free() -> None:
    days = {
        "a": series(spread(30, 0.4, seed=1)),
        "b": series(spread(30, 0.2, seed=2)),
        "c": series(spread(30, 0.6, seed=3)),
    }

    def p_values(order: list[str], seed: int = 7) -> dict[str, float]:
        return {
            name: run_rule("mean_return_above", MEAN, days, name, seed=seed).p_value
            for name in order
        }

    forward = p_values(["a", "b", "c"])
    assert p_values(["a", "b", "c"]) == forward
    assert p_values(["c", "b", "a"]) == forward
    assert p_values(["a", "b", "c"], seed=8) != forward


def test_days_are_taken_in_date_order() -> None:
    """A block is a run of consecutive sessions, so the order the rows come in must
    not change a result."""
    in_order = {
        "a": series(spread(30, 0.4, seed=1)),
        "rival": series(spread(30, 0.0, seed=2)),
    }
    order = np.random.default_rng(9).permutation(30)
    shuffled = {name: tuple(rows[i] for i in order) for name, rows in in_order.items()}

    for rule, thresholds in THRESHOLDS.items():
        found = run_rule(rule, thresholds, shuffled)
        assert found.p_value == run_rule(rule, thresholds, in_order).p_value
        assert found.numbers == run_rule(rule, thresholds, in_order).numbers


def test_the_rules_table_names_each_rule_and_what_it_takes() -> None:
    assert {
        name: (rule.name, set(rule.keys), rule.bootstrap)
        for name, rule in RULES.items()
    } == {
        "rate_above": ("rate_above", {"min_rate", "min_n"}, False),
        "mean_return_above": (
            "mean_return_above",
            {"min_mean", "min_n", "block_days"},
            True,
        ),
        "beats_rival": (
            "beats_rival",
            {"rival", "margin", "min_n", "block_days"},
            True,
        ),
    }
    with pytest.raises(TypeError):
        RULES["extra"] = RULES["rate_above"]  # type: ignore[index]


# ── beats_rival ─────────────────────────────────────────────────────────────


def paired_days() -> dict[str, tuple[Day, ...]]:
    own = (
        [traded(i, 1.0) for i in range(8)]  # both traded: +0.5 over the rival
        + [idle(8), idle(9)]  # the rival lost 4 and 6; the candidate sat out
        + [traded(10, 2.0)]  # only the candidate traded
        + [idle(11)]  # neither traded
    )
    theirs = (
        [traded(i, 0.5) for i in range(8)]
        + [traded(8, -4.0), traded(9, -6.0)]
        + [idle(10), idle(11)]
    )
    return {"a": tuple(own), "rival": tuple(theirs)}


def test_beats_rival_pairs_sessions_either_side_traded() -> None:
    thresholds = {"rival": "rival", "margin": 0.0, "min_n": 5, "block_days": 2}

    found = run_rule("beats_rival", thresholds, paired_days())

    # 8 sessions both traded, 2 where only the rival did, 1 where only the candidate
    # did; the session neither traded is left out.
    assert found.n == 11
    assert found.numbers["n"] == 11
    # Skipping the rival's two losing days scores 0 against -4 and -6: wins of +4, +6.
    assert found.numbers["mean_difference"] == pytest.approx((8 * 0.5 + 4 + 6 + 2) / 11)
    assert found.numbers["rival"] == "rival"
    assert found.numbers["margin"] == 0.0
    assert found.enough_n is True

    # A session with no row at all counts as no trades.
    without_rows = {
        "a": tuple(day for day in paired_days()["a"] if day.n_trades > 0),
        "rival": tuple(day for day in paired_days()["rival"] if day.n_trades > 0),
    }
    again = run_rule("beats_rival", thresholds, without_rows)
    assert again.n == 11
    assert again.p_value == found.p_value


def test_a_rival_must_be_a_recorded_variant_other_than_the_candidate() -> None:
    days = {"a": series([1.0] * 12), "b": series([0.0] * 12)}

    with pytest.raises(LedgerError, match="rival 'missing' is not a variant"):
        run_rule("beats_rival", {**RIVAL, "rival": "missing"}, days)
    with pytest.raises(LedgerError, match="own rival"):
        run_rule("beats_rival", {**RIVAL, "rival": "a"}, days)


# ── the thresholds ──────────────────────────────────────────────────────────


@pytest.mark.parametrize("rule", sorted(RULES))
def test_threshold_keys_must_match_exactly(rule: str) -> None:
    full = THRESHOLDS[rule]
    days = {"a": series([1.0] * 5), "rival": series([0.0] * 5)}
    assert RULES[rule].keys == frozenset(full)

    for key in full:
        short = {name: value for name, value in full.items() if name != key}
        with pytest.raises(LedgerError) as missing:
            run_rule(rule, short, days)
        assert str(sorted(full)) in str(missing.value)
        assert str(sorted(short)) in str(missing.value)

    extra = {**full, "not_a_key": 1}
    with pytest.raises(LedgerError) as surplus:
        run_rule(rule, extra, days)
    assert str(sorted(full)) in str(surplus.value)
    assert str(sorted(extra)) in str(surplus.value)


@pytest.mark.parametrize(
    ("rule", "change"),
    [
        ("mean_return_above", {"min_mean": math.nan}),
        ("mean_return_above", {"min_mean": math.inf}),
        ("mean_return_above", {"min_mean": "0"}),
        ("mean_return_above", {"min_n": True}),
        ("mean_return_above", {"min_n": 0}),
        ("mean_return_above", {"block_days": 0}),
        ("mean_return_above", {"block_days": 2.5}),
        ("rate_above", {"min_rate": 1.5}),
        ("rate_above", {"min_rate": math.nan}),
        ("beats_rival", {"margin": math.nan}),
        ("beats_rival", {"rival": 3}),
    ],
)
def test_a_threshold_that_is_not_a_usable_number_is_refused(
    rule: str, change: dict[str, Any]
) -> None:
    """A NaN threshold would compare false against every resample mean and pass."""
    days = {"a": series(spread(30, 0.5)), "rival": series(spread(30, 0.0, seed=4))}

    with pytest.raises(LedgerError):
        run_rule(rule, {**THRESHOLDS[rule], **change}, days)


def test_other_arguments_are_checked() -> None:
    days = {"a": series(spread(30, 0.5))}
    with pytest.raises(LedgerError, match="unknown rule"):
        run_rule("mean_above", MEAN, days)
    with pytest.raises(LedgerError, match="not in the daily file"):
        run_rule("mean_return_above", MEAN, days, "other")
    with pytest.raises(LedgerError, match="hit_threshold_pct"):
        run_rule("rate_above", RATE, days, hit=math.nan)
    for seed in (-1, True, 1.5):
        with pytest.raises(LedgerError, match="seed"):
            run_rule("mean_return_above", MEAN, days, seed=seed)
    twice = {"a": (traded(0, 1.0), traded(0, 2.0))}
    with pytest.raises(LedgerError, match="two rows"):
        run_rule("rate_above", RATE, twice)


@pytest.mark.parametrize("bad", [math.nan, math.inf, -math.inf])
def test_a_day_return_that_is_not_finite_is_refused(bad: float) -> None:
    """Days built by hand, not read from a file: a NaN return would otherwise make
    the bootstrap p 1/10001, a pass."""
    own = [*series(spread(29, 0.5)), Day(session(29), 2, bad, 1)]
    days = {"a": tuple(own), "rival": series(spread(30, 0.0, seed=4))}

    for rule, thresholds in THRESHOLDS.items():
        with pytest.raises(LedgerError, match="not finite"):
            run_rule(rule, thresholds, days)
    # The rival's days are checked too.
    with pytest.raises(LedgerError, match="'rival'.*not finite"):
        run_rule("beats_rival", RIVAL, {"a": days["rival"], "rival": days["a"]})


# ── correcting for the candidates tried ─────────────────────────────────────


def test_survivors_bh_and_bonferroni() -> None:
    results = [result(f"v{i}", p) for i, p in enumerate([0.001, 0.02, 0.03, 0.2])]

    assert survivors(results, BH) == {"v0", "v1", "v2"}
    assert list(adjusted_p(results, BH).values()) == pytest.approx(
        [0.004, 0.04, 0.04, 0.2]
    )
    assert survivors(results, BONFERRONI) == {"v0"}
    assert list(adjusted_p(results, BONFERRONI).values()) == pytest.approx(
        [0.004, 0.08, 0.12, 0.8]
    )

    pair = [result("v0", 0.04), result("v1", 0.06)]
    assert survivors(pair, BH) == {"v0", "v1"}
    assert list(adjusted_p(pair, BH).values()) == pytest.approx([0.06, 0.06])


def test_bonferroni_keeps_a_p_exactly_at_the_bar_and_caps_adjusted_p_at_one() -> None:
    results = [result("v0", 0.05 / 4)] + [result(f"v{i}", 0.9) for i in (1, 2, 3)]

    assert survivors(results, BONFERRONI) == {"v0"}
    assert adjusted_p([result("v0", 0.6), result("v1", 0.7)], BONFERRONI) == {
        "v0": 1.0,
        "v1": 1.0,
    }


def test_no_correction_is_the_historical_level() -> None:
    assert survivors([result("v0", 0.05)], NONE) == {"v0"}
    assert survivors([result("v0", 0.0500001)], NONE) == frozenset()
    assert adjusted_p([result("v0", 0.03)], NONE) == {"v0": 0.03}


def test_bh_without_a_q_uses_the_default() -> None:
    results = [result("v0", 0.02), result("v1", 0.05), result("v2", 0.7)]

    assert BH_DEFAULT_Q == 0.10
    assert survivors(results, Correction("bh", None)) == {"v0", "v1"}
    assert survivors(results, Correction("bh", BH_DEFAULT_Q)) == {"v0", "v1"}
    assert survivors(results, Correction("bh", 0.05)) == frozenset()


@pytest.mark.parametrize("q", [0.0, 1.0, -0.1, 2.0])
def test_a_bh_q_outside_zero_to_one_is_refused(q: float) -> None:
    with pytest.raises(LedgerError, match="q"):
        survivors([result("v0", 0.01)], Correction("bh", q))


def test_an_unknown_correction_or_a_repeated_variant_is_refused() -> None:
    with pytest.raises(LedgerError, match="unknown correction"):
        survivors([], Correction("holm", None))  # type: ignore[arg-type]
    with pytest.raises(LedgerError, match="same variant 'v1'"):
        survivors([result("v0", 0.01), result("v1", 0.01), result("v1", 0.02)], BH)


def test_a_candidate_below_min_n_counts_in_m_but_never_survives() -> None:
    # Ten hits in ten against 0.5 gives p = 0.5**10 = 0.001, so it would pass by itself.
    thin = result("thin", 0.001, enough_n=False)
    strong = result("strong", 0.03)

    assert survivors([thin, strong], BONFERRONI) == frozenset()  # 0.03 > 0.05 / 2
    assert survivors([strong], BONFERRONI) == {"strong"}
    assert adjusted_p([thin, strong], BONFERRONI) == {"thin": 1.0, "strong": 0.06}

    sessions = [session(i) for i in range(30)]
    days = {
        "full": series(hits(29, 30)),
        "short": series([1.0] * 12 + [None] * 18),  # 12 observations, 12 hits
    }
    found = historical_verdict(
        days,
        rule="rate_above",
        thresholds={"min_rate": 0.5, "min_n": 20},
        hit_threshold_pct=0.0,
        correction=BONFERRONI,
        candidates=["full", "short"],
        rivals=[],
        holdout_sessions=sessions,
        seed=1,
        seen=False,
    )
    assert found.m == 2
    assert found.results[1].enough_n is False
    assert found.results[1].p_value < 0.001  # it would have passed on its own
    assert found.survivors == {"full"}
    assert found.adjusted["short"] == 1.0


def test_thin_variants_enter_the_correction_at_p_1() -> None:
    thin = [
        result("thin1", 0.001, enough_n=False),
        result("thin2", 0.002, enough_n=False),
    ]
    middle = result("middle", 0.09)

    assert survivors([*thin, middle], BH) == frozenset()
    adjusted = adjusted_p([*thin, middle], BH)
    assert adjusted["thin1"] == 1.0
    assert adjusted["thin2"] == 1.0
    # The same three p values at full n pass together under BH.
    full = [result("thin1", 0.001), result("thin2", 0.002), middle]
    assert survivors(full, BH) == {"thin1", "thin2", "middle"}


def test_empty_results_have_no_survivors(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("multipletests must not be called for no results")

    monkeypatch.setattr("statsmodels.stats.multitest.multipletests", refuse)

    assert survivors([], BH) == frozenset()
    assert adjusted_p([], BH) == {}


# ── the historical verdict ──────────────────────────────────────────────────

HOLDOUT = [session(i) for i in range(30)]


def verdict_for(
    days: dict[str, tuple[Day, ...]],
    *,
    rule: str = "rate_above",
    thresholds: dict[str, Any] | None = None,
    correction: Correction = BH,
    candidates: list[str] | None = None,
    rivals: list[str] | None = None,
    holdout: list[date] | None = HOLDOUT,
    seen: bool = False,
) -> verdict.HistoricalVerdict:
    return historical_verdict(
        days,
        rule=rule,
        thresholds=thresholds or {"min_rate": 0.5, "min_n": 20},
        hit_threshold_pct=0.0,
        correction=correction,
        candidates=["a"] if candidates is None else candidates,
        rivals=[] if rivals is None else rivals,
        holdout_sessions=holdout,
        seed=5,
        seen=seen,
    )


def test_a_missing_holdout_session_is_an_error_not_a_skip() -> None:
    both = {"a": series(hits(29, 30)), "b": series(hits(29, 30))}
    without = {
        "a": both["a"],
        "b": tuple(
            day for day in both["b"] if day.date not in (session(7), session(12))
        ),
    }

    with pytest.raises(DailyIncomplete) as caught:
        verdict_for(without, candidates=["a", "b"])

    assert "'b'" in str(caught.value)
    assert session(7).isoformat() in str(caught.value)  # the first one missing
    assert session(12).isoformat() not in str(caught.value)

    # A rival is held to the same rule, and so is a variant with no rows at all.
    no_rival_rows = {"a": both["a"], "r": both["b"][:20]}
    with pytest.raises(DailyIncomplete, match=r"'r'.*" + session(20).isoformat()):
        verdict_for(
            no_rival_rows,
            rule="beats_rival",
            thresholds=RIVAL,
            rivals=["r"],
        )
    with pytest.raises(DailyIncomplete, match=r"'ghost'.*" + session(0).isoformat()):
        verdict_for({"a": both["a"]}, candidates=["a", "ghost"])


def test_rows_outside_the_holdout_are_ignored() -> None:
    inside = series(hits(29, 30))
    outside = series([-50.0] * 30, first=30)

    plain = verdict_for({"a": inside})
    padded = verdict_for({"a": inside + outside})

    assert padded.results == plain.results
    assert padded.n_sessions == 30


def test_an_unrecorded_variant_in_the_file_is_an_error() -> None:
    days = {"a": series(hits(29, 30)), "ghost": series(hits(29, 30))}

    with pytest.raises(
        DailyIncomplete, match=r"'ghost'.*neither a candidate nor a rival"
    ):
        verdict_for(days)


def test_no_holdout_is_na_and_seen_caps_the_label() -> None:
    strong = {"a": series(hits(29, 30))}
    weak = {"a": series(hits(15, 30))}

    for seen in (False, True):
        none = verdict_for(strong, holdout=None, seen=seen)
        assert none.label == "n/a"
        assert none.results == ()
        assert none.m == 0
        assert none.survivors == frozenset()
        assert none.n_sessions == 0
    assert verdict_for(strong).label == "pass"
    assert verdict_for(strong, seen=True).label == "capped-pass"
    assert verdict_for(weak).label == "fail"
    assert verdict_for(weak, seen=True).label == "capped-fail"


def test_a_passing_verdict_carries_its_numbers() -> None:
    found = verdict_for({"a": series(hits(29, 30))})

    assert found.survivors == {"a"}
    assert found.m == 1
    assert found.n_sessions == 30
    assert found.correction == BH
    assert [one.variant for one in found.results] == ["a"]
    assert found.adjusted["a"] == pytest.approx(found.results[0].p_value)


def test_a_holdout_with_no_session_is_an_error() -> None:
    with pytest.raises(DailyIncomplete, match="no trading session"):
        verdict_for({"a": series(hits(29, 30))}, holdout=[])


def test_holdout_sessions_may_come_in_any_order_and_repeat() -> None:
    days = {"a": series(hits(29, 30))}

    shuffled = verdict_for(days, holdout=[*reversed(HOLDOUT), HOLDOUT[0]])

    assert shuffled.n_sessions == 30
    assert shuffled.results == verdict_for(days).results


def test_rivals_are_not_in_m() -> None:
    days = {
        "a": series(spread(30, 1.5, seed=1)),
        "b": series(spread(30, 1.0, seed=2)),
        "r": series(spread(30, 0.0, seed=3)),
    }
    thresholds = {"rival": "r", "margin": 0.0, "min_n": 20, "block_days": 5}

    found = verdict_for(
        days,
        rule="beats_rival",
        thresholds=thresholds,
        candidates=["a", "b"],
        rivals=["r"],
    )

    assert found.m == 2
    assert [one.variant for one in found.results] == ["a", "b"]
    assert set(found.adjusted) == {"a", "b"}
    assert all(one.numbers["rival"] == "r" for one in found.results)
    assert all(one.n == 30 for one in found.results)

    with pytest.raises(LedgerError, match="rival 'b' is not a variant.*plan's rivals"):
        verdict_for(
            days,
            rule="beats_rival",
            thresholds={**thresholds, "rival": "b"},  # a candidate is not a rival
            candidates=["a", "b"],
            rivals=["r"],
        )


def test_no_candidates_is_an_error() -> None:
    with pytest.raises(DailyIncomplete, match="no candidate variant"):
        verdict_for(
            {"r": series(hits(29, 30))},
            rule="beats_rival",
            thresholds=RIVAL,
            candidates=[],
            rivals=["r"],
        )


def test_repeated_names_and_uncorrected_pairs_are_refused() -> None:
    days = {"a": series(hits(29, 30)), "b": series(hits(29, 30))}

    with pytest.raises(LedgerError, match="variant 'b' is named twice"):
        verdict_for(days, candidates=["a", "b"], rivals=["b"])
    with pytest.raises(LedgerError, match="variant 'a' is named twice"):
        verdict_for(days, candidates=["a", "a"])
    with pytest.raises(LedgerError, match="not none"):
        verdict_for(days, candidates=["a", "b"], correction=NONE)
    assert verdict_for({"a": days["a"]}, correction=NONE).label == "pass"


# ── the forward candidates ──────────────────────────────────────────────────


def judged(*results: RuleResult) -> verdict.HistoricalVerdict:
    """A historical verdict on a holdout that holds these results."""
    return verdict.HistoricalVerdict(
        "fail", results, frozenset(), len(results), {}, BH, 30
    )


def test_pick_candidates_takes_the_smallest_p_and_breaks_ties_by_name() -> None:
    found = judged(
        result("d", 0.20), result("c", 0.03), result("a", 0.03), result("b", 0.01)
    )

    assert pick_candidates(found, ["c", "d", "b", "a"], 2) == ("b", "a")


def test_pick_candidates_ranks_a_result_below_min_n_last() -> None:
    thin = result("a", 0.001, enough_n=False)

    assert pick_candidates(judged(thin, result("b", 0.5)), ["a", "b"], 1) == ("b",)
    # It ranks as p = 1.0, so against a full result at 1.0 the name decides.
    assert pick_candidates(judged(result("b", 1.0), thin), ["b", "a"], 1) == ("a",)


def test_pick_candidates_with_no_holdout_takes_every_recorded_candidate() -> None:
    no_holdout = verdict_for({"a": series(hits(29, 30))}, holdout=None)

    assert pick_candidates(no_holdout, ["c", "a", "b"], 1) == ("c", "a", "b")


def test_pick_candidates_returns_all_when_fewer_than_k_were_recorded() -> None:
    found = judged(result("a", 0.5), result("b", 0.1))

    assert pick_candidates(found, ["a", "b"], 3) == ("b", "a")


def test_pick_candidates_refuses_k_below_one_or_a_recorded_list_that_is_not_the_results() -> (
    None
):
    found = judged(result("a", 0.01), result("b", 0.02))
    no_holdout = verdict_for({"a": series(hits(29, 30))}, holdout=None)

    for k in (0, -1):
        for historical in (found, no_holdout):
            with pytest.raises(LedgerError, match="k must be at least 1"):
                pick_candidates(historical, ["a", "b"], k)
    with pytest.raises(LedgerError, match="variant 'b' is in only one of"):
        pick_candidates(found, ["a"], 1)  # a result that was not recorded
    with pytest.raises(LedgerError, match="variant 'c' is in only one of"):
        pick_candidates(found, ["a", "b", "c"], 1)  # recorded, with no result
    with pytest.raises(LedgerError, match="variant 'a' is recorded twice"):
        pick_candidates(found, ["a", "a", "b"], 1)


# ── the forward verdict ─────────────────────────────────────────────────────

ELIGIBLE = [session(i) for i in range(40)]
STRONG = {"a": series(hits(34, 40))}  # 34 hits in 40 sessions, one trade each


def judge_forward(
    days: dict[str, tuple[Day, ...]],
    *,
    rule: str = "rate_above",
    thresholds: dict[str, Any] | None = None,
    rivals: list[str] | None = None,
    eligible: list[date] = ELIGIBLE,
    n_sessions: int = 40,
    min_trades: int = 30,
    hit: float = 0.0,
    alpha: float = 0.05,
) -> ForwardVerdict:
    return forward_verdict(
        days,
        rule=rule,
        thresholds=thresholds or {"min_rate": 0.5, "min_n": 40},
        hit_threshold_pct=hit,
        candidate="a",
        rivals=[] if rivals is None else rivals,
        eligible=eligible,
        n_sessions=n_sessions,
        min_trades=min_trades,
        alpha=alpha,
        seed=5,
    )


def test_forward_verdict_passes_on_a_strong_series_at_the_family_alpha() -> None:
    found = judge_forward(STRONG)

    assert found.variant == "a"
    assert found.label == "pass"
    assert found.state == "complete"
    assert found.sessions == tuple(ELIGIBLE)
    assert found.alpha == 0.05
    assert found.result is not None
    assert found.result.variant == "a"
    assert found.result.n == 40
    assert found.result.numbers["k"] == 34
    assert found.result.p_value == pytest.approx(4_598_479 / 2**40)  # about 4.2e-6
    assert judge_forward(STRONG, hit=2.0).label == "fail"  # no day returns 2%


def test_the_same_series_fails_at_a_smaller_alpha() -> None:
    found = judge_forward(STRONG, alpha=1e-6)

    assert found.label == "fail"
    assert found.alpha == 1e-6
    assert found.result is not None
    assert found.result.p_value > 1e-6
    assert judge_forward(STRONG, alpha=found.result.p_value).label == "pass"


def test_the_loosest_alpha_is_the_forward_level(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ceiling = verdict.FORWARD_ALPHA
    assert ceiling == 0.05
    assert judge_forward(STRONG, alpha=ceiling).label == "pass"
    with pytest.raises(LedgerError, match=f"at most {ceiling}$"):
        judge_forward(STRONG, alpha=math.nextafter(ceiling, 1.0))

    # The ceiling is this constant, not the historical level of the same value.
    monkeypatch.setattr(verdict, "FORWARD_ALPHA", 0.01)
    assert judge_forward(STRONG, alpha=0.01).label == "pass"
    with pytest.raises(LedgerError, match="at most 0.01$"):
        judge_forward(STRONG, alpha=ceiling)


def test_a_result_below_min_n_fails_at_any_p() -> None:
    found = judge_forward(STRONG, thresholds={"min_rate": 0.5, "min_n": 41})

    assert found.result is not None
    assert found.result.enough_n is False
    assert found.result.p_value < 0.05
    assert found.label == "fail"


def test_forward_verdict_uses_only_the_set_sessions() -> None:
    """Rows from before the first eligible session and after the set's last one
    change nothing."""
    eligible = [session(i) for i in range(5, 55)]
    inside = series(hits(34, 40), first=5)
    padded = series([-50.0] * 5) + inside + series([-50.0] * 10, first=45)

    found = judge_forward({"a": padded}, eligible=eligible)

    assert found.sessions == tuple(eligible[:40])
    assert found == judge_forward({"a": inside}, eligible=eligible[:40])


def test_forward_verdict_ignores_the_other_variants_of_the_run() -> None:
    """A forward run holds every candidate; each is judged without the others."""
    among = {**STRONG, "other": series([-50.0] * 3)}  # rows missing too

    assert judge_forward(among) == judge_forward(STRONG)
    with pytest.raises(LedgerError, match="rival 'other' is not a variant"):
        judge_forward(
            {**STRONG, "other": STRONG["a"]},
            rule="beats_rival",
            thresholds={**RIVAL, "rival": "other"},  # not one of the rivals given
        )


def test_a_starved_set_is_inconclusive() -> None:
    # 3 sessions with trades in 25, where the set needs 10, so it starves at 20.
    returns = [1.0 if i < 3 else None for i in range(25)]
    eligible = [session(i) for i in range(25)]

    found = judge_forward(
        {"a": series(returns)},
        thresholds={"min_rate": 0.5, "min_n": 1},
        eligible=eligible,
        n_sessions=10,
        min_trades=3,
    )

    assert found == ForwardVerdict(
        "a", "inconclusive", "starved", tuple(eligible[:20]), None, 0.05
    )


def test_a_growing_set_raises_daily_incomplete() -> None:
    short = {"a": series(hits(34, 39))}
    not_complete = "^the forward set is not complete$"

    for eligible in (ELIGIBLE[:39], []):
        with pytest.raises(DailyIncomplete, match=not_complete):
            judge_forward(short, eligible=eligible)
    # Enough sessions, but one trade short of the floor.
    with pytest.raises(DailyIncomplete, match=not_complete):
        judge_forward(STRONG, min_trades=41)


def test_a_missing_session_row_raises_daily_incomplete_naming_it() -> None:
    eligible = [session(i) for i in range(50)]
    full = series(hits(34, 50))
    gaps = tuple(day for day in full if day.date not in (session(7), session(12)))
    against_r: dict[str, Any] = {
        "rule": "beats_rival",
        "thresholds": {**RIVAL, "rival": "r"},
        "rivals": ["r"],
        "eligible": eligible,
    }

    with pytest.raises(DailyIncomplete) as caught:
        judge_forward({"a": gaps}, eligible=eligible)

    assert "'a'" in str(caught.value)
    assert session(7).isoformat() in str(caught.value)  # the first one missing
    assert session(12).isoformat() not in str(caught.value)
    # A rival is held to every eligible session too, also one after the set ends.
    late_gap = tuple(day for day in series([0.0] * 50) if day.date != session(45))
    with pytest.raises(DailyIncomplete, match=r"'r'.*" + session(45).isoformat()):
        judge_forward({"a": full, "r": late_gap}, **against_r)
    # A variant with no rows at all lacks the first eligible session.
    with pytest.raises(DailyIncomplete, match=r"'r'.*" + session(0).isoformat()):
        judge_forward({"a": full}, **against_r)


def test_beats_rival_reads_the_rival_on_the_candidates_set() -> None:
    """The candidate sits out 5 sessions, so its set is 45 long; the rival trades
    every session and would fill a set of its own in 40."""
    eligible = [session(i) for i in range(50)]
    sat_out = {2, 7, 11, 19, 23}
    days = {
        "a": series([None if i in sat_out else 1.0 for i in range(45)] + [-50.0] * 5),
        "r": series([0.25] * 45) + series([50.0] * 5, first=45),
    }

    found = judge_forward(
        days,
        rule="beats_rival",
        thresholds={**RIVAL, "rival": "r"},
        rivals=["r"],
        eligible=eligible,
    )

    assert found.sessions == tuple(eligible[:45])
    assert found.result is not None
    assert found.result.rule == "beats_rival"
    assert found.result.n == 45
    # 40 sessions at +0.75 over the rival, and 5 sat out at -0.25.
    assert found.result.numbers["mean_difference"] == pytest.approx(28.75 / 45)
    assert found.result.numbers["rival"] == "r"
    assert found.result.numbers["seed"] == 5
    assert found.label == "pass"


@pytest.mark.parametrize("alpha", [0.0, -0.05, 0.0500001, 1.0, math.nan])
def test_alpha_out_of_range_is_refused(alpha: float) -> None:
    with pytest.raises(LedgerError, match="alpha"):
        judge_forward(STRONG, alpha=alpha)
    # Also for a set that would run no rule.
    with pytest.raises(LedgerError, match="alpha"):
        judge_forward(
            {"a": series([None] * 20)},
            eligible=[session(i) for i in range(20)],
            n_sessions=10,
            alpha=alpha,
        )


# ── reading the daily file ──────────────────────────────────────────────────


def table_bytes(**changes: Any) -> bytes:
    """A daily file of two rows for variant `a`; a keyword replaces a column, and
    None drops it."""
    columns: dict[str, Any] = {
        "date": pa.array([session(0), session(1)], type=pa.date32()),
        "variant": pa.array(["a", "a"], type=pa.string()),
        "n_trades": pa.array([2, 1], type=pa.int64()),
        "sum_return_pct": pa.array([3.0, -1.0], type=pa.float64()),
        "n_wins": pa.array([1, 0], type=pa.int64()),
    }
    columns.update(changes)
    sink = io.BytesIO()
    pq.write_table(pa.table({k: v for k, v in columns.items() if v is not None}), sink)
    return sink.getvalue()


def test_read_daily_round_trips_the_ledger_writer() -> None:
    def rows(variant: str, *entries: tuple[date, int, float, int]) -> Any:
        frame = {
            "date": [entry[0] for entry in entries],
            "n_trades": [entry[1] for entry in entries],
            "sum_return_pct": [entry[2] for entry in entries],
            "n_wins": [entry[3] for entry in entries],
        }
        added = ledger._daily_table(variant, frame, (None, None))
        assert added is not None
        return added[0]

    body = ledger._daily_parquet(
        [
            rows("rule-b", (session(2), 0, -0.0, 0), (session(0), 3, 4.5, 2)),
            rows("rule-a", (session(1), 1, -2.0, 0)),
            rows("rule-b", (session(1), 2, 0.5, 1)),
        ]
    )

    found = read_daily(body)

    assert list(found) == ["rule-a", "rule-b"]
    assert found["rule-a"] == (Day(session(1), 1, -2.0, 0),)
    assert found["rule-b"] == (
        Day(session(0), 3, 4.5, 2),
        Day(session(1), 2, 0.5, 1),
        Day(session(2), 0, 0.0, 0),
    )
    assert isinstance(found["rule-b"][0].n_trades, int)
    assert isinstance(found["rule-b"][0].sum_return_pct, float)


def test_read_daily_accepts_the_columns_and_rows_in_any_order() -> None:
    """The writer sorts by variant then date, but nothing a reader computes depends
    on the file's own order."""
    shuffled = pa.table(
        {
            "n_wins": pa.array([1, 0, 1], type=pa.int64()),
            "date": pa.array([session(2), session(5), session(1)], type=pa.date32()),
            "sum_return_pct": pa.array([2.0, -1.0, 3.0], type=pa.float64()),
            "variant": pa.array(["b", "a", "b"], type=pa.string()),
            "n_trades": pa.array([1, 1, 1], type=pa.int64()),
        }
    )
    sink = io.BytesIO()
    pq.write_table(shuffled, sink)

    found = read_daily(sink.getvalue())

    assert list(found) == ["a", "b"]
    assert found["a"] == (Day(session(5), 1, -1.0, 0),)
    assert found["b"] == (Day(session(1), 1, 3.0, 1), Day(session(2), 1, 2.0, 1))


def test_read_daily_of_a_file_with_no_rows_is_empty() -> None:
    no_rows = io.BytesIO()
    pq.write_table(pq.read_table(io.BytesIO(table_bytes())).slice(0, 0), no_rows)

    assert read_daily(no_rows.getvalue()) == {}

    no_columns = io.BytesIO()
    pq.write_table(pa.table({}).cast(pa.schema([])), no_columns)
    with pytest.raises(DailyFileInvalid, match="columns"):
        read_daily(no_columns.getvalue())


@pytest.mark.parametrize(
    ("changes", "match"),
    [
        ({"n_trades": pa.array([2.0, 1.0])}, "n_trades must be int64"),
        ({"extra": pa.array([1, 2])}, "columns must be exactly"),
        ({"n_wins": None}, "columns must be exactly"),
        ({"date": pa.array([session(0), session(0)], type=pa.date32())}, "repeated"),
        ({"sum_return_pct": pa.array([math.nan, -1.0])}, "sum_return_pct"),
        ({"sum_return_pct": pa.array([math.inf, -1.0])}, "sum_return_pct"),
        ({"n_wins": pa.array([3, 0], type=pa.int64())}, "n_wins exceeds n_trades"),
        ({"n_trades": pa.array([-1, 1], type=pa.int64())}, "must not be negative"),
        (
            {
                "n_trades": pa.array([0, 1], type=pa.int64()),
                "n_wins": pa.array([0, 0], type=pa.int64()),
            },
            "no trades",
        ),
        ({"n_trades": pa.array([2, None], type=pa.int64())}, "missing value"),
        ({"variant": pa.array(["a", None], type=pa.string())}, "missing value"),
        (
            {"date": pa.array([datetime(2026, 3, 2)] * 2, type=pa.timestamp("us"))},
            "date must be",
        ),
        ({"variant": pa.array(["a", "a"], type=pa.large_string())}, "variant must be"),
        ({"variant": pa.array(["bad name", "bad name"])}, "variant name"),
    ],
)
def test_read_daily_refuses_what_the_ledger_never_writes(
    changes: dict[str, Any], match: str
) -> None:
    with pytest.raises(DailyFileInvalid, match=match) as caught:
        read_daily(table_bytes(**changes))
    assert isinstance(caught.value, LedgerError)


def test_read_daily_refuses_bytes_that_are_not_parquet_or_are_too_large(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(DailyFileInvalid, match="not readable Parquet"):
        read_daily(b"this is not a parquet file")

    body = table_bytes()
    assert len(read_daily(body)["a"]) == 2
    monkeypatch.setattr(constants, "DAILY_MAX_BYTES", len(body) - 1)
    with pytest.raises(DailyFileInvalid, match="limit"):
        read_daily(body)


def test_a_repeated_date_names_the_variant() -> None:
    body = table_bytes(date=pa.array([session(0), session(0)], type=pa.date32()))

    with pytest.raises(DailyFileInvalid, match="variant 'a'"):
        read_daily(body)


def imported_modules(source: str) -> set[str]:
    """Every module `source` imports, at the top or inside a function.

    A relative import keeps its dots (`from .store import x` gives `.store`). Each
    name a from-import brings in also counts as a module under its base, because it
    may be one: `from research_ledger import verdict` gives `research_ledger` and
    `research_ledger.verdict`, and `from . import verdict` gives `.verdict`.
    """
    found: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            found.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = "." * node.level + (node.module or "")
            joiner = "" if node.module is None else "."
            if node.module is not None:
                found.add(base)
            found.update(f"{base}{joiner}{alias.name}" for alias in node.names)
    return found


def banned_in_the_image(source: str) -> set[str]:
    """What `source` imports that a module of the nightly image must not: `verdict`,
    or numpy, scipy or statsmodels (the image has none of them)."""
    modules = imported_modules(source)
    stats_stack = {
        name
        for name in modules
        if name.split(".")[0] in {"numpy", "scipy", "statsmodels"}
    }
    return stats_stack | (modules & {".verdict", "research_ledger.verdict"})


@pytest.mark.parametrize(
    ("source", "banned"),
    [
        ("from research_ledger import verdict", True),
        ("from research_ledger import verdict as v", True),
        ("from research_ledger import ledger, verdict", True),
        ("from research_ledger.verdict import Day", True),
        ("import research_ledger.verdict", True),
        ("from . import verdict", True),
        ("from .verdict import Day", True),
        ("def f():\n    from research_ledger import verdict\n", True),
        ("import numpy as np", True),
        ("from scipy.stats import binomtest", True),
        ("from statsmodels.stats import multitest", True),
        ("from research_ledger import ledger, store", False),
        ("from . import constants, ledger", False),
        ("from .store import LedgerError", False),
        ("import json\nnumpy = None", False),
    ],
)
def test_the_import_check_sees_every_way_to_reach_verdict(
    source: str, banned: bool
) -> None:
    assert bool(banned_in_the_image(source)) is banned


def image_package_files() -> list[Path]:
    """The package files `nightly/Dockerfile` copies into the image: the sources of
    its COPY instruction whose destination is `./ml/src/research_ledger/`."""
    root = Path(verdict.__file__).resolve().parents[3]
    dockerfile = (root / "nightly" / "Dockerfile").read_text(encoding="utf-8")
    files: list[Path] = []
    for line in dockerfile.replace("\\\n", " ").splitlines():
        words = [word for word in line.split() if not word.startswith("--")]
        if words[:1] == ["COPY"] and words[-1:] == ["./ml/src/research_ledger/"]:
            files.extend(root / word for word in words[1:-1])
    return files


def test_no_module_the_nightly_image_runs_imports_verdict_or_the_stats_stack() -> None:
    """The image copies some files of the package (the COPY lines of the Dockerfile
    say which). If one imported `verdict`, or numpy, scipy or statsmodels, the image
    would need them."""
    files = image_package_files()
    names = {file.name for file in files}
    # A list that came out empty or wrong would pass the loop below for nothing.
    assert {"__init__.py", "ledger.py", "store.py"} <= names
    assert "verdict.py" not in names

    for file in files:
        assert banned_in_the_image(file.read_text(encoding="utf-8")) == set(), file.name

    # The checker sees the import forms `verdict.py` itself uses.
    own = imported_modules(Path(verdict.__file__).read_text(encoding="utf-8"))
    assert {".ledger", ".store", "numpy"} <= own
