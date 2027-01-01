"""net_flow:<TICKER> channel handler.

Consumes per-tick net call/put premium + volume aggregates from the
``net_flow:<TICKER>`` UW WS channel and writes to
``ws_net_flow_per_ticker``. Input feed for the Lottery Net Flow
per-fire panel — see docs/superpowers/specs/lottery-net-flow-2026-05-03.md.

A single shared handler instance services every per-ticker
subscription so backpressure + batching apply across the universe
rather than fragmenting into one queue per ticker. Mirrors the
OptionTradesHandler shape — see option_trades.py for rationale —
except for the flush.

UW can send two different ticks with the same (ticker, millisecond).
``_flush`` keeps both: the second is stored at the next free
microsecond of that millisecond, and only an exact repeat (same
ticker, millisecond and four amounts, as the columns store them) is
dropped. A flush with no clash costs one insert. When a row was
skipped or shares its millisecond, the flush also reads those
milliseconds and inserts again. See
docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md.

With ``WS_REDUNDANT_NET_FLOW`` ``shadow`` or ``live`` the channels of SPX,
SPXW, SPY and QQQ are joined on a trade mirror socket too
(``Settings.channel_shards``). In ``live`` ``enqueue`` drops the second copy of
a tick before the queue. In ``shadow`` the mirror's frames go to
``run_shadow``, which only compares them with the primary's and writes none.
Either way each ``mirror_dedupe`` log interval is checked. One that can be
judged (``_is_judged``) and has 1% or more of its keys from one socket only
sends a Sentry event, and no further one goes out until a judged interval is
under 1%. See
docs/superpowers/specs/2026-12-29-net-flow-mirror-socket-design.md.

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

import asyncio
from datetime import UTC, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from zoneinfo import ZoneInfo

import orjson

import db
import memory_stats
import mirror_dedupe
import socket_stats
from config import settings
from handlers.base import Handler
from logger_setup import rate_limited_log
from market_calendar import session_bounds
from sentry_setup import capture_message
from state import state
from utils import numbers, timestamps, unusable
from utils.ws_frames import is_join_ack

_TABLE = "ws_net_flow_per_ticker"
# The dedupe key. UW can send two different ticks in one (ticker, millisecond), so
# ``_flush`` gives the second its own ``ts``, k µs later, and drops only an exact repeat
# (docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md).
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
# `_tick_time` takes the first one that parses.
_TIME_KEYS = ("time", "tape_time", "timestamp")
# The four amounts of a tick, in the mirror key's order.
_AMOUNT_KEYS = ("net_call_prem", "net_put_prem", "net_call_vol", "net_put_vol")

# The mirror's copy-mismatch alarm judges a dedupe log interval that retired at least
# this many keys, and fires when this share of them or more came from one socket only.
_MIRROR_ALARM_MIN_KEYS = 20
_MIRROR_ALARM_SHARE = 0.01
_MISMATCH_EVENT = "uw-stream net_flow copies do not match"
_MISMATCH_EVENT_SHADOW = "uw-stream net_flow copies do not match (shadow)"
# The interval log lines of the two modes.
_LIVE_LINE = "net_flow redundant-socket dedupe"
_SHADOW_LINE = "net_flow mirror shadow"
_ET = ZoneInfo("America/New_York")

# The same-millisecond rule ``_flush`` applies
# (docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md): a second, different
# tick of a (ticker, millisecond) is stored k µs after it, and an exact repeat is dropped.
_TICKER_INDEX = _COLUMNS.index("ticker")
_NCP_INDEX = _COLUMNS.index("net_call_prem")
_NCV_INDEX = _COLUMNS.index("net_call_vol")
_NPP_INDEX = _COLUMNS.index("net_put_prem")
_NPV_INDEX = _COLUMNS.index("net_put_vol")
# A slot is the millisecond plus k µs, k from 0 to 999, so it stays inside the millisecond.
_SLOTS_PER_MS = 1000
# The most (ticker, millisecond) pairs one read of the stored rows asks for.
_READ_PAIRS_MAX = 500
# The most insert rounds a row that keeps losing its slot gets.
_PLACE_ROUNDS = 3
# The scale of the NUMERIC(18, 2) premium columns.
_CENT = Decimal("0.01")
# What the table holds in the pending rows' milliseconds, ``$1`` the tickers and ``$2``
# the millisecond starts. One range per pair, so the planner can probe
# ``ws_net_flow_per_ticker_cov_uq`` once per pair; ``date_trunc`` or one min..max range over
# all the pairs would scan a large part of the table and run into ``command_timeout``.
_SAME_MS_READ_SQL = """
SELECT w.ticker, w.ts, w.net_call_prem, w.net_call_vol, w.net_put_prem, w.net_put_vol
FROM unnest($1::text[], $2::timestamptz[]) AS k(ticker, ms)
JOIN ws_net_flow_per_ticker w
  ON w.ticker = k.ticker
 AND w.ts >= k.ms
 AND w.ts <  k.ms + interval '1 millisecond'
"""
# The counts in a ``same_ms_by_ticker`` value, ``[kept, repeats, lost]``.
_KEPT, _REPEAT, _LOST = range(3)

Amounts = tuple[Decimal, int, Decimal, int]  # ncp, ncv, npp, npv, as stored


def _tick_time(payload: dict) -> datetime | None:
    """The tick's time: the first of ``_TIME_KEYS`` that parses, else None.

    WS gives ms-epoch int. UW's docs use `time`; defensive aliases in case the key
    drifts, each parsed in turn so the first that parses wins. The shared parser
    returns None for a stamp outside [2000-01-01, now + 5 min] and for non-finite
    values, so a 0 can't land as a 1970 tick inside a rollup sum and "Infinity"
    can't raise. Parsing per alias, not the first non-None raw value, keeps an
    unusable `time` from hiding a valid `tape_time`; the common case (UW sends
    only `time`) is one call.
    """
    for key in _TIME_KEYS:
        ts = timestamps.parse_timestamp(payload.get(key))
        if ts is not None:
            return ts
    return None


def _mirror_key(payload: dict) -> tuple | None:
    """A mirrored tick's identity: ticker, time and the four amounts as sent.

    None without a usable time, or with an amount that is no string, number or null
    (a list or dict would not hash): such a tick is never a duplicate, and
    ``_transform`` rejects it. The two sockets' copies of a tick are identical
    frames, so the raw values compare; ticks that differ in one of these are two.
    """
    ts = _tick_time(payload)
    amounts = tuple(payload.get(key) for key in _AMOUNT_KEYS)
    if ts is None or not all(isinstance(a, str | int | float | None) for a in amounts):
        return None
    return (payload["ticker"], ts, *amounts)


def _in_session(interval: mirror_dedupe.MirrorInterval) -> bool:
    """Whether the interval's key span, as wall clock, lies inside one regular session."""
    end = datetime.now(UTC)
    start = end - timedelta(seconds=interval.ended_at - interval.keys_since)
    bounds = session_bounds(end.astimezone(_ET).date())
    return bounds is not None and bounds[0] <= start and end <= bounds[1]


def _ms_floor(ts: datetime) -> datetime:
    """``ts`` cut to its millisecond."""
    return ts.replace(microsecond=ts.microsecond - ts.microsecond % 1000)


def _stored_premium(premium: Decimal) -> Decimal:
    """``premium`` as Postgres stores it: two places, a tie rounded away from zero."""
    return premium.quantize(_CENT, rounding=ROUND_HALF_UP)


def _amounts(row: tuple) -> Amounts:
    """A row's four amounts as stored, so a sent value equals its stored copy."""
    return (
        _stored_premium(row[_NCP_INDEX]),
        int(row[_NCV_INDEX]),
        _stored_premium(row[_NPP_INDEX]),
        int(row[_NPV_INDEX]),
    )


def _stored_amounts(record) -> Amounts:
    """A read record's four amounts, by column name, in the form ``_amounts`` gives a row's."""
    return (
        _stored_premium(record["net_call_prem"]),
        int(record["net_call_vol"]),
        _stored_premium(record["net_put_prem"]),
        int(record["net_put_vol"]),
    )


def _with_ts(row: tuple, ts: datetime) -> tuple:
    """A new row that differs from ``row`` only in ``ts``."""
    return (*row[:_TS_INDEX], ts, *row[_TS_INDEX + 1 :])


def _key(row: tuple) -> tuple[str, datetime]:
    """A row's (ticker, ts), as ``bulk_insert_returning_keys`` returns it."""
    return row[_TICKER_INDEX], row[_TS_INDEX]


def _group(rows: list[tuple]) -> tuple[list[tuple], list[tuple], list[tuple]]:
    """(leads at slot 0, followers, in-flush repeats), each in flush order."""
    leads: list[tuple] = []
    followers: list[tuple] = []
    repeats: list[tuple] = []
    # (ticker, millisecond) → the amounts of its lead and followers.
    groups: dict[tuple[str, datetime], set[Amounts]] = {}
    for row in rows:
        ts = row[_TS_INDEX]
        ms = _ms_floor(ts)
        amounts = _amounts(row)
        group = groups.get((row[_TICKER_INDEX], ms))
        if group is None:
            groups[row[_TICKER_INDEX], ms] = {amounts}
            leads.append(row if ts == ms else _with_ts(row, ms))
        elif amounts in group:
            repeats.append(row)
        else:
            group.add(amounts)
            followers.append(row)
    return leads, followers, repeats


def _place(
    pending: list[tuple],
    stored: list[tuple[str, datetime, Amounts]],
) -> tuple[list[tuple], list[tuple], list[tuple]]:
    """(placed rows with their new ts, repeats, rows with no free slot), each in flush order.

    A row is a repeat when a stored row, or a row this call placed earlier, has its
    ticker, millisecond and amounts.
    """
    held = {(ticker, _ms_floor(ts), amounts) for ticker, ts, amounts in stored}
    taken = {(ticker, ts) for ticker, ts, _ in stored}
    # (ticker, millisecond) → the k its next slot search starts at. It only moves forward: this
    # call takes slots and frees none, so every slot below it is still taken. Searching each
    # row from k=0 would be quadratic in a burst, on the event loop.
    cursors: dict[tuple[str, datetime], int] = {}
    placed: list[tuple] = []
    repeats: list[tuple] = []
    no_slot: list[tuple] = []
    for row in pending:
        ticker = row[_TICKER_INDEX]
        ms = _ms_floor(row[_TS_INDEX])
        tick = (ticker, ms, _amounts(row))
        if tick in held:
            repeats.append(row)
            continue
        k = cursors.get((ticker, ms), 0)
        while k < _SLOTS_PER_MS and (ticker, ms + timedelta(microseconds=k)) in taken:
            k += 1
        cursors[ticker, ms] = k
        if k == _SLOTS_PER_MS:
            no_slot.append(row)
            continue
        slot = ms + timedelta(microseconds=k)
        taken.add((ticker, slot))
        held.add(tick)
        placed.append(_with_ts(row, slot))
    return placed, repeats, no_slot


async def _read_stored(pending: list[tuple]) -> list[tuple[str, datetime, Amounts]]:
    """What the table holds in the pending rows' milliseconds, as ``_place`` takes it."""
    pairs = list(dict.fromkeys((row[_TICKER_INDEX], _ms_floor(row[_TS_INDEX])) for row in pending))
    stored: list[tuple[str, datetime, Amounts]] = []
    for start in range(0, len(pairs), _READ_PAIRS_MAX):
        chunk = pairs[start : start + _READ_PAIRS_MAX]
        records = await db.fetch(
            f"net_flow_same_ms_read:{_TABLE}",
            _SAME_MS_READ_SQL,
            [ticker for ticker, _ in chunk],
            [ms for _, ms in chunk],
        )
        stored += [(r["ticker"], r["ts"], _stored_amounts(r)) for r in records]
    return stored


async def _insert_returning_keys(rows: list[tuple]) -> set[tuple]:
    """Insert ``rows``, skipping any whose key is taken; return the keys written."""
    return await db.bulk_insert_returning_keys(
        table=_TABLE,
        columns=_COLUMNS,
        rows=rows,
        conflict_cols=_CONFLICT_COLS,
    )


class NetFlowHandler(Handler):
    """net_flow:<TICKER> channels → ws_net_flow_per_ticker table.

    Single shared instance across all per-ticker subscriptions.
    """

    # Safe to flush a subset again: every row of a write that landed comes back as a repeat,
    # and ``flushed_through`` only moves forward, so halves in order behave as two batches.
    isolate_bad_rows = True
    # A held batch can run again: every row an earlier attempt stored comes back as a
    # repeat, and ``flushed_through`` moves only when ``_flush`` returns.
    hold_on_outage = True
    # ``flush_concurrency`` must stay 1, the default: ``_flush`` reads a millisecond's slots
    # and then inserts, so two flushes at once can store a resent tick twice. The spec accepts
    # that only across two daemon generations ("Known limit: two daemon generations").

    def __init__(self) -> None:
        # Channel name is descriptive — the daemon registers this same
        # instance for every net_flow:<TICKER> entry in the channel→
        # handler map, so /metrics and Sentry tags use the family
        # name, not any individual ticker.
        super().__init__(name="net_flow")
        # The newest tick stamp among the rows this handler has finished with:
        # each was written, dropped as a repeat of a row the table already held,
        # given up for want of a slot (``same_ms_lost``), or lost to a failed flush
        # (those are not retried, so the next good batch moves the mark past them).
        # A flush that fails on an outage error is the exception: ``hold_on_outage``
        # holds that batch and retries it, so while one writer holds, no newer batch
        # flushes and the mark waits. Batches flush in arrival order, so once the
        # mark reaches a stamp, nothing that arrived earlier is still waiting.
        # One value for the whole family, never per ticker, so it stays bounded.
        # It only moves forward, and only after every insert of a flush returns, so a
        # flush that raises leaves it where it was. It is capped at the wall clock when
        # they return, because a tick stamped a few minutes ahead (the parser allows 5)
        # would otherwise pin the mark ahead and claim a catch-up that has not
        # happened. The cap uses the clock at flush time, not at arrival, so a
        # backlog longer than a tick's lead can still leave the mark ahead of what
        # has arrived. Rows the enqueue drop policies discard at the queue never
        # reach a flush, so the mark moves past them without counting them. None
        # until the first flush, and again after a restart.
        self.flushed_through: datetime | None = None

        # The mirror (WS_REDUNDANT_NET_FLOW), read once.
        self._shadow = settings.net_flow_mirror_mode == "shadow"
        # The tickers whose channel is on two sockets. None when the switch is off
        # or nothing could be joined twice: then nothing is keyed, counted or logged.
        self._mirror_tickers = settings.net_flow_mirror_tickers
        # The connectors that hold a mirrored channel.
        self._mirror_shards: tuple[str, ...] = ()
        self._mirror: mirror_dedupe.MirrorDedupe | None = None
        # The drop counters (`_drop_counts`) as last read and as of the last log
        # line, and the monotonic time a read last found them changed.
        self._drops_read = self._drop_counts()
        self._drops_logged = self._drops_read
        self._drops_seen_at: float | None = None
        self._mirror_acks = 0  # the mirror socket's join acks since the last line
        # Set by a mismatch event, cleared by a judged interval under the share.
        self._mismatch_sent = False
        if self._mirror_tickers:
            self._mirror = mirror_dedupe.MirrorDedupe(
                self.name,
                _SHADOW_LINE if self._shadow else _LIVE_LINE,
                on_interval=self._on_mirror_interval,
            )
            memory_stats.register_gauge(f"{self.name}.dedupe_keys", self._mirror.key_count)
            self._mirror_shards = tuple(
                socket_stats.shard_name(i) for i in settings.net_flow_mirror_shards
            )

    # ------------------------------------------------------------------
    # The mirror: drop (live) or compare (shadow) the second copy.
    # ------------------------------------------------------------------
    async def enqueue(self, payload: dict) -> None:
        """Queue a payload unless it is, in ``live``, the second copy of one already queued.

        A mirrored ticker's tick is keyed by ``_mirror_key``. In ``live`` a copy seen
        before is dropped; in ``shadow`` the key is only recorded as the primary's,
        and the tick is queued. Every other payload passes through unchanged.
        """
        if self._mirror is not None and self._is_mirrored(payload.get("ticker")):
            self._note_drops()
            key = _mirror_key(payload)
            if key is not None:
                if self._shadow:
                    self._mirror.observe(key, mirror_dedupe.PRIMARY)
                elif self._mirror.is_duplicate(key):
                    return
        await super().enqueue(payload)

    async def run_shadow(self, shadow_queue: asyncio.Queue) -> None:
        """Compare the mirror socket's frames with the primary's copies; write none.

        Runs until cancelled. Nothing it receives ends it: a producer task that
        returns is read as a crash (``main._run``), so a frame that fails is logged
        and passed over.
        """
        while True:
            raw = await shadow_queue.get()
            try:
                self._compare_frame(raw)
            except Exception as exc:
                self._warn_frame("mirror_frame_failed", "net_flow mirror frame failed", raw, exc)
            finally:
                shadow_queue.task_done()

    def _compare_frame(self, raw: str | bytes) -> None:
        """Count a join ack, log an error frame, and record any other tick as the mirror's."""
        self._note_drops()
        frame = orjson.loads(raw)
        payload = frame[1] if isinstance(frame, list) and len(frame) == 2 else None
        if not isinstance(payload, dict):
            self._warn_frame("mirror_bad_frame", "net_flow mirror frame is no envelope", raw)
        elif is_join_ack(payload):
            self._mirror_acks += 1
        elif "error" in payload:
            self._warn_frame("mirror_error_frame", "UW sent the net_flow mirror an error", raw)
        else:
            key = _mirror_key(payload) if self._is_mirrored(payload.get("ticker")) else None
            if key is None:
                self._warn_frame("mirror_unkeyed_frame", "net_flow mirror tick has no key", raw)
            else:
                self._mirror.observe(key, mirror_dedupe.MIRROR)

    def _warn_frame(
        self, kind: str, message: str, raw: str | bytes, exc: Exception | None = None
    ) -> None:
        """Log a mirror frame that could not be compared, at most once a minute per kind."""
        extra = {"sample": str(raw)[:200]}
        if exc is not None:
            extra["err"] = repr(exc)
        rate_limited_log.warning(scope="net_flow", kind=kind, message=message, extra=extra)

    def _is_mirrored(self, ticker: object) -> bool:
        # The type first: a list or dict ticker would raise on the set lookup.
        return isinstance(ticker, str) and ticker in self._mirror_tickers

    def _drop_counts(self) -> tuple[int, int]:
        """Frames dropped for load: at the shared receive queue, and at the comparison's."""
        return state.receive_queue_drops, state.handler(self.name).mirror_frames_dropped

    def _note_drops(self) -> None:
        """Stamp the time a drop counter is first read changed.

        A frame lost to a full queue reads as a mismatch. This runs on each mirrored
        tick, each mirror frame and each interval, so the stamp can only come after
        the drop, which only ever skips more intervals.
        """
        drops = self._drop_counts()
        if drops != self._drops_read:
            self._drops_read = drops
            self._drops_seen_at = mirror_dedupe.monotonic()

    def _on_mirror_interval(self, interval: mirror_dedupe.MirrorInterval) -> dict:
        """Judge a dedupe interval, send its mismatch event, and return its line's fields."""
        self._note_drops()
        drops = self._drop_counts()
        judged = self._is_judged(interval)
        fields = {
            "judged": judged,
            "retired_interval": interval.retired,
            "matched_interval": interval.matched,
            "receive_queue_drops_interval": drops[0] - self._drops_logged[0],
        }
        if self._shadow:
            fields |= {
                "primary_only_interval": interval.primary_only,
                "mirror_only_interval": interval.mirror_only,
                "shadow_frames_dropped_interval": drops[1] - self._drops_logged[1],
                "mirror_acks_interval": self._mirror_acks,
            }
        self._drops_logged = drops
        self._mirror_acks = 0
        if judged:
            self._check_mismatch(interval)
        return fields

    def _is_judged(self, interval: mirror_dedupe.MirrorInterval) -> bool:
        """Whether the interval's one-socket keys can be read as a mismatch.

        It needs enough keys, no frame dropped for load since its oldest key, every
        shard holding a mirrored channel up for that whole span, and the span inside
        the regular session.
        """
        since = interval.keys_since
        return (
            interval.retired >= _MIRROR_ALARM_MIN_KEYS
            and (self._drops_seen_at is None or self._drops_seen_at < since)
            and all(self._was_up_since(name, since) for name in self._mirror_shards)
            and _in_session(interval)
        )

    def _was_up_since(self, shard: str, since: float) -> bool:
        """Connected now, on a session that began before ``since``."""
        started = socket_stats.get(shard).session_started_at
        return bool(state.connections.get(shard)) and started is not None and started < since

    def _check_mismatch(self, interval: mirror_dedupe.MirrorInterval) -> None:
        """Send one event for a judged interval with 1% or more one-socket keys.

        No further one goes out until a judged interval is under 1%.
        """
        if interval.singles / interval.retired < _MIRROR_ALARM_SHARE:
            self._mismatch_sent = False
            return
        if self._mismatch_sent:
            return
        context = {
            "retired": interval.retired,
            "matched": interval.matched,
            "singles": interval.singles,
            "dupes_dropped": interval.dupes_dropped,
        }
        if self._shadow:
            # Copies that differ raise both sides about equally; a gap in one
            # socket's delivery raises one.
            context |= {
                "primary_only": interval.primary_only,
                "mirror_only": interval.mirror_only,
            }
        capture_message(
            _MISMATCH_EVENT_SHADOW if self._shadow else _MISMATCH_EVENT,
            level="error",
            tags={"component": "stuck_sockets", "alert": "net_flow_mirror_mismatch"},
            context=context,
        )
        # Only now: a send that raised is tried again at the next interval.
        self._mismatch_sent = True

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

        ts = _tick_time(payload)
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

        raw_ncp = payload.get("net_call_prem")
        raw_npp = payload.get("net_put_prem")
        raw_ncv = payload.get("net_call_vol")
        raw_npv = payload.get("net_put_vol")
        # NUMERIC(18, 2) NOT NULL: a premium that is not a number or does not fit
        # comes back None and rejects the row below.
        net_call_prem = numbers.to_decimal(raw_ncp, precision=18, scale=2)
        net_put_prem = numbers.to_decimal(raw_npp, precision=18, scale=2)
        # INTEGER NOT NULL, likewise.
        net_call_vol = numbers.to_int(raw_ncv, bits=32)
        net_put_vol = numbers.to_int(raw_npv, bits=32)
        parsed = (net_call_prem, net_put_prem, net_call_vol, net_put_vol)
        if any(value is None for value in parsed):
            # All four are required by the schema (NOT NULL). Reject the
            # whole row rather than silently writing partial data.
            extra = {
                "ticker": ticker,
                "ncp": str(net_call_prem),
                "ncv": net_call_vol,
                "npp": str(net_put_prem),
                "npv": net_put_vol,
                # A premium or a volume is None for a value the column cannot hold,
                # so the raw ones ride along, cut like `sample`: they show a units
                # change.
                "raw_ncp": str(raw_ncp)[:200],
                "raw_npp": str(raw_npp)[:200],
                "raw_ncv": str(raw_ncv)[:200],
                "raw_npv": str(raw_npv)[:200],
            }
            raws = (raw_ncp, raw_npp, raw_ncv, raw_npv)
            # A field UW sent that no column can hold is an error, which reaches Sentry
            # (at most once a minute); one that was left out stays a warning.
            if any(
                value is None and unusable.was_sent(raw)
                for value, raw in zip(parsed, raws, strict=True)
            ):
                rate_limited_log.error(
                    scope="net_flow",
                    kind="unusable_numeric_field",
                    message="net_flow numeric field no column can hold",
                    extra=extra,
                )
            else:
                rate_limited_log.warning(
                    scope="net_flow",
                    kind="missing_numeric_field",
                    message="net_flow missing required numeric field",
                    extra=extra,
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
        """Write ``rows`` under the same-millisecond rule; return how many rows were written.

        The first insert takes each millisecond's lead at its first slot. If it skips a
        lead, or a millisecond has followers, ``_place_pending`` reads those milliseconds
        and inserts the rest; with neither, that one insert is the whole flush. ``rows``
        is never changed: a shifted row is a new tuple, and a hold or a split runs this
        again on the same list.
        """
        leads, followers, repeats = _group(rows)
        keys = await _insert_returning_keys(leads)
        # Counted only now: an attempt whose first insert raised dropped nothing yet.
        self._count_same_ms(_REPEAT, repeats)
        written = len(keys)
        pending = [row for row in leads if _key(row) not in keys] + followers
        if pending:
            written += await self._place_pending(pending)
        # Only after every insert has returned: a flush that raises never gets here.
        # A repeat or a lost row counts, since this flush is finished with it.
        newest = max((row[_TS_INDEX] for row in rows), default=None)
        if newest is not None:
            reached = min(newest, datetime.now(UTC))  # see flushed_through in __init__
            if self.flushed_through is None or reached > self.flushed_through:
                self.flushed_through = reached
        return written

    async def _place_pending(self, pending: list[tuple]) -> int:
        """Write the rows the first insert did not, each at a free slot; return how many.

        Each round reads what the pending milliseconds hold, drops the repeats and inserts
        the rest at the lowest free slots. A row the insert did not return lost its slot
        after the read (a replayed chunk had stored it, or the other daemon generation
        wrote there), so it is read and placed again, for ``_PLACE_ROUNDS`` rounds at most.
        """
        written = 0
        for _ in range(_PLACE_ROUNDS):
            placed, repeats, no_slot = _place(pending, await _read_stored(pending))
            self._count_same_ms(_REPEAT, repeats)
            self._lose(no_slot, "no free slot in its millisecond")
            if not placed:
                return written
            keys = await _insert_returning_keys(placed)
            # Kept means shifted (k >= 1): a row on its millisecond's first slot was not.
            self._count_same_ms(
                _KEPT,
                [r for r in placed if _key(r) in keys and r[_TS_INDEX] != _ms_floor(r[_TS_INDEX])],
            )
            written += len(keys)
            pending = [row for row in placed if _key(row) not in keys]
            if not pending:
                return written
        self._lose(pending, "its slot was taken in every round")
        return written

    def _lose(self, rows: list[tuple], why: str) -> None:
        """Give up rows that got no slot: count them, and report it at most once a minute."""
        if not rows:
            return
        self._count_same_ms(_LOST, rows)
        rate_limited_log.error(
            scope="net_flow",
            kind="same_ms_lost",
            message="net_flow tick lost: no slot in its millisecond",
            extra={
                "reason": why,
                "lost": len(rows),
                "ticker": rows[0][_TICKER_INDEX],
                # Its millisecond: after the last round ``rows[0]`` carries the slot tried.
                "tick_ts": _ms_floor(rows[0][_TS_INDEX]).isoformat(),
            },
        )

    def _count_same_ms(self, outcome: int, rows: list[tuple]) -> None:
        """Add ``rows`` to one same-millisecond count, for the handler and for each ticker."""
        metrics = state.handler(self.name)
        if outcome == _KEPT:
            metrics.same_ms_kept += len(rows)
        elif outcome == _REPEAT:
            metrics.same_ms_repeats += len(rows)
        else:
            metrics.same_ms_lost += len(rows)
        for row in rows:
            metrics.same_ms_by_ticker.setdefault(row[_TICKER_INDEX], [0, 0, 0])[outcome] += 1
