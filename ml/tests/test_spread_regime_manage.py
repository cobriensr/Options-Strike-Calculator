"""Tests for src.spread_regime.manage: per-minute marks, MAE, the 2x stop and H3.

Each test runs a synthetic day through `simulate.simulate_day` (the tape helpers
come from spread_regime_fixtures.py) or calls one of manage's functions
directly. Nothing here reaches R2, a database or the network.

The standard put spread (spot 7000) is 6890/6880: 6890 quotes 1.00 / 1.20 and
6880 quotes 0.60 / 0.80 in each entry chain, a mid credit of 0.40, so the 2x stop
sits at a mid debit of 0.80. The call spread 7110/7120 also takes 0.40. The exit
chain at 14:29 prices the put spread at 0.15 and the call spread at 0.30 mid.
Every trade carries spot 7000 unless a test says otherwise, so nothing shifts.
A 09:00 entry is marked over the 330 minutes 09:01-14:30.
"""

from __future__ import annotations

import math
import re

import numpy as np
import pandas as pd
import pytest
from spread_regime_fixtures import (
    DAY,
    NAN,
    SPOT,
    entry_chain,
    exit_chain,
    good_day,
    on_day,
    pick,
    run_day,
    spot_print,
    tape,
    trade,
    write_inputs,
)

from src.spread_regime import manage, pricing, simulate, simulate_run
from src.spread_regime.features import spot_rows

UNALIGNED = {"credit_mid_unaligned", "debit_mid_unaligned", "pnl_net_mid_unaligned"}


def puts_at(clock: str, short: tuple, wing: tuple, **kw) -> list[dict]:
    """The 6890 / 6880 put legs quoted at `clock`, each as (bid, ask)."""
    return [
        trade(clock, "put", 6890.0, *short, **kw),
        trade(clock, "put", 6880.0, *wing, **kw),
    ]


def calls_at(clock: str, short: tuple, wing: tuple, **kw) -> list[dict]:
    """The 7110 / 7120 call legs quoted at `clock`, each as (bid, ask)."""
    return [
        trade(clock, "call", 7110.0, *short, **kw),
        trade(clock, "call", 7120.0, *wing, **kw),
    ]


def at(clock: str) -> pd.Timestamp:
    return pd.Timestamp(f"{DAY} {clock}:00")


def same(a, b) -> bool:
    """Equal, or both NaN."""
    if isinstance(a, float) and isinstance(b, float) and math.isnan(a):
        return math.isnan(b)
    return a == b


def differences(a: dict, b: dict) -> set[str]:
    return {key for key in a if not same(a[key], b[key])}


def minutes_between(first: str, last: str) -> int:
    """Path minutes after `first` through `last`."""
    hours_a, mins_a = map(int, first.split(":"))
    hours_b, mins_b = map(int, last.split(":"))
    return (hours_b * 60 + mins_b) - (hours_a * 60 + mins_a)


# ── The quote lookup and the minute grid ────────────────────────────────────


def test_last_before_finds_the_last_time_strictly_before_each_minute():
    times = np.array(
        ["2026-03-10T10:00:00", "2026-03-10T10:00:30", "2026-03-10T10:01:00"],
        dtype="datetime64[us]",
    )
    minutes = np.array(
        [
            "2026-03-10T09:59",
            "2026-03-10T10:00",
            "2026-03-10T10:01",
            "2026-03-10T10:02",
        ],
        dtype="datetime64[us]",
    )
    # A trade at exactly 10:01:00 is not before 10:01; none at all gives -1.
    assert manage.last_before(times, minutes).tolist() == [-1, -1, 1, 2]


def test_the_grid_runs_0901_to_1430_and_its_spot_is_spot_at_each_minute():
    frame = tape(
        spot_print("09:00:30", 7001.0),
        spot_print("09:02:00", 7003.0),
        spot_print("12:00:00", 7010.0),
    )
    spots = spot_rows(frame)
    grid = manage.minute_grid(spots, at("09:00"), at("14:30"))
    assert len(grid.clock) == len(grid.spot) == 330
    assert (grid.clock[0], grid.clock[-1]) == ("09:01", "14:30")
    for clock, spot in zip(grid.clock, grid.spot):
        assert same(spot, simulate.spot_at(spots, at(clock)))
    assert grid.spot[:3] == [7001.0, 7001.0, 7003.0]  # 09:02:00 is not before 09:02


def test_a_grid_with_no_spot_yet_has_nan_there():
    spots = spot_rows(tape(spot_print("09:10:00", 7001.0)))
    grid = manage.minute_grid(spots, at("09:00"), at("14:30"))
    assert all(math.isnan(spot) for spot in grid.spot[:10])  # 09:01-09:10
    assert grid.spot[10] == 7001.0


def test_a_leg_with_no_usable_quote_yet_leaves_its_minutes_unmarked():
    # Built by hand (price_side would not trade it): the legs first quote at
    # 09:30. Before that the lookup finds nothing, and must not wrap around to
    # the day's last quote (14:29, which would read as fresh).
    frame = tape(
        puts_at("09:30:00", (1.00, 1.20), (0.60, 0.80)),
        puts_at("14:29:00", (5.00, 5.20), (0.60, 0.80)),
    )
    spots = spot_rows(frame)
    trades = simulate.quote_context(frame.loc[frame["is_0dte"]], spots)
    side = pricing.Side(
        "put",
        None,
        short_strike=6890.0,
        long_strike=6880.0,
        short_px=pricing.Aligned(1.00, 1.20, 0.0, True),
        long_px=pricing.Aligned(0.60, 0.80, 0.0, True),
    )
    grid = manage.minute_grid(spots, at("09:00"), at("14:30"))
    path = manage.side_path(manage.usable_quotes(trades), side, grid, "09:00")
    assert all(mark is None for mark in path.marks[:30])  # 09:01-09:30
    for leg in (path.short, path.long):  # nothing found yet: NaN, not 14:29's quote
        for values in (leg.bid, leg.ask, leg.age, leg.delta_q, leg.spot_q):
            assert all(math.isnan(value) for value in values[:30])
    assert path.marks[30].debit_mid == pytest.approx(0.40)  # 09:31
    assert path.marks[-1].debit_mid == pytest.approx(4.40)  # 14:30


# ── Marks ───────────────────────────────────────────────────────────────────


def test_a_stale_leg_leaves_its_minute_unmarked_and_counted():
    # The short quotes 2.00 / 2.20 at 09:07, a mark of -$100 if the wing counted,
    # but the wing last quoted at 08:59 and is stale from 09:05. The wing quotes
    # again at 10:00 while the short's 09:07 quote is stale: also unmarked.
    rows = run_day(
        entry_chain("08:59:00"),
        trade("09:07:00", "put", 6890.0, 2.00, 2.20),
        trade("10:00:00", "put", 6880.0, 0.60, 0.80),
        exit_chain(),
    )
    row = pick(rows)
    # Marked: 09:01-09:04 (the 08:59 chain is at most 5 minutes old) and 14:30.
    assert row["marked_minutes"] == 5
    assert row["unmarked_minutes"] == 330 - 5
    assert row["mae_mid"] == pytest.approx(0.0)
    assert row["mark_unshifted_legs"] == 0


def test_a_condor_marks_only_when_all_four_legs_are_fresh():
    # The puts quote again at 09:10 (a mark of -$100 at 09:11-09:15); the calls
    # do not, so the condor is unmarked there and never sees it.
    rows = run_day(
        entry_chain("08:59:00"),
        puts_at("09:10:00", (2.00, 2.20), (0.60, 0.80)),
        exit_chain(),
    )
    put = pick(rows)
    assert put["marked_minutes"] == 4 + 5 + 1
    assert put["mae_mid"] == pytest.approx(-100.0)
    assert pick(rows, structure="call_spread")["marked_minutes"] == 4 + 1
    condor = pick(rows, structure="condor")
    assert condor["marked_minutes"] == 4 + 1
    assert condor["unmarked_minutes"] == 330 - 5
    assert condor["mae_mid"] == pytest.approx(0.0)


def test_a_leg_quoted_at_an_old_spot_is_marked_at_the_minutes_spot():
    # At 10:00 both legs quote with spot 6990; at 10:00:30 the spot prints 6980.
    # Aligned to 6980, the short (d -0.30) moves up 3.0 and the wing (d -0.20)
    # up 2.0: a debit of 5.10 - 3.30 = 1.80, a mark of -$140. Unshifted it would
    # be 2.10 - 1.30 = 0.80, a mark of -$40.
    rows = run_day(
        entry_chain("08:59:00"),
        trade("10:00:00", "put", 6890.0, 2.00, 2.20, delta=-0.30, spot=6990.0),
        trade("10:00:00", "put", 6880.0, 1.20, 1.40, delta=-0.20, spot=6990.0),
        spot_print("10:00:30", 6980.0),
        exit_chain(),
    )
    short = pricing.align(pricing.Leg(6890.0, 2.00, 2.20, 1.0, -0.30, 6990.0), 6980.0)
    wing = pricing.align(pricing.Leg(6880.0, 1.20, 1.40, 1.0, -0.20, 6990.0), 6980.0)
    assert short.mid - wing.mid == pytest.approx(1.80)
    row = pick(rows)
    assert row["mae_mid"] == pytest.approx((0.40 - (short.mid - wing.mid)) * 100)


def test_a_mark_passes_over_an_unusable_quote_for_the_latest_usable_one():
    # The wing trades 0 / 0 at 09:01:30. At 09:02-09:04 the mark still uses its
    # 08:59 quote, so the marks stay at $0 (a wing mid of 0 would mark -$70).
    rows = run_day(
        entry_chain("08:59:00"),
        trade("09:01:30", "put", 6880.0, 0.0, 0.0),
        exit_chain(),
    )
    row = pick(rows)
    assert row["marked_minutes"] == 5
    assert row["mae_mid"] == pytest.approx(0.0)


def test_a_leg_with_no_delta_is_marked_unshifted_and_counted():
    # The wing has no delta until its 10:00 trade, so align leaves it as it is
    # at 09:01-09:04 (one unshifted leg a minute); from 10:00 on both legs have a
    # delta and shift (by 0, since every trade is at S_m), including at 14:30.
    rows = run_day(
        entry_chain(
            "08:59:00", puts=((6890.0, 1.00, 1.20, -0.10), (6880.0, 0.60, 0.80))
        ),
        trade("10:00:00", "put", 6890.0, 1.00, 1.20),
        trade("10:00:00", "put", 6880.0, 0.60, 0.80, delta=-0.07),
        exit_chain(),
    )
    row = pick(rows)
    assert row["marked_minutes"] == 4 + 5 + 1
    assert row["mark_unshifted_legs"] == 4


# ── MAE ─────────────────────────────────────────────────────────────────────


def test_mae_is_the_lowest_mark():
    # Marks of -$50 (09:31-09:35), -$120 (10:31-10:35) and -$30 (11:31-11:35).
    rows = run_day(
        entry_chain("08:59:00"),
        puts_at("09:30:00", (1.50, 1.70), (0.60, 0.80)),
        puts_at("10:30:00", (2.20, 2.40), (0.60, 0.80)),
        puts_at("11:30:00", (1.30, 1.50), (0.60, 0.80)),
        exit_chain(),
    )
    row = pick(rows)
    assert row["mae_mid"] == pytest.approx(-120.0)
    assert row["marked_minutes"] == 4 + 5 + 5 + 5 + 1


def test_mae_includes_the_exit_when_only_the_exit_is_worse():
    # The short last quotes at 14:29 (3.00 / 3.20), the wing at 14:00, so 14:30
    # is unmarked (the wing is 30 minutes old) and no mark sees the loss; the
    # exit still closes on both quotes: 3.10 - 0.70 = 2.40, -$200 gross.
    rows = run_day(
        entry_chain("08:59:00"),
        trade("14:00:00", "put", 6880.0, 0.60, 0.80),
        trade("14:29:00", "put", 6890.0, 3.00, 3.20),
        exit_chain(puts=()),
    )
    row = pick(rows)
    assert row["marked_minutes"] == 4
    assert row["pnl_gross_mid"] == pytest.approx(-200.0)
    assert row["mae_mid"] == pytest.approx(-200.0)


def test_mae_is_never_above_the_rows_gross_pnl():
    rows = run_day(good_day())
    for row in rows:
        if row["skipped"] or row["exit_policy"] == "settlement":
            assert math.isnan(row["mae_mid"])
        else:
            assert row["mae_mid"] <= row["pnl_gross_mid"] + 1e-9


def test_a_condor_mae_is_the_per_minute_sum_of_its_sides():
    # At 10:01-10:05 the put side marks -$100 and the call side $0; at
    # 11:01-11:05 the reverse. Each side's own lowest is -$100, so the sum of the
    # lowests is -$200, but the condor never marks below -$100.
    rows = run_day(
        entry_chain("08:59:00"),
        puts_at("10:00:00", (2.00, 2.20), (0.60, 0.80)),
        calls_at("10:00:00", (0.90, 1.10), (0.50, 0.70)),
        puts_at("11:00:00", (1.00, 1.20), (0.60, 0.80)),
        calls_at("11:00:00", (1.90, 2.10), (0.50, 0.70)),
        exit_chain(),
    )
    assert pick(rows)["mae_mid"] == pytest.approx(-100.0)
    assert pick(rows, structure="call_spread")["mae_mid"] == pytest.approx(-100.0)
    condor = pick(rows, structure="condor")
    assert condor["mae_mid"] == pytest.approx(-100.0)
    assert condor["marked_minutes"] == 4 + 5 + 5 + 1


def test_a_condor_mark_takes_the_total_clip():
    # At 10:01-10:05 the sides mark 6.00 and 5.00: a total of 11.00, which the
    # condor clips to 10, a mark of (0.80 - 10) x 100.
    rows = run_day(
        entry_chain("08:59:00"),
        puts_at("10:00:00", (6.60, 6.80), (0.60, 0.80)),
        calls_at("10:00:00", (5.50, 5.70), (0.50, 0.70)),
        exit_chain(),
    )
    assert pick(rows, structure="condor")["mae_mid"] == pytest.approx(-920.0)


# ── The 2x stop ─────────────────────────────────────────────────────────────


def test_the_stop_triggers_on_the_mid_mark_and_fills_at_that_minutes_aligned_close():
    # At 11:11:30 the legs quote 1.60 / 1.80 and 0.70 / 0.90 with spot 7000; the
    # spot prints 6995 at 11:11:45. At 11:12 the aligned mid debit is well over
    # 0.80, so the spread stops there, mid and natural from that one minute. The
    # worse 13:00 quotes are past its exit.
    rows = run_day(
        entry_chain("08:59:00"),
        puts_at("11:11:30", (1.60, 1.80), (0.70, 0.90)),
        spot_print("11:11:45", 6995.0),
        puts_at("13:00:00", (5.00, 5.20), (0.60, 0.80)),
        exit_chain(),
    )
    short = pricing.align(pricing.Leg(6890.0, 1.60, 1.80, 0.5, -0.10, SPOT), 6995.0)
    wing = pricing.align(pricing.Leg(6880.0, 0.70, 0.90, 0.5, -0.07, SPOT), 6995.0)
    debit_mid, debit_nat = short.mid - wing.mid, short.ask - wing.bid
    assert debit_mid == pytest.approx(1.05) and debit_nat == pytest.approx(1.25)

    stop = pick(rows, policy="stop_2x")
    assert not stop["skipped"]
    assert stop["exit_time"] == stop["put_exit_time"] == "11:12"
    assert stop["put_stopped"] and not stop["call_stopped"]
    assert stop["debit_mid"] == pytest.approx(debit_mid)
    assert stop["debit_nat"] == pytest.approx(debit_nat)
    assert stop["exit_stale_legs"] == 0
    assert stop["put_short_exit_age_min"] == pytest.approx(0.5)
    assert stop["exit_large_shift_legs"] == 0
    assert stop["fees"] == pytest.approx(5.20)
    assert stop["pnl_net_mid"] == pytest.approx((0.40 - debit_mid) * 100 - 5.20)
    assert stop["pnl_net_nat"] == pytest.approx((0.20 - debit_nat) * 100 - 5.20)
    assert stop["max_risk_mid"] == pytest.approx(960.0)
    # Its path ends at 11:12: marks at 09:01-09:04 ($0) and 11:12.
    assert stop["marked_minutes"] == 5
    assert stop["unmarked_minutes"] == minutes_between("09:00", "11:12") - 5
    assert stop["mae_mid"] == pytest.approx((0.40 - debit_mid) * 100)
    for column in UNALIGNED:
        assert math.isnan(stop[column])
    # Held to 14:30, the same spread sees the 13:00 quotes: 5.10 - 0.70.
    assert pick(rows)["mae_mid"] == pytest.approx((0.40 - 4.40) * 100)


def test_the_stop_triggers_at_exactly_2x_the_credit():
    # Credit 1.25 - 0.625 = 0.625, so the stop is at 1.25; at 11:00 the legs
    # quote 2.25 and 1.00 mid, a debit of exactly 1.25 (every price is exact in
    # binary, so the test is of >= itself).
    puts = ((6890.0, 1.00, 1.50, -0.10), (6880.0, 0.50, 0.75, -0.07))
    rows = run_day(
        entry_chain("08:59:00", puts=puts),
        puts_at("10:59:00", (2.00, 2.50), (0.75, 1.25)),
        exit_chain(),
    )
    stop = pick(rows, policy="stop_2x")
    assert stop["credit_mid"] == 0.625
    assert stop["exit_time"] == "11:00"
    assert stop["debit_mid"] == 1.25


def test_a_stale_minute_cannot_trigger_and_the_next_marked_minute_does():
    # At 11:00 the short quotes 2.00 / 2.20, a debit of 1.40 against the wing's
    # 08:59 quote, but the wing is stale until it quotes again at 11:03.
    rows = run_day(
        entry_chain("08:59:00"),
        trade("11:00:00", "put", 6890.0, 2.00, 2.20),
        trade("11:03:00", "put", 6880.0, 0.60, 0.80),
        exit_chain(),
    )
    stop = pick(rows, policy="stop_2x")
    assert stop["exit_time"] == "11:04"
    assert stop["debit_mid"] == pytest.approx(1.40)


def test_a_condor_stops_each_side_on_its_own_and_sums_them():
    # The put side stops at 11:12 (0.90 mid, 1.10 natural) while the call legs
    # are stale; the call side never reaches 0.80 and closes at 14:30 (0.30 /
    # 0.40). The sides close at different minutes, so each keeps its own clip.
    rows = run_day(
        entry_chain("08:59:00"),
        puts_at("11:11:30", (1.60, 1.80), (0.70, 0.90)),
        exit_chain(),
    )
    condor = pick(rows, structure="condor", policy="stop_2x")
    assert (condor["put_exit_time"], condor["call_exit_time"]) == ("11:12", "14:30")
    assert condor["exit_time"] == "14:30"
    assert condor["put_stopped"] and not condor["call_stopped"]
    assert condor["debit_mid"] == pytest.approx(0.90 + 0.30)
    assert condor["debit_nat"] == pytest.approx(1.10 + 0.40)
    assert condor["fees"] == pytest.approx(10.40)
    assert condor["pnl_net_mid"] == pytest.approx((0.80 - 1.20) * 100 - 10.40)
    put = pick(rows, policy="stop_2x")
    call = pick(rows, structure="call_spread", policy="stop_2x")
    assert put["exit_time"] == "11:12" and call["exit_time"] == "14:30"
    assert condor["pnl_gross_mid"] == pytest.approx(
        put["pnl_gross_mid"] + call["pnl_gross_mid"]
    )
    # Its path: the whole condor at 09:01-09:04 ($0), the call stale at 11:12,
    # then the put's 0.90 plus the call's 14:30 mark of 0.30: -$40.
    assert condor["marked_minutes"] == 5
    assert condor["mae_mid"] == pytest.approx(-40.0)


def test_a_condor_whose_sides_close_at_one_minute_takes_the_total_clip():
    # Both sides stop at 11:12, at 6.00 and 5.00 mid: 11.00 clips to 10.
    together = run_day(
        entry_chain("08:59:00"),
        puts_at("11:11:30", (6.60, 6.80), (0.60, 0.80)),
        calls_at("11:11:30", (5.50, 5.70), (0.50, 0.70)),
        exit_chain(),
    )
    condor = pick(together, structure="condor", policy="stop_2x")
    assert condor["debit_mid"] == 10.0 and condor["debit_nat"] == 10.0
    assert condor["clipped_mid"] and condor["clipped_nat"]
    assert condor["clips_above_10_mid"] == 1
    # The call side stops an hour later: no total clip, so 11.00 stands.
    apart = run_day(
        entry_chain("08:59:00"),
        puts_at("11:11:30", (6.60, 6.80), (0.60, 0.80)),
        calls_at("12:11:30", (5.50, 5.70), (0.50, 0.70)),
        exit_chain(),
    )
    condor = pick(apart, structure="condor", policy="stop_2x")
    assert (condor["put_exit_time"], condor["call_exit_time"]) == ("11:12", "12:12")
    assert condor["debit_mid"] == pytest.approx(11.0)
    assert not condor["clipped_mid"]
    assert condor["clips_above_10_mid"] == 0


def test_after_one_side_closes_a_condor_mark_is_its_close_plus_the_open_side():
    # The put side stops at 11:12 at 11.00, clipped to 10. The call legs quote
    # again at 12:00:30 (0.70, under the call's 0.80 stop) and close at 14:30 at
    # 0.30. So 12:01-12:05 mark 10 + 0.70 = 10.70, with no total clip once the put
    # side has closed: -$990, below the -$950 exit.
    rows = run_day(
        entry_chain("08:59:00"),
        puts_at("11:11:30", (11.60, 11.80), (0.60, 0.80)),
        calls_at("12:00:30", (1.20, 1.40), (0.50, 0.70)),
        exit_chain(),
    )
    condor = pick(rows, structure="condor", policy="stop_2x")
    assert (condor["put_exit_time"], condor["call_exit_time"]) == ("11:12", "14:30")
    assert condor["debit_mid"] == pytest.approx(10.30)
    assert condor["pnl_gross_mid"] == pytest.approx(-950.0)
    # 09:01-09:04 on the whole condor, then 12:01-12:05 and 14:30 on the call.
    assert condor["marked_minutes"] == 4 + 5 + 1
    assert condor["mae_mid"] == pytest.approx(-990.0)


def test_a_stop_that_never_triggers_equals_hold_1430():
    rows = run_day(good_day(skip=("10:00",)))
    for entry in simulate.ENTRIES:
        for structure in simulate.STRUCTURES:
            hold = pick(rows, entry, structure)
            stop = pick(rows, entry, structure, "stop_2x")
            assert differences(hold, stop) <= {"exit_policy", *UNALIGNED}
            assert stop["exit_policy"] == "stop_2x"
            assert not stop["put_stopped"] and not stop["call_stopped"]
            for column in UNALIGNED:
                assert math.isnan(stop[column])
    assert pick(rows, "10:00", policy="stop_2x")["skip_reason"] == "no_short"
    assert pick(rows, "09:00", "condor", "stop_2x")["mae_mid"] == pytest.approx(0.0)


# ── The H3 firing time ──────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("r_fires", "i_known_at", "expected"),
    [
        (True, NAN, ("11:00", "R")),
        (True, None, ("11:00", "R")),
        (False, "10:23", ("10:23", "I")),
        (True, "10:23", ("10:23", "I")),
        (True, "12:05", ("11:00", "R")),
        (True, "11:00", ("11:00", "R+I")),
        (pd.NA, "10:40", ("10:40", "I")),
        (None, "10:40", ("10:40", "I")),  # how to_dict hands over a missing R
        (pd.NA, NAN, None),
        (None, None, None),
        (False, NAN, None),
        (False, "14:30", ("14:30", "I")),  # the last minute a spread is open
        (True, "08:45", ("08:45", "I")),  # before every entry: all skip
    ],
)
def test_the_h3_firing_time_is_the_earlier_of_r_and_i(r_fires, i_known_at, expected):
    fire = manage.h3_fire(DAY, r_fires, i_known_at)
    assert fire == (None if expected is None else manage.Fire(*expected))


@pytest.mark.parametrize(
    "i_known_at",
    [
        "10:5",
        "9:05",
        "0:30",  # unpadded, and earlier than 14:30 as a string too
        "1023",
        "10:23:00",
        " 10:23",
        "25:00",
        "10:60",
        "14:31",
        "15:00",
        # Non-ASCII digits (Arabic-Indic 3, 9 and 0), which a bare \d accepts. The
        # first two sort below 14:30, so only the digit check can reject them.
        "10:2٣",
        "0٩:30",
        "1٠:23",
        10.5,
    ],
)
def test_an_i_known_at_off_the_minute_grid_is_an_error_naming_the_day(i_known_at):
    # H3 closes at t on the path minutes "HH:MM" through 14:30, so any other
    # value would fail there with no word of which day or value it was.
    message = f"{DAY}: i_known_at {i_known_at!r} is not an HH:MM minute at or before"
    with pytest.raises(ValueError, match=re.escape(message)):
        manage.h3_fire(DAY, False, i_known_at)


# ── H3 rows ─────────────────────────────────────────────────────────────────


def test_r_fires_at_11_and_closes_the_open_put_spreads_on_quotes_before_11():
    fire = manage.h3_fire(DAY, True, NAN)
    rows = run_day(
        good_day(),
        puts_at("10:59:30", (1.40, 1.60), (0.60, 0.80)),
        fire=fire,
    )
    for entry in ("09:00", "10:00"):
        row = pick(rows, entry, policy="h3_managed")
        assert not row["skipped"]
        assert row["exit_time"] == row["put_exit_time"] == "11:00"
        assert (row["h3_fire_time"], row["h3_fire_reason"]) == ("11:00", "R")
        assert row["debit_mid"] == pytest.approx(1.50 - 0.70)
        assert row["debit_nat"] == pytest.approx(1.60 - 0.60)
        assert row["exit_stale_legs"] == 0
        assert row["fees"] == pytest.approx(5.20)
        assert row["pnl_net_mid"] == pytest.approx((0.40 - 0.80) * 100 - 5.20)
        for column in UNALIGNED:
            assert math.isnan(row[column])
    skipped = pick(rows, "11:00", policy="h3_managed")
    assert skipped["skipped"] and skipped["skip_reason"] == "h3_skip"
    assert skipped["pnl_net_mid"] == 0.0 and skipped["fees"] == 0.0
    assert skipped["pnl_net_nat"] == 0.0
    assert math.isnan(skipped["mae_mid"])
    assert (skipped["h3_fire_time"], skipped["h3_fire_reason"]) == ("11:00", "R")
    # H3 rows are put spreads only.
    assert {r["structure"] for r in rows if r["exit_policy"] == "h3_managed"} == {
        "put_spread"
    }


def test_i_known_at_1023_closes_the_0900_and_1000_puts_and_skips_1100():
    rows = run_day(
        good_day(),
        puts_at("10:22:00", (1.20, 1.40), (0.60, 0.80)),
        fire=manage.h3_fire(DAY, False, "10:23"),
    )
    for entry, marked in (("09:00", 4 + 5 + 1), ("10:00", 4 + 1)):
        row = pick(rows, entry, policy="h3_managed")
        assert row["exit_time"] == "10:23"
        assert row["h3_fire_reason"] == "I"
        assert row["debit_mid"] == pytest.approx(1.30 - 0.70)
        assert row["pnl_net_mid"] == pytest.approx((0.40 - 0.60) * 100 - 5.20)
        # The path ends at 10:23: the chains' marks at $0 and 10:23 at -$20.
        assert row["marked_minutes"] == marked
        assert row["unmarked_minutes"] == minutes_between(entry, "10:23") - marked
        assert row["mae_mid"] == pytest.approx(-20.0)
    skipped = pick(rows, "11:00", policy="h3_managed")
    assert skipped["skip_reason"] == "h3_skip"
    assert skipped["pnl_net_mid"] == 0.0 and skipped["fees"] == 0.0


def test_an_i_break_before_an_entry_skips_it_and_every_later_one():
    rows = run_day(good_day(), fire=manage.Fire("09:45", "I"))
    assert pick(rows, "09:00", policy="h3_managed")["exit_time"] == "09:45"
    for entry in ("10:00", "11:00"):
        row = pick(rows, entry, policy="h3_managed")
        assert row["skipped"] and row["skip_reason"] == "h3_skip"
        assert row["pnl_net_mid"] == 0.0


def test_an_i_break_after_the_last_entry_closes_all_three():
    rows = run_day(
        good_day(),
        puts_at("12:09:00", (1.20, 1.40), (0.60, 0.80)),
        fire=manage.Fire("12:10", "I"),
    )
    for entry in simulate.ENTRIES:
        row = pick(rows, entry, policy="h3_managed")
        assert row["exit_time"] == "12:10"
        assert row["debit_mid"] == pytest.approx(0.60)


def test_an_i_break_in_1059_is_known_at_1100_and_closes_on_quotes_before_1100():
    fire = manage.h3_fire(DAY, pd.NA, "11:00")
    assert fire == manage.Fire("11:00", "I")
    rows = run_day(
        good_day(),
        puts_at("10:59:30", (1.40, 1.60), (0.60, 0.80)),  # before 11:00:00: used
        puts_at("11:00:00", (9.00, 9.20), (0.60, 0.80)),  # at 11:00:00: not used
        fire=fire,
    )
    for entry in ("09:00", "10:00"):
        row = pick(rows, entry, policy="h3_managed")
        assert row["exit_time"] == "11:00"
        assert row["debit_mid"] == pytest.approx(1.50 - 0.70)
        assert row["put_short_exit_age_min"] == pytest.approx(0.5)
    assert pick(rows, "11:00", policy="h3_managed")["skip_reason"] == "h3_skip"


def test_an_h3_close_with_a_stale_leg_uses_its_latest_quote_and_counts_it():
    # t = 10:23. After 08:59 only the short quotes (10:20), so the wing closes on
    # its 08:59 quote, 84 minutes old.
    rows = run_day(
        entry_chain("08:59:00"),
        trade("10:20:00", "put", 6890.0, 1.20, 1.40),
        exit_chain(),
        fire=manage.Fire("10:23", "I"),
    )
    row = pick(rows, policy="h3_managed")
    assert row["exit_time"] == "10:23"
    assert row["exit_stale_legs"] == 1
    assert row["put_long_exit_age_min"] == pytest.approx(84.0)
    assert row["put_short_exit_age_min"] == pytest.approx(3.0)
    assert row["debit_mid"] == pytest.approx(1.30 - 0.70)
    # 10:21-10:23 are unmarked (the wing is stale), so the close is the low.
    assert row["marked_minutes"] == 4
    assert row["mae_mid"] == pytest.approx(-20.0)


def test_an_entry_3a_skipped_keeps_its_reason_before_and_after_t():
    # t = 10:23: 3a skips the 10:00 entry (before t) and the 11:00 one (after t,
    # where H3 would skip it too). Both keep 3a's reason, not h3_skip.
    rows = run_day(good_day(skip=("10:00", "11:00")), fire=manage.Fire("10:23", "I"))
    for entry in ("10:00", "11:00"):
        row = pick(rows, entry, policy="h3_managed")
        assert row["skipped"] and row["skip_reason"] == "no_short"
        assert row["h3_fire_time"] == "10:23"


def test_a_skipped_h3_row_keeps_the_hold_exit_time():
    # Nothing closes at t on a skipped row, so its exit_time stays 14:30, as on
    # 3a's skipped rows, while h3_fire_time still says when H3 fired. Only the
    # spread that closes at t takes t as its exit_time.
    rows = run_day(good_day(skip=("10:00",)), fire=manage.Fire("10:23", "I"))
    for entry, reason in (("10:00", "no_short"), ("11:00", "h3_skip")):
        row = pick(rows, entry, policy="h3_managed")
        assert row["skipped"] and row["skip_reason"] == reason
        assert row["exit_time"] == "14:30"
        assert row["h3_fire_time"] == "10:23"
    closed = pick(rows, policy="h3_managed")
    assert closed["exit_time"] == closed["put_exit_time"] == "10:23"


def test_with_no_firing_the_h3_row_equals_hold_1430():
    rows = run_day(good_day(skip=("10:00",)), fire=None)
    for entry in simulate.ENTRIES:
        hold = pick(rows, entry)
        h3 = pick(rows, entry, policy="h3_managed")
        assert differences(hold, h3) <= {"exit_policy", *UNALIGNED}
        assert h3["exit_policy"] == "h3_managed"
        for column in UNALIGNED:
            assert math.isnan(h3[column])
        assert h3["h3_fire_time"] is None and h3["h3_fire_reason"] is None
    assert pick(rows, "09:00", policy="h3_managed")["pnl_net_mid"] == pytest.approx(
        19.80
    )


def test_a_days_h3_put_pnl_sums_with_its_0_skips():
    rows = run_day(
        good_day(),
        puts_at("10:22:00", (1.20, 1.40), (0.60, 0.80)),
        fire=manage.Fire("10:23", "I"),
    )
    frame = simulate.trades_frame(rows)
    h3 = frame.loc[frame["exit_policy"] == "h3_managed"]
    assert list(h3["entry"]) == list(simulate.ENTRIES)
    day_pnl = frame.groupby(["date", "structure", "exit_policy"])["pnl_net_mid"].sum()
    closed = (0.40 - 0.60) * 100 - 5.20
    assert day_pnl[(DAY, "put_spread", "h3_managed")] == pytest.approx(2 * closed)


def test_a_run_reads_a_missing_r_as_no_contribution(tmp_path):
    # From day_features: 03-10 has R missing and an I break known at 10:23;
    # 03-11 has R missing and no break, so it does not fire.
    days = {
        "2026-03-10": good_day(),
        "2026-03-11": on_day("2026-03-11", good_day()),
    }
    readings = {
        "2026-03-10": {"r_fires": pd.NA, "i_known_at": "10:23"},
        "2026-03-11": {"r_fires": pd.NA, "i_known_at": None},
    }
    write_inputs(tmp_path, days, readings=readings)
    assert simulate_run.main(["run", "--data-dir", str(tmp_path)]) == 0
    trades = pd.read_parquet(tmp_path / "trades.parquet")
    h3 = trades.loc[trades["exit_policy"] == "h3_managed"].set_index(["date", "entry"])
    assert h3.loc[("2026-03-10", "09:00"), "h3_fire_reason"] == "I"
    assert h3.loc[("2026-03-10", "11:00"), "skip_reason"] == "h3_skip"
    assert pd.isna(h3.loc[("2026-03-11", "09:00"), "h3_fire_time"])
    assert not h3.loc[("2026-03-11", "11:00"), "skipped"]


def test_a_run_with_an_i_known_at_off_the_grid_fails_before_simulating(
    tmp_path, capsys
):
    # 03-11's reading is unpadded. The run checks every day's firing time first,
    # so it names the day and the value, writes nothing and simulates no day.
    days = {
        "2026-03-10": good_day(),
        "2026-03-11": on_day("2026-03-11", good_day()),
    }
    readings = {"2026-03-11": {"r_fires": True, "i_known_at": "10:5"}}
    write_inputs(tmp_path, days, readings=readings)
    assert simulate_run.main(["run", "--data-dir", str(tmp_path)]) == 1
    out = capsys.readouterr().out
    assert "2026-03-11: i_known_at '10:5' is not an HH:MM minute at or before" in out
    assert "entries traded" not in out
    assert not (tmp_path / "trades.parquet").exists()


# ── The summary ─────────────────────────────────────────────────────────────


def test_the_summary_counts_stops_h3_marks_and_totals():
    # The puts' 11:11:30 quote stops every put spread at 11:12; H3 fires on I at
    # 10:23, closing the 09:00 and 10:00 puts and skipping the 11:00 one.
    rows = run_day(
        good_day(),
        puts_at("11:11:30", (1.60, 1.80), (0.70, 0.90)),
        fire=manage.Fire("10:23", "I"),
    )
    lines = simulate_run.summary_lines(simulate.trades_frame(rows), [])
    for entry in simulate.ENTRIES:
        assert f"  put_spread {entry}: stopped 1 of 1, median 11:12" in lines
        assert f"  call_spread {entry}: stopped 0 of 1" in lines
        assert (
            f"  condor {entry}: stopped 1 of 1 (put 1, call 0), median 11:12" in lines
        )
    assert (
        "H3: days fired 1 of 1 (R 0, I 1, R+I 0); put entries skipped by h3_skip 1; "
        "put spreads closed early 2"
    ) in lines
    # Marked minutes, per entry: puts 20 / 15 / 10, calls and condors 15 / 10 / 5.
    assert (
        "marked / unmarked minutes under hold_1430: put_spread 45 / 765, "
        "call_spread 30 / 780, condor 30 / 780"
    ) in lines
    assert (
        "leg marks not shifted to the spot under hold_1430: put_spread 0, "
        "call_spread 0, condor 0"
    ) in lines
    assert any(
        line.startswith("median mae_mid under hold_1430: put_spread -50.00, ")
        for line in lines
    )
    # hold: 3 x 19.80, 3 x 4.80, 3 x 24.60; stop: 3 x -55.20, the call spreads
    # as held, 3 x -50.40; H3: 2 x -5.20.
    assert (
        "mid net total, hold_1430 / stop_2x / h3_managed: "
        "put_spread 59.40 / -165.60 / -10.40, call_spread 14.40 / 14.40, "
        "condor 73.80 / -151.20"
    ) in lines
    # The summary holds aggregates only.
    assert not any(DAY in line for line in lines)


def test_the_summary_with_no_stop_and_no_firing():
    lines = simulate_run.summary_lines(simulate.trades_frame(run_day(good_day())), [])
    assert "  put_spread 09:00: stopped 0 of 1" in lines
    assert "  condor 09:00: stopped 0 of 1 (put 0, call 0)" in lines
    assert (
        "H3: days fired 0 of 1 (R 0, I 0, R+I 0); put entries skipped by h3_skip 0; "
        "put spreads closed early 0"
    ) in lines


def test_the_summary_takes_medians_and_counts_only_h3_skips():
    # The summary reads the frame alone, so two days' rows are set by hand: the
    # 09:00 put spread stops at 11:12 on one day and 11:13 on the other (median
    # 11:12:30), and the traded hold put spreads' MAEs are -10 / -20 and -30 /
    # -100 (median -25, mean -40). t = 10:23 on both days: 3a skips the 10:00
    # entry, which is not an h3_skip, and H3 skips the 11:00 one.
    first = run_day(good_day(skip=("10:00",)), fire=manage.Fire("10:23", "I"))
    second = [{**row, "date": "2026-03-11"} for row in first]
    for rows, clock, maes in (
        (first, "11:12", (-10.0, -20.0)),
        (second, "11:13", (-30.0, -100.0)),
    ):
        pick(rows, policy="stop_2x").update(put_stopped=True, put_exit_time=clock)
        for entry, mae in zip(("09:00", "11:00"), maes, strict=True):
            pick(rows, entry)["mae_mid"] = mae
    lines = simulate_run.summary_lines(simulate.trades_frame(first + second), [])
    assert "  put_spread 09:00: stopped 2 of 2, median 11:12:30" in lines
    assert any(
        line.startswith("median mae_mid under hold_1430: put_spread -25.00, ")
        for line in lines
    )
    assert (
        "H3: days fired 2 of 2 (R 0, I 2, R+I 0); put entries skipped by h3_skip 2; "
        "put spreads closed early 2"
    ) in lines


def test_the_summary_splits_clipped_closes_below_0_and_above_10():
    # One day's put spread closes above the width (mid 12, natural 13), another's
    # below 0 (mid -0.2, natural -0.1). A condor counts each side and its total:
    # the high day clips the put side and then the total.
    high = run_day(
        entry_chain("08:59:00"),
        exit_chain(puts=((6890.0, 15.0, 16.0), (6880.0, 3.0, 4.0))),
    )
    low = run_day(
        entry_chain("08:59:00"),
        exit_chain(puts=((6890.0, 0.10, 0.20), (6880.0, 0.30, 0.40))),
    )
    hold = pick(high, structure="condor")
    assert (hold["clips_below_0_mid"], hold["clips_above_10_mid"]) == (0, 2)
    assert pick(low)["clips_below_0_nat"] == 1
    lines = simulate_run.summary_lines(simulate.trades_frame(high + low), [])
    assert (
        "clips at 14:30 under hold_1430, below 0 / above 10 (a condor counts each "
        "side and its total), mid: put_spread 1 / 1, call_spread 0 / 0, condor 1 / 2"
    ) in lines
    assert (
        "clips at 14:30 under hold_1430, below 0 / above 10 (a condor counts each "
        "side and its total), natural: put_spread 1 / 1, call_spread 0 / 0, "
        "condor 1 / 2"
    ) in lines
