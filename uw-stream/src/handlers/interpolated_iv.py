"""``interpolated_iv:SPX``: implied volatility and move at fixed horizons.

UW sends one frame for each horizon, ``days`` being trading days (1, 5, 7, 14, 30, 60, 90,
180 or 365), at most every ~5 s:

    {"ticker": "SPX", "date": "2027-01-04", "days": 30, "volatility": 0.15,
     "implied_move": 42.5, "implied_move_perc": 0.0071, "is_exact": false}

``is_exact`` is true when a real expiry lines up with the horizon. Rows go to
``ws_interpolated_iv`` (api migration 219). What all IV channels share is in
``handlers.iv_feed``.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, ClassVar, Final

from handlers.iv_feed import IvFeedHandler, as_number, et_date, minute_of
from utils import unusable

# ``days`` is a SMALLINT.
_SMALLINT_MAX: Final = 2**15 - 1


class SPXInterpolatedIvHandler(IvFeedHandler):
    """``interpolated_iv:SPX`` to ``ws_interpolated_iv``, ticker ``SPX``."""

    TICKER: ClassVar[str] = "SPX"
    CHANNEL: ClassVar[str] = "interpolated_iv:SPX"
    _TABLE: ClassVar[str] = "ws_interpolated_iv"
    # Column order MUST match the tuple ``_build_row`` returns. Columns and key are those of
    # migration 219 in api/_lib/db-migrations.ts.
    _COLUMNS: ClassVar[list[str]] = [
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
    _CONFLICT_COLS: ClassVar[list[str]] = ["ticker", "ts_minute", "days"]

    def _build_row(self, payload: dict, now: datetime) -> tuple | None:
        days = _horizon(payload.get("days"))
        volatility = self._usable(payload, "volatility")
        if days is None or volatility is None:
            self._drop("rejected")
            return None
        move, move_perc = self._implied_moves(payload)
        return (
            self.TICKER,
            et_date(now),
            days,
            self._is_exact(payload),
            minute_of(now),
            volatility,
            move,
            move_perc,
            now,
        )

    def _is_exact(self, payload: dict) -> bool | None:
        """``is_exact`` as a bool (or ``"true"`` / ``"false"``), else None.

        Anything else UW sent is reported and written as NULL: the column takes no other
        type, and a value of one would fail the flush.
        """
        raw = payload.get("is_exact")
        if isinstance(raw, bool):
            return raw
        if raw in ("true", "false"):
            return raw == "true"
        if unusable.was_sent(raw):
            unusable.report_nulled(self.name, "is_exact", raw)
        return None


def _horizon(v: Any) -> int | None:
    """``days`` as a whole number from 0 that a SMALLINT holds, else None."""
    number = as_number(v)
    if number is None or not number.is_integer() or not 0 <= number <= _SMALLINT_MAX:
        return None
    return int(number)
