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
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pytest

from handlers.off_lit_trades import (
    _COLUMNS,
    OffLitTradesHandler,
    _in_ct_session,
    _parse_date,
    _parse_iso,
    _to_decimal,
)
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

_INT32_MAX = 2**31 - 1
_INT32_MIN = -(2**31)
_INT64_MAX = 2**63 - 1
_INT64_MIN = -(2**63)

# Values an INTEGER column cannot hold: the two infinities (a string, since
# orjson rejects a bare one; the old helper raised OverflowError on them), a float
# infinity, one past each edge of int32, and a string far past it.
_NOT_AN_INT32_COLUMN_VALUE = [
    "Infinity",
    "-Infinity",
    float("inf"),
    _INT32_MAX + 1,
    str(_INT32_MAX + 1),
    _INT32_MIN - 1,
    "1e10",
    "1e400",
]


class TestIntegerColumns:
    @pytest.mark.parametrize("bad", _NOT_AN_INT32_COLUMN_VALUE, ids=repr)
    def test_a_size_the_column_cannot_hold_rejects_the_print(self, handler, payload, bad):
        # size is INTEGER NOT NULL, so it rejects through invalid_price_or_size,
        # as an unparseable one does, rather than raising or failing the bind.
        payload["size"] = bad

        with patch("handlers.off_lit_trades.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _warning_kinds(mock_log) == ["invalid_price_or_size"]
        # The log already carries the raw size, which is what shows the value.
        assert mock_log.warning.call_args.kwargs["extra"]["size"] == bad

    def test_the_largest_int32_size_is_kept(self, handler, payload):
        payload["size"] = _INT32_MAX
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx["size"]] == _INT32_MAX
        assert row[idx["premium"]] == Decimal("585.42") * _INT32_MAX

    @pytest.mark.parametrize("field", ["nbbo_bid_quantity", "nbbo_ask_quantity"])
    @pytest.mark.parametrize("bad", _NOT_AN_INT32_COLUMN_VALUE, ids=repr)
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
    @pytest.mark.parametrize("edge", [_INT32_MAX, _INT32_MIN])
    def test_a_quote_size_at_an_int32_edge_is_kept(self, handler, payload, field, edge):
        payload[field] = edge
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx[field]] == edge

    @pytest.mark.parametrize(
        "bad",
        ["Infinity", "-Infinity", float("inf"), _INT64_MAX + 1, str(_INT64_MIN - 1), "1e30"],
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

    @pytest.mark.parametrize("kept", [_INT32_MAX + 1, _INT64_MAX, _INT64_MIN, "5000000000"])
    def test_a_volume_past_int32_is_kept_because_the_column_is_bigint(self, handler, payload, kept):
        payload["volume"] = kept
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx["volume"]] == int(kept)

    def test_an_infinity_does_not_reach_the_exception_report(self, handler, payload):
        payload["size"] = "Infinity"

        with patch("handlers.base.capture_exception") as capture:
            handler._add_row(payload)

        capture.assert_not_called()
        assert handler._batch == []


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


class TestExecutedAtGuard:
    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_ISO, ids=repr)
    def test_implausible_stamp_is_rejected_without_raising(self, handler, payload, bad):
        payload["executed_at"] = bad

        with (
            patch("handlers.off_lit_trades.rate_limited_log") as mock_log,
            patch("handlers.base.capture_exception") as mock_capture,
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
    def test_to_decimal_handles_string(self):
        assert _to_decimal("150.25") == Decimal("150.25")

    def test_to_decimal_handles_number(self):
        assert _to_decimal(150.25) == Decimal("150.25")

    def test_to_decimal_returns_none_for_empty(self):
        assert _to_decimal(None) is None
        assert _to_decimal("") is None

    def test_to_decimal_returns_none_for_garbage(self):
        assert _to_decimal("abc") is None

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
