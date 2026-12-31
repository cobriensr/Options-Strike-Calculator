"""Shared pieces of the net_flow flush tests: an in-memory stand-in for its two database calls.

Every value here is made up. Not a test module (no ``test_`` prefix): pytest does not
collect it.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal

import db
from handlers.net_flow import _COLUMNS


class FakeNetFlowDb:
    """``db.bulk_insert_returning_keys`` and ``db.fetch`` over one dict of stored rows.

    ``stored`` maps (ticker, ts) to a record, with the premiums rounded as NUMERIC(18, 2)
    rounds them. ``inserts`` holds the rows of every insert call and ``reads`` every read's
    (sql, tickers, millisecond starts). To script an outcome, set ``before_insert``, which
    runs before insert call number n (counted from 0) and may raise or seed a row, or add n
    to ``lost_replies``: that call stores its rows but returns no key, as a chunk replayed
    after a lost reply does.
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
