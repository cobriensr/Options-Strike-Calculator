"""Tests for night_window: the uw-stream side of the overnight hold window.

The window is 18:00 <= CT < 05:00 (America/Chicago, DST-aware), and the hourly
write slot is minute 3. api/_lib/futures-night.ts is the cron-side mirror.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import night_window
from night_window import now as real_now  # bound at collection, before conftest pins the clock

_REPO_ROOT = Path(__file__).resolve().parents[2]


def _utc(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def test_is_night_edges_cst():
    # December: CST, UTC-6. 18:00 CST is 00:00Z, 05:00 CST is 11:00Z.
    assert night_window.is_night(_utc("2026-12-08T23:59:59Z")) is False  # 17:59:59 CST
    assert night_window.is_night(_utc("2026-12-09T00:00:00Z")) is True  # 18:00 CST
    assert night_window.is_night(_utc("2026-12-09T10:59:00Z")) is True  # 04:59 CST
    assert night_window.is_night(_utc("2026-12-09T11:00:00Z")) is False  # 05:00 CST


def test_is_night_edges_cdt():
    # July: CDT, UTC-5. 18:00 CDT is 23:00Z, 05:00 CDT is 10:00Z.
    assert night_window.is_night(_utc("2026-07-08T22:59:00Z")) is False  # 17:59 CDT
    assert night_window.is_night(_utc("2026-07-08T23:00:00Z")) is True  # 18:00 CDT
    assert night_window.is_night(_utc("2026-07-09T09:59:00Z")) is True  # 04:59 CDT
    assert night_window.is_night(_utc("2026-07-09T10:00:00Z")) is False  # 05:00 CDT


def test_is_night_reads_the_ct_clock_whatever_zone_the_instant_carries():
    chicago = ZoneInfo("America/Chicago")
    assert night_window.is_night(datetime(2026, 9, 10, 1, 10, tzinfo=chicago)) is True
    assert night_window.is_night(datetime(2026, 9, 10, 10, 0, tzinfo=chicago)) is False


def test_next_slot_after():
    assert night_window.next_slot_after(_utc("2026-09-10T06:10:00Z")) == _utc(
        "2026-09-10T07:03:00Z"
    )
    assert night_window.next_slot_after(_utc("2026-09-10T07:02:59Z")) == _utc(
        "2026-09-10T07:03:00Z"
    )
    # Strictly after: a time that is the slot itself waits for the next one.
    assert night_window.next_slot_after(_utc("2026-09-10T07:03:00Z")) == _utc(
        "2026-09-10T08:03:00Z"
    )


def test_next_slot_after_crosses_midnight_and_answers_in_utc():
    slot = night_window.next_slot_after(_utc("2026-09-10T23:30:00Z"))
    assert slot == _utc("2026-09-11T00:03:00Z")
    assert slot.utcoffset() == timedelta(0)


def test_next_slot_after_takes_a_ct_instant():
    chicago = ZoneInfo("America/Chicago")
    slot = night_window.next_slot_after(datetime(2026, 9, 10, 1, 10, tzinfo=chicago))
    assert slot == _utc("2026-09-10T07:03:00Z")  # 02:03 CDT
    assert slot.utcoffset() == timedelta(0)


def test_fall_back_night_has_a_slot_each_utc_hour():
    # 2026-11-01: DST ends at 02:00 CDT, so 01:00-02:00 CT happens twice. Both
    # 01:03 CDT (06:03Z) and 01:03 CST (07:03Z) are night, and the slot after
    # 06:30Z is the second 01:03, one UTC hour on.
    assert night_window.next_slot_after(_utc("2026-11-01T06:30:00Z")) == _utc(
        "2026-11-01T07:03:00Z"
    )
    assert night_window.is_night(_utc("2026-11-01T06:03:00Z")) is True
    assert night_window.is_night(_utc("2026-11-01T07:03:00Z")) is True


def test_constants_match_the_cron_mirror():
    assert night_window.NIGHT_START_HOUR_CT == 18
    assert night_window.NIGHT_END_HOUR_CT == 5
    assert night_window.WRITE_MINUTE == 3

    # The start is the one value both sides must share (the cron's end, 05:05,
    # differs on purpose), so read it from the TS source rather than a copy here.
    source = (_REPO_ROOT / "api/_lib/futures-night.ts").read_text(encoding="utf-8")
    match = re.search(
        r"^(?:export\s+)?const\s+NIGHT_START_HOUR_CT\s*=\s*(\d+)\b", source, re.MULTILINE
    )
    assert match is not None, "NIGHT_START_HOUR_CT = <n> not found in api/_lib/futures-night.ts"
    assert int(match.group(1)) == night_window.NIGHT_START_HOUR_CT


def test_now_is_an_aware_utc_instant():
    stamp = real_now()
    assert stamp.utcoffset() == timedelta(0)
    assert abs(datetime.now(UTC) - stamp) < timedelta(seconds=5)


def test_the_suite_runs_in_day_mode_unless_a_test_overrides_it():
    # conftest.py pins night_window.now so no test depends on the wall clock.
    assert night_window.now() == datetime(2026, 9, 10, 15, 0, tzinfo=UTC)
    assert night_window.is_night(night_window.now()) is False
