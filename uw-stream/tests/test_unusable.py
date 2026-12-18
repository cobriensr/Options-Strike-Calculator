"""Unit tests for utils.unusable: the Sentry alert for a number no column can hold.

``nullable_decimal`` and ``nullable_int`` are ``to_decimal`` and ``to_int`` for a
nullable column: the same value, and the same None for what the column cannot hold,
plus one throttled Sentry error (``rate_limited_log.error``) when that None is for a
value that was sent. The handlers' own tests cover each handler's columns; these pin
the shared rule once. The ``sentry_alerts`` fixture (conftest.py) is the real throttle
on a fake clock with ``sentry_setup.capture_message`` recorded.
"""

from __future__ import annotations

from decimal import Decimal

import pytest

from conftest import INT32_MAX, NOT_AN_INT32_COLUMN_VALUE, NOT_ANY_NUMERIC_COLUMN_VALUE
from utils.unusable import nullable_decimal, nullable_int, report_nulled, was_sent


@pytest.mark.parametrize(
    "raw", [0, "0", 0.0, "abc", "NaN", False, [], {}, " ", "Infinity"], ids=repr
)
def test_a_value_that_is_not_absent_was_sent(raw):
    assert was_sent(raw) is True


@pytest.mark.parametrize("raw", [None, ""], ids=repr)
def test_none_and_the_empty_string_were_not_sent(raw):
    assert was_sent(raw) is False


class TestReportNulled:
    """The report itself, for a handler whose column has no precision for ``nullable_decimal``.

    ``ws_gex_strike_expiry``'s price and Greek columns are unconstrained NUMERIC, so
    ``to_decimal`` (which needs a precision and scale) does not parse them; that handler
    parses its own values and sends this report for a value it wrote as NULL.
    """

    def test_one_error_carries_the_scope_the_column_and_the_raw_value(self, sentry_alerts):
        report_nulled("gex_strike_expiry", "call_gamma_oi", "abc")

        assert len(sentry_alerts.events) == 1
        message, kwargs = sentry_alerts.events[0]
        assert message == "gex_strike_expiry value no column can hold, written as NULL"
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "gex_strike_expiry", "kind": "unusable_value_nulled"}
        assert kwargs["context"]["column"] == "call_gamma_oi"
        assert kwargs["context"]["raw"] == "abc"

    def test_the_raw_value_is_cut_to_200_characters(self, sentry_alerts):
        report_nulled("s", "price", "9" * 1000)

        assert sentry_alerts.events[0][1]["context"]["raw"] == "9" * 200

    def test_it_shares_the_window_of_nullable_decimal_for_the_same_scope(self, sentry_alerts):
        # One window per scope: whichever sends first names the column and value, and the
        # other, inside the same minute, sends nothing.
        nullable_decimal("s", "price", "Infinity", precision=12, scale=4)
        report_nulled("s", "call_gamma_oi", "abc")

        assert len(sentry_alerts.events) == 1
        assert sentry_alerts.events[0][1]["context"]["column"] == "price"


class TestNullableDecimal:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [("585.4231", Decimal("585.4231")), (12, Decimal("12")), ("0", Decimal("0"))],
        ids=repr,
    )
    def test_a_value_the_column_holds_comes_back_and_sends_nothing(
        self, sentry_alerts, raw, expected
    ):
        assert nullable_decimal("s", "price", raw, precision=12, scale=4) == expected
        assert sentry_alerts.events == []

    @pytest.mark.parametrize("raw", [None, ""], ids=repr)
    def test_an_absent_value_is_none_and_sends_nothing(self, sentry_alerts, raw):
        assert nullable_decimal("s", "price", raw, precision=12, scale=4) is None
        assert sentry_alerts.events == []

    @pytest.mark.parametrize(
        "raw", ["abc", True, [], "100000000", *NOT_ANY_NUMERIC_COLUMN_VALUE], ids=repr
    )
    def test_a_value_no_column_can_hold_is_none_and_sends_one_error(self, sentry_alerts, raw):
        assert nullable_decimal("s", "price", raw, precision=12, scale=4) is None

        assert len(sentry_alerts.events) == 1
        message, kwargs = sentry_alerts.events[0]
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "s", "kind": "unusable_value_nulled"}
        assert kwargs["context"]["scope"] == "s"
        assert kwargs["context"]["column"] == "price"
        assert kwargs["context"]["raw"] == str(raw)
        # The same text for every value, so Sentry files them as one issue per scope.
        assert message == "s value no column can hold, written as NULL"

    @pytest.mark.parametrize("raw", ["NaN", "sNaN", "-nan", float("nan")], ids=repr)
    def test_a_nan_is_none_and_sends_one_error(self, sentry_alerts, raw):
        # Postgres would store a NaN, but the owner decided on 2026-12-18 (open question
        # 6 of the spec) that it is not stored: it is NULL, and reported like any value
        # that was sent and cannot be used.
        assert nullable_decimal("s", "price", raw, precision=12, scale=4) is None

        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        context = sentry_alerts.events[0][1]["context"]
        assert context["column"] == "price"
        assert context["raw"] == str(raw)

    def test_the_raw_value_in_the_event_is_cut_to_200_characters(self, sentry_alerts):
        assert nullable_decimal("s", "price", "9" * 1000, precision=12, scale=4) is None

        assert sentry_alerts.events[0][1]["context"]["raw"] == "9" * 200

    def test_a_burst_sends_one_event_per_window_and_the_next_window_sends_another(
        self, sentry_alerts
    ):
        for _ in range(1000):
            nullable_decimal("s", "price", "Infinity", precision=12, scale=4)
        assert len(sentry_alerts.events) == 1

        sentry_alerts.advance(59.0)
        nullable_decimal("s", "price", "Infinity", precision=12, scale=4)
        assert len(sentry_alerts.events) == 1  # still the same window

        sentry_alerts.advance(2.0)
        nullable_decimal("s", "price", "Infinity", precision=12, scale=4)
        assert len(sentry_alerts.events) == 2

    def test_two_columns_of_one_scope_share_a_window_and_two_scopes_do_not(self, sentry_alerts):
        nullable_decimal("a", "price", "Infinity", precision=12, scale=4)
        nullable_decimal("a", "bid", "Infinity", precision=12, scale=4)  # same (scope, kind)
        nullable_decimal("b", "price", "Infinity", precision=12, scale=4)

        assert [kw["tags"]["component"] for _, kw in sentry_alerts.events] == ["a", "b"]
        assert sentry_alerts.events[0][1]["context"]["column"] == "price"  # the head's


class TestNullableInt:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [("800", 800), (1200, 1200), ("12.7", 12), (INT32_MAX, INT32_MAX)],
        ids=repr,
    )
    def test_a_value_the_column_holds_comes_back_and_sends_nothing(
        self, sentry_alerts, raw, expected
    ):
        assert nullable_int("s", "size", raw, bits=32) == expected
        assert sentry_alerts.events == []

    @pytest.mark.parametrize("raw", [None, ""], ids=repr)
    def test_an_absent_value_is_none_and_sends_nothing(self, sentry_alerts, raw):
        assert nullable_int("s", "size", raw, bits=32) is None
        assert sentry_alerts.events == []

    @pytest.mark.parametrize("raw", ["abc", True, "NaN", *NOT_AN_INT32_COLUMN_VALUE], ids=repr)
    def test_a_value_no_column_can_hold_is_none_and_sends_one_error(self, sentry_alerts, raw):
        assert nullable_int("s", "size", raw, bits=32) is None

        assert len(sentry_alerts.events) == 1
        _, kwargs = sentry_alerts.events[0]
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "s", "kind": "unusable_value_nulled"}
        assert kwargs["context"]["column"] == "size"
        assert kwargs["context"]["raw"] == str(raw)

    def test_the_width_is_the_columns(self, sentry_alerts):
        assert nullable_int("s", "volume", INT32_MAX + 1, bits=64) == INT32_MAX + 1
        assert sentry_alerts.events == []

        assert nullable_int("s", "volume", INT32_MAX + 1, bits=32) is None
        assert len(sentry_alerts.events) == 1

    def test_a_second_bad_value_inside_the_window_sends_no_second_event(self, sentry_alerts):
        nullable_int("s", "size", "abc", bits=32)
        nullable_int("s", "size", "Infinity", bits=32)

        assert len(sentry_alerts.events) == 1
