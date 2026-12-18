"""Unit tests for OptionTradesHandler._transform.

DB writes are not exercised here — those are covered by parity-soak
during Phase 2 of the Lottery Finder rollout. These tests only verify
the payload-to-row mapping, type coercion, and rejection logic at the
handler boundary.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

import pytest

from config import settings
from conftest import (
    INT32_MAX,
    INT32_MIN,
    NOT_AN_INT32_COLUMN_VALUE,
    NOT_ANY_NUMERIC_COLUMN_VALUE,
    largest_in_numeric_column,
    past_the_numeric_column,
)
from handlers.interval_ba import SPXWIntervalBAHandler
from handlers.option_trades import (
    _COLUMNS,
    OptionTradesHandler,
    _derive_side,
    _to_bool,
    _to_uuid,
)
from state import state
from utils import timestamps
from utils.timestamps import MAX_FUTURE_SKEW_MS

_FIXTURE_PATH = Path(__file__).parent / "fixtures" / "option_trades_sample.json"

# The fixture's executed_at: 2026-05-01T19:25:00Z.
_FIXTURE_MS = 1_777_663_500_000
_FIXTURE_TS = datetime(2026, 5, 1, 19, 25, 0, tzinfo=UTC)
# The wall clock the executed_at guard sees: five minutes after the fixture's
# trade, so the future bound is a fixed number and not today's date.
_NOW_MS = _FIXTURE_MS + 300_000


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch):
    monkeypatch.setattr(timestamps, "_now_ms", lambda: _NOW_MS)


@pytest.fixture
def payload() -> dict:
    with open(_FIXTURE_PATH) as f:
        return json.load(f)


@pytest.fixture
def handler() -> OptionTradesHandler:
    return OptionTradesHandler()


@pytest.fixture
def col_idx() -> dict[str, int]:
    return {name: i for i, name in enumerate(_COLUMNS)}


class TestTransform:
    def test_returns_tuple_with_correct_arity(self, handler, payload):
        row = handler._transform(payload)
        assert row is not None
        assert len(row) == len(_COLUMNS)

    def test_parsed_occ_fields(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["option_chain"]] == "SNDK260501C01175000"
        assert row[col_idx["option_type"]] == "C"
        assert row[col_idx["strike"]] == Decimal("1175.000")
        assert row[col_idx["expiry"]] == date(2026, 5, 1)
        assert row[col_idx["ticker"]] == "SNDK"

    def test_executed_at_from_ms_epoch(self, handler, payload, col_idx):
        row = handler._transform(payload)
        ts = row[col_idx["executed_at"]]
        assert isinstance(ts, datetime)
        assert ts.tzinfo is not None
        # 1777663500000 ms = 2026-05-01T19:25:00+00:00 (= 14:25 CT)
        assert ts == datetime(2026, 5, 1, 19, 25, 0, tzinfo=UTC)

    def test_string_priced_fields_become_decimal(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["price"]] == Decimal("0.55")
        assert row[col_idx["underlying_price"]] == Decimal("1170.85")
        assert row[col_idx["implied_volatility"]] == Decimal("0.412")
        assert row[col_idx["delta"]] == Decimal("0.182")

    def test_side_derived_from_tags(self, handler, payload, col_idx):
        # Fixture has tags: ['ask_side', 'bullish']
        row = handler._transform(payload)
        assert row[col_idx["side"]] == "ask"

    def test_canceled_false_when_omitted(self, handler, payload, col_idx):
        # `canceled: false` is in the fixture; verify it lands as bool False,
        # not None (column is NOT NULL DEFAULT FALSE).
        row = handler._transform(payload)
        assert row[col_idx["canceled"]] is False

    def test_canceled_defaults_to_false_when_payload_omits_it(
        self,
        handler,
        payload,
        col_idx,
    ):
        del payload["canceled"]
        row = handler._transform(payload)
        assert row[col_idx["canceled"]] is False

    def test_open_interest_typed_to_int(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["open_interest"]] == 1450

    def test_raw_payload_round_trips(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["raw_payload"]] is payload

    def test_ws_trade_id_is_typed_uuid(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert isinstance(row[col_idx["ws_trade_id"]], UUID)


class TestFieldNameAliases:
    """UW historically varies field names for the OCC symbol, tape time,
    and OI. The handler accepts the common spellings so a wire-format
    drift doesn't silently start dropping every payload."""

    def test_accepts_option_chain_id_alias(self, handler, payload, col_idx):
        del payload["option_chain"]
        payload["option_chain_id"] = "SNDK260501C01175000"
        row = handler._transform(payload)
        assert row is not None
        assert row[col_idx["option_chain"]] == "SNDK260501C01175000"

    def test_accepts_option_symbol_alias(self, handler, payload, col_idx):
        del payload["option_chain"]
        payload["option_symbol"] = "SNDK260501C01175000"
        row = handler._transform(payload)
        assert row is not None
        assert row[col_idx["option_chain"]] == "SNDK260501C01175000"

    def test_accepts_tape_time_alias(self, handler, payload, col_idx):
        del payload["executed_at"]
        payload["tape_time"] = 1777663500000
        row = handler._transform(payload)
        assert row is not None
        assert row[col_idx["executed_at"]] == datetime(
            2026,
            5,
            1,
            19,
            25,
            0,
            tzinfo=UTC,
        )

    def test_accepts_iv_alias(self, handler, payload, col_idx):
        del payload["implied_volatility"]
        payload["iv"] = "0.412"
        row = handler._transform(payload)
        assert row[col_idx["implied_volatility"]] == Decimal("0.412")

    def test_accepts_oi_alias(self, handler, payload, col_idx):
        del payload["open_interest"]
        payload["oi"] = 1450
        row = handler._transform(payload)
        assert row[col_idx["open_interest"]] == 1450

    def test_falls_back_to_occ_root_when_underlying_symbol_missing(
        self,
        handler,
        payload,
        col_idx,
    ):
        del payload["underlying_symbol"]
        row = handler._transform(payload)
        assert row[col_idx["ticker"]] == "SNDK"


class TestRejection:
    def test_missing_occ_symbol_returns_none(self, handler, payload):
        del payload["option_chain"]
        assert handler._transform(payload) is None

    def test_malformed_occ_returns_none(self, handler, payload):
        payload["option_chain"] = "NOTANOCC"
        assert handler._transform(payload) is None

    def test_missing_id_returns_none(self, handler, payload):
        # ws_trade_id is the table's NOT NULL UNIQUE key.
        del payload["id"]
        assert handler._transform(payload) is None

    def test_malformed_id_returns_none(self, handler, payload):
        payload["id"] = "not-a-uuid"
        assert handler._transform(payload) is None

    def test_missing_executed_at_returns_none(self, handler, payload):
        del payload["executed_at"]
        assert handler._transform(payload) is None

    def test_zero_price_returns_none(self, handler, payload):
        # NOT NULL price column AND v4 detector filter price > 0 — drop
        # at ingest rather than poison the table.
        payload["price"] = "0"
        assert handler._transform(payload) is None

    def test_negative_price_returns_none(self, handler, payload):
        payload["price"] = "-0.05"
        assert handler._transform(payload) is None

    def test_zero_size_returns_none(self, handler, payload):
        payload["size"] = 0
        assert handler._transform(payload) is None

    def test_missing_size_returns_none(self, handler, payload):
        del payload["size"]
        assert handler._transform(payload) is None


class TestSideDerivation:
    @pytest.mark.parametrize(
        "tags,expected",
        [
            (["ask_side", "bullish"], "ask"),
            (["bid_side", "bearish"], "bid"),
            (["mid_side", "neutral"], "mid"),
            (["bullish"], "no_side"),  # no side tag → no_side fallback
            ([], "no_side"),
            (None, "no_side"),
            ("not_a_list", "no_side"),
            (["ask_side", "bid_side"], "ask"),  # first match wins
        ],
    )
    def test_derive(self, tags, expected):
        assert _derive_side(tags) == expected


# The nullable NUMERIC columns `_transform` fills from UW, with the precision and scale
# the migration (#109) gave them. `price` is NUMERIC(12, 4) NOT NULL, so it rejects.
_NULLABLE_DECIMAL_TYPES = {
    "underlying_price": (12, 4),
    "implied_volatility": (10, 6),
    "delta": (10, 6),
}
_NULLABLE_DECIMALS = list(_NULLABLE_DECIMAL_TYPES)
# Every bad price: what no column holds, and the two ways to be past NUMERIC(12, 4).
_BAD_PRICES = [*NOT_ANY_NUMERIC_COLUMN_VALUE, *past_the_numeric_column(12, 4)]
# Every (column, bad value) pair for the nullable columns, each past its own column.
_BAD_NULLABLE_DECIMALS = [
    (column, bad)
    for column, (precision, scale) in _NULLABLE_DECIMAL_TYPES.items()
    for bad in [*NOT_ANY_NUMERIC_COLUMN_VALUE, *past_the_numeric_column(precision, scale)]
]
# What UW could send for a NaN, in the spellings Decimal parses and a Python float.
_NANS = ["NaN", "sNaN", "-NaN", "nan", float("nan")]


class TestAbsentDecimals:
    """UW occasionally sends "" or garbage for an absent numeric field; the column
    lands NULL rather than raising. (The parse itself is tested in test_numbers.py.)"""

    @pytest.mark.parametrize("absent", ["", None, "not-a-number"], ids=repr)
    def test_a_nullable_decimal_that_is_absent_is_null(self, handler, payload, col_idx, absent):
        for column in _NULLABLE_DECIMALS:
            payload[column] = absent

        row = handler._transform(payload)

        assert row is not None
        for column in _NULLABLE_DECIMALS:
            assert row[col_idx[column]] is None

    @pytest.mark.parametrize("absent", ["", None], ids=repr)
    def test_a_price_that_is_absent_rejects_the_frame_with_a_warning(
        self, handler, payload, absent
    ):
        payload["price"] = absent

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _warning_kinds(mock_log) == ["non_positive_price_or_size"]
        assert _error_kinds(mock_log) == []

    def test_a_price_that_is_not_a_number_rejects_the_frame_with_an_error(self, handler, payload):
        # Sent, but nothing in it to parse: unusable, not absent.
        payload["price"] = "not-a-number"

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []


class TestDecimalColumns:
    """Price, underlying_price, implied_volatility and delta are NUMERIC columns.

    `price` is NOT NULL, so a value the column cannot hold rejects the frame at
    ``_transform`` through ``unusable_price_or_size``, an error that reaches Sentry
    (the warning ``non_positive_price_or_size`` is for an absent or non-positive one).
    The other three are nullable, so one the column cannot hold writes the row with
    NULL there, reported once a minute (``TestSentryForUnusableValues``). Neither
    raises: before this, a NaN price raised InvalidOperation at ``price <= 0``, and an
    infinity or a too-wide value went on to fail the insert at flush (Postgres 22003,
    or asyncpg's DataError at the bind).
    """

    @pytest.mark.parametrize("bad", _BAD_PRICES, ids=repr)
    def test_a_price_the_column_cannot_hold_rejects_the_frame(self, handler, payload, bad):
        payload["price"] = bad

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []

    @pytest.mark.parametrize("nan", _NANS, ids=repr)
    def test_a_nan_price_rejects_the_frame_without_raising(self, handler, payload, nan):
        # A NaN is not given to the column (owner decision 2026-12-18), so the price is
        # None, the same as for any value no column can hold. Before that, an ordered
        # comparison on a Decimal NaN raised InvalidOperation, which `_add_row` reports
        # to Sentry (unlimited, no counter) and drops the frame for.
        payload["price"] = nan

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []
        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_price"] == str(nan)

    def test_the_rejection_log_keeps_what_was_sent_as_the_price(self, handler, payload):
        # The parsed price is None for a value the column cannot hold (a NaN included),
        # so the raw one rides along, as `raw_size` does.
        payload["price"] = "1e400"

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_price"] == "1e400"

    def test_the_raw_price_in_the_rejection_log_is_cut_to_200_characters(self, handler, payload):
        # A hostile or broken feed can send a price of any length, as it can a size.
        payload["price"] = "9" * 5000

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_price"] == "9" * 200

    def test_the_largest_price_the_column_holds_is_kept(self, handler, payload, col_idx):
        payload["price"] = largest_in_numeric_column(12, 4)

        row = handler._transform(payload)

        assert row[col_idx["price"]] == Decimal("99999999.9999")

    def test_a_price_with_more_places_than_the_scale_is_kept_unrounded(
        self, handler, payload, col_idx
    ):
        # Postgres rounds on insert; Interval B/A's premium is price * size on this value.
        payload["price"] = "0.5512345"

        row = handler._transform(payload)

        assert row[col_idx["price"]].as_tuple() == Decimal("0.5512345").as_tuple()

    @pytest.mark.parametrize(("column", "bad"), _BAD_NULLABLE_DECIMALS, ids=repr)
    def test_a_decimal_the_column_cannot_hold_is_written_as_null(
        self, handler, payload, col_idx, column, bad
    ):
        others = {c: payload[c] for c in _NULLABLE_DECIMALS if c != column}
        payload[column] = bad

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        # The rest of the row is untouched.
        assert row[col_idx["price"]] == Decimal("0.55")
        assert row[col_idx["size"]] == 25
        for other, sent in others.items():
            assert row[col_idx[other]] == Decimal(sent)
        assert mock_log.warning.call_count == 0

    @pytest.mark.parametrize("column", _NULLABLE_DECIMALS)
    def test_the_largest_value_the_column_holds_is_kept(self, handler, payload, col_idx, column):
        precision, scale = _NULLABLE_DECIMAL_TYPES[column]
        payload[column] = largest_in_numeric_column(precision, scale)

        row = handler._transform(payload)

        assert row[col_idx[column]] == Decimal(payload[column])

    @pytest.mark.parametrize("column", _NULLABLE_DECIMALS)
    @pytest.mark.parametrize("nan", _NANS, ids=repr)
    def test_a_nan_in_a_nullable_decimal_is_written_as_null_and_reported(
        self, handler, payload, col_idx, sentry_alerts, column, nan
    ):
        # Postgres would store a NaN, but the owner decided on 2026-12-18 (open question
        # 6 of the spec) that it is not stored: the column is NULL, the row is kept, and
        # the value is reported like any other no column can hold.
        payload[column] = nan

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        context = sentry_alerts.events[0][1]["context"]
        assert context["column"] == column
        assert context["raw"] == str(nan)

    def test_the_iv_spelling_is_bounded_too(self, handler, payload, col_idx):
        del payload["implied_volatility"]
        payload["iv"] = "Infinity"

        row = handler._transform(payload)

        assert row[col_idx["implied_volatility"]] is None

    @pytest.mark.parametrize("handler_cls", [OptionTradesHandler, SPXWIntervalBAHandler])
    @pytest.mark.parametrize("field", ["price", *_NULLABLE_DECIMALS])
    @pytest.mark.parametrize("bad", ["NaN", "sNaN", "Infinity", "1e1000000"], ids=repr)
    def test_a_bad_decimal_does_not_reach_the_exception_report(
        self, payload, handler_cls, field, bad
    ):
        # `_add_row` reports anything `_transform` raises, to Sentry, and drops the
        # frame. A value that is merely unusable must be handled before that.
        h = handler_cls()
        payload[field] = bad

        with patch("handlers.base.capture_exception") as capture:
            h._add_row(payload)

        capture.assert_not_called()
        # price is NOT NULL, so its frame is dropped; the nullable ones still land.
        assert len(h._batch) == (0 if field == "price" else 1)


class TestIntegerColumns:
    """`size` and `open_interest` land in ws_option_trades INTEGER columns.

    `size` is NOT NULL, so a value the column cannot hold rejects the frame at
    ``_transform`` through ``unusable_price_or_size``, an error that reaches Sentry,
    as an unparseable one does. `open_interest` is nullable, so one the column cannot
    hold writes the row with NULL there, reported once a minute
    (``TestSentryForUnusableValues``), as an unparseable one is. Neither raises.
    Before this, an infinity escaped as OverflowError and an out-of-range int went on
    to fail the bind at flush.
    """

    @pytest.mark.parametrize("bad", NOT_AN_INT32_COLUMN_VALUE, ids=repr)
    def test_a_size_the_column_cannot_hold_rejects_the_frame(self, handler, payload, bad):
        payload["size"] = bad

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _error_kinds(mock_log) == ["unusable_price_or_size"]
        assert _warning_kinds(mock_log) == []

    def test_the_rejection_log_keeps_what_was_sent_as_size(self, handler, payload):
        # The parsed size is None for a value the column cannot hold, so the raw
        # one rides along: otherwise a units change would reject every trade with
        # nothing in the log to show why.
        payload["size"] = INT32_MAX + 1

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_size"] == str(INT32_MAX + 1)

    def test_the_raw_size_in_the_rejection_log_is_cut_to_200_characters(self, handler, payload):
        # A hostile or broken feed can send a size of any length; the `sample` field
        # in the other rejection logs is cut at 200 too.
        payload["size"] = "9" * 5000

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_size"] == "9" * 200

    def test_the_largest_int32_size_is_kept(self, handler, payload, col_idx):
        payload["size"] = INT32_MAX

        row = handler._transform(payload)

        assert row[col_idx["size"]] == INT32_MAX

    @pytest.mark.parametrize("bad", NOT_AN_INT32_COLUMN_VALUE, ids=repr)
    def test_an_open_interest_the_column_cannot_hold_is_written_as_null(
        self, handler, payload, col_idx, bad
    ):
        payload["open_interest"] = bad

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            row = handler._transform(payload)

        assert row is not None
        assert row[col_idx["open_interest"]] is None
        # The rest of the row is untouched.
        assert row[col_idx["size"]] == 25
        assert row[col_idx["price"]] == Decimal("0.55")
        assert mock_log.warning.call_count == 0

    def test_the_oi_spelling_is_bounded_too(self, handler, payload, col_idx):
        del payload["open_interest"]
        payload["oi"] = "Infinity"

        row = handler._transform(payload)

        assert row[col_idx["open_interest"]] is None

    @pytest.mark.parametrize("edge", [INT32_MAX, INT32_MIN])
    def test_an_open_interest_at_an_int32_edge_is_kept(self, handler, payload, col_idx, edge):
        payload["open_interest"] = edge

        row = handler._transform(payload)

        assert row[col_idx["open_interest"]] == edge

    @pytest.mark.parametrize("handler_cls", [OptionTradesHandler, SPXWIntervalBAHandler])
    @pytest.mark.parametrize("field", ["size", "open_interest"])
    def test_an_infinity_does_not_reach_the_exception_report(self, payload, handler_cls, field):
        # `_add_row` reports anything `_transform` raises, to Sentry, and drops the
        # frame. An infinity must be handled before that: no report for a value
        # that is merely unusable. (Interval B/A runs the same parse first.)
        h = handler_cls()
        payload[field] = "Infinity"

        with patch("handlers.base.capture_exception") as capture:
            h._add_row(payload)

        capture.assert_not_called()
        # size is NOT NULL, so its frame is dropped; open_interest's still lands.
        assert len(h._batch) == (0 if field == "size" else 1)


class TestToBool:
    """Type coercion for the `canceled` flag — UW has sent bool, str, and
    int spellings historically, so accept all three."""

    @pytest.mark.parametrize(
        "value,expected",
        [
            (None, None),
            (True, True),
            (False, False),
            ("true", True),
            ("T", True),
            ("1", True),
            ("yes", True),
            ("  True  ", True),  # whitespace-stripped, case-folded
            ("false", False),
            ("f", False),
            ("0", False),
            ("no", False),
            ("maybe", None),  # unrecognised string → None
            (1, True),
            (0, False),
            (2.5, True),  # any non-zero numeric is truthy
            ([], None),  # unsupported type → None
        ],
    )
    def test_coerce(self, value, expected):
        assert _to_bool(value) is expected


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
            ("price", "100000000"),
            ("price", "NaN"),
            ("price", "sNaN"),
            ("size", "not-a-number"),
            ("size", "Infinity"),
            ("size", INT32_MAX + 1),
            ("size", "1e10"),
        ],
        ids=repr,
    )
    def test_an_unusable_price_or_size_rejects_the_frame_with_one_sentry_error(
        self, handler, payload, sentry_alerts, field, bad
    ):
        payload[field] = bad

        assert handler._transform(payload) is None

        assert sentry_alerts.kinds == ["unusable_price_or_size"]
        _, kwargs = sentry_alerts.events[0]
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "option_trades", "kind": "unusable_price_or_size"}
        assert kwargs["context"]["symbol"] == "SNDK260501C01175000"
        assert kwargs["context"][f"raw_{field}"] == str(bad)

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
        assert warnings == ["non_positive_price_or_size"]

    @pytest.mark.parametrize("field", ["price", "size"])
    def test_a_price_or_size_missing_from_the_frame_sends_nothing(
        self, handler, payload, sentry_alerts, field
    ):
        del payload[field]

        assert handler._transform(payload) is None

        assert sentry_alerts.events == []

    @pytest.mark.parametrize(
        ("column", "bad"),
        [
            ("underlying_price", "Infinity"),
            ("underlying_price", "not-a-number"),
            ("implied_volatility", "1e400"),
            ("delta", "99999"),
            ("open_interest", "Infinity"),
            ("open_interest", INT32_MAX + 1),
            ("open_interest", "not-a-number"),
        ],
        ids=repr,
    )
    def test_an_unusable_nullable_value_is_written_as_null_with_one_sentry_error(
        self, handler, payload, col_idx, sentry_alerts, column, bad
    ):
        payload[column] = bad

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        assert row[col_idx["price"]] == Decimal("0.55")  # the rest of the row is untouched
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        _, kwargs = sentry_alerts.events[0]
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "option_trades", "kind": "unusable_value_nulled"}
        assert kwargs["context"]["column"] == column
        assert kwargs["context"]["raw"] == str(bad)

    @pytest.mark.parametrize("absent", [None, ""], ids=repr)
    def test_an_absent_nullable_value_sends_nothing(
        self, handler, payload, col_idx, sentry_alerts, absent
    ):
        for column in (*_NULLABLE_DECIMALS, "open_interest"):
            payload[column] = absent

        row = handler._transform(payload)

        assert row is not None
        assert sentry_alerts.events == []

    def test_a_nullable_value_missing_from_the_frame_sends_nothing(
        self, handler, payload, sentry_alerts
    ):
        for column in (*_NULLABLE_DECIMALS, "open_interest"):
            del payload[column]

        assert handler._transform(payload) is not None
        assert sentry_alerts.events == []

    def test_a_burst_of_bad_frames_is_one_event_per_kind_per_window(
        self, handler, payload, sentry_alerts
    ):
        bad_price = {**payload, "price": "Infinity"}
        bad_nullable = {**payload, "underlying_price": "Infinity"}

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
        handler._transform({**payload, "size": "Infinity"})

        assert sentry_alerts.kinds == ["unusable_price_or_size"]

    def test_the_interval_ba_handlers_inherit_the_alert(self, payload, sentry_alerts):
        # They run this _transform before _observe, so a bad price is rejected there.
        assert SPXWIntervalBAHandler()._transform({**payload, "price": "NaN"}) is None

        assert sentry_alerts.kinds == ["unusable_price_or_size"]


# What the old helper turned into a 1970-ish row (0 in its int and string forms,
# a negative, one ms before 2000-01-01), raised on (OverflowError: the two
# non-finite spellings) or stored (2100-01-01, a row no cleanup ever deletes).
_IMPLAUSIBLE_STAMPS = [0, "0", -1, 946_684_799_999, float("inf"), "Infinity", 4_102_444_800_000]


def _warning_kinds(mock_log) -> list[str | None]:
    return [c.kwargs.get("kind") for c in mock_log.warning.call_args_list]


def _error_kinds(mock_log) -> list[str | None]:
    return [c.kwargs.get("kind") for c in mock_log.error.call_args_list]


class TestExecutedAtGuard:
    """executed_at / tape_time / timestamp go through utils.timestamps.parse_timestamp.

    It accepts [2000-01-01, now + 5 min] and returns None for anything else,
    including non-finite values, so an implausible stamp is rejected through the
    existing ``missing_executed_at`` log and never raises.
    """

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_STAMPS, ids=repr)
    def test_implausible_stamp_is_rejected_without_raising(self, handler, payload, bad):
        payload["executed_at"] = bad

        with (
            patch("handlers.option_trades.rate_limited_log") as mock_log,
            patch("handlers.base.capture_exception") as mock_capture,
        ):
            handler._add_row(payload)  # the path a frame takes; it reports a raise to Sentry

        assert handler._batch == []
        mock_capture.assert_not_called()
        assert _warning_kinds(mock_log) == ["missing_executed_at"]

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_STAMPS, ids=repr)
    def test_implausible_executed_at_falls_back_to_tape_time(self, handler, payload, col_idx, bad):
        payload["executed_at"] = bad
        payload["tape_time"] = _FIXTURE_MS + 1_500

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx["executed_at"]] == datetime(2026, 5, 1, 19, 25, 1, 500_000, tzinfo=UTC)

    @pytest.mark.parametrize("junk", ["", "not-a-number", None], ids=repr)
    def test_unparseable_executed_at_falls_back_to_tape_time(self, handler, payload, col_idx, junk):
        payload["executed_at"] = junk
        payload["tape_time"] = _FIXTURE_MS + 1_500

        row = handler._transform(payload)

        assert row[col_idx["executed_at"]] == datetime(2026, 5, 1, 19, 25, 1, 500_000, tzinfo=UTC)

    def test_aliases_are_tried_in_order_until_one_parses(self, handler, payload, col_idx):
        payload["executed_at"] = 0
        payload["tape_time"] = "Infinity"
        payload["timestamp"] = _FIXTURE_MS + 2_000

        row = handler._transform(payload)

        assert row[col_idx["executed_at"]] == datetime(2026, 5, 1, 19, 25, 2, tzinfo=UTC)

    def test_the_first_plausible_alias_wins(self, handler, payload, col_idx):
        payload["executed_at"] = 0
        payload["tape_time"] = _FIXTURE_MS + 1_000
        payload["timestamp"] = _FIXTURE_MS + 2_000

        row = handler._transform(payload)

        assert row[col_idx["executed_at"]] == datetime(2026, 5, 1, 19, 25, 1, tzinfo=UTC)

    def test_a_plausible_executed_at_beats_a_later_tape_time(self, handler, payload, col_idx):
        payload["tape_time"] = _FIXTURE_MS + 1_000

        row = handler._transform(payload)

        assert row[col_idx["executed_at"]] == _FIXTURE_TS

    @pytest.mark.parametrize("stamp", [_FIXTURE_MS + 123, str(_FIXTURE_MS + 123)], ids=repr)
    def test_in_window_int_and_digit_string_keep_millisecond_precision(
        self, handler, payload, col_idx, stamp
    ):
        payload["executed_at"] = stamp

        row = handler._transform(payload)

        assert row[col_idx["executed_at"]] == datetime(2026, 5, 1, 19, 25, 0, 123_000, tzinfo=UTC)

    def test_the_future_bound_follows_the_clock(self, handler, payload, col_idx):
        # Exactly the allowed skew ahead is accepted; one ms more is not. The
        # bound is the wall clock plus the skew, not a fixed far-future constant.
        payload["executed_at"] = _NOW_MS + MAX_FUTURE_SKEW_MS
        row = handler._transform(payload)
        assert row[col_idx["executed_at"]] == datetime(2026, 5, 1, 19, 35, 0, tzinfo=UTC)

        payload["executed_at"] = _NOW_MS + MAX_FUTURE_SKEW_MS + 1
        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None
        assert _warning_kinds(mock_log) == ["missing_executed_at"]

    def test_fractional_string_stamp_is_rejected(self, handler, payload):
        # UW sends integer milliseconds. The shared parser reads a string of
        # digits as epoch ms and anything else as ISO-8601, so a fractional
        # string is neither; the old helper truncated it. Pinned so a change to
        # the parser's contract shows up here.
        payload["executed_at"] = f"{_FIXTURE_MS}.5"

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None
        assert _warning_kinds(mock_log) == ["missing_executed_at"]

    def test_offset_aware_iso_stamp_is_accepted(self, handler, payload, col_idx):
        # 14:25:00.123 at -05:00 is 19:25:00.123Z. The old helper had no ISO path.
        payload["executed_at"] = "2026-05-01T14:25:00.123-05:00"

        row = handler._transform(payload)

        assert row[col_idx["executed_at"]] == datetime(2026, 5, 1, 19, 25, 0, 123_000, tzinfo=UTC)

    def test_rejection_log_carries_the_raw_stamps(self, handler, payload):
        # A units flip rejects every trade; the log line must show what UW sent.
        # The three values differ so a swapped or dropped one fails.
        payload["executed_at"] = 0
        payload["tape_time"] = "Infinity"
        payload["timestamp"] = -1

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        (call,) = mock_log.warning.call_args_list
        assert call.kwargs["scope"] == "option_trades"
        assert call.kwargs["kind"] == "missing_executed_at"
        assert "missing or implausible" in call.kwargs["message"]
        assert call.kwargs["extra"] == {
            "symbol": "SNDK260501C01175000",
            "executed_at": 0,
            "tape_time": "Infinity",
            "timestamp": -1,
        }

    def test_rejection_log_shows_absent_stamps_as_none(self, handler, payload):
        del payload["executed_at"]

        with patch("handlers.option_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        (call,) = mock_log.warning.call_args_list
        assert call.kwargs["extra"] == {
            "symbol": "SNDK260501C01175000",
            "executed_at": None,
            "tape_time": None,
            "timestamp": None,
        }


class TestBadStampCount:
    """A trade dropped for want of a usable stamp adds 1 to ``bad_stamps``, under its own handler.

    The count sits beside the ``missing_executed_at`` warning and nowhere else, so
    every other rejection, and a trade saved by a later alias, adds 0.
    """

    @pytest.fixture(autouse=True)
    def _clean_state(self):
        state.handlers.clear()
        yield
        state.handlers.clear()

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_STAMPS, ids=repr)
    def test_an_implausible_executed_at_adds_one(self, handler, payload, bad):
        payload["executed_at"] = bad

        handler._add_row(payload)  # the path a frame takes

        assert handler._batch == []
        assert state.handler("option_trades").bad_stamps == 1

    def test_an_absent_executed_at_adds_one(self, handler, payload):
        del payload["executed_at"]

        handler._add_row(payload)

        assert state.handler("option_trades").bad_stamps == 1

    def test_each_rejected_trade_adds_one(self, handler, payload):
        payload["executed_at"] = 0
        handler._add_row(payload)
        handler._add_row(payload)
        handler._add_row(payload)

        assert state.handler("option_trades").bad_stamps == 3

    def test_a_good_trade_adds_nothing(self, handler, payload):
        handler._add_row(payload)

        assert len(handler._batch) == 1
        assert state.handler("option_trades").bad_stamps == 0

    def test_a_trade_saved_by_tape_time_adds_nothing(self, handler, payload):
        payload["executed_at"] = 0
        payload["tape_time"] = _FIXTURE_MS + 1_500

        handler._add_row(payload)

        assert len(handler._batch) == 1
        assert state.handler("option_trades").bad_stamps == 0

    @pytest.mark.parametrize(
        ("field", "value"),
        [
            ("option_chain", None),  # no OCC symbol
            ("option_chain", "NOTANOCC"),
            ("id", "not-a-uuid"),
            ("price", "0"),
            ("size", 0),
        ],
        ids=["no-symbol", "bad-occ", "bad-id", "zero-price", "zero-size"],
    )
    def test_a_trade_rejected_for_another_reason_adds_nothing(self, handler, payload, field, value):
        payload[field] = value

        handler._add_row(payload)

        assert handler._batch == []
        assert state.handler("option_trades").bad_stamps == 0

    def test_an_interval_ba_handler_counts_under_its_own_name(self, payload):
        # Constructed first: each registers a zeroed row, as at boot.
        shared = OptionTradesHandler()
        spxw = SPXWIntervalBAHandler()
        payload["executed_at"] = 0

        spxw._add_row(payload)

        assert spxw.name == "option_trades:SPXW"
        assert state.handler("option_trades:SPXW").bad_stamps == 1
        assert state.handler(shared.name).bad_stamps == 0

    def test_an_interval_ba_handler_counts_a_good_trade_as_nothing(self, payload):
        spxw = SPXWIntervalBAHandler()

        spxw._add_row(payload)

        assert state.handler("option_trades:SPXW").bad_stamps == 0


class TestToUuid:
    """ws_trade_id coercion — the table's NOT NULL UNIQUE dedupe key."""

    def test_none_returns_none(self):
        assert _to_uuid(None) is None

    def test_empty_string_returns_none(self):
        assert _to_uuid("") is None

    def test_passthrough_existing_uuid(self):
        # Already-typed UUID is returned as-is, not re-parsed.
        u = UUID("12345678-1234-5678-1234-567812345678")
        assert _to_uuid(u) is u

    def test_uuid_string_parses(self):
        assert _to_uuid("12345678-1234-5678-1234-567812345678") == UUID(
            "12345678-1234-5678-1234-567812345678",
        )

    def test_garbage_string_returns_none(self):
        assert _to_uuid("not-a-uuid") is None


class TestQueueAndWriters:
    """The shared handler's queue size and flush concurrency.

    On 2026-11-12 its 50,000-row queue filled at the open and evicted 24,585
    trades while one writer was slower than arrivals. It now holds 200,000 and
    writes two batches at once. Spec: docs/superpowers/specs/
    uw-stream-open-drain-2026-11-14.md. The Interval B/A subclasses keep the
    defaults; test_interval_ba.py pins them.
    """

    @pytest.fixture(autouse=True)
    def _clean_state(self):
        state.handlers.clear()
        yield
        state.handlers.clear()

    def test_the_shared_handler_has_a_200_000_queue_and_two_writers(self):
        h = OptionTradesHandler()

        assert h.queue.maxsize == 200_000
        assert h.flush_concurrency == 2

    def test_the_shared_queue_size_does_not_follow_ws_queue_size(self, monkeypatch):
        monkeypatch.setattr(settings, "ws_queue_size", 10)

        assert OptionTradesHandler().queue.maxsize == 200_000

    async def test_a_full_queue_still_drops_the_oldest_and_counts_it(self, monkeypatch):
        monkeypatch.setattr(settings, "ws_backpressure_policy", "drop_oldest")
        h = OptionTradesHandler()
        for n in range(200_000):  # filled directly: enqueue would also record dedupe keys
            h.queue.put_nowait({"n": n})
        assert h.queue.full()
        metrics = state.handler(h.name)
        assert metrics.drop_count == 0

        await h.enqueue({"id": "f3f5e8c4-5a0e-4c3e-8d2b-6b1d6f2a9c10"})
        await h.enqueue({"id": "0c0a2d4e-7a5b-4d0c-9e3f-1a2b3c4d5e6f"})

        assert metrics.drop_count == 2
        assert h.queue.qsize() == 200_000
        assert h.queue.get_nowait() == {"n": 2}  # n=0 and n=1 were evicted
        assert metrics.interval_queue_hwm == 200_000


class TestFlushOrder:
    """``_flush`` inserts in ``ws_trade_id`` order.

    Two flushes now run at once, each one transaction of multi-row INSERTs that
    hold their unique-index entries until commit. Rows in arrival order let two
    transactions that share two ids (a trade and its cancel, which has the same
    id) take them in opposite order: an AB-BA deadlock. Postgres reports it as
    40P01, which db.py does not retry, so it would lose the whole batch.
    Sorting before the insert gives every transaction one lock order, as
    handlers/gex_strike_expiry.py does for its upserts.
    """

    @pytest.fixture(autouse=True)
    def _clean_state(self):
        state.handlers.clear()
        yield
        state.handlers.clear()

    @staticmethod
    def _row(handler, payload, trade_id: str, *, canceled: bool) -> tuple:
        row = handler._transform({**payload, "id": trade_id, "canceled": canceled})
        assert row is not None
        return row

    @pytest.mark.parametrize("handler_cls", [OptionTradesHandler, SPXWIntervalBAHandler])
    async def test_rows_reach_the_insert_in_trade_id_order_and_the_batch_is_left_alone(
        self, monkeypatch, payload, handler_cls
    ):
        inserts: list[list[tuple]] = []

        async def _record(*, table, columns, rows, conflict_cols) -> int:
            # Only the raw-tick write: an Interval B/A handler's first flush in a
            # process also writes its live-settings row to another table.
            if table == "ws_option_trades":
                inserts.append(rows)
            return len(rows)

        monkeypatch.setattr("handlers.option_trades.db.bulk_insert_ignore_conflict", _record)
        h = handler_cls()
        low = "00000000-0000-4000-8000-000000000001"
        mid = "7fffffff-0000-4000-8000-000000000002"
        high = "ffffffff-0000-4000-8000-000000000003"
        # Arrival order: high, low (the trade), mid, low again (its cancel).
        batch = [
            self._row(h, payload, high, canceled=False),
            self._row(h, payload, low, canceled=False),
            self._row(h, payload, mid, canceled=False),
            self._row(h, payload, low, canceled=True),
        ]
        arrival_order = list(batch)

        inserted = await h._flush(batch)

        assert inserted == 4
        assert len(inserts) == 1
        sent = inserts[0]
        assert [str(row[0]) for row in sent] == [low, low, mid, high]
        canceled_at = _COLUMNS.index("canceled")
        # Stable: a trade stays ahead of its same-id cancel.
        assert [row[canceled_at] for row in sent[:2]] == [False, True]
        # The caller's list is a different object and unchanged: Interval B/A
        # and drain() keep referring to theirs.
        assert sent is not batch
        assert batch == arrival_order
        assert all(a is b for a, b in zip(batch, arrival_order, strict=True))
