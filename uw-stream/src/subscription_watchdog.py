"""Subscription watchdog — detects SILENT per-channel subscription failures.

The 2026-06-02 outage was a silent failure: UW rejected joins (50-channel/
connection cap) and nothing noticed for ~20h because the socket stayed open and
``ws_connected`` read green. Channel sharding shrinks the blast radius but adds
no detection — a single shard whose joins are rejected still goes unnoticed.

This watchdog closes that gap: it periodically checks which channels are still
unsubscribed and raises a Sentry warning when any stay unsubscribed across
consecutive checks (past the startup grace), independent of WHY (no ack, or an
error/NACK ack the router discards). A future silent upstream change then
surfaces in minutes, not hours.

It evaluates ONLY the configured subscription set (``settings.channels``, which
``channel_shards`` partitions across the connectors), never every key that
happens to be in ``state.channels``. A non-subscribable key there (the E5
phantom: a shared handler's family name such as ``net_flow``) can never ack and
would alert once per deploy. Conversely a configured channel with NO state entry
counts as unsubscribed, so a channel that was never even pre-registered or
joined is still caught.

The same loop watches the IV feeds, which can stay subscribed on a healthy socket
and make no row (``iv_watch`` has the rules). Each quiet one sends a Sentry error
tagged ``component=stuck_sockets``, which emails the owner. That check runs first,
under its own guard: its failure is reported under the same component and leaves
the subscription check running.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Iterable, Mapping
from datetime import UTC, date, datetime

from config import settings
from iv_watch import newly_silent, row_stamps
from logger_setup import RateLimitedLogger, log
from sentry_setup import capture_message
from state import ChannelMetrics, state

# How often to evaluate subscription state.
_CHECK_INTERVAL_S = 120.0
# Consecutive failed checks before alerting. >=2 tolerates a transient reconnect
# (a shard re-subscribes within seconds — well under one interval — so its
# channels are subscribed again by the next check and never accumulate strikes).
_STRIKES_TO_ALERT = 2
# Don't evaluate until the daemon has had time to connect + subscribe.
_STARTUP_GRACE_S = 300.0
# Cap how many channel names we attach to the alert payload.
_SAMPLE = 20
# A broken IV check fails on every pass, and the shared ``rate_limited_log``'s 60 s
# window is shorter than the loop's period: it would send one event a pass, around the
# clock. So this failure has a limiter of its own, with a window of an hour.
_iv_failure_log = RateLimitedLogger(interval_s=3600.0)


def _configured_subscription_state(
    configured: Iterable[str],
    channels: Mapping[str, ChannelMetrics],
) -> dict[str, bool]:
    """Map each CONFIGURED channel to its subscribed flag.

    Keys come from ``configured`` only, so entries in ``channels`` that are not
    configured (phantoms) are ignored. A configured channel missing from
    ``channels`` maps to ``False`` (unsubscribed), not a ``KeyError``.
    """
    out: dict[str, bool] = {}
    for ch in configured:
        metrics = channels.get(ch)
        out[ch] = metrics is not None and metrics.subscribed
    return out


def _evaluate(
    subscribed: dict[str, bool],
    strikes: dict[str, int],
    alerted: set[str],
) -> list[str]:
    """Update strike counts; return channels NEWLY crossing the alert threshold.

    Pure logic (no I/O) so it's unit-testable. Mutates ``strikes`` (per-channel
    consecutive-unsubscribed count) and ``alerted`` (channels already alerted,
    so we don't re-spam). A channel that re-subscribes resets its strikes and
    clears its alerted flag (so a later re-failure alerts again).
    """
    newly: list[str] = []
    for ch, is_sub in subscribed.items():
        if is_sub:
            strikes[ch] = 0
            alerted.discard(ch)
            continue
        strikes[ch] = strikes.get(ch, 0) + 1
        if strikes[ch] >= _STRIKES_TO_ALERT and ch not in alerted:
            alerted.add(ch)
            newly.append(ch)
    return newly


def _check_iv_feeds(
    configured: tuple[str, ...], iv_alerted: dict[str, date], now: datetime
) -> None:
    """Send one Sentry error for each IV channel that has just gone quiet.

    Never raises: the loop has no guard of its own, and a dead background task exits
    the service. A failure is logged and sent under ``component=stuck_sockets``
    through ``_iv_failure_log``, at most once an hour.
    """
    try:
        for channel, silent_s in newly_silent(
            configured,
            row_stamps(configured, state.channels),
            now_utc=now,
            now_mono=time.monotonic(),
            started_at=state.started_at,
            alerted=iv_alerted,
        ):
            capture_message(
                f"uw-stream IV feed silent: {channel}",
                level="error",
                tags={"component": "stuck_sockets", "alert": "iv_feed_silent"},
                context={"channel": channel, "silent_s": round(silent_s, 3)},
            )
    except Exception as exc:
        _iv_failure_log.error(
            scope="stuck_sockets",
            kind="check",
            message="IV feed check failed",
            extra={"err_type": type(exc).__name__, "err": str(exc)},
        )


async def run_subscription_watchdog() -> None:
    """Periodically alert on channels stuck unsubscribed (silent-failure guard),
    and on IV feeds gone quiet."""
    strikes: dict[str, int] = {}
    alerted: set[str] = set()
    # The ET date each IV channel last alerted on.
    iv_alerted: dict[str, date] = {}
    # Read once: Settings is built at import and never changes in-process, and
    # ``channels`` re-parses WS_CHANNELS on every access. Bounds ``strikes`` /
    # ``alerted`` / ``iv_alerted`` to the configured set for the life of the process.
    configured = tuple(settings.channels)
    while True:
        await asyncio.sleep(_CHECK_INTERVAL_S)
        now = datetime.now(UTC)
        uptime = (now - state.started_at).total_seconds()
        # Skip during startup (joins still settling) and total disconnects
        # (the connector's reconnect path + health already cover those).
        if uptime < _STARTUP_GRACE_S or not state.ws_any_connected:
            continue
        _check_iv_feeds(configured, iv_alerted, now)
        subscribed = _configured_subscription_state(configured, state.channels)
        newly = _evaluate(subscribed, strikes, alerted)
        if newly:
            stuck_total = sum(1 for is_sub in subscribed.values() if not is_sub)
            log.warning(
                "channels stuck unsubscribed",
                extra={"newly": newly[:_SAMPLE], "stuck_total": stuck_total},
            )
            capture_message(
                "uw-stream channels stuck unsubscribed",
                level="warning",
                tags={"component": "subscription_watchdog"},
                context={
                    "newly_count": len(newly),
                    "stuck_total": stuck_total,
                    "sample": newly[:_SAMPLE],
                },
            )
