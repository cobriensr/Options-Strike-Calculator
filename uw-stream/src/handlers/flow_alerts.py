"""flow-alerts channel handler.

Maps each WS payload onto a row of the ``ws_flow_alerts`` table. Heavy
fields (raw_payload, JSON arrays) are passed through; OCC symbol parts
are parsed; numeric fields are cast through Decimal so we never compare
or sum the JSON-string forms UW emits for some numbers.

Reference payload (from the unusual-whales-websocket skill):

    {"rule_id": "...", "rule_name": "RepeatedHitsDescendingFill",
     "ticker": "DIA", "option_chain": "DIA241018C00415000",
     "underlying_price": 415.981, ...}

Side-channel work this handler does NOT do (and shouldn't):
- Computing ``dte_at_alert``, ``moneyness``, ``minute_of_day``, etc.
  Those live in the ``ws_flow_alerts_enriched`` view so the math stays
  re-runnable against historic rows.
"""

from __future__ import annotations

from datetime import UTC, datetime
from functools import partial
from typing import Any
from uuid import UUID

import db
from handlers.base import Handler
from logger_setup import rate_limited_log
from state import state
from utils import occ_parser, ticker_classify, timestamps, unusable

_TABLE = "ws_flow_alerts"
# The nullable NUMERIC and INTEGER columns: ``numbers.to_decimal`` / ``to_int``, plus an
# error to Sentry (once a minute, scope ``flow-alerts``) for a value that was sent and
# that no column can hold. See ``utils.unusable``.
_decimal = partial(unusable.nullable_decimal, "flow-alerts")
_int = partial(unusable.nullable_int, "flow-alerts")
# Must stay in sync with the unique index in
# uw-stream/sql/001_ws_flow_alerts.sql — UW's per-alert `id` UUID.
_CONFLICT_COLS = ["ws_alert_id"]

# Column order MUST match the tuple shape returned by `_transform`.
# `id` is BIGSERIAL and `received_at` defaults to NOW() at the DB; we
# omit them from the INSERT entirely so they auto-populate.
_COLUMNS: list[str] = [
    "ws_alert_id",
    "rule_id",
    "rule_name",
    "ticker",
    "option_chain",
    "issue_type",
    "expiry",
    "strike",
    "option_type",
    "created_at",
    "start_time",
    "end_time",
    "price",
    "underlying_price",
    "bid",
    "ask",
    "volume",
    "total_size",
    "total_premium",
    "total_ask_side_prem",
    "total_bid_side_prem",
    "open_interest",
    "volume_oi_ratio",
    "trade_count",
    "expiry_count",
    "ask_vol",
    "bid_vol",
    "no_side_vol",
    "mid_vol",
    "multi_vol",
    "stock_multi_vol",
    "has_multileg",
    "has_sweep",
    "has_floor",
    "has_singleleg",
    "all_opening_trades",
    "upstream_condition_details",
    "exchanges",
    "trade_ids",
    "url",
    "raw_payload",
]


class FlowAlertsHandler(Handler):
    """flow-alerts channel → ws_flow_alerts table."""

    name = "flow-alerts"
    # Safe to flush a subset again: one DO NOTHING insert, no side effects.
    isolate_bad_rows = True
    # A held batch can run again: a DO NOTHING insert; last_written_at moves only on success.
    hold_on_outage = True

    def __init__(self) -> None:
        super().__init__(name="flow-alerts")
        # The wall-clock time of the last flush that finished: the flow-alerts channel's
        # clock for the rollups' ``flow_alerts_silent`` alarm. One value, rows of every
        # ticker count. It moves only after the insert returns, so a flush that raises
        # leaves it where it was, and a flush whose rows were all duplicates (ON CONFLICT
        # skipped them) counts: the channel delivered them. No flush is ever empty
        # (``Handler`` flushes only a non-empty batch). None until the first flush, and
        # again after a restart: the alarm starts its own clock at the process start.
        self.last_written_at: datetime | None = None

    def _transform(self, payload: dict) -> tuple | None:
        symbol = payload.get("option_chain")
        if not isinstance(symbol, str):
            rate_limited_log.warning(
                scope="flow-alerts",
                kind="missing_option_chain",
                message="flow-alerts payload missing option_chain",
                extra={"sample": str(payload)[:200]},
            )
            return None

        # ws_alert_id (UW payload `id`) is the natural dedupe key —
        # NOT NULL UNIQUE in the table. Skip rows missing it.
        ws_alert_id = _to_uuid(payload.get("id"))
        if ws_alert_id is None:
            rate_limited_log.warning(
                scope="flow-alerts",
                kind="missing_id",
                message="flow-alerts missing or malformed id",
                extra={"symbol": symbol, "raw_id": payload.get("id")},
            )
            return None

        try:
            parsed = occ_parser.parse(symbol)
        except ValueError as exc:
            rate_limited_log.warning(
                scope="flow-alerts",
                kind="occ_parse_failed",
                message="flow-alerts OCC parse failed",
                extra={"symbol": symbol, "err": str(exc)},
            )
            return None

        ticker = payload.get("ticker") or parsed.root
        issue_type = ticker_classify.classify(ticker)

        # Timing — WS gives ms-epoch ints. Default `created_at` to
        # `executed_at`; UW REST historically used a separate `created_at`
        # field but the WS payload only carries `executed_at`. Either way
        # we store one canonical UTC timestamp.
        #
        # Every epoch goes through the shared parser, which returns None for
        # anything outside [2000-01-01, now + 5 min] and for non-finite values.
        # A 0 or negative `executed_at` would otherwise land as a 1970 row that
        # no reader's window ever includes. When `executed_at` is unusable the
        # alert's `end_time` stands in (UW documents `executed_at` as "Same as
        # `end_time`", kept for backwards compatibility, so the fallback is the
        # same instant, not a guess); with neither, the row is dropped.
        created_at = timestamps.parse_timestamp(
            payload.get("executed_at")
        ) or timestamps.parse_timestamp(payload.get("end_time"))
        if created_at is None:
            rate_limited_log.warning(
                scope="flow-alerts",
                kind="missing_executed_at",
                message="flow-alerts missing or implausible executed_at",
                # The raw values: a units flip would otherwise drop every alert
                # with nothing in the log to show why (as `missing_id` does).
                extra={
                    "symbol": symbol,
                    "executed_at": payload.get("executed_at"),
                    "end_time": payload.get("end_time"),
                },
            )
            state.handler(self.name).bad_stamps += 1
            return None

        return (
            ws_alert_id,
            _to_uuid(payload.get("rule_id")),
            payload.get("rule_name"),
            ticker,
            symbol,
            issue_type,
            parsed.expiry,
            parsed.strike,
            parsed.option_type,
            created_at,
            timestamps.parse_timestamp(payload.get("start_time")),
            timestamps.parse_timestamp(payload.get("end_time")),
            # Every price, premium and ratio column below is NUMERIC and nullable, and so
            # is each of the eleven INTEGER count columns: a value that does not fit is
            # written as NULL, and none rejects the alert. One that was sent is reported
            # once a minute (``utils.unusable``).
            _decimal("price", payload.get("price"), precision=12, scale=4),
            _decimal("underlying_price", payload.get("underlying_price"), precision=12, scale=4),
            _decimal("bid", payload.get("bid"), precision=12, scale=4),
            _decimal("ask", payload.get("ask"), precision=12, scale=4),
            _int("volume", payload.get("volume"), bits=32),
            _int("total_size", payload.get("total_size"), bits=32),
            _decimal("total_premium", payload.get("total_premium"), precision=18, scale=2),
            _decimal(
                "total_ask_side_prem", payload.get("total_ask_side_prem"), precision=18, scale=2
            ),
            _decimal(
                "total_bid_side_prem", payload.get("total_bid_side_prem"), precision=18, scale=2
            ),
            _int("open_interest", payload.get("open_interest"), bits=32),
            _decimal("volume_oi_ratio", payload.get("volume_oi_ratio"), precision=10, scale=4),
            _int("trade_count", payload.get("trade_count"), bits=32),
            _int("expiry_count", payload.get("expiry_count"), bits=32),
            _int("ask_vol", payload.get("ask_vol"), bits=32),
            _int("bid_vol", payload.get("bid_vol"), bits=32),
            _int("no_side_vol", payload.get("no_side_vol"), bits=32),
            _int("mid_vol", payload.get("mid_vol"), bits=32),
            _int("multi_vol", payload.get("multi_vol"), bits=32),
            _int("stock_multi_vol", payload.get("stock_multi_vol"), bits=32),
            _to_bool(payload.get("has_multileg")),
            _to_bool(payload.get("has_sweep")),
            _to_bool(payload.get("has_floor")),
            _to_bool(payload.get("has_singleleg")),
            _to_bool(payload.get("all_opening_trades")),
            payload.get("upstream_condition_details"),
            payload.get("exchanges"),
            payload.get("trade_ids"),
            payload.get("url"),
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
        self.last_written_at = datetime.now(UTC)
        return written


# ----------------------------------------------------------------------
# Type coercion helpers. Everything below is defensive — UW can deliver
# a numeric field as int, float, or string of a number depending on
# which channel and which version of the wire format we're talking to.
# Returning None preserves "no value" semantics in Postgres. Integers and
# decimals go through utils/numbers.py, bounded to the column's type.
# ----------------------------------------------------------------------


def _to_bool(v: Any) -> bool | None:
    if v is None:
        return None
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        lo = v.strip().lower()
        if lo in ("true", "t", "1", "yes"):
            return True
        if lo in ("false", "f", "0", "no"):
            return False
    if isinstance(v, (int, float)):
        return bool(v)
    return None


def _to_uuid(v: Any) -> UUID | None:
    """Parse a UUID, returning None on missing or malformed input.

    UW's WS payload normally emits well-formed UUIDs but a defensive
    parser keeps a single bad alert from poisoning the entire batch
    when asyncpg's ON CONFLICT path runs.
    """
    if v is None or v == "":
        return None
    if isinstance(v, UUID):
        return v
    try:
        return UUID(str(v))
    except (ValueError, AttributeError, TypeError):
        return None
