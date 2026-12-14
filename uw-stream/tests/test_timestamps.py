"""Unit tests for utils.timestamps.parse_timestamp's own contract.

Five handlers rest on it (futures_trades, futures_blocks, periscope,
flow_alerts, net_flow), and each tests its own reaction to a rejected stamp.
This file pins what the parser accepts and rejects, so a change to it shows up
here and not as a handler quietly dropping or keeping rows.

The wall clock is pinned through ``timestamps._now_ms`` (as the handler tests
do), so the future bound is exact and the run does not depend on the date.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal

import pytest

from utils import timestamps
from utils.timestamps import MAX_FUTURE_SKEW_MS, MIN_PLAUSIBLE_MS, parse_timestamp

# After the 2026-09-08 stamp used below, so that stamp is in the past.
_NOW_MS = 1_788_900_000_000

# 1788847011311 is the live futures_trades stamp the module docstring cites.
_SAMPLE_MS = 1_788_847_011_311
_SAMPLE = datetime(2026, 9, 8, 5, 56, 51, 311000, tzinfo=UTC)


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch):
    monkeypatch.setattr(timestamps, "_now_ms", lambda: _NOW_MS)


def _as_utc(ms: int) -> datetime:
    return datetime.fromtimestamp(ms // 1000, UTC).replace(microsecond=(ms % 1000) * 1000)


# The same instant in the three numeric forms the parser reads as epoch ms.
_FORMS = [
    pytest.param(lambda ms: ms, id="int"),
    pytest.param(str, id="digit-string"),
    pytest.param(float, id="float"),
]


class TestWindow:
    @pytest.mark.parametrize("form", _FORMS)
    def test_lower_bound_is_inclusive(self, form):
        assert MIN_PLAUSIBLE_MS == 946_684_800_000  # 2000-01-01T00:00:00Z
        assert parse_timestamp(form(MIN_PLAUSIBLE_MS)) == datetime(2000, 1, 1, tzinfo=UTC)

    @pytest.mark.parametrize("form", _FORMS)
    def test_one_ms_below_the_lower_bound_is_rejected(self, form):
        assert parse_timestamp(form(MIN_PLAUSIBLE_MS - 1)) is None

    @pytest.mark.parametrize("form", _FORMS)
    def test_upper_bound_is_now_plus_the_skew_and_inclusive(self, form):
        limit = _NOW_MS + MAX_FUTURE_SKEW_MS

        assert MAX_FUTURE_SKEW_MS == 5 * 60 * 1000
        assert parse_timestamp(form(limit)) == _as_utc(limit)

    @pytest.mark.parametrize("form", _FORMS)
    def test_one_ms_above_the_upper_bound_is_rejected(self, form):
        assert parse_timestamp(form(_NOW_MS + MAX_FUTURE_SKEW_MS + 1)) is None

    def test_iso_string_follows_the_same_window(self):
        assert parse_timestamp("2000-01-01T00:00:00+00:00") == datetime(2000, 1, 1, tzinfo=UTC)
        assert parse_timestamp("1999-12-31T23:59:59+00:00") is None
        # 2026-09-08 is before the pinned clock; the year 2100 is past its bound.
        assert parse_timestamp("2026-09-08T05:56:51.311+00:00") == _SAMPLE
        assert parse_timestamp("2100-01-01T00:00:00+00:00") is None

    @pytest.mark.parametrize("v", [0, -1, -(10**15), 10**15, 10**30])
    def test_far_out_integers_are_rejected_without_raising(self, v):
        assert parse_timestamp(v) is None


class TestAccepted:
    def test_offset_aware_iso_is_converted_to_utc(self):
        # 00:56:51.311 at -05:00 is 05:56:51.311Z.
        parsed = parse_timestamp("2026-09-08T00:56:51.311-05:00")

        assert parsed == _SAMPLE
        assert parsed.tzinfo is UTC
        assert parsed.utcoffset() == timedelta(0)

    def test_positive_offset_is_converted_to_utc(self):
        parsed = parse_timestamp("2026-09-08T11:26:51.311+05:30")

        assert parsed == _SAMPLE
        assert parsed.tzinfo is UTC

    def test_z_suffix_is_utc(self):
        assert parse_timestamp("2026-09-08T05:56:51.311Z") == _SAMPLE

    @pytest.mark.parametrize("v", [f" {_SAMPLE_MS}", f"{_SAMPLE_MS} ", f"\t{_SAMPLE_MS}\n"])
    def test_digit_string_with_surrounding_whitespace_is_accepted(self, v):
        assert parse_timestamp(v) == _SAMPLE

    def test_signed_digit_string_is_read_as_epoch_ms(self):
        assert parse_timestamp(f"+{_SAMPLE_MS}") == _SAMPLE

    @pytest.mark.parametrize("ms", [_SAMPLE_MS, _SAMPLE_MS - 310, _SAMPLE_MS + 688])
    def test_millisecond_precision_is_exact(self, ms):
        # .311, .001 and .999: integer arithmetic, no float rounding.
        parsed = parse_timestamp(ms)

        assert parsed.microsecond == (ms % 1000) * 1000
        assert parsed == _as_utc(ms)

    def test_sample_stamp_decodes_to_the_documented_instant(self):
        parsed = parse_timestamp(_SAMPLE_MS)

        assert parsed == _SAMPLE
        assert parsed.microsecond == 311000
        assert parsed.tzinfo is UTC

    def test_float_with_a_fractional_ms_is_truncated_not_rounded(self):
        assert parse_timestamp(_SAMPLE_MS + 0.9) == _SAMPLE


class TestRejected:
    @pytest.mark.parametrize(
        "v",
        [
            pytest.param(None, id="None"),
            pytest.param("", id="empty"),
            pytest.param("   ", id="blank"),
            pytest.param(True, id="True"),
            pytest.param(False, id="False"),
            pytest.param(Decimal(_SAMPLE_MS), id="Decimal"),
            pytest.param(float("nan"), id="nan"),
            pytest.param(float("inf"), id="inf"),
            pytest.param(float("-inf"), id="-inf"),
            pytest.param("NaN", id="NaN-string"),
            pytest.param("Infinity", id="Infinity-string"),
            pytest.param("-Infinity", id="-Infinity-string"),
            pytest.param(f"{_SAMPLE_MS}.5", id="fractional-string"),
            pytest.param("1.788847011311e12", id="exponent-string"),
            pytest.param("not-a-number", id="garbage"),
            pytest.param("2026-09-08T05:56:51.311", id="naive-iso"),
            pytest.param("2026-09-08", id="date-only-iso"),
            pytest.param(b"1788847011311", id="bytes"),
            pytest.param([_SAMPLE_MS], id="list"),
            pytest.param({"ms": _SAMPLE_MS}, id="dict"),
        ],
    )
    def test_rejected_without_raising(self, v):
        assert parse_timestamp(v) is None
