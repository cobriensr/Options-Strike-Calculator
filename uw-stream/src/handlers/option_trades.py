"""option_trades:<TICKER> channel handler.

Consumes the per-trade option tick stream from the
``option_trades:<TICKER>`` UW WS channel and writes to ``ws_option_trades``.
Acts as the input feed for the Lottery Finder cron's v4 trigger detector
(see docs/superpowers/specs/lottery-finder-2026-05-02.md, Phase 1.4).

One handler instance is shared across every ``option_trades:<TICKER>``
channel — the daemon registers the same handler in the channel→handler
map for each subscribed ticker so they all flow through one queue and
one batch flush. This keeps DB write contention down and lets the
batch-by-size threshold accumulate cross-ticker flow.

With WS_REDUNDANT_OPTION_TRADES on (the default) each of those channels is
also joined on a second, mirror socket (``Settings.channel_shards``), so every
trade arrives twice. ``enqueue`` drops the second copy by (trade id, canceled
flag) before the queue and counts it; see ``OptionTradesHandler.enqueue`` and
docs/superpowers/specs/uw-stream-redundant-trade-sockets-2026-11-13.md.

Field-name compatibility: UW's option_trades payload is mostly stable
but field naming has shifted historically between ``option_chain``,
``option_chain_id``, and ``option_symbol`` for the OCC string; between
``executed_at`` and ``tape_time`` for the timestamp; and between ``oi``
and ``open_interest`` for OI. We accept whichever spelling we see and
normalise on the way in. The raw payload is preserved verbatim in
``raw_payload`` so a wire-format change can always be re-derived.
"""

from __future__ import annotations

from functools import partial
from operator import itemgetter
from typing import Any
from uuid import UUID

import db
import memory_stats
from config import settings
from handlers.base import Handler
from logger_setup import rate_limited_log
from mirror_dedupe import MirrorDedupe
from state import state
from utils import numbers, occ_parser, timestamps, unusable

_TABLE = "ws_option_trades"
# The nullable NUMERIC and INTEGER columns: ``numbers.to_decimal`` / ``to_int``, plus an
# error to Sentry (once a minute, scope ``option_trades``) for a value that was sent and
# that no column can hold. See ``utils.unusable``.
_decimal = partial(unusable.nullable_decimal, "option_trades")
_int = partial(unusable.nullable_int, "option_trades")
# Must stay in sync with the ws_option_trades_trade_id_uq unique index in
# migration #109 in api/_lib/db-migrations.ts.
_CONFLICT_COLS = ["ws_trade_id"]

# Column order MUST match the tuple shape returned by `_transform`.
# `id` is BIGSERIAL and `received_at` defaults to NOW() in the DB; we
# omit them so they auto-populate.
_COLUMNS: list[str] = [
    "ws_trade_id",
    "ticker",
    "option_chain",
    "option_type",
    "strike",
    "expiry",
    "executed_at",
    "price",
    "size",
    "underlying_price",
    "side",
    "implied_volatility",
    "delta",
    "open_interest",
    "canceled",
    "raw_payload",
]

# The spellings UW has used for the trade's tape time, in the order they are
# tried: `_transform` stamps the row from the first one that parses.
_EXECUTED_AT_KEYS = ("executed_at", "tape_time", "timestamp")

# UW does NOT emit a top-level `side` field on the option_trades
# channel — the side classification is one of the entries inside the
# `tags` list (alongside an unrelated bullish/bearish/neutral tag).
# Map the tag → canonical side; anything we can't classify falls back
# to 'no_side' so we still record the print.
_TAG_TO_SIDE: dict[str, str] = {
    "ask_side": "ask",
    "bid_side": "bid",
    "mid_side": "mid",
}

# Redundant-socket dedupe (WS_REDUNDANT_OPTION_TRADES). Every per-ticker
# channel is joined on two sockets, so each trade arrives as two identical
# frames. ``enqueue`` keys each by (trade id, canceled flag) and drops the
# second copy through ``mirror_dedupe.MirrorDedupe``. At the open (~1,300
# trades/s) its two generations hold ~160k keys.
_TradeKey = tuple[str, bool]


class OptionTradesHandler(Handler):
    """option_trades:<TICKER> channels → ws_option_trades table.

    A single shared instance handles every per-ticker subscription so
    backpressure and batching apply across the universe rather than
    fragmenting into one queue per ticker.

    The Interval B/A subclasses inherit ``enqueue`` and so the dedupe below:
    they aggregate premium in memory, and a duplicate frame that got through
    would be counted twice.
    """

    # On 2026-11-12 the open's backlog filled the 50,000-row default queue and
    # evicted 24,585 trades: the one writer drained ~700-1,100 rows/s against
    # ~1,050/s arriving while Neon was slow. That morning needed ~75,000 rows of
    # room; 200,000 is ~5 minutes of backlog at the slow drain rate.
    queue_size = 200_000
    # Two flushes at once. ``_flush`` is one ``bulk_insert_ignore_conflict`` call
    # with no state shared between calls, and ON CONFLICT (ws_trade_id) DO NOTHING
    # lets two batches commit in either order. Neon used about half its compute
    # during that backlog, so a second connection can use the rest; the pool's
    # maximum of 10 leaves room for it. The Interval B/A subclasses set
    # ``queue_size = None`` (the Handler default) and ``flush_concurrency = 1``
    # (handlers/interval_ba.py).
    flush_concurrency = 2
    # Safe to flush a subset again: one sorted DO NOTHING insert, and the dedupe lives
    # in ``enqueue``. The Interval B/A subclasses set it to True themselves
    # (interval_ba.py), for reasons of their own.
    isolate_bad_rows = True
    # A held batch can run again: one sorted DO NOTHING insert, and sorted() leaves rows alone.
    # The Interval B/A subclasses set it back to False (interval_ba.py).
    hold_on_outage = True

    def __init__(self, name: str = "option_trades") -> None:
        # Channel name is descriptive — the daemon registers this same
        # instance for every option_trades:<TICKER> entry in the handler
        # table, so this name is what shows up in /metrics and Sentry
        # tags rather than any one ticker. Subclasses (e.g. the
        # SPXW-specific Interval B/A handler) override the name so
        # their dedicated queue shows up separately in /metrics.
        super().__init__(name=name)

        # Read once, like the base class's tuning: with the switch off no
        # second copy ever arrives, so nothing is keyed, counted or logged.
        self._dedupe = settings.ws_redundant_option_trades
        self._mirror = MirrorDedupe(self.name, "option_trades redundant-socket dedupe")
        # Size of the two generations, for the memory line and /metrics. Under the
        # handler's own name, so each Interval B/A subclass reports its own copy;
        # registering a name again replaces the callback. Not called here or per
        # frame: memory_stats reads it once a minute.
        memory_stats.register_gauge(f"{self.name}.dedupe_keys", self._mirror.key_count)

    async def enqueue(self, payload: dict) -> None:
        """Queue a payload unless it is the second copy of one already queued.

        The key is (``payload["id"]``, canceled flag), seen within the last
        60-120 s under steady traffic. Two copies of a trade are identical
        frames; keying on the canceled flag keeps a cancel sent under the same
        id visible, as it is without mirror sockets (the DB ignores it on
        ``ON CONFLICT (ws_trade_id)``). A payload without a usable id passes
        through unchanged, so ``_transform`` rejects and logs it as before.

        Known edge, not fixed: when the queue is full and the backpressure
        policy evicts the first copy after its key was recorded, the second
        copy is dropped as a duplicate and the trade is lost. That needs the
        overload the drop counters already report to Sentry.
        """
        if self._dedupe:
            trade_id = payload.get("id")
            if trade_id and isinstance(trade_id, str):
                key: _TradeKey = (trade_id, _canceled_flag(payload.get("canceled")))
                if self._mirror.is_duplicate(key):
                    return
        await super().enqueue(payload)

    def _transform(self, payload: dict) -> tuple | None:
        symbol = _first(payload, "option_chain", "option_chain_id", "option_symbol")
        if not isinstance(symbol, str):
            rate_limited_log.warning(
                scope="option_trades",
                kind="missing_occ_symbol",
                message="option_trades payload missing OCC symbol",
                extra={"sample": str(payload)[:200]},
            )
            return None

        # ws_trade_id (UW payload `id`) is the natural dedupe key —
        # NOT NULL UNIQUE in the table. Skip rows missing it rather
        # than risk a NULL violation downstream.
        ws_trade_id = _to_uuid(payload.get("id"))
        if ws_trade_id is None:
            rate_limited_log.warning(
                scope="option_trades",
                kind="missing_id",
                message="option_trades missing or malformed id",
                extra={"symbol": symbol, "raw_id": payload.get("id")},
            )
            return None

        try:
            parsed = occ_parser.parse(symbol)
        except ValueError as exc:
            rate_limited_log.warning(
                scope="option_trades",
                kind="occ_parse_failed",
                message="option_trades OCC parse failed",
                extra={"symbol": symbol, "err": str(exc)},
            )
            return None

        ticker = _first(payload, "underlying_symbol", "ticker", "symbol") or parsed.root

        # WS gives ms-epoch ints. Tape-time names vary across UW endpoints, so
        # each common spelling is parsed in turn and the first that parses wins.
        # The shared parser returns None for anything outside
        # [2000-01-01, now + 5 min] and for non-finite values, never raising. A
        # 0 or negative stamp would otherwise land as a 1970 row, and a far-future
        # one as a row no cleanup (`executed_at < cutoff`) ever deletes, which the
        # detectors that read this table with no upper time bound would keep
        # seeing. Parsing per alias, not the first non-None raw value, keeps an
        # unusable `executed_at` from hiding a valid `tape_time`; the common case
        # (UW sends only `executed_at`) is one call.
        executed_at = None
        for key in _EXECUTED_AT_KEYS:
            executed_at = timestamps.parse_timestamp(payload.get(key))
            if executed_at is not None:
                break
        if executed_at is None:
            rate_limited_log.warning(
                scope="option_trades",
                kind="missing_executed_at",
                message="option_trades missing or implausible executed_at / tape_time",
                # The raw values: a units flip would otherwise drop every trade
                # with nothing in the log to show why (as `missing_id` does).
                extra={"symbol": symbol, **{key: payload.get(key) for key in _EXECUTED_AT_KEYS}},
            )
            state.handler(self.name).bad_stamps += 1
            return None

        # ws_option_trades.price is NUMERIC(12, 4) NOT NULL: a price that is not a
        # number, is NaN or does not fit comes back None and is rejected below.
        raw_price = payload.get("price")
        price = numbers.to_decimal(raw_price, precision=12, scale=4)
        # ws_option_trades.size is INTEGER NOT NULL, likewise.
        raw_size = payload.get("size")
        size = numbers.to_int(raw_size, bits=32)
        if price is None or price <= 0 or size is None or size <= 0:
            # `price` and `size` are None for a value the column cannot hold, so the
            # raw ones ride along, cut like `sample`: they are what shows a units
            # change.
            extra = {
                "symbol": symbol,
                "price": str(price),
                "size": size,
                "raw_price": str(raw_price)[:200],
                "raw_size": str(raw_size)[:200],
            }
            # A value that was sent and no column can hold (not a number, NaN, infinite,
            # too wide) is an error, so it reaches Sentry once a minute. An absent or
            # non-positive one is the old warning: the v4 detector filters those out
            # anyway (`price > 0` upstream), so they are rejected at ingest to keep
            # table noise down.
            if (price is None and unusable.was_sent(raw_price)) or (
                size is None and unusable.was_sent(raw_size)
            ):
                rate_limited_log.error(
                    scope="option_trades",
                    kind="unusable_price_or_size",
                    message="option_trades price/size no column can hold",
                    extra=extra,
                )
            else:
                rate_limited_log.warning(
                    scope="option_trades",
                    kind="non_positive_price_or_size",
                    message="option_trades non-positive price/size",
                    extra=extra,
                )
            return None

        side = _derive_side(payload.get("tags"))

        return (
            ws_trade_id,
            ticker,
            symbol,
            parsed.option_type,
            parsed.strike,
            parsed.expiry,
            executed_at,
            price,
            size,
            # The next three are NUMERIC and nullable (12, 4; 10, 6; 10, 6): a value
            # that does not fit is written as NULL, and reported once a minute when it
            # was sent (``utils.unusable``).
            _decimal("underlying_price", payload.get("underlying_price"), precision=12, scale=4),
            side,
            _decimal(
                "implied_volatility",
                _first(payload, "implied_volatility", "iv"),
                precision=10,
                scale=6,
            ),
            _decimal("delta", payload.get("delta"), precision=10, scale=6),
            # INTEGER, nullable: likewise.
            _int("open_interest", _first(payload, "open_interest", "oi"), bits=32),
            _to_bool(payload.get("canceled")) or False,
            payload,  # raw_payload — full original dict
        )

    async def _flush(self, rows: list[tuple]) -> int:
        # Insert in ws_trade_id order. Two flushes run at once (flush_concurrency),
        # each one transaction that holds its unique-index entries until it
        # commits, and a trade and its cancel share an id. In arrival order two
        # transactions that both hold two such ids could take them in opposite
        # order: an AB-BA deadlock, which Postgres reports as 40P01 and db.py does
        # not retry, so it would lose the whole batch. One order for every
        # transaction rules that out (the same fix as in gex_strike_expiry.py).
        #
        # sorted(), never rows.sort(): the caller's list stays as it was (drain()
        # and Interval B/A, which passes its own list through super()._flush, still
        # refer to it). Stable, so a trade stays ahead of its same-id cancel. The
        # key is the UUID (row[0]), which orders like Postgres's uuid type; with
        # no key a tie would compare the rest of the tuple, raw_payload dicts included.
        return await db.bulk_insert_ignore_conflict(
            table=_TABLE,
            columns=_COLUMNS,
            rows=sorted(rows, key=itemgetter(0)),
            conflict_cols=_CONFLICT_COLS,
        )


# ----------------------------------------------------------------------
# Type coercion helpers — mirrors handlers/flow_alerts.py. Duplicated
# here rather than imported to keep each handler self-contained; the
# helpers are short and trivial enough that the duplication beats a
# shared module that both files would have to import. The exception is
# number parsing, which is bounded to a column's type and so lives once,
# in utils/numbers.py.
# ----------------------------------------------------------------------


def _first(payload: dict, *keys: str) -> Any:
    """Return the first non-None value among the given keys."""
    for k in keys:
        v = payload.get(k)
        if v is not None:
            return v
    return None


def _canceled_flag(raw: Any) -> bool:
    """The ``canceled`` value as ``_transform`` stores it (absent / unreadable → False).

    The usual wire values, absent and JSON false, skip the ``_to_bool`` call:
    this runs on every frame.
    """
    if raw is None or raw is False:
        return False
    return _to_bool(raw) or False


def _derive_side(tags: Any) -> str:
    """Pull the canonical side from UW's `tags` list.

    UW encodes side as one of `ask_side` / `bid_side` / `mid_side`
    inside the per-print `tags` array (e.g. `['bid_side', 'bearish']`).
    Returns 'no_side' when no recognised tag is present rather than
    rejecting the row — the CHECK constraint accepts 'no_side', and a
    print missing a side classification is still useful tape data.
    """
    if not isinstance(tags, list):
        return "no_side"
    for tag in tags:
        if isinstance(tag, str) and tag in _TAG_TO_SIDE:
            return _TAG_TO_SIDE[tag]
    return "no_side"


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
    if v is None or v == "":
        return None
    if isinstance(v, UUID):
        return v
    try:
        return UUID(str(v))
    except (ValueError, AttributeError, TypeError):
        return None
