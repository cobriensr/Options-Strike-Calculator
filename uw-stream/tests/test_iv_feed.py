"""The shared half of the IV channel handlers: the write window, the drops, the counts and flush.

Spec: docs/superpowers/specs/2026-12-11-uw-iv-capture-and-gexbot-strike-reader.md, "Handlers".
The tests drive the SPX term-structure handler; what is particular to a channel is in
test_iv_term_structure.py and test_interpolated_iv.py. All values are made up, and no test
touches a database: ``db.bulk_upsert_replace`` is replaced.
"""

from __future__ import annotations

import json
import logging
from datetime import date
from unittest.mock import AsyncMock, MagicMock

import asyncpg.exceptions
import pytest

import db
from channel_registry import handler_class_for_channel, is_known_channel_token
from handlers import iv_feed
from handlers.interpolated_iv import SPXInterpolatedIvHandler
from handlers.iv_feed import iv_window
from handlers.iv_term_structure import SPXIvTermStructureHandler, SPXWIvTermStructureHandler
from logger_setup import JsonFormatter
from state import state
from tests.iv_support import (
    as_dict,
    ct,
    install_clock,
    interp_frame,
    queued_rows,
    renamed,
    term_frame,
)

_CHANNEL = "iv_term_structure:SPX"
# ``term_frame`` and ``interp_frame`` as the first-frame line describes them.
_TERM_SHAPE = {
    "ticker": "str",
    "date": "str",
    "expiry": "str",
    "volatility": "float",
    "implied_move": "float",
    "implied_move_perc": "float",
}
_INTERP_SHAPE = {
    "ticker": "str",
    "date": "str",
    "days": "int",
    "volatility": "float",
    "implied_move": "float",
    "implied_move_perc": "float",
    "is_exact": "bool",
}


@pytest.fixture(autouse=True)
def fresh_state():
    handlers, channels = dict(state.handlers), dict(state.channels)
    state.handlers.clear()
    state.channels.clear()
    yield
    state.handlers.clear()
    state.handlers.update(handlers)
    state.channels.clear()
    state.channels.update(channels)


@pytest.fixture
def clock(monkeypatch):
    return install_clock(monkeypatch, ct(10, 0))


@pytest.fixture
def captures(monkeypatch) -> list[tuple[str, dict]]:
    """``iv_feed``'s own Sentry messages, as ``(message, kwargs)``."""
    events: list[tuple[str, dict]] = []
    monkeypatch.setattr(iv_feed, "capture_message", lambda msg, **kw: events.append((msg, kw)))
    return events


@pytest.fixture
def warnings(monkeypatch) -> MagicMock:
    limiter = MagicMock()
    monkeypatch.setattr(iv_feed, "rate_limited_log", limiter)
    return limiter


def _minute_lines(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [record for record in records if record.getMessage() == "iv feed minute"]


def _first_frame_lines(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [record for record in records if record.getMessage() == "iv feed first frame"]


def _counts(record: logging.LogRecord) -> dict[str, int]:
    names = ("outside_window", "past_expiry", "rejected", "date_mismatch", "missing_move")
    return {name: getattr(record, name) for name in names}


# ----------------------------------------------------------------------
# The write window
# ----------------------------------------------------------------------


@pytest.mark.parametrize(
    ("day", "start", "end"),
    [
        (date(2027, 1, 4), "2027-01-04T14:00:00+00:00", "2027-01-04T21:30:00+00:00"),
        (date(2027, 7, 6), "2027-07-06T13:00:00+00:00", "2027-07-06T20:30:00+00:00"),
        (date(2026, 12, 24), "2026-12-24T14:00:00+00:00", "2026-12-24T18:30:00+00:00"),
    ],
)
def test_window_runs_from_8_ct_to_30_minutes_after_the_close(day, start, end):
    assert tuple(t.isoformat() for t in iv_window(day)) == (start, end)


@pytest.mark.parametrize("day", [date(2027, 1, 1), date(2027, 1, 2)])
def test_no_window_on_a_closed_day(day):
    assert iv_window(day) is None


@pytest.mark.parametrize(
    ("when", "written"),
    [
        (ct(7, 59, 59), False),
        (ct(8, 0), True),
        (ct(15, 29, 59), True),
        (ct(15, 30), False),
        (ct(10, 0, day=date(2027, 1, 2)), False),  # a Saturday
        (ct(10, 0, day=date(2027, 1, 1)), False),  # a holiday
    ],
)
async def test_only_a_frame_inside_the_window_is_queued(clock, when, written):
    clock.now = when
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(expiry="2027-02-19"))

    assert len(queued_rows(handler)) == int(written)
    assert state.handler(handler.name).filtered == int(not written)


async def test_row_keeps_the_receive_minute_when_transformed_later(clock):
    clock.now = ct(10, 0, 59)
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame())
    clock.now = ct(10, 12)
    (row,) = queued_rows(handler)

    values = as_dict(handler, row)
    assert values["ts_minute"] == ct(10, 0)
    assert values["received_at"] == ct(10, 0, 59)
    assert values["trade_date"] == date(2027, 1, 4)


# ----------------------------------------------------------------------
# What a dropped frame does and does not do
# ----------------------------------------------------------------------


@pytest.mark.parametrize(
    ("payload", "when"),
    [
        ({"error": "made-up refusal"}, ct(10, 1)),
        (term_frame(), ct(7, 59)),
        (renamed(term_frame(), "volatility", "vol"), ct(10, 1)),
        (renamed(term_frame(), "expiry", "expiry_date"), ct(10, 1)),
    ],
    ids=["error_frame", "outside_window", "renamed_volatility", "renamed_expiry"],
)
async def test_last_row_at_moves_on_a_row_and_not_on_a_dropped_frame(
    clock, warnings, captures, payload, when
):
    handler = SPXIvTermStructureHandler()
    channel = state.channel(_CHANNEL)
    assert channel.last_row_at is None

    clock.mono = 500.0
    await handler.enqueue(term_frame())
    assert channel.last_row_at == 500.0

    clock.mono = 900.0
    clock.now = when
    await handler.enqueue(payload)

    assert channel.last_row_at == 500.0
    assert state.handler(handler.name).filtered == 1
    assert len(queued_rows(handler)) == 1  # the good one only


async def test_sixty_error_frames_send_one_sentry_event(clock, warnings, captures):
    handler = SPXIvTermStructureHandler()

    for _ in range(60):
        await handler.enqueue({"error": "made-up: channel not allowed"})

    ((message, kwargs),) = captures
    assert _CHANNEL in message
    assert kwargs["level"] == "error"
    assert kwargs["tags"] == {"component": "handler", "channel": _CHANNEL}
    assert "channel not allowed" in kwargs["context"]["error"]
    assert warnings.warning.call_count == 60
    assert {call.kwargs["kind"] for call in warnings.warning.call_args_list} == {"error_frame"}
    assert {call.kwargs["key"] for call in warnings.warning.call_args_list} == {_CHANNEL}
    assert queued_rows(handler) == []
    assert state.handler(handler.name).filtered == 60

    # Another channel is another handler, and is reported for itself.
    await SPXWIvTermStructureHandler().enqueue({"error": "made-up: channel not allowed"})
    assert len(captures) == 2


async def test_payload_date_mismatch_is_written_under_the_et_date_and_counted(
    clock, service_log_records
):
    handler = SPXIvTermStructureHandler()
    await handler._on_tick()

    await handler.enqueue(term_frame(date="2027-01-01"))
    await handler.enqueue(renamed(term_frame(), "date", "session"))  # no date at all
    await handler.enqueue(term_frame())
    rows = queued_rows(handler)

    assert [as_dict(handler, row)["trade_date"] for row in rows] == [date(2027, 1, 4)] * 3
    assert state.handler(handler.name).filtered == 0  # written, not dropped
    clock.now = ct(10, 1)
    await handler._on_tick()
    (line,) = _minute_lines(service_log_records)
    assert line.date_mismatch == 2


# ----------------------------------------------------------------------
# The first frame's shape
# ----------------------------------------------------------------------


async def test_the_first_frame_logs_its_shape_once_even_before_the_window(
    clock, service_log_records
):
    clock.now = ct(7, 59)
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame())

    (line,) = _first_frame_lines(service_log_records)
    assert line.levelno == logging.INFO
    assert line.channel == _CHANNEL
    assert line.fields == _TERM_SHAPE
    assert queued_rows(handler) == []  # outside the window: dropped, as before
    assert state.handler(handler.name).filtered == 1

    clock.now = ct(10, 0)
    await handler.enqueue(term_frame())
    await handler.enqueue(renamed(term_frame(), "volatility", "vol"))

    assert len(_first_frame_lines(service_log_records)) == 1
    assert len(queued_rows(handler)) == 1


async def test_each_iv_channel_logs_its_own_first_frame(clock, service_log_records):
    term, weekly = SPXIvTermStructureHandler(), SPXWIvTermStructureHandler()
    interpolated = SPXInterpolatedIvHandler()

    for handler, frame in (
        (term, term_frame()),
        (weekly, term_frame()),
        (interpolated, interp_frame()),
    ):
        await handler.enqueue(frame)
        await handler.enqueue(frame)
        assert len(queued_rows(handler)) == 2  # inside the window: both written, as before

    lines = _first_frame_lines(service_log_records)
    assert [line.channel for line in lines] == [term.name, weekly.name, interpolated.name]
    assert lines[-1].fields == _INTERP_SHAPE


async def test_an_error_frame_is_not_the_first_frame(
    clock, warnings, captures, service_log_records
):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue({"error": "made-up refusal"})
    assert _first_frame_lines(service_log_records) == []

    await handler.enqueue(term_frame())

    (line,) = _first_frame_lines(service_log_records)
    assert line.fields == _TERM_SHAPE


async def test_the_first_frame_line_holds_names_and_types_and_no_value(clock, service_log_records):
    handler = SPXIvTermStructureHandler()
    frame = {
        "ticker": "MADEUPTICKER",
        "vol_renamed": 987654.5,
        "count": 424242,
        "is_exact": True,
        "implied_move": None,
        "nested": {"madeup_inner_key": "MADEUPINNER"},
        "rows": ["MADEUPROW"],
    }

    await handler.enqueue(frame)

    (record,) = _first_frame_lines(service_log_records)
    line = json.loads(JsonFormatter().format(record))  # the line as Railway gets it
    del line["time"]
    assert line == {
        "level": "info",
        "service": "uw-stream",
        "msg": "iv feed first frame",
        "channel": _CHANNEL,
        "fields": {
            "ticker": "str",
            "vol_renamed": "float",
            "count": "int",
            "is_exact": "bool",
            "implied_move": "NoneType",
            "nested": "dict",
            "rows": "list",
        },
    }


async def test_the_first_frame_line_names_40_fields_at_most(clock, service_log_records):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue({f"field_{n:02d}": n for n in range(41)})

    (line,) = _first_frame_lines(service_log_records)
    assert list(line.fields) == [f"field_{n:02d}" for n in range(40)]


async def test_the_first_frame_line_cuts_a_long_field_name_to_64_characters(
    clock, service_log_records
):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue({"k" * 1_000: 1})

    (line,) = _first_frame_lines(service_log_records)
    assert line.fields == {"k" * 64: "int"}


@pytest.mark.parametrize("payload", [["made-up"], "made-up"], ids=repr)
async def test_a_payload_that_is_no_dict_logs_no_shape_and_does_not_raise(
    clock, service_log_records, payload
):
    # The router passes on dicts only. Outside the window, so nothing past the line reads it.
    clock.now = ct(7, 59)
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(payload)

    assert _first_frame_lines(service_log_records) == []
    assert state.handler(handler.name).filtered == 1

    await handler.enqueue(term_frame())  # the line is still to come
    assert len(_first_frame_lines(service_log_records)) == 1


# ----------------------------------------------------------------------
# The minute line
# ----------------------------------------------------------------------


async def test_minute_line_logs_all_five_counts_and_resets_them(
    clock, warnings, captures, service_log_records
):
    handler = SPXIvTermStructureHandler()
    clock.now = ct(7, 58)
    await handler._on_tick()

    clock.now = ct(7, 59)
    await handler.enqueue(term_frame())  # outside_window
    clock.now = ct(8, 0, 5)
    await handler.enqueue(term_frame(expiry="2026-12-31"))  # past_expiry
    await handler.enqueue(term_frame(volatility=None))  # rejected
    await handler.enqueue(term_frame(date="2027-01-01"))  # date_mismatch
    await handler.enqueue(renamed(term_frame(), "implied_move", "move"))  # missing_move
    assert _minute_lines(service_log_records) == []  # only the tick logs

    clock.now = ct(8, 1)
    await handler._on_tick()

    (line,) = _minute_lines(service_log_records)
    assert line.channel == _CHANNEL
    assert _counts(line) == {
        "outside_window": 1,
        "past_expiry": 1,
        "rejected": 1,
        "date_mismatch": 1,
        "missing_move": 1,
    }

    await handler._on_tick()  # the same minute again
    clock.now = ct(8, 2)
    await handler._on_tick()  # a quiet minute
    assert len(_minute_lines(service_log_records)) == 1

    clock.now = ct(7, 59)
    await handler.enqueue(term_frame())  # outside_window, alone this time
    clock.now = ct(8, 3)
    await handler._on_tick()
    _first, second = _minute_lines(service_log_records)
    assert _counts(second) == {
        "outside_window": 1,
        "past_expiry": 0,
        "rejected": 0,
        "date_mismatch": 0,
        "missing_move": 0,
    }


async def test_the_minute_line_waits_for_the_minute_to_end(clock, service_log_records):
    handler = SPXIvTermStructureHandler()
    await handler._on_tick()
    await handler.enqueue(term_frame(volatility=None))

    clock.now = ct(10, 0, 59)
    await handler._on_tick()
    assert _minute_lines(service_log_records) == []

    clock.now = ct(10, 1)
    await handler._on_tick()
    assert len(_minute_lines(service_log_records)) == 1


# ----------------------------------------------------------------------
# Values
# ----------------------------------------------------------------------


@pytest.mark.parametrize("raw", [0, "0", 0.0, -0.15, "-0.15"])
async def test_zero_and_negative_volatility_are_rejected(clock, sentry_alerts, raw):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(volatility=raw))

    assert queued_rows(handler) == []
    assert state.handler(handler.name).filtered == 1
    assert sentry_alerts.events == []  # a number that is not positive sends nothing


@pytest.mark.parametrize(
    "raw", ["NaN", "Infinity", "-Infinity", "abc", True, [0.1], {"v": 0.1}], ids=repr
)
async def test_a_volatility_that_is_no_number_is_rejected_and_reported(clock, sentry_alerts, raw):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(volatility=raw))

    assert queued_rows(handler) == []
    assert state.handler(handler.name).filtered == 1
    ((message, kwargs),) = sentry_alerts.events
    assert kwargs["tags"] == {"component": _CHANNEL, "kind": "unusable_numeric_field"}
    assert "frame dropped" in message
    assert kwargs["context"]["field"] == "volatility"
    assert kwargs["context"]["raw"] == str(raw)


async def test_the_raw_value_of_a_dropped_frame_is_cut_to_200_characters(clock, sentry_alerts):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(volatility="x" * 500))

    ((_message, kwargs),) = sentry_alerts.events
    assert kwargs["context"]["raw"] == "x" * 200


async def test_a_nan_move_just_before_does_not_mute_the_dropped_frame_report(clock, sentry_alerts):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(implied_move="NaN"))  # written, the move as NULL
    await handler.enqueue(term_frame(volatility="NaN"))  # dropped

    assert sentry_alerts.kinds == ["unusable_value_nulled", "unusable_numeric_field"]
    assert len(queued_rows(handler)) == 1


@pytest.mark.parametrize("raw", [None, ""], ids=repr)
async def test_a_volatility_that_was_not_sent_is_rejected_quietly(clock, sentry_alerts, raw):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(volatility=raw))

    assert queued_rows(handler) == []
    assert sentry_alerts.events == []


async def test_numeric_strings_parse_and_a_nan_move_becomes_null(clock, sentry_alerts):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(
        term_frame(volatility="0.1500", implied_move="NaN", implied_move_perc="0.0071")
    )
    (row,) = queued_rows(handler)

    values = as_dict(handler, row)
    assert (values["volatility"], values["implied_move"], values["implied_move_perc"]) == (
        0.15,
        None,
        0.0071,
    )
    ((_message, kwargs),) = sentry_alerts.events
    assert kwargs["context"]["column"] == "implied_move"


@pytest.mark.parametrize("field", ["implied_move", "implied_move_perc"])
@pytest.mark.parametrize("raw", [0, -1.5, None], ids=repr)
async def test_a_move_that_is_not_above_zero_is_null_and_sends_nothing(
    clock, sentry_alerts, field, raw
):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(**{field: raw}))
    (row,) = queued_rows(handler)

    assert as_dict(handler, row)[field] is None
    assert sentry_alerts.events == []


# ----------------------------------------------------------------------
# A renamed move field
# ----------------------------------------------------------------------


@pytest.mark.parametrize("field", ["implied_move", "implied_move_perc"])
async def test_a_renamed_move_field_sends_one_error_after_100_rows(clock, captures, field):
    handler = SPXIvTermStructureHandler()
    frame = renamed(term_frame(), field, "renamed_field")
    assert iv_feed.MOVE_MISSING_ROWS == 100

    for _ in range(99):
        await handler.enqueue(frame)
    assert captures == []

    for _ in range(150):
        await handler.enqueue(frame)

    ((message, kwargs),) = captures
    assert _CHANNEL in message
    assert kwargs["level"] == "error"
    assert kwargs["tags"] == {"component": "stuck_sockets", "alert": "iv_move_missing"}
    assert len(queued_rows(handler)) == 249  # the rows are still written


async def test_one_row_with_both_moves_restarts_the_count(clock, captures):
    handler = SPXIvTermStructureHandler()
    no_move = renamed(term_frame(), "implied_move", "move")

    for _ in range(99):
        await handler.enqueue(no_move)
    await handler.enqueue(term_frame())
    for _ in range(99):
        await handler.enqueue(no_move)
    assert captures == []

    await handler.enqueue(no_move)

    assert len(captures) == 1


async def test_a_dropped_frame_neither_counts_nor_restarts_the_move_run(clock, captures):
    handler = SPXIvTermStructureHandler()
    no_move = renamed(term_frame(), "implied_move", "move")

    for _ in range(99):
        await handler.enqueue(no_move)
    await handler.enqueue(term_frame(volatility=None))  # dropped, though it has both moves
    assert captures == []

    await handler.enqueue(no_move)

    assert len(captures) == 1


# ----------------------------------------------------------------------
# The flush
# ----------------------------------------------------------------------


async def test_last_value_in_a_minute_wins_and_rows_are_sorted_by_key(clock, monkeypatch):
    upsert = AsyncMock(return_value=3)
    monkeypatch.setattr(db, "bulk_upsert_replace", upsert)
    handler = SPXIvTermStructureHandler()

    clock.now = ct(10, 1, 10)
    await handler.enqueue(term_frame(expiry="2027-01-04", volatility=0.30))
    clock.now = ct(10, 0, 10)
    await handler.enqueue(term_frame(expiry="2027-01-15", volatility=0.15))
    await handler.enqueue(term_frame(expiry="2027-01-04", volatility=0.20))
    clock.now = ct(10, 0, 40)
    await handler.enqueue(term_frame(expiry="2027-01-15", volatility=0.16))
    assert await handler._flush(queued_rows(handler)) == 3

    sent = upsert.await_args.kwargs
    assert sent["table"] == "ws_iv_term_structure"
    assert sent["conflict_cols"] == ["ticker", "ts_minute", "expiry"]
    assert sent["columns"] == [
        "ticker",
        "trade_date",
        "expiry",
        "ts_minute",
        "volatility",
        "implied_move",
        "implied_move_perc",
        "received_at",
    ]
    written = [as_dict(handler, row) for row in sent["rows"]]
    assert [(v["ts_minute"], v["expiry"], v["volatility"]) for v in written] == [
        (ct(10, 0), date(2027, 1, 4), 0.20),
        (ct(10, 0), date(2027, 1, 15), 0.16),
        (ct(10, 1), date(2027, 1, 4), 0.30),
    ]


async def test_failed_flush_counts_lost_rows_and_the_next_batch_writes(
    clock, monkeypatch, captured_exceptions
):
    upsert = AsyncMock(
        side_effect=[asyncpg.exceptions.UndefinedTableError("relation does not exist"), 1]
    )
    monkeypatch.setattr(db, "bulk_upsert_replace", upsert)
    handler = SPXIvTermStructureHandler()
    metrics = state.handler(handler.name)

    await handler.enqueue(term_frame())
    await handler.enqueue(term_frame(expiry="2027-02-19"))
    await handler._safe_flush(queued_rows(handler))

    assert (metrics.lost_rows, metrics.write_count) == (2, 0)
    ((error, kwargs),) = captured_exceptions.events
    assert isinstance(error, asyncpg.exceptions.UndefinedTableError)
    assert kwargs["tags"] == {"component": "handler", "channel": _CHANNEL, "stage": "flush"}

    await handler.enqueue(term_frame())
    await handler._safe_flush(queued_rows(handler))

    assert (metrics.lost_rows, metrics.write_count) == (2, 1)


# ----------------------------------------------------------------------
# The registry
# ----------------------------------------------------------------------


def test_iv_channels_resolve_and_other_tickers_do_not():
    expected = {
        "iv_term_structure:SPX": SPXIvTermStructureHandler,
        "iv_term_structure:SPXW": SPXWIvTermStructureHandler,
        "interpolated_iv:SPX": SPXInterpolatedIvHandler,
    }
    for channel, handler_class in expected.items():
        assert is_known_channel_token(channel)
        assert handler_class_for_channel(channel) is handler_class
        assert handler_class().name == channel

    for channel in (
        "iv_term_structure:SPY",
        "interpolated_iv:SPXW",
        "iv_term_structure",
        "interpolated_iv",
    ):
        assert not is_known_channel_token(channel)
        with pytest.raises(KeyError):
            handler_class_for_channel(channel)
