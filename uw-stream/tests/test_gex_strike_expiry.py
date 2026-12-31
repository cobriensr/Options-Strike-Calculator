"""Unit tests for GexStrikeExpiryHandler._transform.

DB writes are not exercised here — those are covered by an integration
test once the daemon is connected to a real UW Advanced-tier socket.
These tests verify the payload-to-row mapping, type coercion, and
rejection logic at the handler boundary.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from config import settings
from handlers import gex_strike_expiry as gex_mod
from handlers.gex_strike_expiry import (
    _COLUMNS,
    GexStrikeExpiryHandler,
    _ms_epoch_to_minute,
    _to_date,
    _to_decimal,
)
from state import state
from utils import timestamps
from utils.timestamps import MAX_FUTURE_SKEW_MS

_FIXTURE_PATH = Path(__file__).parent / "fixtures" / "gex_strike_expiry_sample.json"
# The fixture's timestamp: 2026-05-01T19:25:30Z.
_FIXTURE_MS = 1_777_663_530_000
# The wall clock the timestamp guard sees: five minutes after the fixture's
# frame, so the future bound is a fixed number and not today's date.
_NOW_MS = _FIXTURE_MS + 300_000
# Fixture's expiry is 2026-05-01 — pin "today" to match so the
# 0DTE-only filter introduced by the greek-heatmap retention spec
# (docs/superpowers/specs/greek-heatmap-ws-retention-2026-05-15.md)
# admits the fixture's rows. Each test that exercises a happy path
# must patch `handlers.gex_strike_expiry._today_et` against this date.
_FIXTURE_EXPIRY = date(2026, 5, 1)


@pytest.fixture(autouse=True)
def pin_today_to_fixture(monkeypatch):
    """Pin _today_et to the fixture's expiry by default. Tests that
    explicitly exercise the today-ET filter (TestExpiryNotTodayFilter)
    override this monkeypatch with their own values."""
    monkeypatch.setattr("handlers.gex_strike_expiry._today_et", lambda: _FIXTURE_EXPIRY)


@pytest.fixture(autouse=True)
def pin_clock_to_fixture(monkeypatch):
    monkeypatch.setattr(timestamps, "_now_ms", lambda: _NOW_MS)


@pytest.fixture
def payload() -> dict:
    with open(_FIXTURE_PATH) as f:
        return json.load(f)


@pytest.fixture
def handler() -> GexStrikeExpiryHandler:
    return GexStrikeExpiryHandler()


@pytest.fixture
def col_idx() -> dict[str, int]:
    return {name: i for i, name in enumerate(_COLUMNS)}


class TestTransform:
    def test_returns_tuple_with_correct_arity(self, handler, payload):
        row = handler._transform(payload)
        assert row is not None
        assert len(row) == len(_COLUMNS)

    def test_identity_fields(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["ticker"]] == "SPY"
        assert row[col_idx["expiry"]] == date(2026, 5, 1)
        assert row[col_idx["strike"]] == Decimal("722")

    def test_ts_minute_truncated_to_minute(self, handler, payload, col_idx):
        row = handler._transform(payload)
        ts = row[col_idx["ts_minute"]]
        assert isinstance(ts, datetime)
        assert ts.tzinfo is not None
        # 1777663530000 ms = 2026-05-01T19:25:30 UTC → truncated to 19:25:00
        assert ts == datetime(2026, 5, 1, 19, 25, 0, tzinfo=UTC)
        assert ts.second == 0
        assert ts.microsecond == 0

    def test_string_priced_fields_become_decimal(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["price"]] == Decimal("722.18")
        assert row[col_idx["call_gamma_oi"]] == Decimal("174792.59")
        assert row[col_idx["put_gamma_oi"]] == Decimal("-1172037.66")
        assert row[col_idx["call_charm_oi"]] == Decimal("85658181.72")
        assert row[col_idx["put_vanna_bid_vol"]] == Decimal("-321.27")

    def test_raw_payload_preserved(self, handler, payload, col_idx):
        row = handler._transform(payload)
        # Last column is the JSONB raw_payload — preserved verbatim.
        assert row[col_idx["raw_payload"]] is payload


class TestTransformRejection:
    def test_rejects_missing_ticker(self, handler, payload):
        del payload["ticker"]
        assert handler._transform(payload) is None

    def test_rejects_empty_ticker(self, handler, payload):
        payload["ticker"] = ""
        assert handler._transform(payload) is None

    def test_rejects_missing_expiry(self, handler, payload):
        del payload["expiry"]
        assert handler._transform(payload) is None

    def test_rejects_unparseable_expiry(self, handler, payload):
        payload["expiry"] = "not-a-date"
        assert handler._transform(payload) is None

    def test_rejects_missing_strike(self, handler, payload):
        del payload["strike"]
        assert handler._transform(payload) is None

    def test_rejects_missing_timestamp(self, handler, payload):
        del payload["timestamp"]
        assert handler._transform(payload) is None


# What the old helper turned into a 1970 minute (0, -1), a 1999 minute (one ms
# before 2000-01-01), a 2100 minute, or raised on (OverflowError for the two
# non-finite spellings, OSError for 10^17 ms).
_IMPLAUSIBLE_STAMPS = [0, -1, 946_684_799_999, 4_102_444_800_000, "Infinity", float("inf"), 10**17]


def _warning_kinds(mock_log) -> list[str | None]:
    return [c.kwargs.get("kind") for c in mock_log.warning.call_args_list]


class TestTimestampGuard:
    """``timestamp`` goes through utils.timestamps.parse_timestamp, then is cut to the minute.

    One far-future ``ts_minute`` on a today-expiry row would anchor the live
    read in api/_lib/db-gex-strike-expiry.ts (``MAX(ts_minute)``) in the
    future, so its ``ws_series`` would hold only the bogus rows and the REST
    fallback (which runs only when ``ws_series`` is empty) would stay off.
    """

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_STAMPS, ids=repr)
    def test_implausible_stamp_is_rejected_without_raising(self, handler, payload, bad):
        payload["timestamp"] = bad

        with (
            patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log,
            patch("sentry_setup.capture_exception") as mock_capture,
        ):
            handler._add_row(payload)  # the path a frame takes; it reports a raise to Sentry

        assert handler._batch == []
        mock_capture.assert_not_called()
        assert _warning_kinds(mock_log) == ["missing_timestamp"]

    def test_rejection_log_carries_the_raw_stamp(self, handler, payload):
        payload["timestamp"] = "Infinity"

        with patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        (call,) = mock_log.warning.call_args_list
        assert call.kwargs["scope"] == "gex_strike_expiry"
        assert call.kwargs["kind"] == "missing_timestamp"
        assert "missing or implausible" in call.kwargs["message"]
        assert call.kwargs["extra"] == {"ticker": "SPY", "raw_ts": "Infinity"}

    def test_an_absent_stamp_is_logged_with_none(self, handler, payload):
        del payload["timestamp"]

        with patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        (call,) = mock_log.warning.call_args_list
        assert call.kwargs["kind"] == "missing_timestamp"
        assert call.kwargs["extra"] == {"ticker": "SPY", "raw_ts": None}

    @pytest.mark.parametrize("stamp", [_FIXTURE_MS + 999, str(_FIXTURE_MS + 999)], ids=repr)
    def test_in_window_stamp_is_cut_to_its_minute(self, handler, payload, col_idx, stamp):
        payload["timestamp"] = stamp

        row = handler._transform(payload)

        assert row[col_idx["ts_minute"]] == datetime(2026, 5, 1, 19, 25, 0, tzinfo=UTC)

    def test_the_future_bound_follows_the_clock(self, handler, payload, col_idx):
        # Exactly the allowed skew ahead is accepted (and cut to its minute); one
        # ms more is not. The bound is the wall clock plus the skew, not a fixed
        # far-future constant.
        payload["timestamp"] = _NOW_MS + MAX_FUTURE_SKEW_MS
        row = handler._transform(payload)
        assert row[col_idx["ts_minute"]] == datetime(2026, 5, 1, 19, 35, 0, tzinfo=UTC)

        payload["timestamp"] = _NOW_MS + MAX_FUTURE_SKEW_MS + 1
        with patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None
        assert _warning_kinds(mock_log) == ["missing_timestamp"]

    @pytest.mark.parametrize("fractional", [f"{_FIXTURE_MS}.5", "1e3"], ids=repr)
    def test_decimal_and_exponent_strings_are_rejected(self, handler, payload, fractional):
        # UW sends integer milliseconds. The shared parser reads a string of
        # digits as epoch ms and anything else as ISO-8601, so these are neither;
        # the old helper truncated the first and read the second as 1000 ms (a
        # 1970 minute). Pinned so a change to the parser's contract shows up here.
        payload["timestamp"] = fractional

        with patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None
        assert _warning_kinds(mock_log) == ["missing_timestamp"]

    def test_offset_aware_iso_stamp_is_accepted(self, handler, payload, col_idx):
        # 14:25:30 at -05:00 is 19:25:30Z. The old helper had no ISO path.
        payload["timestamp"] = "2026-05-01T14:25:30-05:00"

        row = handler._transform(payload)

        assert row[col_idx["ts_minute"]] == datetime(2026, 5, 1, 19, 25, 0, tzinfo=UTC)


@pytest.mark.usefixtures("clean_handler_state")
class TestBadStampCount:
    """A frame dropped for want of a usable ``timestamp`` adds 1 to ``bad_stamps``.

    Every other rejection (ticker, expiry, strike) adds 0, and so does a frame
    ``enqueue`` filters for another expiry: that is ``filtered``, not a bad stamp.
    """

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_STAMPS, ids=repr)
    def test_an_implausible_timestamp_adds_one(self, handler, payload, bad):
        payload["timestamp"] = bad

        handler._add_row(payload)  # the path a frame takes

        assert handler._batch == []
        assert _metrics().bad_stamps == 1

    def test_an_absent_timestamp_adds_one(self, handler, payload):
        del payload["timestamp"]

        handler._add_row(payload)

        assert _metrics().bad_stamps == 1

    def test_each_rejected_frame_adds_one(self, handler, payload):
        del payload["timestamp"]
        for _ in range(3):
            handler._add_row(payload)

        assert _metrics().bad_stamps == 3

    def test_a_good_frame_adds_nothing(self, handler, payload):
        handler._add_row(payload)

        assert len(handler._batch) == 1
        assert _metrics().bad_stamps == 0

    @pytest.mark.parametrize(
        ("field", "value"),
        [
            ("ticker", None),
            ("ticker", ""),
            ("expiry", None),
            ("expiry", "not-a-date"),
            ("expiry", "2026-05-08"),  # a valid date that is not today
            ("strike", None),
        ],
        ids=["no-ticker", "empty-ticker", "no-expiry", "bad-expiry", "not-today", "no-strike"],
    )
    def test_a_frame_rejected_for_another_reason_adds_nothing(self, handler, payload, field, value):
        payload[field] = value

        handler._add_row(payload)

        assert handler._batch == []
        assert _metrics().bad_stamps == 0

    @pytest.mark.asyncio
    async def test_a_frame_filtered_before_the_queue_adds_nothing(self, handler, payload):
        payload["expiry"] = "2026-05-08"
        del payload["timestamp"]  # its stamp is bad too, but enqueue never reads it

        await handler.enqueue(payload)

        assert _metrics().filtered == 1
        assert _metrics().bad_stamps == 0


# The strings a strike can arrive as that are not a finite number: the non-finite
# spellings ``Decimal`` parses, and text that is not a number at all. Only the quoted
# form can reach the handler: the router's ``orjson.loads`` rejects a bare NaN or
# Infinity token, but a JSON string holding one is valid JSON.
_UNUSABLE_STRIKES = ["NaN", "-NaN", "sNaN", "Infinity", "-Infinity", "inf", "abc"]


class TestUnusableStrike:
    """A strike UW sent that is not a finite number is rejected, and reported to Sentry.

    ``_flush`` sorts and dedupes on the strike. A NaN strike sharing a
    (ticker, expiry) with another row raises ``decimal.InvalidOperation`` in the
    sort, and an sNaN raises ``TypeError`` (unhashable) in the dedupe dict, even
    alone. Either way ``_safe_flush`` lost the whole batch before any DB call, so the
    frame is rejected in ``_transform``, one at a time. A strike that is missing or
    empty is the old ``missing_strike`` warning and sends nothing.
    """

    @pytest.mark.parametrize("bad", _UNUSABLE_STRIKES)
    def test_an_unusable_strike_is_rejected_with_the_unusable_numeric_field_error(
        self, handler, payload, bad
    ):
        payload["strike"] = bad

        with patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["scope"] == "gex_strike_expiry"
        assert call.kwargs["kind"] == "unusable_numeric_field"
        assert "no column can hold" in call.kwargs["message"]
        assert call.kwargs["extra"] == {"ticker": "SPY", "raw_strike": bad}
        assert _warning_kinds(mock_log) == []

    def test_a_long_unusable_strike_is_cut_to_200_characters_in_the_log_and_the_event(
        self, handler, payload, sentry_alerts
    ):
        # The strike goes to Sentry as an error event, so a 100k-character one must not
        # go in whole; every other unusable-value report cuts the raw value the same way.
        payload["strike"] = "x" * 5000

        with patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"] == {"ticker": "SPY", "raw_strike": "x" * 200}

        assert handler._transform(payload) is None
        assert sentry_alerts.events[0][1]["context"]["raw_strike"] == "x" * 200

    @pytest.mark.parametrize("absent", [None, ""], ids=repr)
    def test_a_missing_or_empty_strike_keeps_the_missing_strike_warning(
        self, handler, payload, absent
    ):
        payload["strike"] = absent

        with patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        (call,) = mock_log.warning.call_args_list
        assert call.kwargs["scope"] == "gex_strike_expiry"
        assert call.kwargs["kind"] == "missing_strike"
        assert call.kwargs["extra"] == {"ticker": "SPY", "raw_strike": absent}
        assert mock_log.error.call_args_list == []

    def test_a_strike_missing_from_the_frame_keeps_the_missing_strike_warning(
        self, handler, payload
    ):
        del payload["strike"]

        with patch("handlers.gex_strike_expiry.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _warning_kinds(mock_log) == ["missing_strike"]
        assert mock_log.error.call_args_list == []

    @pytest.mark.parametrize("bad", _UNUSABLE_STRIKES)
    def test_an_unusable_strike_sends_one_sentry_error(self, handler, payload, sentry_alerts, bad):
        payload["strike"] = bad

        assert handler._transform(payload) is None

        assert sentry_alerts.kinds == ["unusable_numeric_field"]
        message, kwargs = sentry_alerts.events[0]
        assert message == "gex_strike_expiry strike no column can hold"
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {
            "component": "gex_strike_expiry",
            "kind": "unusable_numeric_field",
        }
        assert kwargs["context"]["ticker"] == "SPY"
        assert kwargs["context"]["raw_strike"] == bad

    @pytest.mark.parametrize("absent", [None, ""], ids=repr)
    def test_a_missing_or_empty_strike_sends_nothing(
        self, handler, payload, sentry_alerts, service_log_records, absent
    ):
        payload["strike"] = absent

        assert handler._transform(payload) is None

        assert sentry_alerts.events == []
        warnings = [r.kind for r in service_log_records if r.levelno == logging.WARNING]
        assert warnings == ["missing_strike"]

    def test_a_burst_of_bad_strikes_is_one_event_per_window(self, handler, payload, sentry_alerts):
        for _ in range(1000):
            assert handler._transform({**payload, "strike": "NaN"}) is None

        assert sentry_alerts.kinds == ["unusable_numeric_field"]

        sentry_alerts.advance(61.0)
        handler._transform({**payload, "strike": "NaN"})
        assert sentry_alerts.kinds == ["unusable_numeric_field"] * 2

    @pytest.mark.parametrize("bad", _UNUSABLE_STRIKES)
    def test_an_unusable_strike_frame_adds_no_row_and_does_not_reach_the_exception_report(
        self, handler, payload, bad
    ):
        payload["strike"] = bad

        with patch("sentry_setup.capture_exception") as mock_capture:
            handler._add_row(payload)  # the path a frame takes; it reports a raise to Sentry

        assert handler._batch == []
        mock_capture.assert_not_called()

    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("5000", Decimal("5000")),
            ("5000.5", Decimal("5000.5")),
            ("-5", Decimal("-5")),
            ("5E+3", Decimal("5000")),
            (5000, Decimal("5000")),
            (5000.5, Decimal("5000.5")),
            ("0", Decimal("0")),  # falsy but finite: the check is not ``if not strike``
        ],
        ids=repr,
    )
    def test_finite_strike_still_parses_unchanged(self, handler, payload, col_idx, raw, expected):
        payload["strike"] = raw

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx["strike"]] == expected

    @pytest.mark.asyncio
    @pytest.mark.parametrize("bad", _UNUSABLE_STRIKES)
    async def test_one_bad_strike_does_not_cost_the_batch_its_good_rows(
        self, handler, payload, col_idx, bad
    ):
        # Same ticker and expiry throughout, so the old code sorted and hashed the
        # bad strike against its neighbours.
        strikes: list = ["5000", "5005", bad, "5010", "5015", "5020"]
        for strike in strikes:
            handler._add_row({**payload, "strike": strike})

        captured: list[list[tuple]] = []

        def capture(**kwargs):
            captured.append(list(kwargs["rows"]))

        with patch("handlers.gex_strike_expiry.db") as mock_db:
            mock_db.bulk_upsert_replace = AsyncMock(side_effect=capture)
            await handler._flush(handler._batch)

        assert len(captured) == 1
        assert [r[col_idx["strike"]] for r in captured[0]] == [
            Decimal("5000"),
            Decimal("5005"),
            Decimal("5010"),
            Decimal("5015"),
            Decimal("5020"),
        ]


# ``price`` and the 24 Greek columns: unconstrained NUMERIC, nullable, in table order.
_DECIMAL_COLUMNS = _COLUMNS[_COLUMNS.index("price") : _COLUMNS.index("raw_payload")]


def test_the_decimal_columns_are_price_and_the_24_greeks():
    # The tests below run over every one of them, so the slice must be the right one.
    assert len(_DECIMAL_COLUMNS) == 25
    assert _DECIMAL_COLUMNS[:2] == ["price", "call_gamma_oi"]
    assert _DECIMAL_COLUMNS[-1] == "put_vanna_bid_vol"


# The 25 columns the spec's 12-24 measurement found never NULL, written out: a list built from
# ``_COLUMNS`` would follow the handler's own slice and prove nothing about it.
_WATCHED = [
    "price",
    "call_gamma_oi",
    "put_gamma_oi",
    "call_charm_oi",
    "put_charm_oi",
    "call_vanna_oi",
    "put_vanna_oi",
    "call_gamma_vol",
    "put_gamma_vol",
    "call_charm_vol",
    "put_charm_vol",
    "call_vanna_vol",
    "put_vanna_vol",
    "call_gamma_ask_vol",
    "call_gamma_bid_vol",
    "put_gamma_ask_vol",
    "put_gamma_bid_vol",
    "call_charm_ask_vol",
    "call_charm_bid_vol",
    "put_charm_ask_vol",
    "put_charm_bid_vol",
    "call_vanna_ask_vol",
    "call_vanna_bid_vol",
    "put_vanna_ask_vol",
    "put_vanna_bid_vol",
]


class TestWatchedColumns:
    """The columns the rows watch's empty-column check judges: ``price`` and the 24 Greeks.

    Each is named with its place in the row tuple, which ``_transform`` fixes, so a reorder
    of ``_COLUMNS`` or of the tuple that leaves a name pointing at another field fails here.
    """

    def test_the_watched_columns_are_price_and_the_24_greeks_in_table_order(self):
        names = [name for name, _index in GexStrikeExpiryHandler.watched_columns]

        assert len(_WATCHED) == 25
        assert names == _WATCHED

    def test_watched_columns_name_real_columns(self):
        for name, index in GexStrikeExpiryHandler.watched_columns:
            assert _COLUMNS[index] == name

    def test_a_transformed_row_holds_each_watched_field_at_its_place(self, handler, payload):
        # A different value in every field, so two columns that swapped places would show.
        watched = GexStrikeExpiryHandler.watched_columns
        sent = {name: Decimal(position + 1) for position, (name, _index) in enumerate(watched)}

        row = handler._transform({**payload, **{name: str(value) for name, value in sent.items()}})

        assert row is not None
        for name, index in watched:
            assert row[index] == sent[name], name

    def test_the_handler_keeps_a_fill_clock_for_each_watched_column_only(self, handler):
        assert list(handler.column_filled_at) == _WATCHED
        assert set(handler.column_filled_at.values()) == {None}


class TestUnusablePriceAndGreeks:
    """A price or Greek UW sent that is not a usable number is NULL, and reported once a minute.

    A NaN or an infinity is not stored (owner decisions 2026-12-18, open question 6 of
    the spec), and neither is text that is not a number. The columns are nullable, so the row is kept
    with NULL there and the report is ``unusable_value_nulled``, as for the other
    handlers' nullable columns. A value that is missing or ``""`` is NULL and sends
    nothing. ``sentry_alerts`` (conftest.py) is the real throttle on a fake clock with
    ``capture_message`` recorded.
    """

    @pytest.mark.parametrize("column", _DECIMAL_COLUMNS)
    def test_a_nan_in_any_of_the_columns_is_null_with_the_row_kept_and_one_report(
        self, handler, payload, col_idx, sentry_alerts, column
    ):
        control = handler._transform(dict(payload))
        payload[column] = "NaN"

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        # Everything else is what the frame carried before: ``raw_payload`` is the
        # payload itself, so it is left out of the comparison.
        for name, i in col_idx.items():
            if name not in {column, "raw_payload"}:
                assert row[i] == control[i], name
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        message, kwargs = sentry_alerts.events[0]
        assert message == "gex_strike_expiry value no column can hold, written as NULL"
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "gex_strike_expiry", "kind": "unusable_value_nulled"}
        assert kwargs["context"]["column"] == column
        assert kwargs["context"]["raw"] == "NaN"

    @pytest.mark.parametrize("column", ["price", "call_gamma_oi"])
    @pytest.mark.parametrize(
        "nan", ["NaN", "sNaN", "-nan", "-sNaN", "NAN12", float("nan")], ids=repr
    )
    def test_every_spelling_of_nan_is_null_and_reported(
        self, handler, payload, col_idx, sentry_alerts, column, nan
    ):
        payload[column] = nan

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        assert sentry_alerts.events[0][1]["context"]["raw"] == str(nan)

    @pytest.mark.parametrize("column", ["price", "put_charm_bid_vol"])
    def test_text_that_is_not_a_number_is_null_and_reported(
        self, handler, payload, col_idx, sentry_alerts, column
    ):
        payload[column] = "abc"

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        assert sentry_alerts.events[0][1]["context"]["column"] == column
        assert sentry_alerts.events[0][1]["context"]["raw"] == "abc"

    def test_the_raw_value_in_the_report_is_cut_to_200_characters(
        self, handler, payload, sentry_alerts
    ):
        payload["call_gamma_oi"] = "x" * 5000

        handler._transform(payload)

        assert sentry_alerts.events[0][1]["context"]["raw"] == "x" * 200

    def test_two_bad_frames_inside_a_minute_send_one_event_and_the_next_window_another(
        self, handler, payload, sentry_alerts
    ):
        handler._transform({**payload, "price": "NaN"})
        sentry_alerts.advance(30.0)
        handler._transform({**payload, "call_gamma_oi": "abc"})  # a different column, same window

        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        assert sentry_alerts.events[0][1]["context"]["column"] == "price"  # the head's

        sentry_alerts.advance(31.0)
        handler._transform({**payload, "put_gamma_oi": "NaN"})
        assert sentry_alerts.kinds == ["unusable_value_nulled"] * 2
        assert sentry_alerts.events[1][1]["context"]["column"] == "put_gamma_oi"

    def test_a_burst_of_bad_frames_is_one_event(self, handler, payload, sentry_alerts):
        for _ in range(1000):
            assert handler._transform({**payload, "price": "sNaN"}) is not None

        assert sentry_alerts.kinds == ["unusable_value_nulled"]

    @pytest.mark.parametrize("column", _DECIMAL_COLUMNS)
    @pytest.mark.parametrize("absent", [None, ""], ids=repr)
    def test_an_empty_value_is_null_and_sends_nothing(
        self, handler, payload, col_idx, sentry_alerts, column, absent
    ):
        payload[column] = absent

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        assert sentry_alerts.events == []

    @pytest.mark.parametrize("column", _DECIMAL_COLUMNS)
    def test_a_column_missing_from_the_frame_is_null_and_sends_nothing(
        self, handler, payload, col_idx, sentry_alerts, column
    ):
        del payload[column]

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        assert sentry_alerts.events == []

    def test_a_good_frame_sends_nothing(self, handler, payload, sentry_alerts):
        assert handler._transform(payload) is not None
        assert sentry_alerts.events == []

    def test_a_frame_rejected_for_something_else_does_not_report_its_values(
        self, handler, payload, sentry_alerts
    ):
        # The values are parsed after the checks that reject a frame, so a frame dropped
        # for its timestamp is not also an event for its NaN.
        payload["timestamp"] = "Infinity"
        payload["price"] = "NaN"

        assert handler._transform(payload) is None

        assert sentry_alerts.events == []

    @pytest.mark.parametrize("column", ["price", "call_gamma_oi", "put_vanna_bid_vol"])
    @pytest.mark.parametrize("bad", ["NaN", "sNaN", "abc"])
    def test_a_bad_value_does_not_reach_the_exception_report(self, handler, payload, column, bad):
        payload[column] = bad

        with patch("sentry_setup.capture_exception") as mock_capture:
            handler._add_row(payload)

        mock_capture.assert_not_called()
        assert len(handler._batch) == 1

    @pytest.mark.parametrize("column", ["price", "call_gamma_oi"])
    @pytest.mark.parametrize("infinity", ["Infinity", "-Infinity", "inf"])
    def test_an_infinity_is_null_with_the_row_kept_and_one_report(
        self, handler, payload, col_idx, sentry_alerts, column, infinity
    ):
        # These columns are unconstrained NUMERIC, which would store an infinity on
        # Postgres 14 and later (the other tables' columns have a precision and do not).
        # The owner decided on 2026-12-18 that it is NULL here too, as a NaN is.
        payload[column] = infinity

        row = handler._transform(payload)

        assert row is not None
        assert row[col_idx[column]] is None
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        context = sentry_alerts.events[0][1]["context"]
        assert context["column"] == column
        assert context["raw"] == infinity

    @pytest.mark.parametrize("column", ["price", "call_gamma_oi", "put_vanna_bid_vol"])
    @pytest.mark.parametrize("infinity", ["Infinity", "-Infinity"])
    def test_an_infinity_does_not_reach_the_exception_report(
        self, handler, payload, column, infinity
    ):
        payload[column] = infinity

        with patch("sentry_setup.capture_exception") as mock_capture:
            handler._add_row(payload)

        mock_capture.assert_not_called()
        assert len(handler._batch) == 1


class TestEmptyStringNumericQuirk:
    """UW emits ``""`` (empty string) on greek fields that aren't
    computable for the bar — see unusual-whales-websocket skill.

    The handler must coerce these to None (NULL in DB) rather than 0,
    so downstream queries can distinguish "absent" from "zero exposure."
    """

    def test_empty_string_call_gamma_becomes_none(self, handler, payload, col_idx):
        payload["call_gamma_oi"] = ""
        row = handler._transform(payload)
        assert row is not None
        assert row[col_idx["call_gamma_oi"]] is None

    def test_empty_string_charm_becomes_none(self, handler, payload, col_idx):
        payload["put_charm_vol"] = ""
        row = handler._transform(payload)
        assert row is not None
        assert row[col_idx["put_charm_vol"]] is None


class TestHelperFunctions:
    def test_to_decimal_handles_string_number(self):
        assert _to_decimal("722.18") == Decimal("722.18")

    def test_to_decimal_handles_negative(self):
        assert _to_decimal("-1172037.66") == Decimal("-1172037.66")

    def test_to_decimal_handles_empty_string(self):
        assert _to_decimal("") is None

    def test_to_decimal_handles_none(self):
        assert _to_decimal(None) is None

    def test_to_decimal_handles_garbage(self):
        assert _to_decimal("not a number") is None

    @pytest.mark.parametrize(
        "nan",
        ["NaN", "-NaN", "nan", "NaN12", "sNaN", "-sNaN", float("nan"), Decimal("NaN")],
        ids=repr,
    )
    def test_to_decimal_returns_none_for_a_nan_quiet_or_signalling(self, nan):
        # Before anything compares or hashes it: an sNaN raises on both.
        assert _to_decimal(nan) is None

    @pytest.mark.parametrize(
        "infinity",
        ["Infinity", "-Infinity", "inf", "-inf", float("inf"), Decimal("-Infinity")],
        ids=repr,
    )
    def test_to_decimal_returns_none_for_an_infinity(self, infinity):
        assert _to_decimal(infinity) is None

    def test_to_date_iso_string(self):
        assert _to_date("2026-05-01") == date(2026, 5, 1)

    def test_to_date_invalid(self):
        assert _to_date("garbage") is None
        assert _to_date("") is None
        assert _to_date(None) is None

    def test_ms_epoch_truncates_to_minute(self):
        # 1777663530000 ms = 2026-05-01T19:25:30 UTC
        ts = _ms_epoch_to_minute(1777663530000)
        assert ts == datetime(2026, 5, 1, 19, 25, 0, tzinfo=UTC)

    def test_ms_epoch_handles_string(self):
        ts = _ms_epoch_to_minute("1777663530000")
        assert ts == datetime(2026, 5, 1, 19, 25, 0, tzinfo=UTC)

    def test_ms_epoch_handles_empty(self):
        assert _ms_epoch_to_minute("") is None
        assert _ms_epoch_to_minute(None) is None

    def test_columns_list_matches_table_definition(self):
        # Sanity: the transform's tuple shape must match _COLUMNS length.
        # The actual SQL column list is in api/_lib/db-migrations.ts
        # migration #111 — test_db.test.ts asserts that side.
        assert len(_COLUMNS) == 30
        assert _COLUMNS[0] == "ticker"
        assert _COLUMNS[-1] == "raw_payload"
        # Conflict cols must be a subset of _COLUMNS.
        from handlers.gex_strike_expiry import _CONFLICT_COLS

        for c in _CONFLICT_COLS:
            assert c in _COLUMNS


class TestFlushSortsByConflictKey:
    """`_flush` sorts each batch by the conflict key before handing it to
    db.bulk_upsert_replace.

    The sort was added against an AB-BA deadlock with the REST cron that
    once wrote the same table on overlapping minutes (Sentry 4G/4M). That
    cron was retired on 2026-12-16 and this handler is now the table's
    only multi-row writer, so the sort stays as the lock-order contract
    for any writer that batches rows for it. These tests keep pinning it.
    """

    @pytest.mark.asyncio
    async def test_flush_sorts_rows_by_ticker_expiry_strike_ts_minute(self):
        handler = GexStrikeExpiryHandler()
        # Deliberately disordered: same minute, mixed strikes, mixed
        # tickers, mixed expiries. The expected output is lexicographic
        # by (ticker, expiry, strike, ts_minute).
        ts = datetime(2026, 5, 7, 19, 30, 0, tzinfo=UTC)
        # Row tuples here are length-4 stand-ins for the 30-tuple — only
        # the conflict-key positions are inspected by the sort.
        unordered: list[tuple] = [
            ("SPY", date(2026, 5, 8), Decimal("722"), ts),
            ("QQQ", date(2026, 5, 7), Decimal("530"), ts),
            ("SPY", date(2026, 5, 7), Decimal("723"), ts),
            ("SPY", date(2026, 5, 7), Decimal("722"), ts),
            ("QQQ", date(2026, 5, 7), Decimal("525"), ts),
        ]
        captured: list[list[tuple]] = []

        def capture(**kwargs):
            # AsyncMock awaits the result; a sync side_effect returning
            # None makes the awaited mock resolve to None.
            captured.append(list(kwargs["rows"]))

        with patch("handlers.gex_strike_expiry.db") as mock_db:
            mock_db.bulk_upsert_replace = AsyncMock(side_effect=capture)
            await handler._flush(unordered)

        assert len(captured) == 1
        sorted_rows = captured[0]
        # Lexicographic order: QQQ before SPY; within SPY, earlier
        # expiry first; within (SPY, 2026-05-07), strike 722 then 723.
        assert sorted_rows == [
            ("QQQ", date(2026, 5, 7), Decimal("525"), ts),
            ("QQQ", date(2026, 5, 7), Decimal("530"), ts),
            ("SPY", date(2026, 5, 7), Decimal("722"), ts),
            ("SPY", date(2026, 5, 7), Decimal("723"), ts),
            ("SPY", date(2026, 5, 8), Decimal("722"), ts),
        ]

    @pytest.mark.asyncio
    async def test_flush_sorts_rows_for_deterministic_lock_order(self):
        """``bulk_upsert_replace`` writes the batch as one
        ``INSERT … SELECT … FROM unnest(…) WITH ORDINALITY`` statement
        ordered by ``uw_unnest_ord``, so the rows go in, and Postgres
        takes their row locks, in the order this handler hands them
        over. That makes the pre-flush sort the lock-order contract for
        the table. The REST cron that once raced this handler is
        retired, but a writer that batches overlapping keys in another
        order would bring back the AB-BA deadlock that Sentry issues
        4G / 4M tracked. Failing this test is a hard signal that the
        contract is broken.
        """
        handler = GexStrikeExpiryHandler()
        ts = datetime(2026, 5, 7, 19, 30, 0, tzinfo=UTC)
        # Strikes deliberately out-of-order; expected order is sorted
        # ascending by strike (under the same ticker / expiry / minute).
        unordered: list[tuple] = [
            ("SPY", date(2026, 5, 7), Decimal("1000"), ts),
            ("SPY", date(2026, 5, 7), Decimal("5000"), ts),
            ("SPY", date(2026, 5, 7), Decimal("2000"), ts),
            ("SPY", date(2026, 5, 7), Decimal("4000"), ts),
        ]
        captured: list[list[tuple]] = []

        def capture(**kwargs):
            captured.append(list(kwargs["rows"]))

        with patch("handlers.gex_strike_expiry.db") as mock_db:
            mock_db.bulk_upsert_replace = AsyncMock(side_effect=capture)
            await handler._flush(unordered)

        assert len(captured) == 1
        assert captured[0] == [
            ("SPY", date(2026, 5, 7), Decimal("1000"), ts),
            ("SPY", date(2026, 5, 7), Decimal("2000"), ts),
            ("SPY", date(2026, 5, 7), Decimal("4000"), ts),
            ("SPY", date(2026, 5, 7), Decimal("5000"), ts),
        ]

    @pytest.mark.asyncio
    async def test_flush_passes_through_table_columns_conflict(self):
        # The sort is the only thing this layer adds; everything else
        # must pass through to db.bulk_upsert_replace untouched so the
        # SQL contract stays intact.
        handler = GexStrikeExpiryHandler()
        ts = datetime(2026, 5, 7, 19, 30, 0, tzinfo=UTC)
        rows: list[tuple] = [("SPY", date(2026, 5, 7), Decimal("722"), ts)]
        with patch("handlers.gex_strike_expiry.db") as mock_db:
            mock_db.bulk_upsert_replace = AsyncMock()
            await handler._flush(rows)
            mock_db.bulk_upsert_replace.assert_awaited_once()
            call_kwargs = mock_db.bulk_upsert_replace.await_args.kwargs
            assert call_kwargs["table"] == "ws_gex_strike_expiry"
            assert call_kwargs["columns"] == _COLUMNS
            assert call_kwargs["conflict_cols"] == [
                "ticker",
                "expiry",
                "strike",
                "ts_minute",
            ]


class TestFlushDeduplicatesByConflictKey:
    """UW pushes sub-second updates within the same minute for the same
    (ticker, expiry, strike). After ``_transform`` truncates to
    ``ts_minute`` those updates collapse onto the same conflict key, so
    a single batch can contain duplicates. ``ON CONFLICT DO UPDATE`` then
    fails with "command cannot affect row a second time" (Sentry 2C/4K).

    Verify ``_flush`` deduplicates by the conflict key before handing the
    batch to ``db.bulk_upsert_replace``, keeping the LAST occurrence to
    match the existing "last write wins per minute" semantics.
    """

    @pytest.mark.asyncio
    async def test_flush_keeps_last_write_for_duplicate_conflict_keys(self):
        handler = GexStrikeExpiryHandler()
        ts = datetime(2026, 5, 7, 19, 30, 0, tzinfo=UTC)
        # Three pushes within the same minute for SPY 720 — the third
        # must be the survivor. The price column (index 4) is the
        # differentiator here; the conflict-key 4-tuple is identical
        # across all three rows.
        first = (
            "SPY",
            date(2026, 5, 7),
            Decimal("720"),
            ts,
            Decimal("562.10"),  # price
        )
        second = (
            "SPY",
            date(2026, 5, 7),
            Decimal("720"),
            ts,
            Decimal("562.30"),
        )
        third = (
            "SPY",
            date(2026, 5, 7),
            Decimal("720"),
            ts,
            Decimal("562.55"),
        )
        captured: list[list[tuple]] = []

        def capture(**kwargs):
            captured.append(list(kwargs["rows"]))

        with patch("handlers.gex_strike_expiry.db") as mock_db:
            mock_db.bulk_upsert_replace = AsyncMock(side_effect=capture)
            await handler._flush([first, second, third])

        assert len(captured) == 1
        # One row out, value carries the LAST write's price.
        assert len(captured[0]) == 1
        assert captured[0][0] == third

    @pytest.mark.asyncio
    async def test_flush_preserves_distinct_conflict_keys(self):
        handler = GexStrikeExpiryHandler()
        ts1 = datetime(2026, 5, 7, 19, 30, 0, tzinfo=UTC)
        ts2 = datetime(2026, 5, 7, 19, 31, 0, tzinfo=UTC)
        rows: list[tuple] = [
            ("SPY", date(2026, 5, 7), Decimal("720"), ts1),
            ("SPY", date(2026, 5, 7), Decimal("721"), ts1),  # diff strike
            ("SPY", date(2026, 5, 7), Decimal("720"), ts2),  # diff minute
            ("QQQ", date(2026, 5, 7), Decimal("720"), ts1),  # diff ticker
        ]
        captured: list[list[tuple]] = []

        def capture(**kwargs):
            captured.append(list(kwargs["rows"]))

        with patch("handlers.gex_strike_expiry.db") as mock_db:
            mock_db.bulk_upsert_replace = AsyncMock(side_effect=capture)
            await handler._flush(rows)

        # Distinct conflict keys → no dedupe, 4 rows out.
        assert len(captured) == 1
        assert len(captured[0]) == 4

    @pytest.mark.asyncio
    async def test_flush_dedup_runs_before_sort(self):
        """The deadlock-prevention sort must apply AFTER the dedupe so
        the lock-acquisition order is deterministic on the actually-
        inserted row set, not the pre-dedupe arrival order."""
        handler = GexStrikeExpiryHandler()
        ts = datetime(2026, 5, 7, 19, 30, 0, tzinfo=UTC)
        # Out-of-order strikes with one in-batch duplicate.
        rows: list[tuple] = [
            ("SPY", date(2026, 5, 7), Decimal("722"), ts),
            ("SPY", date(2026, 5, 7), Decimal("720"), ts),
            ("SPY", date(2026, 5, 7), Decimal("722"), ts),  # dup of strike 722
            ("SPY", date(2026, 5, 7), Decimal("721"), ts),
        ]
        captured: list[list[tuple]] = []

        def capture(**kwargs):
            captured.append(list(kwargs["rows"]))

        with patch("handlers.gex_strike_expiry.db") as mock_db:
            mock_db.bulk_upsert_replace = AsyncMock(side_effect=capture)
            await handler._flush(rows)

        # 3 unique strikes, sorted ascending.
        assert captured[0] == [
            ("SPY", date(2026, 5, 7), Decimal("720"), ts),
            ("SPY", date(2026, 5, 7), Decimal("721"), ts),
            ("SPY", date(2026, 5, 7), Decimal("722"), ts),
        ]

    @pytest.mark.asyncio
    async def test_flush_empty_batch_is_no_op(self):
        handler = GexStrikeExpiryHandler()
        with patch("handlers.gex_strike_expiry.db") as mock_db:
            mock_db.bulk_upsert_replace = AsyncMock(return_value=0)
            await handler._flush([])
            # An empty batch should still go through (db layer handles
            # the no-op), so we don't shortcut the call.
            mock_db.bulk_upsert_replace.assert_awaited_once()
            assert mock_db.bulk_upsert_replace.await_args.kwargs["rows"] == []


class TestExpiryNotTodayFilter:
    """0DTE-only ingest filter — see retention spec
    docs/superpowers/specs/greek-heatmap-ws-retention-2026-05-15.md.

    UW pushes every active expiry on `gex_strike_expiry:<TICKER>`; we
    only consume today's 0DTE in production, so the handler drops
    payloads whose expiry doesn't match the current ET trading date.
    Without this filter the table accumulates rows for each future
    expiry every minute it stays on UW's emit list, which (verified
    2026-05-15) inflates the SPY/0DTE slice 8-9x and pushes the
    Greek Heatmap snapshot query to ~18 seconds.
    """

    def test_today_expiry_admitted(self, handler, payload, monkeypatch):
        monkeypatch.setattr("handlers.gex_strike_expiry._today_et", lambda: date(2026, 5, 1))
        # Fixture expiry == 2026-05-01; same as pinned today → admitted.
        row = handler._transform(payload)
        assert row is not None

    def test_future_expiry_rejected(self, handler, payload, monkeypatch):
        monkeypatch.setattr("handlers.gex_strike_expiry._today_et", lambda: date(2026, 4, 28))
        # Today is 2026-04-28; fixture expiry 2026-05-01 is a future
        # expiry that UW is already emitting — must be dropped.
        assert handler._transform(payload) is None

    def test_past_expiry_rejected(self, handler, payload, monkeypatch):
        monkeypatch.setattr("handlers.gex_strike_expiry._today_et", lambda: date(2026, 5, 2))
        # Today is 2026-05-02; fixture expiry 2026-05-01 is in the
        # past. UW shouldn't normally emit these on a per-ticker
        # channel, but a late-arriving payload at the day boundary
        # must still be rejected — never admit non-0DTE rows.
        assert handler._transform(payload) is None

    def test_today_anchored_to_eastern_time_not_utc(self, monkeypatch):
        """At 22:00 ET on May 1 (= 02:00 UTC on May 2), today_et must
        still resolve to May 1. The daemon runs on Railway with a
        UTC clock, so naively calling `datetime.utcnow().date()` would
        incorrectly flip to May 2 between 19:00 and 23:59 ET — opening
        a four-hour window each evening where the next day's 0DTE
        payloads would be admitted while today's would be rejected.
        """
        from datetime import datetime as real_datetime

        from handlers import gex_strike_expiry as mod

        class FakeDatetime(real_datetime):
            @classmethod
            def now(cls, tz=None):
                # 02:00 UTC on May 2 = 22:00 ET on May 1.
                base = real_datetime(2026, 5, 2, 2, 0, 0, tzinfo=UTC)
                return base.astimezone(tz) if tz is not None else base

        monkeypatch.setattr(mod, "datetime", FakeDatetime)
        assert mod._today_et() == date(2026, 5, 1)


@pytest.fixture
def clean_handler_state():
    """Zero every handler's counters so ``filtered`` and ``drop_count`` start at 0."""
    state.handlers.clear()
    yield
    state.handlers.clear()


_ABSENT = object()  # a payload with no ``expiry`` key at all


def _metrics():
    return state.handler("gex_strike_expiry")


@pytest.mark.usefixtures("clean_handler_state")
class TestEnqueueFilter:
    """Other-expiry frames are discarded before the queue.

    UW pushes every active expiry on ``gex_strike_expiry:<TICKER>``, about
    85% of them not today's. Rejecting them in ``_transform`` meant they sat
    in the 50,000-slot queue first, and a burst overflowed it. ``enqueue``
    now drops them up front and counts them in ``filtered``, never in
    ``drop_count``: they are not backpressure.
    """

    @pytest.mark.asyncio
    async def test_non_today_expiry_is_not_queued_and_counted(self, handler, payload):
        payload["expiry"] = "2026-05-08"

        await handler.enqueue(payload)

        assert handler.queue.qsize() == 0
        assert _metrics().filtered == 1
        assert _metrics().drop_count == 0
        assert _metrics().queue_depth == 0

    @pytest.mark.asyncio
    async def test_past_expiry_is_filtered_too(self, handler, payload):
        payload["expiry"] = "2026-04-30"

        await handler.enqueue(payload)

        assert handler.queue.qsize() == 0
        assert _metrics().filtered == 1

    @pytest.mark.asyncio
    async def test_today_expiry_is_queued(self, handler, payload):
        assert payload["expiry"] == _FIXTURE_EXPIRY.isoformat()

        await handler.enqueue(payload)

        assert handler.queue.qsize() == 1
        assert handler.queue.get_nowait() is payload
        assert _metrics().filtered == 0

    @pytest.mark.asyncio
    async def test_other_iso_spelling_of_today_is_queued(self, handler, payload):
        payload["expiry"] = "20260501"  # basic ISO 8601 form, parses to today

        await handler.enqueue(payload)

        assert handler.queue.qsize() == 1
        assert _metrics().filtered == 0

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "bad",
        [_ABSENT, "not-a-date", "", None, 20260501, ["2026-05-01"]],
        ids=["missing", "garbage", "empty", "null", "number", "list"],
    )
    async def test_missing_or_garbage_expiry_is_queued_and_transform_logs_it(
        self, handler, payload, bad
    ):
        """An expiry the filter cannot read is not its call: it goes to the
        queue and ``_transform`` rejects it with the same warning as before.
        """
        if bad is _ABSENT:
            del payload["expiry"]
        else:
            payload["expiry"] = bad

        with patch.object(gex_mod, "rate_limited_log", MagicMock()) as log_mock:
            await handler.enqueue(payload)
            assert handler.queue.qsize() == 1
            assert _metrics().filtered == 0
            assert handler._transform(handler.queue.get_nowait()) is None

        log_mock.warning.assert_called_once()
        assert log_mock.warning.call_args.kwargs["kind"] == "missing_expiry"

    @pytest.mark.asyncio
    async def test_frame_queued_before_midnight_is_still_rejected_by_transform(
        self, handler, payload, monkeypatch
    ):
        """The enqueue check is a cache of ``_today_et``, not the last word:
        a frame that was today's when it was queued but is not when it comes
        off the queue (ET midnight in between) is caught by ``_transform``.
        """
        await handler.enqueue(payload)
        assert handler.queue.qsize() == 1

        monkeypatch.setattr(gex_mod, "_today_et", lambda: date(2026, 5, 2))
        with patch.object(gex_mod, "rate_limited_log", MagicMock()) as log_mock:
            assert handler._transform(handler.queue.get_nowait()) is None

        assert log_mock.warning.call_args.kwargs["kind"] == "expiry_not_today"

    @pytest.mark.asyncio
    async def test_burst_of_other_expiry_frames_does_not_overflow_the_queue(
        self, payload, monkeypatch
    ):
        """60,000 non-today frames into a 50,000-slot queue: the old path
        queued 50,000 and evicted 10,000 (``drop_count`` 10,000). Now none is
        queued and none is dropped.
        """
        monkeypatch.setattr(settings, "ws_queue_size", 50_000)
        monkeypatch.setattr(settings, "ws_backpressure_policy", "drop_oldest")
        handler = GexStrikeExpiryHandler()
        assert handler.queue.maxsize == 50_000
        payload["expiry"] = "2026-05-08"

        for _ in range(60_000):
            await handler.enqueue(payload)

        assert handler.queue.qsize() == 0
        assert _metrics().drop_count == 0
        assert _metrics().queue_depth == 0
        assert _metrics().filtered == 60_000


@pytest.mark.usefixtures("clean_handler_state")
class TestTodayDateCache:
    """``enqueue`` compares against a cached ISO string, refreshed from
    ``_today_et`` at most once per second on the monotonic clock. The clock
    is faked at the module boundary (``handlers.gex_strike_expiry.monotonic``,
    which asyncio's loop does not read).
    """

    @pytest.fixture
    def clock(self, monkeypatch) -> list[float]:
        now = [1000.0]
        monkeypatch.setattr(gex_mod, "monotonic", lambda: now[0])
        return now

    @pytest.fixture
    def today(self, monkeypatch) -> list:
        """Mutable "today" plus a call log, standing in for ``_today_et``."""
        current = [date(2026, 5, 1)]
        calls: list[date] = []

        def fake_today_et() -> date:
            calls.append(current[0])
            return current[0]

        monkeypatch.setattr(gex_mod, "_today_et", fake_today_et)
        return [current, calls]

    @staticmethod
    def _frame(expiry: str) -> dict:
        return {"ticker": "SPY", "expiry": expiry}

    @pytest.mark.asyncio
    async def test_date_is_cached_for_a_second_then_refreshed(self, clock, today):
        current, calls = today
        handler = GexStrikeExpiryHandler()

        await handler.enqueue(self._frame("2026-05-01"))
        assert handler.queue.qsize() == 1
        assert len(calls) == 1

        # ET midnight passes, but inside the one-second window the cache holds.
        current[0] = date(2026, 5, 2)
        clock[0] += 0.9
        await handler.enqueue(self._frame("2026-05-01"))
        await handler.enqueue(self._frame("2026-05-02"))
        assert len(calls) == 1
        assert handler.queue.qsize() == 2  # old date still admitted, new one filtered
        assert _metrics().filtered == 1

        # A full second after the first read, the cache refreshes.
        clock[0] += 0.1
        await handler.enqueue(self._frame("2026-05-01"))
        await handler.enqueue(self._frame("2026-05-02"))
        assert len(calls) == 2
        assert handler.queue.qsize() == 3  # 05-01 now filtered, 05-02 admitted
        assert _metrics().filtered == 2

    @pytest.mark.asyncio
    async def test_hot_path_reads_the_date_once_per_window_not_per_frame(self, clock, today):
        _, calls = today
        handler = GexStrikeExpiryHandler()

        for _ in range(1_000):
            await handler.enqueue(self._frame("2026-05-08"))

        assert len(calls) == 1
        assert _metrics().filtered == 1_000

    @pytest.mark.asyncio
    async def test_first_frame_reads_the_date_before_trusting_the_cache(self, clock, today):
        """A fresh handler must not trust a cache it never filled, whatever the
        monotonic clock reads (it counts from an arbitrary point, often boot).
        """
        _, calls = today
        clock[0] = 0.2
        handler = GexStrikeExpiryHandler()

        await handler.enqueue(self._frame("2026-05-08"))

        assert len(calls) == 1
        assert _metrics().filtered == 1
