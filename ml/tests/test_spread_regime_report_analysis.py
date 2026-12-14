"""Tests for src.spread_regime.report_analysis: day P&L, the frozen cuts, the
G buckets and VIX1D terciles, the samples and the descriptive helpers."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest
from spread_regime_fixtures import manifest_row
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
    manage,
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
            trade_row(
                entry="11:00",
                pnl_net_mid=-95.20,
                pnl_net_nat=-120.40,
                pnl_gross_mid=-90.0,
            ),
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
    # Gross at mid: 19.80 + 5.20 fees, the skip's 0, and the row's own -90.
    assert held["pnl_gross"] == pytest.approx(25.0 - 90.0)
    # Gross at natural: each traded row's natural net plus its 5.20 fees.
    assert held["pnl_gross_nat"] == pytest.approx(-5.0 - 115.20)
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


def test_each_unsimulated_manifest_day_gets_the_reason_that_kept_it_out():
    trades, day_features, manifest = study()
    manifest["2026-09-01"] = manifest_row("2026-09-01", "malformed", "bad zip")
    manifest["2026-09-02"] = manifest_row("2026-09-02", "malformed")
    manifest["2026-09-03"] = manifest_row("2026-09-03")  # no day_features row
    manifest["2026-09-04"] = manifest_row("2026-09-04")  # read, never simulated
    manifest["2025-12-31"] = manifest_row("2025-12-31")  # in neither sample
    readable = day_features.loc[day_features["date"] == EARLY_DAY].assign(
        date="2026-09-04", early_close=False, close_ct="15:00"
    )
    day_features = pd.concat([day_features, readable], ignore_index=True)
    excluded = report_analysis.analyze(trades, day_features, manifest).excluded
    assert excluded[["date", "sample", "reason", "detail"]].values.tolist() == [
        ["2026-09-01", "OOS", "manifest malformed", "bad zip"],
        ["2026-09-02", "OOS", "manifest malformed", "manifest malformed"],
        [
            "2026-09-03",
            "OOS",
            "no day_features.parquet row",
            "no day_features.parquet row",
        ],
        ["2026-09-04", "OOS", "not simulated", "not simulated"],
        [
            EARLY_DAY,
            "OOS",
            "early close (closes before the 14:30 exit)",
            "closes at 12:00 CT",
        ],
    ]


# ── The tracked population ──────────────────────────────────────────────────


def partition_frame(rows: list[tuple[str, str, str, str, str]]) -> pd.DataFrame:
    """A day frame of (date, sample, G bucket, V tercile, trailing bucket)."""
    columns = ["date", "sample", "bucket", "v_tercile", "trailing_bucket"]
    return pd.DataFrame(rows, columns=columns).set_index("date")


def test_held_out_days_leave_no_group_of_one_or_two_days_in_any_partition():
    positive, mild = report_rules.POSITIVE, report_rules.MILD
    missing, left_out = report_rules.MISSING, report_rules.LEFT_OUT
    oos = [(f"o{i}", "OOS", positive, "low", positive) for i in range(6)]
    oos += [(f"o{i}", "OOS", mild, "low", mild) for i in (6, 7)]
    # o8 is the only OOS day in the high tercile: held out, it leaves the mild
    # bucket two days, so o6 and o7 go too.
    oos += [("o8", "OOS", mild, "high", mild)]
    oos += [("o9", "OOS", missing, "low", missing)]  # the 1-day missing-G group
    # IS: two middle-tercile days go; its three high days stay, though OOS has
    # one more, since a group is counted within its sample.
    ins = [(f"i{i}", "IS", positive, "middle", left_out) for i in (0, 1)]
    ins += [(f"i{i}", "IS", positive, "high", left_out) for i in (2, 3, 4)]
    days = partition_frame([*oos, *ins])
    held = report_analysis.held_out_days(days)
    assert sorted(held) == ["i0", "i1", "o6", "o7", "o8", "o9"]
    kept = days.drop(held)
    for column in report_rules.TRACKED_PARTITIONS:
        sizes = kept.groupby(["sample", column]).size()
        assert (sizes >= report_rules.MIN_TRACKED_DAYS).all(), column


def test_held_out_days_are_none_when_every_group_has_three_days():
    positive = report_rules.POSITIVE
    days = partition_frame(
        [(f"d{i}", "OOS", positive, "low", positive) for i in range(3)]
    )
    assert report_analysis.held_out_days(days).empty


def test_the_tracked_view_drops_the_held_out_days_everywhere():
    trades, day_features, manifest = study()
    analysis = report_analysis.analyze(trades, day_features, manifest)
    # study() holds out its missing-G day and no other: report.run refuses a
    # held-out day inside a hypothesis group, and every run test reads study().
    assert list(analysis.held_out) == [MISSING_G_DAY]
    view = report_analysis.tracked(analysis)
    assert set(view.days.index) == set(analysis.days.index) - set(analysis.held_out)
    assert not view.trades["date"].isin(analysis.held_out).any()
    assert set(view.trades["date"]) == set(view.days.index)
    # The tests keep their own days; the view is the same after a second pass.
    assert view.results == analysis.results
    again = report_analysis.tracked(view)
    assert list(again.days.index) == list(view.days.index)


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
            "trailing_bucket": [report_rules.LEFT_OUT] * 5,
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


def test_the_day_masks_mark_the_port_signs_and_the_trailing_changes():
    deep, mild, positive = report_rules.DEEP, report_rules.MILD, report_rules.POSITIVE
    frame = pd.DataFrame(
        {
            "bucket": [deep, deep, mild, positive, report_rules.MISSING, mild],
            "g_raw": [-0.5, 0.3, -0.1, 0.0, NAN, -0.2],
            "port_g_whole_day": [-0.15, -0.20, NAN, 0.30, -0.5, -0.14],
            "trailing_bucket": [
                deep,
                mild,
                report_rules.LEFT_OUT,
                positive,
                deep,
                deep,
            ],
        }
    )
    masks = report_analysis.day_masks(frame)
    assert masks.port_deep.tolist() == [True, True, False, False, True, False]
    assert masks.g_deep.tolist() == [True, True, False, False, False, False]
    assert masks.signed.tolist() == [True, True, False, True, False, True]
    # A zero G_raw has no sign, so it disagrees with any whole-day G.
    assert masks.agree.tolist() == [True, False, False, False, False, True]
    assert masks.disagree.tolist() == [False, True, False, True, False, False]
    # Missing and left-out days are never compared.
    assert masks.compared.tolist() == [True, True, False, True, False, True]
    assert masks.changed.tolist() == [False, True, False, False, False, True]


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
    # Gross adds back the 5.20 of fees on each of the three traded rows.
    assert found["total_aligned_gross"] == pytest.approx(110.0 + 3 * 5.20)
    assert found["total_unaligned_gross"] == pytest.approx(-89.51 + 3 * 5.20)


# ── Day cells ───────────────────────────────────────────────────────────────


def test_a_cell_carries_net_and_gross_day_pnl_and_the_mean_percent_of_risk():
    rows = trades_frame(
        [
            trade_row(date="2026-07-14", pnl_net_mid=19.80, pnl_pct_risk_mid=2.0),
            trade_row(
                date="2026-07-14",
                entry="10:00",
                pnl_net_mid=-40.0,
                pnl_pct_risk_mid=-4.0,
            ),
            trade_row(
                date="2026-07-15",
                skipped=True,
                pnl_net_mid=0.0,
                pnl_net_nat=0.0,
            ),
            trade_row(date="2026-07-16", pnl_net_mid=60.0, pnl_pct_risk_mid=NAN),
        ]
    )
    c = report_analysis.cell(rows)
    assert c.days == 3
    # Net day P&L: -20.20, 0 (the skip) and 60.
    assert c.mean == pytest.approx((-20.20 + 0.0 + 60.0) / 3)
    assert c.median == pytest.approx(0.0)
    # Gross adds the fees of the traded rows only: 2 x 5.20, 0 and 5.20.
    assert c.gross_mean == pytest.approx((-20.20 + 10.40 + 0.0 + 65.20) / 3)
    # % of risk averages the traded rows that have one: a skip is no trade.
    assert c.risk_pct == pytest.approx(-1.0)
    assert (c.wins, c.trades) == (2, 3)
    nat = report_analysis.cell(rows, "nat")
    assert nat.mean == pytest.approx((-10.20 * 3 + 0.0) / 3)
    assert nat.gross_mean == pytest.approx((-10.20 * 3 + 5.20 * 3) / 3)


# ── Data-quality counts ─────────────────────────────────────────────────────


def test_exit_quality_counts_rows_and_minutes_over_the_traded_path_rows():
    trades = trades_frame(
        [
            trade_row(exit_stale_legs=1, marked_minutes=290, unmarked_minutes=10),
            trade_row(
                exit_stale_legs=2,
                exit_large_shift_legs=1,
                marked_minutes=300,
                mark_unshifted_legs=4,
            ),
            trade_row(exit_unshifted_legs=1, marked_minutes=300),
            # A skip closes nothing; settlement closes on no quote at all.
            trade_row(skipped=True, pnl_net_mid=0.0, pnl_net_nat=0.0),
            trade_row(exit_policy=simulate.SETTLEMENT, exit_stale_legs=1),
            trade_row(
                exit_policy=manage.STOP_2X, marked_minutes=95, unmarked_minutes=5
            ),
            trade_row(date="2026-01-14", exit_stale_legs=1, marked_minutes=300),
        ]
    ).assign(sample=["OOS"] * 6 + ["IS"])
    found = report_analysis.exit_quality(trades)
    held = found.loc[("OOS", HOLD, "put_spread")]
    assert held.to_dict() == {
        "rows": 3,
        "stale": 2,
        "exit_unshifted": 1,
        "exit_large_shift": 1,
        "marked_minutes": 890,
        "unmarked_minutes": 10,
        "mark_unshifted_legs": 4,
    }
    assert found.loc[("OOS", manage.STOP_2X, "put_spread"), "unmarked_minutes"] == 5
    assert found.loc[("IS", HOLD, "put_spread"), "stale"] == 1
    assert ("OOS", simulate.SETTLEMENT, "put_spread") not in found.index


def test_entry_quality_counts_every_entry_once_and_each_structures_own_drops():
    trades = trades_frame(
        [
            trade_row(entry_unshifted_legs=1, put_old_delta_drops=2),
            trade_row(
                entry="10:00",
                skipped=True,
                pnl_net_mid=0.0,
                pnl_net_nat=0.0,
                entry_large_shift_legs=1,
                put_old_delta_drops=1,
            ),
            # The same entry under settlement is not counted again.
            trade_row(exit_policy=simulate.SETTLEMENT, put_old_delta_drops=2),
            # A call spread's row carries the put search's drops too: not its own.
            trade_row(structure="call_spread", put_old_delta_drops=2),
            trade_row(
                structure="condor",
                put_old_delta_drops=1,
                call_old_delta_drops=2,
                entry_large_shift_legs=2,
            ),
        ]
    ).assign(sample="OOS")
    found = report_analysis.entry_quality(trades)
    assert found.loc[("OOS", "put_spread")].to_dict() == {
        "entries": 2,
        "traded": 1,
        "entry_unshifted": 1,
        "entry_large_shift": 1,
        "drop_entries": 2,
        "strikes_dropped": 3,
    }
    call = found.loc[("OOS", "call_spread")]
    assert (call["drop_entries"], call["strikes_dropped"]) == (0, 0)
    condor = found.loc[("OOS", "condor")]
    assert (condor["drop_entries"], condor["strikes_dropped"]) == (1, 3)
    assert condor["entry_large_shift"] == 1
