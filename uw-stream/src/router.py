"""Message router.

Parses each raw WS frame, filters out join-ack metadata, and dispatches
the payload to the channel's registered handler.

The wire format for every UW WS message is a 2-element JSON array:

    [<channel_name>, <payload_object>]

UW also sends a bare ``{"error": ...}`` object with no channel; ``dispatch``
reports it through ``Router._report_error_frame``.

Join acks share the same envelope but the payload looks like
``{"response": {}, "status": "ok"}`` rather than channel data. We
detect those, flip the channel's `subscribed` flag, and skip dispatch.
"""

from __future__ import annotations

import asyncio
import random
import time
from collections import deque
from datetime import UTC, datetime
from typing import Protocol

import orjson

from config import settings
from logger_setup import log, rate_limited_log
from sentry_setup import capture_message, throttled_capture
from state import state

# A bare ``{"error": ...}`` frame (see ``Router._report_error_frame``): the text is
# cut to this many characters, and each distinct text goes to Sentry once per window,
# at most ``_ERROR_REPORTS_PER_WINDOW`` texts in all. The text cache holds the last
# ``_ERROR_TEXT_CACHE_MAX`` reported texts, oldest out: a text that carries a
# per-frame id can neither flood Sentry nor grow the cache.
_ERROR_TEXT_MAX_CHARS = 200
_ERROR_REPORT_WINDOW_S = 3600.0
_ERROR_REPORTS_PER_WINDOW = 5
_ERROR_TEXT_CACHE_MAX = 100


class Handler(Protocol):
    """Minimal interface every channel handler must satisfy."""

    name: str

    async def enqueue(self, payload: dict) -> None: ...


class Router:
    """Owns a `channel → handler` table and dispatches payloads."""

    def __init__(self, handlers: dict[str, Handler]) -> None:
        self.handlers = handlers
        # Bare error frames sent to Sentry (``_report_error_frame``): each reported
        # text with its monotonic time, capped at ``_ERROR_TEXT_CACHE_MAX`` and
        # evicted oldest first when a report adds one; and the monotonic times of
        # the last ``_ERROR_REPORTS_PER_WINDOW`` reports, whatever their text.
        self._error_texts: dict[str, float] = {}
        self._error_reports: deque[float] = deque(maxlen=_ERROR_REPORTS_PER_WINDOW)

    def _report_error_frame(self, error: object) -> None:
        """Log a bare ``{"error": ...}`` frame, and send it to Sentry at most
        once per distinct text per hour and ``_ERROR_REPORTS_PER_WINDOW`` times an
        hour in all.

        UW may answer a refused join this way (a subscription limit, a plan
        without the channel). ``futures_blocks`` has seen a refusal arrive
        enveloped, as ``[channel, {"error": ...}]``, so the shape of any given
        refusal is unconfirmed. Every frame is logged through ``rate_limited_log``;
        Sentry gets an error event for it, since the channel it meant is silent
        from then on and no handler is named to alert. A text that was held back
        by the hourly cap is not marked reported: it goes out when the cap frees.
        """
        text = (error if isinstance(error, str) else repr(error))[:_ERROR_TEXT_MAX_CHARS]
        rate_limited_log.warning(
            scope="router",
            kind="uw_error_frame",
            message="UW sent an error frame",
            extra={"error": text},
        )

        now = time.monotonic()
        last_reported = self._error_texts.get(text)
        if last_reported is not None and now - last_reported < _ERROR_REPORT_WINDOW_S:
            return
        if (
            len(self._error_reports) == _ERROR_REPORTS_PER_WINDOW
            and now - self._error_reports[0] < _ERROR_REPORT_WINDOW_S
        ):
            return

        self._error_reports.append(now)
        self._error_texts.pop(text, None)  # a repeat after an hour moves to the newest end
        self._error_texts[text] = now
        while len(self._error_texts) > _ERROR_TEXT_CACHE_MAX:
            del self._error_texts[next(iter(self._error_texts))]
        capture_message(
            "uw-stream: UW sent an error frame: %s",
            level="error",
            tags={"component": "router"},
            params=(text,),
        )

    async def run(self, receive_queue: asyncio.Queue) -> None:
        """Consume raw frames from the connector → router queue forever.

        Decouples the WS receive task (which only does ``put_nowait``)
        from JSON parsing + handler dispatch. ``state.receive_queue_depth``
        is updated each iteration so /metrics shows whether the router
        is keeping up with the receive rate, and ``receive_queue_hwm`` keeps
        the deepest it got, which the depth alone loses once the router
        catches up.
        """
        while True:
            raw = await receive_queue.get()
            try:
                await self.dispatch(raw)
            finally:
                receive_queue.task_done()
                depth = receive_queue.qsize()
                state.receive_queue_depth = depth
                if depth > state.receive_queue_hwm:
                    state.receive_queue_hwm = depth

    async def dispatch(self, raw: str | bytes) -> None:
        """Parse one WS frame and route to the matching handler.

        Malformed-payload warnings are routed through
        ``rate_limited_log`` because a UW wire-format change can flip
        thousands of frames per second into one of these branches —
        unbounded ``log.warning`` would saturate the asyncio loop on
        JSON serialization + stdout writes alone.
        """
        try:
            parsed = orjson.loads(raw)
        except orjson.JSONDecodeError as exc:
            rate_limited_log.warning(
                scope="router",
                kind="malformed_json",
                message="malformed WS frame (not JSON)",
                extra={"err": str(exc)},
            )
            return

        if not isinstance(parsed, list) or len(parsed) != 2:
            # A bare ``{"error": ...}`` is UW refusing something with no channel to
            # name. (An enveloped ``[channel, {"error": ...}]`` is a 2-element array
            # and dispatches to the channel's handler below, which owns its alert.)
            if isinstance(parsed, dict) and "error" in parsed:
                self._report_error_frame(parsed["error"])
                return
            rate_limited_log.warning(
                scope="router",
                kind="malformed_envelope",
                message="malformed WS frame (not a 2-element array)",
                extra={"sample": _truncate(parsed)},
            )
            return

        channel, payload = parsed

        if not isinstance(channel, str):
            rate_limited_log.warning(
                scope="router",
                kind="non_string_channel",
                message="channel is not a string",
                extra={"sample": _truncate(parsed)},
            )
            return

        # Detect the server's "you joined OK" ack. The server replies
        # with `["channel", {"response": {}, "status": "ok"}]` shortly
        # after a join frame.
        if _is_join_ack(payload):
            acked = state.channel(channel)
            acked.subscribed = True
            acked.subscribed_at = _now()
            # Debug, not info: a connect brings one per channel inside a second,
            # and Railway drops log lines past 500 a second. The connector logs
            # one line per shard (``Connector._report_join``).
            log.debug("channel ack received", extra={"channel": channel})
            return

        if not isinstance(payload, dict):
            rate_limited_log.warning(
                scope="router",
                kind="non_dict_payload",
                message="payload is not a dict",
                extra={"channel": channel, "sample": _truncate(payload)},
            )
            return

        state.touch(channel)
        # ``touch`` also counts an enveloped ``[channel, {"error": ...}]``, which is not
        # data: the stuck-sockets silent rule reads this clock, so an error must not
        # keep a dead channel looking alive. ``touch`` has just created the entry.
        if "error" not in payload:
            state.channel(channel).last_data_at = time.monotonic()

        # Optional sampling for verbose debug, off in prod by default.
        if settings.ws_log_sample_rate > 0 and random.random() < settings.ws_log_sample_rate:
            log.info(
                "sampled message",
                extra={"channel": channel, "sample": _truncate(payload)},
            )

        handler = self.handlers.get(channel)
        if handler is None:
            # Same throttle treatment — a config drift could spam this
            # on every payload until the next deploy fixes it.
            rate_limited_log.warning(
                scope="router",
                kind="no_handler_registered",
                message="no handler registered",
                extra={"channel": channel},
            )
            return

        try:
            await handler.enqueue(payload)
        except Exception as exc:
            # A payload shape change can fail every frame of a channel: at most 10
            # events a minute per handler (``ThrottledCapture``). Two channels of one
            # handler share the key, and an event carries the channel that raised it.
            throttled_capture.exception(
                exc,
                site="router",
                handler=handler.name,
                tags={"component": "router", "channel": channel},
            )


def _now() -> datetime:
    """Wall-clock UTC, stamped on a channel's join ack (``ChannelMetrics.subscribed_at``).

    Module-level so the router's test can set the time of each ack: on Windows the clock
    ticks every 15.6 ms, so two back-to-back acks can read the same instant.
    """
    return datetime.now(UTC)


def _is_join_ack(payload: object) -> bool:
    return isinstance(payload, dict) and payload.get("status") == "ok" and "response" in payload


def _truncate(obj: object, limit: int = 200) -> str:
    """Stringify an object capped at ``limit`` chars for log lines."""
    s = repr(obj)
    return s if len(s) <= limit else s[:limit] + "…"
