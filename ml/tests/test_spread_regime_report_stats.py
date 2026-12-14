"""Tests for src.spread_regime.report_stats: the block bootstrap, the
means-against-ranks check, BH, the four tests' directions, H3's pairing, the
sensitivity line and the verdict."""

from __future__ import annotations

import math

import numpy as np
import pandas as pd
import pytest
from scipy import stats
from spread_regime_report_fixtures import (
    CALL,
    CALL_GROSS,
    CONDOR,
    CONDOR_GROSS,
    NAN,
    PUT,
    PUT_GROSS,
    PUT_H3,
    PUT_H3_GROSS,
    days_frame,
)
from statsmodels.stats.power import tt_ind_solve_power, tt_solve_power

from src.spread_regime import (
    report_format,
    report_rules,
    report_stats,
)

# The typical day of a Result built by hand, where no test reads it.
TYPICAL = report_stats.Typical(NAN, NAN, NAN, 0, 0, 0, NAN)

# ── The block bootstrap ─────────────────────────────────────────────────────


def ordered_series(n: int, seed: int = 3) -> pd.Series:
    """Values 0..n-1 in date order, handed over with the dates shuffled."""
    dates = pd.bdate_range("2026-06-09", periods=n).strftime("%Y-%m-%d")
    series = pd.Series(np.arange(n, dtype=float), index=dates)
    return series.sample(frac=1.0, random_state=seed)


def test_blocks_are_runs_of_five_days_in_date_order_that_wrap_past_the_end():
    n = 23
    resamples = report_stats.block_resamples(
        ordered_series(n), np.random.default_rng(report_rules.SEED)
    )
    assert resamples.shape == (report_rules.RESAMPLES, n)
    starts = set()
    wrapped = 0
    for row in resamples[:500]:
        for first in range(0, n, report_rules.BLOCK_DAYS):
            block = row[first : first + report_rules.BLOCK_DAYS]
            start = int(block[0])
            # Consecutive days, the last day followed by the first.
            assert block.tolist() == [(start + k) % n for k in range(len(block))]
            starts.add(start)
            wrapped += start + len(block) > n
    # A block can start on any day, the last four included.
    assert starts == set(range(n))
    assert wrapped > 0


def test_a_block_starting_near_the_end_wraps_to_the_start_pinned_by_seed():
    # n = 7: two blocks a resample, cut to 7. These rows follow from
    # default_rng(20261211).integers(0, 7, size=(10_000, 2)): starts (0, 2),
    # (6, 1) and (6, 6).
    resamples = report_stats.block_resamples(
        ordered_series(7), np.random.default_rng(report_rules.SEED)
    )
    assert resamples[:3].tolist() == [
        [0, 1, 2, 3, 4, 2, 3],
        [6, 0, 1, 2, 3, 1, 2],
        [6, 0, 1, 2, 3, 6, 0],
    ]


def test_every_day_has_the_same_expected_weight_in_the_resamples():
    # Each of the n days should appear RESAMPLES times in all, give or take
    # noise (about 1% here): the first and last days as often as a middle one.
    n = 23
    resamples = report_stats.block_resamples(
        ordered_series(n), np.random.default_rng(report_rules.SEED)
    )
    counts = np.bincount(resamples.astype(int).ravel(), minlength=n)
    assert counts == pytest.approx(
        np.full(n, report_rules.RESAMPLES, dtype=float), rel=0.05
    )


def test_the_same_seed_gives_the_same_interval():
    a = ordered_series(30, seed=1) * 3.0 - 20.0
    b = ordered_series(25, seed=2) * -1.5
    first = report_stats.unpaired_interval(a, b)
    assert first == report_stats.unpaired_interval(a, b)
    assert report_stats.paired_interval(a) == report_stats.paired_interval(a)
    low, high = first
    assert low < a.mean() - b.mean() < high


def test_a_group_or_paired_series_of_nine_days_gives_too_few_days():
    nine = ordered_series(9)
    ten = ordered_series(10)
    assert report_stats.unpaired_interval(nine, ordered_series(40)) is None
    assert report_stats.unpaired_interval(ordered_series(40), nine) is None
    assert report_stats.paired_interval(nine) is None
    assert report_stats.unpaired_interval(ten, ten) is not None
    assert report_stats.paired_interval(ten) is not None
    assert report_format.format_interval(None) == "too few days"


def test_the_paired_interval_resamples_the_one_difference_series():
    rng = np.random.default_rng(11)
    call = rng.normal(0, 100, 30)
    frame = days_frame(
        [
            {"bucket": report_rules.DEEP, CALL: float(c), PUT: float(c) - 7.0}
            for c in call
        ]
    )
    result = report_stats.evaluate("H1b", frame)
    low, high = result.interval
    assert low == pytest.approx(-7.0)
    assert high == pytest.approx(-7.0)
    assert result.centre == pytest.approx(-7.0)
    # Resampling the two series apart would give a wide interval instead.
    low, high = report_stats.unpaired_interval(frame[PUT], frame[CALL])
    assert high - low > 20.0

    diff = pd.Series(rng.normal(0, 50, 20), index=frame.index[:20])
    means = report_stats.block_resamples(
        diff, np.random.default_rng(report_rules.SEED)
    ).mean(axis=1)
    assert report_stats.paired_interval(diff) == pytest.approx(
        tuple(np.percentile(means, [5.0, 95.0]))
    )


def test_the_centre_is_the_mean_of_the_resampled_differences():
    rng = np.random.default_rng(12)
    frame = days_frame(
        [{"bucket": report_rules.DEEP, PUT: float(v)} for v in rng.normal(-50, 80, 12)]
        + [{"bucket": report_rules.MILD, PUT: float(v)} for v in rng.normal(20, 60, 30)]
    )
    found = report_stats.evaluate("H1a", frame)
    deep = frame.loc[frame["bucket"] == report_rules.DEEP, PUT]
    other = frame.loc[frame["bucket"] != report_rules.DEEP, PUT]
    generator = np.random.default_rng(report_rules.SEED)
    expected = (
        report_stats.block_resamples(deep, generator).mean(axis=1)
        - report_stats.block_resamples(other, generator).mean(axis=1)
    ).mean()
    assert found.centre == pytest.approx(expected)
    # With too few days there is no interval and no centre.
    few = report_stats.evaluate("H1a", frame.iloc[3:])
    assert few.interval is None
    assert math.isnan(few.centre)


@pytest.mark.parametrize(
    ("diff", "p", "claimed", "expected"),
    [
        (-300.0, 0.85, -1, True),  # claimed sign, ranks lean the other way
        (-300.0, 0.10, -1, False),
        (40.0, 0.90, -1, False),  # against the claim on both counts
        (40.0, 0.20, -1, True),
        (30.0, 0.91, 1, True),
        (30.0, 0.30, 1, False),
        (30.0, NAN, 1, False),
        (0.0, 0.30, 1, True),  # a zero mean lacks the claimed sign; ranks have it
        (0.0, 0.70, 1, False),
        (30.0, 0.50, 1, False),  # p of exactly 0.5 leans neither way
        (-30.0, 0.50, 1, False),
        (NAN, 0.30, 1, False),
    ],
)
def test_ranks_disagree_when_the_mean_and_the_rank_test_point_apart(
    diff, p, claimed, expected
):
    result = report_stats.Result(
        "H1a", False, 12, 30, 0, NAN, NAN, diff, NAN, p, None, NAN, NAN, NAN, TYPICAL
    )
    assert report_stats.ranks_disagree(result, claimed) is expected


@pytest.mark.parametrize(
    ("interval", "p", "claimed", "expected"),
    [
        ((10.0, 300.0), 0.41, 1, True),  # clear of 0 on the claimed side
        ((10.0, 300.0), 0.05, 1, True),  # p of 0.05 does not reject
        ((10.0, 300.0), 0.049, 1, False),  # the ranks reject too: they agree
        ((-5.0, 300.0), 0.41, 1, False),  # the interval spans 0
        ((0.0, 300.0), 0.41, 1, False),  # touching 0 is not clear of it
        ((10.0, 300.0), 0.41, -1, False),  # clear of 0 on the other side
        ((-300.0, -10.0), 0.41, -1, True),
        ((-300.0, 0.0), 0.41, -1, False),
        ((-300.0, -10.0), 0.41, 1, False),
        (None, 0.41, 1, False),  # under 10 days: no interval
        ((10.0, 300.0), NAN, 1, False),  # no rank test
    ],
)
def test_interval_without_ranks_when_the_interval_clears_zero_but_ranks_do_not(
    interval, p, claimed, expected
):
    result = report_stats.Result(
        "H3", True, 30, 0, 0, NAN, NAN, 50.0, NAN, p, interval, 50.0, NAN, NAN, TYPICAL
    )
    assert report_stats.interval_without_ranks(result, claimed) is expected


# ── The typical day (descriptive) ───────────────────────────────────────────


def test_a_paired_hypothesis_reports_the_typical_day_beside_the_mean():
    # Ten fired days. The 3 largest by size are +500, -400 and +300, so the
    # other 7 average 215 / 7; without the 3 most positive it would be -55.
    diffs = [500.0, 300.0, -400.0, 200.0, -10.0, -20.0, 0.0, 5.0, 15.0, 25.0]
    rows = [{"h3_fired": True, PUT: -50.0, PUT_H3: -50.0 + d} for d in diffs]
    found = report_stats.evaluate("H3", days_frame(rows))
    typical = found.typical
    assert typical.median == pytest.approx(10.0)
    assert (typical.worse, typical.better, typical.tied) == (3, 6, 1)
    assert typical.tied == found.n_zero
    assert typical.mean_without_top == pytest.approx(215 / 7)
    assert math.isnan(typical.median_a) and math.isnan(typical.median_b)
    # A difference within the zero tolerance is a tie, as Wilcoxon counts it.
    rows.append({"h3_fired": True, PUT: 0.1 + 0.2, PUT_H3: 0.3})
    noisy = report_stats.evaluate("H3", days_frame(rows)).typical
    assert (noisy.worse, noisy.better, noisy.tied) == (3, 6, 2)


def test_an_unpaired_hypothesis_reports_each_groups_median_day():
    frame = h1a(-300.0)
    found = report_stats.evaluate("H1a", frame)
    deep = frame.loc[frame["bucket"] == report_rules.DEEP, PUT]
    other = frame.loc[frame["bucket"] != report_rules.DEEP, PUT]
    typical = found.typical
    assert typical.median_a == pytest.approx(deep.median())
    assert typical.median_b == pytest.approx(other.median())
    assert typical.median == pytest.approx(deep.median() - other.median())
    assert (typical.worse, typical.better, typical.tied) == (0, 0, 0)
    assert math.isnan(typical.mean_without_top)


@pytest.mark.parametrize(
    ("median", "expected"),
    [(-92.53, -1), (40.0, 1), (0.0, 0), (1e-10, 0), (NAN, 0)],
)
def test_the_typical_days_sign_reads_a_tie_as_no_difference(median, expected):
    typical = report_stats.Typical(median, NAN, NAN, 0, 0, 0, NAN)
    assert report_stats.typical_sign(typical) == expected


# ── Benjamini-Hochberg ──────────────────────────────────────────────────────


def test_bh_matches_hand_computed_q_values():
    # m = 4. Sorted 0.01, 0.03, 0.04, 0.20 -> p x 4 / rank = 0.04, 0.06, 0.0533,
    # 0.20; the running minimum from the top makes 0.06 into 0.0533.
    q, passes = report_stats.bh([0.01, 0.04, 0.03, 0.20])
    assert q == pytest.approx([0.04, 0.16 / 3, 0.16 / 3, 0.20])
    assert passes == [True, True, True, False]


def test_bh_leaves_a_missing_p_out_and_fails_it():
    # m = 3: 0.01 x 3 = 0.03, 0.03 x 3 / 2 = 0.045, 0.20.
    q, passes = report_stats.bh([0.01, NAN, 0.03, 0.20])
    assert q[0] == pytest.approx(0.03)
    assert math.isnan(q[1])
    assert q[2:] == pytest.approx([0.045, 0.20])
    assert passes == [True, False, True, False]


# ── Directions ──────────────────────────────────────────────────────────────


def h1a(deep_put: float) -> pd.DataFrame:
    rows = [{"bucket": report_rules.DEEP, PUT: deep_put - i} for i in range(8)]
    rows += [{"bucket": report_rules.POSITIVE, PUT: 50.0 + i} for i in range(8)]
    rows += [{"bucket": report_rules.MILD, PUT: 40.0 + i} for i in range(8)]
    return days_frame(rows)


def h1b(put: float, call: float) -> pd.DataFrame:
    return days_frame(
        [{"bucket": report_rules.DEEP, PUT: put - i, CALL: call + i} for i in range(10)]
    )


def h2(positive: float, negative: float) -> pd.DataFrame:
    rows = [{"bucket": report_rules.POSITIVE, CONDOR: positive + i} for i in range(8)]
    rows += [{"bucket": report_rules.MILD, CONDOR: negative - i} for i in range(4)]
    rows += [{"bucket": report_rules.DEEP, CONDOR: negative - 10 - i} for i in range(4)]
    return days_frame(rows)


def h3(gain: float) -> pd.DataFrame:
    return days_frame(
        [
            {"h3_fired": True, PUT: -50.0 - i, PUT_H3: -50.0 - i + gain + i}
            for i in range(10)
        ]
    )


@pytest.mark.parametrize(
    ("key", "claimed", "mirror"),
    [
        ("H1a", h1a(-300.0), h1a(300.0)),
        ("H1b", h1b(-100.0, 40.0), h1b(40.0, -100.0)),
        ("H2", h2(100.0, -100.0), h2(-100.0, 100.0)),
        ("H3", h3(20.0), h3(-20.0)),
    ],
)
def test_each_test_is_one_sided_in_the_claimed_direction(key, claimed, mirror):
    hypothesis = report_stats.HYPOTHESES[key]
    found = report_stats.evaluate(key, claimed)
    assert found.p < 0.01
    assert np.sign(found.diff) == hypothesis.claimed_sign
    flipped = report_stats.evaluate(key, mirror)
    assert flipped.p > 0.9
    assert np.sign(flipped.diff) == -hypothesis.claimed_sign


def test_the_directions_are_the_briefs():
    alternatives = {key: h.alternative for key, h in report_stats.HYPOTHESES.items()}
    assert alternatives == {
        "H1a": "less",
        "H1b": "less",
        "H2": "greater",
        "H3": "greater",
    }
    signs = {key: h.claimed_sign for key, h in report_stats.HYPOTHESES.items()}
    assert signs == {"H1a": -1, "H1b": -1, "H2": 1, "H3": 1}


def test_the_gross_difference_compares_the_same_groups_before_fees():
    # Each gross column is its net one plus a fee that differs by group, so a
    # gross difference built from the wrong groups or the net columns shows.
    frame = h1a(-300.0)
    deep = frame["bucket"] == report_rules.DEEP
    frame[PUT_GROSS] = frame[PUT] + np.where(deep, 15.6, 5.2)
    found = report_stats.evaluate("H1a", frame)
    assert found.gross_diff == pytest.approx(found.diff + 15.6 - 5.2)

    frame = h1b(-100.0, 40.0)
    frame[PUT_GROSS] = frame[PUT] + 15.6
    frame[CALL_GROSS] = frame[CALL] + 5.2
    found = report_stats.evaluate("H1b", frame)
    assert found.gross_diff == pytest.approx(found.diff + 10.4)

    frame = h2(100.0, -100.0)
    positive = frame["bucket"] == report_rules.POSITIVE
    frame[CONDOR_GROSS] = frame[CONDOR] + np.where(positive, 10.4, 0.0)
    found = report_stats.evaluate("H2", frame)
    assert found.gross_diff == pytest.approx(found.diff + 10.4)

    frame = h3(20.0)
    frame[PUT_GROSS] = frame[PUT] + 15.6
    frame[PUT_H3_GROSS] = frame[PUT_H3] + 5.2
    found = report_stats.evaluate("H3", frame)
    assert found.gross_diff == pytest.approx(found.diff - 10.4)


def test_h1a_and_h2_compare_the_right_groups():
    frame = h1a(-300.0)
    found = report_stats.evaluate("H1a", frame)
    assert (found.n, found.n_b) == (8, 16)
    deep = frame.loc[frame["bucket"] == report_rules.DEEP, PUT]
    other = frame.loc[frame["bucket"] != report_rules.DEEP, PUT]
    assert found.diff == pytest.approx(deep.mean() - other.mean())
    assert found.p == pytest.approx(
        stats.mannwhitneyu(deep, other, alternative="less").pvalue
    )

    frame = h2(100.0, -100.0)
    found = report_stats.evaluate("H2", frame)
    assert (found.n, found.n_b) == (8, 8)
    positive = frame.loc[frame["bucket"] == report_rules.POSITIVE, CONDOR]
    negative = frame.loc[frame["bucket"] != report_rules.POSITIVE, CONDOR]
    assert found.diff == pytest.approx(positive.mean() - negative.mean())


def test_a_missing_g_day_stays_out_of_the_g_tests_but_counts_in_h3():
    # Each hypothesis filters only on the readings it uses: H1a, H1b and H2 read
    # the G bucket, while H3 reads only whether R or I fired.
    rows = [{"bucket": report_rules.DEEP, PUT: -10.0 - i, CALL: 5.0} for i in range(12)]
    rows += [
        {"bucket": report_rules.POSITIVE, PUT: 20.0 + i, CONDOR: 9.0} for i in range(12)
    ]
    rows += [
        {"bucket": report_rules.MILD, PUT: 15.0, CONDOR: -3.0 - i} for i in range(12)
    ]
    rows += [{"h3_fired": True, PUT: -40.0, PUT_H3: -30.0 + i} for i in range(11)]
    extreme = {
        "bucket": report_rules.MISSING,
        PUT: -1e6,
        CALL: 1e6,
        CONDOR: 1e6,
        PUT_H3: 1e6,
        "h3_fired": True,
    }
    frame = days_frame([*rows, extreme])
    without = days_frame(rows)
    for key in ("H1a", "H1b", "H2"):
        found = report_stats.evaluate(key, frame)
        expected = report_stats.evaluate(key, without)
        assert (found.n, found.n_b, found.diff) == (
            expected.n,
            expected.n_b,
            pytest.approx(expected.diff),
        ), key
    found = report_stats.evaluate("H3", frame)
    expected = report_stats.evaluate("H3", without)
    assert found.n == expected.n + 1
    # Its managed - held difference of 2,000,000 is in the mean.
    total = expected.diff * expected.n + 2e6
    assert found.diff == pytest.approx(total / found.n)


# ── H3 pairing ──────────────────────────────────────────────────────────────


def test_h3_pairs_only_the_days_with_a_firing_time():
    rows = [{"h3_fired": True, PUT: -50.0, PUT_H3: -50.0 + 10.0 + i} for i in range(10)]
    rows += [{"h3_fired": False, PUT: 0.0, PUT_H3: -500.0} for _ in range(6)]
    found = report_stats.evaluate("H3", days_frame(rows))
    assert found.n == 10
    assert found.diff == pytest.approx(np.mean([10.0 + i for i in range(10)]))
    assert found.interval is not None


def test_h3_counts_the_zero_differences_wilcoxon_drops():
    # Three days whose put entries all skipped differ by exactly zero; one more
    # differs only by float noise (0.1 + 0.2 against 0.3), which is zero too.
    diffs = [0.0, 0.0, 0.0, 4.0, 5.0, -1.0, 6.0, 7.0, 8.0, 9.0]
    rows = [{"h3_fired": True, PUT: -20.0, PUT_H3: -20.0 + d} for d in diffs]
    rows.append({"h3_fired": True, PUT: 0.1 + 0.2, PUT_H3: 0.3})
    found = report_stats.evaluate("H3", days_frame(rows))
    assert found.n == 11
    assert found.n_zero == 4
    # scipy's own zero handling on the whole series, the noise day as a zero.
    expected = stats.wilcoxon(
        [*diffs, 0.0], zero_method="wilcox", alternative="greater"
    ).pvalue
    assert found.p == pytest.approx(expected)


def test_h3_with_every_difference_zero_has_no_p():
    rows = [{"h3_fired": True, PUT: -20.0, PUT_H3: -20.0} for _ in range(12)]
    found = report_stats.evaluate("H3", days_frame(rows))
    assert (found.n, found.n_zero) == (12, 12)
    assert math.isnan(found.p)
    # Without its 3 largest days, nine ties still average 0.
    assert found.typical.tied == 12
    assert found.typical.mean_without_top == 0.0


@pytest.mark.parametrize(
    ("diffs", "expected"),
    [
        # Nothing is left once the 3 largest are gone.
        ((0.1, 0.2, -0.3), NAN),
        # One day is left: its own value. The text hides it (under 3 days).
        ((10.0, -20.0, 30.0, 1.0), 1.0),
        # A tie in size at the edge drops the earlier day (-4), as nlargest's
        # keep="first" does, so the later 4 and the 1 are left.
        ((6.0, 5.0, -4.0, 4.0, 1.0), 2.5),
    ],
)
def test_the_mean_without_the_largest_days_drops_them_by_size(diffs, expected):
    rows = [{"h3_fired": True, PUT: 0.0, PUT_H3: d} for d in diffs]
    found = report_stats.evaluate("H3", days_frame(rows))
    if math.isnan(expected):
        assert math.isnan(found.typical.mean_without_top)
    else:
        assert found.typical.mean_without_top == pytest.approx(expected)


# ── Sensitivity ─────────────────────────────────────────────────────────────


def test_the_unpaired_sensitivity_uses_the_group_sizes_and_the_pooled_sd():
    rng = np.random.default_rng(5)
    a = pd.Series(rng.normal(0, 40, 12))
    b = pd.Series(rng.normal(0, 90, 30))
    pooled = math.sqrt((11 * a.var(ddof=1) + 29 * b.var(ddof=1)) / (12 + 30 - 2))
    d = tt_ind_solve_power(
        effect_size=None,
        nobs1=12,
        alpha=0.05,
        power=0.80,
        ratio=30 / 12,
        alternative="larger",
    )
    assert report_stats.unpaired_sensitivity(a, b) == pytest.approx(d * pooled)


def test_the_paired_sensitivity_uses_the_sd_of_the_differences():
    diff = pd.Series(np.random.default_rng(6).normal(3, 25, 15))
    d = tt_solve_power(
        effect_size=None, nobs=15, alpha=0.05, power=0.80, alternative="larger"
    )
    assert report_stats.paired_sensitivity(diff) == pytest.approx(d * diff.std(ddof=1))
    assert math.isnan(report_stats.paired_sensitivity(diff.iloc[:1]))


# ── Verdicts ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("passes", "oos", "is_", "claimed", "expected"),
    [
        (True, -12.0, -4.0, -1, report_rules.SUPPORTED),
        (True, -12.0, 4.0, -1, report_rules.NOT_SUPPORTED),
        (False, -12.0, -4.0, -1, report_rules.SUGGESTIVE),
        (False, -12.0, 4.0, -1, report_rules.NOT_SUPPORTED),
        (True, 12.0, 4.0, 1, report_rules.SUPPORTED),
        (True, 12.0, -4.0, 1, report_rules.NOT_SUPPORTED),
        (False, 12.0, 4.0, 1, report_rules.SUGGESTIVE),
        (False, 12.0, -4.0, 1, report_rules.NOT_SUPPORTED),
        # The same sign on both, but against the claim: not suggestive.
        (False, 12.0, 4.0, -1, report_rules.NOT_SUPPORTED),
        (False, -12.0, -4.0, 1, report_rules.NOT_SUPPORTED),
        (False, -12.0, 0.0, -1, report_rules.NOT_SUPPORTED),
        (False, NAN, -4.0, -1, report_rules.NOT_SUPPORTED),
    ],
)
def test_the_verdict_table(passes, oos, is_, claimed, expected):
    assert report_stats.verdict(passes, oos, is_, claimed) == expected
