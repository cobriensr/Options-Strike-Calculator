"""Shared pieces of the IV channel handler tests: a patched clock, made-up frames, queued rows.

Every value here is made up. Not a test module (no ``test_`` prefix): pytest does not
collect it.
"""

from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Any
from zoneinfo import ZoneInfo

import pytest

from handlers import iv_feed
from handlers.iv_feed import IvFeedHandler

_CT = ZoneInfo("America/Chicago")
# A Monday, a trading day. Its ET date is the CT date at every hour inside the window.
TRADE_DAY = date(2027, 1, 4)


def ct(hour: int, minute: int, second: int = 0, *, day: date = TRADE_DAY) -> datetime:
    """The UTC instant of a CT wall-clock time on ``day``."""
    wall = datetime(day.year, day.month, day.day, hour, minute, second, tzinfo=_CT)
    return wall.astimezone(UTC)


class Clock:
    """The patched ``iv_feed._now`` and ``iv_feed.monotonic``: the test moves both."""

    def __init__(self, now: datetime) -> None:
        self.now = now
        self.mono = 1_000.0

    def __call__(self) -> datetime:
        return self.now

    def monotonic(self) -> float:
        return self.mono


def install_clock(monkeypatch: pytest.MonkeyPatch, start: datetime) -> Clock:
    clock = Clock(start)
    monkeypatch.setattr(iv_feed, "_now", clock)
    monkeypatch.setattr(iv_feed, "monotonic", clock.monotonic)
    return clock


def term_frame(**over: Any) -> dict:
    """An ``iv_term_structure`` frame as UW's docs describe it; ``over`` replaces fields."""
    frame = {
        "ticker": "SPX",
        "date": "2027-01-04",
        "expiry": "2027-01-15",
        "volatility": 0.1234,
        "implied_move": 40.5,
        "implied_move_perc": 0.0067,
    }
    return {**frame, **over}


def interp_frame(**over: Any) -> dict:
    """An ``interpolated_iv`` frame as UW's docs describe it; ``over`` replaces fields."""
    frame = {
        "ticker": "SPX",
        "date": "2027-01-04",
        "days": 30,
        "volatility": 0.1234,
        "implied_move": 40.5,
        "implied_move_perc": 0.0067,
        "is_exact": False,
    }
    return {**frame, **over}


def renamed(frame: dict, field: str, new_name: str) -> dict:
    """``frame`` with ``field`` sent under another name, as a UW rename would."""
    return {(new_name if key == field else key): value for key, value in frame.items()}


def queued_rows(handler: IvFeedHandler) -> list[tuple]:
    """Every queued item through ``_transform``, as the consumer does it."""
    rows = []
    while not handler.queue.empty():
        rows.append(handler._transform(handler.queue.get_nowait()))
        handler.queue.task_done()
    return rows


def as_dict(handler: IvFeedHandler, row: tuple) -> dict:
    """A row under its column names."""
    return dict(zip(handler._COLUMNS, row, strict=True))
