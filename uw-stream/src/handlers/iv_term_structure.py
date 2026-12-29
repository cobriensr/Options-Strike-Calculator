"""``iv_term_structure:SPX`` and ``:SPXW``: ATM implied volatility and move per expiry.

UW sends one frame for each expiry whose values changed, at most every ~5 s a ticker:

    {"ticker": "SPX", "date": "2027-01-04", "expiry": "2027-01-15",
     "volatility": 0.15, "implied_move": 42.5, "implied_move_perc": 0.0071}

Rows go to ``ws_iv_term_structure`` (api migration 219). ``:SPXW`` is on trial for the daily
expiries: the same parsing and table, under its own ticker. What all IV channels share is in
``handlers.iv_feed``.
"""

from __future__ import annotations

from datetime import datetime
from typing import ClassVar

from handlers.iv_feed import IvFeedHandler, et_date, minute_of, parse_date


class SPXIvTermStructureHandler(IvFeedHandler):
    """``iv_term_structure:SPX`` to ``ws_iv_term_structure``, ticker ``SPX``."""

    TICKER: ClassVar[str] = "SPX"
    CHANNEL: ClassVar[str] = "iv_term_structure:SPX"
    _TABLE: ClassVar[str] = "ws_iv_term_structure"
    # Column order MUST match the tuple ``_build_row`` returns. Columns and key are those of
    # migration 219 in api/_lib/db-migrations.ts.
    _COLUMNS: ClassVar[list[str]] = [
        "ticker",
        "trade_date",
        "expiry",
        "ts_minute",
        "volatility",
        "implied_move",
        "implied_move_perc",
        "received_at",
    ]
    _CONFLICT_COLS: ClassVar[list[str]] = ["ticker", "ts_minute", "expiry"]

    def _build_row(self, payload: dict, now: datetime) -> tuple | None:
        today = et_date(now)
        expiry = parse_date(payload.get("expiry"))
        if expiry is not None and expiry < today:
            self._drop("past_expiry")  # Friday's expiry arriving on Monday morning
            return None
        volatility = self._usable(payload, "volatility")
        if expiry is None or volatility is None:
            self._drop("rejected")
            return None
        move, move_perc = self._implied_moves(payload)
        return (self.TICKER, today, expiry, minute_of(now), volatility, move, move_perc, now)


class SPXWIvTermStructureHandler(SPXIvTermStructureHandler):
    """``iv_term_structure:SPXW`` to the same table, ticker ``SPXW`` (on trial)."""

    TICKER: ClassVar[str] = "SPXW"
    CHANNEL: ClassVar[str] = "iv_term_structure:SPXW"
