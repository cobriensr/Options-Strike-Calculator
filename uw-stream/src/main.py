"""uw-stream entrypoint.

Wires up Sentry → DB pool → handlers → router → connector → health server,
then awaits everything concurrently. Exits cleanly on SIGTERM (Railway
graceful shutdown signal) or SIGINT.

Adding a new channel: register its name → handler-class entry in
``channel_registry.py``. ``_build_handlers`` here picks it up
automatically (one instance per handler class, shared across every
channel that maps to the same class).
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
from collections.abc import Awaitable, Callable, Sequence
from datetime import datetime
from uuid import uuid4

import aiohttp

import memory_stats
import notify
import socket_stats
from archive import PeriscopeArchive, archive_config
from auth import report_weak_secrets
from bounded import run_bounded
from channel_registry import handler_class_for_channel
from config import settings
from connector import Connector
from db import close_pool, init_pool
from drop_reporter import run_drop_reporter
from futures_silence import run_futures_silence_watch
from handlers.base import DRAIN_DEADLINE_S, Handler
from handlers.flow_alerts import FlowAlertsHandler
from handlers.gex_strike_expiry import GexStrikeExpiryHandler
from handlers.net_flow import NetFlowHandler
from handlers.off_lit_trades import OffLitTradesHandler
from handlers.periscope import PeriscopeHandler
from health import run_server
from logger_setup import log
from pipeline_stats import run_pipeline_stats
from rollups import RowsSource, run_rollups
from router import Router
from sentry_setup import capture_exception, capture_message, init_sentry
from state import state
from stuck_sockets import run_stuck_socket_watchdog
from subscription_watchdog import run_subscription_watchdog
from ws_lease import WsLease

# Total request budget for the lease's dedicated aiohttp session. Upstash
# REST round-trips are sub-100ms; 5s gives generous headroom for a slow
# acquire/renew without letting a wedged request hang the daemon. Mirrors
# notify.py's single-purpose ClientTimeout(total=…) style.
_LEASE_HTTP_TIMEOUT_S = 5.0

# The longest each step of the shutdown may take, in the order they run.
# Railway SIGKILLs the container RAILWAY_DEPLOYMENT_DRAINING_SECONDS (40, a
# Railway service variable) after SIGTERM and the steps run one after another,
# so each has its own bound. They sum to 36.5 s, but _run's finally runs
# release_lease a second time after _shutdown (a no-op unless that step
# wedged), so the worst case is 37.5 s plus the 2 s Sentry flush at interpreter
# exit, 39.5 s:
# tests/test_handlers.py::test_drain_deadline_fits_railway_draining_seconds
# pins it. A step that overruns is abandoned (bounded.run_bounded) and
# reported to Sentry, and the next step runs.
_SHUTDOWN_STEP_TIMEOUTS_S: dict[str, float] = {
    # Connector close handshakes, all at once. websockets' own close timeout is
    # 10 s; a normal close takes one round trip.
    "stop_producers": 1.5,
    # One Upstash CAS-DEL (sub-100 ms) and closing its session. The lease
    # session's 5 s ClientTimeout (_LEASE_HTTP_TIMEOUT_S) is for acquire/renew.
    "release_lease": 1.0,
    # Every handler's drain() at once. Each enforces this itself (see
    # Handler.drain), so _shutdown does not wrap the step again. 30 s covers one
    # full asyncpg command_timeout for the final flush.
    "drain_handlers": DRAIN_DEADLINE_S,
    # notify.drain_pending (bounds itself at 2 s), then closing the HTTP session.
    "flush_notifications": 2.5,
    # Cancelling the health server (aiohttp waits on in-flight requests, up to
    # 60 s by default), the watchdog, the drop reporter's final report, ...
    "cancel_background": 0.5,
    # Last, in _run's finally. asyncpg's pool.close() waits for every acquired
    # connection to be released, and a drain flush abandoned at its deadline
    # may still hold one.
    "close_pool": 1.0,
}

# Bounded buffer between the connector (WS receive) and the router
# (parse + dispatch). At ~10k msgs/sec peak this gives ~1s of headroom
# before drop-oldest kicks in. Override via WS_RECEIVE_QUEUE_SIZE for
# load testing without a code change.
RECEIVE_QUEUE_SIZE = 10_000

# The net_flow mirror's frames waiting for their comparison (WS_REDUNDANT_NET_FLOW in
# ``shadow``). A full queue drops the new frame and counts it
# (``mirror_frames_dropped``).
_NET_FLOW_SHADOW_QUEUE_SIZE = 10_000

# The global futures channel: its handler's frame stamps and the socket that joins it are
# what the futures-silence watch reads.
_FUTURES_CHANNEL = "futures_trades"


def _receive_queue_size() -> int:
    """Read WS_RECEIVE_QUEUE_SIZE env var or fall back to the default."""
    raw = os.environ.get("WS_RECEIVE_QUEUE_SIZE")
    if raw is None or not raw.strip():
        return RECEIVE_QUEUE_SIZE
    try:
        value = int(raw)
    except ValueError:
        log.warning(
            "ignoring invalid WS_RECEIVE_QUEUE_SIZE",
            extra={"value": raw, "fallback": RECEIVE_QUEUE_SIZE},
        )
        return RECEIVE_QUEUE_SIZE
    if value <= 0:
        log.warning(
            "ignoring non-positive WS_RECEIVE_QUEUE_SIZE",
            extra={"value": raw, "fallback": RECEIVE_QUEUE_SIZE},
        )
        return RECEIVE_QUEUE_SIZE
    return value


def _build_handlers(channels: list[str]) -> dict[str, Handler]:
    """Map channel name → handler instance.

    Channel-name → handler-class lookups go through ``channel_registry``
    (the single source of truth — see that module's docstring). Every
    channel sharing a handler class also shares a single handler
    INSTANCE so the queue, batch, and DB write loop are pooled (e.g. one
    OptionTradesHandler services every ``option_trades:<TICKER>``
    subscription, so backpressure applies across the universe rather
    than per-ticker).

    Raises ``RuntimeError`` if a channel slips past
    ``Settings._validate_channels_known`` somehow — defense in depth, not
    the primary error surface.
    """
    instances: dict[type[Handler], Handler] = {}
    selected: dict[str, Handler] = {}
    for ch in channels:
        try:
            handler_cls = handler_class_for_channel(ch)
        except KeyError as exc:
            raise RuntimeError(
                f"WS_CHANNELS contains {ch!r} but no handler is registered "
                "in channel_registry.py. This should have been rejected "
                "at Settings() construction — file a bug."
            ) from exc
        if handler_cls not in instances:
            instance = handler_cls()
            instances[handler_cls] = instance
            # One line per handler, with the capacity it really has: a handler may
            # set its own queue size and flush concurrency (the shared option-trade
            # handler holds 200,000 and writes two batches at once), so the boot
            # line for the WS_QUEUE_SIZE setting does not say.
            log.info(
                "handler built",
                extra={
                    "handler": instance.name,
                    "first_channel": ch,
                    "queue_size": instance.queue.maxsize,
                    "flush_concurrency": instance.flush_concurrency,
                },
            )
        selected[ch] = instances[handler_cls]
        state.channel(ch).subscribed = False
    return selected


def _net_flow_handler(handlers: dict[str, Handler]) -> NetFlowHandler | None:
    """The handler every ``net_flow:`` channel shares; None if there is no such channel.

    ``handlers`` is keyed by channel (``net_flow:SPY``, ...), never by family, so the
    handler is found by type.
    """
    return next((h for h in handlers.values() if isinstance(h, NetFlowHandler)), None)


def _net_flow_mark(handlers: dict[str, Handler]) -> Callable[[], datetime | None] | None:
    """How far the net-flow handler has written, as a callable; None if no ``net_flow:`` channel.

    The callable reads ``flushed_through`` each time it is called: the live value, not one
    taken at boot.
    """
    net_flow = _net_flow_handler(handlers)
    if net_flow is None:
        return None
    return lambda: net_flow.flushed_through


def _flow_alerts_mark(handlers: dict[str, Handler]) -> Callable[[], datetime | None] | None:
    """When the flow-alerts handler last wrote a row, as a callable; None if no such channel.

    The handler is found by type, as in ``_net_flow_handler``. The callable reads
    ``last_written_at`` each time it is called: the live value, not one taken at boot.
    """
    flow_alerts = next((h for h in handlers.values() if isinstance(h, FlowAlertsHandler)), None)
    if flow_alerts is None:
        return None
    return lambda: flow_alerts.last_written_at


def _row_sources(handlers: dict[str, Handler]) -> list[RowsSource]:
    """The tables the rollups rows watches cover: dark pool, then gex, each one if joined.

    The handler is found by type, as in ``_net_flow_handler``, and carries every channel that
    maps to it (sorted, whatever the order ``handlers`` was built in): the watch reads the
    newest frame over them. A table whose handler is not joined has no source, and so no
    watch. The watch reads ``last_written_at`` live from the handler, not a value taken at
    boot.
    """
    sources: list[RowsSource] = []
    for handler_type in (OffLitTradesHandler, GexStrikeExpiryHandler):
        joined = {ch: h for ch, h in handlers.items() if isinstance(h, handler_type)}
        if joined:
            sources.append(
                RowsSource(handler=next(iter(joined.values())), channels=tuple(sorted(joined)))
            )
    return sources


def _bind_periscope_reconnect(
    handlers: dict[str, Handler],
    shards: Sequence[Sequence[str]],
    connectors: Sequence[Connector],
) -> None:
    """Give each Periscope handler the ``force_reconnect`` of the connector holding its channel.

    The handler heals a feed that is connected but silent by dropping its own
    socket (a rejoin makes UW restart the current snapshot). It binds only when
    every channel on that shard starts with ``periscope:``, so nothing else
    reconnects with it, and ``stuck_sockets`` cannot do this: it acts only on trade
    shards that have a twin. A shard that also holds another channel is not bound,
    because a forced reconnect would drop that feed too: the four global channels
    fold onto the first family shard with room (``Settings.channel_shards``), and one
    more Lottery ticker or global would put them on Periscope's. Such a shard sends
    one ``periscope_shared_shard`` event at boot (``capture_message`` also logs it),
    and the handler's own "no reconnect bound" line then shows when it goes silent.
    ``shards`` and ``connectors`` are parallel, as ``_run`` builds them. Only the
    first shard holding a channel is considered: it is bound there or reported.
    No other handler gains a ``reconnect``.
    """
    reported: set[int] = set()
    for channel, handler in handlers.items():
        if not isinstance(handler, PeriscopeHandler):
            continue
        for index, (shard, connector) in enumerate(zip(shards, connectors, strict=True)):
            if channel not in shard:
                continue
            others = [c for c in shard if not c.startswith("periscope:")]
            if not others:
                handler.reconnect = connector.force_reconnect
            elif index not in reported:
                reported.add(index)
                capture_message(
                    "uw-stream periscope shares a shard: the silent-feed self-heal is off",
                    level="error",
                    tags={"component": "main", "alert": "periscope_shared_shard"},
                    context={"shard_index": index, "other_channels": others},
                )
            break


def _start_archive(handlers: dict[str, Handler]) -> PeriscopeArchive | None:
    """Start the Periscope R2 archive and bind it to every Periscope handler; None when off.

    Off, with one line saying why, when R2 is not configured (no variable set: INFO)
    or when a configured service has no ``periscope:`` channel (INFO). A partial or
    malformed set of R2 variables is an error event naming the variables
    (``alert=periscope_archive_config``): the archive stays off but the feeds boot.

    The archive must never stop the other feeds booting, so the whole body runs inside
    a ``try``: an exception is reported (``stage=archive_start``), every handler this
    call bound is unbound and a started archive is stopped, so nothing is left
    submitting to a half-started one, and None comes back. The archive is built and
    started before any handler is bound.
    """
    archive: PeriscopeArchive | None = None
    bound: list[PeriscopeHandler] = []
    try:
        config, problems = archive_config(
            {
                "R2_ACCESS_KEY_ID": settings.r2_access_key_id.get_secret_value(),
                "R2_SECRET_ACCESS_KEY": settings.r2_secret_access_key.get_secret_value(),
                "R2_ENDPOINT_URL": settings.r2_endpoint_url,
                "R2_BUCKET_FULLTAPE": settings.r2_bucket_fulltape,
            }
        )
        if config is None:
            if problems:
                capture_message(
                    "uw-stream periscope archive off: R2 variables missing or invalid",
                    level="error",
                    tags={"component": "main", "alert": "periscope_archive_config"},
                    context={"problems": problems},
                )
            else:
                log.info("periscope archive off: R2 not configured")
            return None
        # One instance serves every periscope:<TICKER> channel; bind it once.
        unique = {id(h): h for h in handlers.values()}.values()
        periscope = [h for h in unique if isinstance(h, PeriscopeHandler)]
        if not periscope:
            log.info("periscope archive off: no periscope channel")
            return None
        archive = PeriscopeArchive(config)
        archive.start()
        for handler in periscope:
            handler.archive = archive
            bound.append(handler)
        memory_stats.register_gauge("periscope_archive.queued_bytes", archive.queued_bytes)
        log.info(
            "periscope archive on",
            extra={"writer_id": archive.writer_id, "bucket": config.bucket},
        )
        return archive
    except Exception as exc:
        capture_exception(exc, tags={"component": "main", "stage": "archive_start"})
        for handler in bound:
            handler.archive = None
        if archive is not None:
            # Best effort: the failure is reported above, and the worker must not outlive it.
            with contextlib.suppress(Exception):
                archive.stop()
        return None


def _futures_socket(connectors: Sequence[Connector]) -> Connector:
    """The connector whose shard joins ``futures_trades``: the futures-silence watch's socket.

    Every configured channel lands on exactly one shard (``Settings.channel_shards``), so one
    always exists when the channel has a handler. If none did, boot fails here and says why,
    as ``_build_handlers`` does for a channel with no handler.
    """
    for connector in connectors:
        if _FUTURES_CHANNEL in connector.channels:
            return connector
    raise RuntimeError(
        f"{_FUTURES_CHANNEL} has a handler but no connector joins it. Every channel should "
        "land on a shard (Settings.channel_shards): file a bug."
    )


def _report_net_flow_mirror() -> None:
    """File the boot events about the ``net_flow`` mirror (``WS_REDUNDANT_NET_FLOW``).

    A switch value that is none of the three reads as ``off``, and a mirror that was
    asked for but has no shard to ride is left out. Neither stops the feeds booting,
    so each is an error event: a log line alone files none.
    """
    if not settings.net_flow_mirror_setting_understood:
        capture_message(
            "uw-stream WS_REDUNDANT_NET_FLOW not understood",
            level="error",
            tags={"component": "stuck_sockets", "alert": "net_flow_mirror_bad_setting"},
            context={"value": settings.ws_redundant_net_flow},
        )
    if (
        settings.net_flow_mirror_mode != "off"
        and settings.net_flow_mirror_tickers < settings.net_flow_mirror_wanted
    ):
        shards = settings.channel_shards
        capture_message(
            "uw-stream net_flow mirror skipped",
            level="error",
            tags={"component": "stuck_sockets", "alert": "net_flow_mirror_skipped"},
            context={"shard_count": len(shards), "shard_sizes": [len(s) for s in shards]},
        )


async def _run() -> None:
    init_sentry()
    # A short metrics token is a weak lock, not a broken service: report it and
    # keep booting. After init_sentry, so the report files an event.
    report_weak_secrets()
    _report_net_flow_mirror()
    log.info(
        "uw-stream starting",
        extra={
            "channels": settings.channels,
            # The WS_QUEUE_SIZE default. A handler may set its own (the shared
            # option-trade handler holds 200,000): _build_handlers logs each
            # handler's real capacity.
            "default_queue_size": settings.ws_queue_size,
            "batch_size": settings.ws_batch_size,
            "batch_interval_ms": settings.ws_batch_interval_ms,
            "policy": settings.ws_backpressure_policy,
        },
    )

    # Install signal handlers for clean Railway shutdown, BEFORE the boot database
    # check and the lease wait: both can wait out an outage, and on PID 1 a SIGTERM
    # with no handler is ignored, so the wait would run on to Railway's SIGKILL.
    # SIGTERM is what Railway sends on deploy / restart; SIGINT is for local Ctrl-C.
    #
    # ``lease_lost`` distinguishes the two shutdown triggers: a confirmed
    # lease loss (set below via on_lost) must exit NON-ZERO so Railway's
    # ON_FAILURE policy restarts the container and it re-acquires the lease;
    # a normal SIGTERM (deploy supersession) leaves ``lease_lost`` unset →
    # clean exit 0 (no restart loop on every deploy). Created before
    # ``stop`` so the on_lost callback can set both.
    lease_lost = asyncio.Event()
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        # add_signal_handler is unavailable on Windows; fine to skip
        # because this runs in macOS dev and Linux containers only.
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop.set)

    # None means ``stop`` was set before the database answered (a deploy that
    # superseded this process during a Neon outage): no pool, no lease, no socket,
    # and a clean exit 0 so Railway does not restart it.
    if await init_pool(stop=stop) is None:
        log.info("stopped before the database answered; exiting")
        return

    # Acquire the WS connection lease BEFORE building any Connector, so a
    # booting deploy waits for the prior generation to release (or for its
    # TTL to lapse) before opening any UW socket — never exceeding UW's
    # 10-connection cap during the Railway handoff. The lease owns its own
    # aiohttp session (independent of notify's) so its lifetime is bound to
    # the lease, not the push path. ``lease``/``lease_session`` stay None
    # when the kill switch (WS_LEASE_ENABLED=false) is off.
    #
    # Everything after the lease is created lives inside the try so the
    # finally is GUARANTEED to release a held lease and close the session +
    # pool on ANY exit path — not just graceful shutdown. The three paths that
    # bypass _shutdown and would otherwise leak are: (1) acquire giving up
    # without the lease, either on its timeout (SystemExit) or because
    # ``stop`` was set while it waited (a clean return). An Upstash error
    # alone is not one: acquire waits those out. (2) acquire taking the lease
    # with ``stop`` already set (a SIGTERM during the last poll): a clean
    # return with the lease HELD and no socket open, which is why the finally
    # must release it. And (3) a crash AFTER a successful acquire but
    # before/within the run loop, which would leave the lease HELD in Upstash
    # and block the next generation's boot for the full TTL. On the normal
    # path _shutdown already released the lease and closed its session;
    # release() no-ops once owns()==False and the closes are guarded, so the
    # finally is idempotent.
    lease: WsLease | None = None
    lease_session: aiohttp.ClientSession | None = None
    lease_renewal: asyncio.Task | None = None
    try:
        if settings.ws_lease_enabled:
            lease_session = aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=_LEASE_HTTP_TIMEOUT_S),
            )
            lease = WsLease(
                session=lease_session,
                base_url=settings.kv_rest_api_url,
                token=settings.kv_rest_api_token,
                key=settings.ws_lease_key,
                instance_id=uuid4().hex,
                ttl_ms=settings.ws_lease_ttl_ms,
                renew_ms=settings.ws_lease_renew_ms,
            )
            log.info(
                "acquiring ws connection lease",
                extra={
                    "key": settings.ws_lease_key,
                    "timeout_s": settings.ws_lease_acquire_timeout_s,
                },
            )
            acquired = await lease.acquire(settings.ws_lease_acquire_timeout_s, stop=stop)
            if not acquired and stop.is_set():
                # A SIGTERM ended the wait (a deploy superseded this process while
                # it waited out an Upstash outage or a held lease): not a wedged
                # peer, so no timeout report and no restart. The finally closes the
                # lease's session and the pool; the lease was never acquired.
                log.info("stopped while acquiring the ws lease; exiting")
                return
            if not acquired:
                # A prior generation still holds the lease past our timeout
                # (likely a wedged old process). We do NOT force-steal —
                # stealing re-introduces the connection overlap the lease
                # exists to prevent. Exit non-zero so Railway restarts and
                # retries once the slot frees; SystemExit(1) propagates
                # through asyncio.run cleanly. The finally tears down the
                # session + pool (the lease was never acquired → no release).
                log.error(
                    "ws lease acquire timed out — refusing to open sockets; "
                    "exiting for Railway to restart + retry",
                    extra={
                        "key": settings.ws_lease_key,
                        "timeout_s": settings.ws_lease_acquire_timeout_s,
                    },
                )
                # SystemExit is a BaseException, so main()'s `except Exception`
                # never sees it — without this the acquire-timeout crash loop is
                # Sentry-silent (AUD-H2). Report explicitly before exiting.
                capture_message(
                    "uw-stream ws lease acquire timed out — exiting for restart",
                    level="error",
                    tags={"component": "main", "reason": "lease_acquire_timeout"},
                    context={
                        "key": settings.ws_lease_key,
                        "timeout_s": settings.ws_lease_acquire_timeout_s,
                    },
                )
                raise SystemExit(1)
            if stop.is_set():
                # A SIGTERM landed during the last poll, which still took the lease. We
                # own the key with no socket open, so building the pipeline only to shut
                # it down is wasted work. Return: the finally releases the lease (the
                # next generation would otherwise wait out the TTL), closes its session
                # and the pool.
                log.info("stopped right after acquiring the ws lease; exiting")
                return

        handlers = _build_handlers(settings.channels)
        router = Router(handlers)
        receive_queue_size = _receive_queue_size()
        receive_queue: asyncio.Queue = asyncio.Queue(maxsize=receive_queue_size)

        # UW caps channels at 50 PER CONNECTION, so the channel universe is
        # sharded across N WS connections (≤45 each). Every connector feeds the
        # SAME receive_queue → one router → shared handlers (the router
        # dispatches by channel name regardless of which socket delivered the
        # frame), so this is purely additive: handlers, router, and DB writes
        # are unchanged. One socket dropping reconnects only its shard; the
        # others keep streaming.
        shards = settings.channel_shards
        # Register every shard's frame counters and link the twin sockets (the
        # two that join the same option_trades channels) before any connector
        # runs, so each can read its twin's ring when it sees a silence.
        socket_stats.configure(shards)
        # In ``shadow`` the mirror shard's copies of the net_flow channels are only
        # compared: its connector hands them to their own queue, which run_shadow
        # reads. Every other connector, and ``live``, feed the router alone.
        mirror_shard = settings.net_flow_mirror_shard
        shadow_queue: asyncio.Queue | None = None
        shadow_channels: frozenset[str] = frozenset()
        if settings.net_flow_mirror_mode == "shadow" and mirror_shard is not None:
            shadow_queue = asyncio.Queue(maxsize=_NET_FLOW_SHADOW_QUEUE_SIZE)
            shadow_channels = frozenset(f"net_flow:{t}" for t in settings.net_flow_mirror_tickers)
        connectors = [
            Connector(
                channels=shard,
                receive_queue=receive_queue,
                name=socket_stats.shard_name(i),
                shadow_channels=shadow_channels if i == mirror_shard else frozenset(),
                shadow_queue=shadow_queue if i == mirror_shard else None,
            )
            for i, shard in enumerate(shards)
        ]
        _bind_periscope_reconnect(handlers, shards, connectors)
        # The R2 archive for Periscope snapshots, bound to its handler before any
        # connector task starts, so no frame reaches the handler unarchived. None when
        # it is off or failed to start; it never stops the feeds booting.
        archive = _start_archive(handlers)
        # Pre-register every shard as down so ws_connected ("all up") and
        # ws_any_connected are honest from boot — without this, the connections
        # dict is empty until the first shard connects, which would read
        # ws_connected=True off a single connected shard (false green).
        for c in connectors:
            state.set_connection(c.name, False)
        log.info(
            "receive queue + shards configured",
            extra={
                "maxsize": receive_queue_size,
                "shard_count": len(connectors),
                "shard_sizes": [len(s) for s in shards],
            },
        )

        # Producers: every connector (WS receive) + the router (parse +
        # dispatch), plus the net_flow mirror's comparison in ``shadow``. These
        # must stop FIRST on shutdown so no new payloads reach the handler queues
        # while their drain loops are emptying them.
        producer_tasks: list[asyncio.Task] = [
            asyncio.create_task(c.run(), name=f"connector:{c.name}") for c in connectors
        ]
        producer_tasks.append(
            asyncio.create_task(router.run(receive_queue), name="router"),
        )
        if shadow_queue is not None:
            # A mirror shard holds net_flow channels, so their handler is in the table.
            net_flow = _net_flow_handler(handlers)
            producer_tasks.append(
                asyncio.create_task(net_flow.run_shadow(shadow_queue), name="net_flow_shadow"),
            )
        # Watches the trade sockets: reconnects one that is up but silent while
        # its twin receives, and, when every copy of a trade feed is silent in
        # market hours, alerts and reconnects every connected copy. It needs the
        # connectors, to call ``force_reconnect`` and to find the trade shards. Created apart from the other background tasks:
        # ``_shutdown`` stops it before the connectors, like the lease renewal.
        stuck_watchdog = asyncio.create_task(
            run_stuck_socket_watchdog({c.name: c for c in connectors}),
            name="stuck_sockets",
        )
        # Emails when a futures root stops getting frames in the CME session, and reconnects
        # the futures socket when the whole feed goes quiet. Only when futures_trades is
        # joined. Kept apart like the watchdog above: ``_shutdown`` stops it first, because
        # the frame stamps it reads freeze once the producers stop.
        futures_handler = handlers.get(_FUTURES_CHANNEL)
        futures_watch: asyncio.Task | None = None
        if futures_handler is not None:
            futures_watch = asyncio.create_task(
                run_futures_silence_watch(futures_handler, _futures_socket(connectors)),
                name="futures_silence",
            )
        # Background services that aren't part of the data pipeline. They sit
        # in the same wait set as the pipeline, so an unexpected death of any
        # of them exits non-zero, and _shutdown cancels them via other_tasks.
        background_tasks: list[asyncio.Task] = [
            asyncio.create_task(run_server(), name="health"),
            asyncio.create_task(run_subscription_watchdog(), name="subscription_watchdog"),
            asyncio.create_task(run_drop_reporter(), name="drop_reporter"),
            asyncio.create_task(run_pipeline_stats(), name="pipeline_stats"),
            asyncio.create_task(
                run_rollups(
                    _net_flow_mark(handlers),
                    _flow_alerts_mark(handlers),
                    row_sources=_row_sources(handlers),
                ),
                name="rollups",
            ),
            stuck_watchdog,
        ]
        if futures_watch is not None:
            background_tasks.append(futures_watch)
        # Spawn one drain task per UNIQUE handler instance — many channels
        # can share one handler (e.g. every option_trades:<TICKER> entry
        # points at the same OptionTradesHandler) so iterating over
        # handlers.items() would spawn duplicate drains on the same queue.
        handler_tasks: list[asyncio.Task] = []
        seen_handlers: set[int] = set()
        for ch_name, handler in handlers.items():
            if id(handler) in seen_handlers:
                continue
            seen_handlers.add(id(handler))
            handler_tasks.append(
                asyncio.create_task(handler.run(), name=f"handler:{handler.name}"),
            )
            log.info(
                "started handler drain",
                extra={"handler": handler.name, "first_channel": ch_name},
            )

        # Renew the lease for the process lifetime. A confirmed loss of
        # ownership (CAS sees another gen's id, or Upstash is unreachable
        # across the full TTL) routes into the SAME graceful-shutdown path as
        # a SIGTERM — the daemon closes its sockets and drains — but ALSO marks
        # ``lease_lost`` so _run exits NON-ZERO afterward, letting Railway
        # restart it to re-acquire when the slot frees. Added after `stop` +
        # `lease_lost` exist so on_lost can set both.
        def _on_lease_lost() -> None:
            lease_lost.set()
            stop.set()

        if lease is not None:
            # Kept apart from the other background tasks: _shutdown stops it
            # before it releases the lease and closes the lease's session.
            lease_renewal = asyncio.create_task(
                lease.run_renewal(on_lost=_on_lease_lost),
                name="ws_lease_renewal",
            )
            background_tasks.append(lease_renewal)

        # Wait for either a signal or any task to die unexpectedly.
        done_task = asyncio.create_task(stop.wait(), name="stop_wait")
        done, _pending = await asyncio.wait(
            [*producer_tasks, *handler_tasks, *background_tasks, done_task],
            return_when=asyncio.FIRST_COMPLETED,
        )

        # Detect unexpected task death. asyncio.wait(FIRST_COMPLETED) wakes on
        # the stop signal OR on any pipeline/background task finishing — and it
        # does NOT retrieve exceptions. Without this, an unhandled crash in the
        # router, a handler drain, the health server or the watchdog would flow
        # straight into graceful shutdown and exit 0; Railway's ON_FAILURE
        # policy then does NOT restart, so ingestion silently stops (the same
        # failure class as the 2026-06-09 lease incident, previously fixed only
        # for the renewal task — AUD-H1). Any non-stop task in `done` is
        # unexpected: these are meant to run until cancelled in _shutdown.
        crashed_tasks = [t for t in done if t is not done_task]
        for t in crashed_tasks:
            exc = t.exception()
            if exc is not None:
                capture_exception(exc, tags={"component": "main", "task": t.get_name()})

        log.info("shutdown initiated", extra={"reason": _describe_done(done)})

        unique_handlers = list({id(h): h for h in handlers.values()}.values())
        await _shutdown(
            producer_tasks=producer_tasks,
            connectors=connectors,
            receive_queue=receive_queue,
            handlers=unique_handlers,
            other_tasks=[*handler_tasks, *background_tasks, done_task],
            lease=lease,
            lease_session=lease_session,
            lease_renewal=lease_renewal,
            stuck_watchdog=stuck_watchdog,
            futures_silence_watch=futures_watch,
            archive=archive,
        )
        log.info("uw-stream stopped")
        # A confirmed lease loss drained gracefully above; now exit non-zero so
        # Railway's ON_FAILURE restart policy relaunches the container (it will
        # re-acquire the lease once the slot frees). A normal SIGTERM leaves
        # ``lease_lost`` unset → falls through to a clean exit 0 (no restart
        # loop on deploys). The SystemExit propagates AFTER the finally below
        # runs its idempotent best-effort cleanup, which is correct.
        # Exit non-zero (→ Railway restart) on a confirmed lease loss OR any
        # unexpected task death, so neither silently stops ingestion at exit 0.
        if lease_lost.is_set() or crashed_tasks:
            raise SystemExit(1)
    finally:
        # Best-effort cleanup for ANY exit path that bypassed _shutdown
        # (acquire timed out or was stopped, or a mid-boot crash). Idempotent with the
        # normal _shutdown path: release() no-ops once owns()==False and the
        # session close is guarded. Releasing a still-HELD lease here is what
        # stops a mid-boot failure from blocking the next generation for a
        # full TTL. Suppress errors so cleanup never masks the real exception,
        # and bound the release like the _shutdown step: a wedged Upstash
        # request must not hold the exit until Railway's SIGKILL.
        with contextlib.suppress(Exception):
            await _bounded_step(
                "release_lease", _release_lease(lease, lease_session, lease_renewal)
            )
        await _bounded_step("close_pool", close_pool())


async def _bounded_step(step: str, aw: Awaitable[object]) -> None:
    """Run one shutdown step inside its bound; if it overruns, report it and move on."""
    timeout_s = _SHUTDOWN_STEP_TIMEOUTS_S[step]
    try:
        await run_bounded(aw, timeout_s, name=f"shutdown:{step}")
    except TimeoutError:
        capture_message(
            f"uw-stream shutdown step {step} timed out; moving on",
            level="warning",
            tags={"component": "main", "step": step},
            context={"step": step, "timeout_s": timeout_s},
        )


async def _release_lease(
    lease: WsLease | None,
    lease_session: aiohttp.ClientSession | None,
    renewal: asyncio.Task | None,
) -> None:
    """Stop renewing, release the lease, close its session, in that order.

    The renewal task goes first. Once the session is closed its next tick calls
    post() on it, which raises RuntimeError, not a lease error; run_renewal reads
    that as a lost lease (an error event, on_lost, an exit-1 restart), and any
    drain longer than the renew interval would trigger it. gather() absorbs the
    task's cancel without swallowing one aimed at this step.
    """
    if renewal is not None:
        renewal.cancel()
        await asyncio.gather(renewal, return_exceptions=True)
    if lease is not None:
        await lease.release()
    if lease_session is not None and not lease_session.closed:
        await lease_session.close()


def _abort_connectors(connectors: Sequence[Connector]) -> None:
    """Abort every connector's socket. One failing must not stop the shutdown."""
    for connector in connectors:
        try:
            connector.abort()
        except Exception as exc:
            capture_exception(
                exc,
                tags={"component": "main", "step": "abort_connectors"},
                context={"connector": connector.name},
            )


async def _flush_notifications() -> None:
    await notify.drain_pending()
    await notify.close_session()


async def _shutdown(
    *,
    producer_tasks: list[asyncio.Task],
    handlers: list[Handler],
    other_tasks: list[asyncio.Task],
    connectors: Sequence[Connector],
    receive_queue: asyncio.Queue,
    lease_renewal: asyncio.Task | None,
    stuck_watchdog: asyncio.Task | None,
    futures_silence_watch: asyncio.Task | None,
    lease: WsLease | None = None,
    lease_session: aiohttp.ClientSession | None = None,
    archive: PeriscopeArchive | None = None,
) -> None:
    """Graceful shutdown sequence — ORDER MATTERS.

    ``connectors``, ``receive_queue``, ``lease_renewal``, ``stuck_watchdog`` and
    ``futures_silence_watch`` have no defaults on purpose. A caller that left out
    ``connectors`` would release the lease with sockets still open, one that left
    out ``lease_renewal`` would read its own lease release as a lost lease, and one
    that left out either watcher would leave it running through the shutdown (see
    step 0). ``lease_renewal`` is None when there is no lease; a caller with no
    watchdog, or no ``futures_trades`` channel to watch, passes None.

    0. Stop the stuck-socket watchdog and the futures-silence watch, and wait until
       both have stopped, before anything else. A cancelled connector leaves
       ``state.connections`` true and its last trade frame frozen, so a watchdog
       still running through the next steps (up to about 35 s) would find a quiet
       socket "stuck" while its twin's ring still looked busy: a Sentry warning,
       and a forced reconnect logged for a socket that is already closed. The same
       goes for the futures watch: once the producers stop, the futures handler's
       frame stamps freeze, and a root already near its limit would cross it during
       the drain and email. The wait is not bounded like the steps below: each
       watcher's only await is its sleep, so a cancel ends it within one turn of
       the loop, and a bound would take its seconds from the budget
       ``test_drain_deadline_fits_railway_draining_seconds`` pins.
    1. Cancel the producers (connector + router) first so no new payloads
       can reach a handler queue. Draining the consumers while the router
       is still alive races it: the router could ``enqueue`` a payload
       AFTER a handler's drain loop has already emptied its queue, and
       that row would be lost.
    1a. Abort every connector's socket. A connector stuck in its closing
       handshake is cancelled a second time when the step times out, which
       leaves the handshake with the socket still open (see
       ``Connector.abort``). Then count the frames still in the receive
       queue as dropped: with the router gone, nothing will route them.
    1b. Release the WS connection lease (if active) — but ONLY after our UW
       sockets are closed. Releasing earlier would let the next deploy
       generation acquire and connect while our sockets are still open,
       re-introducing the very overlap the lease prevents. The renewal task
       stops first (see ``_release_lease``). Release is CAS-fenced +
       best-effort (never raises out of shutdown), then its dedicated
       aiohttp session closes.
    2. Drain the consumer handlers against a now-static queue. Railway
       sends SIGTERM on every deploy; without the drain any rows still in
       the per-channel queue or in-memory batch are silently lost
       (~hundreds of tape rows per deploy). Concurrent across handlers,
       bounded by each handler's own deadline.
    2a. Stop the Periscope R2 archive (if one runs), after the drains so the
       snapshots they finalize are counted in its "stopped" line. ``stop`` is
       synchronous and returns at once: it drops what is queued and leaves the
       worker's put in progress to land or be abandoned (a daemon thread), so it
       takes nothing from the budget above. ``archive`` is None when the archive is off.
    3. Flush any in-flight fire-and-forget push notifications (the final
       drained batch's ``schedule_notify`` tasks) before the loop tears
       down, then close the shared HTTP session.
    4. Cancel the remaining background tasks (handler drain loops, health
       server, subscription watchdog, drop reporter, pipeline stats, rollups,
       signal waiter, lease renewal; the two watchers again, a no-op by now).

    Railway SIGKILLs us ``RAILWAY_DEPLOYMENT_DRAINING_SECONDS`` (a Railway
    service variable) after SIGTERM, so every step runs inside its bound from
    ``_SHUTDOWN_STEP_TIMEOUTS_S`` (the handler drains carry theirs inside
    ``Handler.drain``). A step that overruns is abandoned and reported, and
    the next one runs: a connector stuck in its close handshake still lets the
    handlers drain.
    """
    # 0. Stop both watchers, and wait for them, before the connectors go.
    watchers = [t for t in (stuck_watchdog, futures_silence_watch) if t is not None]
    for t in watchers:
        t.cancel()
    await asyncio.gather(*watchers, return_exceptions=True)

    # 1. Stop inflow.
    for t in producer_tasks:
        t.cancel()
    await _bounded_step("stop_producers", asyncio.gather(*producer_tasks, return_exceptions=True))

    # 1a. Close any socket the connectors left open, then count the frames the
    # router never routed. Synchronous, so no step bound.
    _abort_connectors(connectors)
    state.receive_queue_drops += receive_queue.qsize()

    # 1b. Stop renewing and release the lease now that our sockets are closed,
    # then close the lease's dedicated session. CAS-fenced so it can only
    # delete OUR lease; best-effort so it never raises out of the shutdown path.
    await _bounded_step("release_lease", _release_lease(lease, lease_session, lease_renewal))

    # 2. Drain consumers.
    drain_results = await asyncio.gather(
        *(h.drain() for h in handlers),
        return_exceptions=True,
    )
    for handler, result in zip(handlers, drain_results, strict=True):
        if isinstance(result, BaseException):
            log.error(
                "handler drain raised",
                extra={"handler": handler.name, "err": str(result)},
            )
            # Explicit: the SDK does not turn the error log record into an event.
            capture_exception(
                result,
                tags={"component": "main", "stage": "drain", "handler": handler.name},
            )
        else:
            log.info(
                "handler drained",
                extra={"handler": handler.name, "rows_attempted": result},
            )

    # 2a. Stop the R2 archive, now that the drains have handed it their last snapshots.
    # Not bounded like the steps: it returns at once. A failure must not stop the rest.
    if archive is not None:
        try:
            archive.stop()
        except Exception as exc:
            capture_exception(exc, tags={"component": "main", "stage": "archive_stop"})

    # 3. Flush in-flight push notifications, then close the HTTP session.
    await _bounded_step("flush_notifications", _flush_notifications())

    # 4. Cancel everything still running.
    for t in other_tasks:
        t.cancel()
    await _bounded_step("cancel_background", asyncio.gather(*other_tasks, return_exceptions=True))


def _describe_done(done: set) -> str:
    """Render the first completed task's name for the shutdown log."""
    for t in done:
        return t.get_name()
    return "unknown"


def main() -> None:
    try:
        asyncio.run(_run())
    except KeyboardInterrupt:
        # Already handled by the stop signal flow; just exit quietly.
        pass
    except Exception as exc:
        capture_exception(exc, tags={"component": "main"})
        raise


if __name__ == "__main__":
    main()
