"""Unit tests for FlowAlertsHandler._transform, and the ``last_written_at`` write clock it has.

DB writes are not exercised here, except that the clock tests mock the insert at the
module boundary and run it through ``Handler._safe_flush``, which moves the clock (the base
class's own mechanics are in ``test_flush_isolation.py`` and ``test_flush_hold.py``). The
writes themselves are covered by the soak
window described in
docs/superpowers/specs/uw-cron-to-websocket-migration-2026-05-02.md
where daemon and cron co-write the same data and a parity report is
generated.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID

import asyncpg.exceptions
import pytest

import db
import sentry_setup
from conftest import (
    INT32_MAX,
    INT32_MIN,
    NOT_AN_INT32_COLUMN_VALUE,
    NOT_ANY_NUMERIC_COLUMN_VALUE,
    largest_in_numeric_column,
    past_the_numeric_column,
)
from handlers.base import Handler
from handlers.flow_alerts import (
    _COLUMNS,
    FlowAlertsHandler,
    _to_bool,
    _to_uuid,
)

_FIXTURE_PATH = Path(__file__).parent / "fixtures" / "flow_alerts_sample.json"


@pytest.fixture
def payload() -> dict:
    with open(_FIXTURE_PATH) as f:
        return json.load(f)


@pytest.fixture
def handler() -> FlowAlertsHandler:
    return FlowAlertsHandler()


class TestTransform:
    def test_returns_tuple_with_correct_arity(self, handler, payload):
        row = handler._transform(payload)
        assert row is not None
        assert len(row) == len(_COLUMNS)

    def test_parsed_ticker_and_issue_type(self, handler, payload):
        row = handler._transform(payload)
        # Column index lookups via name.
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["ticker"]] == "DIA"
        assert row[idx["issue_type"]] == "ETF"  # DIA is in the lookup

    def test_parsed_occ_fields(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["expiry"]] == date(2024, 10, 18)
        assert row[idx["strike"]] == Decimal("415.000")
        assert row[idx["option_type"]] == "C"
        # Original symbol preserved verbatim for /option-contract/{symbol}/* lookups.
        assert row[idx["option_chain"]] == "DIA241018C00415000"

    def test_created_at_from_executed_at_ms_epoch(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        # 1726670212748 ms = 2024-09-18T14:36:52.748+00:00
        ts = row[idx["created_at"]]
        assert isinstance(ts, datetime)
        assert ts.tzinfo is not None
        # Sanity check: same to-the-second value the fixture encodes.
        assert ts == datetime(2024, 9, 18, 14, 36, 52, 748000, tzinfo=UTC)

    def test_string_priced_fields_become_decimal(self, handler, payload):
        # `bid` and `ask` arrive as strings on the wire even though the
        # rest of the numerics are JSON numbers.
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert row[idx["bid"]] == Decimal("7.15")
        assert row[idx["ask"]] == Decimal("7.3")

    def test_raw_payload_round_trips(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        # The raw payload is stored as a dict for asyncpg's JSONB codec.
        assert row[idx["raw_payload"]] is payload


class TestTransformRejection:
    def test_missing_option_chain_returns_none(self, handler, payload):
        del payload["option_chain"]
        assert handler._transform(payload) is None

    def test_malformed_option_chain_returns_none(self, handler, payload):
        payload["option_chain"] = "NOTANOCC"
        assert handler._transform(payload) is None

    def test_missing_executed_at_returns_none(self, handler, payload):
        # `end_time` is the fallback for `created_at`, so it goes too: with
        # both gone there is nothing to stamp the row with.
        del payload["executed_at"]
        del payload["end_time"]
        assert handler._transform(payload) is None

    def test_missing_id_returns_none(self, handler, payload):
        # ws_alert_id is the table's NOT NULL UNIQUE key; missing UUID
        # must reject the row rather than risk a NULL violation later.
        del payload["id"]
        assert handler._transform(payload) is None

    def test_malformed_id_returns_none(self, handler, payload):
        payload["id"] = "not-a-uuid"
        assert handler._transform(payload) is None

    def test_ws_alert_id_is_typed_uuid(self, handler, payload):
        row = handler._transform(payload)
        idx = {name: i for i, name in enumerate(_COLUMNS)}
        assert isinstance(row[idx["ws_alert_id"]], UUID)


# ----------------------------------------------------------------------
# Integer columns: all eleven are nullable INTEGER, so a value the column cannot
# hold is written as NULL and never rejects the alert or raises. (It is reported to
# Sentry once a minute; see TestSentryForUnusableValues.)
# ----------------------------------------------------------------------

_INTEGER_COLUMNS = [
    "volume",
    "total_size",
    "open_interest",
    "trade_count",
    "expiry_count",
    "ask_vol",
    "bid_vol",
    "no_side_vol",
    "mid_vol",
    "multi_vol",
    "stock_multi_vol",
]


class TestIntegerColumns:
    @pytest.mark.parametrize("column", _INTEGER_COLUMNS)
    @pytest.mark.parametrize("bad", NOT_AN_INT32_COLUMN_VALUE, ids=repr)
    def test_a_value_the_column_cannot_hold_is_written_as_null(self, handler, payload, column, bad):
        payload[column] = bad
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        with patch("handlers.flow_alerts.rate_limited_log") as mock_log:
            row = handler._transform(payload)

        assert row is not None
        assert row[idx[column]] is None
        assert mock_log.warning.call_count == 0
        # The other integer columns are untouched.
        for other in _INTEGER_COLUMNS:
            if other != column:
                assert row[idx[other]] == payload.get(other)

    @pytest.mark.parametrize("column", _INTEGER_COLUMNS)
    @pytest.mark.parametrize("edge", [INT32_MAX, INT32_MIN])
    def test_a_value_at_an_int32_edge_is_kept(self, handler, payload, column, edge):
        payload[column] = edge
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx[column]] == edge

    def test_an_infinity_does_not_reach_the_exception_report(self, handler, payload):
        payload["open_interest"] = "Infinity"

        with patch("sentry_setup.capture_exception") as capture:
            handler._add_row(payload)

        capture.assert_not_called()
        assert len(handler._batch) == 1


# ----------------------------------------------------------------------
# Decimal columns: all eight are nullable NUMERIC, so a value the column cannot
# hold is written as NULL and never rejects the alert or raises, and is reported to
# Sentry once a minute like an integer one. The
# precision and scale are the migration's (#108, uw-stream/sql/001_ws_flow_alerts.sql).
# ----------------------------------------------------------------------

_DECIMAL_TYPES = {
    "price": (12, 4),
    "underlying_price": (12, 4),
    "bid": (12, 4),
    "ask": (12, 4),
    "total_premium": (18, 2),
    "total_ask_side_prem": (18, 2),
    "total_bid_side_prem": (18, 2),
    "volume_oi_ratio": (10, 4),
}
_DECIMAL_COLUMNS = list(_DECIMAL_TYPES)
# Every (column, bad value) pair, each past its own column.
_BAD_DECIMALS = [
    (column, bad)
    for column, (precision, scale) in _DECIMAL_TYPES.items()
    for bad in [*NOT_ANY_NUMERIC_COLUMN_VALUE, *past_the_numeric_column(precision, scale)]
]


class TestDecimalColumns:
    @pytest.mark.parametrize(("column", "bad"), _BAD_DECIMALS, ids=repr)
    def test_a_value_the_column_cannot_hold_is_written_as_null(self, handler, payload, column, bad):
        others = {c: payload[c] for c in _DECIMAL_COLUMNS if c != column}
        payload[column] = bad
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        with patch("handlers.flow_alerts.rate_limited_log") as mock_log:
            row = handler._transform(payload)

        assert row is not None
        assert row[idx[column]] is None
        assert mock_log.warning.call_count == 0
        # The other decimal columns are untouched.
        for other, sent in others.items():
            assert row[idx[other]] == Decimal(str(sent))

    @pytest.mark.parametrize("column", _DECIMAL_COLUMNS)
    def test_the_largest_value_the_column_holds_is_kept(self, handler, payload, column):
        payload[column] = largest_in_numeric_column(*_DECIMAL_TYPES[column])
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx[column]] == Decimal(payload[column])

    @pytest.mark.parametrize("column", _DECIMAL_COLUMNS)
    def test_a_value_with_more_places_than_the_scale_is_kept_unrounded(
        self, handler, payload, column
    ):
        payload[column] = "1.23456789"
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row[idx[column]].as_tuple() == Decimal("1.23456789").as_tuple()

    @pytest.mark.parametrize("column", _DECIMAL_COLUMNS)
    @pytest.mark.parametrize("nan", ["NaN", "sNaN", "-nan", float("nan")], ids=repr)
    def test_a_nan_is_written_as_null_and_the_alert_is_kept(
        self, handler, payload, sentry_alerts, column, nan
    ):
        # Postgres would store a NaN, but the owner decided on 2026-12-18 (open question
        # 6 of the spec) that it is not stored: it is NULL, as any value no column can
        # hold is, and reported once a minute like one.
        payload[column] = nan
        idx = {name: i for i, name in enumerate(_COLUMNS)}

        row = handler._transform(payload)

        assert row is not None
        assert row[idx[column]] is None
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        assert sentry_alerts.events[0][1]["context"]["column"] == column
        assert sentry_alerts.events[0][1]["context"]["raw"] == str(nan)

    @pytest.mark.parametrize("column", _DECIMAL_COLUMNS)
    @pytest.mark.parametrize("bad", ["NaN", "sNaN", "Infinity", "1e1000000"], ids=repr)
    def test_a_bad_decimal_does_not_reach_the_exception_report(self, handler, payload, column, bad):
        payload[column] = bad

        with patch("sentry_setup.capture_exception") as capture:
            handler._add_row(payload)

        capture.assert_not_called()
        assert len(handler._batch) == 1


# ----------------------------------------------------------------------
# Sentry: every one of those columns is nullable, so a value no column can hold is
# written as NULL and the alert is kept, and each such value that was sent is reported
# once a minute (``utils.unusable``, ``unusable_value_nulled``). The flow-alerts handler
# rejects no alert for a number, so this is its only error kind.
# ----------------------------------------------------------------------

_BAD_FOR_ANY_COLUMN = ["Infinity", "not-a-number", "1e400"]


class TestSentryForUnusableValues:
    @pytest.mark.parametrize("column", [*_INTEGER_COLUMNS, *_DECIMAL_COLUMNS])
    @pytest.mark.parametrize("bad", _BAD_FOR_ANY_COLUMN, ids=repr)
    def test_an_unusable_value_is_written_as_null_with_one_sentry_error(
        self, handler, payload, sentry_alerts, column, bad
    ):
        payload[column] = bad

        row = handler._transform(payload)

        assert row is not None
        assert row[_COL[column]] is None
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        message, kwargs = sentry_alerts.events[0]
        assert message == "flow-alerts value no column can hold, written as NULL"
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "flow-alerts", "kind": "unusable_value_nulled"}
        assert kwargs["context"]["column"] == column
        assert kwargs["context"]["raw"] == bad

    @pytest.mark.parametrize(("column", "bad"), _BAD_DECIMALS, ids=repr)
    def test_a_value_past_its_own_column_is_reported_with_that_column(
        self, handler, payload, sentry_alerts, column, bad
    ):
        payload[column] = bad

        handler._transform(payload)

        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        assert sentry_alerts.events[0][1]["context"]["column"] == column

    @pytest.mark.parametrize("absent", [None, ""], ids=repr)
    def test_an_absent_value_in_every_column_sends_nothing(
        self, handler, payload, sentry_alerts, absent
    ):
        for column in [*_INTEGER_COLUMNS, *_DECIMAL_COLUMNS]:
            payload[column] = absent

        row = handler._transform(payload)

        assert row is not None
        assert sentry_alerts.events == []

    def test_a_column_missing_from_the_frame_sends_nothing(self, handler, payload, sentry_alerts):
        for column in [*_INTEGER_COLUMNS, *_DECIMAL_COLUMNS]:
            payload.pop(column, None)

        assert handler._transform(payload) is not None
        assert sentry_alerts.events == []

    def test_the_fixture_alert_sends_nothing(self, handler, payload, sentry_alerts):
        assert handler._transform(payload) is not None
        assert sentry_alerts.events == []

    def test_a_burst_of_bad_frames_is_one_event_per_window(self, handler, payload, sentry_alerts):
        for column in [*_INTEGER_COLUMNS, *_DECIMAL_COLUMNS]:
            for _ in range(5):
                handler._transform({**payload, column: "Infinity"})

        assert sentry_alerts.kinds == ["unusable_value_nulled"]  # 95 bad values, one event

        sentry_alerts.advance(61.0)
        handler._transform({**payload, "price": "Infinity"})
        assert sentry_alerts.kinds == ["unusable_value_nulled"] * 2

    def test_a_second_bad_frame_inside_the_window_sends_no_second_event(
        self, handler, payload, sentry_alerts
    ):
        handler._transform({**payload, "price": "Infinity"})
        sentry_alerts.advance(30.0)
        handler._transform({**payload, "volume": "Infinity"})

        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        assert sentry_alerts.events[0][1]["context"]["column"] == "price"  # the head's

    def test_the_raw_value_is_cut_to_200_characters(self, handler, payload, sentry_alerts):
        handler._transform({**payload, "price": "9" * 5000})

        assert sentry_alerts.events[0][1]["context"]["raw"] == "9" * 200

    def test_a_rejected_alert_is_a_warning_and_sends_nothing(
        self, handler, payload, sentry_alerts, service_log_records
    ):
        del payload["option_chain"]

        assert handler._transform(payload) is None

        assert sentry_alerts.events == []
        assert [r.kind for r in service_log_records if r.levelno == logging.WARNING] == [
            "missing_option_chain"
        ]


# ----------------------------------------------------------------------
# Timestamp guard: every epoch field goes through utils.timestamps.parse_timestamp
# ----------------------------------------------------------------------

# What the old helper turned into 1970 (0 in its int, string and float forms, a
# negative, one ms before 2000-01-01) or crashed on (OverflowError: the two
# non-finite spellings).
_IMPLAUSIBLE_EPOCHS = [0, "0", 0.0, -1, 946_684_799_999, float("inf"), "Infinity"]

# The fixture's executed_at and end_time: 2024-09-18T14:36:52.748Z.
_FIXTURE_TS = datetime(2024, 9, 18, 14, 36, 52, 748000, tzinfo=UTC)
_COL = {name: i for i, name in enumerate(_COLUMNS)}


def _warning_kinds(mock_log) -> list[str | None]:
    return [c.kwargs.get("kind") for c in mock_log.warning.call_args_list]


@pytest.mark.parametrize("bad", _IMPLAUSIBLE_EPOCHS, ids=repr)
def test_flow_alert_implausible_executed_at_falls_back_to_end_time(handler, payload, bad):
    payload["executed_at"] = bad

    row = handler._transform(payload)

    assert row is not None
    assert row[_COL["created_at"]] == _FIXTURE_TS
    assert row[_COL["end_time"]] == _FIXTURE_TS


@pytest.mark.parametrize("bad", _IMPLAUSIBLE_EPOCHS, ids=repr)
def test_flow_alert_implausible_executed_at_and_end_time_is_rejected(handler, payload, bad):
    payload["executed_at"] = bad
    payload["end_time"] = bad

    with patch("handlers.flow_alerts.rate_limited_log") as mock_log:
        assert handler._transform(payload) is None

    assert _warning_kinds(mock_log) == ["missing_executed_at"]


@pytest.mark.parametrize("bad", _IMPLAUSIBLE_EPOCHS, ids=repr)
def test_flow_alert_out_of_window_start_and_end_time_become_null(handler, payload, bad):
    payload["start_time"] = bad
    payload["end_time"] = bad

    row = handler._transform(payload)

    assert row is not None
    assert row[_COL["start_time"]] is None
    assert row[_COL["end_time"]] is None
    # executed_at is in the window, so created_at is untouched by its siblings.
    assert row[_COL["created_at"]] == _FIXTURE_TS


def test_flow_alert_created_at_prefers_executed_at_over_end_time(handler, payload):
    # The fixture's executed_at equals its end_time, which cannot tell the two
    # apart, so give end_time a later value.
    payload["end_time"] = 1726670299999

    row = handler._transform(payload)

    assert row[_COL["created_at"]] == _FIXTURE_TS
    assert row[_COL["end_time"]] == datetime(2024, 9, 18, 14, 38, 19, 999000, tzinfo=UTC)


def test_flow_alert_missing_executed_at_falls_back_to_end_time(handler, payload):
    del payload["executed_at"]

    row = handler._transform(payload)

    assert row is not None
    assert row[_COL["created_at"]] == _FIXTURE_TS


def test_flow_alert_digit_string_epoch_is_accepted(handler, payload):
    payload["executed_at"] = "1726670212748"
    del payload["end_time"]

    row = handler._transform(payload)

    assert row[_COL["created_at"]] == _FIXTURE_TS


@pytest.mark.parametrize("junk", ["not-a-number", "", None], ids=repr)
def test_flow_alert_unparseable_executed_at_falls_back_to_end_time(handler, payload, junk):
    payload["executed_at"] = junk

    row = handler._transform(payload)

    assert row[_COL["created_at"]] == _FIXTURE_TS


def test_flow_alert_fractional_string_epoch_is_rejected(handler, payload):
    # UW sends integer milliseconds. The shared parser reads a string of digits
    # as epoch ms and anything else as ISO-8601, so a fractional string is
    # neither: the field is treated as missing, where the old helper truncated
    # it. Pinned so a change to the parser's contract shows up here.
    fractional = "1726670327692.5"
    payload["executed_at"] = fractional
    payload["start_time"] = fractional

    row = handler._transform(payload)

    assert row[_COL["created_at"]] == _FIXTURE_TS  # fell back to end_time
    assert row[_COL["start_time"]] is None

    del payload["end_time"]
    with patch("handlers.flow_alerts.rate_limited_log") as mock_log:
        assert handler._transform(payload) is None
    assert _warning_kinds(mock_log) == ["missing_executed_at"]


def test_flow_alert_offset_aware_iso_executed_at_is_accepted(handler, payload):
    # The parser reads an offset-aware ISO string as that instant. 09:36:52.748
    # at -05:00 is the fixture's 14:36:52.748Z. end_time is removed so the
    # fallback cannot produce the same answer.
    payload["executed_at"] = "2024-09-18T09:36:52.748-05:00"
    del payload["end_time"]

    row = handler._transform(payload)

    assert row[_COL["created_at"]] == _FIXTURE_TS


def test_flow_alert_naive_iso_executed_at_falls_back_to_end_time(handler, payload):
    # A naive time has no defensible zone, so it counts as missing. end_time
    # is given a later value: had the naive string been read as UTC,
    # created_at would be the fixture time, not end_time's.
    payload["executed_at"] = "2024-09-18T14:36:52.748"
    payload["end_time"] = 1726670299999

    row = handler._transform(payload)

    assert row[_COL["created_at"]] == datetime(2024, 9, 18, 14, 38, 19, 999000, tzinfo=UTC)


def test_flow_alert_rejection_log_carries_the_raw_stamps(handler, payload):
    # A units flip drops every alert; the log line must show what UW sent. The
    # two values differ so a swapped pair would fail.
    payload["executed_at"] = 0
    payload["end_time"] = "Infinity"

    with patch("handlers.flow_alerts.rate_limited_log") as mock_log:
        assert handler._transform(payload) is None

    (call,) = mock_log.warning.call_args_list
    assert call.kwargs["kind"] == "missing_executed_at"
    assert "implausible" in call.kwargs["message"]
    assert call.kwargs["extra"] == {
        "symbol": "DIA241018C00415000",
        "executed_at": 0,
        "end_time": "Infinity",
    }


class TestBadStampCount:
    """An alert dropped because neither ``executed_at`` nor ``end_time`` is usable adds 1 to
    ``bad_stamps``. One saved by the ``end_time`` fallback adds 0, and so does any other rejection.
    """

    @pytest.fixture(autouse=True)
    def _clean_state(self):
        from state import state

        state.handlers.clear()
        yield
        state.handlers.clear()

    @staticmethod
    def _bad_stamps() -> int:
        from state import state

        return state.handler("flow-alerts").bad_stamps

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_EPOCHS, ids=repr)
    def test_both_stamps_implausible_adds_one(self, handler, payload, bad):
        payload["executed_at"] = bad
        payload["end_time"] = bad

        handler._add_row(payload)  # the path a frame takes

        assert handler._batch == []
        assert self._bad_stamps() == 1

    def test_both_stamps_absent_adds_one(self, handler, payload):
        del payload["executed_at"]
        del payload["end_time"]

        handler._add_row(payload)

        assert self._bad_stamps() == 1

    def test_each_rejected_alert_adds_one(self, handler, payload):
        del payload["executed_at"]
        del payload["end_time"]
        for _ in range(3):
            handler._add_row(payload)

        assert self._bad_stamps() == 3

    def test_a_good_alert_adds_nothing(self, handler, payload):
        handler._add_row(payload)

        assert len(handler._batch) == 1
        assert self._bad_stamps() == 0

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_EPOCHS, ids=repr)
    def test_an_alert_saved_by_end_time_adds_nothing(self, handler, payload, bad):
        payload["executed_at"] = bad  # end_time is still the fixture's good stamp

        handler._add_row(payload)

        assert len(handler._batch) == 1
        assert self._bad_stamps() == 0

    @pytest.mark.parametrize(
        ("field", "value"),
        [("option_chain", None), ("option_chain", "NOTANOCC"), ("id", "not-a-uuid")],
        ids=["no-symbol", "bad-occ", "bad-id"],
    )
    def test_an_alert_rejected_for_another_reason_adds_nothing(
        self, handler, payload, field, value
    ):
        payload[field] = value

        handler._add_row(payload)

        assert handler._batch == []
        assert self._bad_stamps() == 0


class TestTypeCoercion:
    @pytest.mark.parametrize(
        "v,expected",
        [
            (None, None),
            (True, True),
            (False, False),
            ("true", True),
            ("FALSE", False),
            ("1", True),
            ("0", False),
            (1, True),
            (0, False),
            ("garbage", None),
        ],
    )
    def test_to_bool(self, v, expected):
        assert _to_bool(v) == expected

    @pytest.mark.parametrize(
        "v,expected",
        [
            ("29ed5829-e4ce-4934-876b-51985d2f9b70", UUID("29ed5829-e4ce-4934-876b-51985d2f9b70")),
            (
                UUID("29ed5829-e4ce-4934-876b-51985d2f9b70"),
                UUID("29ed5829-e4ce-4934-876b-51985d2f9b70"),
            ),
            (None, None),
            ("", None),
            ("not-a-uuid", None),
            (12345, None),
        ],
    )
    def test_to_uuid(self, v, expected):
        assert _to_uuid(v) == expected


# ----------------------------------------------------------------------
# last_written_at: the wall-clock time the handler last landed a write, the clock every
# ``Handler`` has. The rollups' flow-alerts silence alarm reads this handler's as the
# channel's clock. ``Handler._safe_flush`` moves it, not ``_flush``.
# ----------------------------------------------------------------------

_WRITTEN_AT = datetime(2026, 12, 16, 15, 0, 5, tzinfo=UTC)


@pytest.fixture
def insert(monkeypatch) -> AsyncMock:
    """``db.bulk_insert_ignore_conflict`` mocked at the module boundary: every row written."""
    mock = AsyncMock(side_effect=lambda **kwargs: len(kwargs["rows"]))
    monkeypatch.setattr(db, "bulk_insert_ignore_conflict", mock)
    return mock


@pytest.fixture
def wall_clock():
    """``datetime.now(UTC)`` as ``handlers.base`` reads it, pinned at ``_WRITTEN_AT``.

    The mock's ``now.return_value`` can be reassigned to move the clock.
    """
    with patch("handlers.base.datetime") as module_datetime:
        module_datetime.now.return_value = _WRITTEN_AT
        yield module_datetime


def test_last_written_at_is_none_before_any_flush(handler):
    assert handler.last_written_at is None


async def test_a_successful_flush_stamps_the_wall_clock(handler, payload, insert, wall_clock):
    from state import state

    rows = [handler._transform(payload)]
    counted = state.handler(handler.name).write_count

    await handler._safe_flush(rows)

    assert handler.last_written_at == _WRITTEN_AT
    # What the insert returned still counts as written.
    assert state.handler(handler.name).write_count == counted + 1
    insert.assert_awaited_once()
    assert insert.await_args.kwargs["table"] == "ws_flow_alerts"
    assert insert.await_args.kwargs["rows"] is rows


async def test_a_flush_of_rows_the_table_already_had_still_counts(
    handler, payload, monkeypatch, wall_clock
):
    # ON CONFLICT DO NOTHING wrote 0 rows, but the channel delivered them: it is alive.
    monkeypatch.setattr(db, "bulk_insert_ignore_conflict", AsyncMock(return_value=0))

    await handler._safe_flush([handler._transform(payload)])

    assert handler.last_written_at == _WRITTEN_AT


async def test_a_later_flush_moves_the_stamp_forward(handler, payload, insert, wall_clock):
    await handler._safe_flush([handler._transform(payload)])
    later = _WRITTEN_AT + timedelta(minutes=2)
    wall_clock.now.return_value = later

    await handler._safe_flush([handler._transform(payload)])

    assert handler.last_written_at == later


# Neither error is an outage (this handler holds those and would wait, so nothing would fail)
# nor row data (it would split): the flush is lost, which is what the stamp must not follow.
# A statement timeout is 57014, not a ``TimeoutError``, which is an outage.
@pytest.mark.parametrize(
    "make_error",
    [
        pytest.param(lambda: RuntimeError("insert failed"), id="RuntimeError"),
        pytest.param(
            lambda: asyncpg.exceptions.QueryCanceledError(
                "canceling statement due to statement timeout"
            ),
            id="QueryCanceledError-57014",
        ),
    ],
)
@pytest.mark.parametrize("earlier", [False, True], ids=["no-stamp-yet", "a-stamp-already"])
async def test_a_flush_that_raises_leaves_the_stamp_alone(
    handler, payload, insert, monkeypatch, wall_clock, earlier, make_error
):
    if earlier:
        await handler._safe_flush([handler._transform(payload)])
    before = handler.last_written_at
    assert (before is not None) is earlier
    monkeypatch.setattr(db, "bulk_insert_ignore_conflict", AsyncMock(side_effect=make_error()))
    wall_clock.now.return_value = _WRITTEN_AT + timedelta(minutes=9)

    # _safe_flush reports the error and carries on.
    with patch("sentry_setup.capture_exception") as capture:
        await handler._safe_flush([handler._transform(payload)])

    capture.assert_called_once()
    assert handler.last_written_at == before


# ----------------------------------------------------------------------
# column_filled_at: for each column a handler names in ``watched_columns``, the time a landed
# write last carried a value in it. ``_mark_written`` moves it beside the write clock, and the
# rollups' empty-column check reads it.
# ----------------------------------------------------------------------


class _Watching(Handler):
    """A handler watching two columns, at places 1 and 2 of its row tuple."""

    watched_columns = (("alpha", 1), ("beta", 2))

    def _transform(self, payload: dict) -> tuple | None:
        return None

    async def _flush(self, rows: list[tuple]) -> int:
        return len(rows)


def test_a_handler_watches_no_column_unless_it_names_them(handler):
    assert Handler.watched_columns == ()
    assert FlowAlertsHandler.watched_columns == ()
    assert handler.column_filled_at == {}


def test_column_filled_at_has_one_key_per_watched_column_and_starts_with_no_value():
    watching = _Watching(name="watching")

    assert watching.column_filled_at == {"alpha": None, "beta": None}


@pytest.mark.parametrize(
    ("rows", "filled"),
    [
        pytest.param([(1, None, None)], [], id="a-row-with-no-value"),
        pytest.param([(1, "x", None)], ["alpha"], id="a-value-in-one-column"),
        pytest.param([(1, None, 0)], ["beta"], id="zero-is-a-value"),
        pytest.param([(1, "x", "y")], ["alpha", "beta"], id="a-value-in-both"),
        pytest.param(
            [(1, None, None), (2, None, None), (3, None, "y")],
            ["beta"],
            id="a-value-only-in-the-last-row",
        ),
    ],
)
def test_mark_written_moves_a_column_clock_only_for_a_value(wall_clock, rows, filled):
    watching = _Watching(name="watching")

    watching._mark_written(rows)

    assert watching.last_written_at == _WRITTEN_AT  # the write clock moves for any write
    assert watching.column_filled_at == {
        "alpha": _WRITTEN_AT if "alpha" in filled else None,
        "beta": _WRITTEN_AT if "beta" in filled else None,
    }


def test_a_later_write_with_no_value_leaves_the_column_clock_where_it_was(wall_clock):
    watching = _Watching(name="watching")
    watching._mark_written([(1, "x", None)])
    wall_clock.now.return_value = _WRITTEN_AT + timedelta(minutes=3)

    watching._mark_written([(2, None, None)])

    assert watching.last_written_at == _WRITTEN_AT + timedelta(minutes=3)
    assert watching.column_filled_at == {"alpha": _WRITTEN_AT, "beta": None}


class _LookedPastTheValue(tuple):
    """A row that fails the test when anything reads a column of it."""

    def __getitem__(self, index):
        raise AssertionError("a column was read in a row after every watched column had a value")


def test_mark_written_reads_the_clock_once_and_stops_at_the_first_value(wall_clock):
    watching = _Watching(name="watching")
    rows = [(1, "x", "y"), _LookedPastTheValue((2, "x", "y"))]

    watching._mark_written(rows)

    assert wall_clock.now.call_count == 1
    assert watching.column_filled_at == {"alpha": _WRITTEN_AT, "beta": _WRITTEN_AT}


# ----------------------------------------------------------------------
# Phase 1 / H4: Handler.drain()
# ----------------------------------------------------------------------


class _DrainTestHandler:
    """Tiny concrete Handler that records every flushed batch.

    Imported lazily inside the test module to avoid pulling the abstract
    ``Handler`` into the FlowAlertsHandler class scope above.
    """

    pass


@pytest.mark.asyncio
async def test_drain_flushes_in_memory_batch_and_remaining_queue(monkeypatch):
    """Regression for H4: SIGTERM must not silently drop the in-memory
    batch or items still in the queue. ``Handler.drain()`` should pull
    everything together and call ``_safe_flush`` exactly once with the
    combined rows.
    """
    import asyncio as _asyncio

    from config import settings
    from handlers.base import Handler
    from state import state

    state.handlers.clear()

    class _RecordingHandler(Handler):
        def __init__(self, name: str = "drain-test") -> None:
            super().__init__(name=name)
            self.flush_calls: list[list[tuple]] = []

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> None:
            # Copy the list so subsequent mutations in run() don't
            # affect the recorded snapshot.
            self.flush_calls.append(list(rows))

    monkeypatch.setattr(settings, "ws_queue_size", 16)

    h = _RecordingHandler()

    # Simulate steady-state where ``run()`` already accumulated a partial
    # batch (rows 0 + 1) below the size threshold, AND there are still
    # 3 unprocessed payloads sitting in the queue.
    h._batch = [(0,), (1,)]
    for seq in range(2, 5):
        h.queue.put_nowait({"seq": seq})

    # Mark _stopped so drain() doesn't wait for run() (we never started
    # it — this test is for the drain path in isolation).
    h._stopped.set()

    flushed = await h.drain()

    # All 5 rows (2 in-memory + 3 from queue) flushed in one call.
    assert flushed == 5
    assert len(h.flush_calls) == 1
    assert h.flush_calls[0] == [(0,), (1,), (2,), (3,), (4,)]
    # Queue is now empty and the in-memory batch was reset.
    assert h.queue.qsize() == 0
    assert h._batch == []

    state.handlers.clear()
    _ = _asyncio  # silence unused-import for linters

    # Reference _DrainTestHandler so ruff doesn't flag it (placeholder
    # documenting where future drain tests go).
    _ = _DrainTestHandler


@pytest.mark.asyncio
async def test_drain_signals_running_consumer_to_stop(monkeypatch):
    """When ``run()`` is actively consuming, ``drain()`` must set
    ``_stopping`` so the loop exits cleanly, then collect both the
    consumer-built batch AND any tail items still in the queue.
    """
    from config import settings
    from handlers.base import Handler
    from state import state

    state.handlers.clear()

    flush_event = asyncio.Event()

    class _SlowHandler(Handler):
        def __init__(self) -> None:
            super().__init__(name="drain-running-test")
            self.flush_calls: list[list[tuple]] = []

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> None:
            self.flush_calls.append(list(rows))
            flush_event.set()

    # Long batch interval so run() never time-flushes; large batch size
    # so the consumer accumulates without flushing on its own.
    monkeypatch.setattr(settings, "ws_batch_size", 1000)
    monkeypatch.setattr(settings, "ws_batch_interval_ms", 60_000)

    h = _SlowHandler()
    task = asyncio.create_task(h.run())
    try:
        for seq in range(3):
            await h.enqueue({"seq": seq})
        # Give the consumer a moment to drain the queue into _batch.
        for _ in range(20):
            if not h.queue.empty() or len(h._batch) < 3:
                await asyncio.sleep(0.01)
            else:
                break

        flushed = await h.drain()
        assert flushed == 3
        assert h.flush_calls == [[(0,), (1,), (2,)]]
        assert task.done()
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(BaseException):
                await task
        state.handlers.clear()


# ----------------------------------------------------------------------
# Phase 1 / FIX 1 + FIX 3: drain() failure-path coverage
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_drain_handles_safe_flush_raising(monkeypatch):
    """When ``_flush`` raises, ``_safe_flush`` must swallow the exception
    AND ``drain()`` must still clear ``self._batch`` so a subsequent
    drain or flush attempt won't re-emit the same rows.

    Pairs with FIX 4 — the returned count is rows ATTEMPTED, not rows
    successfully flushed; we verify that contract here.
    """
    from config import settings
    from handlers.base import Handler
    from state import state

    state.handlers.clear()

    class _RaisingHandler(Handler):
        def __init__(self) -> None:
            super().__init__(name="drain-raise-test")
            self.flush_attempts = 0

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> None:
            self.flush_attempts += 1
            raise RuntimeError("simulated DB failure")

    monkeypatch.setattr(settings, "ws_queue_size", 16)

    h = _RaisingHandler()
    h._batch = [(0,), (1,)]
    for seq in range(2, 5):
        h.queue.put_nowait({"seq": seq})

    # Mark _stopped so drain() doesn't wait for a non-existent run().
    h._stopped.set()

    # Must not propagate the RuntimeError — _safe_flush swallows.
    flushed = await h.drain()

    # Returned count is "rows attempted" — non-zero even though _flush raised.
    assert flushed == 5
    assert h.flush_attempts == 1
    # Batch was cleared so subsequent calls don't re-emit stale rows.
    assert h._batch == []

    state.handlers.clear()


def _record_warnings(monkeypatch) -> list[tuple[str, dict]]:
    """Patch ``handlers.base.log.warning`` to capture (msg, extra) tuples.

    The project logger sets ``propagate=False`` and writes JSON lines to
    a StreamHandler captured at import time, so neither ``caplog`` nor
    ``capsys`` reliably observes its output. Patching the bound ``log``
    name on the module under test is the most direct contract check.
    """
    import handlers.base as base_mod

    captured: list[tuple[str, dict]] = []

    def _warning(msg, *args, **kwargs):
        captured.append((msg, kwargs.get("extra") or {}))

    monkeypatch.setattr(base_mod.log, "warning", _warning)
    return captured


class _SeqHandler:
    """Factory for a concrete Handler whose ``_flush`` awaits ``flush_s``.

    Records every flushed batch, so a test can check that no row is written
    twice. Built lazily so ``Handler`` is imported inside the test, like the
    other drain tests here.
    """

    @staticmethod
    def build(name: str, flush_s: float):
        from handlers.base import Handler

        class _H(Handler):
            def __init__(self) -> None:
                super().__init__(name=name)
                self.flush_calls: list[list[tuple]] = []

            def _transform(self, payload: dict) -> tuple | None:
                return (payload.get("seq"),)

            async def _flush(self, rows: list[tuple]) -> None:
                self.flush_calls.append(list(rows))
                await asyncio.sleep(flush_s)

        return _H()


async def _park_run_in_flush(monkeypatch, h) -> asyncio.Task:
    """Start ``run()`` with batch size 1 and push row 0, so the consumer is
    inside ``_safe_flush`` holding ``self._batch == [(0,)]`` when this returns.
    """
    monkeypatch.setattr(h, "_batch_size", 1)
    monkeypatch.setattr(h, "_batch_interval", 60.0)
    task = asyncio.create_task(h.run())
    await h.enqueue({"seq": 0})
    await asyncio.sleep(0.05)
    assert h._batch == [(0,)], f"test setup: run() should be mid-flush; got {h._batch!r}"
    return task


async def _cancel(task: asyncio.Task) -> None:
    if not task.done():
        task.cancel()
        with contextlib.suppress(BaseException):
            await task


@pytest.mark.asyncio
async def test_drain_waits_for_in_flight_flush_and_never_double_flushes(monkeypatch):
    """FIX 1 invariant, kept: while ``run()`` is inside a flush, ``drain()``
    must not touch ``self._batch``, or both could write the same rows. Instead
    of giving up after 1 s (which lost the queue and the batch), drain now
    waits for the in-flight flush, inside its own deadline, then flushes the
    rows still queued. Every row is written exactly once.
    """
    from state import state

    state.handlers.clear()
    h = _SeqHandler.build("drain-wait-test", flush_s=1.2)
    task = await _park_run_in_flush(monkeypatch, h)
    try:
        await h.enqueue({"seq": 1})
        await h.enqueue({"seq": 2})

        flushed = await h.drain(deadline_s=5.0)

        assert flushed == 2
        assert h.flush_calls == [[(0,)], [(1,), (2,)]]
        assert task.done()
    finally:
        await _cancel(task)
        state.handlers.clear()


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["consumer_busy", "final_flush"])
async def test_drain_timeout_reports_sentry_with_lost_rows(monkeypatch, path):
    """Whenever the deadline is hit, drain sends one Sentry event with the
    rows it is about to lose: the in-memory batch plus what is still queued.

    consumer_busy: ``run()`` is stuck in a flush of row 0 and rows 1-3 are
    queued (the wake-up sentinel must not count as a row).
    final_flush: the consumer has stopped and drain's own final flush of
    rows 0-4 is too slow.
    """
    import handlers.base as base_mod
    from state import state

    state.handlers.clear()
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(base_mod, "capture_message", lambda msg, **kw: messages.append((msg, kw)))

    h = _SeqHandler.build(f"drain-timeout-{path}", flush_s=10.0)
    task = None
    try:
        if path == "consumer_busy":
            task = await _park_run_in_flush(monkeypatch, h)
            for seq in (1, 2, 3):
                await h.enqueue({"seq": seq})
            batch_before = h._batch
            expected = {"in_memory_batch": 1, "queue_remaining": 3, "held_rows": 0, "lost_rows": 4}
        else:
            h._batch = [(0,), (1,)]
            for seq in (2, 3, 4):
                h.queue.put_nowait({"seq": seq})
            h._stopped.set()
            expected = {"in_memory_batch": 5, "queue_remaining": 0, "held_rows": 0, "lost_rows": 5}

        flushed = await h.drain(deadline_s=0.2)

        assert flushed == 0
        assert len(messages) == 1
        msg, kw = messages[0]
        assert "drain deadline" in msg
        assert kw["level"] == "warning"
        assert kw["tags"] == {"component": "handler", "channel": h.name, "stage": path}
        ctx = kw["context"]
        assert {k: ctx[k] for k in expected} == expected
        assert ctx["deadline_s"] == 0.2
        if path == "consumer_busy":
            # The in-flight batch was left alone: no double-flush race.
            assert h._batch is batch_before
    finally:
        if task is not None:
            await _cancel(task)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_drain_returns_at_its_deadline_even_if_the_flush_will_not_unwind(monkeypatch):
    """The deadline is hard. A final flush parked in a DB call can take longer
    than the deadline to unwind once it is cancelled (``wait_for`` waits for
    that), so drain() must report the lost rows and return at the deadline
    without waiting for the cancel to complete.
    """
    import bounded
    import handlers.base as base_mod
    from handlers.base import Handler
    from state import state

    state.handlers.clear()
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(base_mod, "capture_message", lambda msg, **kw: messages.append((msg, kw)))
    release = asyncio.Event()

    class _StuckHandler(Handler):
        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> None:
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                await release.wait()  # the DB call's cancel cleanup never ends
                raise

    h = _StuckHandler(name="drain-hard-deadline-test")
    h._batch = [(0,), (1,)]
    for seq in (2, 3, 4):
        h.queue.put_nowait({"seq": seq})
    h._stopped.set()

    drain = asyncio.ensure_future(h.drain(deadline_s=0.2))
    try:
        done, _ = await asyncio.wait({drain}, timeout=2.0)

        assert drain in done, "drain() waited for the cancelled flush to unwind"
        assert drain.result() == 0
        assert len(messages) == 1
        assert messages[0][1]["context"]["lost_rows"] == 5
        assert messages[0][1]["tags"]["stage"] == "final_flush"
    finally:
        release.set()
        if bounded._unwinding:
            await asyncio.wait(set(bounded._unwinding), timeout=2.0)
        await _cancel(drain)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_a_flush_that_turns_its_cancel_into_an_exception_is_not_counted_lost(monkeypatch):
    """asyncpg does not always surface a cancel as CancelledError: unwinding a
    cancelled query, the ROLLBACK on the terminated connection raises
    InterfaceError. _safe_flush took that for a failed flush, counted the slice
    lost, and let the abandoned drain go on flushing the later slices, each with
    its own exception event and lost_rows, on top of the drain's one event for
    the same rows. A task that is being cancelled must re-raise instead.
    """
    import asyncpg

    import bounded
    import handlers.base as base_mod
    from handlers.base import BACKLOG_BATCH_MAX, Handler
    from state import state

    state.handlers.clear()
    messages: list[dict] = []
    exceptions: list[BaseException] = []
    monkeypatch.setattr(base_mod, "capture_message", lambda _msg, **kw: messages.append(kw))
    monkeypatch.setattr(
        sentry_setup, "capture_exception", lambda exc, **_kw: exceptions.append(exc)
    )

    class _H(Handler):
        def __init__(self) -> None:
            super().__init__(name="cancel-as-exception-test")
            self.calls = 0

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> None:
            self.calls += 1
            if self.calls == 1:
                try:
                    await asyncio.sleep(3600)  # a stalled Neon
                except asyncio.CancelledError:
                    await asyncio.sleep(0.01)  # the cancel request's round trip
                    raise asyncpg.exceptions.InterfaceError("connection is closed") from None
            raise asyncpg.exceptions.InterfaceError("pool is closing")

    h = _H()
    h._batch = [(i,) for i in range(3 * BACKLOG_BATCH_MAX)]
    h._stopped.set()
    try:
        assert await h.drain(deadline_s=0.1) == 0
        if bounded._unwinding:
            await asyncio.wait(set(bounded._unwinding), timeout=2.0)

        assert h.calls == 1  # the abandoned drain did not go on to slices 2 and 3
        assert [m["context"]["lost_rows"] for m in messages] == [3 * BACKLOG_BATCH_MAX]
        assert exceptions == []
        assert state.handler(h.name).lost_rows == 0  # the rows are counted once, by the drain
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["fails", "succeeds"])
async def test_a_consumer_busy_deadline_cancels_the_flush_it_reported_as_lost(monkeypatch, outcome):
    """When drain() gives up on a flush that run() is still inside, it reports
    that flush's rows as lost. The flush must not run on afterwards: failing
    0.2 s later it counted the same rows again in lost_rows (and the drop
    reporter's final pass reported them a second time); succeeding, it wrote
    rows the Sentry event had called lost.
    """
    import handlers.base as base_mod
    from handlers.base import Handler
    from state import state

    state.handlers.clear()
    messages: list[dict] = []
    monkeypatch.setattr(base_mod, "capture_message", lambda _msg, **kw: messages.append(kw))
    monkeypatch.setattr(sentry_setup, "capture_exception", lambda *_a, **_kw: None)

    class _H(Handler):
        def __init__(self) -> None:
            super().__init__(name=f"consumer-busy-{outcome}")
            self.written: list[tuple] = []

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> int:
            await asyncio.sleep(0.3)  # in flight past the drain deadline
            if outcome == "fails":
                raise TimeoutError("command_timeout")
            self.written.extend(rows)
            return len(rows)

    h = _H()
    monkeypatch.setattr(h, "_batch_size", 3)
    monkeypatch.setattr(h, "_batch_interval", 60.0)
    run = asyncio.create_task(h.run())
    try:
        for seq in range(3):
            await h.enqueue({"seq": seq})
        await asyncio.sleep(0.01)  # run() is inside the flush of rows 0-2

        assert await h.drain(deadline_s=0.1) == 0
        await asyncio.sleep(0.5)  # past the flush's own 0.3 s

        assert run.cancelled()
        assert [(m["tags"]["stage"], m["context"]["lost_rows"]) for m in messages] == [
            ("consumer_busy", 3)
        ]
        assert state.handler(h.name).lost_rows == 0
        assert h.written == []
    finally:
        await _cancel(run)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_drain_flush_does_not_retry():
    """The drain's final flush makes ONE attempt. A retry (0.5 s backoff and
    another 30 s command_timeout) would only run past Railway's SIGKILL.
    Steady-state flushes still retry, so the single-attempt scope must not
    leak out of drain().
    """
    from unittest.mock import AsyncMock, MagicMock, patch

    import db
    from handlers.base import Handler
    from state import state

    state.handlers.clear()

    class _DbHandler(Handler):
        def __init__(self) -> None:
            super().__init__(name="drain-no-retry-test")

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> int:
            return await db.bulk_insert_ignore_conflict("t", ["seq"], rows, ["seq"])

    conn = MagicMock()
    conn.fetch = AsyncMock(return_value=[])
    conn.execute = AsyncMock(side_effect=TimeoutError("command_timeout"))
    acquire_cm = MagicMock()
    acquire_cm.__aenter__ = AsyncMock(return_value=conn)
    acquire_cm.__aexit__ = AsyncMock(return_value=False)
    txn_cm = MagicMock()
    txn_cm.__aenter__ = AsyncMock(return_value=None)
    txn_cm.__aexit__ = AsyncMock(return_value=False)
    conn.transaction = MagicMock(return_value=txn_cm)
    pool = MagicMock()
    pool.acquire = MagicMock(return_value=acquire_cm)

    h = _DbHandler()
    h._batch = [(0,), (1,)]
    h._stopped.set()
    try:
        with patch("db.get_pool", return_value=pool), patch("db.asyncio.sleep", new=AsyncMock()):
            await h.drain()
            drain_attempts = conn.execute.await_count
            # A steady-state flush after the drain still gets all 3 attempts.
            await h._safe_flush([(9,)])

        assert drain_attempts == 1
        assert conn.execute.await_count == 1 + db._DB_RETRY_MAX_ATTEMPTS
    finally:
        state.handlers.clear()


# The SIGTERM-to-SIGKILL window of the uw-stream Railway service, in seconds. It is
# the service variable RAILWAY_DEPLOYMENT_DRAINING_SECONDS (40, checked 2026-12-20);
# no file in the repo holds it any more. Change this literal together with that
# variable, or the test below proves the shutdown fits a window Railway does not give.
RAILWAY_DRAINING_SECONDS = 40


def test_drain_deadline_fits_railway_draining_seconds():
    """Railway SIGKILLs the old deploy ``RAILWAY_DEPLOYMENT_DRAINING_SECONDS``
    after SIGTERM (default 0). Every step of the shutdown has its own bound
    (``main._SHUTDOWN_STEP_TIMEOUTS_S``: stop the producers, release the lease,
    drain every handler concurrently, flush push notifications, cancel the
    background tasks, close the pool), and they run one after another. _run's
    finally then runs the release_lease step a second time (a no-op unless the
    first one wedged, but bounded the same), and Sentry flushes at interpreter
    exit. All of it must fit in the window.
    """
    import inspect

    from sentry_sdk.consts import ClientConstructor

    import main
    import notify
    from handlers.base import DRAIN_DEADLINE_S, Handler

    notify_s = inspect.signature(notify.drain_pending).parameters["timeout"].default
    # init_sentry() leaves shutdown_timeout at the SDK default.
    sentry_exit_s = (
        inspect.signature(ClientConstructor.__init__).parameters["shutdown_timeout"].default
    )
    steps = main._SHUTDOWN_STEP_TIMEOUTS_S

    assert inspect.signature(Handler.drain).parameters["deadline_s"].default == DRAIN_DEADLINE_S
    assert DRAIN_DEADLINE_S >= 30.0  # at least one full command_timeout
    # Each handler's drain() enforces this bound itself; _shutdown does not wrap it.
    assert steps["drain_handlers"] == DRAIN_DEADLINE_S
    # drain_pending bounds itself first, so its warning is what logs on a slow Vercel.
    assert steps["flush_notifications"] > notify_s
    assert all(bound > 0 for bound in steps.values())
    # The steps, then the finally's second release_lease, then Sentry's exit flush.
    worst_case_s = sum(steps.values()) + steps["release_lease"] + sentry_exit_s
    assert worst_case_s < RAILWAY_DRAINING_SECONDS


@pytest.mark.asyncio
async def test_drain_exceeds_deadline_logs_warning(monkeypatch):
    """When the inner drain pipeline overruns ``deadline_s``, drain()
    must return 0 and log a warning that mentions the deadline.
    """
    from config import settings
    from handlers.base import Handler
    from state import state

    state.handlers.clear()
    warnings = _record_warnings(monkeypatch)

    class _NoopHandler(Handler):
        def _transform(self, payload: dict) -> tuple | None:
            return None

        async def _flush(self, rows: list[tuple]) -> None:
            return None

    monkeypatch.setattr(settings, "ws_queue_size", 4)

    h = _NoopHandler(name="drain-deadline-test")

    async def _slow_inner() -> int:
        await asyncio.sleep(10)
        return 0

    monkeypatch.setattr(h, "_drain_inner", _slow_inner)

    flushed = await h.drain(deadline_s=0.1)

    assert flushed == 0
    assert any("deadline" in msg.lower() or "deadline_s" in extra for msg, extra in warnings)

    state.handlers.clear()


@pytest.mark.asyncio
async def test_drain_deadline_reports_held_rows(monkeypatch):
    """Rows a subclass holds outside ``_batch`` (``_held_row_count``) are lost
    too when the deadline hits, so the Sentry event and the log line count them:
    ``held_rows`` on their own and inside ``lost_rows``.
    """
    import handlers.base as base_mod
    from config import settings
    from handlers.base import Handler
    from state import state

    state.handlers.clear()
    warnings = _record_warnings(monkeypatch)
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(base_mod, "capture_message", lambda msg, **kw: messages.append((msg, kw)))
    monkeypatch.setattr(settings, "ws_queue_size", 8)

    class _HoldingHandler(Handler):
        def _transform(self, payload: dict) -> tuple | None:
            return None

        async def _flush(self, rows: list[tuple]) -> None:
            return None

        def _held_row_count(self) -> int:
            return 7

    h = _HoldingHandler(name="drain-held-test")
    h._batch = [(0,), (1,)]
    for seq in (2, 3, 4):
        h.queue.put_nowait({"seq": seq})

    async def _slow_inner() -> int:
        await asyncio.sleep(10)
        return 0

    monkeypatch.setattr(h, "_drain_inner", _slow_inner)

    flushed = await h.drain(deadline_s=0.1)

    assert flushed == 0
    assert len(messages) == 1
    ctx = messages[0][1]["context"]
    assert ctx["in_memory_batch"] == 2
    assert ctx["queue_remaining"] == 3
    assert ctx["held_rows"] == 7
    assert ctx["lost_rows"] == 2 + 3 + 7
    logged = [extra for msg, extra in warnings if "deadline" in msg.lower()]
    assert len(logged) == 1
    assert logged[0]["held_rows"] == 7
    assert logged[0]["lost_rows"] == 12

    state.handlers.clear()


# ----------------------------------------------------------------------
# Phase 3 / M2: write_attempted vs write_count separation
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_safe_flush_increments_attempted_and_actual_separately():
    """``write_attempted`` counts every row the handler tried to flush;
    ``write_count`` counts only the rows the database actually wrote
    (i.e. what ``_flush`` returned). The delta is the dedup rate.
    """
    from handlers.base import Handler
    from state import state

    state.handlers.clear()

    class _ConflictHandler(Handler):
        """Pretends N-2 of every batch landed (2 ON CONFLICT skips)."""

        def __init__(self) -> None:
            super().__init__(name="m2-attempted-vs-actual")

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> int:
            # Simulate N-2 of every batch landing — the other 2 are
            # ON CONFLICT DO NOTHING dedup skips.
            return max(0, len(rows) - 2)

    h = _ConflictHandler()
    rows = [(i,) for i in range(10)]

    await h._safe_flush(rows)

    metrics = state.handlers[h.name]
    assert metrics.write_attempted == 10
    # 8 = 10 - 2 (the simulated dedup skips).
    assert metrics.write_count == 8

    # Second batch — counters accumulate, not reset.
    await h._safe_flush(rows)
    assert metrics.write_attempted == 20
    assert metrics.write_count == 16

    state.handlers.clear()


@pytest.mark.asyncio
async def test_safe_flush_falls_back_to_len_when_flush_returns_none():
    """Backwards compat: a subclass whose ``_flush`` returns nothing
    should still see ``write_count`` increment by ``len(rows)``.
    """
    from handlers.base import Handler
    from state import state

    state.handlers.clear()

    class _LegacyHandler(Handler):
        def __init__(self) -> None:
            super().__init__(name="m2-legacy-flush")

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> None:  # type: ignore[override]
            return None

    h = _LegacyHandler()
    await h._safe_flush([(1,), (2,), (3,)])

    metrics = state.handlers[h.name]
    assert metrics.write_attempted == 3
    assert metrics.write_count == 3

    state.handlers.clear()


@pytest.mark.asyncio
async def test_flush_failure_counts_lost_rows():
    """A flush that raises (after the db retries are spent) loses its rows.
    ``lost_rows`` counts them, so /metrics and the drop reporter can show a
    stalled Neon. A dedup skip (fewer rows written than attempted) is not a
    loss and must not count.
    """
    from handlers.base import Handler
    from state import state

    state.handlers.clear()

    class _Handler(Handler):
        def __init__(self) -> None:
            super().__init__(name="lost-rows-test")
            self.fail = False

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> int:
            if self.fail:
                raise TimeoutError("command_timeout")
            return len(rows) - 1  # one ON CONFLICT skip

    h = _Handler()
    metrics = state.handlers[h.name]
    try:
        await h._safe_flush([(1,), (2,), (3,)])
        assert metrics.lost_rows == 0

        h.fail = True
        await h._safe_flush([(4,), (5,)])
        assert metrics.lost_rows == 2
        await h._safe_flush([(6,)])
        assert metrics.lost_rows == 3
        assert metrics.write_attempted == 6
        assert metrics.write_count == 2
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_safe_flush_attempted_increments_even_when_flush_raises():
    """If ``_flush`` raises, ``write_attempted`` must still bump (we
    tried), but ``write_count`` must NOT — those rows didn't land.
    """
    from handlers.base import Handler
    from state import state

    state.handlers.clear()

    class _RaisingHandler(Handler):
        def __init__(self) -> None:
            super().__init__(name="m2-raising-flush")

        def _transform(self, payload: dict) -> tuple | None:
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> int:
            raise RuntimeError("simulated DB failure")

    h = _RaisingHandler()
    # _safe_flush swallows the exception per the existing contract.
    await h._safe_flush([(1,), (2,)])

    metrics = state.handlers[h.name]
    assert metrics.write_attempted == 2
    assert metrics.write_count == 0

    state.handlers.clear()


# ----------------------------------------------------------------------
# Handler._reject_shape: the shared shape-reject count and warning
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_each_handler_warns_in_its_own_window(monkeypatch, service_log_records):
    """The window is keyed by the handler (``key=self.name`` in ``Handler._reject_shape``), so
    one handler's reject does not hide the other's first warning."""
    from handlers.futures_trades import FuturesTradesHandler
    from handlers.off_lit_trades import OffLitTradesHandler
    from logger_setup import rate_limited_log
    from state import state

    state.handlers.clear()
    # One limiter serves the whole process: a window another test opened would hide a
    # warning here.
    monkeypatch.setattr(rate_limited_log, "_state", {})
    try:
        await OffLitTradesHandler().enqueue({"symbol": ["SPY"]})
        await FuturesTradesHandler().enqueue({"product": ["ES"]})

        shape_rejects = [
            r for r in service_log_records if getattr(r, "kind", None) == "shape_reject"
        ]
        assert [r.channel for r in shape_rejects] == ["off_lit_trades", "futures_trades"]
    finally:
        state.handlers.clear()


# ----------------------------------------------------------------------
# Handler._on_tick: the idle-tick hook
# ----------------------------------------------------------------------


async def _wait_until(predicate, timeout: float = 5.0) -> None:
    """Yield to the loop until ``predicate()`` holds; fail the test at ``timeout``."""

    async def _poll() -> None:
        while not predicate():
            await asyncio.sleep(0.005)

    await asyncio.wait_for(_poll(), timeout=timeout)


def _tick_that_turns_a_cancel_into_an_error(in_tick: asyncio.Event):
    """An ``_on_tick`` that awaits, and raises an ordinary error when cancelled.

    asyncpg unwinds a cancelled query that way (InterfaceError). It does so once;
    later calls return at once, so a consumer that wrongly goes on after the cancel
    ends at the test's own cancel instead of swallowing it again and again.
    """
    unwound = False

    async def _tick() -> None:
        nonlocal unwound
        if unwound:
            return
        in_tick.set()
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            unwound = True
            raise RuntimeError("connection is closed") from None

    return _tick


class _TickHandlers:
    """Factory for a concrete Handler that records its flushes and ticks in order.

    ``events`` holds ``"flush"`` / ``"tick"`` in the order they ran. ``ticked`` is set
    once ``ticks_wanted`` ticks have run, so a test waits on it instead of sleeping.
    ``tick_error`` is raised by the next tick, once, when set.
    """

    @staticmethod
    def build(name: str, *, ticks_wanted: int = 1, concurrency: int = 1):
        from handlers.base import Handler

        class _H(Handler):
            flush_concurrency = concurrency

            def __init__(self) -> None:
                super().__init__(name=name)
                self.events: list[str] = []
                self.flush_calls: list[list[tuple]] = []
                self.ticks = 0
                self.ticked = asyncio.Event()
                self.tick_error: Exception | None = None

            def _transform(self, payload: dict) -> tuple | None:
                return (payload.get("seq"),)

            async def _flush(self, rows: list[tuple]) -> None:
                self.events.append("flush")
                self.flush_calls.append(list(rows))

            async def _on_tick(self) -> None:
                self.events.append("tick")
                self.ticks += 1
                if self.ticks >= ticks_wanted:
                    self.ticked.set()
                if self.tick_error is not None:
                    error, self.tick_error = self.tick_error, None
                    raise error

        return _H()


@pytest.mark.asyncio
async def test_on_tick_fires_on_timeout_with_empty_queue(monkeypatch):
    """A handler with nothing queued still gets a tick on every batch interval:
    that is how a stateful handler finalizes work on a quiet channel."""
    from state import state

    state.handlers.clear()
    h = _TickHandlers.build("tick-idle-test", ticks_wanted=2)
    monkeypatch.setattr(h, "_batch_interval", 0.02)
    task = asyncio.create_task(h.run())
    try:
        await asyncio.wait_for(h.ticked.wait(), timeout=5.0)
        assert h.ticks >= 2
        assert h.flush_calls == []  # nothing was queued, so nothing was flushed
    finally:
        await _cancel(task)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_on_tick_fires_after_size_triggered_flush(monkeypatch):
    """The batch interval is far off, so the only tick that can run is the one
    that follows the size-triggered flush, and it runs after the flush."""
    from state import state

    state.handlers.clear()
    h = _TickHandlers.build("tick-after-flush-test")
    monkeypatch.setattr(h, "_batch_size", 2)
    monkeypatch.setattr(h, "_batch_interval", 60.0)
    task = asyncio.create_task(h.run())
    try:
        await h.enqueue({"seq": 1})
        await h.enqueue({"seq": 2})
        await asyncio.wait_for(h.ticked.wait(), timeout=5.0)
        assert h.events == ["flush", "tick"]
        assert h.flush_calls == [[(1,), (2,)]]
    finally:
        await _cancel(task)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_on_tick_fires_after_time_based_flush(monkeypatch):
    """A partial batch the timer flushes is followed by that interval's tick."""
    from state import state

    state.handlers.clear()
    h = _TickHandlers.build("tick-after-timer-flush-test")
    monkeypatch.setattr(h, "_batch_size", 100)
    monkeypatch.setattr(h, "_batch_interval", 0.02)
    task = asyncio.create_task(h.run())
    try:
        await h.enqueue({"seq": 1})
        await asyncio.wait_for(h.ticked.wait(), timeout=5.0)
        assert h.events[:2] == ["flush", "tick"]
    finally:
        await _cancel(task)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_on_tick_exception_is_captured_and_run_continues(monkeypatch):
    """A tick that raises is reported to Sentry with the handler's tags and does
    not stop the consumer: the next payload is still flushed, and ticks go on."""
    import handlers.base as base_mod
    from state import state

    state.handlers.clear()
    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(base_mod, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))
    boom = RuntimeError("tick boom")
    h = _TickHandlers.build("tick-raises-test", ticks_wanted=2)
    h.tick_error = boom
    monkeypatch.setattr(h, "_batch_size", 1)
    monkeypatch.setattr(h, "_batch_interval", 60.0)
    task = asyncio.create_task(h.run())
    try:
        await h.enqueue({"seq": 1})  # flush 1, then the tick that raises
        await _wait_until(lambda: h.ticks == 1)
        await h.enqueue({"seq": 2})  # flush 2 proves the loop survived the raise
        await asyncio.wait_for(h.ticked.wait(), timeout=5.0)

        assert h.flush_calls == [[(1,)], [(2,)]]
        assert [exc for exc, _ in captured] == [boom]
        assert captured[0][1]["tags"] == {
            "component": "handler",
            "channel": "tick-raises-test",
            "stage": "on_tick",
        }
        assert not task.done()
    finally:
        await _cancel(task)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_on_tick_exception_while_cancelling_propagates(monkeypatch):
    """Cancel the consumer while a tick awaits, and let the tick turn the cancel
    into an ordinary exception (asyncpg raises InterfaceError that way). That is
    the cancel unwinding, not a failed tick: it must reach the caller and send
    no Sentry event, as ``_safe_flush`` does."""
    import handlers.base as base_mod
    from state import state

    state.handlers.clear()
    captured: list[BaseException] = []
    monkeypatch.setattr(base_mod, "capture_exception", lambda exc, **_kw: captured.append(exc))
    in_tick = asyncio.Event()

    h = _TickHandlers.build("tick-cancel-test")
    monkeypatch.setattr(h, "_on_tick", _tick_that_turns_a_cancel_into_an_error(in_tick))
    monkeypatch.setattr(h, "_batch_interval", 0.02)
    task = asyncio.create_task(h.run())
    try:
        await asyncio.wait_for(in_tick.wait(), timeout=5.0)
        task.cancel()
        done, _ = await asyncio.wait({task}, timeout=5.0)  # not wait_for: that would cancel again

        assert done == {task}  # the consumer ended
        assert task.cancelled() or isinstance(task.exception(), RuntimeError)
        assert captured == []
    finally:
        await _cancel(task)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_on_tick_cancelled_with_flush_tasks_cancels_them(monkeypatch):
    """At ``flush_concurrency`` above 1 a cancel of the consumer ends its flush
    tasks too. A tick that turns the cancel into an exception skips run()'s
    ``except CancelledError``, so the tick guard has to end them itself."""
    from state import state

    state.handlers.clear()
    in_tick = asyncio.Event()
    h = _TickHandlers.build("tick-cancel-flush-tasks-test", concurrency=2)

    async def _stalled_flush(rows: list[tuple]) -> None:
        await asyncio.sleep(3600)

    monkeypatch.setattr(h, "_flush", _stalled_flush)
    monkeypatch.setattr(h, "_on_tick", _tick_that_turns_a_cancel_into_an_error(in_tick))
    monkeypatch.setattr(h, "_batch_size", 1)
    monkeypatch.setattr(h, "_batch_interval", 60.0)
    task = asyncio.create_task(h.run())
    flush_task = None
    try:
        await h.enqueue({"seq": 1})  # starts a flush task that never returns, then the tick
        await asyncio.wait_for(in_tick.wait(), timeout=5.0)
        flush_task = next(iter(h._flush_tasks))
        task.cancel()
        await asyncio.wait({task}, timeout=5.0)  # not wait_for: that would cancel again
        await asyncio.wait({flush_task}, timeout=5.0)

        # The consumer ended on the tick's RuntimeError, not on the cancel itself:
        # that is the path that skips run()'s ``except CancelledError``. exception()
        # also raises if the task is not done or was cancelled, so it proves both.
        assert isinstance(task.exception(), RuntimeError)
        assert flush_task.cancelled()
    finally:
        await _cancel(task)
        if flush_task is not None:
            await _cancel(flush_task)
        state.handlers.clear()


# ----------------------------------------------------------------------
# Handler._safe_tick: Sentry reports are throttled per handler instance
# ----------------------------------------------------------------------


class _TickReports:
    """What one test saw of ``_safe_tick``'s reports, on a clock the test sets.

    ``events`` holds every ``capture_exception`` call as ``(exc, kwargs)``, and
    ``logged`` every ``log.error`` call as ``(msg, extra)``. ``now`` is the one-item
    list behind ``handlers.base.time.monotonic``: set ``now[0]`` to move the clock.
    Only the module's own ``time`` name is replaced, so the event loop's clock is
    untouched.
    """

    def __init__(self, monkeypatch) -> None:
        import handlers.base as base_mod

        self.events: list[tuple[BaseException, dict]] = []
        self.logged: list[tuple[str, dict]] = []
        self.now = [1_000.0]
        monkeypatch.setattr(
            base_mod, "capture_exception", lambda exc, **kw: self.events.append((exc, kw))
        )
        monkeypatch.setattr(
            base_mod.log,
            "error",
            lambda msg, *_a, **kw: self.logged.append((msg, kw.get("extra") or {})),
        )
        monkeypatch.setattr(base_mod, "time", SimpleNamespace(monotonic=lambda: self.now[0]))

    async def fail_tick(self, h, message: str, *, at: float) -> BaseException:
        """Run one tick on ``h`` at clock ``at``; it raises ``message``."""
        self.now[0] = at
        error = RuntimeError(message)
        h.tick_error = error
        await h._safe_tick()
        return error


@pytest.mark.asyncio
async def test_on_tick_failures_are_all_logged_but_sent_to_sentry_once_per_window(monkeypatch):
    """A tick that fails on every batch interval (every 2 s) would otherwise send
    an event each time. Every failure is still logged at error; Sentry gets the
    first one, and nothing more until the window is over."""
    from state import state

    state.handlers.clear()
    seen = _TickReports(monkeypatch)
    h = _TickHandlers.build("tick-throttle-test")
    try:
        first = await seen.fail_tick(h, "tick boom 1", at=0.0)
        await seen.fail_tick(h, "tick boom 2", at=2.0)
        await seen.fail_tick(h, "tick boom 3", at=4.0)

        assert [exc for exc, _ in seen.events] == [first]
        assert seen.events[0][1]["tags"] == {
            "component": "handler",
            "channel": "tick-throttle-test",
            "stage": "on_tick",
        }
        assert [(msg, extra["err"]) for msg, extra in seen.logged] == [
            ("on_tick failed", "tick boom 1"),
            ("on_tick failed", "tick boom 2"),
            ("on_tick failed", "tick boom 3"),
        ]
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_on_tick_failure_after_the_window_is_sent_again_with_the_held_back_count(monkeypatch):
    """The window is 600 s from the last report. A failure inside it is held back
    and counted, one at 600 s is sent, and the event says how many were not sent
    since the report before it. The count restarts from zero after each report."""
    from handlers.base import TICK_REPORT_INTERVAL_S
    from state import state

    assert TICK_REPORT_INTERVAL_S == 600.0

    state.handlers.clear()
    seen = _TickReports(monkeypatch)
    h = _TickHandlers.build("tick-window-test")
    try:
        first = await seen.fail_tick(h, "t0", at=0.0)  # sent
        await seen.fail_tick(h, "t100", at=100.0)  # held back
        await seen.fail_tick(h, "t599", at=599.0)  # held back, 1 s inside the window
        second = await seen.fail_tick(h, "t600", at=600.0)  # sent: the window is over
        third = await seen.fail_tick(h, "t1200", at=1200.0)  # sent, nothing held back before it

        assert [exc for exc, _ in seen.events] == [first, second, third]
        assert [kw["context"]["failures_not_sent"] for _, kw in seen.events] == [0, 2, 0]
        assert len(seen.logged) == 5
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_on_tick_report_throttle_is_per_handler_instance(monkeypatch):
    """One handler's recent report does not hold back another's first one."""
    from state import state

    state.handlers.clear()
    seen = _TickReports(monkeypatch)
    a = _TickHandlers.build("tick-throttle-a")
    b = _TickHandlers.build("tick-throttle-b")
    try:
        first_a = await seen.fail_tick(a, "a boom", at=0.0)
        first_b = await seen.fail_tick(b, "b boom", at=1.0)
        await seen.fail_tick(a, "a boom again", at=2.0)  # held back: a reported 2 s ago

        assert [exc for exc, _ in seen.events] == [first_a, first_b]
        assert [kw["tags"]["channel"] for _, kw in seen.events] == [
            "tick-throttle-a",
            "tick-throttle-b",
        ]
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_on_tick_cancel_unwinding_does_not_use_up_the_report(monkeypatch):
    """The cancelling re-raise path is not a report and not a held-back failure: a
    tick that turns the consumer's cancel into an error leaves the throttle as it
    found it, so the next real failure, a second later, is still sent."""
    from state import state

    state.handlers.clear()
    seen = _TickReports(monkeypatch)
    in_tick = asyncio.Event()
    h = _TickHandlers.build("tick-throttle-cancel-test")
    monkeypatch.setattr(h, "_on_tick", _tick_that_turns_a_cancel_into_an_error(in_tick))
    task = asyncio.create_task(h._safe_tick())
    try:
        await asyncio.wait_for(in_tick.wait(), timeout=5.0)
        task.cancel()
        await asyncio.wait({task}, timeout=5.0)  # not wait_for: that would cancel again
        assert isinstance(task.exception(), RuntimeError)
        assert seen.events == []
        assert seen.logged == []

        monkeypatch.delattr(h, "_on_tick")  # the class's tick again, which raises tick_error
        first = await seen.fail_tick(h, "a real failure", at=seen.now[0] + 1.0)
        assert [exc for exc, _ in seen.events] == [first]
        assert seen.events[0][1]["context"]["failures_not_sent"] == 0
    finally:
        await _cancel(task)
        state.handlers.clear()


# ----------------------------------------------------------------------
# Handler._add_row and the failed-flush reports: Sentry sends are throttled per handler
# ----------------------------------------------------------------------


def _failing_handler(name: str):
    """A handler whose ``_transform`` raises on a payload with ``bad`` set and whose
    ``_flush`` always raises a plain ``RuntimeError``: not an outage and not row data,
    so a failed batch is counted lost whole (``_report_lost``)."""
    from handlers.base import Handler

    class _H(Handler):
        def _transform(self, payload: dict) -> tuple | None:
            if payload.get("bad"):
                raise ValueError("bad payload")
            return (payload.get("seq"),)

        async def _flush(self, rows: list[tuple]) -> None:
            raise RuntimeError("write boom")

    return _H(name)


def _flush_failed_lines(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [rec for rec in records if rec.getMessage() == "flush failed"]


@pytest.mark.asyncio
async def test_add_row_transform_failures_send_ten_events_a_window(captured_exceptions):
    from sentry_setup import CAPTURE_THROTTLE_S
    from state import state

    state.handlers.clear()
    h = _failing_handler("add-row-throttle-test")
    try:
        for seq in range(100):
            h._add_row({"bad": True, "seq": seq})
        h._add_row({"seq": 1})  # a good payload is still taken

        assert len(captured_exceptions.events) == 10
        for exc, kwargs in captured_exceptions.events:
            assert str(exc) == "bad payload"
            assert kwargs["tags"] == {"component": "handler", "channel": "add-row-throttle-test"}
            assert kwargs["context"]["sample"].startswith("{'bad': True, 'seq': ")
        assert captured_exceptions.failures_not_sent == [0] * 10
        assert h._batch == [(1,)]

        captured_exceptions.advance(CAPTURE_THROTTLE_S)
        h._add_row({"bad": True, "seq": 100})

        assert captured_exceptions.failures_not_sent[-1] == 90
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_a_stage_tag_still_rides_the_add_row_report(captured_exceptions):
    from state import state

    state.handlers.clear()
    h = _failing_handler("add-row-stage-test")
    try:
        h._add_row({"bad": True}, stage="drain_transform")

        assert captured_exceptions.events[0][1]["tags"] == {
            "component": "handler",
            "channel": "add-row-stage-test",
            "stage": "drain_transform",
        }
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_a_held_back_transform_failure_never_builds_its_sample(captured_exceptions):
    """The sample is ``str(payload)``, and a held-back failure must not pay for it."""
    from state import state

    class _Payload(dict):
        str_calls = 0

        def __str__(self) -> str:
            type(self).str_calls += 1
            return super().__str__()

    state.handlers.clear()
    h = _failing_handler("add-row-lazy-sample-test")
    try:
        for _ in range(100):
            h._add_row(_Payload(bad=True))

        assert len(captured_exceptions.events) == 10
        assert _Payload.str_calls == 10
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_thirty_failed_flushes_send_ten_events_and_thirty_lines(
    captured_exceptions, service_log_records
):
    from state import state

    state.handlers.clear()
    h = _failing_handler("flush-throttle-test")
    try:
        for _ in range(30):
            await h._safe_flush([(1,), (2,), (3,)])

        assert len(captured_exceptions.events) == 10
        for _, kwargs in captured_exceptions.events:
            assert kwargs["tags"] == {
                "component": "handler",
                "channel": "flush-throttle-test",
                "stage": "flush",
            }
            assert kwargs["context"] == {"batch_size": 3, "failures_not_sent": 0}
        assert state.handler("flush-throttle-test").lost_rows == 90  # every row of the 30
        lines = _flush_failed_lines(service_log_records)
        assert len(lines) == 30
        assert [line.sent_to_sentry for line in lines] == [True] * 10 + [False] * 20
        assert {line.batch_size for line in lines} == {3}
        assert {line.err for line in lines} == {"write boom"}
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_two_handlers_failing_flushes_in_one_window_each_get_their_own_ten(
    captured_exceptions, service_log_records
):
    """Review Focus 3: the dark pool and the gex handler fail in the same minute. The key
    is the handler, so neither one's sends use up the other's ten."""
    from state import state

    state.handlers.clear()
    dark_pool = _failing_handler("off_lit_trades")
    gex = _failing_handler("gex_strike_expiry")
    try:
        for _ in range(15):
            await dark_pool._safe_flush([(1,)])
            await gex._safe_flush([(1,)])

        channels = [kwargs["tags"]["channel"] for _, kwargs in captured_exceptions.events]
        assert sorted(channels) == ["gex_strike_expiry"] * 10 + ["off_lit_trades"] * 10
        lines = _flush_failed_lines(service_log_records)
        assert len(lines) == 30
        assert sum(line.sent_to_sentry for line in lines) == 20
    finally:
        state.handlers.clear()


@pytest.mark.asyncio
async def test_each_kind_of_report_of_one_handler_has_its_own_ten(monkeypatch, captured_exceptions):
    """The router's failed ``enqueue``, ``_add_row``'s failed transform and a lost batch
    are three keys of one handler: a minute of one of them sends its ten and leaves the
    other two their own."""
    import orjson

    from router import Router
    from state import state

    state.handlers.clear()
    h = _failing_handler("three-kinds-test")

    async def enqueue_boom(payload: dict) -> None:
        raise RuntimeError("enqueue boom")

    monkeypatch.setattr(h, "enqueue", enqueue_boom)
    router = Router({"three-kinds-test": h})
    frame = orjson.dumps(["three-kinds-test", {"x": 1}])
    try:
        for _ in range(15):
            await router.dispatch(frame)
            h._add_row({"bad": True})
            await h._safe_flush([(1,)])

        kinds = [
            (kwargs["tags"]["component"], kwargs["tags"].get("stage"))
            for _, kwargs in captured_exceptions.events
        ]
        assert sorted(kinds, key=str) == sorted(
            [("router", None)] * 10 + [("handler", None)] * 10 + [("handler", "flush")] * 10,
            key=str,
        )
    finally:
        state.handlers.clear()


# ----------------------------------------------------------------------
# Handler.run: the timeout path's work runs outside the ``except TimeoutError``
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_on_tick_exception_on_timeout_path_has_no_timeout_context(monkeypatch):
    """A tick that raises on the batch-interval timeout is reported as itself. It
    must not carry the ``TimeoutError`` that woke the consumer as ``__context__``:
    Sentry would show it as "during handling of the above exception"."""
    import handlers.base as base_mod
    from state import state

    state.handlers.clear()
    captured: list[BaseException] = []
    monkeypatch.setattr(base_mod, "capture_exception", lambda exc, **_kw: captured.append(exc))
    h = _TickHandlers.build("tick-context-test")
    h.tick_error = RuntimeError("tick boom")
    monkeypatch.setattr(h, "_batch_interval", 0.02)
    task = asyncio.create_task(h.run())
    try:
        await _wait_until(lambda: len(captured) == 1)

        assert str(captured[0]) == "tick boom"
        assert captured[0].__context__ is None
    finally:
        await _cancel(task)
        state.handlers.clear()


@pytest.mark.asyncio
async def test_flush_exception_on_timeout_path_has_no_timeout_context(monkeypatch):
    """The time-based flush is on the same path: a write that fails there is
    reported without the ``TimeoutError`` as its ``__context__`` either."""
    from state import state

    state.handlers.clear()
    captured: list[BaseException] = []
    monkeypatch.setattr(sentry_setup, "capture_exception", lambda exc, **_kw: captured.append(exc))
    h = _TickHandlers.build("flush-context-test")

    async def _failing_flush(rows: list[tuple]) -> None:
        raise RuntimeError("write boom")

    monkeypatch.setattr(h, "_flush", _failing_flush)
    monkeypatch.setattr(h, "_batch_size", 100)
    monkeypatch.setattr(h, "_batch_interval", 0.02)
    task = asyncio.create_task(h.run())
    try:
        await h.enqueue({"seq": 1})
        await _wait_until(lambda: len(captured) == 1)

        assert str(captured[0]) == "write boom"
        assert captured[0].__context__ is None
    finally:
        await _cancel(task)
        state.handlers.clear()
