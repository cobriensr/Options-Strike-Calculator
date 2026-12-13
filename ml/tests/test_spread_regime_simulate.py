"""Tests for src.spread_regime.simulate: strike choice, fills, exits and P&L.

Every test runs on a synthetic tape built so the answer is known by hand. Nothing
here reaches R2, a database or the network: the simulator reads local files only,
and the run tests write theirs to tmp_path.

The standard entry chain (spot 7000) quotes puts 6900/6890/6880/6870 at deltas
-0.15/-0.10/-0.07/-0.05 and calls 7100/7110/7120/7130 at +0.15/+0.10/+0.07/+0.05.
So the put spread is 6890/6880: mid credit 1.10 - 0.70 = 0.40, natural
1.00 - 0.80 = 0.20. The call spread is 7110/7120: mid 1.00 - 0.60 = 0.40, natural
0.90 - 0.70 = 0.20. The standard exit chain at 14:29 prices the put spread at
0.25 - 0.10 = 0.15 mid and 0.30 - 0.05 = 0.25 natural, the call spread at
0.45 - 0.15 = 0.30 mid and 0.50 - 0.10 = 0.40 natural.
"""

from __future__ import annotations

import math
import subprocess
import sys
from pathlib import Path

import pandas as pd
import pytest

from src.spread_regime import extract, manage, pricing, simulate

DAY = "2026-03-10"
SPOT = 7000.0
NAN = float("nan")

ENTRY_PUTS = (
    (6900.0, 1.50, 1.70, -0.15),
    (6890.0, 1.00, 1.20, -0.10),
    (6880.0, 0.60, 0.80, -0.07),
    (6870.0, 0.30, 0.40, -0.05),
)
ENTRY_CALLS = (
    (7100.0, 1.40, 1.60, 0.15),
    (7110.0, 0.90, 1.10, 0.10),
    (7120.0, 0.50, 0.70, 0.07),
    (7130.0, 0.20, 0.30, 0.05),
)
EXIT_PUTS = ((6890.0, 0.20, 0.30), (6880.0, 0.05, 0.15))
EXIT_CALLS = ((7110.0, 0.40, 0.50), (7120.0, 0.10, 0.20))

# One minute before each entry, the standard chain trades.
QUOTE_CLOCK = {"09:00": "08:59:00", "10:00": "09:59:00", "11:00": "10:59:00"}


# ── Synthetic tape ──────────────────────────────────────────────────────────


def trade(
    clock: str,
    kind: str,
    strike: float,
    bid: float,
    ask: float,
    *,
    delta: float = NAN,
    spot: float = SPOT,
    canceled: bool = False,
    dte0: bool = True,
    day: str = DAY,
) -> dict:
    return {
        "ct_ts": f"{day} {clock}",
        "is_0dte": dte0,
        "canceled": canceled,
        "option_type": kind,
        "strike": strike,
        "nbbo_bid": bid,
        "nbbo_ask": ask,
        "delta": delta,
        "underlying_price": spot,
    }


def spot_print(clock: str, spot: float) -> dict:
    """A later-expiry trade that carries only a spot: never a 0DTE quote."""
    return trade(clock, "call", 9000.0, 0.0, 0.0, spot=spot, dte0=False)


def chain(clock: str, kind: str, legs, **kw) -> list[dict]:
    """One trade per leg; a leg is (strike, bid, ask) or (strike, bid, ask, delta)."""
    rows = []
    for leg in legs:
        strike, bid, ask, *rest = leg
        rows.append(
            trade(clock, kind, strike, bid, ask, delta=rest[0] if rest else NAN, **kw)
        )
    return rows


def entry_chain(clock: str, *, puts=ENTRY_PUTS, calls=ENTRY_CALLS, **kw) -> list[dict]:
    return chain(clock, "put", puts, **kw) + chain(clock, "call", calls, **kw)


def exit_chain(
    clock: str = "14:29:00", *, puts=EXIT_PUTS, calls=EXIT_CALLS
) -> list[dict]:
    return chain(clock, "put", puts) + chain(clock, "call", calls)


def good_day(*, skip=(), puts=ENTRY_PUTS, calls=ENTRY_CALLS) -> list[dict]:
    """The standard chain before every entry (except those in `skip`) and the exit."""
    rows = []
    for entry, clock in QUOTE_CLOCK.items():
        if entry not in skip:
            rows += entry_chain(clock, puts=puts, calls=calls)
    return rows + exit_chain()


def tape(*groups) -> pd.DataFrame:
    """A day in the extract's dtypes, in time order (a stable sort)."""
    rows = []
    for group in groups:
        rows.extend([group] if isinstance(group, dict) else group)
    out = pd.DataFrame(rows, columns=list(simulate.QUOTE_COLUMNS))
    out["ct_ts"] = pd.to_datetime(out["ct_ts"], format="ISO8601").astype(
        "datetime64[us]"
    )
    for name in ("strike", "nbbo_bid", "nbbo_ask", "delta", "underlying_price"):
        out[name] = out[name].astype("float64")
    out["option_type"] = out["option_type"].astype("str")
    out["canceled"] = out["canceled"].astype(bool)
    out["is_0dte"] = out["is_0dte"].astype(bool)
    return out.sort_values("ct_ts", kind="stable", ignore_index=True)


def run_day(
    *groups, settle_s: float = SPOT, close_ct: str = "15:00", fire=None
) -> list[dict]:
    return simulate.simulate_day(
        DAY, tape(*groups), settle_s=settle_s, close_ct=close_ct, fire=fire
    )


def pick(
    rows: list[dict],
    entry: str = "09:00",
    structure: str = "put_spread",
    policy: str = "hold_1430",
) -> dict:
    found = [
        r
        for r in rows
        if (r["entry"], r["structure"], r["exit_policy"]) == (entry, structure, policy)
    ]
    assert len(found) == 1
    return found[0]


def first_entry(*extra, puts=ENTRY_PUTS, calls=ENTRY_CALLS, settle_s=SPOT):
    """Only the 09:00 entry gets a chain (at 08:59), plus the exit chain."""
    return run_day(
        entry_chain("08:59:00", puts=puts, calls=calls),
        exit_chain(),
        *extra,
        settle_s=settle_s,
    )


def without(legs, strike: float):
    return tuple(leg for leg in legs if leg[0] != strike)


# ── Entry fills ─────────────────────────────────────────────────────────────


def test_a_standard_day_has_one_row_per_entry_structure_and_policy():
    rows = run_day(good_day())
    keys = {(r["entry"], r["structure"], r["exit_policy"]) for r in rows}
    # hold_1430, settlement and stop_2x for each structure, plus h3_managed for
    # the put spread.
    assert len(rows) == len(keys) == 3 * (3 * 3 + 1)
    assert {r["date"] for r in rows} == {DAY}
    assert all(set(r) == set(simulate.TRADE_COLUMNS) for r in rows)


def test_mid_and_natural_credit_on_the_standard_chain():
    rows = run_day(good_day())
    put = pick(rows, "10:00", "put_spread")
    assert not put["skipped"]
    assert (put["put_short"], put["put_long"]) == (6890.0, 6880.0)
    assert put["put_short_delta"] == -0.10
    assert put["spot_entry"] == SPOT
    assert put["credit_mid"] == pytest.approx(0.40)
    assert put["credit_nat"] == pytest.approx(0.20)
    assert math.isnan(put["call_short"]) and math.isnan(put["call_long"])
    assert math.isnan(put["call_short_delta"])
    assert put["put_short_age_min"] == pytest.approx(1.0)
    assert put["put_long_age_min"] == pytest.approx(1.0)

    call = pick(rows, "10:00", "call_spread")
    assert (call["call_short"], call["call_long"]) == (7110.0, 7120.0)
    assert call["call_short_delta"] == 0.10
    assert call["credit_mid"] == pytest.approx(0.40)
    assert call["credit_nat"] == pytest.approx(0.20)
    assert math.isnan(call["put_short"])

    condor = pick(rows, "10:00", "condor")
    assert (condor["put_short"], condor["call_short"]) == (6890.0, 7110.0)
    assert condor["credit_mid"] == pytest.approx(0.80)
    assert condor["credit_nat"] == pytest.approx(0.40)


def test_a_trade_at_exactly_the_entry_minute_is_not_used():
    # 6890 (delta -0.10) and a higher spot print only at 09:00:00 exactly: the
    # 09:00 entry must not see them, so it takes 6880 (-0.07 beats -0.15).
    rows = first_entry(
        trade("09:00:00", "put", 6890.0, 1.00, 1.20, delta=-0.10),
        spot_print("09:00:00", 7005.0),
        puts=without(ENTRY_PUTS, 6890.0),
    )
    put = pick(rows)
    assert put["spot_entry"] == SPOT
    assert (put["put_short"], put["put_long"]) == (6880.0, 6870.0)


def test_no_spot_skips_every_structure_and_names_the_condor_side():
    rows = run_day(
        entry_chain("08:59:00", spot=NAN),
        spot_print("09:30:00", SPOT),
        exit_chain(),
    )
    for structure in ("put_spread", "call_spread"):
        row = pick(rows, "09:00", structure)
        assert row["skipped"] and row["skip_reason"] == "no_spot"
        assert math.isnan(row["spot_entry"])
    assert pick(rows, "09:00", "condor")["skip_reason"] == "put:no_spot"


def test_a_zero_spot_print_is_not_a_spot():
    rows = run_day(entry_chain("08:59:00", spot=0.0), exit_chain())
    assert pick(rows)["skip_reason"] == "no_spot"


def test_the_spot_is_the_last_print_before_the_entry():
    rows = first_entry(spot_print("08:59:30", 7001.0))
    assert pick(rows)["spot_entry"] == 7001.0


def test_quotes_come_from_0dte_non_canceled_trades_only():
    rows = first_entry(
        # A canceled 0/0 on the wing would make it unusable if it were read.
        trade("08:59:30", "put", 6880.0, 0.0, 0.0, delta=-0.07, canceled=True),
        # A later expiry at 6885 with delta -0.10 would tie 6890 and win as the
        # farther strike if it were read.
        trade("08:59:30", "put", 6885.0, 1.00, 1.20, delta=-0.10, dte0=False),
    )
    put = pick(rows)
    assert not put["skipped"]
    assert (put["put_short"], put["put_long"]) == (6890.0, 6880.0)


# ── Short-strike choice ─────────────────────────────────────────────────────


def test_delta_tie_goes_to_the_strike_farther_from_spot():
    # |-0.12 + 0.10| and |-0.08 + 0.10| are equal on paper but not in floats.
    puts = (
        (6900.0, 1.50, 1.70, -0.12),
        (6890.0, 1.00, 1.20, -0.08),
        (6880.0, 0.60, 0.80, -0.05),
    )
    calls = (
        (7100.0, 1.40, 1.60, 0.12),
        (7110.0, 0.90, 1.10, 0.08),
        (7120.0, 0.50, 0.70, 0.05),
    )
    rows = first_entry(puts=puts, calls=calls)
    assert pick(rows)["put_short"] == 6890.0
    assert pick(rows, structure="call_spread")["call_short"] == 7110.0


def test_equal_deltas_also_go_to_the_farther_strike():
    puts = (
        (6900.0, 1.50, 1.70, -0.10),
        (6890.0, 1.00, 1.20, -0.10),
        (6880.0, 0.60, 0.80, -0.05),
    )
    assert pick(first_entry(puts=puts))["put_short"] == 6890.0


def test_the_short_must_be_on_the_far_side_of_spot():
    # A put and a call at spot sit exactly on the target delta, but are not
    # candidates: the next best (-0.12 / +0.12) are.
    puts = (
        (6900.0, 1.50, 1.70, -0.15),
        (6890.0, 1.00, 1.20, -0.12),
        (6880.0, 0.60, 0.80, -0.07),
    )
    calls = (
        (7100.0, 1.40, 1.60, 0.15),
        (7110.0, 0.90, 1.10, 0.12),
        (7120.0, 0.50, 0.70, 0.07),
    )
    rows = first_entry(
        trade("08:59:30", "put", 7000.0, 30.0, 31.0, delta=-0.10),
        trade("08:59:30", "call", 7000.0, 30.0, 31.0, delta=0.10),
        puts=puts,
        calls=calls,
    )
    assert pick(rows)["put_short"] == 6890.0
    assert pick(rows, structure="call_spread")["call_short"] == 7110.0


def test_a_candidate_with_a_delta_over_5_minutes_old_is_dropped_and_counted():
    # 6890's last delta is at 08:53:00 (7 min old); its 08:59 trade has none.
    puts = (
        (6900.0, 1.50, 1.70, -0.15),
        (6890.0, 1.00, 1.20),
        (6880.0, 0.60, 0.80, -0.07),
        (6870.0, 0.30, 0.40, -0.05),
    )
    rows = first_entry(
        trade("08:53:00", "put", 6890.0, 1.00, 1.20, delta=-0.10), puts=puts
    )
    put = pick(rows)
    assert (put["put_short"], put["put_long"]) == (6880.0, 6870.0)
    assert put["put_old_delta_drops"] == 1
    assert put["call_old_delta_drops"] == 0


def test_the_summary_counts_each_entry_search_once():
    puts = (
        (6900.0, 1.50, 1.70, -0.15),
        (6890.0, 1.00, 1.20),
        (6880.0, 0.60, 0.80, -0.07),
        (6870.0, 0.30, 0.40, -0.05),
    )
    rows = first_entry(
        trade("08:53:00", "put", 6890.0, 1.00, 1.20, delta=-0.10), puts=puts
    )
    # Every structure's row carries the entry's count; the summary takes one.
    assert pick(rows, structure="condor")["put_old_delta_drops"] == 1
    lines = simulate.summary_lines(simulate.trades_frame(rows), [])
    assert "candidates dropped for a delta over 5 minutes old: put 1, call 0" in lines


def test_a_delta_exactly_5_minutes_old_still_counts():
    puts = (
        (6900.0, 1.50, 1.70, -0.15),
        (6890.0, 1.00, 1.20),
        (6880.0, 0.60, 0.80, -0.07),
    )
    rows = first_entry(
        trade("08:55:00", "put", 6890.0, 1.00, 1.20, delta=-0.10), puts=puts
    )
    put = pick(rows)
    assert put["put_short"] == 6890.0
    assert put["put_old_delta_drops"] == 0


def test_a_stale_or_unusable_short_is_not_a_candidate():
    stale = first_entry(
        trade("08:50:00", "put", 6890.0, 1.00, 1.20, delta=-0.10),
        puts=without(ENTRY_PUTS, 6890.0),
    )
    assert pick(stale)["put_short"] == 6880.0

    zero = ((6890.0, 0.0, 0.0, -0.10), (6880.0, 0.60, 0.80, -0.07))
    assert pick(first_entry(puts=zero))["put_short"] == 6880.0

    crossed = ((6890.0, 1.30, 1.20, -0.10), (6880.0, 0.60, 0.80, -0.07))
    assert pick(first_entry(puts=crossed))["put_short"] == 6880.0


def test_no_candidate_skips_as_no_short():
    rows = run_day(good_day(skip=("10:00",)))
    # At 10:00 every quote is from 08:59, an hour old.
    row = pick(rows, "10:00")
    assert row["skipped"] and row["skip_reason"] == "no_short"
    assert math.isnan(row["put_short"])
    assert math.isnan(row["credit_mid"])


def test_a_side_with_no_0dte_trade_at_all_skips_as_no_short():
    # Spot comes from a later expiry; only calls trade 0DTE before 09:00.
    rows = run_day(
        spot_print("08:58:00", SPOT),
        chain("08:59:00", "call", ENTRY_CALLS),
        exit_chain(),
    )
    assert pick(rows)["skip_reason"] == "no_short"
    assert not pick(rows, structure="call_spread")["skipped"]
    assert pick(rows, structure="condor")["skip_reason"] == "put:no_short"
    # No 0DTE trade at all before 09:00: an empty book.
    empty = run_day(spot_print("08:58:00", SPOT), exit_chain())
    assert pick(empty)["skip_reason"] == "no_short"


# ── Wings and skip reasons ──────────────────────────────────────────────────


def test_a_missing_wing_strike_skips_as_no_wing_quote():
    rows = first_entry(puts=without(ENTRY_PUTS, 6880.0))
    row = pick(rows)
    assert row["skipped"] and row["skip_reason"] == "no_wing_quote"
    assert (row["put_short"], row["put_long"]) == (6890.0, 6880.0)
    assert math.isnan(row["put_long_age_min"])
    assert row["pnl_net_mid"] == 0.0


def test_the_wing_is_exactly_10_points_out_not_the_next_strike():
    # 6875 trades but 6880 does not: no wing, not a 15-point spread.
    rows = first_entry(
        trade("08:59:00", "put", 6875.0, 0.50, 0.60, delta=-0.06),
        puts=without(ENTRY_PUTS, 6880.0),
    )
    assert pick(rows)["skip_reason"] == "no_wing_quote"


def test_a_stale_wing_skips_as_stale_leg():
    rows = first_entry(
        trade("08:54:59", "put", 6880.0, 0.60, 0.80, delta=-0.07),
        puts=without(ENTRY_PUTS, 6880.0),
    )
    row = pick(rows)
    assert row["skipped"] and row["skip_reason"] == "stale_leg"
    assert row["put_long_age_min"] > 5.0


def test_a_wing_exactly_5_minutes_old_is_not_stale():
    rows = first_entry(
        trade("08:55:00", "put", 6880.0, 0.60, 0.80, delta=-0.07),
        puts=without(ENTRY_PUTS, 6880.0),
    )
    row = pick(rows)
    assert not row["skipped"]
    assert row["put_long_age_min"] == pytest.approx(5.0)


@pytest.mark.parametrize(
    ("bid", "ask"),
    [(0.0, 0.0), (0.10, -0.05), (0.90, 0.80)],
    ids=["ask_zero", "ask_negative", "bid_above_ask"],
)
def test_an_unusable_wing_skips_as_unusable_quote(bid, ask):
    puts = (*without(ENTRY_PUTS, 6880.0), (6880.0, bid, ask, -0.07))
    row = pick(first_entry(puts=puts))
    assert row["skipped"] and row["skip_reason"] == "unusable_quote"


@pytest.mark.parametrize(
    ("bid", "ask"), [(1.00, 1.20), (1.10, 1.30)], ids=["zero", "negative"]
)
def test_a_zero_or_negative_mid_credit_skips_as_credit_le_0(bid, ask):
    puts = ((6890.0, 1.00, 1.20, -0.10), (6880.0, bid, ask, -0.07))
    row = pick(first_entry(puts=puts))
    assert row["skipped"] and row["skip_reason"] == "credit_le_0"
    assert row["credit_mid"] <= 0.0
    assert row["pnl_net_mid"] == 0.0 and row["fees"] == 0.0


def test_skip_reasons_take_the_first_match_in_order():
    def wing(clock: str, bid: float, ask: float) -> list[dict]:
        return first_entry(
            trade(clock, "put", 6880.0, bid, ask, delta=-0.07),
            puts=without(ENTRY_PUTS, 6880.0),
        )

    # Stale and unusable: stale_leg.
    assert pick(wing("08:50:00", 0.0, 0.0))["skip_reason"] == "stale_leg"
    # Stale with a negative credit: stale_leg.
    assert pick(wing("08:50:00", 1.50, 1.70))["skip_reason"] == "stale_leg"
    # Unusable (bid > ask) with a negative credit: unusable_quote.
    assert pick(wing("08:59:00", 1.50, 1.40))["skip_reason"] == "unusable_quote"
    # No spot, with a missing wing too: no_spot.
    rows = run_day(
        entry_chain("08:59:00", puts=without(ENTRY_PUTS, 6880.0), spot=NAN),
        exit_chain(),
    )
    assert pick(rows)["skip_reason"] == "no_spot"


def test_a_condor_skips_when_one_side_does_and_the_other_spread_still_trades():
    rows = first_entry(
        trade("08:50:00", "call", 7120.0, 0.50, 0.70, delta=0.07),
        calls=without(ENTRY_CALLS, 7120.0),
    )
    assert not pick(rows, structure="put_spread")["skipped"]
    assert pick(rows, structure="call_spread")["skip_reason"] == "stale_leg"
    condor = pick(rows, structure="condor")
    assert condor["skipped"] and condor["skip_reason"] == "call:stale_leg"
    assert condor["pnl_net_mid"] == 0.0
    condor_settle = pick(rows, structure="condor", policy="settlement")
    assert condor_settle["skip_reason"] == "call:stale_leg"


def test_a_condor_names_the_earlier_reason_and_on_a_tie_the_put_side():
    # Put wing stale, call wing missing: no_wing_quote comes first.
    rows = first_entry(
        trade("08:50:00", "put", 6880.0, 0.60, 0.80, delta=-0.07),
        puts=without(ENTRY_PUTS, 6880.0),
        calls=without(ENTRY_CALLS, 7120.0),
    )
    assert pick(rows, structure="condor")["skip_reason"] == "call:no_wing_quote"
    # Both wings missing: the put side is named.
    rows = first_entry(
        puts=without(ENTRY_PUTS, 6880.0), calls=without(ENTRY_CALLS, 7120.0)
    )
    assert pick(rows, structure="condor")["skip_reason"] == "put:no_wing_quote"


# ── The 14:30 exit ──────────────────────────────────────────────────────────


def test_the_1430_exit_prices_and_nets_the_standard_put_spread():
    row = pick(run_day(good_day()), "10:00")
    assert row["exit_time"] == "14:30"
    assert row["debit_mid"] == pytest.approx(0.15)
    assert row["debit_nat"] == pytest.approx(0.25)
    assert not row["clipped_mid"] and not row["clipped_nat"]
    assert row["exit_stale_legs"] == 0
    assert row["put_short_exit_age_min"] == pytest.approx(1.0)
    assert row["fees"] == pytest.approx(5.20)
    assert row["pnl_gross_mid"] == pytest.approx(25.0)
    assert row["pnl_net_mid"] == pytest.approx(19.80)
    assert row["pnl_gross_nat"] == pytest.approx(-5.0)
    assert row["pnl_net_nat"] == pytest.approx(-10.20)
    assert row["max_risk_mid"] == pytest.approx(960.0)
    assert row["max_risk_nat"] == pytest.approx(980.0)
    assert row["pnl_pct_risk_mid"] == pytest.approx(19.80 / 960.0 * 100)
    assert row["pnl_pct_risk_nat"] == pytest.approx(-10.20 / 980.0 * 100)


def test_a_stale_leg_at_1430_closes_on_its_latest_quote_and_is_counted():
    exit_puts = ((6890.0, 0.20, 0.30),)
    rows = run_day(
        entry_chain("08:59:00"),
        trade("14:00:00", "put", 6880.0, 0.05, 0.15),
        exit_chain(puts=exit_puts),
    )
    row = pick(rows)
    assert row["debit_mid"] == pytest.approx(0.15)
    assert row["exit_stale_legs"] == 1
    assert row["put_long_exit_age_min"] == pytest.approx(30.0)


def test_a_leg_with_no_later_trade_closes_on_its_entry_quote():
    # The wing never trades after 08:59: its entry quote (0.60/0.80) closes it.
    rows = run_day(entry_chain("08:59:00"), exit_chain(puts=((6890.0, 1.00, 1.10),)))
    row = pick(rows)
    assert row["debit_mid"] == pytest.approx(1.05 - 0.70)
    assert row["debit_nat"] == pytest.approx(1.10 - 0.60)
    assert row["exit_stale_legs"] == 1
    assert row["put_long_exit_age_min"] == pytest.approx(14 * 60 + 30 - (8 * 60 + 59))


def test_an_unusable_exit_quote_is_passed_over_for_the_last_usable_one():
    rows = run_day(
        entry_chain("08:59:00"),
        trade("14:00:00", "put", 6880.0, 0.05, 0.15),
        trade("14:20:00", "put", 6880.0, 0.0, 0.0),
        trade("14:25:00", "put", 6880.0, 0.20, 0.10),
        exit_chain(puts=((6890.0, 0.20, 0.30),)),
    )
    row = pick(rows)
    assert row["debit_mid"] == pytest.approx(0.25 - 0.10)
    assert row["debit_nat"] == pytest.approx(0.30 - 0.05)
    assert row["exit_stale_legs"] == 1
    assert row["put_long_exit_age_min"] == pytest.approx(30.0)


def test_a_quote_at_exactly_1430_is_not_used_for_the_exit():
    rows = run_day(
        entry_chain("08:59:00"),
        exit_chain(),
        trade("14:30:00", "put", 6890.0, 5.00, 5.20),
    )
    assert pick(rows)["debit_mid"] == pytest.approx(0.15)


def test_a_debit_above_the_width_is_clipped_to_10_under_both_pricings():
    exit_puts = ((6890.0, 15.0, 16.0), (6880.0, 3.0, 4.0))  # mid 12, natural 13
    rows = run_day(entry_chain("08:59:00"), exit_chain(puts=exit_puts))
    row = pick(rows)
    assert row["debit_mid"] == 10.0 and row["debit_nat"] == 10.0
    assert row["clipped_mid"] and row["clipped_nat"]
    assert row["pnl_net_mid"] == pytest.approx((0.40 - 10.0) * 100 - 5.20)
    assert row["pnl_net_mid"] == pytest.approx(-row["max_risk_mid"] - row["fees"])


def test_a_negative_debit_is_clipped_to_0():
    exit_puts = ((6890.0, 0.10, 0.20), (6880.0, 0.30, 0.40))  # mid -0.2, nat -0.1
    row = pick(run_day(entry_chain("08:59:00"), exit_chain(puts=exit_puts)))
    assert row["debit_mid"] == 0.0 and row["debit_nat"] == 0.0
    assert row["clipped_mid"] and row["clipped_nat"]


def test_a_condor_clips_each_side_and_then_its_total():
    # The put side clips to 10; with the call side's 0.30 / 0.40 the total is
    # 10.30 / 10.40, which clips to 10 again.
    exit_puts = ((6890.0, 15.0, 16.0), (6880.0, 3.0, 4.0))
    row = pick(
        run_day(entry_chain("08:59:00"), exit_chain(puts=exit_puts)),
        structure="condor",
    )
    assert row["debit_mid"] == 10.0 and row["debit_nat"] == 10.0
    assert row["clipped_mid"] and row["clipped_nat"]
    assert row["pnl_net_mid"] == pytest.approx(-row["max_risk_mid"] - row["fees"])


def test_a_condor_total_over_10_is_clipped_and_counted_with_no_side_clipped():
    # Put side 10.05 - 0.30 = 9.75 mid, 10.10 - 0.20 = 9.90 natural: no side clip.
    # With the call side's 0.30 / 0.40 the totals are 10.05 / 10.30.
    exit_puts = ((6890.0, 10.0, 10.1), (6880.0, 0.20, 0.40))
    rows = run_day(entry_chain("08:59:00"), exit_chain(puts=exit_puts))
    put = pick(rows)
    assert put["debit_mid"] == pytest.approx(9.75)
    assert put["debit_nat"] == pytest.approx(9.90)
    assert not put["clipped_mid"] and not put["clipped_nat"]
    condor = pick(rows, structure="condor")
    assert condor["debit_mid"] == 10.0 and condor["debit_nat"] == 10.0
    assert condor["clipped_mid"] and condor["clipped_nat"]
    assert condor["debit_mid_unaligned"] == 10.0


def test_condor_fees_are_4_contracts_each_way_and_settlement_has_no_exit_fee():
    rows = run_day(good_day())
    assert pick(rows, "10:00", "condor")["fees"] == pytest.approx(10.40)
    assert pick(rows, "10:00", "condor", "settlement")["fees"] == pytest.approx(5.20)
    assert pick(rows, "10:00", "put_spread")["fees"] == pytest.approx(5.20)
    assert pick(rows, "10:00", "call_spread", "settlement")["fees"] == pytest.approx(
        2.60
    )
    condor = pick(rows, "10:00", "condor")
    assert condor["debit_mid"] == pytest.approx(0.45)
    assert condor["pnl_net_mid"] == pytest.approx((0.80 - 0.45) * 100 - 10.40)
    assert condor["max_risk_mid"] == pytest.approx(1000.0 - 80.0)
    assert condor["max_risk_nat"] == pytest.approx(1000.0 - 40.0)


# ── Spot alignment ──────────────────────────────────────────────────────────


def raw_leg(bid: float, ask: float, delta_q: float, spot_q: float) -> pricing.Leg:
    return pricing.Leg(7000.0, bid, ask, 1.0, delta_q, spot_q)


def test_alignment_moves_bid_and_ask_by_the_same_amount():
    moved = pricing.align(raw_leg(0.90, 1.10, 0.40, 7000.0), 7002.5)
    assert moved.shift == pytest.approx(1.0) and moved.shifted
    assert moved.bid - 0.90 == pytest.approx(1.0)
    assert moved.ask - 1.10 == pytest.approx(1.0)
    assert moved.mid == pytest.approx(2.0)


def test_alignment_floors_each_side_at_0():
    moved = pricing.align(raw_leg(0.90, 1.10, -0.10, 7000.0), 7010.0)  # shift -1.0
    assert moved.shift == pytest.approx(-1.0)
    assert moved.bid == 0.0
    assert moved.ask == pytest.approx(0.10)


@pytest.mark.parametrize(
    ("delta_q", "spot_q", "spot"),
    [(NAN, 7000.0, 7010.0), (-0.10, NAN, 7010.0), (-0.10, 7000.0, NAN)],
    ids=["no_delta", "no_quote_spot", "no_minute_spot"],
)
def test_alignment_leaves_a_leg_unshifted_without_all_three_inputs(
    delta_q, spot_q, spot
):
    moved = pricing.align(raw_leg(0.90, 1.10, delta_q, spot_q), spot)
    assert not moved.shifted and moved.shift == 0.0
    assert (moved.bid, moved.ask) == (0.90, 1.10)


@pytest.mark.parametrize(
    ("bid", "ask"), [(NAN, 1.10), (0.90, NAN)], ids=["nan_bid", "nan_ask"]
)
def test_alignment_leaves_a_nan_quote_unshifted(bid, ask):
    # max(0.0, nan) is 0.0, so flooring a NaN side would turn it into a real 0.
    moved = pricing.align(raw_leg(bid, ask, -0.10, 7000.0), 7010.0)
    assert not moved.shifted and moved.shift == 0.0
    for got, raw in ((moved.bid, bid), (moved.ask, ask)):
        assert got == raw or (math.isnan(got) and math.isnan(raw))


@pytest.mark.parametrize(
    ("bid", "ask"), [(NAN, 0.80), (0.60, NAN)], ids=["nan_bid", "nan_ask"]
)
def test_a_nan_quoted_wing_on_a_skipped_row_keeps_nan_credits(bid, ask):
    # Floored, a NaN side would read as 0 and give a real credit. The mid credit
    # reads both of the wing's sides and stays NaN; the natural credit reads only
    # its ask, so a NaN bid leaves it at the raw 1.00 - 0.80.
    rows = first_entry(
        trade("08:59:00", "put", 6880.0, bid, ask, delta=-0.07),
        puts=without(ENTRY_PUTS, 6880.0),
    )
    row = pick(rows)
    assert row["skipped"] and row["skip_reason"] == "unusable_quote"
    assert math.isnan(row["credit_mid"])
    nat = row["credit_nat"]
    assert (math.isnan(nat) and math.isnan(ask)) or nat == pytest.approx(1.00 - ask)
    assert row["entry_unshifted_legs"] == 1


def test_a_deep_itm_exit_is_priced_at_one_spot():
    # The short last traded at 14:27 with spot 6858, the long at 14:29:30 with
    # spot 6850, and spot at 14:30 is 6850. Unaligned, the 8-point drift between
    # the two quotes takes about 8 points off the debit. The 14:30:00 print is
    # not before 14:30, so it is not the exit spot.
    rows = run_day(
        entry_chain("08:59:00"),
        trade("14:27:00", "put", 6890.0, 32.0, 32.4, delta=-0.98, spot=6858.0),
        trade("14:29:30", "put", 6880.0, 30.0, 30.4, delta=-0.97, spot=6850.0),
        exit_chain(puts=()),
        spot_print("14:29:50", 6850.0),
        spot_print("14:30:00", 6840.0),
    )
    row = pick(rows)
    # Short: 32.0 / 32.4 + 0.98 x 8 = 39.84 / 40.24; long unshifted at 30.0 / 30.4.
    assert row["debit_mid"] == pytest.approx(40.04 - 30.20)
    assert not row["clipped_mid"]
    assert row["debit_nat"] == 10.0 and row["clipped_nat"]  # 40.24 - 30.0, clipped
    assert row["debit_mid_unaligned"] == pytest.approx(32.20 - 30.20)
    assert row["credit_mid_unaligned"] == pytest.approx(0.40)
    assert row["pnl_net_mid"] == pytest.approx((0.40 - 9.84) * 100 - 5.20)
    assert row["pnl_net_mid_unaligned"] == pytest.approx((0.40 - 2.0) * 100 - 5.20)
    assert row["exit_large_shift_legs"] == 1
    assert row["exit_unshifted_legs"] == 0


def test_an_entry_credit_is_aligned_with_the_same_function():
    # Spot moves to 7010 after the 08:59 chain (quoted at 7000). The wing's raw
    # 0.00 / 0.05 shifts to 0 / 0 and still counts as usable.
    puts = (*without(ENTRY_PUTS, 6880.0), (6880.0, 0.00, 0.05, -0.07))
    rows = first_entry(spot_print("08:59:30", 7010.0), puts=puts)
    row = pick(rows)
    assert not row["skipped"]
    assert row["spot_entry"] == 7010.0
    short = pricing.align(pricing.Leg(6890.0, 1.00, 1.20, 1.0, -0.10, SPOT), 7010.0)
    wing = pricing.align(pricing.Leg(6880.0, 0.00, 0.05, 1.0, -0.07, SPOT), 7010.0)
    assert (wing.bid, wing.ask) == (0.0, 0.0)
    assert row["credit_mid"] == pytest.approx(short.mid - wing.mid)
    assert row["credit_mid"] == pytest.approx(0.10)
    assert row["credit_nat"] == pytest.approx(short.bid - wing.ask)
    assert row["credit_mid_unaligned"] == pytest.approx(1.10 - 0.025)
    assert row["entry_large_shift_legs"] == 2
    assert row["entry_unshifted_legs"] == 0


def test_a_raw_005_exit_ask_shifted_to_0_is_still_the_usable_exit_quote():
    # Spot at 14:30 is 7010; both put legs last quoted at 7000. The wing's 14:29
    # quote is 0.00 / 0.05 raw (usable) and 0 / 0 aligned; it is still the exit
    # quote, not the 14:00 one.
    rows = run_day(
        entry_chain("08:59:00"),
        trade("14:00:00", "put", 6880.0, 0.10, 0.20),
        exit_chain(puts=((6890.0, 0.20, 0.30), (6880.0, 0.00, 0.05))),
        spot_print("14:29:30", 7010.0),
    )
    row = pick(rows)
    assert row["put_long_exit_age_min"] == pytest.approx(1.0)
    assert row["debit_mid"] == 0.0 and row["debit_nat"] == 0.0
    assert not row["clipped_mid"]
    assert row["debit_mid_unaligned"] == pytest.approx(0.25 - 0.025)
    assert row["exit_large_shift_legs"] == 2


def test_a_quote_trade_with_no_delta_uses_the_contracts_last_delta_before_it():
    # The wing's quote trade (08:59:20) has no delta; its 08:57 trade has -0.07.
    # Spot is 6998 on that trade and 7000 at 09:00: shift -0.07 x 2 = -0.14.
    rows = first_entry(
        trade("08:57:00", "put", 6880.0, 0.60, 0.80, delta=-0.07),
        trade("08:59:20", "put", 6880.0, 0.60, 0.80, spot=6998.0),
        spot_print("08:59:40", SPOT),
        puts=without(ENTRY_PUTS, 6880.0),
    )
    row = pick(rows)
    assert row["credit_mid"] == pytest.approx(1.10 - 0.56)
    assert row["credit_nat"] == pytest.approx(1.00 - 0.66)
    assert row["entry_unshifted_legs"] == 0
    assert row["entry_large_shift_legs"] == 0  # |-0.14| is under 0.5


@pytest.mark.parametrize("own_spot", [NAN, 0.0], ids=["null", "zero"])
def test_a_quote_trade_with_no_spot_uses_the_last_spot_at_or_before_it(own_spot):
    # A print at the quote trade's own time (6998) counts as "at or before" it;
    # the earlier one (6996) does not win.
    rows = first_entry(
        spot_print("08:59:10", 6996.0),
        spot_print("08:59:20", 6998.0),
        trade("08:59:20", "put", 6880.0, 0.60, 0.80, delta=-0.07, spot=own_spot),
        spot_print("08:59:40", SPOT),
        puts=without(ENTRY_PUTS, 6880.0),
    )
    row = pick(rows)
    assert row["credit_mid"] == pytest.approx(1.10 - 0.56)
    assert row["entry_unshifted_legs"] == 0
    assert row["entry_large_shift_legs"] == 0


def test_a_shift_of_exactly_half_a_point_is_not_a_large_shift():
    # The wing quotes at spot 6998 with delta -0.25; spot is 7000 at 09:00, so
    # it shifts by exactly -0.25 x 2 = -0.5, which is not more than 0.5.
    rows = first_entry(
        trade("08:59:20", "put", 6880.0, 0.60, 0.80, delta=-0.25, spot=6998.0),
        spot_print("08:59:40", SPOT),
        puts=without(ENTRY_PUTS, 6880.0),
    )
    row = pick(rows)
    assert row["credit_mid"] == pytest.approx(1.10 - 0.20)
    assert row["entry_large_shift_legs"] == 0


def test_the_unaligned_debit_is_clipped_like_the_aligned_one():
    # The 14:29 wing quotes above the short (raw mid debit 0.15 - 0.25 = -0.10),
    # and nothing moves, so both debits clip to 0. The condor shows the side
    # clip: 0 + the call side's 0.30, not -0.10 + 0.30.
    rows = first_entry(
        trade("14:29:30", "put", 6890.0, 0.10, 0.20),
        trade("14:29:30", "put", 6880.0, 0.20, 0.30),
    )
    row = pick(rows)
    assert row["debit_mid"] == 0.0 and row["clipped_mid"]
    assert row["debit_mid_unaligned"] == 0.0
    assert row["pnl_net_mid_unaligned"] == pytest.approx(0.40 * 100 - 5.20)
    condor = pick(rows, structure="condor")
    assert condor["debit_mid"] == pytest.approx(0.30)
    assert condor["debit_mid_unaligned"] == pytest.approx(0.30)


def test_the_credit_le_0_skip_reads_the_aligned_credit():
    # Spot jumps to 7020 after the chain: both put legs align to 0 / 0, so the
    # aligned mid credit is 0 although the raw one is 0.40.
    row = pick(first_entry(spot_print("08:59:30", 7020.0)))
    assert row["skipped"] and row["skip_reason"] == "credit_le_0"
    assert row["credit_mid"] == 0.0


def test_a_leg_with_no_delta_at_all_is_not_shifted_and_is_counted():
    rows = first_entry(
        trade("08:59:20", "put", 6880.0, 0.60, 0.80, spot=6998.0),
        spot_print("08:59:40", SPOT),
        puts=without(ENTRY_PUTS, 6880.0),
    )
    row = pick(rows)
    assert not row["skipped"]
    assert row["credit_mid"] == pytest.approx(0.40)
    assert row["entry_unshifted_legs"] == 1
    # The exit chain carries no delta either, so the wing is unshifted at 14:30
    # too; the short falls back to its 08:59 delta and is shifted.
    assert row["exit_unshifted_legs"] == 1
    condor = pick(rows, structure="condor")
    assert condor["entry_unshifted_legs"] == 1
    assert condor["exit_unshifted_legs"] == 1


def test_legs_with_no_spot_at_or_before_their_quote_are_not_shifted():
    # The whole chain trades with no spot; the first spot print comes after it.
    rows = run_day(
        entry_chain("08:59:00", spot=NAN),
        spot_print("08:59:30", 7010.0),
        exit_chain(),
    )
    row = pick(rows)
    assert not row["skipped"]
    assert row["credit_mid"] == pytest.approx(0.40)
    assert row["entry_unshifted_legs"] == 2


def test_unaligned_columns_fill_only_traded_hold_rows():
    rows = run_day(good_day(skip=("10:00",)))
    traded = pick(rows, "09:00")
    assert traded["credit_mid_unaligned"] == pytest.approx(traded["credit_mid"])
    assert traded["debit_mid_unaligned"] == pytest.approx(traded["debit_mid"])
    assert traded["pnl_net_mid_unaligned"] == pytest.approx(traded["pnl_net_mid"])
    condor = pick(rows, "09:00", "condor")
    assert condor["credit_mid_unaligned"] == pytest.approx(0.80)
    assert condor["debit_mid_unaligned"] == pytest.approx(0.45)
    for row in (pick(rows, "09:00", policy="settlement"), pick(rows, "10:00")):
        for column in (
            "credit_mid_unaligned",
            "debit_mid_unaligned",
            "pnl_net_mid_unaligned",
        ):
            assert math.isnan(row[column])
    assert pick(rows, "09:00", policy="settlement")["exit_unshifted_legs"] == 0


# ── Settlement ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("settle_s", "put_value", "call_value"),
    [
        (7000.0, 0.0, 0.0),  # both out of the money
        (6850.0, 10.0, 0.0),  # put spread fully in the money
        (6885.0, 5.0, 0.0),  # split: between the put strikes
        (7115.0, 0.0, 5.0),  # split: between the call strikes
        (7200.0, 0.0, 10.0),  # call spread fully in the money
    ],
)
def test_settlement_pays_the_intrinsic_value(settle_s, put_value, call_value):
    rows = run_day(good_day(), settle_s=settle_s)
    put = pick(rows, "10:00", "put_spread", "settlement")
    call = pick(rows, "10:00", "call_spread", "settlement")
    condor = pick(rows, "10:00", "condor", "settlement")
    assert put["debit_mid"] == put["debit_nat"] == pytest.approx(put_value)
    assert call["debit_mid"] == pytest.approx(call_value)
    assert condor["debit_mid"] == pytest.approx(put_value + call_value)
    assert put["exit_time"] == "15:00"
    assert put["exit_stale_legs"] == 0
    assert not put["clipped_mid"]
    assert put["pnl_net_mid"] == pytest.approx((0.40 - put_value) * 100 - 2.60)
    assert put["pnl_net_nat"] == pytest.approx((0.20 - put_value) * 100 - 2.60)


def test_a_missing_settlement_spot_skips_only_the_settlement_rows():
    rows = run_day(good_day(), settle_s=NAN)
    settle = pick(rows, "10:00", "put_spread", "settlement")
    assert settle["skipped"] and settle["skip_reason"] == "no_settlement"
    assert settle["pnl_net_mid"] == 0.0
    assert not pick(rows, "10:00", "put_spread")["skipped"]


def test_settlement_rows_of_a_skipped_entry_keep_the_entry_reason():
    rows = run_day(good_day(skip=("10:00",)), settle_s=NAN)
    assert pick(rows, "10:00", "put_spread", "settlement")["skip_reason"] == "no_short"


# ── Day P&L and skipped rows ────────────────────────────────────────────────


def test_day_pnl_is_a_plain_sum_with_skipped_entries_at_0():
    rows = run_day(good_day(skip=("10:00",)))
    puts = [
        r
        for r in rows
        if (r["structure"], r["exit_policy"]) == ("put_spread", "hold_1430")
    ]
    skipped = [r for r in puts if r["skipped"]]
    assert [r["entry"] for r in skipped] == ["10:00"]
    for column in (
        "pnl_gross_mid",
        "pnl_net_mid",
        "pnl_gross_nat",
        "pnl_net_nat",
        "pnl_pct_risk_mid",
        "pnl_pct_risk_nat",
        "fees",
    ):
        assert skipped[0][column] == 0.0
    assert not skipped[0]["clipped_mid"] and skipped[0]["exit_stale_legs"] == 0
    assert math.isnan(skipped[0]["debit_mid"]) and math.isnan(
        skipped[0]["max_risk_mid"]
    )
    frame = simulate.trades_frame(rows)
    day_pnl = frame.groupby(["date", "structure", "exit_policy"])["pnl_net_mid"].sum()
    assert day_pnl[(DAY, "put_spread", "hold_1430")] == pytest.approx(2 * 19.80)


def test_a_credit_at_or_above_the_width_has_no_percent_of_risk():
    puts = ((6890.0, 12.0, 12.2, -0.10), (6880.0, 1.00, 1.20, -0.07))
    row = pick(first_entry(puts=puts), policy="settlement")
    assert row["credit_mid"] == pytest.approx(11.0)
    assert row["max_risk_mid"] == pytest.approx(-100.0)
    assert math.isnan(row["pnl_pct_risk_mid"])


# ── The run: files, days, summary ───────────────────────────────────────────


def manifest_row(day: str, status: str = "ok", reason: str = "") -> dict:
    return {
        "date": day,
        "etag": "e",
        "size_bytes": "1",
        "rows_read": "1",
        "rows": "1",
        "rows_0dte": "1",
        "status": status,
        "reason": reason,
    }


def write_inputs(
    data_dir, days: dict[str, list[dict]], *, extra_manifest=(), readings=None
) -> None:
    """Extracts, a manifest and day_features for `days` (date -> tape rows).

    `readings` maps a date to its `r_fires` and `i_known_at`; a day without one
    gets R False and no I break, so H3 does not fire.
    """
    (data_dir / "spxw").mkdir(parents=True)
    entries = {}
    features_rows = []
    for day, rows in days.items():
        extract.write_atomic(tape(rows), extract.extract_path(data_dir, day))
        entries[day] = manifest_row(day)
        early = day in extract.EARLY_CLOSE_CT
        reading = (readings or {}).get(day, {})
        features_rows.append(
            {
                "date": day,
                "early_close": early,
                "close_ct": "12:00" if early else "15:00",
                "settle_s": SPOT,
                "r_fires": reading.get("r_fires", False),
                "i_known_at": reading.get("i_known_at"),
            }
        )
    for row in extra_manifest:
        entries[row["date"]] = row
    extract.save_manifest(data_dir / "manifest.csv", entries)
    features = pd.DataFrame(features_rows).astype(
        {
            "date": "str",
            "early_close": bool,
            "close_ct": "str",
            "settle_s": "float64",
            "r_fires": "boolean",
            "i_known_at": "str",
        }
    )
    features.to_parquet(data_dir / "day_features.parquet", index=False)


def on_day(day: str, rows: list[dict]) -> list[dict]:
    return [{**r, "ct_ts": r["ct_ts"].replace(DAY, day)} for r in rows]


def test_run_writes_trades_and_skips_early_close_and_non_ok_days(tmp_path, capsys):
    clipped_exit = ((6890.0, 15.0, 16.0), (6880.0, 3.0, 4.0))
    days = {
        "2026-03-10": good_day(),
        "2026-03-11": on_day(
            "2026-03-11",
            entry_chain("08:59:00") + exit_chain(puts=clipped_exit),
        ),
        "2026-11-27": on_day("2026-11-27", good_day()),
    }
    write_inputs(
        tmp_path,
        days,
        extra_manifest=[manifest_row("2026-03-12", "malformed", "first trade 09:31")],
    )
    assert simulate.main(["run", "--data-dir", str(tmp_path)]) == 0

    trades = pd.read_parquet(tmp_path / "trades.parquet")
    assert sorted(trades["date"].unique()) == ["2026-03-10", "2026-03-11"]
    assert len(trades) == 2 * 30
    out = capsys.readouterr().out
    assert "2026-11-27 skipped: early close at 12:00 CT" in out
    assert "2026-03-12 skipped: manifest malformed (first trade 09:31)" in out
    assert "days: 2 simulated, 2 skipped (early_close 1, manifest_malformed 1)" in out
    assert "  put_spread 09:00: traded 2, skipped 0" in out
    assert "  put_spread 10:00: traded 1, skipped 1 (no_short 1)" in out
    assert "  condor 10:00: traded 1, skipped 1 (put:no_short 1)" in out
    assert "clipped closes at 14:30, mid / natural: put_spread 1 / 1" in out
    assert "exit_stale_legs at 14:30: put_spread 0, call_spread 0, condor 0" in out
    assert "candidates dropped for a delta over 5 minutes old: put 0, call 0" in out
    assert (
        "legs not shifted to the spot, entry / exit: put_spread 0 / 0, "
        "call_spread 0 / 0, condor 0 / 0"
    ) in out
    assert "legs shifted more than 0.5 pt, entry / exit: put_spread 0 / 0" in out
    # 3 x 19.80 on 03-10, and the clipped 09:00 put spread on 03-11 at -965.20.
    assert (
        "hold_1430 mid net total, aligned / unaligned: put_spread -905.80 / -905.80"
        in out
    )
    assert "  put 09:00: median 110.0, IQR 110.0-110.0 (n=2)" in out
    assert "  call 10:00: median 110.0, IQR 110.0-110.0 (n=1)" in out
    # The summary holds aggregates only: no per-day value after the day lines.
    summary = out[out.index("days: ") :]
    assert "2026-03-1" not in summary


def test_trades_parquet_round_trips_its_columns_and_dtypes(tmp_path):
    # The put spreads stop at 11:12 and H3 fires on I at 10:23, so the 3b string
    # and flag columns hold values as well as nulls.
    rows = good_day(skip=("10:00",)) + [
        trade("11:11:30", "put", 6890.0, 1.60, 1.80),
        trade("11:11:30", "put", 6880.0, 0.70, 0.90),
    ]
    reading = {"r_fires": False, "i_known_at": "10:23"}
    write_inputs(tmp_path, {DAY: rows}, readings={DAY: reading})
    assert simulate.main(["run", "--data-dir", str(tmp_path)]) == 0
    written = simulate.trades_frame(run_day(rows, fire=manage.Fire("10:23", "I")))
    read = pd.read_parquet(tmp_path / "trades.parquet")
    assert list(read.columns) == list(simulate.TRADE_COLUMNS)
    assert read.dtypes.to_dict() == written.dtypes.to_dict()
    assert read["skipped"].dtype == bool
    assert read["exit_stale_legs"].dtype == "int64"
    assert str(read["skip_reason"].dtype) == "str"
    assert read["skip_reason"].isna().sum() == int((~read["skipped"]).sum())
    for column in ("put_exit_time", "call_exit_time", "h3_fire_time", "h3_fire_reason"):
        assert str(read[column].dtype) == "str"
        assert read[column].notna().any() and read[column].isna().any()
    assert read["put_stopped"].dtype == bool and read["put_stopped"].any()
    assert read["call_stopped"].dtype == bool
    for column in (
        "marked_minutes",
        "unmarked_minutes",
        "mark_unshifted_legs",
        "clips_below_0_mid",
        "clips_above_10_mid",
        "clips_below_0_nat",
        "clips_above_10_nat",
    ):
        assert read[column].dtype == "int64"
    assert read["mae_mid"].dtype == "float64" and read["mae_mid"].notna().any()
    assert set(read["exit_policy"]) == {
        "hold_1430",
        "settlement",
        "stop_2x",
        "h3_managed",
    }
    pd.testing.assert_frame_equal(read, written)
    assert not (tmp_path / "trades.parquet.tmp").exists()


def test_run_without_a_manifest_fails_and_names_it(tmp_path, capsys):
    assert simulate.main(["run", "--data-dir", str(tmp_path)]) == 1
    assert "no manifest" in capsys.readouterr().out
    assert not (tmp_path / "trades.parquet").exists()


def test_run_without_day_features_fails_and_names_it(tmp_path, capsys):
    write_inputs(tmp_path, {DAY: good_day()})
    (tmp_path / "day_features.parquet").unlink()
    assert simulate.main(["run", "--data-dir", str(tmp_path)]) == 1
    assert "day_features.parquet" in capsys.readouterr().out
    assert not (tmp_path / "trades.parquet").exists()


def test_run_with_an_ok_day_missing_its_extract_or_readings_fails(tmp_path, capsys):
    write_inputs(tmp_path, {DAY: good_day()})
    extract.extract_path(tmp_path, DAY).unlink()
    assert simulate.main(["run", "--data-dir", str(tmp_path)]) == 1
    assert f"{DAY}: the manifest says ok but" in capsys.readouterr().out

    other = tmp_path / "other"
    other.mkdir()
    write_inputs(other, {DAY: good_day()})
    features = pd.read_parquet(other / "day_features.parquet")
    features.iloc[0:0].to_parquet(other / "day_features.parquet", index=False)
    assert simulate.main(["run", "--data-dir", str(other)]) == 1
    assert f"{DAY}: no row in day_features.parquet" in capsys.readouterr().out
    assert not (other / "trades.parquet").exists()


def test_run_with_no_day_to_simulate_fails(tmp_path, capsys):
    write_inputs(tmp_path, {"2026-11-27": on_day("2026-11-27", good_day())})
    assert simulate.main(["run", "--data-dir", str(tmp_path)]) == 1
    assert "no day to simulate" in capsys.readouterr().out


# ── The command line and the import graph, in a fresh interpreter ───────────

ML_DIR = Path(__file__).resolve().parents[1]


def run_child(*args: str) -> subprocess.CompletedProcess[str]:
    """Run a fresh interpreter from ml/, the way the CLI is run."""
    return subprocess.run(
        [sys.executable, *args],
        cwd=ML_DIR,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )


def test_the_cli_runs_under_python_m(tmp_path):
    # `python -m` runs simulate as __main__, not under its package name.
    write_inputs(tmp_path, {DAY: good_day()})
    done = run_child(
        "-m", "src.spread_regime.simulate", "run", "--data-dir", str(tmp_path)
    )
    assert done.returncode == 0, done.stdout + done.stderr
    assert len(pd.read_parquet(tmp_path / "trades.parquet")) == 30
    assert "mid net total, hold_1430 / stop_2x / h3_managed: " in done.stdout


def test_pricing_and_manage_never_import_simulate():
    # The import graph runs one way: simulate -> manage -> pricing.
    code = (
        "import sys\n"
        "def loaded():\n"
        "    return sorted(m for m in sys.modules if m.startswith('src.spread_regime.'))\n"
        "import src.spread_regime.pricing\n"
        "print(loaded())\n"
        "import src.spread_regime.manage\n"
        "print(loaded())\n"
    )
    done = run_child("-c", code)
    assert done.returncode == 0, done.stderr
    assert done.stdout.splitlines() == [
        "['src.spread_regime.pricing']",
        "['src.spread_regime.manage', 'src.spread_regime.pricing']",
    ]
