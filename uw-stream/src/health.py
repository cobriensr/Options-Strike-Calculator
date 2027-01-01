"""HTTP server exposing /healthz and /metrics for Railway and ops.

Tiny aiohttp app started in a background task by main. Reads `state`
directly — no shared lock because asyncio is single-threaded.
"""

from __future__ import annotations

import hmac
from datetime import UTC, datetime, time, timedelta
from typing import Literal
from zoneinfo import ZoneInfo

from aiohttp import web

import memory_stats
import socket_stats
from auth import report_mismatch
from config import settings
from logger_setup import log
from state import state

# A connection is healthy if the process is up AND we've heard from at
# least one channel within this window. Conservative; tighten if false
# positives ever happen.
HEALTH_STALE_AFTER = timedelta(minutes=5)

# Trading-hours window for the "connected but no recent data" check.
# Spans the widest of the products we stream: equities open 09:30 ET and
# SPX/SPXW index options run to 16:15 ET. OUTSIDE this window (overnight,
# weekends) the upstream channels are legitimately silent, so a connected
# socket with no recent message is healthy, not stalled — see
# ``_is_trading_hours``. Market holidays are deliberately NOT modelled
# (no holiday calendar in this daemon): on a holiday weekday a connected
# daemon reports "stale", which is harmless while no healthcheckPath is
# wired (Railway ignores /healthz today — it only flips the Docker
# HEALTHCHECK status, not restarts).
_ET = ZoneInfo("America/New_York")
_RTH_OPEN_ET = time(9, 30)
_RTH_CLOSE_ET = time(16, 15)


def _is_trading_hours(now: datetime) -> bool:
    """True if ``now`` (UTC-aware) is within US equity/index RTH.

    Mon-Fri, 09:30-16:15 ET (half-open). DST is handled by ZoneInfo.
    """
    et = now.astimezone(_ET)
    if et.weekday() >= 5:  # Saturday / Sunday
        return False
    return _RTH_OPEN_ET <= et.time() < _RTH_CLOSE_ET


# Window after process start during which /healthz returns 200 even when
# the WS hasn't connected yet AND no message has arrived. Without this,
# a UW outage at deploy time keeps Railway's container restart-loop in
# a perpetual 503 — the daemon never gets past the first connect attempt
# because the orchestrator kills it. 5 minutes matches HEALTH_STALE_AFTER
# so the grace window and the steady-state "stale" window are symmetric.
HEALTH_STARTUP_GRACE_S = 300


async def healthz(_request: web.Request) -> web.Response:
    """200 if WS connected and recent message; 503 otherwise.

    Within the first ``HEALTH_STARTUP_GRACE_S`` seconds after process
    start AND while no message has ever arrived, returns 200 ``starting``
    regardless of ``ws_connected`` so a transient UW outage at deploy
    time doesn't trigger Railway's restart-loop before the connector has
    had a chance to back off and retry.
    """
    now = datetime.now(UTC)

    # Startup grace: keep the orchestrator from killing us during the
    # first few minutes, even if the upstream WS is down. This branch
    # MUST run before the 503 branches below — otherwise a UW outage at
    # deploy time → Railway restart-loops the container forever.
    if (
        state.last_message_ts is None
        and (now - state.started_at).total_seconds() < HEALTH_STARTUP_GRACE_S
    ):
        return web.json_response({"status": "starting"}, status=200)

    # 503 only on a TOTAL disconnect (no shard up). With N sharded sockets a
    # single shard mid-reconnect is routine — gating on ws_connected ("all
    # shards up") would flap the daemon red on every per-shard reconnect. A
    # shard that silently stays unsubscribed is surfaced by the subscription
    # watchdog, not by this check.
    if not state.ws_any_connected:
        return web.json_response({"status": "ws_disconnected"}, status=503)

    # Data flowing within the window is unambiguously healthy, any hour.
    if state.last_message_ts is not None and now - state.last_message_ts <= HEALTH_STALE_AFTER:
        return web.json_response({"status": "ok"}, status=200)

    # Past here the socket is connected but no recent data has arrived
    # (either none ever, or the last message is older than the stale
    # window). That is only a FAILURE during trading hours. Outside RTH —
    # overnight, weekends — the upstream channels are legitimately silent,
    # so reporting 503 would needlessly fail the check the whole time the
    # market is closed (and drive a Railway restart loop the moment a
    # healthcheckPath is ever added). Treat connected-but-quiet as healthy
    # when the market is closed.
    if not _is_trading_hours(now):
        return web.json_response({"status": "ok_market_closed"}, status=200)

    if state.last_message_ts is None:
        # In-hours, past the startup grace, never received a message.
        return web.json_response({"status": "no_messages"}, status=503)

    # In-hours and the last message is older than the stale window.
    return web.json_response({"status": "stale"}, status=503)


# Set by the first /metrics request that finds INTERNAL_METRICS_TOKEN
# unset, so that warning is written once per process, not per request.
_metrics_token_unset_logged = False

# The most characters of a client address written to a log line. X-Real-IP and
# X-Forwarded-For are whatever the caller sends, so neither is logged whole.
_MAX_LOGGED_CLIENT_LEN = 200


def _unauthorized() -> web.Response:
    return web.json_response({"error": "unauthorized"}, status=401)


def _client_ip(request: web.Request) -> str:
    """The client address to log with a refused request.

    ``X-Real-IP`` if it has text, else the raw ``X-Forwarded-For`` (the whole
    value, not a hop picked out of it), else the socket's peer address. A
    caller can send either header, so the result is only logged, never
    trusted, and each header is cut at ``_MAX_LOGGED_CLIENT_LEN`` characters.
    Pass it to a log call as an argument, never as part of the template.
    """
    real_ip = request.headers.get("X-Real-IP", "").strip()
    if real_ip:
        return real_ip[:_MAX_LOGGED_CLIENT_LEN]
    forwarded = request.headers.get("X-Forwarded-For", "")
    if forwarded.strip():
        return forwarded[:_MAX_LOGGED_CLIENT_LEN]
    return request.remote or "unknown"


def _check_token(request: web.Request) -> Literal["unset", "missing", "wrong", "ok"]:
    """How the request's ``X-Metrics-Token`` stands against ``INTERNAL_METRICS_TOKEN``.

    The configured and the presented token are locals of this function and of no
    other. ``init_sentry`` sets ``include_local_variables=False``, so the SDK no
    longer sends the locals of the frames an unhandled error passes through. This
    split and the key-name scrub in ``sentry_setup._before_send`` stay as a second
    layer: a token held in ``metrics`` itself would not outlast this frame, which
    has returned by the time an error is raised after the gate.
    """
    expected = settings.internal_metrics_token
    if not expected:
        return "unset"
    got = request.headers.get("X-Metrics-Token")
    if got is None:
        return "missing"
    # Compare bytes: aiohttp decodes header bytes as UTF-8 with
    # surrogateescape, and compare_digest raises on non-ASCII str input.
    if hmac.compare_digest(
        got.encode("utf-8", "surrogateescape"), expected.encode("utf-8", "surrogateescape")
    ):
        return "ok"
    return "wrong"


async def metrics(request: web.Request) -> web.Response:
    """JSON snapshot of per-channel subscription state, per-handler counters,
    memory, and global state.

    Requires ``INTERNAL_METRICS_TOKEN``: the request must carry a matching
    ``X-Metrics-Token`` header, compared in constant time, or it gets 401.
    With the token unset, every request gets the same 401 and the first
    one logs a warning. The service still boots without the token; only
    this route depends on it.

    With the token set, a request that sends no header or a wrong one is
    reported (``auth.report_mismatch``: one warning per request, and an ERROR
    that reaches Sentry at most once per 10 minutes). The 401 is the same
    either way.
    """
    global _metrics_token_unset_logged
    verdict = _check_token(request)
    if verdict == "unset":
        if not _metrics_token_unset_logged:
            _metrics_token_unset_logged = True
            log.warning("INTERNAL_METRICS_TOKEN is unset; /metrics answers 401 to every request")
        return _unauthorized()
    if verdict != "ok":
        report_mismatch(_client_ip(request), verdict)
        return _unauthorized()
    now = datetime.now(UTC)
    # Read here, after the auth gate, so a caller without the token gets nothing.
    reading = memory_stats.snapshot()
    body = {
        "uptime_seconds": int((now - state.started_at).total_seconds()),
        "ws_connected": state.ws_connected,
        # Per-shard connection state so an operator can see WHICH shard is down
        # during a partial outage (the aggregate ws_connected can't localize it).
        "connections": dict(state.connections),
        "last_message_ts": _iso(state.last_message_ts),
        "reconnects_last_hour": state.reconnects_last_hour(),
        "receive_queue_depth": state.receive_queue_depth,
        "receive_queue_drops": state.receive_queue_drops,
        # Interval field: the pipeline reporter resets it each minute.
        "receive_queue_hwm": state.receive_queue_hwm,
        # Per WS channel (keyed by the joined channel name): subscription state.
        "channels": {
            name: {
                "subscribed": ch.subscribed,
                "last_message_ts": _iso(ch.last_message_ts),
            }
            for name, ch in state.channels.items()
        },
        # Per handler queue (keyed by Handler.name). A shared handler services
        # a whole channel family, so e.g. ``net_flow`` here covers every
        # ``net_flow:<TICKER>`` row above.
        "handlers": {
            name: {
                "queue_depth": h.queue_depth,
                "drop_count": h.drop_count,
                "write_attempted": h.write_attempted,
                "write_count": h.write_count,
                "lost_rows": h.lost_rows,
                "dupes_dropped": h.dupes_dropped,
                "single_copy": h.single_copy,
                # ``net_flow``'s mirror frames a full shadow queue dropped; 0 for every other.
                "mirror_frames_dropped": h.mirror_frames_dropped,
                "filtered": h.filtered,
                "bad_stamps": h.bad_stamps,
                "shape_rejects": h.shape_rejects,
                "flushes": h.flushes,
                "flush_rows": h.flush_rows,
                "flush_seconds": round(h.flush_seconds, 3),
                # ``net_flow``'s same-millisecond rule: ticks kept by a shift, repeats
                # not written and ticks lost for want of a slot. 0 for every other.
                "same_ms_kept": h.same_ms_kept,
                "same_ms_repeats": h.same_ms_repeats,
                "same_ms_lost": h.same_ms_lost,
                # Interval fields: the pipeline reporter resets these each minute.
                "interval_flush_max_s": round(h.interval_flush_max_s, 3),
                "interval_batch_max": h.interval_batch_max,
                "interval_queue_hwm": h.interval_queue_hwm,
                # Rows a night-hold handler keeps until its hourly write: held,
                # not lost. ``held_since`` is an ISO UTC string, null while none.
                "held_rows": h.held_rows,
                "held_since": h.held_since,
                "held_retries": h.held_retries,
            }
            for name, h in state.handlers.items()
        },
        # Per shard (``conn0`` .. ``connN``): cumulative frame counts and silences
        # since boot, and the shard that joins the same option_trades channels
        # (null for a shard with no twin). The minute line carries the interval
        # figures, so they are not shown here.
        "sockets": {
            name: {
                "frames": s.frames,
                "trade_frames": s.trade_frames,
                "silences": s.silences,
                "twin": socket_stats.twin_of(name),
            }
            for name, s in socket_stats.all_stats().items()
        },
        # Per rollup pass: the ISO UTC time of its last success. A pass that has not
        # succeeded since boot is absent, and an empty object means none has.
        "rollups": {name: _iso(ts) for name, ts in state.rollup_last_success.items()},
        # Read now, not cached from the minute line: the process's resident set and the
        # container's memory in bytes (null where unreadable; the minute line gives MB),
        # and the size of each registered in-memory store. See ``memory_stats``.
        "memory": {
            "rss_bytes": reading.rss_bytes,
            "cgroup_bytes": reading.cgroup_bytes,
            "gauges": reading.gauges,
        },
    }
    return web.json_response(body)


def _iso(ts: datetime | None) -> str | None:
    return ts.isoformat() if ts else None


def build_app() -> web.Application:
    app = web.Application()
    app.router.add_get("/healthz", healthz)
    app.router.add_get("/metrics", metrics)
    return app


async def run_server() -> None:
    """Start the health server. Runs forever."""
    app = build_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, host="0.0.0.0", port=settings.port)
    await site.start()
    log.info("health server listening", extra={"port": settings.port})
    # The runner cleans up on cancellation when main exits via signal.
    try:
        # Park forever; the asyncio.gather in main keeps the loop alive.
        import asyncio

        await asyncio.Event().wait()
    finally:
        await runner.cleanup()
