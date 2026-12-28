"""Tests for _cumvol_stats: the day-paired bootstrap and the reading.

Every frame is made up and built by hand in the shape Task 4b's `replay_day`
returns: one row per fire, with `version`, `group`, `date`, `option_chain_id`,
`trigger_ms`, `is_first` and, per pricing rule, `{rule}_status` and
`{rule}_ret_pct`. The bootstrap tests pass a small `n_boot` to stay fast. Run:

    ml/.venv/Scripts/pytest scripts/test_cumvol_stats.py -q
"""

from __future__ import annotations

import math
import sys
from dataclasses import FrozenInstanceError, fields
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _cumvol_stats import (  # noqa: E402
    ALPHA,
    BOOTSTRAP_SEED,
    MARGIN_PP,
    N_BOOT,
    POWER,
    UNPRICED_FLAG_PP,
    Comparison,
    cohorts,
    compare,
    first_fires,
    mde,
    reading,
    unpriced_share,
)

NAN = float("nan")
RULES = ("known_at", "cron", "detector")
N_BOOT_TEST = 200


def fire(
    date, chain, *, version="x", group="main", is_first=True, trigger_ms=1_000, **cols
):
    """One fire row; every rule's status and return default to null."""
    row = {
        "version": version,
        "group": group,
        "date": date,
        "option_chain_id": chain,
        "trigger_ms": trigger_ms,
        "is_first": is_first,
    }
    for rule in RULES:
        row[f"{rule}_status"] = None
        row[f"{rule}_ret_pct"] = None
    row.update(cols)
    return row


def priced(date, chain, ret, *, rule="known_at", **kw):
    return fire(
        date,
        chain,
        **{f"{rule}_status": "priced", f"{rule}_ret_pct": ret},
        **kw,
    )


def unpriced(date, chain, status, *, rule="known_at", ret=None, **kw):
    return fire(
        date,
        chain,
        **{f"{rule}_status": status, f"{rule}_ret_pct": ret},
        **kw,
    )


def days(by_day, *, rule="known_at", **kw):
    """A frame of priced first fires: {date: [returns]}."""
    rows = [
        priced(date, f"{date}-{i}", ret, rule=rule, **kw)
        for date, rets in by_day.items()
        for i, ret in enumerate(rets)
    ]
    return pd.DataFrame(rows)


# --- reading and mde --------------------------------------------------------


@pytest.mark.parametrize(
    ("lo", "hi", "expected"),
    [
        (0.5, 2, "better"),
        (-0.5, 2, "no worse"),
        (-3, -1.5, "worse"),
        (-2, 0.5, "inconclusive"),
        (NAN, NAN, "inconclusive"),
        # the edges: a bound sitting exactly on 0 or on -margin is not past it
        (0.0, 2, "no worse"),
        (-1.0, 2, "inconclusive"),
        (-3, -1.0, "inconclusive"),
        # one NaN bound is enough, whatever the other side says
        (NAN, -5, "inconclusive"),
        (5, NAN, "inconclusive"),
    ],
)
def test_reading_table(lo, hi, expected):
    assert reading(lo, hi) == expected


def test_reading_margin_is_a_parameter():
    assert reading(-1.5, 2, margin=2.0) == "no worse"
    assert reading(-1.5, 2, margin=1.0) == "inconclusive"


def test_mde_known_value():
    assert mde(1.0) == pytest.approx(3.2357, abs=1e-3)


def test_mde_takes_alpha_and_power_and_scales_with_se():
    # z(0.975) + z(0.80) = 1.9600 + 0.8416
    assert mde(1.0, alpha=0.05, power=0.80) == pytest.approx(2.8016, abs=1e-3)
    assert mde(2.5, alpha=0.05, power=0.80) == pytest.approx(2.5 * 2.8016, abs=1e-3)
    # half power puts z(power) at 0, leaving the 1.96 of the 5% level
    assert mde(1.0, alpha=0.05, power=0.50) == pytest.approx(1.9600, abs=1e-3)
    assert math.isnan(mde(NAN))


def test_constants_are_the_declared_values():
    assert ALPHA == pytest.approx(0.05 / 3)
    assert N_BOOT == 10_000
    assert BOOTSTRAP_SEED == 20261227
    assert MARGIN_PP == 1.0
    assert POWER == 0.80
    assert UNPRICED_FLAG_PP == 2.0


# --- first_fires -------------------------------------------------------------


def test_first_fires_keeps_one_versions_first_fires_in_one_group():
    fires = pd.DataFrame(
        [
            priced("2026-12-01", "A", 1.0, version="x"),
            priced(
                "2026-12-01", "A", 2.0, version="x", is_first=False, trigger_ms=2_000
            ),
            priced("2026-12-01", "B", 3.0, version="window7"),
            priced("2026-12-01", "S", 4.0, version="x", group="index"),
            priced("2026-12-02", "C", 5.0, version="x"),
        ]
    )
    main = first_fires(fires, "x")
    assert list(main["option_chain_id"]) == ["A", "C"]
    assert set(main["version"]) == {"x"}
    assert set(main["group"]) == {"main"}
    assert main["is_first"].all()
    assert list(first_fires(fires, "x", group="index")["option_chain_id"]) == ["S"]
    assert list(first_fires(fires, "window7")["option_chain_id"]) == ["B"]
    assert first_fires(fires, "uw-volume").empty


# --- cohorts -----------------------------------------------------------------


def test_cohorts_split_kept_added_dropped():
    x = pd.DataFrame(
        [
            priced("2026-12-01", "A", 10.0, trigger_ms=1_000),
            priced("2026-12-01", "B", 20.0, trigger_ms=2_000),
            priced("2026-12-02", "C", 30.0, trigger_ms=3_000),
            # the same chain on another date is another contract-day
            priced("2026-12-02", "E", 40.0, trigger_ms=4_000),
        ]
    )
    w = pd.DataFrame(
        [
            priced("2026-12-01", "A", 11.0, trigger_ms=1_500),
            priced("2026-12-02", "D", 21.0, trigger_ms=2_500),
            priced("2026-12-02", "C", 31.0, trigger_ms=3_500),
            priced("2026-12-01", "E", 41.0, trigger_ms=4_500),
        ]
    )
    kept, added, dropped = cohorts(x, w)

    assert sorted(zip(kept["date"], kept["option_chain_id"], strict=True)) == [
        ("2026-12-01", "A"),
        ("2026-12-02", "C"),
    ]
    # both sides' trigger times and returns, suffixed by side
    kept = kept.sort_values("option_chain_id").reset_index(drop=True)
    assert list(kept["trigger_ms_x"]) == [1_000, 3_000]
    assert list(kept["trigger_ms_w"]) == [1_500, 3_500]
    assert list(kept["known_at_ret_pct_x"]) == [10.0, 30.0]
    assert list(kept["known_at_ret_pct_w"]) == [11.0, 31.0]

    # added is X's own rows, dropped is W's own rows, with their columns as they were
    assert sorted(zip(added["date"], added["option_chain_id"], strict=True)) == [
        ("2026-12-01", "B"),
        ("2026-12-02", "E"),
    ]
    assert sorted(zip(dropped["date"], dropped["option_chain_id"], strict=True)) == [
        ("2026-12-01", "E"),
        ("2026-12-02", "D"),
    ]
    assert "trigger_ms" in added.columns
    assert "trigger_ms" in dropped.columns
    assert sorted(added["known_at_ret_pct"]) == [20.0, 40.0]
    assert sorted(dropped["known_at_ret_pct"]) == [21.0, 41.0]


def test_cohorts_with_an_empty_side():
    x = pd.DataFrame([priced("2026-12-01", "A", 10.0)])
    empty = x.iloc[0:0]
    kept, added, dropped = cohorts(x, empty)
    assert kept.empty
    assert list(added["option_chain_id"]) == ["A"]
    assert dropped.empty
    kept, added, dropped = cohorts(empty, x)
    assert kept.empty
    assert added.empty
    assert list(dropped["option_chain_id"]) == ["A"]


def test_cohorts_refuse_a_repeated_contract_day():
    once = pd.DataFrame([priced("2026-12-01", "A", 10.0)])
    twice = pd.DataFrame(
        [
            priced("2026-12-01", "A", 10.0),
            priced("2026-12-01", "A", 12.0, trigger_ms=2_000),
        ]
    )
    with pytest.raises(ValueError, match="contract-day"):
        cohorts(twice, once)
    with pytest.raises(ValueError, match="contract-day"):
        cohorts(once, twice)


# --- compare -----------------------------------------------------------------


def test_constant_difference_has_zero_width_interval():
    x = days(
        {"2026-12-01": [5.0, 7.0], "2026-12-02": [3.0], "2026-12-03": [10.0, 0.0, 2.0]}
    )
    w = days(
        {"2026-12-01": [4.0], "2026-12-02": [1.0], "2026-12-03": [2.0]},
        version="window7",
    )
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    assert result.n_days == 3
    assert result.diff == 2.0
    assert result.lo == 2.0
    assert result.hi == 2.0
    assert result.se == 0.0
    assert result.reading == "better"


def test_day_weighted_differs_from_pooled():
    x = days({"2026-12-01": [10.0], "2026-12-02": [0.0, 0.0, 0.0]})
    w = days({"2026-12-01": [0.0], "2026-12-02": [0.0]}, version="window7")
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    assert result.n_days == 2
    # every day counts once: (10 - 0 + 0 - 0) / 2
    assert result.diff == 5.0
    # every fire counts once: X mean 10/4 against W mean 0
    assert result.pooled_diff == 2.5


def test_unpaired_and_unpriced_days_drop_out():
    x = pd.DataFrame(
        [
            priced("2026-12-01", "A", 4.0),
            priced("2026-12-01", "B", 6.0),
            # X's only first fire is unpriced, with a return that must not be read
            unpriced("2026-12-02", "C", "no_ask", ret=999.0),
            # a day W does not have
            priced("2026-12-03", "D", 500.0),
            priced("2026-12-04", "E", 8.0),
            unpriced("2026-12-04", "F", "no_print", ret=-999.0),
            unpriced("2026-12-04", "G", "no_timely_entry", ret=-999.0),
        ]
    )
    w = pd.DataFrame(
        [
            priced("2026-12-01", "A", 1.0, version="window7"),
            # W priced on 12-02, but X has nothing priced there
            priced("2026-12-02", "C", 100.0, version="window7"),
            # a day X lacks
            priced("2026-12-05", "H", -500.0, version="window7"),
            priced("2026-12-04", "E", 2.0, version="window7"),
        ]
    )
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    # paired: 12-01 (X mean 5.0, W 1.0) and 12-04 (X 8.0, W 2.0); the rest drop out
    assert result.n_days == 2
    assert result.diff == pytest.approx(((5.0 - 1.0) + (8.0 - 2.0)) / 2)
    # pooled, over the paired days' priced fires: X (4 + 6 + 8) / 3 against W (1 + 2) / 2
    assert result.pooled_diff == pytest.approx(18.0 / 3 - 3.0 / 2)


def test_no_paired_days_is_inconclusive_with_nan():
    x = days({"2026-12-01": [1.0, 2.0]})
    w = days({"2026-12-02": [3.0]}, version="window7")
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    assert result.n_days == 0
    assert result.reading == "inconclusive"
    for name in (
        "diff",
        "lo",
        "hi",
        "se",
        "mde",
        "pooled_diff",
        "pooled_lo",
        "pooled_hi",
    ):
        assert math.isnan(getattr(result, name)), name


def test_nothing_priced_is_no_paired_days():
    x = pd.DataFrame([unpriced("2026-12-01", "A", "no_ask")])
    w = days({"2026-12-01": [3.0]}, version="window7")
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    assert result.n_days == 0
    assert result.reading == "inconclusive"
    assert math.isnan(result.diff)


def test_one_paired_day_collapses_to_a_point():
    x = days({"2026-12-01": [9.0]})
    w = days({"2026-12-01": [4.0]}, version="window7")
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    assert result.n_days == 1
    assert result.diff == result.lo == result.hi == 5.0
    assert result.se == 0.0


def test_compare_reads_only_the_named_rule():
    x = pd.DataFrame(
        [
            fire(
                "2026-12-01",
                "A",
                known_at_status="priced",
                known_at_ret_pct=10.0,
                cron_status="priced",
                cron_ret_pct=50.0,
                detector_status="no_ask",
            )
        ]
    )
    w = pd.DataFrame(
        [
            fire(
                "2026-12-01",
                "A",
                version="window7",
                known_at_status="priced",
                known_at_ret_pct=4.0,
                cron_status="priced",
                cron_ret_pct=20.0,
                detector_status="priced",
                detector_ret_pct=-3.0,
            )
        ]
    )
    assert compare(x, w, "known_at", 1, N_BOOT_TEST).diff == 6.0
    assert compare(x, w, "cron", 1, N_BOOT_TEST).diff == 30.0
    # X's detector fire is unpriced, so no day pairs under that rule
    assert compare(x, w, "detector", 1, N_BOOT_TEST).n_days == 0


def test_same_seed_same_interval():
    x = days(
        {f"2026-12-{d:02d}": [float(d * d % 7), float(d % 3)] for d in range(1, 9)}
    )
    w = days(
        {f"2026-12-{d:02d}": [float(d % 5)] for d in range(1, 9)}, version="window7"
    )
    first = compare(x, w, "known_at", seed_key=7, n_boot=N_BOOT_TEST)
    again = compare(x, w, "known_at", seed_key=7, n_boot=N_BOOT_TEST)
    other = compare(x, w, "known_at", seed_key=8, n_boot=N_BOOT_TEST)
    assert first == again
    assert (first.lo, first.hi) != (other.lo, other.hi)
    assert first.se != other.se
    # the point estimate does not depend on the seed
    assert first.diff == other.diff
    assert first.pooled_diff == other.pooled_diff


def test_comparison_is_frozen_and_carries_every_field():
    x = days({"2026-12-01": [1.0]})
    w = days({"2026-12-01": [0.0]}, version="window7")
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    assert [f.name for f in fields(Comparison)] == [
        "n_days",
        "diff",
        "lo",
        "hi",
        "se",
        "mde",
        "reading",
        "pooled_diff",
        "pooled_lo",
        "pooled_hi",
    ]
    with pytest.raises(FrozenInstanceError):
        result.diff = 0.0  # type: ignore[misc]


def test_interval_is_the_bonferroni_percentiles_not_the_95_percent_ones():
    # 40 days, every difference 0 except one of -100. A resampled mean is
    # -100 * k / 40 with k the times that day is drawn (Binomial(40, 1/40)):
    # the 0.83rd percentile is k = 4 (-10.0), the 2.5th would be k = 3 (-7.5).
    by_day = {f"2026-11-{d:02d}": [0.0] for d in range(1, 41)}
    x = days({**by_day, "2026-11-01": [-100.0]})
    w = days(by_day, version="window7")
    result = compare(x, w, "known_at", seed_key=3, n_boot=20_000)
    assert result.n_days == 40
    assert result.diff == pytest.approx(-2.5)
    assert result.lo == pytest.approx(-10.0)
    assert result.hi == pytest.approx(0.0)
    assert result.se == pytest.approx(
        math.sqrt(40 * (1 / 40) * (39 / 40)) * 100 / 40, rel=0.05
    )
    assert result.mde == pytest.approx(mde(result.se))
    assert result.reading == "inconclusive"


def test_pooled_interval_resamples_the_same_days_as_the_main_one():
    # one fire a day on each side: the pooled mean of a resample is the mean of its D
    x = days({f"2026-12-{d:02d}": [float(d * d % 11)] for d in range(1, 9)})
    w = days(
        {f"2026-12-{d:02d}": [float(d % 4)] for d in range(1, 9)}, version="window7"
    )
    result = compare(x, w, "known_at", seed_key=5, n_boot=N_BOOT_TEST)
    assert result.pooled_diff == pytest.approx(result.diff)
    assert result.pooled_lo == pytest.approx(result.lo)
    assert result.pooled_hi == pytest.approx(result.hi)


def test_bootstrap_matches_a_plain_loop():
    # unequal fire counts, so the pooled and day-weighted statistics differ
    x_days = {
        "2026-12-01": [10.0],
        "2026-12-02": [0.0, 0.0, 0.0],
        "2026-12-03": [-5.0, 15.0],
        "2026-12-04": [30.0, -30.0, 6.0, 2.0],
        "2026-12-05": [8.0],
        "2026-12-06": [-12.0, 4.0],
    }
    w_days = {
        "2026-12-01": [0.0, 2.0],
        "2026-12-02": [1.0],
        "2026-12-03": [3.0, 3.0, 3.0],
        "2026-12-04": [-4.0],
        "2026-12-05": [5.0, 7.0],
        "2026-12-06": [0.0],
    }
    seed_key = 11
    result = compare(
        days(x_days), days(w_days, version="window7"), "known_at", seed_key, N_BOOT_TEST
    )

    dates = sorted(x_days)
    n = len(dates)
    rng = np.random.default_rng([BOOTSTRAP_SEED, seed_key])
    draws = rng.integers(0, n, size=(N_BOOT_TEST, n))
    day_means, pooled = [], []
    for row in draws:
        d_sum = x_sum = w_sum = x_n = w_n = 0.0
        for i in row:
            xs, ws = x_days[dates[i]], w_days[dates[i]]
            d_sum += sum(xs) / len(xs) - sum(ws) / len(ws)
            x_sum, x_n = x_sum + sum(xs), x_n + len(xs)
            w_sum, w_n = w_sum + sum(ws), w_n + len(ws)
        day_means.append(d_sum / n)
        pooled.append(x_sum / x_n - w_sum / w_n)

    q = [100 * ALPHA / 2, 100 * (1 - ALPHA / 2)]
    lo, hi = np.percentile(day_means, q)
    plo, phi = np.percentile(pooled, q)
    assert result.n_days == n
    assert result.lo == pytest.approx(lo)
    assert result.hi == pytest.approx(hi)
    assert result.se == pytest.approx(np.std(day_means, ddof=1))
    assert result.pooled_lo == pytest.approx(plo)
    assert result.pooled_hi == pytest.approx(phi)
    all_x = [r for d in dates for r in x_days[d]]
    all_w = [r for d in dates for r in w_days[d]]
    assert result.pooled_diff == pytest.approx(np.mean(all_x) - np.mean(all_w))
    assert result.pooled_diff != pytest.approx(result.diff)


@pytest.mark.parametrize("bad", [NAN, float("inf"), -float("inf")])
def test_a_priced_row_with_a_non_finite_return_is_refused(bad):
    x = pd.DataFrame([priced("2026-12-01", "A", bad)])
    w = days({"2026-12-01": [1.0]}, version="window7")
    with pytest.raises(ValueError, match="non-finite"):
        compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    with pytest.raises(ValueError, match="non-finite"):
        compare(w, x, "known_at", seed_key=1, n_boot=N_BOOT_TEST)


def test_a_null_return_on_an_unpriced_row_is_not_an_error():
    x = pd.DataFrame(
        [priced("2026-12-01", "A", 3.0), unpriced("2026-12-01", "B", "no_ask", ret=NAN)]
    )
    w = days({"2026-12-01": [1.0]}, version="window7")
    assert compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST).diff == 2.0


def test_a_priced_row_with_a_null_date_is_refused():
    # groupby would drop it silently, taking a priced fire out of both means
    x = pd.DataFrame([priced("2026-12-01", "B", 2.0), priced(None, "A", 5.0)])
    w = days({"2026-12-01": [1.0]}, version="window7")
    with pytest.raises(ValueError, match=r"null date.*'A'"):
        compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    with pytest.raises(ValueError, match=r"null date.*'A'"):
        compare(w, x, "known_at", seed_key=1, n_boot=N_BOOT_TEST)


def test_a_null_date_on_an_unpriced_row_is_not_an_error():
    x = pd.DataFrame(
        [priced("2026-12-01", "B", 3.0), unpriced(None, "A", "no_ask", ret=NAN)]
    )
    w = days({"2026-12-01": [1.0]}, version="window7")
    assert compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST).diff == 2.0


@pytest.mark.parametrize(
    "rows",
    [
        # two versions' fires in one frame pool into the same day's mean
        [
            priced("2026-12-01", "A", 1.0, version="x"),
            priced("2026-12-01", "A", 3.0, version="window7"),
        ],
        # a re-fire kept next to the first fire
        [
            priced("2026-12-01", "A", 1.0),
            priced("2026-12-01", "A", 3.0, is_first=False, trigger_ms=2_000),
        ],
        # the repeat is unpriced: still not one row per contract-day
        [
            priced("2026-12-01", "A", 1.0),
            unpriced("2026-12-01", "A", "no_ask", is_first=False, trigger_ms=2_000),
        ],
    ],
    ids=["mixed-versions", "refire", "unpriced-repeat"],
)
def test_compare_refuses_a_repeated_contract_day(rows):
    bad = pd.DataFrame(rows)
    w = days({"2026-12-01": [1.0]}, version="window7")
    with pytest.raises(ValueError, match="contract-day"):
        compare(bad, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    with pytest.raises(ValueError, match="contract-day"):
        compare(w, bad, "known_at", seed_key=1, n_boot=N_BOOT_TEST)


def test_the_same_chain_on_two_dates_is_not_a_repeat():
    x = pd.DataFrame([priced("2026-12-01", "A", 5.0), priced("2026-12-02", "A", 7.0)])
    w = days({"2026-12-01": [1.0], "2026-12-02": [3.0]}, version="window7")
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    assert result.n_days == 2
    assert result.diff == 4.0


def test_compare_does_not_change_its_inputs():
    x = days({"2026-12-01": [9.0, 1.0], "2026-12-02": [2.0]})
    w = days({"2026-12-01": [4.0], "2026-12-02": [3.0]}, version="window7")
    x_before, w_before = x.copy(), w.copy()
    compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    pd.testing.assert_frame_equal(x, x_before)
    pd.testing.assert_frame_equal(w, w_before)


# --- unpriced_share ----------------------------------------------------------


def test_unpriced_share():
    first = pd.DataFrame(
        [
            priced("2026-12-01", "A", 1.0),
            priced("2026-12-01", "B", 2.0),
            unpriced("2026-12-01", "C", "no_print"),
            unpriced("2026-12-02", "D", "no_timely_entry"),
            unpriced("2026-12-02", "E", "no_ask"),
        ]
    )
    # 3 of 5 are not priced
    assert unpriced_share(first, "known_at") == pytest.approx(0.6)
    # a rule with no status on any row counts every row as unpriced
    assert unpriced_share(first, "cron") == 1.0
    # nothing unpriced
    assert unpriced_share(first.iloc[:2], "known_at") == 0.0
    # no fires, no share
    assert math.isnan(unpriced_share(first.iloc[0:0], "known_at"))


@pytest.mark.parametrize("dtype", ["object", "str", "string"])
def test_status_dtype_does_not_change_the_answer(dtype):
    # a missing status is NaN under `str`, pd.NA under `string`, None under object
    x = days({"2026-12-01": [4.0], "2026-12-02": [6.0]})
    x = pd.concat(
        [x, pd.DataFrame([unpriced("2026-12-03", "Z", "no_ask")])], ignore_index=True
    )
    w = days(
        {"2026-12-01": [1.0], "2026-12-02": [2.0], "2026-12-03": [9.0]},
        version="window7",
    )
    for frame in (x, w):
        for rule in RULES:
            frame[f"{rule}_status"] = frame[f"{rule}_status"].astype(dtype)
    assert unpriced_share(x, "known_at") == pytest.approx(1 / 3)
    # a rule that is null on every row is wholly unpriced, in any dtype
    assert unpriced_share(x, "cron") == 1.0
    result = compare(x, w, "known_at", seed_key=1, n_boot=N_BOOT_TEST)
    assert result.n_days == 2
    assert result.diff == pytest.approx(3.5)
