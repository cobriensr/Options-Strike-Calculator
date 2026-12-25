"""Unit tests for OffLitTradesHandler._transform.

Covers the filtering pyramid (symbol → session window → ext-hours →
contingent → numeric validity), the field-by-field tuple shape against
the dark_pool_prints schema, and the timezone-aware session check.

DB writes are not exercised here — those land via the soak window
described in
docs/superpowers/specs/uw-cron-to-websocket-migration-2026-05-02.md.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pytest

from conftest import (
    INT32_MAX,
    INT32_MIN,
    INT64_MAX,
    INT64_MIN,
    NOT_AN_INT32_COLUMN_VALUE,
    NOT_ANY_NUMERIC_COLUMN_VALUE,
    largest_in_numeric_column,
    past_the_numeric_column,
)
from handlers.off_lit_trades import (
    _COLUMNS,
    OffLitTradesHandler,
    _in_ct_session,
    _parse_date,
    _parse_iso,
)
from logger_setup import rate_limited_log
from state import state
from utils import timestamps
from utils.timestamps import MAX_FUTURE_SKEW_MS

_FIXTURE_PATH = Path(__file__).parent / "fixtures" / "off_lit_trades_sample.json"

_CT = ZoneInfo("America/Chicago")

# The wall clock the executed_at guard sees: 22:00Z on the fixture's day (after
# every stamp the cases below use), so the future bound is a fixed number and not
# today's date.
_NOW = datetime(2026, 4, 22, 22, 0, 0, tzinfo=UTC)
_NOW_MS = int(_NOW.timestamp() * 1000)


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch):
    monkeypatch.setattr(timestamps, "_now_ms", lambda: _NOW_MS)


@pytest.fixture
def payload() -> dict:
    with open(_FIXTURE_PATH) as f:
        return json.load(f)


@pytest.fixture
def handler() -> OffLitTradesHandler:
    return OffLitTradesHandler()


# ------------------------------------------------------------------
# Happy path — SPY print inside the session window
# ------------------------------------------------------------------


class TestTransform:
    def test_returns_tuple_with_correct_arity(self, handler, payload):
        row = handler._transform(payload)
        assert row is not None
        assert len(row) == len(_COLUMNS)

    def test_column_index_lookup(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["symbol"]] == "SPY"
        # 14:35 UTC = 09:35 CT on 2026-04-22 (still on CDT, UTC-5)
        assert row[idx["date"]] == date(2026, 4, 22)

    def test_executed_at_parsed_to_utc_aware_datetime(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        ts = row[idx["executed_at"]]
        assert isinstance(ts, datetime)
        assert ts.tzinfo is not None
        assert ts == datetime(2026, 4, 22, 14, 35, 0, tzinfo=UTC)

    def test_string_priced_fields_become_decimal(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["price"]] == Decimal("585.42")
        assert row[idx["nbbo_bid"]] == Decimal("585.40")
        assert row[idx["nbbo_ask"]] == Decimal("585.43")
        assert row[idx["avg30_volume"]] == Decimal("75000000.0")

    def test_premium_computed_at_ingest(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        # 585.42 * 1500 = 878130.00
        assert row[idx["premium"]] == Decimal("878130.00")

    def test_int_fields_parsed(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["size"]] == 1500
        assert row[idx["volume"]] == 45200000
        assert row[idx["nbbo_bid_quantity"]] == 800
        assert row[idx["nbbo_ask_quantity"]] == 1200

    def test_metadata_passthrough(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["sector"]] == "ETF"
        assert row[idx["issue_type"]] == "ETF"
        assert row[idx["type"]] == "off_lit"
        assert row[idx["trade_settlement"]] == "regular"

    def test_null_fields_preserved_as_none(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["trade_code"]] is None
        assert row[idx["ext_hour_sold_codes"]] is None
        assert row[idx["sale_cond_codes"]] is None
        assert row[idx["next_earnings_date"]] is None
        assert row[idx["marketcap"]] is None


# ------------------------------------------------------------------
# The columns the rows watch's empty-column check judges
# ------------------------------------------------------------------

# The spec's five never-empty columns (the 12-15 to 12-24 measurement): the quote and the
# day's volume, which UW fills on every print.
_WATCHED = ["volume", "nbbo_bid", "nbbo_ask", "nbbo_bid_quantity", "nbbo_ask_quantity"]


class TestWatchedColumns:
    """Each is named with its place in the row tuple, which ``_transform`` fixes, so a reorder
    of ``_COLUMNS`` or of the tuple that leaves a name pointing at another field fails here."""

    def test_the_dark_pool_watches_the_five_columns_the_spec_names(self):
        names = [name for name, _index in OffLitTradesHandler.watched_columns]

        assert names == _WATCHED

    def test_watched_columns_name_real_columns(self):
        for name, index in OffLitTradesHandler.watched_columns:
            assert _COLUMNS[index] == name

    def test_a_transformed_row_holds_each_watched_field_at_its_place(self, handler, payload):
        # A different value in every field, so two columns that swapped places would show.
        sent = {
            "volume": 111,
            "nbbo_bid": "1.5",
            "nbbo_ask": "2.5",
            "nbbo_bid_quantity": 33,
            "nbbo_ask_quantity": 44,
        }
        expected = {**sent, "nbbo_bid": Decimal("1.5"), "nbbo_ask": Decimal("2.5")}

        row = handler._transform({**payload, **sent})

        assert row is not None
        for name, index in OffLitTradesHandler.watched_columns:
            assert row[index] == expected[name], name

    def test_the_handler_keeps_a_fill_clock_for_each_watched_column_only(self, handler):
        assert list(handler.column_filled_at) == _WATCHED
        assert set(handler.column_filled_at.values()) == {None}


# ------------------------------------------------------------------
# Filter drops — every reason a payload should NOT become a row
# ------------------------------------------------------------------


class TestFilterDrops:
    def test_drops_off_symbol(self, handler, payload):
        payload["symbol"] = "AAPL"
        assert handler._transform(payload) is None

    def test_drops_unknown_symbol(self, handler, payload):
        payload["symbol"] = None
        assert handler._transform(payload) is None

    def test_keeps_qqq(self, handler, payload):
        payload["symbol"] = "QQQ"
        row = handler._transform(payload)
        assert row is not None
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["symbol"]] == "QQQ"

    def test_drops_premarket_print_outside_session(self, handler, payload):
        # 12:00 UTC = 07:00 CT on 2026-04-22 — before 08:30
        payload["executed_at"] = "2026-04-22T12:00:00Z"
        assert handler._transform(payload) is None

    def test_drops_postmarket_print_outside_session(self, handler, payload):
        # 21:00 UTC = 16:00 CT on 2026-04-22 — after 15:00
        payload["executed_at"] = "2026-04-22T21:00:00Z"
        assert handler._transform(payload) is None

    def test_keeps_print_at_session_open(self, handler, payload):
        # 13:30 UTC = 08:30 CT on 2026-04-22 — exactly at open (inclusive)
        payload["executed_at"] = "2026-04-22T13:30:00Z"
        assert handler._transform(payload) is not None

    def test_drops_print_at_session_close(self, handler, payload):
        # 20:00 UTC = 15:00 CT on 2026-04-22 — exactly at close (exclusive)
        payload["executed_at"] = "2026-04-22T20:00:00Z"
        assert handler._transform(payload) is None

    def test_drops_extended_hours_coded_print(self, handler, payload):
        payload["ext_hour_sold_codes"] = "extended_hours_trade"
        assert handler._transform(payload) is None

    def test_keeps_other_ext_hour_codes(self, handler, payload):
        # Non-canonical ext-hour codes are stored — only the exact
        # 'extended_hours_trade' value triggers the drop per memory rule.
        payload["ext_hour_sold_codes"] = "some_other_code"
        row = handler._transform(payload)
        assert row is not None
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["ext_hour_sold_codes"]] == "some_other_code"

    def test_drops_contingent_trade(self, handler, payload):
        payload["sale_cond_codes"] = "contingent_trade"
        assert handler._transform(payload) is None

    def test_drops_contingent_trade_within_compound_codes(self, handler, payload):
        # UW sometimes emits multi-code strings; the marker can appear
        # alongside other condition codes
        payload["sale_cond_codes"] = "regular,contingent_trade"
        assert handler._transform(payload) is None

    def test_drops_missing_executed_at(self, handler, payload):
        payload["executed_at"] = None
        assert handler._transform(payload) is None

    def test_drops_malformed_executed_at(self, handler, payload):
        payload["executed_at"] = "not-an-iso-string"
        assert handler._transform(payload) is None

    def test_drops_zero_price(self, handler, payload):
        payload["price"] = "0"
        assert handler._transform(payload) is None

    def test_drops_zero_size(self, handler, payload):
        payload["size"] = 0
        assert handler._transform(payload) is None

    def test_drops_missing_price(self, handler, payload):
        payload["price"] = None
        assert handler._transform(payload) is None


# ------------------------------------------------------------------
# Integer columns: size, nbbo_bid_quantity and nbbo_ask_quantity are INTEGER,
# volume is BIGINT. Each is bounded to its own column at _transform.
# ------------------------------------------------------------------


class TestIntegerColumns:
    @pytest.mark.parametrize("bad", NOT_AN_INT32_COLUMN_VALUE, ids=repr)
    def test_a_size_the_column_cannot_hold_rejects_the_print(self, handler, payload, bad):
        # size is INTEGER NOT NULL, so it rejects through unusable_price_or_size (an
        # error that reaches Sentry), as an unparseable one does, rather than raising or
        # failing the bind.
        payload["size"] = bad

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []
        # The log carries the raw size, which is what shows the value (cut to 200
        # characters, like the other raw values in the rejection logs).
        assert mock_log.error.call_args.kwargs["extra"]["size"] == str(bad)[:200]

    def test_the_largest_int32_size_is_kept(self, handler, payload):
        payload["size"] = INT32_MAX
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx["size"]] == INT32_MAX
        assert row[idx["premium"]] == Decimal("585.42") * INT32_MAX

    @pytest.mark.parametrize("field", ["nbbo_bid_quantity", "nbbo_ask_quantity"])
    @pytest.mark.parametrize("bad", NOT_AN_INT32_COLUMN_VALUE, ids=repr)
    def test_a_quote_size_the_column_cannot_hold_is_written_as_null(
        self, handler, payload, field, bad
    ):
        # Both are nullable INTEGER: NULL, no log line, the rest of the row intact.
        payload[field] = bad
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            row = handler._transform(payload)

        assert row is not None
        assert row[idx[field]] is None
        assert row[idx["size"]] == 1500
        assert mock_log.warning.call_count == 0

    @pytest.mark.parametrize("field", ["nbbo_bid_quantity", "nbbo_ask_quantity"])
    @pytest.mark.parametrize("edge", [INT32_MAX, INT32_MIN])
    def test_a_quote_size_at_an_int32_edge_is_kept(self, handler, payload, field, edge):
        payload[field] = edge
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx[field]] == edge

    @pytest.mark.parametrize(
        "bad",
        ["Infinity", "-Infinity", float("inf"), INT64_MAX + 1, str(INT64_MIN - 1), "1e30"],
        ids=repr,
    )
    def test_a_volume_the_bigint_column_cannot_hold_is_written_as_null(self, handler, payload, bad):
        payload["volume"] = bad
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            row = handler._transform(payload)

        assert row is not None
        assert row[idx["volume"]] is None
        assert mock_log.warning.call_count == 0

    @pytest.mark.parametrize("kept", [INT32_MAX + 1, INT64_MAX, INT64_MIN, "5000000000"])
    def test_a_volume_past_int32_is_kept_because_the_column_is_bigint(self, handler, payload, kept):
        payload["volume"] = kept
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx["volume"]] == int(kept)

    def test_an_infinity_does_not_reach_the_exception_report(self, handler, payload):
        payload["size"] = "Infinity"

        with patch("sentry_setup.capture_exception") as capture:
            handler._add_row(payload)

        capture.assert_not_called()
        assert handler._batch == []


# ------------------------------------------------------------------
# Decimal columns: price is NUMERIC(12, 4) NOT NULL, premium (price * size) is
# NUMERIC(18, 2) NOT NULL, and nbbo_bid, nbbo_ask, avg30_volume and marketcap are
# nullable. Precision and scale are migration #116's.
# ------------------------------------------------------------------

_NULLABLE_DECIMAL_TYPES = {
    "nbbo_bid": (12, 4),
    "nbbo_ask": (12, 4),
    "avg30_volume": (18, 2),
    "marketcap": (20, 2),
}
_NULLABLE_DECIMALS = list(_NULLABLE_DECIMAL_TYPES)
_BAD_PRICES = [*NOT_ANY_NUMERIC_COLUMN_VALUE, *past_the_numeric_column(12, 4)]
# Every (column, bad value) pair for the nullable columns, each past its own column.
_BAD_NULLABLE_DECIMALS = [
    (column, bad)
    for column, (precision, scale) in _NULLABLE_DECIMAL_TYPES.items()
    for bad in [*NOT_ANY_NUMERIC_COLUMN_VALUE, *past_the_numeric_column(precision, scale)]
]
_NANS = ["NaN", "sNaN", "-NaN", "nan", float("nan")]


class TestDecimalColumns:
    @pytest.mark.parametrize("bad", _BAD_PRICES, ids=repr)
    def test_a_price_the_column_cannot_hold_rejects_the_print(self, handler, payload, bad):
        # NOT NULL: it rejects through unusable_price_or_size (an error that reaches
        # Sentry), as an unparseable one does, rather than raising (`1e1000000` at
        # `price * size`) or failing the insert.
        payload["price"] = bad

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []

    @pytest.mark.parametrize("nan", _NANS, ids=repr)
    def test_a_nan_price_rejects_the_print_without_raising(self, handler, payload, nan):
        # A NaN is not given to the column (owner decision 2026-12-18), so the price is
        # None, the same as for any value no column can hold. Before that, an ordered
        # comparison on a Decimal NaN raised InvalidOperation, which `_add_row` reports
        # to Sentry (unlimited, no counter) and drops the frame for.
        payload["price"] = nan

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []
        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["price"] == str(nan)

    def test_the_rejection_log_keeps_what_was_sent_as_the_price_and_size(self, handler, payload):
        payload["price"] = "1e400"
        payload["size"] = INT32_MAX + 1

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"] == {
            "symbol": "SPY",
            "price": "1e400",
            "size": str(INT32_MAX + 1),
        }

    def test_the_raw_price_and_size_in_the_rejection_log_are_cut_to_200_characters(
        self, handler, payload
    ):
        # A hostile or broken feed can send either of any length. Different digits per
        # field, so a swapped pair fails.
        payload["price"] = "9" * 5000
        payload["size"] = "8" * 5000

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["price"] == "9" * 200
        assert call.kwargs["extra"]["size"] == "8" * 200

    def test_the_largest_price_the_column_holds_is_kept(self, handler, payload):
        payload["price"] = largest_in_numeric_column(12, 4)
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx["price"]] == Decimal("99999999.9999")
        assert row[idx["premium"]] == Decimal("99999999.9999") * 1500

    @pytest.mark.parametrize(("column", "bad"), _BAD_NULLABLE_DECIMALS, ids=repr)
    def test_a_decimal_the_column_cannot_hold_is_written_as_null(
        self, handler, payload, column, bad
    ):
        others = {c: payload[c] for c in _NULLABLE_DECIMALS if c != column}
        payload[column] = bad
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            row = handler._transform(payload)

        assert row is not None
        assert row[idx[column]] is None
        # The rest of the row is untouched.
        assert row[idx["price"]] == Decimal("585.42")
        assert row[idx["premium"]] == Decimal("878130.00")
        for other, sent in others.items():
            assert row[idx[other]] == (None if sent is None else Decimal(sent))
        assert mock_log.warning.call_count == 0

    @pytest.mark.parametrize("column", _NULLABLE_DECIMALS)
    def test_the_largest_value_the_column_holds_is_kept(self, handler, payload, column):
        payload[column] = largest_in_numeric_column(*_NULLABLE_DECIMAL_TYPES[column])
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx[column]] == Decimal(payload[column])

    @pytest.mark.parametrize("column", _NULLABLE_DECIMALS)
    @pytest.mark.parametrize("nan", _NANS, ids=repr)
    def test_a_nan_in_a_nullable_decimal_is_written_as_null_and_reported(
        self, handler, payload, sentry_alerts, column, nan
    ):
        # Postgres would store a NaN, but the owner decided on 2026-12-18 (open question
        # 6 of the spec) that it is not stored: the column is NULL, the print is kept,
        # and the value is reported like any other no column can hold.
        payload[column] = nan
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row is not None
        assert row[idx[column]] is None
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        context = sentry_alerts.events[0][1]["context"]
        assert context["column"] == column
        assert context["raw"] == str(nan)

    @pytest.mark.parametrize("field", ["price", *_NULLABLE_DECIMALS])
    @pytest.mark.parametrize("bad", ["NaN", "sNaN", "Infinity", "1e1000000"], ids=repr)
    def test_a_bad_decimal_does_not_reach_the_exception_report(self, handler, payload, field, bad):
        payload[field] = bad

        with patch("sentry_setup.capture_exception") as capture:
            handler._add_row(payload)

        capture.assert_not_called()
        # price is NOT NULL, so its frame is dropped; the nullable ones still land.
        assert len(handler._batch) == (0 if field == "price" else 1)


class TestPremium:
    """premium is NUMERIC(18, 2) NOT NULL, computed as price * size.

    With price and size each inside their own column the product cannot overflow the
    decimal context, but it can still be wider than its column: above about 4.66e6 a
    price times the largest int32 size passes 1e16. Such a print is rejected the same
    way as an unusable price or size, not left to fail the insert.
    """

    def test_a_premium_wider_than_its_column_rejects_the_print(self, handler, payload):
        # Both inside their own columns: 99,999,999.9999 is a NUMERIC(12, 4), INT32_MAX an
        # INTEGER, and their product is about 2.1e17 against NUMERIC(18, 2)'s 1e16.
        payload["price"] = "99999999.9999"
        payload["size"] = INT32_MAX

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        # Two usable values whose product no column holds is still a value that cannot
        # be stored, so it is an error that reaches Sentry.
        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []
        # The log shows both raw values, which is what makes the cause readable.
        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["price"] == "99999999.9999"
        assert call.kwargs["extra"]["size"] == str(INT32_MAX)

    def test_a_premium_just_under_the_limit_is_kept(self, handler, payload):
        # 4,999,999.9999 x 2,000,000,000 = 9,999,999,999,800,000: sixteen integer digits.
        payload["price"] = "4999999.9999"
        payload["size"] = 2_000_000_000
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx["premium"]] == Decimal("9999999999800000")

    def test_a_premium_of_exactly_the_limit_is_rejected(self, handler, payload):
        # 5,000,000 x 2,000,000,000 = 1e16: seventeen integer digits.
        payload["price"] = "5000000"
        payload["size"] = 2_000_000_000

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []

    def test_a_premium_that_rounds_up_to_the_limit_is_rejected(self, handler, payload):
        # 4,999,999.9999999999975 x 2,000,000,000 = 9,999,999,999,999,999.995, which
        # Postgres rounds (half away from zero) to 1e16. The price itself rounds to
        # 5,000,000.0000 at its own scale, which its column holds.
        payload["price"] = "4999999.9999999999975"
        payload["size"] = 2_000_000_000

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []

    def test_a_wide_premium_does_not_reach_the_exception_report(self, handler, payload):
        payload["price"] = "99999999.9999"
        payload["size"] = INT32_MAX

        with patch("sentry_setup.capture_exception") as capture:
            handler._add_row(payload)

        capture.assert_not_called()
        assert handler._batch == []


# The nullable columns, each with one value past its own column, for the Sentry tests.
_UNUSABLE_NULLABLES = [
    ("volume", INT64_MAX + 1),
    ("volume", "Infinity"),
    ("nbbo_bid", "Infinity"),
    ("nbbo_ask", "1e400"),
    ("nbbo_bid_quantity", INT32_MAX + 1),
    ("nbbo_ask_quantity", "not-a-number"),
    ("avg30_volume", "100000000000000000"),
    ("marketcap", "Infinity"),
]
_NULLABLE_COLUMNS = ["volume", *_NULLABLE_DECIMALS, "nbbo_bid_quantity", "nbbo_ask_quantity"]


class TestSentryForUnusableValues:
    """A value UW sent that no column can hold reaches Sentry, at most once a minute a kind.

    The per-column checks reject or NULL it in ``_transform``, so the flush never sees
    it, and a log line alone is not a Sentry event. ``sentry_alerts`` (conftest.py) is
    the real throttle on a fake clock, with ``capture_message`` recorded.
    """

    @pytest.mark.parametrize(
        ("field", "bad"),
        [
            ("price", "Infinity"),
            ("price", "not-a-number"),
            ("price", "1e400"),
            ("price", "NaN"),
            ("price", "100000000"),
            ("size", "not-a-number"),
            ("size", "Infinity"),
            ("size", INT32_MAX + 1),
        ],
        ids=repr,
    )
    def test_an_unusable_price_or_size_rejects_the_print_with_one_sentry_error(
        self, handler, payload, sentry_alerts, field, bad
    ):
        payload[field] = bad

        assert handler._transform(payload) is None

        assert sentry_alerts.kinds == ["unusable_price_or_size"]
        _, kwargs = sentry_alerts.events[0]
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "off_lit_trades", "kind": "unusable_price_or_size"}
        assert kwargs["context"]["symbol"] == "SPY"
        assert kwargs["context"][field] == str(bad)

    def test_a_premium_wider_than_its_column_is_one_sentry_error(
        self, handler, payload, sentry_alerts
    ):
        # Each is usable alone (its own column holds it); the product is not.
        payload["price"] = "99999999.9999"
        payload["size"] = INT32_MAX

        assert handler._transform(payload) is None

        assert sentry_alerts.kinds == ["unusable_price_or_size"]
        _, kwargs = sentry_alerts.events[0]
        assert kwargs["context"]["price"] == "99999999.9999"
        assert kwargs["context"]["size"] == str(INT32_MAX)

    @pytest.mark.parametrize(
        ("field", "value"),
        [
            ("price", None),
            ("price", ""),
            ("size", None),
            ("size", ""),
            ("price", "0"),
            ("price", "-0.05"),
            ("size", 0),
            ("size", -3),
        ],
        ids=repr,
    )
    def test_an_absent_or_non_positive_price_or_size_sends_nothing_and_keeps_its_warning(
        self, handler, payload, sentry_alerts, service_log_records, field, value
    ):
        payload[field] = value

        assert handler._transform(payload) is None

        assert sentry_alerts.events == []
        warnings = [r.kind for r in service_log_records if r.levelno == logging.WARNING]
        assert warnings == ["invalid_price_or_size"]

    @pytest.mark.parametrize("field", ["price", "size"])
    def test_a_price_or_size_missing_from_the_frame_sends_nothing(
        self, handler, payload, sentry_alerts, field
    ):
        del payload[field]

        assert handler._transform(payload) is None

        assert sentry_alerts.events == []

    def test_an_absent_price_beside_an_unusable_size_is_still_an_error(
        self, handler, payload, sentry_alerts
    ):
        payload["price"] = None
        payload["size"] = "Infinity"

        assert handler._transform(payload) is None

        assert sentry_alerts.kinds == ["unusable_price_or_size"]

    @pytest.mark.parametrize(("column", "bad"), _UNUSABLE_NULLABLES, ids=repr)
    def test_an_unusable_nullable_value_is_written_as_null_with_one_sentry_error(
        self, handler, payload, sentry_alerts, column, bad
    ):
        payload[column] = bad
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row is not None
        assert row[idx[column]] is None
        assert row[idx["premium"]] == Decimal("878130.00")  # the rest of the row is untouched
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        _, kwargs = sentry_alerts.events[0]
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "off_lit_trades", "kind": "unusable_value_nulled"}
        assert kwargs["context"]["column"] == column
        assert kwargs["context"]["raw"] == str(bad)

    @pytest.mark.parametrize("absent", [None, ""], ids=repr)
    def test_an_absent_nullable_value_sends_nothing(self, handler, payload, sentry_alerts, absent):
        for column in _NULLABLE_COLUMNS:
            payload[column] = absent

        assert handler._transform(payload) is not None
        assert sentry_alerts.events == []

    def test_a_nullable_value_missing_from_the_frame_sends_nothing(
        self, handler, payload, sentry_alerts
    ):
        for column in _NULLABLE_COLUMNS:
            del payload[column]

        assert handler._transform(payload) is not None
        assert sentry_alerts.events == []

    def test_a_burst_of_bad_frames_is_one_event_per_kind_per_window(
        self, handler, payload, sentry_alerts
    ):
        bad_price = {**payload, "price": "Infinity"}
        bad_nullable = {**payload, "marketcap": "Infinity"}

        for _ in range(1000):
            assert handler._transform(dict(bad_price)) is None
            assert handler._transform(dict(bad_nullable)) is not None

        assert sentry_alerts.kinds == ["unusable_price_or_size", "unusable_value_nulled"]

        # The next window sends its own of each.
        sentry_alerts.advance(61.0)
        handler._transform(dict(bad_price))
        handler._transform(dict(bad_nullable))
        assert sentry_alerts.kinds == ["unusable_price_or_size", "unusable_value_nulled"] * 2

    def test_a_second_bad_frame_inside_the_window_sends_no_second_event(
        self, handler, payload, sentry_alerts
    ):
        handler._transform({**payload, "price": "Infinity"})
        sentry_alerts.advance(30.0)
        handler._transform({**payload, "size": INT32_MAX + 1})

        assert sentry_alerts.kinds == ["unusable_price_or_size"]


# ------------------------------------------------------------------
# Timestamp guard: executed_at goes through utils.timestamps.parse_timestamp
# ------------------------------------------------------------------

# Each one has a CT time of day inside the 08:30-15:00 session, so the old
# helper stored the first two (a 1970 and a 2100 row), and raised OverflowError
# on the last two (year 1 and year 9999 with an offset, at astimezone).
_IMPLAUSIBLE_ISO = [
    "1970-01-01T15:00:00Z",
    "2100-01-01T15:00:00Z",
    "0001-01-01T00:00:00+05:00",
    "9999-12-31T23:59:59-05:00",
]


def _warning_kinds(mock_log) -> list[str | None]:
    return [c.kwargs.get("kind") for c in mock_log.warning.call_args_list]


def _error_kinds(mock_log) -> list[str | None]:
    return [c.kwargs.get("kind") for c in mock_log.error.call_args_list]


class TestExecutedAtGuard:
    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_ISO, ids=repr)
    def test_implausible_stamp_is_rejected_without_raising(self, handler, payload, bad):
        payload["executed_at"] = bad

        with (
            patch("handlers.off_lit_trades.rate_limited_log") as mock_log,
            patch("sentry_setup.capture_exception") as mock_capture,
        ):
            handler._add_row(payload)  # the path a frame takes; it reports a raise to Sentry

        assert handler._batch == []
        mock_capture.assert_not_called()
        assert _warning_kinds(mock_log) == ["missing_executed_at"]

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_ISO, ids=repr)
    def test_parse_iso_rejects_an_implausible_stamp_without_raising(self, bad):
        assert _parse_iso(bad) is None

    def test_rejection_log_carries_the_raw_stamp(self, handler, payload):
        payload["executed_at"] = "2100-01-01T15:00:00Z"

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        (call,) = mock_log.warning.call_args_list
        assert call.kwargs["scope"] == "off_lit_trades"
        assert call.kwargs["kind"] == "missing_executed_at"
        assert "implausible" in call.kwargs["message"]
        assert call.kwargs["extra"] == {"symbol": "SPY", "raw": "2100-01-01T15:00:00Z"}

    def test_the_future_bound_follows_the_clock(self):
        # Exactly the allowed skew ahead is accepted; one ms more is not. The
        # bound is the wall clock plus the skew, not a fixed far-future constant.
        at_bound = _NOW + timedelta(milliseconds=MAX_FUTURE_SKEW_MS)
        assert _parse_iso(at_bound.isoformat()) == at_bound
        assert _parse_iso((at_bound + timedelta(milliseconds=1)).isoformat()) is None

    def test_one_ms_before_2000_is_rejected_and_2000_is_not(self):
        assert _parse_iso("1999-12-31T23:59:59.999Z") is None
        assert _parse_iso("2000-01-01T00:00:00Z") == datetime(2000, 1, 1, tzinfo=UTC)

    def test_a_non_string_stamp_is_still_rejected(self, handler, payload):
        # The channel sends ISO strings. The shared parser would read an int as
        # epoch ms, but this handler's contract stays "a string, or nothing".
        assert _parse_iso(1_776_868_500_000) is None
        payload["executed_at"] = 1_776_868_500_000
        assert handler._transform(payload) is None

    def test_offset_stamp_comes_back_in_utc(self):
        # 09:35:00 at -05:00 is 14:35:00Z; the instant is what the row key uses.
        ts = _parse_iso("2026-04-22T09:35:00-05:00")
        assert ts == datetime(2026, 4, 22, 14, 35, 0, tzinfo=UTC)
        assert ts.utcoffset() == timedelta(0)

    def test_digit_string_stamp_is_read_as_epoch_ms(self):
        # A change from the old parse (a digit string was not ISO and dropped the
        # row): the shared parser reads a string of digits as epoch ms. Pinned so
        # a change to the parser's contract shows up here.
        assert _parse_iso("1776868500000") == datetime(2026, 4, 22, 14, 35, 0, tzinfo=UTC)


class TestBadStampCount:
    """A print dropped for want of a usable ``executed_at`` adds 1 to ``bad_stamps``.

    A print dropped by the symbol, session, ext-hours, contingent or price/size
    filters adds 0: its stamp parsed.
    """

    @pytest.fixture(autouse=True)
    def _clean_state(self):
        state.handlers.clear()
        yield
        state.handlers.clear()

    @pytest.mark.parametrize("bad", [*_IMPLAUSIBLE_ISO, "not-an-iso-string", "", 5], ids=repr)
    def test_an_unusable_executed_at_adds_one(self, handler, payload, bad):
        payload["executed_at"] = bad

        handler._add_row(payload)  # the path a frame takes

        assert handler._batch == []
        assert state.handler("off_lit_trades").bad_stamps == 1

    def test_an_absent_executed_at_adds_one(self, handler, payload):
        del payload["executed_at"]

        handler._add_row(payload)

        assert state.handler("off_lit_trades").bad_stamps == 1

    def test_each_rejected_print_adds_one(self, handler, payload):
        payload["executed_at"] = None
        for _ in range(3):
            handler._add_row(payload)

        assert state.handler("off_lit_trades").bad_stamps == 3

    def test_a_good_print_adds_nothing(self, handler, payload):
        handler._add_row(payload)

        assert len(handler._batch) == 1
        assert state.handler("off_lit_trades").bad_stamps == 0

    @pytest.mark.parametrize(
        ("field", "value"),
        [
            ("symbol", "AAPL"),
            ("executed_at", "2026-04-22T12:00:00Z"),  # 07:00 CT, before the session
            ("executed_at", "2026-04-22T21:00:00Z"),  # 16:00 CT, after it
            ("ext_hour_sold_codes", "extended_hours_trade"),
            ("sale_cond_codes", "contingent_trade"),
            ("price", "0"),
            ("size", 0),
        ],
        ids=[
            "off-symbol",
            "pre-session",
            "post-session",
            "ext-hours",
            "contingent",
            "zero-price",
            "zero-size",
        ],
    )
    def test_a_print_dropped_for_another_reason_adds_nothing(self, handler, payload, field, value):
        payload[field] = value

        handler._add_row(payload)

        assert handler._batch == []
        assert state.handler("off_lit_trades").bad_stamps == 0


# ------------------------------------------------------------------
# Helpers — exercise the coercion / parse functions directly
# ------------------------------------------------------------------


class TestHelpers:
    def test_parse_iso_accepts_z_suffix(self):
        ts = _parse_iso("2026-04-22T14:35:00Z")
        assert ts == datetime(2026, 4, 22, 14, 35, 0, tzinfo=UTC)

    def test_parse_iso_accepts_offset_suffix(self):
        ts = _parse_iso("2026-04-22T14:35:00+00:00")
        assert ts == datetime(2026, 4, 22, 14, 35, 0, tzinfo=UTC)

    def test_parse_iso_rejects_naive_string(self):
        # No tzinfo means we can't safely localize; drop rather than guess
        assert _parse_iso("2026-04-22T14:35:00") is None

    def test_parse_iso_rejects_garbage(self):
        assert _parse_iso("not-a-date") is None
        assert _parse_iso(None) is None
        assert _parse_iso("") is None

    def test_parse_date_accepts_iso_date(self):
        assert _parse_date("2024-10-25") == date(2024, 10, 25)

    def test_parse_date_returns_none_for_empty(self):
        assert _parse_date(None) is None
        assert _parse_date("") is None

    def test_parse_date_returns_none_for_garbage(self):
        assert _parse_date("not-a-date") is None

    def test_in_ct_session_accepts_open_inclusive(self):
        # 08:30:00 CT exactly
        dt = datetime(2026, 4, 22, 8, 30, 0, tzinfo=_CT).astimezone(UTC)
        assert _in_ct_session(dt) is True

    def test_in_ct_session_rejects_close_exclusive(self):
        # 15:00:00 CT exactly — exclusive
        dt = datetime(2026, 4, 22, 15, 0, 0, tzinfo=_CT).astimezone(UTC)
        assert _in_ct_session(dt) is False

    def test_in_ct_session_accepts_just_before_close(self):
        dt = datetime(2026, 4, 22, 14, 59, 59, tzinfo=_CT).astimezone(UTC)
        assert _in_ct_session(dt) is True

    def test_in_ct_session_rejects_just_before_open(self):
        dt = datetime(2026, 4, 22, 8, 29, 59, tzinfo=_CT).astimezone(UTC)
        assert _in_ct_session(dt) is False


# ------------------------------------------------------------------
# enqueue short-circuit — non-target symbols never hit the queue
# ------------------------------------------------------------------


class TestEnqueueShortCircuit:
    @pytest.mark.asyncio
    async def test_off_symbol_payload_does_not_enqueue(self, handler):
        await handler.enqueue({"symbol": "AAPL"})
        assert handler.queue.qsize() == 0

    @pytest.mark.asyncio
    async def test_off_symbol_does_not_increment_drop_count(self, handler):
        from state import state

        before = state.handler("off_lit_trades").drop_count
        await handler.enqueue({"symbol": "AAPL"})
        after = state.handler("off_lit_trades").drop_count
        # Non-target payloads are not "drops" — they were never wanted
        assert after == before

    @pytest.mark.asyncio
    async def test_spy_payload_enqueues(self, handler, payload):
        await handler.enqueue(payload)
        assert handler.queue.qsize() == 1
        # Drain so the next test starts clean
        handler.queue.get_nowait()
        handler.queue.task_done()

    @pytest.mark.asyncio
    async def test_qqq_payload_enqueues(self, handler, payload):
        payload["symbol"] = "QQQ"
        await handler.enqueue(payload)
        assert handler.queue.qsize() == 1
        handler.queue.get_nowait()
        handler.queue.task_done()

    @pytest.mark.asyncio
    async def test_missing_symbol_does_not_enqueue(self, handler):
        await handler.enqueue({})
        assert handler.queue.qsize() == 0


# ------------------------------------------------------------------
# enqueue shape guard — a symbol of the wrong type is dropped and counted
# ------------------------------------------------------------------


class TestEnqueueShapeGuard:
    """A ``symbol`` that is not a string used to raise ``TypeError: unhashable type`` out of
    ``enqueue`` (a list or dict) or be dropped unseen (a number). It is now dropped, counted in
    ``shape_rejects`` and logged once a window. A missing ``symbol``, or a string that is not
    SPY or QQQ, stays a silent drop and counts nothing."""

    @pytest.fixture(autouse=True)
    def _clean_state(self, monkeypatch):
        state.handlers.clear()
        # One limiter serves the whole process: a window another test opened would hide
        # this test's first warning.
        monkeypatch.setattr(rate_limited_log, "_state", {})
        yield
        state.handlers.clear()

    @staticmethod
    def _shape_rejects(records) -> list[logging.LogRecord]:
        return [r for r in records if getattr(r, "kind", None) == "shape_reject"]

    @pytest.mark.parametrize("value", [["SPY"], {"s": "SPY"}, 7], ids=["list", "dict", "number"])
    @pytest.mark.asyncio
    async def test_off_lit_enqueue_drops_and_counts_a_symbol_of_the_wrong_type(
        self, handler, payload, value, service_log_records
    ):
        payload["symbol"] = value

        await handler.enqueue(payload)

        assert handler.queue.qsize() == 0
        assert state.handler("off_lit_trades").shape_rejects == 1
        # Not a backpressure drop: that counter is for a full queue.
        assert state.handler("off_lit_trades").drop_count == 0
        (record,) = self._shape_rejects(service_log_records)
        assert record.levelno == logging.WARNING
        assert record.getMessage() == "payload field has the wrong type"
        assert (record.scope, record.channel, record.field) == (
            "handler",
            "off_lit_trades",
            "symbol",
        )
        assert record.value_type == type(value).__name__
        # The type, never the value.
        assert "SPY" not in repr(vars(record))

    @pytest.mark.asyncio
    async def test_off_lit_shape_rejects_warn_once_a_window(
        self, handler, payload, service_log_records
    ):
        payload["symbol"] = ["SPY"]

        for _ in range(3):
            await handler.enqueue(payload)

        assert state.handler("off_lit_trades").shape_rejects == 3
        assert len(self._shape_rejects(service_log_records)) == 1

    @pytest.mark.parametrize("symbol", ["AAPL", "spy", "", None], ids=repr)
    @pytest.mark.asyncio
    async def test_off_lit_enqueue_drops_a_missing_or_other_symbol_silently(
        self, handler, payload, symbol, service_log_records
    ):
        # None and an absent key read the same through ``payload.get``.
        if symbol is None:
            del payload["symbol"]
        else:
            payload["symbol"] = symbol

        await handler.enqueue(payload)

        assert handler.queue.qsize() == 0
        assert state.handler("off_lit_trades").shape_rejects == 0
        assert self._shape_rejects(service_log_records) == []

    @pytest.mark.asyncio
    async def test_off_lit_enqueue_still_queues_a_target_symbol(self, handler, payload):
        await handler.enqueue(payload)

        assert handler.queue.qsize() == 1
        assert state.handler("off_lit_trades").shape_rejects == 0
