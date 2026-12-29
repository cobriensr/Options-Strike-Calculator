"""Tests for iv_watch: which IV channels have just gone quiet.

A channel is quiet when it has made no row for ``IV_SILENT_S`` (15 min), counted from the
latest of three times: the session's open, the process start and its last row. It is judged
only between the open and the close of a trading day, and alerts once per ET date.
``newly_silent`` reads no clock, so every test hands it both: the wall clock and the
monotonic one the row stamps are on. The trading day is Monday 2027-01-04; every time is
CT, so 08:30 is the open and 15:00 the close.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import date, datetime, timedelta

import pytest

from iv_watch import IV_SILENT_S, newly_silent, row_stamps
from state import ChannelMetrics
from tests.iv_support import TRADE_DAY, ct

_TERM = "iv_term_structure:SPX"
_TERM_W = "iv_term_structure:SPXW"
_INTERP = "interpolated_iv:SPX"

# The monotonic clock reads ``_MONO_AT_BOOT`` at 06:00 CT, when the process started.
_BOOTED_EARLY = ct(6, 0)
_MONO_AT_BOOT = 5_000.0


def _mono(instant: datetime) -> float:
    return _MONO_AT_BOOT + (instant - _BOOTED_EARLY).total_seconds()


def _silent(
    now: datetime,
    *,
    configured: tuple[str, ...] = (_TERM,),
    stamps: Mapping[str, float | None] | None = None,
    started_at: datetime = _BOOTED_EARLY,
    alerted: dict[str, date] | None = None,
) -> list[tuple[str, float]]:
    return newly_silent(
        configured,
        {} if stamps is None else stamps,
        now_utc=now,
        now_mono=_mono(now),
        started_at=started_at,
        alerted={} if alerted is None else alerted,
    )


def test_the_silence_limit_is_15_minutes():
    assert IV_SILENT_S == 900.0


def test_quiet_for_15_minutes_after_the_open_alerts_once():
    alerted: dict[str, date] = {}

    assert _silent(ct(8, 44), alerted=alerted) == []
    assert _silent(ct(8, 44, 59), alerted=alerted) == []
    assert alerted == {}

    assert _silent(ct(8, 45), alerted=alerted) == [(_TERM, 900.0)]
    assert alerted == {_TERM: TRADE_DAY}
    assert _silent(ct(8, 47), alerted=alerted) == []


def test_a_row_before_the_open_does_not_count_against_the_feed():
    # Rows are written from 08:00 CT: one then is not 35 minutes of silence at 08:45.
    stamps = {_TERM: _mono(ct(8, 10))}

    assert _silent(ct(8, 44), stamps=stamps) == []
    assert _silent(ct(8, 45), stamps=stamps) == [(_TERM, 900.0)]


def test_a_row_restarts_the_count():
    stamps = {_TERM: _mono(ct(10, 0))}

    assert _silent(ct(10, 14, 59), stamps=stamps) == []
    assert _silent(ct(10, 15), stamps=stamps) == [(_TERM, 900.0)]


def test_silence_counts_from_a_midday_boot():
    boot = ct(11, 0)

    assert _silent(ct(11, 14, 59), started_at=boot) == []
    assert _silent(ct(11, 15), started_at=boot) == [(_TERM, 900.0)]


@pytest.mark.parametrize(
    "now",
    [
        pytest.param(ct(8, 29, 59), id="before-the-open"),
        pytest.param(ct(15, 0), id="at-the-close"),
        pytest.param(ct(15, 30), id="after-the-close"),
        # 2027-11-26 closes early, 12:00 CT.
        pytest.param(ct(12, 0, day=date(2027, 11, 26)), id="early-close"),
        pytest.param(ct(14, 0, day=date(2027, 11, 26)), id="after-an-early-close"),
        pytest.param(ct(10, 0, day=date(2027, 1, 18)), id="holiday"),
        pytest.param(ct(10, 0, day=date(2027, 1, 9)), id="saturday"),
    ],
)
def test_no_alarm_before_the_open_after_an_early_close_or_on_a_holiday(now):
    alerted: dict[str, date] = {}

    # No row ever, and a process that has been up for a day.
    assert _silent(now, started_at=now - timedelta(days=1), alerted=alerted) == []
    assert alerted == {}


@pytest.mark.parametrize(
    "now",
    [
        pytest.param(ct(14, 59, 59), id="full-day"),
        pytest.param(ct(11, 59, 59, day=date(2027, 11, 26)), id="early-close-day"),
    ],
)
def test_the_last_second_of_a_session_is_still_judged(now):
    assert [channel for channel, _ in _silent(now, started_at=now - timedelta(days=1))] == [_TERM]


def test_frames_that_never_become_rows_still_alert():
    # A renamed field: frames keep arriving (``last_data_at``) and none makes a row.
    now = ct(10, 0)
    channels = {_TERM: ChannelMetrics(last_data_at=_mono(now), last_row_at=_mono(now) - 900.0)}

    assert _silent(now, stamps=row_stamps([_TERM], channels)) == [(_TERM, 900.0)]


def test_a_channel_with_no_entry_or_no_row_yet_has_no_stamp():
    channels = {_TERM: ChannelMetrics(subscribed=True)}

    assert row_stamps([_TERM, _INTERP], channels) == {_TERM: None, _INTERP: None}
    assert set(channels) == {_TERM}  # reading creates no entry


def test_unconfigured_channel_never_alerts():
    alerted: dict[str, date] = {}
    # SPXW has a stamp but is not configured; net_flow is configured but not an IV feed.
    stamps = {_TERM_W: _mono(ct(8, 0)), "net_flow:SPY": _mono(ct(8, 0))}

    silent = _silent(ct(8, 45), configured=("net_flow:SPY", _TERM), stamps=stamps, alerted=alerted)

    assert silent == [(_TERM, 900.0)]
    assert set(alerted) == {_TERM}
    assert _silent(ct(10, 0), configured=()) == []


def test_each_channel_alerts_on_its_own():
    alerted: dict[str, date] = {}
    configured = (_TERM, _INTERP)
    stamps = {_INTERP: _mono(ct(9, 0))}

    assert _silent(ct(8, 45), configured=configured, stamps=stamps, alerted=alerted) == [
        (_TERM, 900.0)
    ]
    assert _silent(ct(9, 15), configured=configured, stamps=stamps, alerted=alerted) == [
        (_INTERP, 900.0)
    ]
    assert alerted == {_TERM: TRADE_DAY, _INTERP: TRADE_DAY}


def test_a_new_session_can_alert_again():
    alerted: dict[str, date] = {}
    tuesday = date(2027, 1, 5)

    assert _silent(ct(8, 45), alerted=alerted) == [(_TERM, 900.0)]
    assert _silent(ct(8, 45, day=tuesday), alerted=alerted) == [(_TERM, 900.0)]
    assert _silent(ct(8, 47, day=tuesday), alerted=alerted) == []
    assert alerted == {_TERM: tuesday}
