"""Tests for src.spread_regime.report: the Phase 4 hypotheses, tables and report.

Every input is a small fixed frame built here; nothing reads the real study
data, R2, a database or the network. The tape helpers in spread_regime_fixtures.py
build extracts for the simulator, not trades, so only `manifest_row` is reused.

`days_frame` builds the per-day frame `report.evaluate` reads: a G bucket, the
hold_1430 day P&L of each structure, the h3_managed put-spread day P&L and
whether H3 fired. `study` builds a whole small study (trades, day_features and a
manifest) for the report writers and the command line.
"""

from __future__ import annotations

import math
import re

import numpy as np
import pandas as pd
import pytest
from scipy import stats
from spread_regime_fixtures import manifest_row
from statsmodels.stats.power import tt_ind_solve_power, tt_solve_power

from src.spread_regime import extract, features, manage, report, simulate

NAN = float("nan")
HOLD = simulate.HOLD_1430
PUT = report.col("put_spread", HOLD)
CALL = report.col("call_spread", HOLD)
CONDOR = report.col("condor", HOLD)
PUT_H3 = report.col("put_spread", manage.H3_MANAGED)

# A day inside OOS that is not one of the sample bounds.
DAY = "2026-07-14"


# ── Builders ────────────────────────────────────────────────────────────────


def trade_row(**overrides) -> dict:
    """One trades.parquet row with the columns the report reads."""
    row = {
        "date": DAY,
        "entry": "09:00",
        "structure": "put_spread",
        "exit_policy": HOLD,
        "skipped": False,
        "skip_reason": None,
        "spot_entry": 7000.0,
        "put_short": 6890.0,
        "put_long": 6880.0,
        "call_short": NAN,
        "call_long": NAN,
        "credit_mid": 0.40,
        "credit_nat": 0.20,
        "debit_mid": 0.15,
        "debit_nat": 0.25,
        "fees": 5.20,
        "pnl_net_mid": 19.80,
        "pnl_net_nat": -10.20,
        "pnl_net_mid_unaligned": 19.80,
        "mae_mid": -20.0,
        "clipped_mid": False,
        "clipped_nat": False,
        "clips_below_0_mid": 0,
        "clips_above_10_mid": 0,
        "clips_below_0_nat": 0,
        "clips_above_10_nat": 0,
        "put_stopped": False,
        "call_stopped": False,
        "h3_fire_time": None,
        "h3_fire_reason": None,
    }
    row.update(overrides)
    return row


def trades_frame(rows: list[dict]) -> pd.DataFrame:
    return pd.DataFrame(rows).astype(
        {
            "date": "str",
            "entry": "str",
            "structure": "str",
            "exit_policy": "str",
            "skip_reason": "str",
            "h3_fire_time": "str",
            "h3_fire_reason": "str",
            "skipped": bool,
        }
    )


def days_frame(rows: list[dict], start: str = "2026-06-09") -> pd.DataFrame:
    """The per-day frame `report.evaluate` reads, one row per business day."""
    base = {
        "bucket": report.POSITIVE,
        PUT: 0.0,
        CALL: 0.0,
        CONDOR: 0.0,
        PUT_H3: 0.0,
        "h3_fired": False,
    }
    dates = pd.bdate_range(start, periods=len(rows)).strftime("%Y-%m-%d")
    return pd.DataFrame(
        [{**base, **row} for row in rows], index=pd.Index(dates, name="date")
    )


IS_DATES = list(pd.bdate_range("2026-01-05", periods=40).strftime("%Y-%m-%d"))
OOS_DATES = list(pd.bdate_range("2026-06-09", periods=40).strftime("%Y-%m-%d"))
EARLY_DAY = "2026-11-27"
MISSING_G_DAY = OOS_DATES[5]


def study(seed: int = 7):
    """A small whole study: (trades, day_features, manifest) frames.

    40 IS and 40 OOS days, none on a sample bound, plus an early-close day in the
    manifest and day_features that has no trades. One OOS day has no G.
    """
    rng = np.random.default_rng(seed)
    days = IS_DATES + OOS_DATES
    readings = []
    trades = []
    for day in days:
        g_norm = NAN if day == MISSING_G_DAY else float(rng.uniform(-0.6, 0.6))
        r_fires = pd.NA if day == MISSING_G_DAY else bool(rng.random() < 0.2)
        i_known_at = "10:31" if rng.random() < 0.15 else None
        readings.append(
            {
                "date": day,
                "early_close": False,
                "close_ct": "15:00",
                "s0": 7000.0,
                "g_raw": g_norm * 2.0,
                "g_norm": g_norm,
                "vix1d_open": float(rng.uniform(9.0, 30.0)),
                "port_g_whole_day": g_norm * 1.5 + float(rng.normal(0, 0.05)),
                "settle_s": 7000.0 + float(rng.normal(0, 40)),
                "r_fires": r_fires,
                "i_known_at": i_known_at,
            }
        )
        fire = None
        if r_fires is True:
            fire = ("11:00", "R")
        if i_known_at is not None:
            fire = ("10:31", "I")
        for entry in simulate.ENTRIES:
            for structure in simulate.STRUCTURES:
                base = float(rng.normal(15, 90))
                skipped = bool(rng.random() < 0.05)
                pnl = 0.0 if skipped else base
                sides = simulate.STRUCTURES[structure]
                common = {
                    "date": day,
                    "entry": entry,
                    "structure": structure,
                    "skipped": skipped,
                    "skip_reason": "stale_leg" if skipped else None,
                    "put_short": 6890.0 if "put" in sides else NAN,
                    "put_long": 6880.0 if "put" in sides else NAN,
                    "call_short": 7110.0 if "call" in sides else NAN,
                    "call_long": 7120.0 if "call" in sides else NAN,
                    "fees": 0.0 if skipped else 5.2 * len(sides),
                    "pnl_net_mid": pnl,
                    "pnl_net_nat": 0.0 if skipped else base - 18.0,
                    "mae_mid": NAN if skipped else min(base, 0.0) - 30.0,
                }
                trades.append(
                    trade_row(
                        **common,
                        exit_policy=HOLD,
                        pnl_net_mid_unaligned=NAN
                        if skipped
                        else base + float(rng.normal(0, 60)),
                        clipped_mid=bool(rng.random() < 0.1),
                        clips_below_0_mid=int(rng.random() < 0.1),
                    )
                )
                settled = 0.0 if skipped else base + float(rng.normal(0, 40))
                trades.append(
                    trade_row(
                        **{
                            **common,
                            "exit_policy": simulate.SETTLEMENT,
                            "pnl_net_mid": settled,
                        }
                    )
                )
                stopped = bool(rng.random() < 0.4) and not skipped
                trades.append(
                    trade_row(
                        **{
                            **common,
                            "exit_policy": manage.STOP_2X,
                            "pnl_net_mid": 0.0 if skipped else base * 0.8,
                            "put_stopped": stopped and "put" in sides,
                            "call_stopped": stopped and "call" in sides,
                        }
                    )
                )
                if structure != "put_spread":
                    continue
                h3 = {"exit_policy": manage.H3_MANAGED}
                if fire is not None:
                    h3.update(h3_fire_time=fire[0], h3_fire_reason=fire[1])
                    if not skipped and entry >= fire[0]:
                        h3.update(
                            skipped=True,
                            skip_reason=manage.H3_SKIP,
                            pnl_net_mid=0.0,
                            pnl_net_nat=0.0,
                        )
                    elif not skipped:
                        h3.update(pnl_net_mid=base + 12.0)
                trades.append(trade_row(**{**common, **h3}))
    readings.append(
        {
            "date": EARLY_DAY,
            "early_close": True,
            "close_ct": "12:00",
            "s0": 7000.0,
            "g_raw": 0.1,
            "g_norm": 0.1,
            "vix1d_open": 15.0,
            "port_g_whole_day": 0.1,
            "settle_s": 7000.0,
            "r_fires": False,
            "i_known_at": None,
        }
    )
    day_features = pd.DataFrame(readings).astype(
        {
            "date": "str",
            "early_close": bool,
            "close_ct": "str",
            "r_fires": "boolean",
            "i_known_at": "str",
        }
    )
    manifest = {day: manifest_row(day) for day in [*days, EARLY_DAY]}
    return trades_frame(trades), day_features, manifest


def write_study(data_dir) -> None:
    trades, day_features, manifest = study()
    data_dir.mkdir(parents=True, exist_ok=True)
    trades.to_parquet(data_dir / simulate.TRADES_FILE, index=False)
    day_features.to_parquet(data_dir / features.FEATURES_FILE, index=False)
    extract.save_manifest(data_dir / "manifest.csv", manifest)


# ── Columns ─────────────────────────────────────────────────────────────────


def test_the_report_reads_only_columns_phases_2_and_3_write():
    assert set(report.TRADE_READ_COLUMNS) <= set(simulate.TRADE_COLUMNS)
    assert set(report.DAY_READ_COLUMNS) <= set(features.DAY_COLUMNS)
    assert set(trade_row()) == set(report.TRADE_READ_COLUMNS)


# ── Day P&L ─────────────────────────────────────────────────────────────────


def test_day_pnl_sums_three_entries_with_a_skip_counting_zero_mid_and_natural():
    trades = trades_frame(
        [
            trade_row(entry="09:00", pnl_net_mid=19.80, pnl_net_nat=-10.20),
            trade_row(
                entry="10:00",
                skipped=True,
                skip_reason="stale_leg",
                credit_mid=0.35,
                pnl_net_mid=0.0,
                pnl_net_nat=0.0,
            ),
            trade_row(entry="11:00", pnl_net_mid=-95.20, pnl_net_nat=-120.40),
            # Another structure and another policy on the same day stay apart.
            trade_row(structure="call_spread", pnl_net_mid=500.0, pnl_net_nat=400.0),
            trade_row(exit_policy=simulate.SETTLEMENT, pnl_net_mid=77.0),
        ]
    )
    out = report.day_pnl(trades).set_index(["date", "structure", "exit_policy"])
    held = out.loc[(DAY, "put_spread", HOLD)]
    assert held["pnl_mid"] == pytest.approx(19.80 - 95.20)
    assert held["pnl_nat"] == pytest.approx(-10.20 - 120.40)
    assert held["entries"] == 3
    assert held["traded"] == 2
    assert out.loc[(DAY, "call_spread", HOLD), "pnl_mid"] == pytest.approx(500.0)
    assert out.loc[(DAY, "put_spread", simulate.SETTLEMENT), "pnl_mid"] == 77.0


# ── G buckets and V terciles ────────────────────────────────────────────────


def test_the_deep_cut_is_the_12th_percentile_linear_over_non_null_values():
    # Sorted: -0.30 -0.20 -0.10 0 0.10 0.20; position 0.12 x 5 = 0.6, so
    # -0.30 + 0.6 x 0.10 = -0.24 ("lower" would give -0.30, "nearest" -0.20).
    values = pd.Series([-0.30, 0.20, -0.10, NAN, 0.10, -0.20, 0.0])
    assert report.deep_cut(values) == pytest.approx(-0.24)


def test_no_is_reading_raises_rather_than_cutting_at_nan():
    with pytest.raises(ValueError, match="g_norm"):
        report.deep_cut(pd.Series([NAN, NAN]))
    with pytest.raises(ValueError, match="VIX1D"):
        report.tercile_cuts(pd.Series([NAN]))


def test_a_day_at_the_cut_is_deep_negative_and_a_null_is_missing():
    cut = -0.24
    values = pd.Series([cut, cut + 1e-9, 0.0, 1e-9, NAN, -0.9])
    assert report.g_bucket(values, cut).tolist() == [
        report.DEEP,
        report.MILD,
        report.MILD,
        report.POSITIVE,
        report.MISSING,
        report.DEEP,
    ]


def test_the_frozen_cuts_come_from_is_days_only():
    trades, day_features, manifest = study()
    # An OOS day far below every IS day would move a cut taken over all days.
    day_features.loc[day_features["date"] == OOS_DATES[0], "g_norm"] = -5.0
    day_features.loc[day_features["date"] == OOS_DATES[0], "vix1d_open"] = 99.0
    analysis = report.analyze(trades, day_features, manifest)
    is_rows = day_features.loc[day_features["date"].isin(IS_DATES)]
    assert analysis.deep_cut == pytest.approx(
        np.percentile(is_rows["g_norm"].dropna(), 12, method="linear")
    )
    assert analysis.v_cuts == pytest.approx(
        tuple(np.percentile(is_rows["vix1d_open"], [100 / 3, 200 / 3]))
    )
    days = analysis.days
    assert days.loc[MISSING_G_DAY, "bucket"] == report.MISSING
    assert days.loc[OOS_DATES[0], "bucket"] == report.DEEP
    assert days.loc[OOS_DATES[0], "v_tercile"] == report.V_HIGH


def test_v_terciles_split_at_the_cuts_and_keep_a_missing_open_apart():
    cuts = (12.0, 18.0)
    values = pd.Series([12.0, 12.01, 18.0, 18.01, NAN])
    assert report.v_tercile(values, cuts).tolist() == [
        report.V_LOW,
        report.V_MIDDLE,
        report.V_MIDDLE,
        report.V_HIGH,
        report.MISSING,
    ]


def test_samples_count_simulated_days_and_list_the_excluded_with_a_reason():
    trades, day_features, manifest = study()
    analysis = report.analyze(trades, day_features, manifest)
    assert (analysis.days["sample"] == "IS").sum() == len(IS_DATES)
    assert (analysis.days["sample"] == "OOS").sum() == len(OOS_DATES)
    excluded = analysis.excluded
    assert excluded["date"].tolist() == [EARLY_DAY]
    assert excluded["sample"].tolist() == ["OOS"]
    assert "early close" in excluded["reason"].iloc[0]


# ── The block bootstrap ─────────────────────────────────────────────────────


def ordered_series(n: int, seed: int = 3) -> pd.Series:
    """Values 0..n-1 in date order, handed over with the dates shuffled."""
    dates = pd.bdate_range("2026-06-09", periods=n).strftime("%Y-%m-%d")
    series = pd.Series(np.arange(n, dtype=float), index=dates)
    return series.sample(frac=1.0, random_state=seed)


def test_blocks_are_contiguous_runs_of_five_days_in_date_order():
    n = 23
    resamples = report.block_resamples(
        ordered_series(n), np.random.default_rng(report.SEED)
    )
    assert resamples.shape == (report.RESAMPLES, n)
    starts = set()
    for row in resamples[:500]:
        for first in range(0, n, report.BLOCK_DAYS):
            block = row[first : first + report.BLOCK_DAYS]
            assert np.all(np.diff(block) == 1.0)
            starts.add(int(block[0]))
    # A block can start at any of the first n - 4 days, and at no later one.
    assert starts == set(range(n - report.BLOCK_DAYS + 1))


def test_the_same_seed_gives_the_same_interval():
    a = ordered_series(30, seed=1) * 3.0 - 20.0
    b = ordered_series(25, seed=2) * -1.5
    first = report.unpaired_interval(a, b)
    assert first == report.unpaired_interval(a, b)
    assert report.paired_interval(a) == report.paired_interval(a)
    low, high = first
    assert low < a.mean() - b.mean() < high


def test_a_group_or_paired_series_of_nine_days_gives_too_few_days():
    nine = ordered_series(9)
    ten = ordered_series(10)
    assert report.unpaired_interval(nine, ordered_series(40)) is None
    assert report.unpaired_interval(ordered_series(40), nine) is None
    assert report.paired_interval(nine) is None
    assert report.unpaired_interval(ten, ten) is not None
    assert report.paired_interval(ten) is not None
    assert report.format_interval(None) == "too few days"


def test_the_paired_interval_resamples_the_one_difference_series():
    rng = np.random.default_rng(11)
    call = rng.normal(0, 100, 30)
    frame = days_frame(
        [{"bucket": report.DEEP, CALL: float(c), PUT: float(c) - 7.0} for c in call]
    )
    result = report.evaluate("H1b", frame)
    low, high = result.interval
    assert low == pytest.approx(-7.0)
    assert high == pytest.approx(-7.0)
    assert result.centre == pytest.approx(-7.0)
    # Resampling the two series apart would give a wide interval instead.
    low, high = report.unpaired_interval(frame[PUT], frame[CALL])
    assert high - low > 20.0

    diff = pd.Series(rng.normal(0, 50, 20), index=frame.index[:20])
    means = report.block_resamples(diff, np.random.default_rng(report.SEED)).mean(
        axis=1
    )
    assert report.paired_interval(diff) == pytest.approx(
        tuple(np.percentile(means, [5.0, 95.0]))
    )


def test_the_centre_is_the_mean_of_the_resampled_differences():
    rng = np.random.default_rng(12)
    frame = days_frame(
        [{"bucket": report.DEEP, PUT: float(v)} for v in rng.normal(-50, 80, 12)]
        + [{"bucket": report.MILD, PUT: float(v)} for v in rng.normal(20, 60, 30)]
    )
    found = report.evaluate("H1a", frame)
    deep = frame.loc[frame["bucket"] == report.DEEP, PUT]
    other = frame.loc[frame["bucket"] != report.DEEP, PUT]
    generator = np.random.default_rng(report.SEED)
    expected = (
        report.block_resamples(deep, generator).mean(axis=1)
        - report.block_resamples(other, generator).mean(axis=1)
    ).mean()
    assert found.centre == pytest.approx(expected)
    # With too few days there is no interval and no centre.
    few = report.evaluate("H1a", frame.iloc[3:])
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
    result = report.Result(
        "H1a", False, 12, 30, 0, NAN, NAN, diff, p, None, NAN, NAN, NAN
    )
    assert report.ranks_disagree(result, claimed) is expected


# ── Benjamini-Hochberg ──────────────────────────────────────────────────────


def test_bh_matches_hand_computed_q_values():
    # m = 4. Sorted 0.01, 0.03, 0.04, 0.20 -> p x 4 / rank = 0.04, 0.06, 0.0533,
    # 0.20; the running minimum from the top makes 0.06 into 0.0533.
    q, passes = report.bh([0.01, 0.04, 0.03, 0.20])
    assert q == pytest.approx([0.04, 0.16 / 3, 0.16 / 3, 0.20])
    assert passes == [True, True, True, False]


def test_bh_leaves_a_missing_p_out_and_fails_it():
    # m = 3: 0.01 x 3 = 0.03, 0.03 x 3 / 2 = 0.045, 0.20.
    q, passes = report.bh([0.01, NAN, 0.03, 0.20])
    assert q[0] == pytest.approx(0.03)
    assert math.isnan(q[1])
    assert q[2:] == pytest.approx([0.045, 0.20])
    assert passes == [True, False, True, False]


# ── Directions ──────────────────────────────────────────────────────────────


def h1a(deep_put: float) -> pd.DataFrame:
    rows = [{"bucket": report.DEEP, PUT: deep_put - i} for i in range(8)]
    rows += [{"bucket": report.POSITIVE, PUT: 50.0 + i} for i in range(8)]
    rows += [{"bucket": report.MILD, PUT: 40.0 + i} for i in range(8)]
    return days_frame(rows)


def h1b(put: float, call: float) -> pd.DataFrame:
    return days_frame(
        [{"bucket": report.DEEP, PUT: put - i, CALL: call + i} for i in range(10)]
    )


def h2(positive: float, negative: float) -> pd.DataFrame:
    rows = [{"bucket": report.POSITIVE, CONDOR: positive + i} for i in range(8)]
    rows += [{"bucket": report.MILD, CONDOR: negative - i} for i in range(4)]
    rows += [{"bucket": report.DEEP, CONDOR: negative - 10 - i} for i in range(4)]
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
    hypothesis = report.HYPOTHESES[key]
    found = report.evaluate(key, claimed)
    assert found.p < 0.01
    assert np.sign(found.diff) == hypothesis.claimed_sign
    flipped = report.evaluate(key, mirror)
    assert flipped.p > 0.9
    assert np.sign(flipped.diff) == -hypothesis.claimed_sign


def test_the_directions_are_the_briefs():
    alternatives = {key: h.alternative for key, h in report.HYPOTHESES.items()}
    assert alternatives == {
        "H1a": "less",
        "H1b": "less",
        "H2": "greater",
        "H3": "greater",
    }
    signs = {key: h.claimed_sign for key, h in report.HYPOTHESES.items()}
    assert signs == {"H1a": -1, "H1b": -1, "H2": 1, "H3": 1}


def test_h1a_and_h2_compare_the_right_groups():
    frame = h1a(-300.0)
    found = report.evaluate("H1a", frame)
    assert (found.n, found.n_b) == (8, 16)
    deep = frame.loc[frame["bucket"] == report.DEEP, PUT]
    other = frame.loc[frame["bucket"] != report.DEEP, PUT]
    assert found.diff == pytest.approx(deep.mean() - other.mean())
    assert found.p == pytest.approx(
        stats.mannwhitneyu(deep, other, alternative="less").pvalue
    )

    frame = h2(100.0, -100.0)
    found = report.evaluate("H2", frame)
    assert (found.n, found.n_b) == (8, 8)
    positive = frame.loc[frame["bucket"] == report.POSITIVE, CONDOR]
    negative = frame.loc[frame["bucket"] != report.POSITIVE, CONDOR]
    assert found.diff == pytest.approx(positive.mean() - negative.mean())


def test_a_missing_g_day_is_counted_and_kept_out_of_every_test():
    rows = [{"bucket": report.DEEP, PUT: -10.0 - i, CALL: 5.0} for i in range(12)]
    rows += [{"bucket": report.POSITIVE, PUT: 20.0 + i, CONDOR: 9.0} for i in range(12)]
    rows += [{"bucket": report.MILD, PUT: 15.0, CONDOR: -3.0 - i} for i in range(12)]
    rows += [{"h3_fired": True, PUT: -40.0, PUT_H3: -30.0 + i} for i in range(11)]
    extreme = {
        "bucket": report.MISSING,
        PUT: -1e6,
        CALL: 1e6,
        CONDOR: 1e6,
        PUT_H3: 1e6,
        "h3_fired": True,
    }
    frame = days_frame([*rows, extreme])
    without = days_frame(rows)
    for key in report.HYPOTHESES:
        found = report.evaluate(key, frame)
        expected = report.evaluate(key, without)
        assert (found.n, found.n_b, found.diff) == (
            expected.n,
            expected.n_b,
            pytest.approx(expected.diff),
        ), key


# ── H3 pairing ──────────────────────────────────────────────────────────────


def test_h3_pairs_only_the_days_with_a_firing_time():
    rows = [{"h3_fired": True, PUT: -50.0, PUT_H3: -50.0 + 10.0 + i} for i in range(10)]
    rows += [{"h3_fired": False, PUT: 0.0, PUT_H3: -500.0} for _ in range(6)]
    found = report.evaluate("H3", days_frame(rows))
    assert found.n == 10
    assert found.diff == pytest.approx(np.mean([10.0 + i for i in range(10)]))
    assert found.interval is not None


def test_h3_counts_the_zero_differences_wilcoxon_drops():
    # Three days whose put entries all skipped differ by exactly zero; one more
    # differs only by float noise (0.1 + 0.2 against 0.3), which is zero too.
    diffs = [0.0, 0.0, 0.0, 4.0, 5.0, -1.0, 6.0, 7.0, 8.0, 9.0]
    rows = [{"h3_fired": True, PUT: -20.0, PUT_H3: -20.0 + d} for d in diffs]
    rows.append({"h3_fired": True, PUT: 0.1 + 0.2, PUT_H3: 0.3})
    found = report.evaluate("H3", days_frame(rows))
    assert found.n == 11
    assert found.n_zero == 4
    # scipy's own zero handling on the whole series, the noise day as a zero.
    expected = stats.wilcoxon(
        [*diffs, 0.0], zero_method="wilcox", alternative="greater"
    ).pvalue
    assert found.p == pytest.approx(expected)


def test_h3_with_every_difference_zero_has_no_p():
    rows = [{"h3_fired": True, PUT: -20.0, PUT_H3: -20.0} for _ in range(12)]
    found = report.evaluate("H3", days_frame(rows))
    assert (found.n, found.n_zero) == (12, 12)
    assert math.isnan(found.p)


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
    assert report.unpaired_sensitivity(a, b) == pytest.approx(d * pooled)


def test_the_paired_sensitivity_uses_the_sd_of_the_differences():
    diff = pd.Series(np.random.default_rng(6).normal(3, 25, 15))
    d = tt_solve_power(
        effect_size=None, nobs=15, alpha=0.05, power=0.80, alternative="larger"
    )
    assert report.paired_sensitivity(diff) == pytest.approx(d * diff.std(ddof=1))
    assert math.isnan(report.paired_sensitivity(diff.iloc[:1]))


# ── Verdicts ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("passes", "oos", "is_", "claimed", "expected"),
    [
        (True, -12.0, -4.0, -1, report.SUPPORTED),
        (True, -12.0, 4.0, -1, report.NOT_SUPPORTED),
        (False, -12.0, -4.0, -1, report.SUGGESTIVE),
        (False, -12.0, 4.0, -1, report.NOT_SUPPORTED),
        (True, 12.0, 4.0, 1, report.SUPPORTED),
        (True, 12.0, -4.0, 1, report.NOT_SUPPORTED),
        (False, 12.0, 4.0, 1, report.SUGGESTIVE),
        (False, 12.0, -4.0, 1, report.NOT_SUPPORTED),
        # The same sign on both, but against the claim: not suggestive.
        (False, 12.0, 4.0, -1, report.NOT_SUPPORTED),
        (False, -12.0, -4.0, 1, report.NOT_SUPPORTED),
        (False, -12.0, 0.0, -1, report.NOT_SUPPORTED),
        (False, NAN, -4.0, -1, report.NOT_SUPPORTED),
    ],
)
def test_the_verdict_table(passes, oos, is_, claimed, expected):
    assert report.verdict(passes, oos, is_, claimed) == expected


# ── Descriptive helpers ─────────────────────────────────────────────────────


def test_trailing_buckets_use_the_60_simulated_days_before_each_day():
    n = 63
    g_raw = pd.Series(
        np.linspace(-2.0, 1.0, n), index=pd.bdate_range("2026-01-05", periods=n)
    )
    g_raw.iloc[60] = -100.0  # its own value must not move its own cut
    g_raw.iloc[62] = NAN
    out = report.trailing_buckets(g_raw)
    assert (out["bucket"] == report.LEFT_OUT).sum() == 60
    assert out["cut"].iloc[:60].isna().all()
    assert out["cut"].iloc[60] == pytest.approx(
        np.percentile(g_raw.iloc[0:60], 12, method="linear")
    )
    assert out["cut"].iloc[61] == pytest.approx(
        np.percentile(g_raw.iloc[1:61], 12, method="linear")
    )
    assert out["bucket"].iloc[60] == report.DEEP
    assert out["bucket"].iloc[61] == report.POSITIVE
    assert out["bucket"].iloc[62] == report.MISSING


def test_the_port_summary_counts_deep_days_overlap_and_sign_agreement():
    frame = pd.DataFrame(
        {
            "bucket": [
                report.DEEP,
                report.DEEP,
                report.MILD,
                report.POSITIVE,
                report.MILD,
            ],
            "g_raw": [-0.5, -0.3, -0.1, 0.2, -0.05],
            "port_g_whole_day": [-0.15, -0.10, -0.40, 0.30, NAN],
        }
    )
    found = report.port_summary(frame)
    assert found == {
        "days": 5,
        "port_days": 4,
        "port_deep": 2,  # -0.15 is deep: the old cut is <= -0.15
        "g_norm_deep": 2,
        "both_deep": 1,
        "sign_days": 4,
        "sign_agree": 4,
    }


def test_the_settlement_gap_counts_spreads_finishing_within_a_point_of_a_short():
    common = {"exit_policy": simulate.SETTLEMENT}
    trades = trades_frame(
        [
            trade_row(**common, put_short=7000.0),  # settle 7000.5: 0.5 away
            trade_row(**common, put_short=7001.5),  # 1.0 away: counted
            trade_row(**common, put_short=7002.0),  # 1.5 away
            trade_row(**common, skipped=True, put_short=7000.0),  # not traded
            trade_row(**common, structure="condor", call_short=6999.6),
            trade_row(
                **common, structure="condor", put_short=7010.0, call_short=7020.0
            ),
            trade_row(put_short=7000.0),  # a hold_1430 row is not a settlement
        ]
    ).assign(settle_s=7000.5)
    found = report.settlement_gap(trades)
    assert found["structure"].tolist() == ["put_spread", "put_spread", "condor"]
    assert found["side"].tolist() == ["put", "put", "call"]


def test_the_alignment_summary_counts_trades_moving_more_than_a_point():
    trades = trades_frame(
        [
            trade_row(pnl_net_mid=50.0, pnl_net_mid_unaligned=-50.01),  # 100.01
            trade_row(pnl_net_mid=50.0, pnl_net_mid_unaligned=-50.0),  # 100.00
            trade_row(pnl_net_mid=10.0, pnl_net_mid_unaligned=10.5),
            trade_row(skipped=True, pnl_net_mid=0.0, pnl_net_mid_unaligned=NAN),
        ]
    )
    found = report.alignment_summary(trades).loc["put_spread"]
    assert found["trades"] == 3
    assert found["moved"] == 1
    assert found["total_aligned"] == pytest.approx(110.0)
    assert found["total_unaligned"] == pytest.approx(-89.51)


# ── The tracked report ──────────────────────────────────────────────────────

ALLOWED_DATES = {
    report.IS_SAMPLE.start,
    report.IS_SAMPLE.end,
    report.OOS_SAMPLE.start,
    report.OOS_SAMPLE.end,
}
FULL_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
MONTH_DAY = re.compile(r"(?<![\d-])(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?!\d)")


def test_the_tracked_report_carries_no_date_level_string():
    trades, day_features, manifest = study()
    analysis = report.analyze(trades, day_features, manifest)
    run_date = "2026-12-13"
    text = report.tracked_report(analysis, run_date)
    assert set(FULL_DATE.findall(text)) <= ALLOWED_DATES | {run_date}
    stripped = FULL_DATE.sub("", text)
    assert MONTH_DAY.findall(stripped) == []
    # The fixture's dates are there to leak: the companion carries them.
    companion = report.companion_report(analysis, run_date)
    assert EARLY_DAY in companion
    assert MISSING_G_DAY in companion
    assert all(day in companion for day in OOS_DATES)


def test_the_leak_check_would_catch_a_day_in_either_form():
    leaked = "deep days: 2026-07-14 (-120.5), and 07-15 -80.0"
    assert FULL_DATE.findall(leaked) == ["2026-07-14"]
    assert MONTH_DAY.findall(FULL_DATE.sub("", leaked)) == [("07", "15")]
    assert MONTH_DAY.findall("08:30–08:49, 5-day blocks, IQR 10.5–20.0") == []


def test_a_descriptive_cell_over_two_days_shows_its_day_count_only():
    trades, day_features, manifest = study()
    oos = day_features["date"].isin(OOS_DATES) & (day_features["date"] != MISSING_G_DAY)
    deep_days = OOS_DATES[10:12]
    g_norm = np.where(day_features["date"].isin(deep_days), -0.9, 0.3)
    day_features.loc[oos, "g_norm"] = g_norm[oos.to_numpy()]
    day_features.loc[oos, "g_raw"] = day_features.loc[oos, "g_norm"] * 2.0
    analysis = report.analyze(trades, day_features, manifest)
    oos_days = analysis.days.loc[analysis.days["sample"] == report.OOS_SAMPLE.name]
    assert (oos_days["bucket"] == report.DEEP).sum() == 2
    text = report.tracked_report(analysis, "2026-12-13")
    rows = [
        [cell.strip() for cell in line.strip("|").split("|")]
        for line in text.splitlines()
        if line.startswith("|") and "deep negative" in line
    ]
    small = [cells for cells in rows if "2" in cells]
    # Section 1's 12 OOS rows, plus sections 3 and 6.
    assert len(small) >= 12 + 3 + 3
    for cells in small:
        after = " ".join(cells[cells.index("2") + 1 :])
        assert not re.search(r"\d\.\d", after), cells
    assert report._cell_values(report.Cell(2, 10.5, 10.5, 5, 6)) == [
        "2",
        "–",
        "–",
        "–",
    ]
    assert report._cell_values(report.Cell(3, 10.5, 10.5, 6, 9)) == [
        "3",
        "10.50",
        "10.50",
        "66.7% of 9",
    ]


def test_the_tracked_report_names_the_setup_and_every_hypothesis():
    trades, day_features, manifest = study()
    analysis = report.analyze(trades, day_features, manifest)
    text = report.tracked_report(analysis, "2026-12-13")
    for needed in (
        "definition 3",
        "14:30",
        "mid",
        "natural",
        "$1.30",
        report.IS_SAMPLE.start,
        report.OOS_SAMPLE.end,
        f"{analysis.deep_cut:.4f}",
        "descriptive, no test",
        "Worked example",
        "Bootstrap check",
        "centre",
    ):
        assert needed in text, needed
    for key in report.HYPOTHESES:
        assert f"| {key} |" in text, key


# ── The command line ────────────────────────────────────────────────────────


def test_run_writes_both_reports_and_the_three_plots(tmp_path, monkeypatch, capsys):
    data = tmp_path / "data"
    write_study(data)
    plots = tmp_path / "plots"
    monkeypatch.setattr(report, "PLOT_DIR", plots)
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 0
    tracked = sorted(out.glob("credit-spread-regime-backtest-*[0-9].md"))
    companion = sorted(out.glob("credit-spread-regime-backtest-*-days.md"))
    assert len(tracked) == 1
    assert len(companion) == 1
    assert {path.name for path in plots.iterdir()} == set(report.PLOT_FILES)
    assert "deep-negative cut" in capsys.readouterr().out


@pytest.mark.parametrize(
    "name", [simulate.TRADES_FILE, features.FEATURES_FILE, "manifest.csv"]
)
def test_run_with_a_missing_input_file_exits_1_and_names_it(
    tmp_path, monkeypatch, capsys, name
):
    data = tmp_path / "data"
    write_study(data)
    (data / name).unlink()
    monkeypatch.setattr(report, "PLOT_DIR", tmp_path / "plots")
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    assert name in capsys.readouterr().out
    assert not out.exists()
    assert not (tmp_path / "plots").exists()


@pytest.mark.parametrize(
    ("name", "missing"),
    [
        (simulate.TRADES_FILE, ["pnl_net_mid"]),
        (simulate.TRADES_FILE, ["h3_fire_time", "mae_mid"]),
        (features.FEATURES_FILE, ["g_norm"]),
    ],
)
def test_run_with_a_missing_column_exits_1_and_names_it(
    tmp_path, monkeypatch, capsys, name, missing
):
    data = tmp_path / "data"
    write_study(data)
    path = data / name
    pd.read_parquet(path).drop(columns=missing).to_parquet(path, index=False)
    monkeypatch.setattr(report, "PLOT_DIR", tmp_path / "plots")
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    expected = ", ".join(report_order(missing, name))
    assert f"{path} lacks {expected}" in capsys.readouterr().out
    assert not out.exists()


def report_order(missing: list[str], name: str) -> list[str]:
    """The missing names in the order the report lists its columns."""
    columns = (
        report.TRADE_READ_COLUMNS
        if name == simulate.TRADES_FILE
        else report.DAY_READ_COLUMNS
    )
    return [column for column in columns if column in missing]


def test_run_with_inconsistent_trades_exits_1_and_says_why(
    tmp_path, monkeypatch, capsys
):
    monkeypatch.setattr(report, "PLOT_DIR", tmp_path / "plots")
    data = tmp_path / "data"
    write_study(data)
    path = data / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    first_skip = trades.index[trades["skipped"]][0]
    trades.loc[first_skip, "pnl_net_mid"] = 12.5
    trades.to_parquet(path, index=False)
    out = tmp_path / "out"
    assert report.main(["run", "--data-dir", str(data), "--out-dir", str(out)]) == 1
    assert "skipped rows with a non-zero P&L: 1" in capsys.readouterr().out

    other = tmp_path / "other"
    write_study(other)
    day_features = pd.read_parquet(other / features.FEATURES_FILE)
    day_features = day_features.loc[day_features["date"] != IS_DATES[3]]
    day_features.to_parquet(other / features.FEATURES_FILE, index=False)
    assert report.main(["run", "--data-dir", str(other), "--out-dir", str(out)]) == 1
    assert "trade days with no day_features.parquet row: 1" in capsys.readouterr().out

    blank = tmp_path / "blank"
    write_study(blank)
    path = blank / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    first_traded = trades.index[~trades["skipped"]][0]
    trades.loc[first_traded, "pnl_net_nat"] = NAN
    trades.to_parquet(path, index=False)
    assert report.main(["run", "--data-dir", str(blank), "--out-dir", str(out)]) == 1
    assert "traded rows with a missing P&L: 1" in capsys.readouterr().out
    assert not out.exists()

    third = tmp_path / "third"
    write_study(third)
    path = third / simulate.TRADES_FILE
    trades = pd.read_parquet(path)
    trades.loc[trades.index[~trades["skipped"]][0], "pnl_net_nat"] = NAN
    trades.to_parquet(path, index=False)
    assert report.main(["run", "--data-dir", str(third), "--out-dir", str(out)]) == 1
    assert "traded rows with a missing P&L: 1" in capsys.readouterr().out
    assert not out.exists()
