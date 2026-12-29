"""The ``iv_term_structure:SPX`` and ``:SPXW`` handlers: a frame's row, and what it drops.

What all three IV handlers share is in test_iv_feed.py. All values are made up, and no
test touches a database: ``db.bulk_upsert_replace`` is replaced.
"""

from __future__ import annotations

from datetime import date
from unittest.mock import AsyncMock

import pytest

import db
from handlers.iv_term_structure import SPXIvTermStructureHandler, SPXWIvTermStructureHandler
from state import state
from tests.iv_support import as_dict, ct, install_clock, queued_rows, term_frame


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
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame())
    (row,) = queued_rows(handler)

    assert as_dict(handler, row) == {
        "ticker": "SPX",
        "trade_date": date(2027, 1, 4),
        "expiry": date(2027, 1, 15),
        "ts_minute": ct(10, 0),
        "volatility": 0.1234,
        "implied_move": 40.5,
        "implied_move_perc": 0.0067,
        "received_at": ct(10, 0, 30),
    }


async def test_spx_and_spxw_frames_both_stamped_spx_land_under_their_own_ticker(clock, monkeypatch):
    upsert = AsyncMock(return_value=1)
    monkeypatch.setattr(db, "bulk_upsert_replace", upsert)
    spx, spxw = SPXIvTermStructureHandler(), SPXWIvTermStructureHandler()

    await spx.enqueue(term_frame(ticker="SPX", volatility=0.15))
    await spxw.enqueue(term_frame(ticker="SPX", volatility=0.19))
    await spx._flush(queued_rows(spx))
    await spxw._flush(queued_rows(spxw))

    written = [as_dict(spx, row) for call in upsert.await_args_list for row in call.kwargs["rows"]]
    assert [(v["ticker"], v["volatility"]) for v in written] == [("SPX", 0.15), ("SPXW", 0.19)]
    assert spx.name != spxw.name


async def test_past_expiry_is_dropped_and_counted(clock):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(expiry="2027-01-01"))  # the Friday before
    await handler.enqueue(term_frame(expiry="2027-01-04"))  # today: a 0DTE row

    (row,) = queued_rows(handler)
    assert as_dict(handler, row)["expiry"] == date(2027, 1, 4)
    assert state.handler(handler.name).filtered == 1
    assert handler._counts["past_expiry"] == 1
    assert handler._counts["rejected"] == 0


@pytest.mark.parametrize("raw", [None, "", "not-a-date", 20270115, ["2027-01-15"]], ids=repr)
async def test_a_missing_or_unparseable_expiry_is_rejected(clock, raw):
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(expiry=raw))

    assert queued_rows(handler) == []
    assert state.handler(handler.name).filtered == 1
    assert handler._counts["rejected"] == 1


@pytest.mark.parametrize("bad", [None, "NaN", 0, "not a number"], ids=repr)
async def test_frame_without_a_usable_volatility_does_not_overwrite_the_minute(
    clock, monkeypatch, sentry_alerts, bad
):
    upsert = AsyncMock(return_value=1)
    monkeypatch.setattr(db, "bulk_upsert_replace", upsert)
    handler = SPXIvTermStructureHandler()

    await handler.enqueue(term_frame(volatility=0.15))
    await handler.enqueue(term_frame(volatility=bad))
    await handler._flush(queued_rows(handler))

    (row,) = upsert.await_args.kwargs["rows"]
    assert as_dict(handler, row)["volatility"] == 0.15
