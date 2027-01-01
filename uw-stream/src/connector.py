"""WebSocket connector.

Single coroutine that owns the connection. On disconnect, exponentially
backs off then reconnects and **resubscribes** every channel — the UW
server forgets joins on disconnect (this is the most common operational
footgun, called out in the unusual-whales-websocket skill).

Every frame is handed on unparsed: to the router's queue, or, on the
net_flow mirror's shard in ``shadow``, the frames of its
``shadow_channels`` to the queue that only compares them. The router
decides what to do with a payload; the connector is a pure transport.
"""

from __future__ import annotations

import asyncio
import random
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import orjson
import websockets
from websockets.frames import Close

import egress
import socket_stats
import state as state_module
from config import settings
from logger_setup import log, rate_limited_log, scrub_log_tokens
from market_calendar import feed_window_start
from sentry_setup import capture_exception, capture_message
from state import state

# Backoff schedule. We start at 1s and double until 60s; reset to 1s on
# any clean connect.
_INITIAL_BACKOFF_S = 1.0
_MAX_BACKOFF_S = 60.0

# Reconnect jitter. The lease/deploy model runs up to N sharded connections
# (PER_CONN_MAX shards), and a single upstream event — a UW outage, the
# over-cap shed, a Railway redeploy — drops every shard at the same instant.
# Without jitter all shards walk the identical 1→2→4…→60s backoff schedule
# in LOCKSTEP and re-handshake in a synchronized thundering herd on each
# tick, hammering UW with N simultaneous reconnects. Spread each shard's
# sleep by ±_BACKOFF_JITTER_FRACTION so the herd de-syncs. Jitter is applied
# to the SLEEP only, never to the stored ``backoff`` value, so the doubling
# schedule (and its cap) stays exact and deterministic; only the realized
# wait is randomized. Bounded multiplicatively so the realized sleep always
# stays within [base*0.8, base*1.2] — testable without mocking the RNG.
_BACKOFF_JITTER_FRACTION = 0.2


def _jittered_backoff(backoff: float) -> float:
    """Return ``backoff`` perturbed by ±_BACKOFF_JITTER_FRACTION.

    De-syncs lockstep reconnects across sharded connections. Uses
    ``random.uniform`` (not a seeded generator) so independent processes /
    shards draw independent offsets. The result is bounded to
    ``[backoff * (1 - f), backoff * (1 + f)]`` so callers/tests can assert
    the realized sleep stays within that band regardless of the draw.
    """
    low = 1.0 - _BACKOFF_JITTER_FRACTION
    high = 1.0 + _BACKOFF_JITTER_FRACTION
    return backoff * random.uniform(low, high)


# Ping cadence so we get prompt failure detection on a hung TCP. UW
# does not document a server-side keepalive; 20s is conservative.
_PING_INTERVAL_S = 20.0
_PING_TIMEOUT_S = 20.0

# Threshold for raising the Sentry error (the reconnect storm alert) when reconnects
# pile up.
_RECONNECT_STORM_THRESHOLD = 5

# Storm alert window (no constant; ``_maybe_alert_storm`` applies it).
# One storm alert per incident: once one is sent, the next waits this long.
# The wait is ``state_module.RECONNECT_HORIZON``, the horizon the count is taken
# over, read each time ``_maybe_alert_storm`` runs. It is not copied into a
# constant here, so the two cannot drift apart.
#
# Why an hour. The test is a count over the trailing 60 minutes (less, just after
# a feed window opens: below) against the threshold. Once a burst crosses it, it
# stays crossed until the burst ages out of that hour, and every reconnect in
# between tests true again. On 2026-11-12 (6 shards, threshold 30) the count
# held from 17:32 to 18:05 UTC at about one reconnect a minute, peaking at 55,
# and with no window that sent 30 events for one incident. A window as long as
# the count's horizon makes the alert follow the evidence: every reconnect
# behind an alert is older than the window when it ends, so a second alert needs
# a threshold's worth of NEW reconnects in the hour after the first. A storm
# still going when the window ends alerts again on its next reconnect that finds
# the count at the threshold while a feed is expected; one that has stopped does
# not. A shorter window would alert again on reconnects the first alert had
# already counted.
#
# What it costs: a separate incident that starts inside the hour of an earlier
# alert is not announced on its own. Its drops still log one line each and
# show in /metrics' reconnects_last_hour.
#
# The feed window. A storm pages only while a futures feed is expected
# (``market_calendar.feed_window_start``), and only reconnects since that
# session opened count. With none expected (the daily break, the weekend, a
# closed trade date) a count at the threshold is a throttled warning line,
# ``reconnect_storm_off_hours``, and no more: it does not start the alert
# window, so a storm that runs through the reopen alerts as soon as its
# reconnects since the open reach the threshold. Without the since-open bound, a
# weekend storm that ended just before the reopen would page on the first
# routine drop after it.
#
# Process-wide, not per shard. The count and the threshold (this base times the
# shard count) are both process-wide, and drops arrive as all-shard clusters
# about 41% of the time (the 2026-10-28 disconnect investigation), so a
# timestamp on each connector would let every shard send its own alert for the
# one incident. The timestamp is ``state.storm_alerted_at``: one float, no
# growth.

# A session must stay up at least this long to count as "healthy" and reset
# the reconnect backoff. Mirrors the MIN_HEALTHY_SESSION_S used by the
# sidecar's (since removed) Databento reconnect loop. Subscribe succeeding
# is NOT enough: a provider shedding an over-cap connection (the
# 50-channel-cap incident class) accepts the joins and then closes the
# socket ~immediately. If we reset backoff on subscribe success alone,
# those sub-second sessions form a ~1s tight reconnect loop with no
# escalation — exactly the silent flap this guards against. Genuinely
# healthy sessions stream for minutes/hours and clear this bar trivially.
_MIN_HEALTHY_SESSION_S = 60.0

# Inter-join pacing. With the Lottery universe expanded across
# option_trades / net_flow / gex_strike_expiry shorthands we send ~150
# join frames on every (re)connect. UW does not document a join-rate
# limit, but firing 150 control frames back-to-back is exactly the kind
# of burst a server-side throttle would drop — and a dropped join is a
# silently-unsubscribed channel. A few ms between joins spreads the burst
# (150 * 10ms = ~1.5s added to a reconnect) without meaningfully delaying
# the small-channel common case. Override-free: this is deliberately a
# constant, not an env knob, to keep the surface small.
_JOIN_PACING_S = 0.01

# Self-healing re-subscribe. A join frame can be silently lost — UW dropping a
# control-frame burst, a transient throttle, or a server-side reject the router
# discards. The connector joins each channel once on connect, so a lost join
# leaves that channel ``subscribed=False`` forever. While connected, each shard
# re-sends joins for its still-unacked channels every _RESUBSCRIBE_INTERVAL_S,
# after an initial delay so the first burst's acks can arrive before we
# reconcile (else we'd re-join channels that are merely pending). This heals
# faster than the subscription watchdog's alert window, so a dropped join
# self-corrects silently and the watchdog only fires for channels that survive
# repeated re-joins (a genuine upstream reject, not a lost frame).
_RESUBSCRIBE_INITIAL_DELAY_S = 30.0
_RESUBSCRIBE_INTERVAL_S = 60.0

# Join summary. A connect logs one line per shard, not two per channel: Railway
# drops a replica's log lines past 500 a second (it reported drops on 2026-11-11,
# 11-13 and 11-14), and about 250 channels' join and ack lines landed inside one
# second, taking whatever else was logged then with them. ``_report_join`` waits
# for this shard's acks by reading the flags the router sets, every
# _JOIN_SUMMARY_POLL_S. It sends nothing and decides nothing, so the poll is only
# how soon after the last ack the line appears and how fine ``elapsed_s`` is; a
# constant, not an env knob, for that reason.
_JOIN_SUMMARY_POLL_S = 0.1


@dataclass
class _SessionDiag:
    """What one connection attempt's disconnect log line reports.

    ``_connect_once`` starts every attempt with a fresh instance, so a failed
    connect never reports the previous socket's age, frames or addresses.
    ``connected_at`` stays None until the WS handshake completes.
    """

    connected_at: float | None = None
    frames: int = 0
    last_frame_at: float | None = None
    local_addr: str | None = None
    remote_addr: str | None = None
    # The handshake's Cloudflare ray ID, whole, and the data centre its suffix names
    # (see ``_read_cf_ray``). None without a usable header.
    cf_ray: str | None = None
    cf_colo: str | None = None
    # From the session's one trace lookup (``_lookup_egress``): the address
    # Cloudflare saw this host come from, and the data centre and country that
    # answered the lookup. None until it succeeds, and for good if it never does.
    egress_ip: str | None = None
    trace_colo: str | None = None
    trace_loc: str | None = None
    # Close frames from the socket's protocol state, read when the receive
    # loop ends. Used for every disconnect whose exception isn't a
    # ConnectionClosed (clean close, OSError/TimeoutError, catch-all). A
    # ConnectionClosed carries its own copies in ``rcvd`` / ``sent``.
    close_rcvd: Close | None = None
    close_sent: Close | None = None
    # Why ``force_reconnect`` dropped this socket, or None when it was a genuine
    # drop. Lives here so the mark ends with the session: the next attempt starts
    # with a fresh instance.
    forced: str | None = None


def _format_addr(addr: object) -> str | None:
    """Render a socket address as ``ip:port`` (``[ip]:port`` for IPv6).

    ``getsockname()`` / ``getpeername()`` return ``(host, port)`` for IPv4 and
    ``(host, port, flowinfo, scope_id)`` for IPv6. Anything else (no transport,
    an AF_UNIX path) counts as unavailable.
    """
    if not isinstance(addr, tuple) or len(addr) < 2:
        return None
    host, port = addr[0], addr[1]
    return f"[{host}]:{port}" if ":" in str(host) else f"{host}:{port}"


def _read_cf_ray(ws: Any) -> tuple[str | None, str | None]:
    """The handshake's ``CF-RAY`` as ``(ray, colo)``, each None when there is no usable one.

    Cloudflare puts ``CF-RAY: <16 hex>-<COLO>`` on every response it serves, the
    websocket upgrade included, and the suffix is the data centre's airport code. The
    ray is the ID Cloudflare and UW look a connection up by. It is kept whole and
    unchecked; the colo is the text after the last dash, kept only when it is a colo
    (``egress.valid_colo``), so an odd suffix leaves the ray and a None colo.

    Never raises on a header it does not expect. A repeated header would raise
    ``MultipleValuesError`` from ``Headers.get``, so the values are read with
    ``get_all`` and anything but exactly one non-empty value counts as no header.
    ``ws.response`` is None only before the handshake completes.
    """
    response = ws.response
    if response is None:
        return None, None
    values = response.headers.get_all("cf-ray")
    if len(values) != 1 or not values[0]:
        return None, None
    ray = values[0]
    _, dash, suffix = ray.rpartition("-")
    return ray, egress.valid_colo(suffix) if dash else None


def _close_info(close: Close | None) -> dict[str, object] | None:
    """A close frame as ``{"code", "reason"}``; None when none was exchanged."""
    if close is None:
        return None
    return {"code": int(close.code), "reason": close.reason}


class Connector:
    """Manages the lifecycle of a single multiplexed UW WS connection."""

    def __init__(
        self,
        channels: list[str],
        receive_queue: asyncio.Queue,
        name: str = "ws",
        *,
        shadow_channels: frozenset[str] = frozenset(),
        shadow_queue: asyncio.Queue | None = None,
    ) -> None:
        self.channels = channels
        # Channels this socket joins only to compare their copies (the net_flow
        # mirror in ``shadow``). Their frames go to ``shadow_queue``, never to the
        # router, and their ``subscribed`` flags are left to the socket that writes
        # them. Each frame of one starts with its prefix (``socket_stats`` spots a
        # trade frame the same way). ``main`` passes both or neither.
        self._shadow_channels = shadow_channels
        self._shadow_queue = shadow_queue
        self._shadow_prefixes = tuple(f'["{ch}"' for ch in shadow_channels)
        self._shadow_prefixes_bytes = tuple(p.encode() for p in self._shadow_prefixes)
        # Shard label — distinguishes this connection in logs/metrics when
        # the channel set is sharded across multiple connections. Connection
        # health is tracked per-name in ``state.connections``.
        self.name = name
        # This shard's frame counters, shared with its twin's connector through
        # the socket_stats registry (the twin-silence check reads the twin's ring).
        self._stats = socket_stats.get(name)
        # Bounded queue between the connector (producer) and the router
        # (consumer). Connector only does ``put_nowait`` so the WS
        # receive task can never block on JSON parsing or handler
        # dispatch — those happen on the router task.
        self._receive_queue = receive_queue
        # Set True by ``_connect_once`` only once a connection has stayed up
        # for at least ``_MIN_HEALTHY_SESSION_S`` (subscribe success alone is
        # NOT enough — see that constant). ``run`` reads it to decide whether
        # the next reconnect resets the backoff (healthy session dropped →
        # start fresh at 1s) or escalates it (connect failures, or sub-threshold
        # flaps, with no healthy session between).
        self._established = False
        # Facts about the current (or just-dropped) socket for the disconnect
        # log line. Replaced at the top of every ``_connect_once``.
        self._session_diag = _SessionDiag()
        # The most recent connection, kept for ``abort``. Deliberately not
        # cleared when ``_connect_once`` exits: a connector cancelled twice
        # while closing leaves through that exit with its socket still open
        # (see ``abort``), and this is then the only handle on it.
        self._ws: Any = None
        # True only while the receive loop runs: set right before ``async for``,
        # cleared first thing in its ``finally``. ``force_reconnect`` acts only
        # then. ``state.connections`` is not enough: it stays true until ``run``
        # marks the shard down, which is after the ``async with`` has finished
        # closing the socket. Cold path: two stores per connection.
        self._receiving = False

    async def run(self) -> None:
        """Run forever, reconnecting as needed."""
        backoff = _INITIAL_BACKOFF_S
        while True:
            # Reset per iteration; ``_connect_once`` flips it to True only if
            # the session stayed up at least ``_MIN_HEALTHY_SESSION_S`` (subscribe
            # success alone is not enough — see _connect_once / that constant).
            self._established = False
            try:
                await self._connect_once()
                # _connect_once returns cleanly only on graceful close.
                # That is unusual; treat it like a transient failure so
                # we do reconnect rather than exit the daemon. We mark
                # disconnect + reconnect for symmetry with the exception
                # branches so /metrics' reconnects_last_hour is accurate.
                state.set_connection(self.name, False)
                state.record_reconnect()
                log.info(
                    "WS closed cleanly, reconnecting after grace",
                    extra=self._disconnect_line(None, backoff),
                )
                # Storm-check the clean-close path too. A provider shedding an
                # over-cap connection sends a CLEAN close (no exception), so a
                # rapid succession of clean closes is exactly how that incident
                # class presents — and must trip the same alert the exception
                # branches do, not slip through silently.
                self._maybe_alert_storm()
            except (
                websockets.ConnectionClosed,
                # Handshake-rejection variants (HTTP 503, 502, 504, etc. on the
                # WS upgrade) inherit from InvalidHandshake. They were
                # previously falling through to the catch-all `except
                # Exception`, which Sentry-captured every retry — a sustained
                # UW outage produced one Sentry event per backoff cycle
                # (~60s). Treat them like a connection drop: warning log +
                # storm alert + backoff, no per-event capture. The storm
                # alert still surfaces the incident while a feed is expected.
                websockets.InvalidHandshake,
            ) as exc:
                state.set_connection(self.name, False)
                state.record_reconnect()
                log.warning(
                    "WS connection unavailable",
                    extra=self._disconnect_line(exc, backoff),
                )
                self._maybe_alert_storm()
            except (TimeoutError, OSError) as exc:
                state.set_connection(self.name, False)
                state.record_reconnect()
                log.warning(
                    "WS transport error",
                    extra=self._disconnect_line(exc, backoff),
                )
                self._maybe_alert_storm()
            except Exception as exc:
                # Anything we didn't anticipate — Sentry it, then keep
                # trying. The daemon must not exit while market hours
                # are live.
                state.set_connection(self.name, False)
                state.record_reconnect()
                capture_exception(
                    exc,
                    tags={"component": "connector"},
                    context={"disconnect": self._disconnect_diag(exc)},
                )

            # Backoff schedule, applied uniformly across the clean-close
            # and every exception branch:
            #
            # - If THIS attempt established a HEALTHY connection (stayed up at
            #   least ``_MIN_HEALTHY_SESSION_S``), reset to the initial 1s so
            #   the NEXT reconnect starts fresh. A connection that streamed for
            #   hours and then dropped should not inherit an escalated backoff
            #   left over from an earlier rough start.
            # - Otherwise (connect/subscribe failed, OR a sub-threshold flap
            #   that subscribed and then dropped near-instantly), sleep the
            #   current backoff and then escalate it toward the cap. This is
            #   the sustained-outage behavior AND the defense against an
            #   over-cap-shed tight reconnect loop: escalation keeps us off a
            #   ~1s hammer when a provider repeatedly accepts joins then closes.
            if self._established:
                backoff = _INITIAL_BACKOFF_S
            # Jitter the SLEEP only — the escalation below still doubles the
            # un-jittered ``backoff`` so the schedule + cap stay exact while
            # the realized wait de-syncs lockstep per-shard reconnects.
            await asyncio.sleep(_jittered_backoff(backoff))
            if not self._established:
                backoff = min(backoff * 2, _MAX_BACKOFF_S)

    def abort(self) -> None:
        """Drop the socket now, with no closing handshake. Safe to call at any time.

        For ``main._shutdown``, after the connector task has been cancelled.
        Cancelling the task starts websockets' closing handshake, and the
        library calls ``transport.abort()`` only when that handshake times out,
        never when it is cancelled. If the handshake is hung, ``run_bounded``
        cancels the task a second time at the step's deadline, which leaves the
        handshake with the socket still open, for as long as UW keeps it. The
        shutdown then releases the lease while this socket is up, and the next
        deploy connects from another host with a socket of ours still counted
        against the token. Aborting the transport here closes it first.

        A no-op before the first connection, and on a transport that is already
        closed.
        """
        ws = self._ws
        if ws is not None:
            ws.transport.abort()

    def force_reconnect(self, reason: str) -> bool:
        """Drop the live socket on purpose, so ``run`` reconnects and re-joins every channel.

        For ``stuck_sockets``: a trade socket that is up but delivers no trades
        while its twin receives, and each connected copy of a trade feed that is
        silent on every copy. The mark goes on the session first, then ``abort`` kills the transport.
        The receive loop raises, and ``run``'s ordinary branch for that logs the
        disconnect, backs off from 1 s and reconnects, as for any drop. The
        disconnect line carries ``forced: <reason>`` (null for a genuine drop), so
        statistics on drops can leave these out. The mark belongs to the session:
        the next attempt starts with a fresh ``_SessionDiag``.

        Returns True when it acted: the receive loop was running and the abort was
        issued. Returns False for a no-op, so the caller can tell a reconnect it
        forced from one it only asked for (``stuck_sockets`` counts only the first).
        A no-op unless the receive loop is running (``_receiving``). A call between
        sessions neither aborts the last, dead socket nor marks the next session's
        drop as forced. It also leaves alone a drop that has already started: when
        the server closes the socket, or the receive loop raises, ``state.connections``
        stays true until ``run`` marks the shard down, after the ``async with`` has
        finished closing, and a mark set in that window would label a genuine drop
        as forced. A call whose abort raises propagates the error and returns nothing.
        """
        if not self._receiving:
            return False
        self._session_diag.forced = reason
        self.abort()
        return True

    async def _connect_once(self) -> None:
        """Open one WS, join channels, drain messages until the socket dies.

        ``state.ws_connected`` only flips to ``True`` AFTER
        ``_subscribe_all`` succeeds — flipping it on TCP/TLS handshake
        completion alone (the obvious place) makes ``/healthz`` lie when
        a typo'd channel name or server-side error frame causes the
        join to fail. The socket would stay open with no data flowing
        and the daemon would report green until the next disconnect.

        ``self._established`` (which ``run`` keys the backoff-reset on) is set
        ONLY in the receive-loop ``finally``, and only if the session stayed up
        at least ``_MIN_HEALTHY_SESSION_S``. Subscribe succeeding does not count
        a session as healthy: an over-cap-shed connection accepts the joins and
        then closes immediately, and we must NOT reset backoff for those flaps.
        """
        self._session_diag = diag = _SessionDiag()
        log.info(
            "connecting to WS",
            extra={"shard": self.name, "channels": self.channels},
        )
        async with websockets.connect(
            settings.ws_url,
            ping_interval=_PING_INTERVAL_S,
            ping_timeout=_PING_TIMEOUT_S,
            max_size=2**22,  # 4 MB; option_trades can carry big arrays
            # UW requires permessage-deflate (HTTP 400 without it from
            # 2026-12-20). It is the library default; naming it keeps a changed
            # default from dropping it without a failing test.
            compression="deflate",
        ) as ws:
            self._ws = ws
            # Stamp the connect time and both socket addresses while the
            # transport is up. The local port is what matches a drop to
            # Railway's network-flow logs.
            diag.connected_at = time.monotonic()
            diag.local_addr = _format_addr(ws.local_address)
            diag.remote_addr = _format_addr(ws.remote_address)
            # Which Cloudflare data centre took this socket, from the handshake.
            diag.cf_ray, diag.cf_colo = _read_cf_ray(ws)
            # The loop's own clock, the one the ``asyncio.sleep`` polls in
            # ``_report_join`` are scheduled on.
            join_started_at = asyncio.get_running_loop().time()
            try:
                await self._subscribe_all(ws)
            except Exception as exc:
                # Subscribe failed — leave ws_connected False so /healthz
                # reflects reality and the run() loop reconnects with a
                # fresh handshake on the next iteration. Re-raise so the
                # surrounding try/except in run() bumps the reconnect
                # counter and applies the backoff.
                log.warning(
                    "WS subscribe failed; reconnecting",
                    extra={"err": str(exc)},
                )
                capture_exception(
                    exc,
                    tags={"component": "connector", "stage": "subscribe"},
                )
                raise
            state.set_connection(self.name, True)
            log.info(
                "WS connected, awaiting messages",
                extra={"shard": self.name, "cf_ray": diag.cf_ray, "cf_colo": diag.cf_colo},
            )
            # Monotonic clock so a wall-clock adjustment (NTP step) can't make a
            # short session look healthy or vice-versa.
            session_start = time.monotonic()
            # Self-healing re-subscribe runs concurrently with the receive loop
            # on the same socket (websockets >=12 allows concurrent send+recv).
            # Cancelled in the finally when the socket drops — the next connect
            # re-subscribes from scratch, so a stale reconcile must not linger.
            reconcile_task = asyncio.create_task(
                self._reconcile_subscriptions(ws),
                name=f"reconcile:{self.name}",
            )
            # Logs this shard's join once its acks are in (or the wait for them is
            # over). Tied to the socket like the reconcile task, and cancelled with
            # it: a drop before then logs no join line, and none outlives it.
            join_task = asyncio.create_task(
                self._report_join(join_started_at),
                name=f"join-summary:{self.name}",
            )
            # One trace lookup for this session, in the background: it waits on the
            # network for up to egress's timeout, and neither the receive loop nor
            # anything before it may wait with it. Tied to the socket like the two
            # tasks above, so a drop or a shutdown cancels it and none outlives it.
            egress_task = asyncio.create_task(
                self._lookup_egress(diag),
                name=f"egress-trace:{self.name}",
            )
            # Frame stats for the disconnect log, kept in locals on the hot path
            # (an int bump and a clock read per frame, no await, no log) and
            # copied to ``diag`` in the finally.
            frames = 0
            last_frame_at: float | None = None
            # The per-socket counters see every frame with that same clock read.
            # A new connection starts no gap: none is measured across a reconnect.
            on_frame = self._stats.on_frame
            self._stats.session_start(session_start)
            # Empty unless this socket has shadow channels: then no frame matches.
            shadow_prefixes = self._shadow_prefixes
            shadow_prefixes_bytes = self._shadow_prefixes_bytes
            try:
                self._receiving = True
                async for raw in ws:
                    frames += 1
                    last_frame_at = now = time.monotonic()
                    # Hand off to the router via a bounded queue. We never
                    # ``await`` here — the WS receive task must never block
                    # on parsing or dispatch (those run on the router task).
                    # On overflow, drop the oldest frame to make room: under
                    # sustained overload we'd rather lose stale ticks than
                    # back up the OS receive buffer.
                    # A shadow channel's frame goes to the comparison instead,
                    # which loses the new frame when full, counts it and warns.
                    if raw.startswith(
                        shadow_prefixes if isinstance(raw, str) else shadow_prefixes_bytes
                    ):
                        try:
                            self._shadow_queue.put_nowait(raw)
                        except asyncio.QueueFull:
                            state.handler("net_flow").mirror_frames_dropped += 1
                            rate_limited_log.warning(
                                scope="connector",
                                kind="shadow_queue_full",
                                key=self.name,
                                message="net_flow shadow queue full; frame dropped",
                                extra={"shard": self.name},
                            )
                    else:
                        try:
                            self._receive_queue.put_nowait(raw)
                        except asyncio.QueueFull:
                            try:
                                self._receive_queue.get_nowait()
                            except asyncio.QueueEmpty:
                                pass
                            else:
                                # task_done() balances the get_nowait we just did
                                # so receive_queue.join() (if anyone calls it)
                                # stays correct.
                                self._receive_queue.task_done()
                            # Should be impossible — we just made room — but
                            # defensive in case another producer ever exists.
                            # Log if it ever does happen so we don't drop frames
                            # silently in an "impossible" branch.
                            try:
                                self._receive_queue.put_nowait(raw)
                            except asyncio.QueueFull:
                                log.warning(
                                    "receive_queue overflow even after eviction — dropping new frame",
                                )
                            state.receive_queue_drops += 1
                    # After the handoff, so the diagnostics can never delay a frame.
                    on_frame(raw, now)
            finally:
                self._receiving = False
                # Hand the session's frame stats and close frames to the
                # disconnect log line ``run`` emits next.
                diag.frames = frames
                diag.last_frame_at = last_frame_at
                diag.close_rcvd = ws.protocol.close_rcvd
                diag.close_sent = ws.protocol.close_sent
                # Treat the session as healthy (→ reset backoff in ``run``)
                # ONLY if it stayed up long enough. Runs on both the clean
                # ``async for`` exit and an exception unwinding through here
                # (e.g. ConnectionClosed), so a sub-threshold flap that
                # subscribed then dropped near-instantly leaves _established
                # False and the backoff escalates.
                session_dur = time.monotonic() - session_start
                self._established = session_dur >= _MIN_HEALTHY_SESSION_S
                reconcile_task.cancel()
                join_task.cancel()
                egress_task.cancel()
                # gather() hands back each task's own CancelledError as a result.
                # Suppressing CancelledError around a plain await would also
                # swallow a shutdown cancel that lands here, and the connector
                # would reconnect instead of stopping.
                await asyncio.gather(reconcile_task, join_task, egress_task, return_exceptions=True)

    async def _subscribe_all(self, ws) -> None:
        """Send a join frame for every configured channel.

        Joins are paced by ``_JOIN_PACING_S`` so a large universe (~150
        channels via the Lottery shorthands) doesn't fire its entire join
        burst in one event-loop tick — a server-side join-rate throttle
        would otherwise drop some frames, leaving those channels silently
        unsubscribed. Pacing goes BETWEEN frames, not after the last one,
        so a single-channel subscribe adds no delay.
        """
        for i, ch in enumerate(self.channels):
            if i > 0:
                await asyncio.sleep(_JOIN_PACING_S)
            await self._send_join(ws, ch)
            # Subscription is pending until the server's ok ack arrives;
            # router flips this flag when it sees the ack. A shadow channel's
            # ack never reaches the router, so its flag stays as it is.
            if ch not in self._shadow_channels:
                state.channel(ch).subscribed = False
            # Debug, not info: one per channel, all in about a second (see
            # _JOIN_SUMMARY_POLL_S). ``_report_join`` logs the shard's result.
            log.debug("sent join frame", extra={"channel": ch})

    def _flagged_channels(self) -> list[str]:
        """This shard's channels whose ``subscribed`` flag it owns: all but the shadow ones.

        The flag is per channel name. A shadow channel's is the writing socket's
        alone: an ack on this socket would otherwise mark a join that one lost as
        done, and its ticks would stop until its next reconnect.
        """
        return [ch for ch in self.channels if ch not in self._shadow_channels]

    async def _report_join(self, started_at: float) -> None:
        """Log this shard's join once: every channel acked, or the wait for acks over.

        ``started_at`` is the loop time the joins began going out. The wait is the
        one ``_reconcile_subscriptions`` already gives the acks
        (``_RESUBSCRIBE_INITIAL_DELAY_S``), so this adds no timeout of its own: the
        reconcile pass re-sends what is still unacked right after, and this line
        names it.

        Reads ``state.channel(ch).subscribed``, the flag the router sets on an ack
        and ``_reconcile_once`` reads, and keeps nothing of its own. A join that is
        never answered, one lost on the wire and one UW refuses with an error frame
        look the same here: the flag stays False. The unacked channels are named in
        ONE warning for the shard (a shard holds at most ``PER_CONN_MAX`` channels),
        not one line each, so a shard that fails whole cannot repeat the burst this
        line replaces.

        The flag is per channel name, not per socket (see the README's mirror
        sockets): an ``option_trades`` channel acked on the twin socket counts as
        acked here. Shadow channels are neither counted nor named
        (``_flagged_channels``).
        """
        loop = asyncio.get_running_loop()
        deadline = started_at + _RESUBSCRIBE_INITIAL_DELAY_S
        channels = self._flagged_channels()
        while True:
            unacked = [ch for ch in channels if not state.channel(ch).subscribed]
            now = loop.time()
            if not unacked or now >= deadline:
                break
            await asyncio.sleep(min(_JOIN_SUMMARY_POLL_S, deadline - now))
        fields = {
            "shard": self.name,
            "channels": len(channels),
            "acked": len(channels) - len(unacked),
            "elapsed_s": round(now - started_at, 1),
        }
        if unacked:
            log.warning("shard join incomplete", extra={**fields, "unacked": unacked})
        else:
            log.info("shard joined", extra=fields)

    async def _lookup_egress(self, diag: _SessionDiag) -> None:
        """Look up this session's egress address once and record it on ``diag``.

        Runs as a task beside the receive loop (see ``_connect_once``). On success it
        stores ``egress_ip``, ``trace_colo`` and ``trace_loc`` on ``diag``, the record
        of THIS session (not ``self._session_diag``, which the next session replaces),
        and logs one "egress trace" line. That line names the trace's colo and the
        socket's own: the trace is a separate TCP connection, so the two can differ.

        A failure (timeout, a refused or reset connection, a non-200, a body over the
        4 KiB cap, a body with no valid ``ip=``) stores nothing and logs one
        rate-limited WARNING naming the shard and the error's type, and the disconnect
        line says ``egress_ip: null``. A valid ``ip=`` is an address with no IPv6 scope
        id: ``fe80::1%eth0`` is rejected like any other non-address. No retry:
        the next session looks again, and the lookup is a diagnostic, so it never
        becomes a Sentry event (the logging integration sends no warnings, and nothing
        here captures). Rate-limited per shard (the shard names are a closed set), so
        one shard failing on every reconnect does not repeat itself every few seconds
        and another shard's failure still shows.

        A cancel (the session ended, or shutdown) is not a failure: ``CancelledError``
        is not an ``Exception``, so it passes through untouched.
        """
        try:
            trace = await egress.lookup(egress.trace_url(settings.ws_url))
        except Exception as exc:
            rate_limited_log.warning(
                scope="connector",
                kind="egress_trace_failed",
                key=self.name,
                message="egress trace lookup failed",
                extra={
                    "shard": self.name,
                    "exc_type": type(exc).__name__,
                    # Our own fixed text for a non-200, a body over the cap or a body
                    # with no valid ip (including an IPv6 scope id); the network's
                    # errors are named by type alone.
                    "err": str(exc) if isinstance(exc, egress.TraceError) else None,
                },
            )
            return
        diag.egress_ip = trace.ip
        diag.trace_colo = trace.colo
        diag.trace_loc = trace.loc
        log.info(
            "egress trace",
            extra={
                "shard": self.name,
                "egress_ip": trace.ip,
                "trace_colo": trace.colo,
                "trace_loc": trace.loc,
                "cf_colo": diag.cf_colo,
            },
        )

    async def _send_join(self, ws, channel: str) -> None:
        """Send one join frame for ``channel`` as a WS TEXT frame.

        MUST be TEXT (opcode 0x1), not BINARY (0x2): UW's server only reads
        join control messages from text frames and silently drops binary ones.
        ``orjson.dumps()`` returns bytes (which the websockets lib would send as
        BINARY) so we ``.decode()`` to str. Does NOT touch the ``subscribed``
        flag — callers own that (``_subscribe_all`` marks pending; the reconcile
        loop leaves it as-is so a concurrently-arriving ack isn't clobbered).
        """
        frame = orjson.dumps({"channel": channel, "msg_type": "join"}).decode()
        await ws.send(frame)

    async def _reconcile_once(self, ws) -> list[str]:
        """Re-send joins for THIS shard's channels still unacked. One pass.

        Returns the channels re-joined (empty when all are subscribed) so the
        loop / tests can observe what was healed. Only re-joins channels in
        ``self.channels`` — never another shard's, nor a shadow channel
        (``_flagged_channels``) — and never resets the ``subscribed`` flag, so an
        ack arriving mid-pass still wins. The router flips ``subscribed=True``
        when each re-join's ack returns.
        """
        stuck = [ch for ch in self._flagged_channels() if not state.channel(ch).subscribed]
        if not stuck:
            return []
        log.warning(
            "re-sending joins for stuck channels",
            extra={
                "shard": self.name,
                "stuck_count": len(stuck),
                "sample": stuck[:10],
            },
        )
        for i, ch in enumerate(stuck):
            if i > 0:
                await asyncio.sleep(_JOIN_PACING_S)
            await self._send_join(ws, ch)
        return stuck

    async def _reconcile_subscriptions(self, ws) -> None:
        """Periodically self-heal stuck subscriptions while connected.

        Runs as a sibling task to the receive loop on the same socket. After an
        initial delay (so the connect-time join burst's acks can land), it
        re-joins any of this shard's still-unacked channels every
        ``_RESUBSCRIBE_INTERVAL_S``. A ``ConnectionClosed`` mid-pass means the
        socket dropped — return so the stale cycle ends; ``run`` reconnects and
        re-subscribes from scratch. Cancelled by ``_connect_once`` on drop.
        """
        await asyncio.sleep(_RESUBSCRIBE_INITIAL_DELAY_S)
        while True:
            try:
                await self._reconcile_once(ws)
            except websockets.ConnectionClosed:
                return
            await asyncio.sleep(_RESUBSCRIBE_INTERVAL_S)

    def _disconnect_diag(self, exc: BaseException | None) -> dict[str, object]:
        """Fields ``run`` reports once per disconnect: on the log line, or as
        Sentry context from the catch-all branch.

        ``exc`` is None for a clean close. websockets raises a
        ``ConnectionClosedError`` *from* the transport error that killed the
        socket (``raise close_exc from recv_exc``), so ``__cause__`` is where a
        reset, TLS error or timeout shows up. It is None after a bare TCP EOF.
        ``__context__`` is the fallback for an exception raised inside an
        ``except`` without ``from``. It is skipped after ``raise ... from None``,
        which websockets uses to hide an irrelevant inner error (e.g. the
        ``KeyError`` behind a missing handshake header).

        Never includes ``settings.ws_url``. The two exception-text fields are
        token-scrubbed here as well as by the JSON formatter, because an
        exception message can embed the URL and its ``?token=``.
        """
        diag = self._session_diag
        now = time.monotonic()
        if isinstance(exc, websockets.ConnectionClosed):
            close_rcvd, close_sent = exc.rcvd, exc.sent
        else:
            close_rcvd, close_sent = diag.close_rcvd, diag.close_sent
        cause = None
        if exc is not None:
            cause = exc.__cause__
            if cause is None and not exc.__suppress_context__:
                cause = exc.__context__
        session_s = None
        if diag.connected_at is not None:
            session_s = round(now - diag.connected_at, 3)
        return {
            "shard": self.name,
            "exc_type": type(exc).__name__ if exc is not None else None,
            "err": scrub_log_tokens(str(exc)) if exc is not None else None,
            "close_rcvd": _close_info(close_rcvd),
            "close_sent": _close_info(close_sent),
            "cause_type": type(cause).__name__ if cause is not None else None,
            "cause": scrub_log_tokens(repr(cause)) if cause is not None else None,
            "cause_errno": cause.errno if isinstance(cause, OSError) else None,
            "session_s": session_s,
            # None, not 0, when the socket never opened: "never connected"
            # stays distinct from "connected, received nothing".
            "frames": diag.frames if session_s is not None else None,
            "since_last_frame_s": (
                round(now - diag.last_frame_at, 3) if diag.last_frame_at is not None else None
            ),
            "local_addr": diag.local_addr,
            "remote_addr": diag.remote_addr,
            "cf_ray": diag.cf_ray,
            "cf_colo": diag.cf_colo,
            "forced": diag.forced,
        }

    def _disconnect_line(self, exc: BaseException | None, backoff: float) -> dict[str, object]:
        """The ``extra`` of a disconnect log line: the diagnostics plus ``backoff``.

        Adds the egress IP, which only a log line may carry. ``_disconnect_diag``
        also goes to Sentry as context from the catch-all branch, and the address
        stays out of Sentry, so it is added here and not there. It is None when the
        session's lookup had not finished (or failed) before the drop.
        """
        return {
            **self._disconnect_diag(exc),
            "egress_ip": self._session_diag.egress_ip,
            "backoff": backoff,
        }

    def _maybe_alert_storm(self) -> None:
        """Raise a Sentry error if reconnects pile up while a futures feed is expected.

        The reconnect times are process-global, so with N sharded connections the
        count covers ALL shards. Scale the threshold by the shard count
        (``_RECONNECT_STORM_THRESHOLD`` per shard) so routine independent
        per-shard reconnect churn doesn't trip a storm alert tuned for a single
        socket — a real storm still crosses N*base quickly.

        Inside a feed window the count is the reconnects of the last
        ``RECONNECT_HORIZON``, none from before the window opened; the event
        carries it as ``reconnects_last_hour``. Outside one, a count at the
        threshold over the plain horizon is one throttled warning line, with no
        alert and no stamp.

        At most one alert per ``RECONNECT_HORIZON``, process-wide (see the
        "Storm alert window" comment right under ``_RECONNECT_STORM_THRESHOLD``,
        near the top). A check below the threshold does not start the window.
        """
        threshold = _RECONNECT_STORM_THRESHOLD * max(1, len(settings.channel_shards))
        now_utc = datetime.now(UTC)
        start = feed_window_start(now_utc)
        if start is None:
            count = state.reconnects_last_hour()
            if count >= threshold:
                rate_limited_log.warning(
                    scope="connector",
                    kind="reconnect_storm_off_hours",
                    message="reconnect storm while no futures feed is expected; no alert",
                    extra={"count": count, "threshold": threshold},
                )
            return
        count = state.reconnects_since(max(now_utc - state_module.RECONNECT_HORIZON, start))
        if count < threshold:
            return
        now = time.monotonic()
        last = state.storm_alerted_at
        if last is not None and now - last < state_module.RECONNECT_HORIZON.total_seconds():
            return
        state.storm_alerted_at = now
        capture_message(
            "uw-stream reconnect storm",
            level="error",
            tags={"component": "connector"},
            context={"reconnects_last_hour": count, "threshold": threshold},
        )
