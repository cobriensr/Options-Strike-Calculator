"""Tests for _cumvol_pricing: the ask entry and the trail-plus-stop exit.

Pure numpy, no I/O. Every array is a made-up chain-day: sorted `t_ms`
(int64 epoch ms), `price` and `ask` (float64, NaN for a null ask). Run:

    ml/.venv/Scripts/pytest scripts/test_cumvol_pricing.py -q
"""

from __future__ import annotations

import json
import sys
from dataclasses import asdict
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _cumvol_pricing import (  # noqa: E402
    ENTRY_WAIT_CAP_MS,
    KNOWN_AT_DELAY_MS,
    STOP_PCT,
    TRAIL_ARM_PCT,
    TRAIL_GIVEBACK_PTS,
    Priced,
    exit_return,
    path_end_ms,
    price_at_index,
    price_known_at,
)

NAN = float("nan")
INF = float("inf")
KNOWN = 100_000  # an arbitrary known-at time, epoch ms
END = 10_000_000  # an arbitrary path end, epoch ms


def _day(*rows: tuple[int, float, float]):
    """One chain-day's arrays from (t_ms, price, ask) rows."""
    return (
        np.array([r[0] for r in rows], dtype=np.int64),
        np.array([r[1] for r in rows], dtype=np.float64),
        np.array([r[2] for r in rows], dtype=np.float64),
    )


def _utc_ms(*args: int) -> int:
    return int(datetime(*args, tzinfo=timezone.utc).timestamp()) * 1000


def _assert_unpriced(res: Priced, status: str) -> None:
    """An unpriced fire carries its status and nothing else."""
    assert res == Priced(
        status=status,
        entry_idx=None,
        entry_ms=None,
        entry_ask=None,
        delay_ms=None,
        ret_pct=None,
        stopped=None,
        stopped_on_entry=None,
        peak_pct=None,
    )


# ── constants ────────────────────────────────────────────────────────────────


def test_constants_are_the_specs_values():
    assert (STOP_PCT, TRAIL_ARM_PCT, TRAIL_GIVEBACK_PTS) == (-30.0, 30.0, 10.0)
    assert (KNOWN_AT_DELAY_MS, ENTRY_WAIT_CAP_MS) == (5_000, 300_000)


# ── exit_return ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("prices", "entry_ask", "ret_pct", "exit_offset", "stopped", "peak_pct"),
    [
        pytest.param(
            [0.10],
            0.15,
            -100 / 3,
            0,
            True,
            -100 / 3,
            id="gap-through-stop-on-entry-print",
        ),
        pytest.param(
            [1.0, 1.2, 1.5, 1.39, 1.0], 1.0, 39.0, 3, False, 50.0, id="trail-exit"
        ),
        pytest.param(
            [1.0, 1.1, 1.05], 1.0, 5.0, 2, False, 10.0, id="neither-so-last-print"
        ),
        pytest.param(
            [1.0, 0.9, 0.7, 0.5], 1.0, -30.0, 2, True, 0.0, id="stop-never-armed"
        ),
        pytest.param(
            [1.0, 1.3, 0.6], 1.0, -40.0, 2, False, 30.0, id="armed-then-crash-is-trail"
        ),
    ],
)
def test_exit_return_table(prices, entry_ask, ret_pct, exit_offset, stopped, peak_pct):
    res = exit_return(np.array(prices), entry_ask)
    # Two rows sit on float edges ((0.7 - 1.0) / 1.0 * 100 is -30.000000000000004),
    # so the returns compare approximately; the rule's comparisons stay exact.
    assert res.ret_pct == pytest.approx(ret_pct)
    assert res.exit_offset == exit_offset
    assert res.stopped is stopped
    assert res.peak_pct == pytest.approx(peak_pct)


# With entry 10.0 these returns are exact floats (7 -> -30.0, 13 -> 30.0, 14 -> 40.0,
# 15 -> 50.0), so each test sits on the rule's own boundary.


def test_the_stop_is_inclusive_at_exactly_minus_30():
    res = exit_return(np.array([10.0, 7.0, 20.0]), 10.0)
    assert res.exit_offset == 1
    assert res.ret_pct == -30.0
    assert res.stopped is True


def test_the_trail_arms_at_exactly_plus_30():
    # Armed at +30.0: the fall to +19 exits on the trail. Not armed, the path
    # would run on to the stop at offset 3.
    res = exit_return(np.array([10.0, 13.0, 11.9, 5.0]), 10.0)
    assert res.exit_offset == 2
    assert res.stopped is False
    # Armed at +30.0, a crash through the stop is the trail's exit, not a stop.
    crash = exit_return(np.array([10.0, 13.0, 6.0]), 10.0)
    assert crash.exit_offset == 2
    assert crash.stopped is False


def test_the_trail_exits_at_exactly_ten_points_below_the_running_max():
    # Peak +50.0, then exactly +40.0: out on the trail. A stricter test would
    # run on to the stop at offset 3.
    res = exit_return(np.array([10.0, 15.0, 14.0, 5.0]), 10.0)
    assert res.exit_offset == 2
    assert res.ret_pct == 40.0
    assert res.stopped is False


def test_exit_return_gives_plain_python_values():
    res = exit_return(np.array([1.0, 1.5, 1.0]), 1.0)
    assert type(res.ret_pct) is float
    assert type(res.exit_offset) is int
    assert type(res.stopped) is bool
    assert type(res.peak_pct) is float


def test_exit_return_peak_covers_the_whole_path_not_just_up_to_the_exit():
    # Stopped at offset 1; the rebound after it still sets the peak.
    res = exit_return(np.array([1.0, 0.5, 3.0]), 1.0)
    assert res.exit_offset == 1
    assert res.stopped is True
    assert res.peak_pct == pytest.approx(200.0)


@pytest.mark.parametrize("entry_ask", [0.0, -1.0, NAN, INF])
def test_exit_return_refuses_an_unusable_entry_ask(entry_ask):
    with pytest.raises(ValueError):
        exit_return(np.array([1.0, 1.1]), entry_ask)


def test_exit_return_refuses_an_empty_path():
    with pytest.raises(ValueError):
        exit_return(np.array([], dtype=np.float64), 1.0)


# ── path_end_ms ──────────────────────────────────────────────────────────────


def test_path_end_on_a_half_day_is_still_1615():
    # Day after Thanksgiving: the cash market closes at 13:00 ET, the path
    # still runs to 16:15 ET (21:15 UTC in November).
    assert path_end_ms(date(2026, 11, 27)) == _utc_ms(2026, 11, 27, 21, 15)


def test_path_end_after_dst():
    # US clocks fall back on 2026-11-01.
    assert path_end_ms(date(2026, 11, 2)) == _utc_ms(2026, 11, 2, 21, 15)
    assert path_end_ms(date(2026, 10, 30)) == _utc_ms(2026, 10, 30, 20, 15)


# ── price_known_at ───────────────────────────────────────────────────────────


def test_known_at_waits_for_the_first_print_at_or_after():
    t, p, a = _day(
        (KNOWN - 1, 0.50, 0.50),
        (KNOWN, 1.00, 1.00),
        (KNOWN + 500, 1.10, 1.20),
    )
    # A print exactly at known_ms is taken, and the one just before is not.
    on = price_known_at(t, p, a, KNOWN, END)
    assert (on.status, on.entry_idx, on.entry_ms, on.entry_ask, on.delay_ms) == (
        "priced",
        1,
        KNOWN,
        1.00,
        0,
    )
    # With no print exactly at known_ms, the next one is.
    after = price_known_at(t, p, a, KNOWN + 1, END)
    assert (
        after.status,
        after.entry_idx,
        after.entry_ms,
        after.entry_ask,
        after.delay_ms,
    ) == (
        "priced",
        2,
        KNOWN + 500,
        1.20,
        499,
    )


def test_known_at_path_starts_at_the_entry_print():
    # The print before the entry (a crash to 0.01) is not on the path.
    t, p, a = _day(
        (KNOWN - 10, 0.01, 1.00),
        (KNOWN, 1.00, 1.00),
        (KNOWN + 1, 1.10, 1.00),
        (KNOWN + 2, 1.05, 1.00),
    )
    res = price_known_at(t, p, a, KNOWN, END)
    assert res.status == "priced"
    assert res.ret_pct == pytest.approx(5.0)
    assert res.peak_pct == pytest.approx(10.0)
    assert res.stopped is False
    assert res.stopped_on_entry is False


def test_known_at_prices_the_entry_prints_own_ask():
    # The entry's ask (1.00) sets the return; the later prints' asks do not.
    t, p, a = _day(
        (KNOWN, 1.00, 1.00), (KNOWN + 1, 1.50, 9.00), (KNOWN + 2, 1.50, 9.00)
    )
    res = price_known_at(t, p, a, KNOWN, END)
    assert res.entry_ask == 1.00
    assert res.peak_pct == pytest.approx(50.0)


def test_known_at_over_five_minutes_is_no_timely_entry():
    t, p, a = _day((KNOWN + 300_001, 1.0, 1.0))
    _assert_unpriced(price_known_at(t, p, a, KNOWN, END), "no_timely_entry")


def test_known_at_at_exactly_five_minutes_is_priced():
    t, p, a = _day((KNOWN + 300_000, 1.0, 1.0))
    res = price_known_at(t, p, a, KNOWN, END)
    assert res.status == "priced"
    assert res.delay_ms == 300_000


def test_no_print_after_known_is_no_print():
    t, p, a = _day((KNOWN - 2, 1.0, 1.0), (KNOWN - 1, 1.0, 1.0))
    _assert_unpriced(price_known_at(t, p, a, KNOWN, END), "no_print")


def test_known_at_on_an_empty_day_is_no_print():
    t, p, a = _day()
    _assert_unpriced(price_known_at(t, p, a, KNOWN, END), "no_print")


def test_entry_after_1615_is_no_print():
    known = END - 1_000
    t, p, a = _day((END + 1, 1.0, 1.0))
    _assert_unpriced(price_known_at(t, p, a, known, END), "no_print")


def test_entry_exactly_at_1615_is_priced():
    known = END - 1_000
    t, p, a = _day((END, 1.0, 1.0))
    assert price_known_at(t, p, a, known, END).status == "priced"


def test_a_late_entry_past_1615_is_no_timely_entry_first():
    # Over the wait cap AND past the path end: the wait-cap check comes first.
    known = END - 600_000
    t, p, a = _day((END + 1, 1.0, 1.0))
    _assert_unpriced(price_known_at(t, p, a, known, END), "no_timely_entry")


def test_a_bad_ask_past_1615_is_no_print_not_no_ask():
    known = END - 1_000
    t, p, a = _day((END + 1, 1.0, NAN))
    _assert_unpriced(price_known_at(t, p, a, known, END), "no_print")


@pytest.mark.parametrize(
    "bad_ask", [0.0, NAN, -0.5, INF], ids=["zero", "nan", "negative", "inf"]
)
def test_zero_or_nan_ask_is_no_ask(bad_ask):
    t, p, a = _day((KNOWN, 1.0, bad_ask), (KNOWN + 1, 1.5, 1.0))
    _assert_unpriced(price_known_at(t, p, a, KNOWN, END), "no_ask")


def test_path_stops_at_1615():
    # The print after the path end (a crash to 0.5) is ignored.
    t, p, a = _day(
        (END - 3, 1.00, 1.00),
        (END - 2, 1.10, 1.00),
        (END, 1.05, 1.00),
        (END + 1, 0.50, 1.00),
    )
    res = price_known_at(t, p, a, END - 3, END)
    assert res.ret_pct == pytest.approx(5.0)
    assert res.stopped is False
    assert res.peak_pct == pytest.approx(10.0)


def test_stopped_on_entry_when_the_entry_print_gaps_through_the_stop():
    # Ask 0.15, print at 0.10: -33%, stopped on the entry print itself.
    t, p, a = _day((KNOWN, 0.10, 0.15), (KNOWN + 1, 0.12, 0.15))
    res = price_known_at(t, p, a, KNOWN, END)
    assert res.status == "priced"
    assert res.ret_pct == pytest.approx(-100 / 3)
    assert res.stopped is True
    assert res.stopped_on_entry is True


def test_stopped_later_is_not_stopped_on_entry():
    t, p, a = _day((KNOWN, 0.15, 0.15), (KNOWN + 1, 0.10, 0.15))
    res = price_known_at(t, p, a, KNOWN, END)
    assert res.stopped is True
    assert res.stopped_on_entry is False


def test_known_at_result_values_are_plain_python():
    t, p, a = _day((KNOWN, 1.0, 1.0), (KNOWN + 1, 1.5, 1.0))
    res = price_known_at(t, p, a, KNOWN, END)
    assert type(res.entry_idx) is int
    assert type(res.entry_ms) is int
    assert type(res.entry_ask) is float
    assert type(res.delay_ms) is int
    assert type(res.ret_pct) is float
    assert type(res.stopped) is bool
    assert type(res.stopped_on_entry) is bool
    assert type(res.peak_pct) is float


# ── price_at_index ───────────────────────────────────────────────────────────


def test_detector_entry_prices_at_the_given_index_with_no_delay():
    t, p, a = _day(
        (KNOWN, 0.01, 1.00),
        (KNOWN + 1, 1.00, 2.00),
        (KNOWN + 2, 3.00, 2.00),
    )
    res = price_at_index(t, p, a, 1, END)
    assert res.status == "priced"
    assert (res.entry_idx, res.entry_ms, res.entry_ask) == (1, KNOWN + 1, 2.00)
    assert res.delay_ms is None
    # r = (1.00 - 2.00) / 2.00 = -50% on the entry print: stopped at once.
    assert res.stopped is True
    assert res.stopped_on_entry is True
    assert res.ret_pct == pytest.approx(-50.0)


def test_detector_entry_has_no_wait_cap():
    # The detector entry is the next print however late it is; only 16:15 ends it.
    t, p, a = _day((KNOWN, 1.0, 1.0), (KNOWN + 3_600_000, 1.2, 1.0))
    assert price_at_index(t, p, a, 1, END).status == "priced"


def test_detector_entry_index_past_the_last_print_is_no_print():
    t, p, a = _day((KNOWN, 1.0, 1.0))
    _assert_unpriced(price_at_index(t, p, a, 1, END), "no_print")


def test_detector_entry_after_1615_is_no_print():
    t, p, a = _day((END + 1, 1.0, 1.0))
    _assert_unpriced(price_at_index(t, p, a, 0, END), "no_print")


@pytest.mark.parametrize("bad_ask", [0.0, NAN, INF], ids=["zero", "nan", "inf"])
def test_detector_entry_with_zero_or_nan_ask_is_no_ask(bad_ask):
    t, p, a = _day((KNOWN, 1.0, bad_ask))
    _assert_unpriced(price_at_index(t, p, a, 0, END), "no_ask")


def test_detector_path_stops_at_1615():
    t, p, a = _day((END - 1, 1.00, 1.00), (END, 1.05, 1.00), (END + 1, 0.10, 1.00))
    res = price_at_index(t, p, a, 0, END)
    assert res.ret_pct == pytest.approx(5.0)
    assert res.stopped is False


def test_a_negative_index_is_refused_not_wrapped():
    # numpy would read t_ms[-1], the last print: a silent wrong entry.
    t, p, a = _day((KNOWN, 1.0, 1.0), (KNOWN + 1, 1.0, 1.0))
    with pytest.raises(ValueError):
        price_at_index(t, p, a, -1, END)


# ── plain Python results from numpy arguments ────────────────────────────────


def test_numpy_integer_arguments_still_give_plain_python_ints():
    # The replay hands in numpy integers (an index from a search, a time read
    # from an array). A numpy int left in a result makes json.dumps raise.
    t, p, a = _day((KNOWN, 1.0, 1.0), (KNOWN + 1, 0.5, 1.0))
    known = price_known_at(t, p, a, np.int64(KNOWN - 3), np.int64(END))
    detector = price_at_index(t, p, a, np.int64(0), np.int64(END))
    for res in (known, detector):
        assert res.status == "priced"
        assert type(res.entry_idx) is int
        assert type(res.entry_ms) is int
        json.dumps(asdict(res))
    assert type(known.delay_ms) is int
    assert known.delay_ms == 3
    assert detector.delay_ms is None
    stopped = exit_return(np.array([1.0, 0.5]), np.float64(1.0))
    assert type(stopped.exit_offset) is int
    json.dumps(asdict(stopped))


# ── several prints stamped the same millisecond ──────────────────────────────


def test_known_at_takes_the_first_of_several_prints_stamped_exactly_known_ms():
    t, p, a = _day(
        (KNOWN - 1, 0.50, 0.50),
        (KNOWN, 1.00, 1.00),
        (KNOWN, 1.20, 2.00),
        (KNOWN, 1.30, 3.00),
        (KNOWN + 1, 1.40, 4.00),
    )
    res = price_known_at(t, p, a, KNOWN, END)
    assert (res.status, res.entry_idx, res.entry_ask, res.delay_ms) == (
        "priced",
        1,
        1.00,
        0,
    )
    # The other prints at known_ms are on the path, not skipped.
    assert res.ret_pct == pytest.approx(40.0)


def test_every_print_stamped_exactly_the_path_end_is_on_the_path():
    # Both prints at END count: the second one (0.50) stops the fire.
    t, p, a = _day(
        (END - 5, 1.00, 1.00),
        (END, 1.10, 1.00),
        (END, 0.50, 1.00),
        (END + 1, 1.00, 1.00),
    )
    res = price_known_at(t, p, a, END - 5, END)
    assert res.ret_pct == pytest.approx(-50.0)
    assert res.stopped is True
    assert res.stopped_on_entry is False
    assert res.peak_pct == pytest.approx(10.0)


def test_entry_prints_sharing_the_path_end_stamp_are_all_on_the_path():
    # The first print at END is the entry, at its own ask; the second is on
    # the path after it.
    t, p, a = _day((END, 1.00, 1.00), (END, 0.50, 2.00))
    for res in (
        price_known_at(t, p, a, END - 1_000, END),
        price_at_index(t, p, a, 0, END),
    ):
        assert (res.status, res.entry_idx, res.entry_ask) == ("priced", 0, 1.00)
        assert res.ret_pct == pytest.approx(-50.0)
        assert res.stopped is True
        assert res.stopped_on_entry is False
