"""The ``interpolated_iv:SPX`` handler: a frame's row, its horizon and ``is_exact``.

What all three IV handlers share is in test_iv_feed.py. All values are made up, and no
test touches a database: ``db.bulk_upsert_replace`` is replaced.
"""

from __future__ import annotations

from datetime import date
from unittest.mock import AsyncMock

import pytest

import db
from handlers.interpolated_iv import SPXInterpolatedIvHandler
from state import state
from tests.iv_support import as_dict, ct, install_clock, interp_frame, queued_rows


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
    return install_clock(monkeypatch, ct(10, 0, 30))


async def test_a_frame_becomes_a_row_of_the_table(clock):
    handler = SPXInterpolatedIvHandler()

    await handler.enqueue(interp_frame(ticker="SPXW"))  # the ticker comes from the channel
    (row,) = queued_rows(handler)

    assert as_dict(handler, row) == {
        "ticker": "SPX",
        "trade_date": date(2027, 1, 4),
        "days": 30,
        "is_exact": False,
        "ts_minute": ct(10, 0),
        "volatility": 0.1234,
        "implied_move": 40.5,
        "implied_move_perc": 0.0067,
        "received_at": ct(10, 0, 30),
    }


async def test_days_true_is_rejected(clock):
    handler = SPXInterpolatedIvHandler()

    await handler.enqueue(interp_frame(days=True))

    assert queued_rows(handler) == []
    assert state.handler(handler.name).filtered == 1
    assert handler._counts["rejected"] == 1


@pytest.mark.parametrize(
    "raw", [None, "", "abc", "1.5", 1.5, -1, 32768, "NaN", False, [1]], ids=repr
)
async def test_a_days_that_is_no_whole_horizon_is_rejected(clock, raw):
    handler = SPXInterpolatedIvHandler()

    await handler.enqueue(interp_frame(days=raw))

    assert queued_rows(handler) == []
    assert state.handler(handler.name).filtered == 1


@pytest.mark.parametrize(("raw", "days"), [(1, 1), ("30", 30), (365, 365), (32767, 32767)])
async def test_days_takes_a_number_or_a_numeric_string(clock, raw, days):
    handler = SPXInterpolatedIvHandler()

    await handler.enqueue(interp_frame(days=raw))
    (row,) = queued_rows(handler)

    assert as_dict(handler, row)["days"] == days


@pytest.mark.parametrize(
    ("raw", "stored"),
    [(True, True), (False, False), ("true", True), ("false", False), (None, None), ("", None)],
    ids=repr,
)
async def test_is_exact_is_a_bool_or_null(clock, sentry_alerts, raw, stored):
    handler = SPXInterpolatedIvHandler()

    await handler.enqueue(interp_frame(is_exact=raw))
    (row,) = queued_rows(handler)

    assert as_dict(handler, row)["is_exact"] is stored
    assert sentry_alerts.events == []


@pytest.mark.parametrize("raw", ["yes", 1, [True]], ids=repr)
async def test_an_is_exact_that_is_no_bool_is_null_and_reported(clock, sentry_alerts, raw):
    handler = SPXInterpolatedIvHandler()

    await handler.enqueue(interp_frame(is_exact=raw))
    (row,) = queued_rows(handler)

    assert as_dict(handler, row)["is_exact"] is None
    ((_message, kwargs),) = sentry_alerts.events
    assert kwargs["tags"] == {"component": handler.name, "kind": "unusable_value_nulled"}
    assert kwargs["context"]["column"] == "is_exact"


async def test_an_unusable_volatility_is_reported_as_a_dropped_frame(clock, sentry_alerts):
    handler = SPXInterpolatedIvHandler()

    await handler.enqueue(interp_frame(volatility="NaN"))

    assert queued_rows(handler) == []
    assert sentry_alerts.kinds == ["unusable_numeric_field"]


async def test_flush_sorts_by_horizon_and_the_last_value_in_a_minute_wins(clock, monkeypatch):
    upsert = AsyncMock(return_value=3)
    monkeypatch.setattr(db, "bulk_upsert_replace", upsert)
    handler = SPXInterpolatedIvHandler()

    for days, volatility in ((30, 0.15), (1, 0.20), (5, 0.17), (30, 0.16)):
        await handler.enqueue(interp_frame(days=days, volatility=volatility))
    await handler._flush(queued_rows(handler))

    sent = upsert.await_args.kwargs
    assert sent["table"] == "ws_interpolated_iv"
    assert sent["conflict_cols"] == ["ticker", "ts_minute", "days"]
    assert sent["columns"] == [
        "ticker",
        "trade_date",
        "days",
        "is_exact",
        "ts_minute",
        "volatility",
        "implied_move",
        "implied_move_perc",
        "received_at",
    ]
    written = [as_dict(handler, row) for row in sent["rows"]]
    assert [(v["days"], v["volatility"]) for v in written] == [(1, 0.20), (5, 0.17), (30, 0.16)]
