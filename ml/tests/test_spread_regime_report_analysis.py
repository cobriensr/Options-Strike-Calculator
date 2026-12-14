"""Tests for src.spread_regime.report_analysis: day P&L, the frozen cuts, the
G buckets and VIX1D terciles, the samples and the descriptive helpers."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest
from spread_regime_report_fixtures import (
    DAY,
    EARLY_DAY,
    HOLD,
    IS_DATES,
    MISSING_G_DAY,
    NAN,
    OOS_DATES,
    study,
    trade_row,
    trades_frame,
)

from src.spread_regime import (
    report_analysis,
    report_rules,
    simulate,
)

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
    out = report_analysis.day_pnl(trades).set_index(
        ["date", "structure", "exit_policy"]
    )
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
    assert report_analysis.deep_cut(values) == pytest.approx(-0.24)


def test_no_is_reading_raises_rather_than_cutting_at_nan():
    with pytest.raises(ValueError, match="g_norm"):
        report_analysis.deep_cut(pd.Series([NAN, NAN]))
    with pytest.raises(ValueError, match="VIX1D"):
        report_analysis.tercile_cuts(pd.Series([NAN]))


def test_a_day_at_the_cut_is_deep_negative_and_a_null_is_missing():
    cut = -0.24
    values = pd.Series([cut, cut + 1e-9, 0.0, 1e-9, NAN, -0.9])
    assert report_analysis.g_bucket(values, cut).tolist() == [
        report_rules.DEEP,
        report_rules.MILD,
        report_rules.MILD,
        report_rules.POSITIVE,
        report_rules.MISSING,
        report_rules.DEEP,
    ]


def test_the_frozen_cuts_come_from_is_days_only():
    trades, day_features, manifest = study()
    # An OOS day far below every IS day would move a cut taken over all days.
    day_features.loc[day_features["date"] == OOS_DATES[0], "g_norm"] = -5.0
    day_features.loc[day_features["date"] == OOS_DATES[0], "vix1d_open"] = 99.0
    analysis = report_analysis.analyze(trades, day_features, manifest)
    is_rows = day_features.loc[day_features["date"].isin(IS_DATES)]
    assert analysis.deep_cut == pytest.approx(
        np.percentile(is_rows["g_norm"].dropna(), 12, method="linear")
    )
    assert analysis.v_cuts == pytest.approx(
        tuple(np.percentile(is_rows["vix1d_open"], [100 / 3, 200 / 3]))
    )
    days = analysis.days
    assert days.loc[MISSING_G_DAY, "bucket"] == report_rules.MISSING
    assert days.loc[OOS_DATES[0], "bucket"] == report_rules.DEEP
    assert days.loc[OOS_DATES[0], "v_tercile"] == report_rules.V_HIGH


def test_v_terciles_split_at_the_cuts_and_keep_a_missing_open_apart():
    cuts = (12.0, 18.0)
    values = pd.Series([12.0, 12.01, 18.0, 18.01, NAN])
    assert report_analysis.v_tercile(values, cuts).tolist() == [
        report_rules.V_LOW,
        report_rules.V_MIDDLE,
        report_rules.V_MIDDLE,
        report_rules.V_HIGH,
        report_rules.MISSING,
    ]


def test_samples_count_simulated_days_and_list_the_excluded_with_a_reason():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    assert (analysis.days["sample"] == "IS").sum() == len(IS_DATES)
    assert (analysis.days["sample"] == "OOS").sum() == len(OOS_DATES)
    excluded = analysis.excluded
    assert excluded["date"].tolist() == [EARLY_DAY]
    assert excluded["sample"].tolist() == ["OOS"]
    assert "early close" in excluded["reason"].iloc[0]


# ── Descriptive helpers ─────────────────────────────────────────────────────


def test_trailing_buckets_use_the_60_simulated_days_before_each_day():
    n = 63
    g_raw = pd.Series(
        np.linspace(-2.0, 1.0, n), index=pd.bdate_range("2026-01-05", periods=n)
    )
    g_raw.iloc[60] = -100.0  # its own value must not move its own cut
    g_raw.iloc[62] = NAN
    out = report_analysis.trailing_buckets(g_raw)
    assert (out["bucket"] == report_rules.LEFT_OUT).sum() == 60
    assert out["cut"].iloc[:60].isna().all()
    assert out["cut"].iloc[60] == pytest.approx(
        np.percentile(g_raw.iloc[0:60], 12, method="linear")
    )
    assert out["cut"].iloc[61] == pytest.approx(
        np.percentile(g_raw.iloc[1:61], 12, method="linear")
    )
    assert out["bucket"].iloc[60] == report_rules.DEEP
    assert out["bucket"].iloc[61] == report_rules.POSITIVE
    assert out["bucket"].iloc[62] == report_rules.MISSING


def test_the_port_summary_counts_deep_days_overlap_and_sign_agreement():
    frame = pd.DataFrame(
        {
            "bucket": [
                report_rules.DEEP,
                report_rules.DEEP,
                report_rules.MILD,
                report_rules.POSITIVE,
                report_rules.MILD,
            ],
            "g_raw": [-0.5, -0.3, -0.1, 0.2, -0.05],
            "port_g_whole_day": [-0.15, -0.10, -0.40, 0.30, NAN],
        }
    )
    found = report_analysis.port_summary(frame)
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
    found = report_analysis.settlement_gap(trades)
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
    found = report_analysis.alignment_summary(trades).loc["put_spread"]
    assert found["trades"] == 3
    assert found["moved"] == 1
    assert found["total_aligned"] == pytest.approx(110.0)
    assert found["total_unaligned"] == pytest.approx(-89.51)
