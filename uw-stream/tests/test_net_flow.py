"""Unit tests for NetFlowHandler: ``_transform``, ``_flush``, the write mark and the placement rule.

The database is mocked at the ``db`` module (its real behavior is covered by
test_db_bulk.py and by parity-soak during the Net Flow rollout). These tests
verify the payload-to-row mapping, type coercion and rejection logic at the
handler boundary, when ``_flush`` moves the write mark, where the
same-millisecond rule (pure functions) puts a row, and what ``_flush`` inserts,
reads, counts and reports while it applies the rule.
"""

from __future__ import annotations

import copy
import json
import logging
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from unittest.mock import AsyncMock, patch

import asyncpg.exceptions
import pytest

import db
from conftest import (
    INT32_MAX,
    INT32_MIN,
    NOT_AN_INT32_COLUMN_VALUE,
    NOT_ANY_NUMERIC_COLUMN_VALUE,
    largest_in_numeric_column,
    past_the_numeric_column,
)
from handlers import net_flow
from handlers.net_flow import _COLUMNS, NetFlowHandler
from logger_setup import JsonFormatter, rate_limited_log
from state import HandlerMetrics, state

_FIXTURE_PATH = Path(__file__).parent / "fixtures" / "net_flow_sample.json"


@pytest.fixture
def payload() -> dict:
    with open(_FIXTURE_PATH) as f:
        return json.load(f)


@pytest.fixture
def handler() -> NetFlowHandler:
    return NetFlowHandler()


@pytest.fixture
def col_idx() -> dict[str, int]:
    return {name: i for i, name in enumerate(_COLUMNS)}


def _kinds(log_method) -> list[str | None]:
    """The ``kind`` of every call a patched ``rate_limited_log.error`` / ``.warning`` saw."""
    return [c.kwargs.get("kind") for c in log_method.call_args_list]


class TestTransform:
    def test_returns_tuple_with_correct_arity(self, handler, payload):
        row = handler._transform(payload)
        assert row is not None
        assert len(row) == len(_COLUMNS)

    def test_preserves_ticker(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["ticker"]] == "TSLA"

    def test_time_ms_epoch_to_dt(self, handler, payload, col_idx):
        row = handler._transform(payload)
        ts = row[col_idx["ts"]]
        assert isinstance(ts, datetime)
        assert ts.tzinfo is not None
        # 1777662000000 ms = 2026-05-01T19:00:00Z = 14:00 CDT
        assert ts == datetime(2026, 5, 1, 19, 0, 0, tzinfo=UTC)

    def test_string_priced_fields_become_decimal(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["net_call_prem"]] == Decimal("1716.00")
        assert row[col_idx["net_put_prem"]] == Decimal("1990.00")

    def test_int_volume_fields(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["net_call_vol"]] == 6
        assert row[col_idx["net_put_vol"]] == 17

    def test_raw_payload_round_trips(self, handler, payload, col_idx):
        row = handler._transform(payload)
        assert row[col_idx["raw_payload"]] is payload

    def test_negative_deltas_preserved(self, handler, payload, col_idx):
        # UW emits negative ncp/ncv when puts dominate the prior tick.
        # NUMERIC + INTEGER columns accept negatives; the schema is fine.
        payload["net_call_prem"] = "-12500.50"
        payload["net_call_vol"] = -42
        row = handler._transform(payload)
        assert row[col_idx["net_call_prem"]] == Decimal("-12500.50")
        assert row[col_idx["net_call_vol"]] == -42


class TestFieldNameAliases:
    """UW historically varies the timestamp key — defensive aliases."""

    def test_accepts_tape_time_alias(self, handler, payload, col_idx):
        del payload["time"]
        payload["tape_time"] = 1777662000000
        row = handler._transform(payload)
        assert row is not None
        assert row[col_idx["ts"]] == datetime(2026, 5, 1, 19, 0, 0, tzinfo=UTC)

    def test_accepts_timestamp_alias(self, handler, payload, col_idx):
        del payload["time"]
        payload["timestamp"] = 1777662000000
        row = handler._transform(payload)
        assert row is not None
        assert row[col_idx["ts"]] == datetime(2026, 5, 1, 19, 0, 0, tzinfo=UTC)


class TestRejection:
    def test_missing_ticker_returns_none(self, handler, payload):
        del payload["ticker"]
        assert handler._transform(payload) is None

    def test_empty_ticker_returns_none(self, handler, payload):
        payload["ticker"] = ""
        assert handler._transform(payload) is None

    def test_non_string_ticker_returns_none(self, handler, payload):
        payload["ticker"] = 123
        assert handler._transform(payload) is None

    def test_missing_time_returns_none(self, handler, payload):
        del payload["time"]
        assert handler._transform(payload) is None

    def test_unparseable_time_returns_none(self, handler, payload):
        payload["time"] = "not-a-number"
        assert handler._transform(payload) is None

    def test_missing_net_call_prem_returns_none(self, handler, payload):
        # All four numeric fields are NOT NULL in the schema; any
        # missing one rejects the row.
        del payload["net_call_prem"]
        assert handler._transform(payload) is None

    def test_missing_net_put_prem_returns_none(self, handler, payload):
        del payload["net_put_prem"]
        assert handler._transform(payload) is None

    def test_missing_net_call_vol_returns_none(self, handler, payload):
        del payload["net_call_vol"]
        assert handler._transform(payload) is None

    def test_missing_net_put_vol_returns_none(self, handler, payload):
        del payload["net_put_vol"]
        assert handler._transform(payload) is None

    def test_unparseable_numeric_returns_none(self, handler, payload):
        payload["net_call_prem"] = "garbage"
        assert handler._transform(payload) is None


class TestIntegerColumns:
    """net_call_vol and net_put_vol land in INTEGER NOT NULL columns.

    A value the column cannot hold rejects the frame at ``_transform`` through
    ``unusable_numeric_field``, an error that reaches Sentry (the warning
    ``missing_numeric_field`` is for an absent one), as an unparseable one does, rather
    than raising (an infinity) or failing the bind at flush (an out-of-range int).
    """

    @pytest.mark.parametrize("field", ["net_call_vol", "net_put_vol"])
    @pytest.mark.parametrize("bad", NOT_AN_INT32_COLUMN_VALUE, ids=repr)
    def test_a_volume_the_column_cannot_hold_rejects_the_frame(self, handler, payload, field, bad):
        payload[field] = bad

        with patch("handlers.net_flow.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _kinds(mock_log.error) == ["unusable_numeric_field"]
        assert _kinds(mock_log.warning) == []

    def test_the_rejection_log_keeps_what_was_sent_as_the_volumes(self, handler, payload):
        # The parsed volume is None for a value the column cannot hold, so the raw
        # ones ride along, one per field so a swapped pair fails.
        payload["net_call_vol"] = INT32_MAX + 1
        payload["net_put_vol"] = "Infinity"

        with patch("handlers.net_flow.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_ncv"] == str(INT32_MAX + 1)
        assert call.kwargs["extra"]["raw_npv"] == "Infinity"

    def test_the_raw_volumes_in_the_rejection_log_are_cut_to_200_characters(self, handler, payload):
        # A hostile or broken feed can send a volume of any length; the `sample`
        # field in the other rejection logs is cut at 200 too. Different digits per
        # field, so a swapped pair fails.
        payload["net_call_vol"] = "9" * 5000
        payload["net_put_vol"] = "8" * 5000

        with patch("handlers.net_flow.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_ncv"] == "9" * 200
        assert call.kwargs["extra"]["raw_npv"] == "8" * 200

    @pytest.mark.parametrize("edge", [INT32_MAX, INT32_MIN])
    def test_a_volume_at_an_int32_edge_is_kept(self, handler, payload, col_idx, edge):
        payload["net_call_vol"] = edge
        payload["net_put_vol"] = str(edge)

        row = handler._transform(payload)

        assert row[col_idx["net_call_vol"]] == edge
        assert row[col_idx["net_put_vol"]] == edge

    def test_an_infinity_does_not_reach_the_exception_report(self, handler, payload):
        payload["net_call_vol"] = "Infinity"

        with patch("sentry_setup.capture_exception") as capture:
            handler._add_row(payload)

        capture.assert_not_called()
        assert handler._batch == []


_PREMIUMS = ["net_call_prem", "net_put_prem"]
# NUMERIC(18, 2): what no column holds, and the two ways to be past this one.
_BAD_PREMIUMS = [*NOT_ANY_NUMERIC_COLUMN_VALUE, *past_the_numeric_column(18, 2)]


class TestPremiumColumns:
    """net_call_prem and net_put_prem land in NUMERIC(18, 2) NOT NULL columns.

    A value the column cannot hold rejects the frame at ``_transform`` through
    ``unusable_numeric_field``, an error that reaches Sentry, as an unparseable one
    does, rather than failing the insert at flush (an infinity or a value too wide:
    Postgres 22003, or asyncpg's DataError at the bind).
    """

    @pytest.mark.parametrize("field", _PREMIUMS)
    @pytest.mark.parametrize("bad", _BAD_PREMIUMS, ids=repr)
    def test_a_premium_the_column_cannot_hold_rejects_the_frame(self, handler, payload, field, bad):
        payload[field] = bad

        with patch("handlers.net_flow.rate_limited_log") as mock_log:
            assert handler._transform(payload) is None

        assert _kinds(mock_log.error) == ["unusable_numeric_field"]
        assert _kinds(mock_log.warning) == []

    def test_the_rejection_log_keeps_what_was_sent_as_the_premiums(self, handler, payload):
        # The parsed premium is None for a value the column cannot hold, so the raw
        # ones ride along, one per field so a swapped pair fails.
        payload["net_call_prem"] = "1e400"
        payload["net_put_prem"] = "Infinity"

        with patch("handlers.net_flow.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_ncp"] == "1e400"
        assert call.kwargs["extra"]["raw_npp"] == "Infinity"

    def test_the_raw_premiums_in_the_rejection_log_are_cut_to_200_characters(
        self, handler, payload
    ):
        # Different digits per field, so a swapped pair fails.
        payload["net_call_prem"] = "9" * 5000
        payload["net_put_prem"] = "8" * 5000

        with patch("handlers.net_flow.rate_limited_log") as mock_log:
            handler._transform(payload)

        (call,) = mock_log.error.call_args_list
        assert call.kwargs["extra"]["raw_ncp"] == "9" * 200
        assert call.kwargs["extra"]["raw_npp"] == "8" * 200

    @pytest.mark.parametrize("field", _PREMIUMS)
    def test_the_largest_premium_the_column_holds_is_kept(self, handler, payload, col_idx, field):
        payload[field] = largest_in_numeric_column(18, 2)

        row = handler._transform(payload)

        assert row[col_idx[field]] == Decimal("9999999999999999.99")

    @pytest.mark.parametrize("field", _PREMIUMS)
    def test_a_premium_with_more_places_than_the_scale_is_kept_unrounded(
        self, handler, payload, col_idx, field
    ):
        payload[field] = "1716.005"

        row = handler._transform(payload)

        assert row[col_idx[field]].as_tuple() == Decimal("1716.005").as_tuple()

    @pytest.mark.parametrize("field", _PREMIUMS)
    @pytest.mark.parametrize("nan", ["NaN", "sNaN", "-nan", float("nan")], ids=repr)
    def test_a_nan_premium_rejects_the_frame_with_one_sentry_error(
        self, handler, payload, sentry_alerts, field, nan
    ):
        # Postgres would store a NaN, but the owner decided on 2026-12-18 (open question 6
        # of the spec) that it is not stored. (A NaN premium makes every SUM over the
        # table NaN.) The column is NOT NULL, so the frame is rejected, as for any premium
        # no column can hold, and reported like one.
        payload[field] = nan

        assert handler._transform(payload) is None

        assert sentry_alerts.kinds == ["unusable_numeric_field"]
        raw_key = {"net_call_prem": "raw_ncp", "net_put_prem": "raw_npp"}[field]
        assert sentry_alerts.events[0][1]["context"][raw_key] == str(nan)

    @pytest.mark.parametrize("field", _PREMIUMS)
    @pytest.mark.parametrize("bad", ["NaN", "sNaN", "Infinity", "1e1000000"], ids=repr)
    def test_a_bad_premium_does_not_reach_the_exception_report(self, handler, payload, field, bad):
        payload[field] = bad

        with patch("sentry_setup.capture_exception") as capture:
            handler._add_row(payload)

        capture.assert_not_called()
        assert handler._batch == []


_NUMERIC_FIELDS = ["net_call_prem", "net_put_prem", "net_call_vol", "net_put_vol"]
# One value no column can hold, per field: the premiums are NUMERIC(18, 2), the volumes INTEGER.
_UNUSABLE_BY_FIELD = {
    "net_call_prem": "Infinity",
    "net_put_prem": "1e400",
    "net_call_vol": INT32_MAX + 1,
    "net_put_vol": "not-a-number",
}


class TestSentryForUnusableValues:
    """A numeric field UW sent that no column can hold reaches Sentry, once a minute at most.

    The four fields are NOT NULL, so one the column cannot hold rejects the frame in
    ``_transform`` and the flush never sees it; a log line alone is not a Sentry event.
    ``sentry_alerts`` (conftest.py) is the real throttle on a fake clock, with
    ``capture_message`` recorded. A field that is missing or empty is a different
    kind, a warning (``missing_numeric_field``), and stays one.
    """

    @pytest.mark.parametrize("field", _NUMERIC_FIELDS)
    def test_an_unusable_field_rejects_the_frame_with_one_sentry_error(
        self, handler, payload, sentry_alerts, field
    ):
        payload[field] = _UNUSABLE_BY_FIELD[field]

        assert handler._transform(payload) is None

        assert sentry_alerts.kinds == ["unusable_numeric_field"]
        _, kwargs = sentry_alerts.events[0]
        assert kwargs["level"] == "error"
        assert kwargs["tags"] == {"component": "net_flow", "kind": "unusable_numeric_field"}
        assert kwargs["context"]["ticker"] == "TSLA"
        raw_key = {
            "net_call_prem": "raw_ncp",
            "net_put_prem": "raw_npp",
            "net_call_vol": "raw_ncv",
            "net_put_vol": "raw_npv",
        }[field]
        assert kwargs["context"][raw_key] == str(_UNUSABLE_BY_FIELD[field])

    @pytest.mark.parametrize("field", _NUMERIC_FIELDS)
    @pytest.mark.parametrize("absent", [None, ""], ids=repr)
    def test_an_empty_field_sends_nothing_and_keeps_its_warning(
        self, handler, payload, sentry_alerts, service_log_records, field, absent
    ):
        payload[field] = absent

        assert handler._transform(payload) is None

        assert sentry_alerts.events == []
        warnings = [r.kind for r in service_log_records if r.levelno == logging.WARNING]
        assert warnings == ["missing_numeric_field"]

    @pytest.mark.parametrize("field", _NUMERIC_FIELDS)
    def test_a_field_missing_from_the_frame_sends_nothing_and_keeps_its_warning(
        self, handler, payload, sentry_alerts, service_log_records, field
    ):
        del payload[field]

        assert handler._transform(payload) is None

        assert sentry_alerts.events == []
        warnings = [r.kind for r in service_log_records if r.levelno == logging.WARNING]
        assert warnings == ["missing_numeric_field"]

    def test_one_empty_field_beside_an_unusable_one_is_still_an_error(
        self, handler, payload, sentry_alerts
    ):
        # The frame is rejected either way; the unusable field is the one worth a page.
        payload["net_call_vol"] = None
        payload["net_put_prem"] = "Infinity"

        assert handler._transform(payload) is None

        assert sentry_alerts.kinds == ["unusable_numeric_field"]

    def test_a_good_frame_sends_nothing(self, handler, payload, sentry_alerts):
        assert handler._transform(payload) is not None
        assert sentry_alerts.events == []

    def test_a_burst_of_bad_frames_is_one_event_per_window(self, handler, payload, sentry_alerts):
        bad = {**payload, "net_call_prem": "Infinity"}

        for _ in range(1000):
            assert handler._transform(dict(bad)) is None

        assert sentry_alerts.kinds == ["unusable_numeric_field"]

        # The next window sends its own.
        sentry_alerts.advance(61.0)
        handler._transform(dict(bad))
        assert sentry_alerts.kinds == ["unusable_numeric_field"] * 2

    def test_a_second_bad_frame_inside_the_window_sends_no_second_event(
        self, handler, payload, sentry_alerts
    ):
        handler._transform({**payload, "net_call_prem": "Infinity"})
        sentry_alerts.advance(30.0)
        handler._transform({**payload, "net_put_vol": INT32_MAX + 1})

        assert sentry_alerts.kinds == ["unusable_numeric_field"]


# The zero that stands for "unset", a negative, one ms before 2000-01-01, and the
# non-finite spellings the old helper raised OverflowError on (the last two).
_IMPLAUSIBLE_STAMPS = [0, "0", -1, 946_684_799_999, float("inf"), "Infinity"]


@pytest.mark.parametrize("bad", _IMPLAUSIBLE_STAMPS, ids=repr)
def test_net_flow_implausible_time_is_rejected(handler, payload, bad):
    payload["time"] = bad

    with patch("handlers.net_flow.rate_limited_log") as mock_log:
        assert handler._transform(payload) is None

    kinds = [c.kwargs.get("kind") for c in mock_log.warning.call_args_list]
    assert kinds == ["missing_time"]


def test_net_flow_offset_aware_iso_time_is_accepted(handler, payload, col_idx):
    # 14:00:00 at -05:00 is the fixture's 19:00:00Z.
    payload["time"] = "2026-05-01T14:00:00-05:00"

    row = handler._transform(payload)

    assert row is not None
    assert row[col_idx["ts"]] == datetime(2026, 5, 1, 19, 0, 0, tzinfo=UTC)


def test_net_flow_naive_iso_time_is_rejected(handler, payload):
    payload["time"] = "2026-05-01T19:00:00"

    with patch("handlers.net_flow.rate_limited_log") as mock_log:
        assert handler._transform(payload) is None

    kinds = [c.kwargs.get("kind") for c in mock_log.warning.call_args_list]
    assert kinds == ["missing_time"]


# --- each alias is parsed in turn: an unusable `time` must not hide a valid `tape_time` ---

# The fixture's `time`: 2026-05-01T19:00:00Z.
_FIXTURE_TS = datetime(2026, 5, 1, 19, 0, 0, tzinfo=UTC)


@pytest.mark.parametrize("bad", _IMPLAUSIBLE_STAMPS, ids=repr)
def test_net_flow_implausible_time_falls_back_to_tape_time(handler, payload, col_idx, bad):
    payload["time"] = bad
    payload["tape_time"] = 1777662001500

    row = handler._transform(payload)

    assert row is not None
    assert row[col_idx["ts"]] == datetime(2026, 5, 1, 19, 0, 1, 500_000, tzinfo=UTC)


@pytest.mark.parametrize("junk", ["", "not-a-number", None], ids=repr)
def test_net_flow_unparseable_time_falls_back_to_tape_time(handler, payload, col_idx, junk):
    payload["time"] = junk
    payload["tape_time"] = 1777662001500

    row = handler._transform(payload)

    assert row[col_idx["ts"]] == datetime(2026, 5, 1, 19, 0, 1, 500_000, tzinfo=UTC)


def test_net_flow_aliases_are_tried_in_order_until_one_parses(handler, payload, col_idx):
    payload["time"] = 0
    payload["tape_time"] = "Infinity"
    payload["timestamp"] = 1777662002000

    row = handler._transform(payload)

    assert row[col_idx["ts"]] == datetime(2026, 5, 1, 19, 0, 2, tzinfo=UTC)


def test_net_flow_first_plausible_alias_wins(handler, payload, col_idx):
    payload["time"] = 0
    payload["tape_time"] = 1777662001000
    payload["timestamp"] = 1777662002000

    row = handler._transform(payload)

    assert row[col_idx["ts"]] == datetime(2026, 5, 1, 19, 0, 1, tzinfo=UTC)


def test_net_flow_plausible_time_beats_later_aliases(handler, payload, col_idx):
    payload["tape_time"] = 1777662001000
    payload["timestamp"] = 1777662002000

    row = handler._transform(payload)

    assert row[col_idx["ts"]] == _FIXTURE_TS


def test_net_flow_rejection_log_carries_the_raw_alias_values(handler, payload):
    # A units flip rejects every tick; the log line must show what UW sent. The
    # three values differ so a swapped or dropped one fails.
    payload["time"] = 0
    payload["tape_time"] = "Infinity"
    payload["timestamp"] = -1

    with patch("handlers.net_flow.rate_limited_log") as mock_log:
        assert handler._transform(payload) is None

    (call,) = mock_log.warning.call_args_list
    assert call.kwargs["scope"] == "net_flow"
    assert call.kwargs["kind"] == "missing_time"
    assert call.kwargs["message"] == "net_flow missing or implausible time"
    # `raw_`-prefixed: the JSON log line already has its own `time`, and a
    # key of that name must not stand in for it (see the real-formatter test below).
    assert call.kwargs["extra"] == {
        "ticker": "TSLA",
        "sample": str(payload)[:200],
        "raw_time": 0,
        "raw_tape_time": "Infinity",
        "raw_timestamp": -1,
    }


def test_net_flow_rejection_log_shows_absent_aliases_as_none(handler, payload):
    del payload["time"]

    with patch("handlers.net_flow.rate_limited_log") as mock_log:
        assert handler._transform(payload) is None

    (call,) = mock_log.warning.call_args_list
    assert call.kwargs["extra"] == {
        "ticker": "TSLA",
        "sample": str(payload)[:200],
        "raw_time": None,
        "raw_tape_time": None,
        "raw_timestamp": None,
    }


def test_net_flow_rejection_line_keeps_its_own_time_and_carries_the_raw_stamps(
    handler, payload, monkeypatch, service_log_records
):
    # The other log tests here mock `rate_limited_log`, so they cannot see what the
    # JSON line looks like. This one runs the real throttled logger and the real
    # formatter: the line's own `time` is the wall clock, and the raw stamps sit
    # under their own keys.
    # A fresh throttle window, so the log call is the head line and not a suppressed one.
    monkeypatch.setattr(rate_limited_log, "_state", {})
    payload["time"] = 0
    payload["tape_time"] = "Infinity"
    payload["timestamp"] = -1

    assert handler._transform(payload) is None

    (record,) = [r for r in service_log_records if getattr(r, "kind", None) == "missing_time"]
    line = json.loads(JsonFormatter().format(record))
    assert line["time"] != 0
    assert datetime.fromisoformat(line["time"]).tzinfo is not None
    assert line["level"] == "warning"
    assert line["msg"] == "net_flow missing or implausible time"
    assert (line["raw_time"], line["raw_tape_time"], line["raw_timestamp"]) == (0, "Infinity", -1)


class TestBadStampCount:
    """A tick dropped for want of a usable stamp adds 1 to ``bad_stamps``; any other rejection adds 0."""

    @pytest.fixture(autouse=True)
    def _clean_state(self):
        state.handlers.clear()
        yield
        state.handlers.clear()

    @pytest.mark.parametrize("bad", _IMPLAUSIBLE_STAMPS, ids=repr)
    def test_an_implausible_time_adds_one(self, handler, payload, bad):
        payload["time"] = bad

        handler._add_row(payload)  # the path a frame takes

        assert handler._batch == []
        assert state.handler("net_flow").bad_stamps == 1

    def test_an_absent_time_adds_one(self, handler, payload):
        del payload["time"]

        handler._add_row(payload)

        assert state.handler("net_flow").bad_stamps == 1

    def test_each_rejected_tick_adds_one(self, handler, payload):
        del payload["time"]
        for _ in range(3):
            handler._add_row(payload)

        assert state.handler("net_flow").bad_stamps == 3

    def test_a_good_tick_adds_nothing(self, handler, payload):
        handler._add_row(payload)

        assert len(handler._batch) == 1
        assert state.handler("net_flow").bad_stamps == 0

    def test_a_tick_saved_by_tape_time_adds_nothing(self, handler, payload):
        payload["time"] = 0
        payload["tape_time"] = 1777662001500

        handler._add_row(payload)

        assert len(handler._batch) == 1
        assert state.handler("net_flow").bad_stamps == 0

    @pytest.mark.parametrize(
        ("field", "value"),
        [("ticker", None), ("ticker", ""), ("net_call_prem", "garbage"), ("net_put_vol", None)],
        ids=["no-ticker", "empty-ticker", "bad-premium", "no-volume"],
    )
    def test_a_tick_rejected_for_another_reason_adds_nothing(self, handler, payload, field, value):
        payload[field] = value

        handler._add_row(payload)

        assert handler._batch == []
        assert state.handler("net_flow").bad_stamps == 0


# --- flushed_through, the write mark: the newest finished stamp, capped at the wall clock ---

_T_NEWEST = datetime(2026, 12, 11, 14, 31, 2, tzinfo=UTC)
_T_OLDER = datetime(2026, 12, 11, 14, 30, 58, tzinfo=UTC)
_T_OLDEST = datetime(2026, 12, 11, 14, 30, 0, tzinfo=UTC)
_T_LATER = datetime(2026, 12, 11, 14, 35, 0, tzinfo=UTC)


def _row(
    ts: datetime,
    ticker: str = "SPY",
    *,
    ncp: str = "1716.00",
    ncv: int = 6,
    npp: str = "1990.00",
    npv: int = 17,
) -> tuple:
    """The row ``_transform`` builds for a made-up frame stamped ``ts``.

    ``ts`` goes in as ISO-8601, so its microseconds survive. ``_transform`` rejects a
    stamp more than 5 minutes ahead of the real clock.
    """
    row = NetFlowHandler()._transform(
        {
            "ticker": ticker,
            "time": ts.isoformat(),
            "net_call_prem": ncp,
            "net_call_vol": ncv,
            "net_put_prem": npp,
            "net_put_vol": npv,
        }
    )
    assert row is not None
    return row


class FakeNetFlowDb:
    """``db.bulk_insert_returning_keys`` and ``db.fetch`` over one dict of stored rows.

    ``stored`` maps (ticker, ts) to a record, with the premiums rounded as NUMERIC(18, 2)
    rounds them. ``inserts`` holds the rows of every insert call and ``reads`` every read's
    (sql, tickers, millisecond starts). To script an outcome, set ``before_insert``, which
    runs before insert call number n (counted from 0) and may raise or seed a row, or add n
    to ``lost_replies``: that call stores its rows but returns no key, as a chunk replayed
    after a lost reply does. Also used by the flush hold and isolation suites.
    """

    def __init__(self) -> None:
        self.stored: dict[tuple[str, datetime], dict] = {}
        self.inserts: list[list[tuple]] = []
        self.reads: list[tuple[str, list[str], list[datetime]]] = []
        self.before_insert: Callable[[int, list[tuple]], None] | None = None
        self.lost_replies: set[int] = set()

    def install(self, monkeypatch) -> None:
        monkeypatch.setattr(db, "bulk_insert_returning_keys", self.insert)
        monkeypatch.setattr(db, "fetch", self.fetch)

    def seed(
        self,
        ts: datetime,
        ticker: str = "SPY",
        *,
        ncp: str = "1716.00",
        ncv: int = 6,
        npp: str = "1990.00",
        npv: int = 17,
    ) -> None:
        """Store a row, as another writer would have."""
        self.stored[ticker, ts] = self._record(ticker, ts, Decimal(ncp), ncv, Decimal(npp), npv)

    @staticmethod
    def _record(ticker, ts, ncp, ncv, npp, npv) -> dict:
        cent = Decimal("0.01")
        return {
            "ticker": ticker,
            "ts": ts,
            "net_call_prem": ncp.quantize(cent, rounding=ROUND_HALF_UP),
            "net_call_vol": ncv,
            "net_put_prem": npp.quantize(cent, rounding=ROUND_HALF_UP),
            "net_put_vol": npv,
        }

    async def insert(self, *, table, columns, rows, conflict_cols) -> set[tuple]:
        assert (table, columns, conflict_cols) == (
            "ws_net_flow_per_ticker",
            _COLUMNS,
            ["ticker", "ts"],
        )
        call = len(self.inserts)
        self.inserts.append(list(rows))
        if self.before_insert is not None:
            self.before_insert(call, rows)
        added = set()
        for row in rows:
            fields = dict(zip(columns, row, strict=True))
            key = (fields["ticker"], fields["ts"])
            if key not in self.stored:  # ON CONFLICT DO NOTHING
                fields.pop("raw_payload")
                self.stored[key] = self._record(*fields.values())
                added.add(key)
        return set() if call in self.lost_replies else added

    async def fetch(self, label, sql, tickers, starts) -> list[dict]:
        self.reads.append((sql, tickers, starts))
        asked: dict[str, list[datetime]] = {}
        for ticker, start in zip(tickers, starts, strict=True):
            asked.setdefault(ticker, []).append(start)
        one_ms = timedelta(milliseconds=1)
        return [
            record
            for (ticker, ts), record in self.stored.items()
            if any(start <= ts < start + one_ms for start in asked.get(ticker, []))
        ]


def _inserted_keys(rows: list[tuple]) -> set[tuple]:
    """The (ticker, ts) keys ``bulk_insert_returning_keys`` returns when it writes every row."""
    return {(row[_COLUMNS.index("ticker")], row[_COLUMNS.index("ts")]) for row in rows}


@pytest.fixture
def insert(monkeypatch) -> AsyncMock:
    """``db.bulk_insert_returning_keys`` mocked at the module boundary: every row written."""
    mock = AsyncMock(side_effect=lambda **kwargs: _inserted_keys(kwargs["rows"]))
    monkeypatch.setattr(db, "bulk_insert_returning_keys", mock)
    return mock


def test_flushed_through_is_none_before_any_flush(handler):
    assert handler.flushed_through is None


async def test_flushed_through_takes_newest_ts_after_a_successful_flush(handler, insert):
    # The newest row is first: the mark is the batch maximum, not its last row.
    rows = [_row(_T_NEWEST), _row(_T_OLDER)]

    written = await handler._flush(rows)

    assert handler.flushed_through == _T_NEWEST
    assert written == 2  # what the insert returned still goes back to _safe_flush
    insert.assert_awaited_once()
    # The caller's tuples, not copies of them (the leads go in a new list).
    assert _ids(insert.await_args.kwargs["rows"]) == _ids(rows)


async def test_flushed_through_never_moves_back(handler, insert):
    await handler._flush([_row(_T_NEWEST)])

    await handler._flush([_row(_T_OLDER), _row(_T_OLDEST, "QQQ")])

    assert handler.flushed_through == _T_NEWEST


async def test_flushed_through_moves_forward_on_a_later_flush(handler, insert):
    await handler._flush([_row(_T_NEWEST)])

    await handler._flush([_row(_T_OLDER), _row(_T_LATER, "QQQ")])

    assert handler.flushed_through == _T_LATER


_NOW = datetime(2026, 12, 11, 14, 35, 0, tzinfo=UTC)


@pytest.fixture
def wall_clock():
    """``datetime.now(UTC)`` as ``handlers.net_flow`` reads it, pinned at ``_NOW``.

    The mock's ``now.return_value`` can be reassigned to move the clock.
    """
    with patch("handlers.net_flow.datetime") as module_datetime:
        module_datetime.now.return_value = _NOW
        yield module_datetime


async def test_flushed_through_is_capped_at_the_wall_clock(handler, insert, wall_clock):
    # parse_timestamp lets a tick through up to 5 minutes ahead; this one is 3.
    await handler._flush([_row(_NOW + timedelta(minutes=3)), _row(_T_OLDER)])

    assert handler.flushed_through == _NOW


async def test_a_later_normal_batch_still_advances_a_capped_mark(handler, insert, wall_clock):
    await handler._flush([_row(_NOW + timedelta(minutes=3))])
    assert handler.flushed_through == _NOW
    wall_clock.now.return_value = _NOW + timedelta(minutes=1)
    normal = _NOW + timedelta(seconds=30)

    await handler._flush([_row(normal, "QQQ")])

    assert handler.flushed_through == normal


async def test_flushed_through_is_not_capped_when_no_row_is_ahead_of_the_clock(
    handler, insert, wall_clock
):
    behind = _NOW - timedelta(seconds=1)

    await handler._flush([_row(behind), _row(_T_OLDER)])

    assert handler.flushed_through == behind


async def test_the_cap_never_lowers_the_mark_when_the_clock_steps_back(handler, insert, wall_clock):
    await handler._flush([_row(_NOW)])
    wall_clock.now.return_value = _NOW - timedelta(minutes=1)  # an NTP step backwards

    await handler._flush([_row(_NOW + timedelta(minutes=3))])

    assert handler.flushed_through == _NOW


async def test_the_cap_reads_the_clock_when_the_insert_returns(handler, wall_clock, monkeypatch):
    later = _NOW + timedelta(minutes=2)

    async def slow_insert(**kwargs):
        wall_clock.now.return_value = later  # the clock moves on while the insert runs
        return _inserted_keys(kwargs["rows"])

    monkeypatch.setattr(db, "bulk_insert_returning_keys", slow_insert)

    await handler._flush([_row(_NOW + timedelta(minutes=3))])

    assert handler.flushed_through == later


async def test_flushed_through_is_one_value_across_tickers(handler, insert):
    await handler._flush([_row(_T_OLDER, "SPY"), _row(_T_NEWEST, "QQQ"), _row(_T_OLDEST, "IWM")])

    assert handler.flushed_through == _T_NEWEST


async def test_flushed_through_counts_rows_the_insert_skipped_as_conflicts(handler, monkeypatch):
    # ON CONFLICT DO NOTHING wrote none of them; the read finds each already in the table
    # with equal amounts, so both are repeats.
    monkeypatch.setattr(db, "bulk_insert_returning_keys", AsyncMock(return_value=set()))
    stored = [
        {
            "ticker": "SPY",
            "ts": ts,
            "net_call_prem": Decimal("1716.00"),
            "net_call_vol": 6,
            "net_put_prem": Decimal("1990.00"),
            "net_put_vol": 17,
        }
        for ts in (_T_NEWEST, _T_OLDER)
    ]
    monkeypatch.setattr(db, "fetch", AsyncMock(return_value=stored))

    written = await handler._flush([_row(_T_NEWEST), _row(_T_OLDER)])

    assert written == 0
    assert handler.flushed_through == _T_NEWEST


async def test_flushed_through_is_left_alone_by_an_empty_flush(handler, insert):
    assert await handler._flush([]) == 0
    assert handler.flushed_through is None

    await handler._flush([_row(_T_NEWEST)])
    await handler._flush([])

    assert handler.flushed_through == _T_NEWEST


@pytest.mark.parametrize("before", [None, _T_OLDER], ids=["no-mark-yet", "a-mark-already"])
async def test_flushed_through_unchanged_when_the_flush_raises(
    handler, insert, monkeypatch, before
):
    if before is not None:
        await handler._flush([_row(before)])
    assert handler.flushed_through == before
    monkeypatch.setattr(
        db, "bulk_insert_returning_keys", AsyncMock(side_effect=TimeoutError("command_timeout"))
    )

    # _flush lets the error out; Handler._safe_flush is what reports it and carries on.
    with pytest.raises(TimeoutError, match="command_timeout"):
        await handler._flush([_row(_T_NEWEST), _row(_T_LATER, "QQQ")])

    assert handler.flushed_through == before


async def test_flushed_through_is_unchanged_through_safe_flush_when_the_write_fails(
    handler, monkeypatch
):
    # A statement timeout (57014), not a TimeoutError: an outage error starts the flush hold on
    # this handler, which keeps the batch and retries it, so nothing would fail here.
    monkeypatch.setattr(
        db,
        "bulk_insert_returning_keys",
        AsyncMock(
            side_effect=asyncpg.exceptions.QueryCanceledError(
                "canceling statement due to statement timeout"
            )
        ),
    )

    with patch("sentry_setup.capture_exception") as capture:
        await handler._safe_flush([_row(_T_NEWEST)])

    capture.assert_called_once()
    assert handler.flushed_through is None


# --- the same-millisecond rule (docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md) ---

# A made-up stamp on a whole millisecond: .003000.
_MS = datetime(2026, 12, 11, 14, 31, 2, 3000, tzinfo=UTC)
_TS = _COLUMNS.index("ts")


def _us(microseconds: int) -> datetime:
    """``_MS`` plus this many microseconds: slot k is ``_us(k)``, ``_us(1000)`` the next ms."""
    return _MS + timedelta(microseconds=microseconds)


def _stored(
    ts: datetime,
    ticker: str = "SPY",
    *,
    ncp: str = "1716.00",
    ncv: int = 6,
    npp: str = "1990.00",
    npv: int = 17,
) -> tuple:
    """A stored row as ``_place`` takes it, (ticker, ts, amounts), with ``_row``'s defaults."""
    return (ticker, ts, (Decimal(ncp), ncv, Decimal(npp), npv))


def _but_ts(row: tuple) -> tuple:
    return row[:_TS] + row[_TS + 1 :]


def _ids(items: list) -> list[int]:
    return [id(item) for item in items]


def test_ms_floor_drops_sub_millisecond_microseconds():
    assert net_flow._ms_floor(_us(456)) == _MS
    assert net_flow._ms_floor(_us(999)) == _MS
    assert net_flow._ms_floor(_MS) == _MS


def test_amounts_quantize_ties_away_from_zero():
    # What the NUMERIC(18, 2) columns would store for what UW sent.
    ncp, _, npp, _ = net_flow._amounts(_row(_MS, ncp="1716.005", npp="-1716.005"))
    assert (str(ncp), str(npp)) == ("1716.01", "-1716.01")

    ncp, _, npp, _ = net_flow._amounts(_row(_MS, ncp="-1716.005", npp="1716"))
    assert (str(ncp), str(npp)) == ("-1716.01", "1716.00")


def test_amounts_are_found_by_column_name():
    row = _row(_MS, ncp="11.00", ncv=22, npp="33.00", npv=44)

    assert net_flow._amounts(row) == (Decimal("11.00"), 22, Decimal("33.00"), 44)


def test_group_drops_an_equal_amount_twin_as_an_in_flush_repeat():
    lead = _row(_MS)
    lead_twin = _row(_us(456))  # another stamp inside the same millisecond
    follower = _row(_MS, ncp="2000.01")
    follower_twin = _row(_MS, ncp="2000.005")  # stored as 2000.01

    leads, followers, repeats = net_flow._group([lead, lead_twin, follower, follower_twin])

    assert _ids(leads) == _ids([lead])
    assert _ids(followers) == _ids([follower])
    assert _ids(repeats) == _ids([lead_twin, follower_twin])


def test_group_keeps_differing_same_ms_rows_as_a_lead_and_a_follower():
    first = _row(_MS)
    second = _row(_MS, npv=18)
    other_ticker = _row(_MS, "QQQ")  # equal amounts, another ticker
    next_ms = _row(_us(1000))  # equal amounts, the next millisecond

    leads, followers, repeats = net_flow._group([first, second, other_ticker, next_ms])

    assert _ids(leads) == _ids([first, other_ticker, next_ms])
    assert _ids(followers) == _ids([second])
    assert repeats == []


def test_group_moves_a_sub_ms_lead_to_slot_0_and_keeps_an_on_ms_lead_as_the_same_object():
    sub_ms_lead = _row(_us(456))
    on_ms_lead = _row(_MS, "QQQ")
    sub_ms_follower = _row(_us(789), ncv=7)

    leads, followers, _ = net_flow._group([sub_ms_lead, on_ms_lead, sub_ms_follower])

    moved, kept = leads
    assert moved[_TS] == _MS
    assert _but_ts(moved) == _but_ts(sub_ms_lead)
    assert kept is on_ms_lead
    assert _ids(followers) == _ids([sub_ms_follower])  # ``_place`` gives it its stamp


def test_place_takes_the_lowest_free_slot_past_taken_ones():
    stored = [
        _stored(_us(0), ncv=1),
        _stored(_us(1), ncv=2),
        _stored(_us(3), ncv=3),
        _stored(_us(2), "QQQ"),  # another ticker's row leaves SPY's slot free
    ]
    pending = [_row(_MS, ncv=4), _row(_MS, ncv=5)]

    placed, repeats, no_slot = net_flow._place(pending, stored)

    assert [row[_TS] for row in placed] == [_us(2), _us(4)]
    assert [_but_ts(row) for row in placed] == [_but_ts(row) for row in pending]
    assert (repeats, no_slot) == ([], [])


def test_place_finds_a_stored_equal_amount_row_at_any_slot_as_a_repeat():
    # Stored at slot 7; resent with a third decimal that stores as the same.
    stored = [_stored(_us(7), ncp="1716.01")]
    resend = _row(_us(456), ncp="1716.005")

    placed, repeats, no_slot = net_flow._place([resend], stored)

    assert _ids(repeats) == _ids([resend])
    assert (placed, no_slot) == ([], [])


def test_place_does_not_take_another_tickers_or_milliseconds_row_for_a_repeat():
    stored = [_stored(_MS, "QQQ"), _stored(_us(1000))]  # equal amounts, both

    placed, repeats, _ = net_flow._place([_row(_MS)], stored)

    assert [row[_TS] for row in placed] == [_MS]
    assert repeats == []


def test_place_gives_a_sub_ms_row_a_slot_of_its_own_millisecond():
    placed, _, _ = net_flow._place([_row(_us(456), ncv=7)], [_stored(_MS)])

    assert [row[_TS] for row in placed] == [_us(1)]


def test_place_counts_an_equal_row_it_placed_earlier_as_a_repeat():
    # Spec, "How" step 5: a stored row, or one placed earlier in this step.
    first, twin = _row(_MS), _row(_MS)

    placed, repeats, no_slot = net_flow._place([first, twin], [])

    assert [row[_TS] for row in placed] == [_MS]
    assert _ids(repeats) == _ids([twin])
    assert no_slot == []

    # Equal amounts in another millisecond or under another ticker are not a twin.
    apart = [_row(_MS), _row(_us(1000)), _row(_MS, "QQQ")]

    placed, repeats, _ = net_flow._place(apart, [])

    assert [row[_TS] for row in placed] == [_MS, _us(1000), _MS]
    assert repeats == []

    # A row that got no slot was not placed, so its twin is not a repeat of it.
    full = [_stored(_us(k), ncv=100 + k) for k in range(1000)]

    _, repeats, no_slot = net_flow._place([first, twin], full)

    assert _ids(no_slot) == _ids([first, twin])
    assert repeats == []


def test_place_resend_burst():
    # Spec, "How" step 2: B is stored at slot 0; a flush then brings A, and B again.
    b_stored = _stored(_MS, "SPX", ncv=8)
    a = _row(_MS, "SPX")
    b_again = _row(_MS, "SPX", ncv=8)

    placed, repeats, no_slot = net_flow._place([a, b_again], [b_stored])

    assert [row[_TS] for row in placed] == [_us(1)]
    assert _but_ts(placed[0]) == _but_ts(a)
    assert _ids(repeats) == _ids([b_again])
    assert no_slot == []


def test_place_uses_slot_999_and_no_slot_past_it():
    stored = [_stored(_us(k), ncv=100 + k) for k in range(999)]
    first = _row(_MS, ncv=1)
    second = _row(_MS, ncv=2)

    placed, _, no_slot = net_flow._place([first, second], stored)

    assert [row[_TS] for row in placed] == [_us(999)]
    assert _ids(no_slot) == _ids([second])


def test_place_with_all_1000_slots_taken_returns_the_row_as_no_slot():
    stored = [_stored(_us(k), ncv=100 + k) for k in range(1000)]
    row = _row(_MS)

    placed, repeats, no_slot = net_flow._place([row], stored)

    assert _ids(no_slot) == _ids([row])
    assert (placed, repeats) == ([], [])


def test_functions_leave_their_inputs_unchanged():
    rows = [_row(_us(456)), _row(_us(456)), _row(_MS, ncv=7), _row(_MS, "QQQ")]
    stored = [_stored(_MS), _stored(_us(1), ncv=9)]
    before = copy.deepcopy((rows, stored))
    ids = (_ids(rows), _ids(stored))

    net_flow._group(rows)
    net_flow._place(rows, stored)

    assert (rows, stored) == before
    assert (_ids(rows), _ids(stored)) == ids


# --- ``_flush`` runs the rule: the inserts, the read, the rounds and the counts ---


@pytest.fixture
def fake_db(monkeypatch) -> FakeNetFlowDb:
    fake = FakeNetFlowDb()
    fake.install(monkeypatch)
    return fake


@pytest.fixture
def counts() -> Iterator[Callable[[], HandlerMetrics]]:
    """``net_flow``'s counters, from an emptied handlers map that is put back after."""
    saved = dict(state.handlers)
    state.handlers.clear()
    yield lambda: state.handler("net_flow")
    state.handlers.clear()
    state.handlers.update(saved)


def _same_ms(metrics: HandlerMetrics) -> tuple[int, int, int]:
    return metrics.same_ms_kept, metrics.same_ms_repeats, metrics.same_ms_lost


def _keys(fake: FakeNetFlowDb) -> list[tuple[str, datetime]]:
    return sorted(fake.stored)


async def test_two_differing_ticks_in_one_flush_land_at_k0_and_k1(handler, fake_db, counts):
    await handler._safe_flush([_row(_MS, ncv=1), _row(_MS, ncv=2)])

    assert _keys(fake_db) == [("SPY", _MS), ("SPY", _us(1))]
    assert fake_db.stored["SPY", _us(1)]["net_call_vol"] == 2
    assert _same_ms(counts()) == (1, 0, 0)
    assert counts().write_count == 2


async def test_an_exact_repeat_in_one_flush_is_written_once(handler, fake_db, counts):
    written = await handler._flush([_row(_MS), _row(_MS)])

    assert written == 1
    assert _keys(fake_db) == [("SPY", _MS)]
    assert _same_ms(counts()) == (0, 1, 0)


async def test_a_clash_with_a_stored_row_takes_the_first_free_slot(handler, fake_db, counts):
    fake_db.seed(_MS, ncv=1)
    fake_db.seed(_us(1), ncv=2)

    written = await handler._flush([_row(_MS, ncv=3)])

    assert written == 1
    assert fake_db.stored["SPY", _us(2)]["net_call_vol"] == 3
    assert _same_ms(counts()) == (1, 0, 0)


async def test_a_stored_equal_row_is_a_repeat(handler, fake_db, counts):
    # Stored at a later slot, as a shifted row is, with the premium the column rounded. A row
    # read by the wrong column would not compare equal.
    fake_db.seed(_MS, ncv=1)
    fake_db.seed(_us(1), ncp="1716.01")
    before = copy.deepcopy(fake_db.stored)

    written = await handler._flush([_row(_MS, ncp="1716.005")])

    assert written == 0
    assert fake_db.stored == before
    assert len(fake_db.inserts) == 1  # the lead's; nothing was placed
    assert _same_ms(counts()) == (0, 1, 0)


async def test_the_resend_burst_writes_one_row(handler, fake_db, counts):
    # Spec, "How" step 2: B is stored at slot 0; a flush then brings A, and B again.
    fake_db.seed(_MS, "SPX", ncv=8)

    written = await handler._flush([_row(_MS, "SPX"), _row(_MS, "SPX", ncv=8)])

    assert written == 1
    assert {key: row["net_call_vol"] for key, row in fake_db.stored.items()} == {
        ("SPX", _MS): 8,
        ("SPX", _us(1)): 6,
    }
    assert _same_ms(counts()) == (1, 1, 0)


async def test_a_rerun_of_a_landed_flush_writes_nothing(handler, fake_db, counts):
    rows = [_row(_MS, ncv=1), _row(_MS, ncv=2), _row(_us(1000), ncv=1)]
    assert await handler._flush(rows) == 3
    landed = copy.deepcopy(fake_db.stored)
    assert _same_ms(counts()) == (1, 0, 0)

    written = await handler._flush(rows)

    assert written == 0
    assert fake_db.stored == landed
    assert _same_ms(counts()) == (1, 3, 0)  # every row, the shifted one included


async def test_a_replayed_lead_is_a_repeat_with_no_second_insert_and_no_error(
    handler, fake_db, counts, sentry_alerts
):
    # A chunk replayed after a lost reply: stored, but left out of RETURNING.
    fake_db.lost_replies = {0}

    written = await handler._flush([_row(_MS)])

    assert written == 0
    assert _keys(fake_db) == [("SPY", _MS)]
    assert len(fake_db.inserts) == 1
    assert len(fake_db.reads) == 1
    assert _same_ms(counts()) == (0, 1, 0)
    assert sentry_alerts.events == []


async def test_a_row_that_loses_its_slot_is_placed_again(handler, fake_db, counts, sentry_alerts):
    def another_writer_takes_slot_1(call: int, _rows: list[tuple]) -> None:
        if call == 1:  # the second insert, after the read
            fake_db.seed(_us(1), ncv=99)

    fake_db.before_insert = another_writer_takes_slot_1

    written = await handler._flush([_row(_MS, ncv=1), _row(_MS, ncv=2)])

    assert written == 2
    assert fake_db.stored["SPY", _us(2)]["net_call_vol"] == 2
    assert (len(fake_db.reads), len(fake_db.inserts)) == (2, 3)
    assert _same_ms(counts()) == (1, 0, 0)  # counted once, when it landed
    assert sentry_alerts.events == []


async def test_a_row_that_loses_its_slot_three_times_is_lost_and_reported(
    handler, fake_db, counts, sentry_alerts
):
    def another_writer_takes_every_asked_slot(call: int, rows: list[tuple]) -> None:
        if call >= 1:
            for row in rows:
                fake_db.seed(row[_TS], ncv=1000 + call)

    fake_db.before_insert = another_writer_takes_every_asked_slot
    rows = [_row(_MS, ncv=1), _row(_MS, ncv=2)]

    written = await handler._flush(rows)

    assert written == 1  # the lead
    assert (len(fake_db.reads), len(fake_db.inserts)) == (3, 4)
    assert all(row["net_call_vol"] != 2 for row in fake_db.stored.values())
    assert _same_ms(counts()) == (0, 0, 1)
    assert sentry_alerts.kinds == ["same_ms_lost"]
    _, event = sentry_alerts.events[0]
    assert event["level"] == "error"
    assert event["tags"] == {"component": "net_flow", "kind": "same_ms_lost"}
    assert handler.flushed_through == _MS  # a lost row does not hold the mark back


async def test_a_row_placed_on_the_first_slot_is_not_counted_kept(handler, fake_db, counts):
    # Kept means written at k >= 1. A pending row finds slot 0 free only if the first insert
    # skipped it and the read then shows nothing there, which one table cannot do, so the
    # rounds are called directly.
    written = await handler._place_pending([_row(_MS)])

    assert written == 1
    assert _keys(fake_db) == [("SPY", _MS)]
    assert _same_ms(counts()) == (0, 0, 0)


async def test_no_clash_and_no_skip_is_one_insert_call_and_no_read(handler, fake_db, counts):
    written = await handler._flush([_row(_MS), _row(_us(1000)), _row(_MS, "QQQ")])

    assert written == 3
    assert len(fake_db.inserts) == 1
    assert fake_db.reads == []
    assert _same_ms(counts()) == (0, 0, 0)
    assert counts().same_ms_by_ticker == {}


async def test_no_free_slot_is_lost_and_reported(handler, fake_db, counts, sentry_alerts):
    for k in range(1000):
        fake_db.seed(_us(k), ncv=100 + k)

    written = await handler._flush([_row(_MS, ncv=1)])

    assert written == 0
    assert len(fake_db.inserts) == 1  # no second insert: nothing was placed
    assert len(fake_db.stored) == 1000
    assert _same_ms(counts()) == (0, 0, 1)
    assert sentry_alerts.kinds == ["same_ms_lost"]


async def test_the_read_has_the_pinned_shape_and_chunks_at_500_pairs(handler, fake_db):
    # 501 milliseconds, each already holding its tick, and one differing follower: 502
    # pending rows over 501 distinct pairs.
    rows = [_row(_us(1000 * i)) for i in range(501)]
    for i in range(501):
        fake_db.seed(_us(1000 * i))

    await handler._flush([*rows, _row(_MS, ncv=7)])

    assert [len(tickers) for _, tickers, _ in fake_db.reads] == [500, 1]
    assert [len(starts) for _, _, starts in fake_db.reads] == [500, 1]
    asked = [pair for _, t, s in fake_db.reads for pair in zip(t, s, strict=True)]
    assert asked == [("SPY", _us(1000 * i)) for i in range(501)]
    for sql, _, _ in fake_db.reads:
        assert sql == net_flow._SAME_MS_READ_SQL
    sql = net_flow._SAME_MS_READ_SQL
    assert "unnest(" in sql
    assert "w.ts >= k.ms" in sql
    assert "interval '1 millisecond'" in sql
    assert "date_trunc" not in sql
    assert " ".join(sql.split()) == (
        "SELECT w.ticker, w.ts, w.net_call_prem, w.net_call_vol, w.net_put_prem, w.net_put_vol "
        "FROM unnest($1::text[], $2::timestamptz[]) AS k(ticker, ms) "
        "JOIN ws_net_flow_per_ticker w ON w.ticker = k.ticker AND w.ts >= k.ms "
        "AND w.ts < k.ms + interval '1 millisecond'"
    )


async def test_a_sub_ms_iso_stamp_lands_at_a_free_slot_and_a_resend_is_a_repeat(
    handler, fake_db, counts
):
    # An empty millisecond: slot 0, not the stamp's own microseconds.
    assert await handler._flush([_row(_us(456))]) == 1
    assert _keys(fake_db) == [("SPY", _MS)]
    assert await handler._flush([_row(_us(456))]) == 0
    # Slot 0 holds another tick: the next free slot, inside the same millisecond.
    assert await handler._flush([_row(_us(456), ncv=7)]) == 1
    assert _keys(fake_db) == [("SPY", _MS), ("SPY", _us(1))]
    assert await handler._flush([_row(_us(456), ncv=7)]) == 0
    assert _same_ms(counts()) == (1, 2, 0)


@pytest.mark.parametrize("failing", ["read", "second insert"])
async def test_a_read_or_second_insert_that_raises_surfaces_and_leaves_flushed_through(
    handler, fake_db, monkeypatch, counts, failing
):
    # A statement timeout (57014), not a TimeoutError: an outage error starts the flush hold.
    error = asyncpg.exceptions.QueryCanceledError("canceling statement due to statement timeout")
    if failing == "read":
        monkeypatch.setattr(db, "fetch", AsyncMock(side_effect=error))
    else:

        def raise_on_the_second(call: int, _rows: list[tuple]) -> None:
            if call == 1:
                raise error

        fake_db.before_insert = raise_on_the_second
    fake_db.seed(_MS, ncv=1)  # the lead clashes, so there is something to read and place

    with patch("sentry_setup.capture_exception") as capture:
        await handler._safe_flush([_row(_MS), _row(_MS, ncv=7)])

    capture.assert_called_once()
    assert capture.call_args.args[0] is error  # the flush reached the call that fails
    assert handler.flushed_through is None
    assert counts().lost_rows == 2


async def test_in_flush_repeats_are_not_counted_by_an_attempt_whose_first_insert_raised(
    handler, fake_db, counts
):
    def refuse(_call: int, _rows: list[tuple]) -> None:
        raise TimeoutError("command_timeout")

    fake_db.before_insert = refuse

    with pytest.raises(TimeoutError):
        await handler._flush([_row(_MS), _row(_MS)])

    assert _same_ms(counts()) == (0, 0, 0)


async def test_same_ms_by_ticker_counts_kept_repeats_and_lost_per_ticker(handler, fake_db, counts):
    for k in range(1000):
        fake_db.seed(_us(k), "IWM", ncv=100 + k)
    rows = [
        _row(_MS, "SPY", ncv=1),  # two more SPY ticks of this millisecond are kept
        _row(_MS, "SPY", ncv=2),
        _row(_MS, "SPY", ncv=3),
        *[_row(_MS, "QQQ")] * 4,  # three repeats
        _row(_MS, "IWM"),  # no slot left
        _row(_MS, "SPX", ncv=1),  # one kept, one repeat
        _row(_MS, "SPX", ncv=2),
        _row(_MS, "SPX", ncv=2),
    ]

    await handler._flush(rows)

    assert counts().same_ms_by_ticker == {
        "SPY": [2, 0, 0],
        "QQQ": [0, 3, 0],
        "IWM": [0, 0, 1],
        "SPX": [1, 1, 0],
    }
    assert _same_ms(counts()) == (3, 4, 1)

    await handler._flush([_row(_MS, "SPY", ncv=1)])  # cumulative across flushes

    assert counts().same_ms_by_ticker["SPY"] == [2, 1, 0]
    assert _same_ms(counts()) == (3, 5, 1)


async def test_rows_with_no_clash_are_unchanged_byte_for_byte(handler, fake_db):
    rows = [_row(_MS), _row(_MS, "QQQ"), _row(_us(1000)), _row(_us(1000), "QQQ")]

    await handler._flush(rows)

    (handed,) = fake_db.inserts
    assert _ids(handed) == _ids(rows)  # the same tuple objects, in order


async def test_flush_leaves_its_input_unchanged_after_a_shift(handler, fake_db):
    fake_db.seed(_MS, ncv=99)  # the lead is skipped and both ticks are shifted
    rows = [_row(_MS, ncv=1), _row(_MS, ncv=2)]
    before = copy.deepcopy(rows)
    ids = _ids(rows)

    assert await handler._flush(rows) == 2
    assert (rows, _ids(rows)) == (before, ids)

    assert await handler._flush(rows) == 0
    assert (rows, _ids(rows)) == (before, ids)
