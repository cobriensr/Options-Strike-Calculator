"""Shared mutable runtime state.

Single-process daemon → module-level singleton is fine. Components
update fields directly; the health server reads them.

The state is intentionally simple. If we ever need cross-coroutine
ordering guarantees, we can add asyncio.Lock guards here without
touching call sites.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

# How far back ``reconnects_last_hour`` counts. The connector's storm count goes
# no further back than this (nor than the open of the futures feed window), and it
# spaces its storm alerts by this too (it reads ``RECONNECT_HORIZON`` in
# ``_maybe_alert_storm``), so a reconnect behind one alert has aged out of the
# count by the time the next may go out.
RECONNECT_HORIZON = timedelta(hours=1)


@dataclass
class ChannelMetrics:
    """Per-WS-channel subscription state, keyed by channel name.

    Written by boot pre-registration in ``main`` and the connector (join sent →
    pending), and by the router, which keys on whatever channel string UW
    echoes (ack → subscribed, data frame → ``last_message_ts``). So keys are
    channels we joined or that UW sent a frame on. The subscription watchdog
    does not rely on that and evaluates only ``settings.channels``.

    Handler counters live in ``HandlerMetrics`` instead: shared handlers are
    named after their channel FAMILY (``option_trades`` / ``net_flow`` /
    ``gex_strike_expiry``), which is not a channel, and keying their counters
    here minted phantom ``subscribed=False`` entries the watchdog flagged (E5).

    ``subscribed_at`` is the UTC wall-clock time of the channel's latest join ack,
    set by the router beside ``subscribed = True`` and left alone by a reconnect's
    ``subscribed = False``, so it reads as the last ack, not as the current state.
    An Interval B/A handler reads it once, at its first tick, as the time it began
    watching: it judges no bucket that began before it. None until the first ack.

    ``last_data_at`` is a ``time.monotonic()`` stamp of the channel's latest data
    frame: a dict payload that is not a join ack and has no ``error`` key, which the
    router sets beside ``last_message_ts``. ``last_message_ts`` also counts an
    ``error`` payload, so only ``last_data_at`` says data is flowing; the
    stuck-sockets shard rule reads it. It is not in ``/metrics``, and None until
    the first data frame.

    ``last_row_at`` is a ``time.monotonic()`` stamp of the channel's latest frame
    that became a row, which only the IV handlers set (``handlers.iv_feed``).
    ``last_data_at`` moves on any frame that is not an error, before the handler
    sees it, so frames with a renamed field would keep it fresh while none made a
    row; only ``last_row_at`` says rows are being made. It is not in
    ``/metrics``, and None until the first row.
    """

    subscribed: bool = False
    last_message_ts: datetime | None = None
    subscribed_at: datetime | None = None
    last_data_at: float | None = None
    last_row_at: float | None = None


@dataclass
class HandlerMetrics:
    """Per-handler counters surfaced via /metrics → ``handlers``.

    Keyed by ``Handler.name``. Counters are per handler queue, not per
    channel: one shared instance services a whole channel family (e.g.
    ``net_flow`` covers every ``net_flow:<TICKER>``). Exception: the
    Interval B/A tickers (``option_trades:SPY`` / ``SPXW`` / ``QQQ``) get
    dedicated handlers with their own rows, which ``option_trades`` excludes.
    Every handler registers a zeroed row at construction.

    ``write_attempted`` counts every row the handler tried to flush
    (i.e. the size of the batch passed into the bulk-insert helper). It counts
    first attempts and drain attempts, not distinct rows: a batch held through an
    outage is counted once at its first write, its retries add nothing, and a
    batch handed back to the shutdown drain is counted again by the drain's final
    flush, which is a new attempt.
    ``write_count`` counts the rows the database actually inserted /
    updated, parsed from asyncpg's ``"INSERT 0 N"`` status string. The
    delta ``write_attempted - write_count`` is the dedup rate — useful
    for spotting upstream replays (e.g. UW reconnect bursts) without
    digging through Postgres logs. ``net_flow`` counts the keys its
    inserts return instead.

    **``futures_trades`` is the exception.** That handler AGGREGATES —
    it folds ~1.2M trade prints/day into ~8.6k 1-minute bars — so its
    ``write_attempted`` counts prints while ``write_count`` counts bars.
    The delta is the aggregation ratio, NOT a dedup or failure rate, and
    a ~99% apparent "failure" there is the normal steady state. Judge
    that handler by ``write_count`` and its channel's ``last_message_ts``.

    ``lost_rows`` counts the rows of every flush that ultimately failed
    (``_flush`` raised once the db retries were spent), so a dedup skip
    never counts. With ``drop_count`` it is the total the handler lost,
    except ``net_flow``'s ``same_ms_lost``, below.
    When a handler that sets ``isolate_bad_rows`` splits a batch that failed
    on bad rows, only the rows the split dropped or left unresolved count
    here; the rows its halves wrote count in ``write_count``. A night-hold
    write (``NightHoldHandler``) that failed on bad rows is split whatever
    ``isolate_bad_rows`` says, and counts only the rows the split dropped,
    plus the rows it left unresolved unless a transient error stopped it:
    those go back to the front of the held rows for the retry and are not
    counted. For ``futures_trades`` it counts the prints in a failed day
    flush, which overstates the bars actually lost, or bars from the night
    hold: a held write dropped whole (a failure that is neither transient nor
    split, or a failed shutdown write) or the bars a split lost, so it can
    hold either unit.

    For a ``hold_on_outage`` handler, the rows its hold takes are not counted:
    a batch, or the rows a split left unresolved, whether held through the
    outage or handed back to the drain's final flush. They count later only as
    any flush's rows do: the whole batch when a hold retry fails with an error
    the hold can neither hold nor split, the rows a split of that retry drops,
    or a handed-back slice that the drain's final flush fails to write.

    ``held_rows``, ``held_since`` and ``held_retries`` are the gauges of a handler
    that holds rows, and cover two kinds of hold; they stay 0, None and 0 for a
    handler that does neither. ``NightHoldHandler`` holds rows overnight. A handler
    with ``hold_on_outage`` holds a batch whose write failed because Neon is down or
    out of connections or memory (``Handler._hold_batch``). ``held_rows`` is how many
    rows it holds now, unwritten (summed over every hold running at once, two at
    concurrency 2), and ``held_since`` the UTC time (ISO 8601) the oldest of them was
    held, None while it holds none. ``held_retries`` counts the held writes that failed and
    were put back for a retry: for the night hold, a transient error retried 60 s
    later; for an outage hold, each retry that failed with an outage error, after
    a wait of 1 s growing to 30 s. All three are on ``/metrics``, so rows held
    overnight or through an outage are never mistaken for rows lost.

    ``dupes_dropped`` and ``single_copy`` are the redundant-socket counters of
    the option-trade handlers (``option_trades`` and the Interval B/A
    handlers) and of ``net_flow``, and stay 0 on those while their switch
    (``WS_REDUNDANT_OPTION_TRADES``, ``WS_REDUNDANT_NET_FLOW``) is off. They
    stay 0 on every other handler except ``periscope``'s ``dupes_dropped``,
    which counts the late frames of an old snapshot that it drops. With a
    channel joined on two sockets, each message arrives twice:
    ``dupes_dropped`` counts the second copies the handler dropped before its
    queue (not backpressure, so never in ``drop_count``), and ``single_copy``
    counts messages that only one socket delivered; which socket isn't
    recorded here. ``net_flow`` counts them for the ticks of the mirrored
    tickers. In ``shadow`` it drops nothing, so its ``dupes_dropped`` stays 0.
    A single is counted when its key's generation retires, which takes a call
    (rotation is lazy, see ``mirror_dedupe``): at most about 2 minutes after
    the message while calls are steady, under 4 while each rotation runs less
    than a minute late, and otherwise only at the call that finally retires it,
    so a quiet market can hold a count for hours.

    ``mirror_frames_dropped`` counts the mirror socket's frames that
    ``net_flow``'s shadow comparison had no room for. They are never written,
    so they are in no other count; it stays 0 for every other handler.

    ``filtered`` counts payloads a handler discarded before its queue because
    they can never become rows. Like ``dupes_dropped`` it is not backpressure,
    so it is never part of ``drop_count``. Today ``gex_strike_expiry`` (frames
    for an expiry other than today's), ``periscope`` (frames for a ticker
    outside the captured set) and the three IV handlers (error frames, frames
    outside their write window, past expiries and unusable frames) set it; it
    stays 0 for every other handler.

    ``bad_stamps`` counts what a handler dropped because no usable timestamp was
    left: missing, unparseable, before 2000-01-01 or more than 5 minutes ahead of
    the clock (``utils.timestamps.parse_timestamp``). Like ``filtered`` it is not
    backpressure, so it is never part of ``drop_count``. The unit is what the
    handler's ``_transform`` sees, not distinct rows: UW re-delivers each futures
    print 2-11 times and the dedupe runs after ``_transform``, so one bad print
    counts 2-11 on ``futures_trades``; every frame of a Periscope snapshot shares
    one timestamp and a snapshot is about 17 frames, so one bad snapshot counts
    about 17 on ``periscope``. A flow alert whose ``executed_at`` is bad but whose
    ``end_time`` is good is saved by that fallback and is not counted. On
    ``futures_blocks`` only a bad ``executed_at``, ``reported_at`` or ``quote_ts``
    counts, not a bad ``price`` or ``trade_id``, and an absent one is stored as
    NULL, not rejected. It is cumulative and stays 0 for a handler that never
    rejects a stamp.

    ``shape_rejects`` counts payloads a handler dropped before its queue because the
    field its filter reads (``symbol`` on ``off_lit_trades``, ``product`` on
    ``futures_trades``) was not a string: a list, a dict, a number. A missing field, or
    a string outside the filter's set, is the ordinary firehose drop and counts
    nothing. Like ``filtered`` it is not backpressure, so it is never part of
    ``drop_count``. Cumulative, and 0 for every other handler.

    ``same_ms_kept``, ``same_ms_repeats`` and ``same_ms_lost`` count what ``net_flow``'s
    same-millisecond rule did with a tick
    (docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md):
    ``same_ms_kept``, ticks written k µs after their millisecond because another tick
    held it; ``same_ms_repeats``, rows not written because a stored row, or an earlier
    one of the flush, has the same ticker, millisecond and amounts, which counts UW's
    resends and our own re-runs alike (a hold retry, a split's sub-call, a chunk
    replayed after a lost reply); and ``same_ms_lost``, rows given up for want of a
    slot, which also send a Sentry error. All three are cumulative and stay 0 for every
    other handler. ``same_ms_by_ticker`` holds ``[kept, repeats, lost]`` per ticker for
    the minute so far; it is bounded by the joined tickers. A ``_flush`` that raises
    after its first insert committed has stored leads ``write_count`` never counts, and
    the lost path then counts the whole batch in ``lost_rows`` and in the
    ``flush failed`` capture though its leads are stored. The hold's retry or the split
    finds those leads as repeats.

    The flush stats separate a slow Neon write, an exhausted pool and a blocked
    event loop when trades land late. ``flushes``, ``flush_rows`` and
    ``flush_seconds`` are cumulative: ``_safe_flush`` times each ``_flush`` call
    (retries and backoff inside it included) and counts it whether it returned
    or raised; a flush cut short by a cancel is not counted. ``flush_rows`` is
    the rows passed to ``_flush``, so for ``futures_trades`` it counts prints
    (like ``write_attempted``), not the bars written. After a split
    (``isolate_bad_rows``) one flush is the first ``_flush`` call plus the
    split's sub-calls, timed together and counted once with the batch's rows,
    so a long ``interval_flush_max_s`` that comes with a ``flush failed`` or
    ``flush split recovered`` log line carrying ``split_calls`` is a split, not
    a slow Neon.

    The ``interval_*`` fields are high-water marks since the last reset: the
    per-minute pipeline reporter reads them and sets them back to 0, so they
    describe the last minute, not the process lifetime. ``interval_flush_max_s``
    is the longest single flush, ``interval_batch_max`` the most rows passed to
    one flush (a backlog take can exceed ``ws_batch_size``), and
    ``interval_queue_hwm`` the deepest the handler queue got. ``queue_depth``
    alone cannot show that peak: the consumer has usually drained it by the
    time anyone reads it.
    """

    queue_depth: int = 0
    drop_count: int = 0
    write_attempted: int = 0
    write_count: int = 0
    lost_rows: int = 0
    dupes_dropped: int = 0
    single_copy: int = 0
    mirror_frames_dropped: int = 0
    filtered: int = 0
    bad_stamps: int = 0
    shape_rejects: int = 0
    flushes: int = 0
    flush_rows: int = 0
    flush_seconds: float = 0.0
    interval_flush_max_s: float = 0.0
    interval_batch_max: int = 0
    interval_queue_hwm: int = 0
    held_rows: int = 0
    held_since: str | None = None
    held_retries: int = 0
    same_ms_kept: int = 0
    same_ms_repeats: int = 0
    same_ms_lost: int = 0
    same_ms_by_ticker: dict[str, list[int]] = field(default_factory=dict)


@dataclass
class State:
    """Process-wide state for /healthz and /metrics."""

    started_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    # Per-connection (shard) connected flags. With channel sharding there are
    # N WS connections; ``ws_connected`` (below) is True only when ALL of them
    # are up, so /healthz doesn't read green while a shard is mid-reconnect.
    connections: dict[str, bool] = field(default_factory=dict)
    last_message_ts: datetime | None = None
    # Sized for N sharded connections: a multi-shard reconnect burst can
    # produce many events/minute, so 64 (the single-connection era size) would
    # churn through an hour's window in seconds and undercount
    # reconnects_last_hour. 512 comfortably covers an hour across ~6+ shards.
    reconnect_times: deque[datetime] = field(default_factory=lambda: deque(maxlen=512))
    # ``time.monotonic()`` when the last reconnect-storm alert went out, None
    # before the first. One float for the whole process: the connector spaces
    # alerts by ``RECONNECT_HORIZON`` against it, across every shard. A storm
    # while no futures feed is expected sends no alert and leaves it alone.
    storm_alerted_at: float | None = None
    channels: dict[str, ChannelMetrics] = field(default_factory=dict)
    handlers: dict[str, HandlerMetrics] = field(default_factory=dict)
    # Bounded queue between connector (producer) and router (consumer).
    # Depth is set by the router on each loop iteration so /metrics can
    # show whether the router is keeping up with the WS receive rate.
    # Drops are incremented by the connector when the queue is full
    # (drop-oldest semantics — the newest frame still gets enqueued).
    receive_queue_depth: int = 0
    receive_queue_drops: int = 0
    # Deepest the receive queue got since the pipeline reporter last reset it
    # (an interval field, like HandlerMetrics.interval_*). The router raises it
    # where it sets the depth above.
    receive_queue_hwm: int = 0
    # When each rollup pass last succeeded, keyed by pass name (UTC-aware). Written by
    # ``rollups``, read by /metrics and the pipeline minute line, so neither imports it.
    # One key per pass, a closed set built at boot, so it stays bounded.
    rollup_last_success: dict[str, datetime] = field(default_factory=dict)

    @property
    def ws_connected(self) -> bool:
        """True only when every WS shard connection is currently up.

        With sharding the shard names are pre-registered False at startup (see
        main), so this is honest from boot. Used by /metrics as the ideal-state
        signal; /healthz uses ``ws_any_connected`` instead so one shard
        reconnecting doesn't flap the whole daemon red.
        """
        return bool(self.connections) and all(self.connections.values())

    @property
    def ws_any_connected(self) -> bool:
        """True when at least one WS shard connection is up.

        /healthz gates on this, not ``ws_connected``: with N sharded sockets a
        single shard mid-reconnect is routine and must NOT 503 the daemon while
        the others stream. A shard that silently fails to subscribe is caught by
        the subscription watchdog (a targeted alert), not by flapping health.
        """
        return any(self.connections.values())

    @ws_connected.setter
    def ws_connected(self, value: bool) -> None:
        """Force the aggregate connection state to a single boolean.

        Production reports per-shard via ``set_connection``; this setter is a
        convenience for callers that think in one boolean (tests, the
        health-state snapshot/restore fixture). ``True`` → one up connection;
        ``False`` → no up connections (empty), so a later per-shard
        ``set_connection(..., True)`` isn't dragged False by a lingering
        synthetic entry. Either way ``ws_connected`` reads back the same bool.
        """
        self.connections = {"_aggregate": True} if value else {}

    def set_connection(self, name: str, connected: bool) -> None:
        """Record a shard connection's up/down state (keyed by shard name)."""
        self.connections[name] = connected

    def reconnects_since(self, cutoff: datetime) -> int:
        """Count reconnect events stamped at or after ``cutoff``."""
        return sum(1 for ts in self.reconnect_times if ts >= cutoff)

    def reconnects_last_hour(self) -> int:
        """Count reconnect events that fell within ``RECONNECT_HORIZON`` (an hour)."""
        return self.reconnects_since(datetime.now(UTC) - RECONNECT_HORIZON)

    def record_reconnect(self) -> None:
        self.reconnect_times.append(datetime.now(UTC))

    def channel(self, name: str) -> ChannelMetrics:
        """Get or create the metrics record for a channel."""
        if name not in self.channels:
            self.channels[name] = ChannelMetrics()
        return self.channels[name]

    def handler(self, name: str) -> HandlerMetrics:
        """Get or create the counters record for a handler (by ``Handler.name``)."""
        if name not in self.handlers:
            self.handlers[name] = HandlerMetrics()
        return self.handlers[name]

    def touch(self, channel: str) -> None:
        """Mark a channel as having just received a message."""
        now = datetime.now(UTC)
        self.last_message_ts = now
        self.channel(channel).last_message_ts = now


state = State()
