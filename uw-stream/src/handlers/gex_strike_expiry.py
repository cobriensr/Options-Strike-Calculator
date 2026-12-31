"""gex_strike_expiry:<TICKER> channel handler.

Maps each WS payload onto a row of the ``ws_gex_strike_expiry`` table.
This is the data source for the Strike Battle Map panel — see
docs/superpowers/specs/strike-battle-map-2026-05-03.md.

UW restates aggregated GEX intraday as late prints / cancellations
resolve (same root cause as the vega_flow_etf restatement we hit on
2026-05-01), so this handler UPSERTs on (ticker, expiry, strike,
ts_minute) — last write wins per minute. The natural tick rate of the
underlying channel is sub-second; truncating to minute keeps row volume
bounded while preserving enough resolution for the panel and any
subsequent analysis.

Reference payload (per the unusual-whales-websocket skill):

    {"ticker": "SPY", "expiry": "2025-01-24", "timestamp": 1726670426000,
     "strike": "290", "price": "562.96",
     "call_gamma_oi": "174792.59", "put_gamma_oi": "-1172037.66",
     "call_charm_oi": "85658181.72", "put_charm_oi": "-315259003.37",
     "call_vanna_oi": "-6103.51", "put_vanna_oi": "1337727.64",
     ...vol and ask/bid_vol fields per greek...}

One handler instance is shared across every ``gex_strike_expiry:<TICKER>``
subscription so backpressure and batching apply across the universe
(SPY + QQQ today, room for IWM / XLK / etc later).
"""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from time import monotonic
from typing import Any
from zoneinfo import ZoneInfo

import db
from handlers.base import Handler
from logger_setup import rate_limited_log
from state import state
from utils import timestamps, unusable

_ET = ZoneInfo("America/New_York")

# ``enqueue`` re-reads today's ET date at most this often (monotonic seconds),
# so the per-frame check is a string compare, not a timezone conversion.
_TODAY_REFRESH_S = 1.0


def _today_et() -> date:
    """Current ET trading date. Anchored to America/New_York so the
    daemon's UTC clock doesn't admit "tomorrow's" 0DTE rows between
    19:00 ET (00:00 UTC) and midnight ET.
    """
    return datetime.now(tz=_ET).date()


_TABLE = "ws_gex_strike_expiry"
# Must stay in sync with migration #111 in api/_lib/db-migrations.ts.
_CONFLICT_COLS = ["ticker", "expiry", "strike", "ts_minute"]

# Column order MUST match the tuple shape returned by `_transform`.
# `id` is BIGSERIAL and `received_at` defaults to NOW() in the DB; we
# omit them so they auto-populate.
_COLUMNS: list[str] = [
    "ticker",
    "expiry",
    "strike",
    "ts_minute",
    "price",
    "call_gamma_oi",
    "put_gamma_oi",
    "call_charm_oi",
    "put_charm_oi",
    "call_vanna_oi",
    "put_vanna_oi",
    "call_gamma_vol",
    "put_gamma_vol",
    "call_charm_vol",
    "put_charm_vol",
    "call_vanna_vol",
    "put_vanna_vol",
    "call_gamma_ask_vol",
    "call_gamma_bid_vol",
    "put_gamma_ask_vol",
    "put_gamma_bid_vol",
    "call_charm_ask_vol",
    "call_charm_bid_vol",
    "put_charm_ask_vol",
    "put_charm_bid_vol",
    "call_vanna_ask_vol",
    "call_vanna_bid_vol",
    "put_vanna_ask_vol",
    "put_vanna_bid_vol",
    "raw_payload",
]

# The columns the rows watch's empty-column check judges (``Handler.watched_columns``): ``price``
# and the 24 Greeks, each with its place in the tuple ``_transform`` returns, which is its place
# in ``_COLUMNS``. None of the 25 was NULL on any row of 12-24, a half day (1,248,678 rows).
# test_gex_strike_expiry.py pins the list: a column added or dropped between ``price`` and
# ``raw_payload`` fails it, so the watch never takes on a column nobody measured.
# The column clocks read the rows before ``_flush``'s per-key dedupe (``_safe_flush``,
# ``_hold_batch`` and ``_flush_split`` pass them that way), so a superseded row's value moves a
# clock even if the table kept a NULL for that key. That is harmless for the every-row check,
# which is about a column empty on every row.
_WATCHED_COLUMNS: tuple[tuple[str, int], ...] = tuple(
    (name, _COLUMNS.index(name))
    for name in _COLUMNS[_COLUMNS.index("price") : _COLUMNS.index("raw_payload")]
)


class GexStrikeExpiryHandler(Handler):
    """gex_strike_expiry:<TICKER> channels → ws_gex_strike_expiry table.

    A single shared instance handles every per-ticker subscription so
    backpressure and batching span the whole universe rather than
    fragmenting per ticker.
    """

    # Safe to flush a subset again: it dedupes inside the call, then upserts with the
    # last write winning, so halves in order give the same rows as one batch.
    isolate_bad_rows = True
    # A held batch can run again: it dedupes into a new list, then a last-write-wins upsert.
    hold_on_outage = True
    watched_columns = _WATCHED_COLUMNS

    def __init__(self) -> None:
        super().__init__(name="gex_strike_expiry")
        # Today's ET date and its ISO string, refreshed by ``enqueue`` once the
        # monotonic clock passes ``_today_refresh_at`` (-inf: not read yet).
        self._today: date | None = None
        self._today_iso = ""
        self._today_refresh_at = float("-inf")

    async def enqueue(self, payload: dict) -> None:
        """Queue a payload unless its expiry is a date other than today's.

        UW pushes every active expiry on ``gex_strike_expiry:<TICKER>``, about
        85% of them not today's, and ``_transform`` rejects those only after
        they come off the queue. A burst of them filled the 50,000-slot queue
        and evicted today's frames (``drop_count``), so they are discarded here
        and counted in ``filtered`` instead, which is not backpressure.

        An expiry that is today's (as ISO text, or another ISO spelling),
        missing or unparseable is queued, so ``_transform`` rejects and logs
        the bad ones exactly as before. Today's date is cached for
        ``_TODAY_REFRESH_S``; ``_transform`` keeps its own check against the
        live date, which catches a frame queued just before ET midnight and
        dequeued just after.
        """
        raw = payload.get("expiry")
        now = monotonic()
        if now >= self._today_refresh_at:
            self._today = _today_et()
            self._today_iso = self._today.isoformat()
            self._today_refresh_at = now + _TODAY_REFRESH_S
        if raw != self._today_iso:
            expiry = _to_date(raw)
            if expiry is not None and expiry != self._today:
                state.handler(self.name).filtered += 1
                return
        await super().enqueue(payload)

    def _transform(self, payload: dict) -> tuple | None:
        ticker = payload.get("ticker")
        if not isinstance(ticker, str) or not ticker:
            rate_limited_log.warning(
                scope="gex_strike_expiry",
                kind="missing_ticker",
                message="gex_strike_expiry payload missing ticker",
                extra={"sample": str(payload)[:200]},
            )
            return None

        expiry = _to_date(payload.get("expiry"))
        if expiry is None:
            rate_limited_log.warning(
                scope="gex_strike_expiry",
                kind="missing_expiry",
                message="gex_strike_expiry missing or unparseable expiry",
                extra={"ticker": ticker, "raw_expiry": payload.get("expiry")},
            )
            return None

        # 0DTE-only ingest: the two readers of ws_gex_strike_expiry
        # (Greek Heatmap, Strike Battle Map) both consume today's
        # expiry only. UW pushes every active expiry on the
        # `gex_strike_expiry:<TICKER>` channel, so without a filter
        # we accumulate weekly/monthly expiries from days before they
        # become 0DTE — that's the bloat that drove the May 2026
        # retention spec
        # (docs/superpowers/specs/greek-heatmap-ws-retention-2026-05-15.md).
        # `enqueue` filters first, before the queue. This check is the
        # backstop for a frame queued just before ET midnight whose expiry
        # was today's then and is not now. A later edit keeps both.
        if expiry != _today_et():
            rate_limited_log.warning(
                scope="gex_strike_expiry",
                kind="expiry_not_today",
                message="gex_strike_expiry rejecting non-0DTE expiry",
                extra={"ticker": ticker, "expiry": expiry.isoformat()},
            )
            return None

        # ``Decimal`` parses "NaN", "sNaN" and "Infinity", and ``_flush`` sorts
        # and hashes on the strike: a NaN raises InvalidOperation in the sort and
        # an sNaN raises TypeError in the dedupe dict, so one such frame costs the
        # whole batch. ``_to_decimal`` returns None for anything that is not finite
        # (a NaN of either kind, an infinity), before anything compares or hashes
        # it, so a None strike rejects the frame. A strike UW sent that is unusable
        # is an error, so it reaches Sentry once a minute, with the raw value cut to
        # 200 characters like every other unusable-value report; a missing or empty
        # one stays the warning.
        raw_strike = payload.get("strike")
        strike = _to_decimal(raw_strike)
        if strike is None:
            if unusable.was_sent(raw_strike):
                rate_limited_log.error(
                    scope="gex_strike_expiry",
                    kind="unusable_numeric_field",
                    message="gex_strike_expiry strike no column can hold",
                    extra={"ticker": ticker, "raw_strike": str(raw_strike)[:200]},
                )
            else:
                rate_limited_log.warning(
                    scope="gex_strike_expiry",
                    kind="missing_strike",
                    message="gex_strike_expiry missing strike",
                    extra={"ticker": ticker, "raw_strike": raw_strike},
                )
            return None

        ts_minute = _ms_epoch_to_minute(payload.get("timestamp"))
        if ts_minute is None:
            rate_limited_log.warning(
                scope="gex_strike_expiry",
                kind="missing_timestamp",
                message="gex_strike_expiry missing or implausible timestamp",
                extra={"ticker": ticker, "raw_ts": payload.get("timestamp")},
            )
            state.handler(self.name).bad_stamps += 1
            return None

        return (
            ticker,
            expiry,
            strike,
            ts_minute,
            # Price and the 24 Greeks are unconstrained NUMERIC and nullable: a value
            # UW sent that is not usable (NaN, an infinity, or text that is not a
            # number) is written as NULL and reported once a minute (``_decimal``).
            _decimal(payload, "price"),
            _decimal(payload, "call_gamma_oi"),
            _decimal(payload, "put_gamma_oi"),
            _decimal(payload, "call_charm_oi"),
            _decimal(payload, "put_charm_oi"),
            _decimal(payload, "call_vanna_oi"),
            _decimal(payload, "put_vanna_oi"),
            _decimal(payload, "call_gamma_vol"),
            _decimal(payload, "put_gamma_vol"),
            _decimal(payload, "call_charm_vol"),
            _decimal(payload, "put_charm_vol"),
            _decimal(payload, "call_vanna_vol"),
            _decimal(payload, "put_vanna_vol"),
            _decimal(payload, "call_gamma_ask_vol"),
            _decimal(payload, "call_gamma_bid_vol"),
            _decimal(payload, "put_gamma_ask_vol"),
            _decimal(payload, "put_gamma_bid_vol"),
            _decimal(payload, "call_charm_ask_vol"),
            _decimal(payload, "call_charm_bid_vol"),
            _decimal(payload, "put_charm_ask_vol"),
            _decimal(payload, "put_charm_bid_vol"),
            _decimal(payload, "call_vanna_ask_vol"),
            _decimal(payload, "call_vanna_bid_vol"),
            _decimal(payload, "put_vanna_ask_vol"),
            _decimal(payload, "put_vanna_bid_vol"),
            payload,  # raw_payload — forward-compat against schema additions
        )

    async def _flush(self, rows: list[tuple]) -> int:
        # Deduplicate by conflict key BEFORE insert. UW pushes sub-second
        # updates within a single minute for the same (ticker, expiry,
        # strike), and the ts_minute truncation in `_transform` collapses
        # them onto the same row. Without this dedupe a batch of 500 can
        # contain multiple rows with the same (ticker, expiry, strike,
        # ts_minute) conflict key, and `ON CONFLICT DO UPDATE` then
        # throws "command cannot affect row a second time" because
        # Postgres refuses to apply the same row's UPDATE twice within a
        # single statement (Sentry issues 2C / 4K, 26+ events since
        # 2026-04-19). The handler's contract is already "last write
        # wins per minute," so keeping the LAST occurrence of each
        # conflict key here matches the existing semantics — we just
        # collapse intra-batch duplicates that the per-statement
        # constraint forbids.
        #
        # `dict[key] = row` overwrites on repeat assignment, so
        # iterating in arrival order naturally keeps the last write.
        dedup: dict[tuple, tuple] = {}
        for row in rows:
            dedup[(row[0], row[1], row[2], row[3])] = row
        deduped = list(dedup.values())

        # UPSERT: UW restates per-minute GEX as the trade tape settles,
        # so existing rows for the same (ticker, expiry, strike, minute)
        # must be overwritten with the latest values, not skipped.
        #
        # Sort rows by the conflict key BEFORE insert. The rows go in, and
        # take their row locks, in the order ``ORDER BY u.uw_unnest_ord``
        # keeps, which is the order the handler hands them over. So two
        # multi-row upserts that touch overlapping keys in different orders
        # can deadlock (AB-BA). That happened between this handler and the
        # REST cron that used to write the same table on overlapping
        # minutes: `NeonDbError: deadlock detected` (Sentry issue 4G) on the
        # cron and `asyncpg.protocol.bind_execute_many`
        # DeadlockDetectedError (issue 4M) on this side. The cron was
        # retired on 2026-12-16 and this handler is now the only
        # multi-row writer of the table. The manual backfill script
        # (scripts/backfill-gex-strike-expiry.mjs) upserts one row per
        # statement, so it holds one row lock at a time and cannot form a
        # cycle. So the sort no longer guards a live conflict. It stays as
        # the lock-order contract for the next writer that batches rows
        # for this table: it costs one sort of at most one batch, and the
        # tests pin it.
        #
        # `strike` is a Decimal, which sorts numerically, so the order is
        # (ticker, expiry, numeric strike, minute). INVARIANT: any other
        # multi-row writer to this table sorts by the same key.
        #
        # WS arrival order (the original `rows` ordering) carries no
        # data semantics — UPSERT is "last write wins per (ticker,
        # expiry, strike, minute)" — so re-ordering before flush is
        # safe.
        deduped.sort(key=lambda r: (r[0], r[1], r[2], r[3]))
        return await db.bulk_upsert_replace(
            table=_TABLE,
            columns=_COLUMNS,
            rows=deduped,
            conflict_cols=_CONFLICT_COLS,
        )


# ----------------------------------------------------------------------
# Type coercion helpers. This handler parses for itself and does not use
# ``utils.numbers.to_decimal``, which bounds a value to a column's precision and scale:
# price and the 24 Greeks are unconstrained NUMERIC, so they have none to give it.
# The parser refuses NaN and infinity, since a NaN is not stored and a strike that is
# not finite breaks the flush's sort and dedupe.
# ----------------------------------------------------------------------


def _to_decimal(v: Any) -> Decimal | None:
    """Parse a UW JSON-stringy numeric. ``""``, missing, unparseable and NaN → None.

    UW emits Greek values as strings; the gex channel family also emits
    occasional ``""`` on fields that aren't computable for the bar
    (per the unusual-whales-websocket skill). Treat those as NULL rather
    than 0 so downstream queries can distinguish "absent" from "exactly
    zero exposure."

    A NaN (quiet or signalling) and an infinity are not stored (owner decisions of
    2026-12-18, open question 6 of the spec), though price and the Greeks are
    unconstrained NUMERIC and would take either. They are refused here, before
    anything compares or hashes the value: an sNaN raises on both. What this returns
    is finite, so the strike, which is the conflict key the flush sorts and hashes,
    needs no second check.
    """
    if v is None or v == "":
        return None
    try:
        number = Decimal(str(v))
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() else None


def _decimal(payload: dict, column: str) -> Decimal | None:
    """``_to_decimal`` of ``payload[column]`` for a nullable column.

    A value UW sent that parses to None (NaN, an infinity, or text that is not a number)
    is written as NULL and reported through ``utils.unusable``, at most once a minute.
    ``""`` and a missing key are None and send nothing. A number costs the parse and one
    None check.
    """
    raw = payload.get(column)
    value = _to_decimal(raw)
    if value is None and unusable.was_sent(raw):
        unusable.report_nulled("gex_strike_expiry", column, raw)
    return value


def _to_date(v: Any) -> date | None:
    """UW emits ``expiry`` as an ISO date string (YYYY-MM-DD)."""
    if not isinstance(v, str) or not v:
        return None
    try:
        return date.fromisoformat(v)
    except ValueError:
        return None


def _ms_epoch_to_minute(v: Any) -> datetime | None:
    """Convert a millisecond-epoch timestamp, or an offset-aware ISO-8601 string,
    to a minute-truncated UTC dt.

    UW's gex_strike_expiry channel pushes sub-second updates; truncating
    to whole minutes is what makes the (ticker, expiry, strike, ts_minute)
    UPSERT key meaningful — every push within the same minute collapses
    onto the same row, so the table stores the *latest* value for each
    minute rather than every micro-update.

    The stamp goes through the shared parser first, which returns None for
    anything outside [2000-01-01, now + 5 min] and for non-finite values, never
    raising. One far-future ``ts_minute`` would otherwise anchor the live read
    (``MAX(ts_minute)`` in api/_lib/db-gex-strike-expiry.ts) in the future, so
    its ``ws_series`` would hold only the bogus rows and the REST fallback, which
    runs only when ``ws_series`` is empty, would stay off for the rest of the day.
    A decimal or exponent string ("1777663530000.5", "1e3") is neither an integer
    millisecond count nor ISO-8601, so it is rejected.
    """
    parsed = timestamps.parse_timestamp(v)
    if parsed is None:
        return None
    return parsed.replace(second=0, microsecond=0)
