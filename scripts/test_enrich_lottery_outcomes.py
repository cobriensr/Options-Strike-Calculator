"""Tests for the Python lottery exit policies.

The tape policies mirror api/__tests__/lottery-exit-policies.test.ts, so
the local enrichment cannot drift from the Vercel cron's logic without
breaking this suite. The flow-inversion tests have no TypeScript
counterpart: the Python pass is the only implementation. Run:

    ml/.venv/Scripts/pytest scripts/test_enrich_lottery_outcomes.py -q
"""

from __future__ import annotations

import math
import random
import re
import sys
from datetime import date as date_type, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import enrich_lottery_outcomes as enrich  # noqa: E402
from enrich_lottery_outcomes import (  # noqa: E402
    ExitSettings,
    Quotes,
    RolloverExit,
    cumulative_flow,
    eod_ct_for_trigger,
    exit_from_cumulative,
    is_live_fire,
    load_parquet_chain_index,
    minutes_to_peak,
    on_screen_at,
    peak_ceiling,
    realized_hard_stop_30m,
    realized_tier50_hold_eod,
    realized_trail_act30_trail10,
    rollover_minute,
    simulate_rollover_exit,
    usable_quotes,
)

ENTRY = 1.0


def minutes(n: int, step: float = 1.0) -> list[float]:
    return [i * step for i in range(n)]


def isclose(a: float, b: float) -> bool:
    return math.isclose(a, b, abs_tol=1e-6)


# ============================================================
# realized_trail_act30_trail10
# ============================================================


def test_trail_empty():
    assert realized_trail_act30_trail10([], 1) == 0


def test_trail_zero_entry():
    assert realized_trail_act30_trail10([1, 2, 3], 0) == 0
    assert realized_trail_act30_trail10([1, 2, 3], -1) == 0


def test_trail_never_activates():
    # Peak +25%, never activates → realized = last (+10%)
    r = realized_trail_act30_trail10([1.0, 1.25, 1.1], ENTRY)
    assert isclose(r, 10)


def test_trail_exits_on_10pp_drop():
    # Peak=50, drop threshold = 40, so 1.40 (≤ 40) is the exit.
    r = realized_trail_act30_trail10([1.0, 1.5, 1.4, 1.2], ENTRY)
    assert isclose(r, 40)


def test_trail_updates_running_peak():
    # +30 → +50 → +60 → +50 (peak-10 = 50, equal triggers exit) → 50
    r = realized_trail_act30_trail10(
        [1.0, 1.3, 1.5, 1.6, 1.5, 1.2], ENTRY
    )
    assert isclose(r, 50)


def test_trail_rides_to_last():
    # Activate at +30, climb to +60, end +55 (only -5pp drawdown).
    r = realized_trail_act30_trail10([1.0, 1.3, 1.6, 1.55], ENTRY)
    assert isclose(r, 55)


# ============================================================
# realized_hard_stop_30m
# ============================================================


def test_hard30_empty():
    assert realized_hard_stop_30m([], 1, []) == 0


def test_hard30_no_tick_in_window():
    # First offset is 31 min — outside the 30m stop.
    assert realized_hard_stop_30m([1.5, 1.6], 1, [31, 32]) == 0


def test_hard30_returns_last_in_window():
    # Window = 0..30; last_in = idx 2 (price 1.6).
    r = realized_hard_stop_30m(
        [1.0, 1.4, 1.6, 2.0], ENTRY, [0, 15, 30, 45]
    )
    assert isclose(r, 60)


def test_hard30_custom_stopmin():
    r = realized_hard_stop_30m(
        [1.0, 1.4, 1.6, 2.0], ENTRY, [0, 15, 30, 45], stop_min=60
    )
    assert isclose(r, 100)


def test_hard30_zero_entry():
    assert realized_hard_stop_30m([1, 2], 0, [0, 15]) == 0


# ============================================================
# realized_tier50_hold_eod
# ============================================================


def test_tier50_empty():
    assert realized_tier50_hold_eod([], 1) == 0


def test_tier50_threshold_never_hit():
    r = realized_tier50_hold_eod([1.0, 1.3, 1.1], ENTRY)
    assert isclose(r, 10)


def test_tier50_takes_tier1_then_holds():
    # Tier1 at +50% (price 1.5), tier2 at last (+100%) → avg 75
    r = realized_tier50_hold_eod([1.0, 1.5, 1.8, 2.0], ENTRY)
    assert isclose(r, 75)


def test_tier50_first_touch_wins():
    # Brief +60% then long fade → tier1=+60, tier2=-50 → avg 5
    r = realized_tier50_hold_eod([1.0, 1.6, 1.0, 0.5], ENTRY)
    assert isclose(r, 5)


def test_tier50_zero_entry():
    assert realized_tier50_hold_eod([1, 2], 0) == 0


# ============================================================
# peak_ceiling + minutes_to_peak
# ============================================================


def test_peak_empty():
    assert peak_ceiling([], 1) == 0


def test_peak_returns_max():
    assert isclose(peak_ceiling([1, 1.5, 1.2, 2.0, 1.5], ENTRY), 100)


def test_peak_zero_entry():
    assert peak_ceiling([1, 2], 0) == 0


def test_peak_ten_bagger_archetype():
    # A ten-bagger: $0.05 → $0.55 = +1000%
    assert isclose(peak_ceiling([0.05, 0.1, 0.55, 0.4], 0.05), 1000)


def test_minutes_to_peak_first_max():
    assert minutes_to_peak([1, 1.5, 1.2, 2.0, 1.5], minutes(5)) == 3


def test_minutes_to_peak_empty():
    assert minutes_to_peak([], []) == 0


# ============================================================
# eod_ct_for_trigger — DST handling
# ============================================================


def test_eod_cdt():
    # 10:00 CT on 2026-05-02 (CDT) → 20:00 UTC same day.
    trigger = datetime(2026, 5, 2, 15, 0, 0, tzinfo=timezone.utc)
    eod = eod_ct_for_trigger(trigger)
    assert eod.isoformat() == '2026-05-02T20:00:00+00:00'


def test_eod_cst():
    # 09:00 CT on 2026-01-15 (CST) → 21:00 UTC same day.
    trigger = datetime(2026, 1, 15, 15, 0, 0, tzinfo=timezone.utc)
    eod = eod_ct_for_trigger(trigger)
    assert eod.isoformat() == '2026-01-15T21:00:00+00:00'


# ============================================================
# The causal exit: simulate_rollover_exit and its parts
#
# Spec: docs/superpowers/specs/2026-12-09-lottery-exit-fix-design.md,
# "The new rule". Every test passes its ExitSettings explicitly.
# ============================================================

UTC = timezone.utc
CT = ZoneInfo('America/Chicago')
T = datetime(2026, 10, 20, 15, 0, tzinfo=UTC)  # 10:00 CT (CDT)
HALF_DAY = (2026, 11, 27)  # the Friday after Thanksgiving: closes at 12:00 CT


def ct(hour, minute, second=0, micro=0, day=(2026, 10, 20)) -> datetime:
    """A Central clock time as an aware UTC datetime."""
    return datetime(*day, hour, minute, second, micro, tzinfo=CT).astimezone(UTC)


def rows(*segments, start=T):
    """One flow row a minute from `start`; a segment is (value, minutes)."""
    out = []
    for value, count in segments:
        for _ in range(count):
            out.append((start + timedelta(minutes=len(out)), float(value)))
    return out


def quote(at, bid, ask=None, price=0.5):
    """One print: (at, bid, ask, price). The ask defaults to bid + 0.05."""
    return (at, bid, bid + 0.05 if ask is None else ask, price)


def chain(*quotes) -> pd.DataFrame:
    """A frame shaped like one value of load_parquet_chain_index."""
    at, bid, ask, price = zip(*quotes, strict=True) if quotes else ((), (), (), ())
    return pd.DataFrame({
        'executed_at': pd.to_datetime(list(at), utc=True),
        'option_chain_id': 'SPXW261020C07000000',
        'price': list(price),
        'canceled': False,
        'nbbo_bid': list(bid),
        'nbbo_ask': list(ask),
        'size': 1.0,
    })


def run_exit(flow, quotes, settings=ExitSettings(), inserted=T, entry=T, trigger=T,
             entry_price=1.0):
    return simulate_rollover_exit(
        usable_quotes(chain(*quotes)), flow, entry_price, trigger, entry,
        inserted, settings,
    )


# One quote a minute through the session, so a signal always finds a sale.
EVERY_MINUTE = [quote(T + timedelta(minutes=i), 1.0) for i in range(300)]

EXAMPLE = rows((50e3, 40), (-37.5e3, 8), (27.5e3, 120), (-50e3, 40))
DECLINE = rows((50e3, 40), (-37.5e3, 40))
SIGNAL = ct(10, 47)  # where DECLINE signals with the default settings


@pytest.mark.parametrize(('flow', 'settings', 'inserted', 'minute'), [
    (EXAMPLE, ExitSettings(), T, 47),  # the spec's example: 10:47, not 13:00
    (EXAMPLE, ExitSettings(), T + timedelta(minutes=29), 47),
    (DECLINE, ExitSettings(window_min=10), T, 52),
    (DECLINE, ExitSettings(persist_min=5), T, 49),
    (DECLINE, ExitSettings(drop_ratio=0.20), T, 51),
    (DECLINE, ExitSettings(grace_min=60), T, 60),
    (rows((-10, 20)), ExitSettings(), T, 7),  # flow that only falls
    (rows((-10, 20)), ExitSettings(trigger_is_peak=False), T, None),
    # A flat top: its last minute is the peak.
    (rows((10, 5), (0, 3), (-10, 20)), ExitSettings(), T, 15),
    (rows((10, 50)), ExitSettings(), T, None),  # flow that only climbs
    (rows((10, 3)), ExitSettings(), T, None),  # flow that stops after 3 minutes
    (DECLINE, ExitSettings(), T + timedelta(days=2), 47),  # a rebuilt fire ignores inserted_at
])
def test_signal_minute(flow, settings, inserted, minute):
    res = run_exit(flow, EVERY_MINUTE, settings, inserted=inserted)
    expected = None if minute is None else T + timedelta(minutes=minute)
    assert res.signal_ts == expected


def test_no_sale_before_the_alert_is_on_screen():
    flow = rows((50e3, 10), (-37.5e3, 8), (27.5e3, 120), (-50e3, 40))
    quotes = EVERY_MINUTE
    s = ExitSettings()
    assert run_exit(flow, quotes, s).signal_ts == T + timedelta(minutes=17)
    # On screen at 10:25 the first rollover is over; the second one is 145.
    late = run_exit(flow, quotes, s, inserted=T + timedelta(minutes=25))
    assert late.signal_ts == T + timedelta(minutes=145)
    # The signal waits for the end of the first whole minute after the alert.
    flow = rows((50e3, 10), (-37.5e3, 40))
    shown = T + timedelta(minutes=21, seconds=20)
    assert run_exit(flow, quotes, s, inserted=shown).signal_ts == T + timedelta(minutes=22)


def test_exit_settings_are_the_tested_ones():
    # The best of the 96 settings tried on the live fires of 2026-05-01 to
    # 2026-07-22 (the spec's study). This is the rule the nightly pass runs: a
    # change here rewrites past and future exits, so it has to be deliberate:
    # change this test with it.
    assert enrich.EXIT_SETTINGS == ExitSettings(
        window_min=5, persist_min=5, drop_ratio=0.3, grace_min=30, trigger_is_peak=True,
    )


def test_missing_minutes_count_as_zero():
    full = rows((10, 5), (0, 3), (-10, 20))
    holes = [row for row in full if row[1] != 0]
    assert len(holes) == len(full) - 3
    res = run_exit(holes, EVERY_MINUTE, ExitSettings())
    assert res.signal_ts == T + timedelta(minutes=15)


def test_minute0_is_the_first_whole_minute_after_the_trigger():
    flow = rows((100, 1), (1, 5))  # 10:00 holds 100, 10:01 to 10:05 hold 1
    minute0, cum = cumulative_flow(flow, T + timedelta(seconds=20))
    assert minute0 == T + timedelta(minutes=1)
    assert cum[:3].tolist() == [0.0, 1.0, 2.0]  # the 10:00 row is out
    minute0, cum = cumulative_flow(flow, T)
    assert minute0 == T
    assert cum[:3].tolist() == [0.0, 100.0, 101.0]  # exactly 10:00:00 keeps it


@pytest.mark.parametrize(('day', 'trigger_at', 'length'), [
    ((2026, 10, 20), (10, 0), 301),  # CDT: 10:00 to 15:00 is 300 minutes
    ((2026, 11, 2), (10, 0), 301),  # CST, the Monday after the clocks went back
    ((2026, 10, 20), (14, 58), 3),  # the rows stamped 14:58 and 14:59 only
])
def test_series_runs_through_the_1459_row(day, trigger_at, length):
    trigger = ct(*trigger_at, day=day)
    flow = [(trigger + timedelta(minutes=i), 1.0) for i in range(400)]
    _, cum = cumulative_flow(flow, trigger)
    assert len(cum) == length
    assert cum[-1] == length - 1  # one unit a minute; nothing from 15:00 on


def test_cumulative_flow_sums_a_minute_and_skips_other_days():
    trigger = ct(10, 0)
    flow = [
        (trigger - timedelta(minutes=1), 7.0),  # before the alert
        (trigger, 1.0),
        (trigger + timedelta(seconds=30), 2.0),  # the same minute: summed
        (trigger + timedelta(minutes=1), 4.0),
        (ct(15, 0), 99.0),  # the 15:00 row is past the session
    ]
    minute0, cum = cumulative_flow(flow, trigger)
    assert minute0 == trigger
    assert cum[:4].tolist() == [0.0, 3.0, 7.0, 7.0]
    assert cum[-1] == 7.0
    # A trigger given in Central time reads the same as one in UTC.
    assert cumulative_flow(flow, trigger.astimezone(CT))[1].tolist() == cum.tolist()


def test_fire_after_the_last_flow_minute():
    flow = [(ct(14, 58) + timedelta(minutes=i), 5.0) for i in range(3)]
    trigger = ct(14, 59, 30)
    minute0, cum = cumulative_flow(flow, trigger)
    assert minute0 == ct(15, 0)
    assert cum.tolist() == [0.0]
    quotes = [quote(ct(14, 59, 40), 1.20)]
    res = run_exit(flow, quotes, trigger=trigger, entry=ct(14, 59, 31), inserted=trigger)
    assert res.status == 'held_no_signal'
    assert res.pct == pytest.approx(20.0)
    # A fire after the close has no minute and no quote in the window; no raise.
    late = ct(15, 5)
    assert cumulative_flow(flow, late)[1].tolist() == [0.0]
    res = run_exit(flow, [quote(ct(15, 5, 2), 1.0)], trigger=late, entry=late, inserted=late)
    assert (res.pct, res.exit_ts, res.status) == (None, None, 'no_usable_quote')


def loop_rule(cum, s, first_minute):
    """The spec's table, one minute at a time."""
    for j in range(len(cum)):
        head = cum[: j + 1]
        top = max(head)
        k = max(i for i, v in enumerate(head) if v == top)  # the latest highest point
        sustained = all(
            q - s.window_min >= k and cum[q] < cum[q - s.window_min]
            for q in range(j - s.persist_min + 1, j + 1)
        )
        big_enough = top - cum[j] >= s.drop_ratio * (top - min(head))
        not_too_early = j >= s.grace_min
        counts = s.trigger_is_peak or top > 0
        on_screen = j >= first_minute
        if sustained and big_enough and not_too_early and counts and on_screen:
            return j
    return None


def test_vectorized_rule_matches_a_plain_loop():
    rng = random.Random(20261209)
    found = 0
    for _ in range(500):
        length = rng.randint(1, 120)
        steps = []
        while len(steps) < length:
            drift = rng.randint(-3, 3)
            steps += [drift + rng.randint(-1, 1) for _ in range(rng.randint(1, 30))]
        cum = np.concatenate(([0.0], np.cumsum(steps[:length], dtype=float)))
        s = ExitSettings(
            window_min=rng.choice([5, 10]),
            persist_min=rng.choice([3, 5]),
            drop_ratio=rng.choice([0.05, 0.10, 0.20, 0.30]),
            grace_min=rng.choice([0, 15, 30]),
            trigger_is_peak=rng.choice([True, False]),
        )
        first = rng.choice([0, 20])
        got = rollover_minute(cum, s, first)
        assert got == loop_rule(cum.tolist(), s, first), (cum.tolist(), s, first)
        found += got is not None
    assert 100 < found < 450  # the cases are not all signals, nor all misses


def test_rollover_minute_on_short_series():
    s = ExitSettings()
    assert rollover_minute(np.array([0.0]), s) is None
    assert rollover_minute(np.zeros(5), s) is None
    assert rollover_minute(np.array([0.0, -1, -2, -3, -4, -5, -6, -7]), s) == 7


def test_rollover_minute_first_minute_holds_the_signal_back():
    cum = np.array([0.0] + [-10.0 * i for i in range(1, 21)])
    s = ExitSettings()
    assert rollover_minute(cum, s) == 7
    assert rollover_minute(cum, s, first_minute=12) == 12


# --- when an alert was on screen ----------------------------------------


def test_live_fire_is_inserted_within_30_minutes():
    assert is_live_fire(T, T)
    assert is_live_fire(T, T + timedelta(minutes=30))
    assert not is_live_fire(T, T + timedelta(minutes=30, seconds=1))
    assert is_live_fire(T, T - timedelta(seconds=1))


def test_on_screen_at_is_the_later_of_entry_and_insert_for_a_live_fire():
    entry = T + timedelta(seconds=1)
    assert on_screen_at(T, entry, T + timedelta(seconds=43)) == T + timedelta(seconds=43)
    assert on_screen_at(T, entry, T) == entry  # inserted first: the entry is later
    rebuilt = T + timedelta(hours=9)
    assert on_screen_at(T, entry, rebuilt) == entry


def test_a_naive_datetime_is_refused():
    naive = T.replace(tzinfo=None)
    with pytest.raises(TypeError):
        cumulative_flow(rows((1, 5)), naive)
    with pytest.raises(TypeError):
        run_exit(rows((1, 5)), EVERY_MINUTE, entry=naive)


def test_pandas_timestamps_in_any_zone_read_like_datetimes():
    # The fire rows carry pd.Timestamp (FlowFire.trigger_time_ct); the result
    # still holds plain UTC datetimes.
    quotes = usable_quotes(chain(*EVERY_MINUTE))
    plain = simulate_rollover_exit(quotes, DECLINE, 1.0, T, T, T, ExitSettings())
    for zone in ('UTC', 'America/Chicago'):
        at = pd.Timestamp(T).tz_convert(zone)
        got = simulate_rollover_exit(quotes, DECLINE, 1.0, at, at, at, ExitSettings())
        assert got == plain
        assert type(got.exit_ts) is datetime and type(got.signal_ts) is datetime
    assert plain.signal_ts == SIGNAL


# --- usable quotes -------------------------------------------------------


def usable_bids(*quotes):
    return usable_quotes(chain(*quotes)).bid.tolist()


def test_zero_bid_is_missing_only_on_a_print_of_a_dime_or_more():
    assert usable_bids(
        quote(T, 0.0, 0.05, price=0.04),  # a real zero bid
        quote(T + timedelta(minutes=1), 0.0, 0.05, price=0.09),
        quote(T + timedelta(minutes=2), 0.0, 0.15, price=0.10),  # missing
        quote(T + timedelta(minutes=3), 0.0, 0.15, price=2.50),  # missing
    ) == [0.0, 0.0]


def test_bad_quotes_are_not_usable():
    bad = float('nan')
    inf = float('inf')
    good = quote(T, 1.0, 1.0)  # bid equal to ask is fine
    assert usable_bids(
        good,
        quote(T + timedelta(minutes=1), 2.0, 1.9),  # crossed
        quote(T + timedelta(minutes=2), 1.5, 0.0),  # no ask
        quote(T + timedelta(minutes=3), 1.5, -1.0),  # negative ask
        quote(T + timedelta(minutes=4), bad, 1.0),
        quote(T + timedelta(minutes=5), 1.0, bad),
        quote(T + timedelta(minutes=6), 1.0, inf),
        quote(T + timedelta(minutes=7), -0.5, 1.0),  # negative bid
        quote(T + timedelta(minutes=8), 0.0, 0.0, price=0.04),  # no ask at all
    ) == [1.0]


def test_usable_quotes_has_naive_utc_microseconds_in_time_order():
    out = usable_quotes(chain(
        quote(ct(10, 47, micro=7), 1.2),
        quote(ct(10, 30), 1.0),
    ))
    assert isinstance(out, Quotes)
    assert out.at.dtype == np.dtype('datetime64[us]')
    assert out.at.tolist() == [
        datetime(2026, 10, 20, 15, 30),
        datetime(2026, 10, 20, 15, 47, 0, 7),
    ]
    assert out.bid.tolist() == [1.0, 1.2]
    assert out.ask.dtype == np.float64


def test_a_naive_executed_at_is_read_as_utc():
    df = chain(quote(T, 1.0), quote(T + timedelta(minutes=1), 1.1))
    df['executed_at'] = df['executed_at'].dt.tz_localize(None)
    out = usable_quotes(df)
    assert out.at.tolist() == [datetime(2026, 10, 20, 15, 0), datetime(2026, 10, 20, 15, 1)]


@pytest.mark.parametrize('frame', [
    chain(),
    pd.DataFrame(columns=['executed_at', 'price', 'nbbo_bid', 'nbbo_ask']),  # object dtypes
], ids=['typed', 'untyped'])
def test_an_empty_chain_has_no_usable_quote(frame):
    empty = usable_quotes(frame)
    assert len(empty.at) == len(empty.bid) == len(empty.ask) == 0
    assert empty.at.dtype == np.dtype('datetime64[us]')
    res = simulate_rollover_exit(empty, rows((1, 5)), 1.0, T, T, T, ExitSettings())
    assert res.status == 'no_usable_quote'


# --- the price -----------------------------------------------------------


def check(res, pct, exit_ts, status, signal_ts=...):
    assert res.status == status
    if pct is None:
        assert res.pct is None
    else:
        assert res.pct == pytest.approx(pct)
    assert res.exit_ts == exit_ts
    if signal_ts is not ...:
        assert res.signal_ts == signal_ts


def test_sells_at_the_bid_of_the_first_quote_after_the_signal():
    quotes = [quote(ct(10, 46, 59), 2.00), quote(ct(10, 47), 1.50), quote(ct(10, 48), 3.00)]
    res = run_exit(DECLINE, quotes)
    check(res, 50.0, ct(10, 47), 'sold', SIGNAL)


def test_zero_bid_at_the_signal_waits():
    quotes = [
        quote(ct(10, 47), 0.0, 0.05, price=0.04),
        quote(ct(10, 49), 0.02, 0.05, price=0.04),
    ]
    check(run_exit(DECLINE, quotes), -98.0, ct(10, 49), 'sold')


def test_zero_bids_to_the_close_lose_everything():
    quotes = [quote(ct(10, 30), 1.80)]
    quotes += [
        quote(T + timedelta(minutes=m), 0.0, 0.05, price=0.04) for m in range(47, 300, 4)
    ]
    assert quotes[-1][0] == ct(14, 59)
    res = run_exit(DECLINE, quotes)
    check(res, -100.0, ct(14, 59), 'held_no_quote', SIGNAL)


def test_zero_bid_on_a_dime_print_is_missing():
    climbing = rows((10, 300))
    quotes = [quote(ct(14, 0), 0.30), quote(ct(14, 59), 0.0, 0.15, price=0.10)]
    check(run_exit(climbing, quotes), -70.0, ct(14, 0), 'held_no_signal', None)


def test_unusable_quotes_are_skipped():
    quotes = [
        quote(ct(10, 47), 2.00, 1.90),
        quote(ct(10, 48), 1.50, 0.0),
        quote(ct(10, 49), float('nan'), 1.0),
        quote(ct(10, 50), 1.20),
    ]
    check(run_exit(DECLINE, quotes), 20.0, ct(10, 50), 'sold')


def test_no_print_after_the_signal_is_held():
    res = run_exit(DECLINE, [quote(ct(10, 30), 1.80)])
    check(res, 80.0, ct(10, 30), 'held_no_quote', SIGNAL)


def test_the_close_is_inclusive():
    quotes = [quote(ct(15, 0, 0), 1.10), quote(ct(15, 0, 1), 9.00)]
    check(run_exit(rows((10, 300)), quotes), 10.0, ct(15, 0), 'held_no_signal')


def test_a_quote_at_exactly_the_entry_counts():
    # The entry print is the first quote the hold can use: the window opens at E.
    res = run_exit(rows((10, 300)), [quote(T, 1.30)])
    check(res, 30.0, T, 'held_no_signal', None)


def test_only_quotes_before_the_entry():
    res = run_exit(DECLINE, [quote(ct(9, 59), 1.00)])
    # The flow still signalled; only the price is missing.
    assert res == RolloverExit(None, None, 'no_usable_quote', SIGNAL)


def test_half_day():
    start = ct(10, 0, day=HALF_DAY)
    flow = rows((10, 120), start=start)  # 10:00 to 11:59, then the market is shut
    quotes = [quote(ct(10, 30, day=HALF_DAY), 1.20), quote(ct(11, 59, day=HALF_DAY), 1.40)]
    res = simulate_rollover_exit(
        usable_quotes(chain(*quotes)), flow, 1.0, start, start, start, ExitSettings(),
    )
    check(res, 40.0, ct(11, 59, day=HALF_DAY), 'held_no_signal', None)


def test_a_signal_never_comes_before_the_entry():
    # The flow signals at 10:47, but the entry (the quote the rule starts
    # from) is at 10:50 and on screen is stated earlier: it still waits.
    minute0, cum = cumulative_flow(DECLINE, T)
    quotes = usable_quotes(chain(quote(ct(10, 48), 5.0), quote(ct(10, 51), 1.30)))
    res = exit_from_cumulative(
        quotes, minute0, cum, 1.0, ct(10, 50), T, ct(15, 0), ExitSettings(),
    )
    check(res, 30.0, ct(10, 51), 'sold', ct(10, 50))


# --- causality -----------------------------------------------------------

GRID = {
    'window_min': [5, 10],
    'persist_min': [3, 5],
    'drop_ratio': [0.05, 0.10, 0.20, 0.30],
    'grace_min': [0, 15, 30],
    'trigger_is_peak': [True, False],
}


def random_flow(rng):
    length = rng.randint(5, 300)
    values = []
    while len(values) < length:
        drift = rng.randint(-4, 4) * 1000
        values += [drift + rng.randint(-1, 1) * 1000 for _ in range(rng.randint(1, 40))]
    return [(T + timedelta(minutes=i), float(v)) for i, v in enumerate(values[:length])]


def random_quotes(rng):
    stamps = sorted(
        T + timedelta(seconds=rng.randint(-300, 18300)) for _ in range(rng.randint(5, 60))
    )
    out = []
    for at in stamps:
        bid = rng.choice([0.0, 0.02, 0.5, 1.0, 1.5, 2.0, float('nan')])
        ask = bid + rng.choice([0.05, 0.0, -0.1, 0.3])
        out.append((at, bid, ask, rng.choice([0.04, 0.10, 0.5])))
    return out


def test_causality():
    rng = random.Random(20261210)
    signals = sold = 0
    for _ in range(200):
        flow, quotes = random_flow(rng), random_quotes(rng)
        s = ExitSettings(**{k: rng.choice(v) for k, v in GRID.items()})
        inserted = T + timedelta(minutes=rng.randint(0, 40))
        entry = T + timedelta(seconds=rng.randint(0, 90))
        res = run_exit(flow, quotes, s, inserted=inserted, entry=entry)
        if res.signal_ts is not None:
            signals += 1
            # Flow stamped at or after the signal is the future: change it all.
            rewritten = [
                (at, v) if at < res.signal_ts else (at, float(rng.randint(-9, 9) * 1000))
                for at, v in flow
            ]
            again = run_exit(rewritten, quotes, s, inserted=inserted, entry=entry)
            assert again.signal_ts == res.signal_ts
        if res.status == 'sold':
            sold += 1
            assert res.exit_ts >= res.signal_ts
            # Prints after the sale are the future too: drop them all.
            kept = [row for row in quotes if row[0] <= res.exit_ts]
            assert run_exit(flow, kept, s, inserted=inserted, entry=entry) == res
    assert signals > 50 and sold > 30  # the cases are not vacuous


# --- time units (review focus 1) -----------------------------------------

UNIT_QUOTES = [
    quote(ct(10, 46, 59, 999999), 2.00),
    quote(ct(10, 47, 0, 0), 1.50),
    quote(ct(10, 48), 3.00),
]


@pytest.mark.parametrize('how', ['us-utc', 'ns-utc', 'parquet-naive-us', 'parquet-naive-ns'])
def test_quotes_read_the_same_in_every_time_unit(how, tmp_path, monkeypatch):
    frame = chain(*UNIT_QUOTES)
    if how == 'us-utc':
        frame['executed_at'] = frame['executed_at'].astype('datetime64[us, UTC]')
    elif how == 'ns-utc':
        frame['executed_at'] = frame['executed_at'].astype('datetime64[ns, UTC]')
    else:
        unit = how.rsplit('-', 1)[1]
        naive = frame['executed_at'].dt.tz_convert('UTC').dt.tz_localize(None)
        frame['executed_at'] = naive.astype(f'datetime64[{unit}]')
        frame.to_parquet(tmp_path / '2026-10-20-trades.parquet')
        monkeypatch.setattr(enrich, 'PARQUET_DIR', tmp_path)
        monkeypatch.setattr(enrich, 'PARQUET_FILE_PATTERN', '{date}-trades.parquet')
        loaded = load_parquet_chain_index(
            '2026-10-20', {'SPXW261020C07000000'}, include_nbbo=True,
        )
        frame = loaded['SPXW261020C07000000']
    res = simulate_rollover_exit(
        usable_quotes(frame), DECLINE, 1.0, T, T, T, ExitSettings(),
    )
    assert res == RolloverExit(pytest.approx(50.0), ct(10, 47), 'sold', ct(10, 47))


# --- the refits learn from version 2 only ---------------------------------


class _RecordingCursor:
    def __init__(self, conn: '_RecordingConn') -> None:
        self.conn = conn

    def __enter__(self) -> '_RecordingCursor':
        return self

    def __exit__(self, *exc) -> bool:
        return False

    def execute(self, sql: str, params: tuple | None = None) -> None:
        self.conn.executed.append((sql, params))

    def fetchall(self) -> list:
        return []


class _RecordingConn:
    """Just the cursor surface refit_ticker_inversion_stats reads through: it
    records each statement and hands back no rows."""

    def __init__(self) -> None:
        self.executed: list[tuple[str, tuple | None]] = []

    def cursor(self) -> _RecordingCursor:
        return _RecordingCursor(self)


def test_the_ticker_refit_counts_only_values_of_the_current_rule():
    conn = _RecordingConn()

    enrich.refit_ticker_inversion_stats(conn)

    [(sql, params)] = conn.executed
    flat = ' '.join(sql.split())
    select, _, after_from = flat.partition(' FROM lottery_finder_fires ')
    filters = select.split('FILTER (')[1:]
    assert len(filters) == 4
    for one in filters:
        assert 'inversion_version = %s' in one
    # A WHERE clause would drop a ticker whose values are all the old rule's;
    # in a FILTER it stays in the result with zero counts.
    assert 'inversion_version' not in after_from
    assert flat.count('inversion_version') == 4
    # n_21d, w_21d, n_90d, w_90d: the version comes first in each FILTER.
    v, t = enrich.INVERSION_VERSION, enrich.INVERSION_WIN_THRESHOLD
    assert params == (v, v, t, v, v, t)


def test_the_inversion_version_is_the_same_in_all_three_files():
    # The refit in the TypeScript cron and the training population of the
    # weights refit each write the number the enrichment tags its values with.
    # They are three constants, not one, so a bump of one must fail here.
    repo = Path(__file__).resolve().parent.parent
    ts_text = (repo / 'api' / '_lib' / 'lottery-ticker-refit.ts').read_text(
        encoding='utf-8'
    )
    py_text = (repo / 'ml' / 'src' / 'lottery_scoring.py').read_text(
        encoding='utf-8'
    )
    in_ts = re.search(r'^export const INVERSION_VERSION = (\d+);', ts_text, re.M)
    in_ml = re.search(r'^INVERSION_VERSION = (\d+)', py_text, re.M)
    assert in_ts is not None, 'api/_lib/lottery-ticker-refit.ts lost its constant'
    assert in_ml is not None, 'ml/src/lottery_scoring.py lost its constant'
    assert int(in_ts.group(1)) == enrich.INVERSION_VERSION
    assert int(in_ml.group(1)) == enrich.INVERSION_VERSION


def test_the_first_new_rule_session_is_the_same_in_the_weights_training():
    # The weights refit trains on, and judges a shadow on, the fires dated from
    # this day on, so its 30-session creation gate counts only sessions the new
    # rule priced. Its copy of the date is a constant of its own, not an import,
    # so moving one without the other must fail here.
    repo = Path(__file__).resolve().parent.parent
    py_text = (repo / 'ml' / 'src' / 'lottery_scoring.py').read_text(
        encoding='utf-8'
    )
    in_ml = re.search(r'^NEW_RULE_FROM = ["\'](\d{4}-\d{2}-\d{2})["\']', py_text, re.M)
    assert in_ml is not None, (
        'ml/src/lottery_scoring.py lost its NEW_RULE_FROM = "YYYY-MM-DD" line'
    )
    assert in_ml.group(1) == enrich.NEW_RULE_FROM


# English month names, spelled out: strftime's names follow the platform locale
# and its no-padding day flag (%-d) exists on some platforms only.
_MONTH_NAMES = (
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
)


def test_the_tooltips_date_is_the_exit_rules_first_day():
    # The flow-inversion chip's tooltip tells the owner which alerts keep the old
    # rule's number: those before the first session the new rule prices. That
    # date is typed into the TypeScript text and is NEW_RULE_FROM here, two
    # copies, so moving one without the other must fail.
    first = date_type.fromisoformat(enrich.NEW_RULE_FROM)
    expected = f'{_MONTH_NAMES[first.month - 1]} {first.day}, {first.year}'
    repo = Path(__file__).resolve().parent.parent
    types_text = (repo / 'src' / 'components' / 'LotteryFinder' / 'types.ts').read_text(
        encoding='utf-8'
    )
    # The tooltip is the double-quoted string after the key (the label map's entry
    # for the same key is single-quoted), and it holds no double quote of its own.
    tooltip = re.search(r'realizedFlowInversionPct:\s*"([^"]*)"', types_text)
    assert tooltip is not None, (
        'src/components/LotteryFinder/types.ts lost the flow-inversion tooltip'
    )
    dated = re.search(
        r'Alerts before ([A-Z][a-z]+ \d{1,2}, \d{4}) keep the old rule', tooltip.group(1)
    )
    assert dated is not None, 'the tooltip no longer says which alerts keep the old rule'
    assert dated.group(1) == expected


if __name__ == '__main__':
    sys.exit(pytest.main([__file__, '-q']))
