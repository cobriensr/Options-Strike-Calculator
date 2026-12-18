"""net_flow:<TICKER> channel handler.

Consumes per-tick net call/put premium + volume aggregates from the
``net_flow:<TICKER>`` UW WS channel and writes to
``ws_net_flow_per_ticker``. Input feed for the Lottery Net Flow
per-fire panel — see docs/superpowers/specs/lottery-net-flow-2026-05-03.md.

A single shared handler instance services every per-ticker
subscription so backpressure + batching apply across the universe
rather than fragmenting into one queue per ticker. Mirrors the
OptionTradesHandler shape exactly — see option_trades.py for
rationale.

Important semantic note (confirmed via UW's reference notebook
net_prem_ticks_dashboard_v2.ipynb): each emitted value is a per-tick
DELTA, NOT a running total. Storing raw deltas keeps the truth
single-sourced; cumulative chart values are computed at read time
via SUM(...) OVER (PARTITION BY ticker, date ORDER BY ts).

Reference WS payload (from UW docs):

    {"ticker": "SPY",
     "net_call_prem": "1716.00",
     "net_call_vol": 6,
     "net_put_prem": "1990.00",
     "net_put_vol": 17,
     "time": 1777300076003}
"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from typing import Any

import db
from handlers.base import Handler
from logger_setup import rate_limited_log
from state import state
from utils import numbers, timestamps

_TABLE = "ws_net_flow_per_ticker"
# Natural dedupe key — UW emits at most one tick per (ticker, ms).
_CONFLICT_COLS = ["ticker", "ts"]

# Column order MUST match the tuple shape returned by `_transform`.
# `id` is BIGSERIAL and `received_at` defaults to NOW() in the DB.
_COLUMNS: list[str] = [
    "ticker",
    "ts",
    "net_call_prem",
    "net_call_vol",
    "net_put_prem",
    "net_put_vol",
    "raw_payload",
]
# Where the tick stamp sits in a row; `_flush` reads it for `flushed_through`.
_TS_INDEX = _COLUMNS.index("ts")
# The spellings UW has used for the tick's time, in the order they are tried:
# `_transform` stamps the row from the first one that parses.
_TIME_KEYS = ("time", "tape_time", "timestamp")


class NetFlowHandler(Handler):
    """net_flow:<TICKER> channels → ws_net_flow_per_ticker table.

    Single shared instance across all per-ticker subscriptions.
    """

    # Safe to flush a subset again: a DO NOTHING insert, then ``flushed_through`` moves
    # forward, so halves in order behave as two batches.
    isolate_bad_rows = True

    def __init__(self) -> None:
        # Channel name is descriptive — the daemon registers this same
        # instance for every net_flow:<TICKER> entry in the channel→
        # handler map, so /metrics and Sentry tags use the family
        # name, not any individual ticker.
        super().__init__(name="net_flow")
        # The newest tick stamp among the rows this handler has finished with:
        # each was written, skipped by ON CONFLICT because the table already held
        # it, or lost to a failed flush (those are not retried, so the next good
        # batch moves the mark past them). Batches flush in arrival order, so once
        # the mark reaches a stamp, nothing that arrived earlier is still waiting.
        # One value for the whole family, never per ticker, so it stays bounded.
        # It only moves forward, and only after an insert returns, so a flush that
        # raises leaves it where it was. It is capped at the wall clock when the
        # insert returns, because a tick stamped a few minutes ahead (the parser
        # allows 5) would otherwise pin the mark ahead and claim a catch-up that has
        # not happened. The cap uses the clock at flush time, not at arrival, so a
        # backlog longer than a tick's lead can still leave the mark ahead of what
        # has arrived. Rows the enqueue drop policies discard at the queue never
        # reach a flush, so the mark moves past them without counting them. None
        # until the first flush, and again after a restart.
        self.flushed_through: datetime | None = None

    def _transform(self, payload: dict) -> tuple | None:
        ticker = payload.get("ticker")
        if not isinstance(ticker, str) or not ticker:
            rate_limited_log.warning(
                scope="net_flow",
                kind="missing_ticker",
                message="net_flow payload missing ticker",
                extra={"sample": str(payload)[:200]},
            )
            return None

        # WS gives ms-epoch int. UW's docs use `time`; defensive aliases
        # in case the key drifts, each parsed in turn so the first that parses
        # wins. The shared parser returns None for a stamp outside
        # [2000-01-01, now + 5 min] and for non-finite values, so a 0 can't land
        # as a 1970 tick inside a rollup sum and "Infinity" can't raise. Parsing
        # per alias, not the first non-None raw value, keeps an unusable `time`
        # from hiding a valid `tape_time`; the common case (UW sends only `time`)
        # is one call.
        ts = None
        for key in _TIME_KEYS:
            ts = timestamps.parse_timestamp(payload.get(key))
            if ts is not None:
                break
        if ts is None:
            rate_limited_log.warning(
                scope="net_flow",
                kind="missing_time",
                message="net_flow missing or implausible time",
                # The raw values: a units flip would otherwise drop every tick
                # with nothing in the log to show why (as `missing_ticker` does).
                # `raw_`-prefixed: the JSON line has a `time` of its own.
                extra={
                    "ticker": ticker,
                    "sample": str(payload)[:200],
                    **{f"raw_{key}": payload.get(key) for key in _TIME_KEYS},
                },
            )
            state.handler(self.name).bad_stamps += 1
            return None

        net_call_prem = _to_decimal(payload.get("net_call_prem"))
        net_put_prem = _to_decimal(payload.get("net_put_prem"))
        # INTEGER NOT NULL: a volume that is not a number or does not fit comes
        # back None and rejects the row below.
        net_call_vol = numbers.to_int(payload.get("net_call_vol"), bits=32)
        net_put_vol = numbers.to_int(payload.get("net_put_vol"), bits=32)
        if (
            net_call_prem is None
            or net_put_prem is None
            or net_call_vol is None
            or net_put_vol is None
        ):
            # All four are required by the schema (NOT NULL). Reject the
            # whole row rather than silently writing partial data.
            rate_limited_log.warning(
                scope="net_flow",
                kind="missing_numeric_field",
                message="net_flow missing required numeric field",
                extra={
                    "ticker": ticker,
                    "ncp": str(net_call_prem),
                    "ncv": net_call_vol,
                    "npp": str(net_put_prem),
                    "npv": net_put_vol,
                    # A volume is None for a value the column cannot hold, so the
                    # raw ones ride along, cut like `sample`: they show a units change.
                    "raw_ncv": str(payload.get("net_call_vol"))[:200],
                    "raw_npv": str(payload.get("net_put_vol"))[:200],
                },
            )
            return None

        return (
            ticker,
            ts,
            net_call_prem,
            net_call_vol,
            net_put_prem,
            net_put_vol,
            payload,  # raw_payload — full original dict
        )

    async def _flush(self, rows: list[tuple]) -> int:
        written = await db.bulk_insert_ignore_conflict(
            table=_TABLE,
            columns=_COLUMNS,
            rows=rows,
            conflict_cols=_CONFLICT_COLS,
        )
        # Only after the insert has returned: a flush that raises never gets here.
        # A row ON CONFLICT skipped counts, since one is already in the table.
        newest = max((row[_TS_INDEX] for row in rows), default=None)
        if newest is not None:
            reached = min(newest, datetime.now(UTC))  # see flushed_through in __init__
            if self.flushed_through is None or reached > self.flushed_through:
                self.flushed_through = reached
        return written


# ----------------------------------------------------------------------
# Type coercion helpers — mirrors handlers/option_trades.py. Duplicated
# rather than imported to keep handlers self-contained; the helpers are
# trivial enough that the duplication beats a shared module both files
# would have to import. The exception is integer parsing, which is bounded
# to a column's type and so lives once, in utils/numbers.py.
# ----------------------------------------------------------------------


def _to_decimal(v: Any) -> Decimal | None:
    if v is None or v == "":
        return None
    try:
        return Decimal(str(v))
    except (InvalidOperation, ValueError):
        return None
