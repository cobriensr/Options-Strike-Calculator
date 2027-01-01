"""Unit tests for the WS connector — focused on the join-frame contract
plus the bounded receive-queue handoff to the router (Phase 1, C2)."""

from __future__ import annotations

import asyncio
import errno
import gc
import itertools
import json
import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, ClassVar
from unittest.mock import MagicMock, patch

import aiohttp
import orjson
import pytest
import websockets
from websockets.datastructures import Headers
from websockets.frames import Close
from websockets.http11 import Response

import egress
import logger_setup
import sentry_setup
import socket_stats
from config import settings
from connector import Connector
from logger_setup import JsonFormatter
from router import Router
from socket_stats import SocketStats
from state import RECONNECT_HORIZON, state


class FakeWebSocket:
    """Records every frame sent through send() for later inspection."""

    def __init__(self) -> None:
        self.sent: list[Any] = []

    async def send(self, frame: Any) -> None:
        self.sent.append(frame)


@pytest.fixture(autouse=True)
def _reset_state():
    state.channels.clear()
    state.receive_queue_depth = 0
    state.receive_queue_drops = 0
    state.ws_connected = False
    # The storm alert's window lives on the process-wide state; a test that
    # tripped it must not silence the next one.
    state.storm_alerted_at = None
    yield
    state.receive_queue_depth = 0
    state.receive_queue_drops = 0
    state.ws_connected = False
    state.storm_alerted_at = None


def _open_feed_window(monkeypatch) -> None:
    """Patch the feed window to one that opened a day ago.

    Every test that expects a storm alert needs this: with the real calendar the
    alert depends on when the test runs.
    """
    import connector as connector_mod

    monkeypatch.setattr(connector_mod, "feed_window_start", lambda now: now - timedelta(days=1))


@pytest.fixture(autouse=True)
def _fresh_socket_stats(monkeypatch):
    """Every Connector registers its shard's stats; keep them out of other tests."""
    monkeypatch.setattr(socket_stats, "_registry", {})
    monkeypatch.setattr(socket_stats, "_twins", {})


@pytest.fixture(autouse=True)
def _fresh_connections(monkeypatch):
    """``state.connections`` is process-wide and a session leaves its shard marked up.

    Start every test with an empty one, so a test that ran a real connect cannot
    decide what a later test sees.
    """
    monkeypatch.setattr(state, "connections", {})


class _LookupOnTheConnectPath(BaseException):
    """``egress.lookup`` was awaited by something other than the session's lookup task.

    A BaseException so the connector's own ``except Exception`` cannot turn it into
    a logged warning, and so a connector that awaits the lookup inline fails every
    test that connects at once, where a default lookup that never answers would
    hang each of them.
    """


class _Lookup:
    """Stand-in for ``egress.lookup``, the module boundary the connector reaches the
    network through.

    It records the URL of each call and what became of it: ``started`` is set when a
    call begins, ``cancelled`` counts the calls a cancel ended. By default a call
    never answers, as a lookup still in flight when its session ends; ``result``
    makes it answer at once and ``exc`` makes it fail at once. A call from any task
    but the connector's ``egress-trace:`` task raises ``_LookupOnTheConnectPath``.
    """

    def __init__(
        self, result: egress.Trace | None = None, exc: BaseException | None = None
    ) -> None:
        self.result = result
        self.exc = exc
        self.urls: list[str] = []
        self.started = asyncio.Event()
        self.cancelled = 0

    async def __call__(self, url: str) -> egress.Trace:
        task = asyncio.current_task()
        if task is None or not task.get_name().startswith("egress-trace:"):
            raise _LookupOnTheConnectPath(url)
        self.urls.append(url)
        self.started.set()
        if self.exc is not None:
            raise self.exc
        if self.result is not None:
            return self.result
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            self.cancelled += 1
            raise
        raise AssertionError("unreachable")


@pytest.fixture(autouse=True)
def lookup(monkeypatch) -> _Lookup:
    """No test reaches the network: every connect's trace lookup is a call that never answers.

    A test about the lookup replaces it with its own ``_Lookup``. The rate limiter's
    windows start empty too: a failure logged by one test must not hide the next one's.
    """
    probe = _Lookup()
    monkeypatch.setattr(egress, "lookup", probe)
    monkeypatch.setattr(logger_setup.rate_limited_log, "_state", {})
    return probe


@pytest.mark.asyncio
async def test_subscribe_all_sends_text_frames_not_binary() -> None:
    """Regression: every join frame MUST be a str (WS TEXT opcode 0x1).

    The websockets library sends bytes as a BINARY frame (opcode 0x2),
    which UW's server silently drops without ever processing the join.
    This test fails if anyone reverts the .decode() in _subscribe_all
    or otherwise lets a bytes payload through.
    """
    ws = FakeWebSocket()
    connector = Connector(
        channels=["flow-alerts", "option_trades:SPY"],
        receive_queue=asyncio.Queue(maxsize=10),
    )

    await connector._subscribe_all(ws)

    assert len(ws.sent) == 2
    for frame in ws.sent:
        assert isinstance(frame, str), (
            f"join frame must be str (TEXT), got {type(frame).__name__} "
            "— UW silently drops BINARY-frame joins"
        )

    parsed = [json.loads(f) for f in ws.sent]
    assert parsed[0] == {"channel": "flow-alerts", "msg_type": "join"}
    assert parsed[1] == {"channel": "option_trades:SPY", "msg_type": "join"}


class _AsyncIterableWS:
    """Minimal async-iterable stand-in for a websockets connection.

    Yields the supplied frames in order and then raises StopAsyncIteration,
    which lets ``_connect_once``'s ``async for`` exit cleanly.
    """

    def __init__(self, frames: list[bytes]) -> None:
        self._frames = frames
        # The real connection's attributes ``_connect_once`` reads for the
        # disconnect diagnostics.
        self.local_address = None
        self.remote_address = None
        self.response = None
        self.protocol = SimpleNamespace(close_rcvd=None, close_sent=None)

    def __aiter__(self):
        return self._iter()

    async def _iter(self):
        for frame in self._frames:
            yield frame


@pytest.mark.asyncio
async def test_receive_queue_drops_oldest_on_overflow(monkeypatch) -> None:
    """Regression for C2: when the receive_queue is full and a new
    frame arrives, the connector must evict the oldest frame, enqueue
    the new one, and tick the receive_queue_drops counter.

    Drives ``_connect_once`` end-to-end (same monkeypatch pattern as
    ``test_connector_pushes_received_frames_into_queue``) so a future
    change that forgets to bump ``state.receive_queue_drops`` from inside
    the connector would fail this test.
    """
    # Pre-fill the queue to maxsize so the FIRST frame the connector
    # tries to enqueue overflows. This forces the eviction branch in
    # ``_connect_once``.
    queue: asyncio.Queue = asyncio.Queue(maxsize=2)
    queue.put_nowait(b"oldest")
    queue.put_nowait(b"middle")
    assert queue.qsize() == 2

    connector = Connector(channels=["flow-alerts"], receive_queue=queue)

    fake_frames = [b"newest"]

    async def _noop_subscribe(_ws):
        pass

    class _ConnCtx:
        async def __aenter__(self):
            return _AsyncIterableWS(fake_frames)

        async def __aexit__(self, exc_type, exc, tb):
            return False

    def _fake_connect(*_args, **_kwargs):
        return _ConnCtx()

    import connector as connector_mod

    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    monkeypatch.setattr(connector_mod.websockets, "connect", _fake_connect)

    await connector._connect_once()

    # Connector's own code path bumped the drop counter.
    assert state.receive_queue_drops == 1
    assert queue.qsize() == 2
    # Oldest was evicted; "middle" is now first, "newest" is at the tail.
    first = queue.get_nowait()
    second = queue.get_nowait()
    assert first == b"middle"
    assert second == b"newest"


@pytest.mark.asyncio
async def test_connector_pushes_received_frames_into_queue(monkeypatch) -> None:
    """End-to-end check: the connector's receive-loop body should land
    every frame from the WS into the receive_queue without parsing.
    """
    queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    connector = Connector(channels=["flow-alerts"], receive_queue=queue)

    # Stub out subscribe_all + websockets.connect so _connect_once just
    # iterates frames and drops them into the queue.
    fake_frames = [b'["flow-alerts",{"x":1}]', b'["flow-alerts",{"x":2}]']

    async def _noop_subscribe(_ws):
        pass

    class _ConnCtx:
        async def __aenter__(self):
            return _AsyncIterableWS(fake_frames)

        async def __aexit__(self, exc_type, exc, tb):
            return False

    def _fake_connect(*_args, **_kwargs):
        return _ConnCtx()

    import connector as connector_mod

    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    monkeypatch.setattr(connector_mod.websockets, "connect", _fake_connect)

    await connector._connect_once()

    drained: list[bytes] = []
    while not queue.empty():
        drained.append(queue.get_nowait())
    assert drained == fake_frames


@pytest.mark.asyncio
async def test_connect_names_permessage_deflate_outright(monkeypatch) -> None:
    """UW refuses a handshake with no permessage-deflate offer (HTTP 400) from
    2026-12-20. The connect call names ``compression="deflate"`` rather than
    relying on the library's default, so a changed default cannot drop it."""
    import connector as connector_mod

    connector = Connector(channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10))
    calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = []

    async def _noop_subscribe(_ws):
        pass

    class _ConnCtx:
        async def __aenter__(self):
            return _AsyncIterableWS([])

        async def __aexit__(self, exc_type, exc, tb):
            return False

    def _fake_connect(*args, **kwargs):
        calls.append((args, kwargs))
        return _ConnCtx()

    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    monkeypatch.setattr(connector_mod.websockets, "connect", _fake_connect)

    await connector._connect_once()

    assert len(calls) == 1
    args, kwargs = calls[0]
    assert args == (settings.ws_url,)
    assert kwargs["compression"] == "deflate"


# ----------------------------------------------------------------------
# Phase 3 / M5: defer ws_connected = True until subscribe success
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ws_connected_only_set_after_subscribe_all(monkeypatch) -> None:
    """``state.ws_connected`` must NOT flip to True if ``_subscribe_all``
    raises — otherwise /healthz would lie when a typo'd channel name or
    server-side error frame causes the join to fail. The socket stays
    open with no data flowing and the daemon would report green until
    the next disconnect.
    """
    queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    connector = Connector(channels=["bad-channel"], receive_queue=queue)

    async def _raising_subscribe(_ws):
        raise RuntimeError("simulated subscribe failure")

    class _ConnCtx:
        async def __aenter__(self):
            return _AsyncIterableWS([])

        async def __aexit__(self, exc_type, exc, tb):
            return False

    def _fake_connect(*_args, **_kwargs):
        return _ConnCtx()

    import connector as connector_mod

    monkeypatch.setattr(connector, "_subscribe_all", _raising_subscribe)
    monkeypatch.setattr(connector_mod.websockets, "connect", _fake_connect)

    # Sanity: starts False.
    assert state.ws_connected is False

    with pytest.raises(RuntimeError, match="simulated subscribe failure"):
        await connector._connect_once()

    # Subscribe failed → ws_connected must stay False so the next
    # reconnect retries from scratch.
    assert state.ws_connected is False


@pytest.mark.asyncio
async def test_invalid_handshake_logs_warning_not_capture_exception(monkeypatch) -> None:
    """Regression for the 2026-05-27 UW 503 incident.

    When UW returns HTTP 503 on the WS upgrade, the websockets library
    raises ``InvalidStatus`` (subclass of ``InvalidHandshake``). The
    pre-fix behavior was that this fell through to the catch-all
    ``except Exception`` branch in ``run()``, which called
    ``capture_exception`` every retry — a sustained outage produced one
    Sentry error event per ~60s backoff cycle.

    The fix moves handshake rejections into the typed-warning branch
    alongside ``ConnectionClosed`` so they share the same log.warning +
    storm-alert + backoff treatment, no per-event Sentry capture.
    """
    import websockets

    import connector as connector_mod
    import sentry_setup as sentry_mod

    captured: list[BaseException] = []

    def _spy_capture(exc, **_kwargs):
        captured.append(exc)

    monkeypatch.setattr(sentry_mod, "capture_exception", _spy_capture)
    # The connector module imports capture_exception by name, so patch
    # that binding too — Python doesn't keep the two in sync.
    monkeypatch.setattr(connector_mod, "capture_exception", _spy_capture)

    # Make _connect_once raise once, then signal the run loop to exit
    # via CancelledError so the test doesn't hang.
    call_count = 0

    # Drop initial backoff to zero so the test isn't gated on the real
    # 1s _INITIAL_BACKOFF_S between the two _connect_once iterations.
    monkeypatch.setattr(connector_mod, "_INITIAL_BACKOFF_S", 0.0)

    async def _raise_then_cancel(self):
        # Must be async to substitute for the real _connect_once coroutine;
        # await sleep(0) just yields to the event loop and keeps this a
        # genuine coroutine (avoids "async with no await" lint).
        await asyncio.sleep(0)
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            raise websockets.InvalidHandshake()
        raise asyncio.CancelledError()

    monkeypatch.setattr(Connector, "_connect_once", _raise_then_cancel)

    connector = Connector(
        channels=["flow-alerts"],
        receive_queue=asyncio.Queue(maxsize=10),
    )

    with pytest.raises(asyncio.CancelledError):
        await connector.run()

    # The InvalidHandshake landed in the typed-warning branch, NOT the
    # catch-all Exception branch. No Sentry capture should have happened.
    assert captured == [], (
        f"InvalidHandshake should be caught by the typed-warning branch "
        f"and NOT trigger capture_exception, but got: {captured}"
    )
    # And the reconnect counter still ticked — the daemon treats it as
    # a retryable transient, same as a clean drop.
    assert state.reconnects_last_hour() >= 1


# ──────────────────────────────────────────────────────────────────────────
# AUD-L12a: reconnect backoff jitter — de-syncs lockstep per-shard reconnects.
# ──────────────────────────────────────────────────────────────────────────


def test_jittered_backoff_stays_within_band() -> None:
    """``_jittered_backoff`` must keep the realized sleep within
    ``[base*(1-f), base*(1+f)]`` for every draw, so N sharded connections
    de-sync their reconnects instead of re-handshaking in lockstep.

    Seed-independent by design (production wants independent draws per
    process), so we sample many times and assert the band holds on every
    draw AND that we actually observe spread (not a constant).
    """
    import connector as connector_mod

    f = connector_mod._BACKOFF_JITTER_FRACTION
    assert 0.0 < f < 1.0  # a sane fraction, never zero or full-scale

    for base in (1.0, 2.0, 60.0):
        low = base * (1 - f)
        high = base * (1 + f)
        draws = [connector_mod._jittered_backoff(base) for _ in range(500)]
        for d in draws:
            assert low <= d <= high, (
                f"jittered sleep {d} escaped band [{low}, {high}] for base {base}"
            )
        # The point of jitter is spread — assert the draws are not all equal.
        assert max(draws) > min(draws), (
            "jitter produced a constant — shards would still reconnect in lockstep"
        )


def test_jittered_backoff_zero_is_zero() -> None:
    """A zero base (tests drop _INITIAL_BACKOFF_S to 0.0) jitters to exactly
    0.0 — multiplicative jitter can't manufacture a nonzero wait."""
    import connector as connector_mod

    assert connector_mod._jittered_backoff(0.0) == 0.0


@pytest.mark.asyncio
async def test_backoff_resets_after_established_connection(monkeypatch) -> None:
    """A healthy session that drops must reset the reconnect backoff.

    Regression: backoff used to reset only on a graceful close, never on a
    successful connect. So an initial rough start that escalated the
    backoff (e.g. a UW outage at deploy) would leave the escalated value
    in place; a connection that then streamed for hours and dropped once
    inherited the stale (up to 60s) delay instead of restarting at 1s.

    Sequence: iter1 fails WITHOUT establishing (escalates 1→2), iter2
    establishes a healthy session then drops (must reset to 1), iter3
    cancels to end the loop. The recorded sleeps prove iter2 slept the
    reset 1.0s, not the escalated 2.0s.
    """
    import connector as connector_mod

    sleeps: list[float] = []

    async def _record_sleep(d: float) -> None:
        sleeps.append(d)

    monkeypatch.setattr(connector_mod.asyncio, "sleep", _record_sleep)
    monkeypatch.setattr(connector_mod, "_INITIAL_BACKOFF_S", 1.0)
    monkeypatch.setattr(connector_mod, "_MAX_BACKOFF_S", 60.0)

    calls = 0

    async def _conn(self) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            # Connect failure with no healthy session — escalates backoff.
            raise OSError("connect failed")
        if calls == 2:
            # Healthy session established, then the socket drops. The
            # established flag is what run() keys the reset on.
            self._established = True
            state.ws_connected = True
            raise OSError("drop after healthy session")
        raise asyncio.CancelledError()

    monkeypatch.setattr(Connector, "_connect_once", _conn)

    connector = Connector(
        channels=["flow-alerts"],
        receive_queue=asyncio.Queue(maxsize=10),
    )

    with pytest.raises(asyncio.CancelledError):
        await connector.run()

    # iter1: not established → sleep(~1.0), then escalate to 2.0
    # iter2: established → reset to 1.0, sleep(~1.0), no escalation
    # iter3: CancelledError before any sleep
    # Sleeps are jittered by ±_BACKOFF_JITTER_FRACTION (de-syncs lockstep
    # per-shard reconnects), so assert each realized sleep is within the band
    # around its un-jittered base rather than an exact value.
    f = connector_mod._BACKOFF_JITTER_FRACTION
    expected_bases = [1.0, 1.0]
    assert len(sleeps) == len(expected_bases), (
        f"expected {len(expected_bases)} sleeps, got {sleeps}"
    )
    for realized, base in zip(sleeps, expected_bases, strict=True):
        assert base * (1 - f) <= realized <= base * (1 + f), (
            f"iter2 should have reset backoff to ~1.0s after the healthy "
            f"session dropped; realized sleep {realized} out of jitter band "
            f"around base {base}. recorded sleeps: {sleeps}"
        )


@pytest.mark.asyncio
async def test_subscribe_all_paces_joins_between_frames(monkeypatch) -> None:
    """Joins are paced BETWEEN frames (not after the last) so a large
    universe doesn't fire its whole join burst in one tick. A single
    channel adds zero delay; N channels add N-1 pacing sleeps.
    """
    import connector as connector_mod

    sleeps: list[float] = []

    async def _record_sleep(d: float) -> None:
        sleeps.append(d)

    monkeypatch.setattr(connector_mod.asyncio, "sleep", _record_sleep)

    ws = FakeWebSocket()
    connector = Connector(
        channels=["flow-alerts", "option_trades:SPY", "net_flow:QQQ"],
        receive_queue=asyncio.Queue(maxsize=10),
    )

    await connector._subscribe_all(ws)

    assert len(ws.sent) == 3
    # 3 channels → 2 inter-frame pacing sleeps, each _JOIN_PACING_S.
    assert sleeps == [connector_mod._JOIN_PACING_S] * 2


@pytest.mark.asyncio
async def test_storm_threshold_scales_with_shard_count(monkeypatch) -> None:
    """The storm threshold scales by shard count, not the bare base.

    ``reconnects_last_hour()`` is process-global and now aggregates reconnects
    across all N sharded connections. Without scaling, routine independent
    per-shard reconnect churn would trip a storm alert tuned for one socket.
    With 3 shards the threshold is ``_RECONNECT_STORM_THRESHOLD * 3`` — the
    alert must NOT fire at the bare base but MUST fire once the count crosses
    the scaled threshold.
    """
    import connector as connector_mod

    class _FakeSettings:
        channel_shards: ClassVar[list[list[str]]] = [["a"], ["b"], ["c"]]  # 3 shards

    monkeypatch.setattr(connector_mod, "settings", _FakeSettings())
    _open_feed_window(monkeypatch)

    captured: list[str] = []
    monkeypatch.setattr(
        connector_mod,
        "capture_message",
        lambda msg, **_kw: captured.append(msg),
    )

    base = connector_mod._RECONNECT_STORM_THRESHOLD
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=1))

    state.reconnect_times.clear()
    try:
        for _ in range(base):  # base reconnects, below the scaled 3*base
            state.record_reconnect()
        connector._maybe_alert_storm()
        assert captured == [], "base reconnects across 3 shards must not trip a single-socket storm"

        # Push to the scaled threshold (3 * base) — now it fires once.
        while state.reconnects_last_hour() < base * 3:
            state.record_reconnect()
        connector._maybe_alert_storm()
        assert captured == ["uw-stream reconnect storm"]
    finally:
        state.reconnect_times.clear()


# ──────────────────────────────────────────────────────────────────────────
# Storm alert window: one alert per incident, not one per reconnect.
#
# On 2026-11-12 `reconnects_last_hour` sat above the threshold from 17:32 to
# 18:05 UTC, about one reconnect a minute, and each of them sent an event: 30
# events for one incident.
# ──────────────────────────────────────────────────────────────────────────


class _StormClock:
    """Stands in for ``connector.time``; ``_maybe_alert_storm`` reads only ``monotonic``.

    Starts at 5 s, not at a round hour: ``time.monotonic()`` counts from an
    arbitrary point (boot, on Linux), so a window that treated "never alerted"
    as 0.0 would swallow the first alert of a young process.
    """

    def __init__(self) -> None:
        self.now = 5.0

    def monotonic(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


@pytest.fixture
def storm(monkeypatch):
    """A one-shard connector on a fake clock, with every capture_message recorded."""
    import connector as connector_mod

    class _FakeSettings:
        channel_shards: ClassVar[list[list[str]]] = [["a"]]

    monkeypatch.setattr(connector_mod, "settings", _FakeSettings())
    _open_feed_window(monkeypatch)
    clock = _StormClock()
    monkeypatch.setattr(connector_mod, "time", clock)
    captured: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(
        connector_mod,
        "capture_message",
        lambda msg, **kw: captured.append((msg, kw)),
    )
    state.reconnect_times.clear()

    def reconnects(n: int) -> None:
        for _ in range(n):
            state.record_reconnect()

    yield SimpleNamespace(
        connector=Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=1)),
        clock=clock,
        captured=captured,
        threshold=connector_mod._RECONNECT_STORM_THRESHOLD,
        window=RECONNECT_HORIZON.total_seconds(),
        reconnects=reconnects,
    )
    state.reconnect_times.clear()


def test_a_reconnect_storm_alerts_once_not_once_per_reconnect(storm) -> None:
    """The 11-12 incident: 30 reconnects, a minute and six seconds apart."""
    storm.reconnects(storm.threshold)
    for _ in range(30):
        state.record_reconnect()
        storm.connector._maybe_alert_storm()
        storm.clock.advance(66.0)

    assert [msg for msg, _ in storm.captured] == ["uw-stream reconnect storm"]


def test_the_storm_alert_is_an_error_with_the_count_and_threshold(storm) -> None:
    storm.reconnects(storm.threshold + 2)

    storm.connector._maybe_alert_storm()

    ((msg, kwargs),) = storm.captured
    assert msg == "uw-stream reconnect storm"
    assert kwargs["level"] == "error"
    assert kwargs["tags"] == {"component": "connector"}
    assert kwargs["context"] == {
        "reconnects_last_hour": storm.threshold + 2,
        "threshold": storm.threshold,
    }


def test_the_storm_window_follows_the_horizon_reconnects_last_hour_counts_over(
    storm, monkeypatch
) -> None:
    """A window shorter than the count's horizon would alert twice on reconnects
    the first alert counted. The horizon is patched to ten minutes, so a window
    that is a constant of its own (an hour, half an hour) does not follow it."""
    import state as state_module

    monkeypatch.setattr(state_module, "RECONNECT_HORIZON", timedelta(minutes=10))
    storm.reconnects(storm.threshold)
    storm.connector._maybe_alert_storm()
    assert len(storm.captured) == 1

    storm.clock.advance(599.0)
    storm.connector._maybe_alert_storm()
    assert len(storm.captured) == 1, "one second inside the horizon is the same incident"

    storm.clock.advance(1.0)
    storm.connector._maybe_alert_storm()
    assert len(storm.captured) == 2, "the window is over at exactly the horizon"


def test_reconnects_last_hour_counts_over_the_shared_horizon(monkeypatch) -> None:
    """The count and the storm window read one constant, so they cannot drift."""
    import state as state_module

    now = datetime.now(UTC)
    state.reconnect_times.clear()
    state.reconnect_times.extend([now - timedelta(minutes=5), now - timedelta(minutes=30)])
    try:
        assert state.reconnects_last_hour() == 2

        monkeypatch.setattr(state_module, "RECONNECT_HORIZON", timedelta(minutes=10))

        assert state.reconnects_last_hour() == 1
    finally:
        state.reconnect_times.clear()


def test_a_new_incident_after_the_window_alerts_again(storm) -> None:
    storm.reconnects(storm.threshold)
    storm.connector._maybe_alert_storm()
    assert len(storm.captured) == 1

    # The first incident's reconnects age out of the hour; a second one builds
    # after the window has run out.
    storm.clock.advance(storm.window + 1.0)
    state.reconnect_times.clear()
    storm.reconnects(storm.threshold)
    storm.connector._maybe_alert_storm()

    assert [msg for msg, _ in storm.captured] == ["uw-stream reconnect storm"] * 2


def test_a_storm_still_going_when_the_window_ends_alerts_again(storm) -> None:
    storm.reconnects(storm.threshold)
    storm.connector._maybe_alert_storm()
    assert len(storm.captured) == 1

    storm.clock.advance(storm.window - 1.0)
    state.record_reconnect()
    storm.connector._maybe_alert_storm()
    assert len(storm.captured) == 1, "one second inside the window is still the same incident"

    storm.clock.advance(1.0)
    state.record_reconnect()
    storm.connector._maybe_alert_storm()
    assert len(storm.captured) == 2, "the window is over at exactly its length"


def test_reconnects_below_the_threshold_neither_alert_nor_start_the_window(storm) -> None:
    storm.reconnects(storm.threshold - 1)
    storm.connector._maybe_alert_storm()
    storm.clock.advance(10.0)
    storm.connector._maybe_alert_storm()
    assert storm.captured == []

    state.record_reconnect()
    storm.connector._maybe_alert_storm()

    assert len(storm.captured) == 1


def test_the_storm_window_is_shared_by_every_shard(storm) -> None:
    """The count and the threshold are process-wide, so is the window: an
    all-shard cluster must not send one alert per shard."""
    other = Connector(channels=["b"], receive_queue=asyncio.Queue(maxsize=1), name="conn1")
    storm.reconnects(storm.threshold)

    storm.connector._maybe_alert_storm()
    other._maybe_alert_storm()

    assert len(storm.captured) == 1


# ──────────────────────────────────────────────────────────────────────────
# The feed window: a storm pages only while a futures feed is expected, and only
# its reconnects since that window opened count.
# ──────────────────────────────────────────────────────────────────────────


def _off_hours_lines(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if getattr(r, "kind", None) == "reconnect_storm_off_hours"]


def test_with_no_feed_expected_a_storm_logs_one_line_and_pages_nobody(
    storm, monkeypatch, service_log_records
) -> None:
    import connector as connector_mod

    monkeypatch.setattr(connector_mod, "feed_window_start", lambda _now: None)
    storm.reconnects(storm.threshold + 1)

    storm.connector._maybe_alert_storm()
    state.record_reconnect()
    storm.connector._maybe_alert_storm()

    assert storm.captured == []
    # Unstamped, so a storm still going at the reopen does not wait out the hour.
    assert state.storm_alerted_at is None
    (line,) = _off_hours_lines(service_log_records)
    assert line.levelno == logging.WARNING
    assert (line.scope, line.count, line.threshold) == (
        "connector",
        storm.threshold + 1,
        storm.threshold,
    )


def test_with_no_feed_expected_reconnects_below_the_threshold_log_nothing(
    storm, monkeypatch, service_log_records
) -> None:
    import connector as connector_mod

    monkeypatch.setattr(connector_mod, "feed_window_start", lambda _now: None)
    storm.reconnects(storm.threshold - 1)

    storm.connector._maybe_alert_storm()

    assert _off_hours_lines(service_log_records) == []
    assert storm.captured == []


def test_after_a_reopen_only_the_reconnects_since_the_open_count(storm, monkeypatch) -> None:
    """A weekend storm that ended before the open, then one routine drop, is over."""
    import connector as connector_mod

    monkeypatch.setattr(connector_mod, "feed_window_start", lambda now: now - timedelta(minutes=5))
    now = datetime.now(UTC)
    before_the_open = [now - timedelta(minutes=6 + 2 * i) for i in range(storm.threshold)]
    state.reconnect_times.extend(before_the_open)
    state.reconnect_times.append(now - timedelta(minutes=1))

    storm.connector._maybe_alert_storm()

    assert storm.captured == []

    storm.reconnects(storm.threshold)
    storm.connector._maybe_alert_storm()

    ((msg, kwargs),) = storm.captured
    assert msg == "uw-stream reconnect storm"
    assert kwargs["context"]["reconnects_last_hour"] == storm.threshold + 1


def test_a_long_open_feed_window_still_counts_only_the_last_hour(storm) -> None:
    """The fixture's window opened a day ago: the hour is what bounds the count."""
    state.reconnect_times.extend([datetime.now(UTC) - timedelta(minutes=61)] * storm.threshold)

    storm.connector._maybe_alert_storm()

    assert storm.captured == []


def test_reconnects_since_counts_from_the_cutoff_on() -> None:
    cutoff = datetime.now(UTC)
    state.reconnect_times.clear()
    state.reconnect_times.extend(
        [cutoff - timedelta(microseconds=1), cutoff, cutoff + timedelta(seconds=1)]
    )
    try:
        assert state.reconnects_since(cutoff) == 2
    finally:
        state.reconnect_times.clear()


@pytest.mark.asyncio
async def test_rapid_clean_closes_alert_once_however_many_reconnects(monkeypatch) -> None:
    """``run`` end to end: four times the threshold of clean closes, one alert."""
    import connector as connector_mod

    class _FakeSettings:
        channel_shards: ClassVar[list[list[str]]] = [["a"]]
        ws_url = "wss://example/socket"

    monkeypatch.setattr(connector_mod, "settings", _FakeSettings())
    _open_feed_window(monkeypatch)
    captured: list[str] = []
    monkeypatch.setattr(
        connector_mod,
        "capture_message",
        lambda msg, **_kw: captured.append(msg),
    )

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr(connector_mod.asyncio, "sleep", _no_sleep)
    monkeypatch.setattr(connector_mod, "_INITIAL_BACKOFF_S", 0.0)

    closes = connector_mod._RECONNECT_STORM_THRESHOLD * 4
    calls = 0

    async def _clean_close(self) -> None:
        nonlocal calls
        calls += 1
        if calls > closes:
            raise asyncio.CancelledError()

    monkeypatch.setattr(Connector, "_connect_once", _clean_close)
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=1))

    state.reconnect_times.clear()
    try:
        with pytest.raises(asyncio.CancelledError):
            await connector.run()
        assert captured == ["uw-stream reconnect storm"]
    finally:
        state.reconnect_times.clear()


@pytest.mark.asyncio
async def test_ws_connected_set_to_true_when_subscribe_succeeds(monkeypatch) -> None:
    """Mirror of the previous test: when subscribe completes cleanly,
    the flag does flip to True before the receive loop starts.
    """
    queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    connector = Connector(channels=["good-channel"], receive_queue=queue)

    subscribe_called = False

    async def _ok_subscribe(_ws):
        nonlocal subscribe_called
        subscribe_called = True
        # ws_connected MUST still be False at the moment subscribe runs;
        # the connector flips it only after subscribe returns. This is
        # what guarantees /healthz never lies during the join window.
        assert state.ws_connected is False

    class _ConnCtx:
        async def __aenter__(self):
            return _AsyncIterableWS([])

        async def __aexit__(self, exc_type, exc, tb):
            return False

    def _fake_connect(*_args, **_kwargs):
        return _ConnCtx()

    import connector as connector_mod

    monkeypatch.setattr(connector, "_subscribe_all", _ok_subscribe)
    monkeypatch.setattr(connector_mod.websockets, "connect", _fake_connect)

    assert state.ws_connected is False

    await connector._connect_once()

    assert subscribe_called is True
    assert state.ws_connected is True


# ── self-healing re-subscribe (_reconcile_once / _reconcile_subscriptions) ──


@pytest.mark.asyncio
async def test_reconcile_once_rejoins_only_unacked_channels() -> None:
    """Self-healing core: re-send a join for every channel still
    subscribed=False, and skip the ones the router has already acked.
    """
    ws = FakeWebSocket()
    connector = Connector(channels=["a", "b", "c"], receive_queue=asyncio.Queue(maxsize=1))
    state.channel("a").subscribed = True  # acked → must NOT re-join
    state.channel("b").subscribed = False  # stuck → re-join
    state.channel("c").subscribed = False  # stuck → re-join

    rejoined = await connector._reconcile_once(ws)

    assert rejoined == ["b", "c"]
    sent_channels = [json.loads(f)["channel"] for f in ws.sent]
    assert sent_channels == ["b", "c"]
    # Frames go out as WS TEXT (str), never BINARY (bytes) — UW drops binary.
    assert all(isinstance(f, str) for f in ws.sent)


@pytest.mark.asyncio
async def test_reconcile_once_noop_when_all_acked() -> None:
    """When every channel is acked, reconcile sends nothing."""
    ws = FakeWebSocket()
    connector = Connector(channels=["a", "b"], receive_queue=asyncio.Queue(maxsize=1))
    state.channel("a").subscribed = True
    state.channel("b").subscribed = True

    rejoined = await connector._reconcile_once(ws)

    assert rejoined == []
    assert ws.sent == []


@pytest.mark.asyncio
async def test_reconcile_once_ignores_other_shards_channels() -> None:
    """A shard only re-joins ITS OWN channels — never another shard's stuck
    channel (each shard owns a different socket).
    """
    ws = FakeWebSocket()
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=1))
    state.channel("a").subscribed = True  # this shard, acked
    state.channel("z").subscribed = False  # ANOTHER shard's stuck channel

    rejoined = await connector._reconcile_once(ws)

    assert rejoined == []  # must not touch z
    assert ws.sent == []


@pytest.mark.asyncio
async def test_reconcile_does_not_reset_subscribed_flag() -> None:
    """Re-joining must NOT clear an acked channel's flag, and must leave a
    stuck channel's flag False (the ack from the re-join flips it True later).
    """
    ws = FakeWebSocket()
    connector = Connector(channels=["a", "b"], receive_queue=asyncio.Queue(maxsize=1))
    state.channel("a").subscribed = True
    state.channel("b").subscribed = False

    await connector._reconcile_once(ws)

    assert state.channel("a").subscribed is True  # untouched
    assert state.channel("b").subscribed is False  # still pending its ack


@pytest.mark.asyncio
async def test_reconcile_subscriptions_returns_on_connection_closed(
    monkeypatch,
) -> None:
    """If the socket drops mid-reconcile, the loop returns cleanly (no raise)
    so the connect loop can reconnect + resubscribe from scratch.
    """
    import connector as connector_mod

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr(connector_mod.asyncio, "sleep", _no_sleep)

    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=1))
    state.channel("a").subscribed = False  # stuck → reconcile will try to send

    class _ClosedWS:
        async def send(self, _frame) -> None:
            raise websockets.ConnectionClosed(None, None)

    # Must complete without raising — the loop catches ConnectionClosed.
    await connector._reconcile_subscriptions(_ClosedWS())


# ──────────────────────────────────────────────────────────────────────────
# AUD-M28: over-cap-shed defense — clean-close storm alerting + a sub-threshold
# session must NOT reset the reconnect backoff.
# ──────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_clean_close_storm_trips_alert(monkeypatch) -> None:
    """Repeated rapid CLEAN closes must trip the storm alert.

    A provider shedding an over-cap connection (the 50-channel-cap incident
    class) accepts the joins and then sends a graceful close — no exception.
    ``_connect_once`` returns cleanly, so before this fix the clean-close
    branch in ``run()`` recorded the reconnect but never storm-checked, and
    the incident stayed silent. This drives that branch ``threshold`` times
    and asserts ``_maybe_alert_storm`` fires.
    """
    import connector as connector_mod

    # Single shard → threshold is the bare base.
    class _FakeSettings:
        channel_shards: ClassVar[list[list[str]]] = [["a"]]
        ws_url = "wss://example/socket"

    monkeypatch.setattr(connector_mod, "settings", _FakeSettings())
    _open_feed_window(monkeypatch)

    captured: list[str] = []
    monkeypatch.setattr(
        connector_mod,
        "capture_message",
        lambda msg, **_kw: captured.append(msg),
    )

    # No real backoff sleeps.
    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr(connector_mod.asyncio, "sleep", _no_sleep)
    monkeypatch.setattr(connector_mod, "_INITIAL_BACKOFF_S", 0.0)

    threshold = connector_mod._RECONNECT_STORM_THRESHOLD
    # _connect_once returns cleanly (no raise) `threshold` times — the
    # over-cap-shed pattern — then cancels to end the run loop.
    calls = 0

    async def _clean_close(self) -> None:
        nonlocal calls
        calls += 1
        if calls > threshold:
            raise asyncio.CancelledError()
        await asyncio.sleep(0)  # clean return → graceful-close branch

    monkeypatch.setattr(Connector, "_connect_once", _clean_close)

    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=1))

    state.reconnect_times.clear()
    try:
        with pytest.raises(asyncio.CancelledError):
            await connector.run()
        # The clean-close branch storm-checked on every iteration and tripped
        # once the count crossed the threshold.
        assert captured == ["uw-stream reconnect storm"], (
            "rapid clean closes must trip the storm alert from the clean-close "
            f"branch, but capture_message was called with: {captured}"
        )
    finally:
        state.reconnect_times.clear()


@pytest.mark.parametrize(
    ("min_healthy_s", "expect_established", "label"),
    [
        # Threshold far above any real elapsed time → the (near-instant) session
        # is sub-threshold → a flap → must NOT count as established.
        (1.0e9, False, "flap"),
        # Threshold below any real elapsed time → any session clears it →
        # healthy → must count as established.
        (-1.0, True, "healthy"),
    ],
)
@pytest.mark.asyncio
async def test_connect_once_marks_established_only_after_healthy_duration(
    monkeypatch, min_healthy_s: float, expect_established: bool, label: str
) -> None:
    """``_established`` keys on session DURATION, not subscribe success.

    Drives the REAL ``_connect_once`` (the over-cap-shed pattern: subscribe
    accepts the joins, then the socket closes). The healthy threshold is moved
    relative to the real elapsed time rather than stubbing the monotonic clock
    (asyncio internals also read ``time.monotonic``, so a hard 2-value stub is
    fragile). A sub-threshold session must leave ``_established`` False so
    ``run`` escalates the backoff on a flap; a healthy session must flip it True.
    """
    import connector as connector_mod

    monkeypatch.setattr(connector_mod, "_MIN_HEALTHY_SESSION_S", min_healthy_s)

    class _ConnCtx:
        async def __aenter__(self):
            return _AsyncIterableWS([])  # empty → receive loop exits at once

        async def __aexit__(self, exc_type, exc, tb):
            return False

    def _fake_connect(*_args, **_kwargs):
        return _ConnCtx()

    async def _ok_subscribe(_ws):
        return None  # over-cap-shed accepts the joins...

    monkeypatch.setattr(connector_mod.websockets, "connect", _fake_connect)

    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10))
    monkeypatch.setattr(connector, "_subscribe_all", _ok_subscribe)

    assert connector._established is False
    await connector._connect_once()  # ...then the socket closes

    assert connector._established is expect_established, (
        f"a {label} session should set _established={expect_established} "
        "(subscribe success alone must not count a flap as healthy)"
    )


@pytest.mark.asyncio
async def test_sub_threshold_flaps_keep_escalating_backoff(monkeypatch) -> None:
    """Repeated sub-threshold sessions must keep escalating backoff (no reset).

    ``run`` keys the backoff reset on ``_established``. A flap leaves it False,
    so the backoff must keep doubling across consecutive flaps — the defense
    against an over-cap-shed ~1s tight reconnect loop — and reset only when a
    session finally proves healthy.

    Sequence: iter1 flap (escalate 1→2), iter2 flap (escalate 2→4), iter3
    healthy (reset to 1), iter4 cancels. The recorded sleeps pin it.
    """
    import connector as connector_mod

    sleeps: list[float] = []

    async def _record_sleep(d: float) -> None:
        sleeps.append(d)

    monkeypatch.setattr(connector_mod.asyncio, "sleep", _record_sleep)
    monkeypatch.setattr(connector_mod, "_INITIAL_BACKOFF_S", 1.0)
    monkeypatch.setattr(connector_mod, "_MAX_BACKOFF_S", 60.0)

    calls = 0

    async def _conn(self) -> None:
        nonlocal calls
        calls += 1
        if calls in (1, 2):
            # Flap: subscribed then dropped before the healthy threshold, so
            # the real _connect_once would leave _established False. Simulate
            # that, then raise ConnectionClosed like a real socket drop.
            self._established = False
            raise websockets.ConnectionClosed(None, None)
        if calls == 3:
            # Healthy session: stayed up past the threshold → _established True.
            self._established = True
            raise websockets.ConnectionClosed(None, None)
        raise asyncio.CancelledError()

    monkeypatch.setattr(Connector, "_connect_once", _conn)

    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10))

    with pytest.raises(asyncio.CancelledError):
        await connector.run()

    # iter1 flap: not established → sleep(~1.0), escalate to 2.0
    # iter2 flap: still not established → sleep(~2.0), escalate to 4.0
    # iter3 healthy: established → reset to 1.0, sleep(~1.0), no escalation
    # iter4: CancelledError before any sleep
    # Sleeps are jittered by ±_BACKOFF_JITTER_FRACTION, so assert each
    # realized sleep falls in the band around its un-jittered base. The
    # escalation schedule itself (1→2→4, reset to 1) is what's under test
    # and is driven by the un-jittered ``backoff``.
    f = connector_mod._BACKOFF_JITTER_FRACTION
    expected_bases = [1.0, 2.0, 1.0]
    assert len(sleeps) == len(expected_bases), (
        f"expected {len(expected_bases)} sleeps, got {sleeps}"
    )
    for realized, base in zip(sleeps, expected_bases, strict=True):
        assert base * (1 - f) <= realized <= base * (1 + f), (
            "sub-threshold flaps must keep escalating backoff (1→2→4); only a "
            f"healthy session resets it to 1.0. realized sleep {realized} out "
            f"of jitter band around base {base}. recorded sleeps: {sleeps}"
        )


# ──────────────────────────────────────────────────────────────────────────
# Disconnect diagnostics. Production drops ~50-260 sockets/day with "no close
# frame received or sent", torn down within ~2 ms of the container. Every
# disconnect log line must carry the shard, both close frames, the transport
# error websockets chains via ``raise ... from``, the session stats, and the
# socket addresses (a drop is matched to Railway network-flow logs by port).
# ──────────────────────────────────────────────────────────────────────────

_LOCAL_ADDR = ("10.250.1.7", 54321)
_REMOTE_ADDR = ("104.18.24.1", 443)
_SECRET = "SUPER_SECRET_UW_TOKEN"
_SECRET_URL = f"wss://api.unusualwhales.com/socket?token={_SECRET}"
# What a trace lookup that succeeds reports (203.0.113.0/24 is a documentation range).
_TRACE_RESULT = egress.Trace(ip="203.0.113.9", colo="DFW", loc="US")


def _handshake(cf_ray: str | None, *, header: str = "CF-RAY") -> Response:
    """The handshake response websockets keeps on a connection; ``cf_ray`` None sends no such header."""
    headers = Headers([("Server", "cloudflare")])
    if cf_ray is not None:
        headers[header] = cf_ray
    return Response(101, "Switching Protocols", headers)


# Every disconnect line carries these, None where they don't apply.
_DIAG_FIELDS = frozenset(
    {
        "shard",
        "exc_type",
        "err",
        "close_rcvd",
        "close_sent",
        "cause_type",
        "cause",
        "cause_errno",
        "session_s",
        "frames",
        "since_last_frame_s",
        "local_addr",
        "remote_addr",
        "cf_ray",
        "cf_colo",
        "egress_ip",
        "forced",
        "backoff",
    }
)


def _closed_from(cause: BaseException | None, **kwargs: Any) -> websockets.ConnectionClosedError:
    """A ConnectionClosedError chained the way websockets 17 raises it:
    ``raise self.protocol.close_exc from self.recv_exc`` (cause may be None)."""
    exc = websockets.ConnectionClosedError(kwargs.get("rcvd"), kwargs.get("sent"))
    exc.__cause__ = cause
    exc.__suppress_context__ = True
    return exc


def _raised_inside_except(
    outer: BaseException, inner: BaseException, *, from_none: bool = False
) -> BaseException:
    """``outer`` as Python leaves it after being raised inside ``except inner``.

    Without ``from``, Python links ``inner`` as ``__context__``. With
    ``from None`` it still links it, but sets ``__suppress_context__``.
    """
    try:
        try:
            raise inner
        except type(inner):
            if from_none:
                raise outer from None
            raise outer  # noqa: B904 - the implicit chain is what's under test
    except type(outer) as caught:
        return caught
    raise AssertionError("unreachable")


class _SessionWS:
    """Fake connection for one session: yields ``frames``, then ends.

    ``end`` is raised to end the session the way the real ``async for`` ends an
    abnormal close; ``None`` ends the iteration cleanly, as a graceful close
    does. ``protocol`` holds the close frames where websockets' sans-I/O
    protocol object keeps them.
    """

    def __init__(
        self,
        frames: list[bytes],
        end: BaseException | None = None,
        *,
        pre_frame_delay_s: float = 0.0,
        close_rcvd: Close | None = None,
        close_sent: Close | None = None,
        response: Response | None = None,
    ) -> None:
        self.local_address = _LOCAL_ADDR
        self.remote_address = _REMOTE_ADDR
        # The handshake response websockets keeps on the connection.
        self.response = response
        self.protocol = SimpleNamespace(close_rcvd=close_rcvd, close_sent=close_sent)
        self._frames = frames
        self._end = end
        self._pre_frame_delay_s = pre_frame_delay_s

    def __aiter__(self):
        return self._iter()

    async def _iter(self):
        await asyncio.sleep(self._pre_frame_delay_s)
        for frame in self._frames:
            yield frame
        if self._end is not None:
            raise self._end


class _ConnectCtx:
    """Stand-in for ``websockets.connect(...)``: enters to ``ws`` or raises."""

    def __init__(
        self,
        ws: _SessionWS | None = None,
        enter_exc: BaseException | None = None,
    ) -> None:
        self._ws = ws
        self._enter_exc = enter_exc

    async def __aenter__(self):
        if self._enter_exc is not None:
            raise self._enter_exc
        return self._ws

    async def __aexit__(self, exc_type, exc, tb):
        return False


def _script_connects(monkeypatch, connector: Connector, attempts: list[_ConnectCtx]) -> None:
    """Make ``connector.run()`` connect through ``attempts``, then end with CancelledError.

    Each ``websockets.connect`` call returns the next context; once they run
    out, connect raises CancelledError to end the loop. Backoff is zeroed and
    the storm alert stubbed so only the disconnect log lines vary.
    """
    import connector as connector_mod

    pending = list(attempts)

    def _fake_connect(*_args, **_kwargs):
        if not pending:
            raise asyncio.CancelledError()
        return pending.pop(0)

    async def _noop_subscribe(_ws):
        return None

    monkeypatch.setattr(connector_mod.websockets, "connect", _fake_connect)
    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    monkeypatch.setattr(connector_mod, "_INITIAL_BACKOFF_S", 0.0)
    monkeypatch.setattr(connector_mod, "capture_message", lambda *_a, **_k: None)


async def _run_attempts(monkeypatch, connector: Connector, attempts: list[_ConnectCtx]) -> None:
    """Drive the REAL ``run()`` → ``_connect_once`` through ``attempts``."""
    _script_connects(monkeypatch, connector, attempts)

    with pytest.raises(asyncio.CancelledError):
        await connector.run()


def _only(records: list[logging.LogRecord], msg: str) -> logging.LogRecord:
    matches = [r for r in records if r.getMessage() == msg]
    assert len(matches) == 1, (
        f"expected exactly one {msg!r} record, got {[r.getMessage() for r in records]}"
    )
    return matches[0]


@pytest.mark.asyncio
async def test_disconnect_log_reports_transport_cause_and_session(
    monkeypatch, service_log_records
) -> None:
    """The production failure: ConnectionClosedError chained from an
    ECONNRESET. The log line must name the shard, the exception class, both
    (absent) close frames, the reset error and its errno, the session's age
    and frame stats, and the socket addresses.
    """
    reset = ConnectionResetError(errno.ECONNRESET, "Connection reset by peer")
    ws = _SessionWS(
        [b"f1", b"f2", b"f3"],
        end=_closed_from(reset),
        pre_frame_delay_s=0.05,
    )
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10), name="shard-3"
    )

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    rec = _only(service_log_records, "WS connection unavailable")
    assert rec.__dict__.keys() >= _DIAG_FIELDS
    assert rec.shard == "shard-3"
    assert rec.exc_type == "ConnectionClosedError"
    assert rec.err == "no close frame received or sent"
    assert rec.close_rcvd is None
    assert rec.close_sent is None
    assert rec.cause_type == "ConnectionResetError"
    assert rec.cause == repr(reset)
    assert rec.cause_errno == errno.ECONNRESET
    assert rec.frames == 3
    # The frames arrived ~50 ms after connect, then the socket died at once:
    # session age spans the wait, time-since-last-frame does not.
    assert isinstance(rec.session_s, float)
    assert isinstance(rec.since_last_frame_s, float)
    assert 0.0 <= rec.since_last_frame_s < rec.session_s
    assert rec.local_addr == "10.250.1.7:54321"
    assert rec.remote_addr == "104.18.24.1:443"
    # Nothing asked for this drop: it is one of the genuine ones.
    assert rec.forced is None
    assert rec.backoff == 0.0


@pytest.mark.asyncio
async def test_disconnect_log_without_cause_reports_close_frames(
    monkeypatch, service_log_records
) -> None:
    """A ConnectionClosedError with no chained cause (websockets raises it
    ``from None`` on a bare TCP EOF) logs None cause fields without crashing,
    and a close frame we sent (our keepalive timeout) shows up as code+reason.
    """
    keepalive = Close(1011, "keepalive ping timeout")
    ws = _SessionWS([], end=_closed_from(None, sent=keepalive))
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="ws")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    rec = _only(service_log_records, "WS connection unavailable")
    assert rec.__dict__.keys() >= _DIAG_FIELDS
    assert rec.exc_type == "ConnectionClosedError"
    assert rec.cause_type is None
    assert rec.cause is None
    assert rec.cause_errno is None
    assert rec.close_rcvd is None
    assert rec.close_sent == {"code": 1011, "reason": "keepalive ping timeout"}
    # Connected but nothing arrived: zero frames, no last-frame age.
    assert rec.frames == 0
    assert rec.since_last_frame_s is None
    assert isinstance(rec.session_s, float)


@pytest.mark.asyncio
async def test_clean_close_log_carries_diag_fields(monkeypatch, service_log_records) -> None:
    """A graceful close raises nothing, so the close frames come from the
    socket's protocol state. Same field set as the exception branches."""
    going_away = Close(1001, "going away")
    ws = _SessionWS(
        [b"f1", b"f2"],
        end=None,
        close_rcvd=going_away,
        close_sent=going_away,
    )
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-0")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    rec = _only(service_log_records, "WS closed cleanly, reconnecting after grace")
    assert rec.__dict__.keys() >= _DIAG_FIELDS
    assert rec.shard == "shard-0"
    assert rec.exc_type is None
    assert rec.err is None
    assert rec.cause_type is None
    assert rec.close_rcvd == {"code": 1001, "reason": "going away"}
    assert rec.close_sent == {"code": 1001, "reason": "going away"}
    assert rec.frames == 2
    assert isinstance(rec.session_s, float)
    assert isinstance(rec.since_last_frame_s, float)
    assert rec.local_addr == "10.250.1.7:54321"
    assert rec.remote_addr == "104.18.24.1:443"


@pytest.mark.parametrize(
    ("enter_exc", "msg", "exc_type"),
    [
        (websockets.InvalidHandshake(), "WS connection unavailable", "InvalidHandshake"),
        (
            ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused"),
            "WS transport error",
            "ConnectionRefusedError",
        ),
    ],
)
@pytest.mark.asyncio
async def test_pre_connect_failure_logs_no_session(
    monkeypatch, service_log_records, enter_exc: BaseException, msg: str, exc_type: str
) -> None:
    """A handshake reject or TCP failure never opened a socket: every session
    field is None, and building the line doesn't crash on the missing socket."""
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-1")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(enter_exc=enter_exc)])

    rec = _only(service_log_records, msg)
    assert rec.__dict__.keys() >= _DIAG_FIELDS
    assert rec.shard == "shard-1"
    assert rec.exc_type == exc_type
    assert rec.session_s is None
    assert rec.frames is None
    assert rec.since_last_frame_s is None
    assert rec.local_addr is None
    assert rec.remote_addr is None
    assert rec.cf_ray is None
    assert rec.cf_colo is None
    assert rec.egress_ip is None
    assert rec.close_rcvd is None
    assert rec.close_sent is None
    assert rec.cause_type is None


@pytest.mark.asyncio
async def test_disconnect_cause_falls_back_to_implicit_context(
    monkeypatch, service_log_records
) -> None:
    """An exception raised inside ``except`` WITHOUT ``from`` has no
    ``__cause__``. The transport error it was handling, linked as
    ``__context__``, is reported as the cause."""
    reset = ConnectionResetError(errno.ECONNRESET, "Connection reset by peer")
    closed = _raised_inside_except(websockets.ConnectionClosedError(None, None), reset)
    ws = _SessionWS([b"f1"], end=closed)
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10))

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    rec = _only(service_log_records, "WS connection unavailable")
    assert rec.cause_type == "ConnectionResetError"
    assert rec.cause == repr(reset)
    assert rec.cause_errno == errno.ECONNRESET


@pytest.mark.asyncio
async def test_disconnect_cause_honours_from_none(monkeypatch, service_log_records) -> None:
    """``raise ... from None`` suppresses the implicit context, so it must not
    be reported as the cause. Mirrors websockets' client handshake check:
    ``raise InvalidHeader("Sec-WebSocket-Accept") from None`` inside
    ``except KeyError``."""
    rejected = _raised_inside_except(
        websockets.InvalidHeader("Sec-WebSocket-Accept"),
        KeyError("Sec-WebSocket-Accept"),
        from_none=True,
    )
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10))

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(enter_exc=rejected)])

    rec = _only(service_log_records, "WS connection unavailable")
    assert rec.exc_type == "InvalidHeader"
    assert rec.cause_type is None
    assert rec.cause is None
    assert rec.cause_errno is None


@pytest.mark.asyncio
async def test_session_fields_reset_between_attempts(monkeypatch, service_log_records) -> None:
    """A failed connect after a real session must not report the previous
    socket's age, frames or addresses: each attempt starts from nothing."""
    first = _SessionWS(
        [b"f1"],
        end=_closed_from(ConnectionResetError(errno.ECONNRESET, "reset")),
        pre_frame_delay_s=0.05,
        response=_handshake("a5a99a668950d873-MCI"),
    )
    refused = ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10))
    # The first session's lookup answers at once, so its IP is on that session's record.
    monkeypatch.setattr(egress, "lookup", _Lookup(result=_TRACE_RESULT))

    await _run_attempts(
        monkeypatch, connector, [_ConnectCtx(first), _ConnectCtx(enter_exc=refused)]
    )

    dropped = _only(service_log_records, "WS connection unavailable")
    assert dropped.frames == 1
    assert dropped.local_addr == "10.250.1.7:54321"
    assert dropped.cf_ray == "a5a99a668950d873-MCI"
    assert dropped.egress_ip == _TRACE_RESULT.ip

    rec = _only(service_log_records, "WS transport error")
    assert rec.session_s is None
    assert rec.frames is None
    assert rec.since_last_frame_s is None
    assert rec.local_addr is None
    assert rec.remote_addr is None
    assert rec.cf_ray is None
    assert rec.cf_colo is None
    assert rec.egress_ip is None


@pytest.mark.asyncio
async def test_disconnect_logs_never_contain_ws_token(monkeypatch, service_log_records) -> None:
    """The WS URL carries the UW key as ``?token=``. Even when the exception
    text and its chained cause both embed that URL, no emitted record, raw
    or JSON-formatted, may contain the key."""
    import connector as connector_mod

    monkeypatch.setattr(
        connector_mod,
        "settings",
        SimpleNamespace(ws_url=_SECRET_URL, channel_shards=[["a"]]),
    )

    pre_connect = OSError(f"cannot connect to {_SECRET_URL}")
    pre_connect.__cause__ = RuntimeError(f"resolver failed for {_SECRET_URL}")
    mid_session = _SessionWS([b"f1"], end=_closed_from(OSError(f"read failed on {_SECRET_URL}")))
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10))

    await _run_attempts(
        monkeypatch,
        connector,
        [_ConnectCtx(enter_exc=pre_connect), _ConnectCtx(mid_session)],
    )

    # Both disconnect lines were emitted (so the check below isn't vacuous).
    assert _only(service_log_records, "WS transport error").cause_type == "RuntimeError"
    assert _only(service_log_records, "WS connection unavailable").cause_type == "OSError"

    formatter = JsonFormatter()
    for record in service_log_records:
        line = formatter.format(record)
        assert _SECRET not in line, f"token leaked into formatted record: {line}"
        raw_values = " ".join(repr(v) for v in record.__dict__.values())
        assert _SECRET not in raw_values, (
            f"token leaked into raw record {record.getMessage()!r}: {raw_values}"
        )


@pytest.mark.asyncio
async def test_unexpected_disconnect_sends_diag_to_sentry(monkeypatch, service_log_records) -> None:
    """The catch-all branch logs nothing of its own; it reports to Sentry. The
    capture must carry the same disconnect diagnostics as context, with the
    existing tag, and the token scrubbed out of the exception text and cause."""
    import connector as connector_mod

    monkeypatch.setattr(
        connector_mod,
        "settings",
        SimpleNamespace(ws_url=_SECRET_URL, channel_shards=[["a"]]),
    )
    captured: list[tuple[BaseException, dict[str, Any]]] = []
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-2")
    # What the session's record held when the capture was made: ``_connect_once``
    # starts the next attempt's record straight after.
    egress_ips: list[str | None] = []

    def _capture(exc: BaseException, **kwargs: Any) -> None:
        captured.append((exc, kwargs))
        egress_ips.append(connector._session_diag.egress_ip)

    monkeypatch.setattr(connector_mod, "capture_exception", _capture)

    boom = RuntimeError(f"unexpected failure on {_SECRET_URL}")
    boom.__cause__ = ValueError(f"bad state for {_SECRET_URL}")
    # The lookup answers before the session dies, so the egress IP is on its record.
    monkeypatch.setattr(egress, "lookup", _Lookup(result=_TRACE_RESULT))
    ws = _SessionWS(
        [b"f1", b"f2"],
        end=boom,
        pre_frame_delay_s=0.05,
        response=_handshake("a5a99a668950d873-MCI"),
    )

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    assert len(captured) == 1, f"expected one Sentry capture, got {captured}"
    exc, kwargs = captured[0]
    assert exc is boom
    assert kwargs["tags"] == {"component": "connector"}
    ctx = kwargs["context"]["disconnect"]
    assert ctx["shard"] == "shard-2"
    assert ctx["exc_type"] == "RuntimeError"
    assert ctx["cause_type"] == "ValueError"
    assert ctx["frames"] == 2
    assert isinstance(ctx["session_s"], float)
    assert isinstance(ctx["since_last_frame_s"], float)
    assert ctx["local_addr"] == "10.250.1.7:54321"
    assert ctx["remote_addr"] == "104.18.24.1:443"
    # The Cloudflare ray goes to Sentry with the rest; the egress IP is not in the context.
    assert ctx["cf_ray"] == "a5a99a668950d873-MCI"
    assert ctx["cf_colo"] == "MCI"
    assert egress_ips == [_TRACE_RESULT.ip]  # the IP was on the record, so the checks below bite
    assert "egress_ip" not in ctx
    assert _TRACE_RESULT.ip not in json.dumps(kwargs["context"], default=str)
    assert _SECRET not in json.dumps(kwargs["context"], default=str)
    # No disconnect log line of its own: the catch-all reports via Sentry only.
    assert not [r for r in service_log_records if r.levelno >= logging.WARNING]


@pytest.mark.parametrize(
    ("addr", "expected"),
    [
        (("10.0.0.5", 443), "10.0.0.5:443"),
        # IPv6 sockname is a 4-tuple; the host gets brackets.
        (("2606:4700::6812:1801", 443, 0, 0), "[2606:4700::6812:1801]:443"),
        (None, None),
        # AF_UNIX gives a path string, not a host/port tuple.
        ("/tmp/sock", None),
        ((), None),
    ],
)
def test_format_addr(addr: object, expected: str | None) -> None:
    import connector as connector_mod

    assert connector_mod._format_addr(addr) == expected


# --- Shutdown: abort() and a shutdown cancel in the receive-loop finally -----


class _TransportStub:
    """The slice of an asyncio transport ``Connector.abort`` uses."""

    def __init__(self) -> None:
        self.aborted = 0

    def abort(self) -> None:
        self.aborted += 1


class _IdleWS:
    """A connected socket with a transport, whose receive loop idles forever."""

    local_address = _LOCAL_ADDR
    remote_address = _REMOTE_ADDR
    response = None

    def __init__(self, transport: _TransportStub) -> None:
        self.transport = transport
        self.protocol = SimpleNamespace(close_rcvd=None, close_sent=None)

    def __aiter__(self):
        return self._iter()

    async def _iter(self):
        await asyncio.sleep(3600)
        yield b""  # makes this an async generator


def test_abort_before_any_connection_is_a_no_op() -> None:
    Connector(channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=1)).abort()


@pytest.mark.asyncio
async def test_abort_closes_a_real_websockets_connection() -> None:
    # The other abort tests use a stub transport; this one checks the attribute
    # path (connection.transport.abort) against the installed websockets.
    from websockets.protocol import State

    async def _server_handler(connection) -> None:
        await connection.wait_closed()

    async with websockets.serve(_server_handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
            connector = Connector(channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=1))
            connector._ws = ws

            connector.abort()

            await asyncio.wait_for(ws.wait_closed(), timeout=2.0)
            assert ws.protocol.state is State.CLOSED
            connector.abort()  # on an already closed transport: still a no-op


@pytest.mark.asyncio
async def test_abort_drops_the_socket_of_a_connector_cancelled_mid_close(monkeypatch) -> None:
    """websockets calls transport.abort() only when its closing handshake times
    out, not when the handshake is cancelled. _shutdown's stop_producers step
    cancels the connector once (it enters the close) and, if the close does not
    finish in time, run_bounded cancels it again, which unwinds it out of the
    handshake with the socket still open. Connector.abort() is how _shutdown
    closes that socket before it releases the lease.
    """
    import connector as connector_mod

    transport = _TransportStub()
    ws = _IdleWS(transport)
    in_close = asyncio.Event()

    class _HungCloseCtx:
        async def __aenter__(self):
            return ws

        async def __aexit__(self, exc_type, exc, tb):
            in_close.set()
            await asyncio.Event().wait()  # the peer never answers the close frame

    async def _noop_subscribe(_ws) -> None:
        return None

    connector = Connector(channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=1))
    monkeypatch.setattr(connector_mod.websockets, "connect", lambda *_a, **_k: _HungCloseCtx())
    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)

    task = asyncio.create_task(connector.run())
    await asyncio.sleep(0.05)  # connected, idling in the receive loop
    task.cancel()  # the step's cancel: unwinds into the hung close
    await asyncio.wait_for(in_close.wait(), timeout=1.0)
    task.cancel()  # run_bounded's cancel at the step's deadline
    await asyncio.wait({task}, timeout=1.0)

    assert task.cancelled()
    assert transport.aborted == 0  # the handshake never got as far as aborting

    connector.abort()

    assert transport.aborted == 1


@pytest.mark.asyncio
async def test_a_shutdown_cancel_during_the_receive_loop_finally_is_not_swallowed(
    monkeypatch,
) -> None:
    """The receive loop's finally cancels the reconcile task and awaits it. That
    await sat inside ``contextlib.suppress(CancelledError)``, which also
    swallowed a shutdown cancel landing there: the connector then went on to
    reconnect instead of stopping.
    """
    import connector as connector_mod

    in_finally = asyncio.Event()
    release = asyncio.Event()
    connects = 0

    async def _slow_to_cancel(_ws) -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            in_finally.set()
            await release.wait()  # still unwinding when the shutdown cancel arrives
            raise

    async def _noop_subscribe(_ws) -> None:
        return None

    def _fake_connect(*_a, **_k):
        nonlocal connects
        connects += 1
        if connects > 1:
            # Reached only if the shutdown cancel was swallowed. Ending the run
            # here makes that a failed assertion below rather than a hang.
            raise asyncio.CancelledError()
        # The session ends by itself, which starts the finally.
        return _ConnectCtx(_SessionWS([], pre_frame_delay_s=0.02))

    connector = Connector(channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=1))
    monkeypatch.setattr(connector_mod.websockets, "connect", _fake_connect)
    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    monkeypatch.setattr(connector, "_reconcile_subscriptions", _slow_to_cancel)
    monkeypatch.setattr(connector_mod, "_INITIAL_BACKOFF_S", 0.0)

    task = asyncio.create_task(connector.run())
    try:
        await asyncio.wait_for(in_finally.wait(), timeout=1.0)  # session over, reconcile unwinding
        task.cancel()  # the shutdown cancel
        done, _ = await asyncio.wait({task}, timeout=1.0)

        assert task in done, "the connector went on instead of stopping"
        assert task.cancelled()
        assert connects == 1
    finally:
        release.set()
        if not task.done():
            task.cancel()
            await asyncio.wait({task}, timeout=1.0)


# --- per-socket stats (socket_stats) -----------------------------------------

# A trade frame as long as UW's real ones (socket_stats ignores short, ack-sized frames).
_TRADE_FRAME = (
    '["option_trades:SPY",{"id":"8f8a2c3b-1234-4567-89ab-cdef01234567","underlying_symbol":"SPY",'
    '"option_chain":"SPY261113C00600000","executed_at":1777663500000,"price":"0.55","size":25}]'
)
_OTHER_FRAME = '["flow-alerts",{"id":"b"}]'


@pytest.mark.asyncio
async def test_every_frame_goes_to_the_socket_stats_and_each_connection_starts_a_session(
    monkeypatch,
) -> None:
    events: list[tuple[str, Any]] = []
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10), name="conn0"
    )

    def _frame(_self, raw, _now) -> None:
        events.append(("frame", raw))

    def _start(_self, _now) -> None:
        events.append(("start", None))

    with (
        patch.object(SocketStats, "on_frame", autospec=True, side_effect=_frame),
        patch.object(SocketStats, "session_start", autospec=True, side_effect=_start),
    ):
        await _run_attempts(
            monkeypatch,
            connector,
            [
                _ConnectCtx(_SessionWS([_TRADE_FRAME, _OTHER_FRAME])),
                _ConnectCtx(enter_exc=OSError("refused")),  # never connected: no session
                _ConnectCtx(_SessionWS([_TRADE_FRAME])),
            ],
        )

    assert events == [
        ("start", None),
        ("frame", _TRADE_FRAME),
        ("frame", _OTHER_FRAME),
        ("start", None),
        ("frame", _TRADE_FRAME),
    ]


@pytest.mark.asyncio
async def test_on_frame_gets_the_clock_read_the_receive_loop_already_makes(monkeypatch) -> None:
    import connector as connector_mod

    # A clock that counts its own reads. If the loop read it a second time per
    # frame, the times on_frame sees would skip numbers.
    reads = itertools.count(1)
    monkeypatch.setattr(
        connector_mod, "time", SimpleNamespace(monotonic=lambda: float(next(reads)))
    )
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10), name="conn0"
    )
    nows: list[float] = []

    def _frame(_self, _raw, now) -> None:
        nows.append(now)

    async def _noop_subscribe(_ws) -> None:
        return None

    ws = _SessionWS([_TRADE_FRAME, _TRADE_FRAME, _TRADE_FRAME])
    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    monkeypatch.setattr(connector_mod.websockets, "connect", lambda *_a, **_k: _ConnectCtx(ws))

    with patch.object(SocketStats, "on_frame", autospec=True, side_effect=_frame):
        await connector._connect_once()

    assert len(nows) == 3
    assert nows[1] - nows[0] == 1.0
    assert nows[2] - nows[1] == 1.0
    assert connector._session_diag.last_frame_at == nows[-1]


@pytest.mark.asyncio
async def test_a_reconnect_measures_no_trade_gap_across_the_two_sessions(monkeypatch) -> None:
    import connector as connector_mod

    # Every clock read advances 10 s, so the two sessions' trade frames are far
    # apart: only session_start keeps that from counting as a silence.
    reads = itertools.count(0, 10)
    monkeypatch.setattr(
        connector_mod, "time", SimpleNamespace(monotonic=lambda: float(next(reads)))
    )
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10), name="conn0"
    )

    await _run_attempts(
        monkeypatch,
        connector,
        [
            _ConnectCtx(_SessionWS([_TRADE_FRAME, _OTHER_FRAME])),
            _ConnectCtx(_SessionWS([_TRADE_FRAME])),
        ],
    )

    stats = socket_stats.get("conn0")
    assert (stats.frames, stats.trade_frames) == (3, 2)
    assert stats.silences == 0
    assert stats.interval_max_trade_gap_s == 0.0


def test_a_connector_uses_the_registered_stats_for_its_shard_name() -> None:
    first = Connector(channels=["flow-alerts"], receive_queue=asyncio.Queue(), name="conn4")
    second = Connector(channels=["flow-alerts"], receive_queue=asyncio.Queue(), name="conn4")

    assert first._stats is socket_stats.get("conn4")
    assert second._stats is first._stats
    assert first._stats.name == "conn4"


# --- connect-time logging ------------------------------------------------------
#
# Railway drops the log lines of a replica past 500 a second (it reported drops
# on 2026-11-11, 11-13 and 11-14). A full connect used to log two info lines per
# channel, about 250 channels, inside one second, and anything else logged in
# that second could be dropped with them, a real error included. Now each shard
# logs one line when its joins are acked; a join that is not acked is named.

_NO_ACCESS = {"error": "no access"}  # what UW answers a join it refuses (README)


class _SinkHandler:
    """A router handler that takes whatever the router forwards, like data."""

    name = "sink"

    async def enqueue(self, payload: dict) -> None:
        return None


class _JoinReplyWS(_SessionWS):
    """UW, as far as a join goes: each join frame is answered with a frame the
    session then delivers to the connector's receive loop, as the real socket does.

    ``replies`` maps a channel to the payload UW sends back. A channel left out
    gets the ok ack, and ``None`` is a join UW never answers. The session stays
    open until ``until()`` holds, then ends the way a graceful close does.
    """

    def __init__(self, replies: dict[str, Any], until: Callable[[], bool]) -> None:
        super().__init__([])
        self._replies = replies
        self._until = until
        self._pending: list[bytes] = []

    async def send(self, frame: str) -> None:
        channel = json.loads(frame)["channel"]
        payload = self._replies.get(channel, {"response": {}, "status": "ok"})
        if payload is not None:
            self._pending.append(orjson.dumps([channel, payload]))

    async def _iter(self):
        while True:
            while self._pending:
                yield self._pending.pop(0)
            if self._until():
                return
            await asyncio.sleep(0.005)


_JOIN_LINES = ("shard joined", "shard join incomplete")


def _join_lines(records: list[logging.LogRecord], shard: str) -> list[logging.LogRecord]:
    return [r for r in records if r.getMessage() in _JOIN_LINES and r.shard == shard]


@pytest.fixture
def short_join_wait(monkeypatch) -> float:
    """The wait a join gets before it counts as unacked, cut from 30 s, and its poll."""
    import connector as connector_mod

    monkeypatch.setattr(connector_mod, "_RESUBSCRIBE_INITIAL_DELAY_S", 0.2)
    monkeypatch.setattr(connector_mod, "_JOIN_SUMMARY_POLL_S", 0.005)
    return 0.2


async def _connect_shard(
    monkeypatch,
    records: list[logging.LogRecord],
    channels: list[str],
    replies: dict[str, Any] | None = None,
    name: str = "conn0",
    until: Callable[[], bool] | None = None,
) -> None:
    """Run the real ``_connect_once`` of one shard until it has logged its join line.

    Acks and refusals travel the real path: the session's receive loop, the shard's
    receive queue, and a running ``Router``, which sets the ``subscribed`` flags the
    connector reads. ``until`` ends the session on a condition of the test's own
    instead, for a session that ends before the join line is due.
    """
    import connector as connector_mod

    queue: asyncio.Queue = asyncio.Queue(maxsize=100)
    connector = Connector(channels=channels, receive_queue=queue, name=name)
    ws = _JoinReplyWS(replies or {}, until=until or (lambda: bool(_join_lines(records, name))))
    monkeypatch.setattr(connector_mod.websockets, "connect", lambda *_a, **_k: _ConnectCtx(ws))
    router_task = asyncio.create_task(Router({ch: _SinkHandler() for ch in channels}).run(queue))
    try:
        await asyncio.wait_for(connector._connect_once(), timeout=5.0)
    finally:
        router_task.cancel()
        await asyncio.gather(router_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_a_normal_connect_logs_one_summary_per_shard_and_no_per_channel_info_line(
    monkeypatch, service_log_records, short_join_wait
) -> None:
    shards = {
        "conn0": ["flow-alerts", "net_flow:SPY", "net_flow:QQQ"],
        "conn1": ["gex_strike_expiry:SPY", "gex_strike_expiry:QQQ"],
    }
    for name, channels in shards.items():
        await _connect_shard(monkeypatch, service_log_records, channels, name=name)

    joined = [r for r in service_log_records if r.getMessage() == "shard joined"]
    assert [(r.shard, r.channels, r.acked) for r in joined] == [("conn0", 3, 3), ("conn1", 2, 2)]
    assert all(r.levelno == logging.INFO for r in joined)
    assert all(0.0 <= r.elapsed_s < 1.0 for r in joined)
    assert [r for r in service_log_records if r.levelno >= logging.WARNING] == []
    # The per-channel lines exist (the filter below is not vacuous), all at debug.
    assert [r for r in service_log_records if hasattr(r, "channel")] != []
    assert [
        r.getMessage()
        for r in service_log_records
        if r.levelno >= logging.INFO and hasattr(r, "channel")
    ] == []


@pytest.mark.asyncio
async def test_each_join_and_each_ack_is_still_a_debug_line_naming_the_channel(
    monkeypatch, service_log_records, short_join_wait
) -> None:
    channels = ["flow-alerts", "net_flow:SPY"]

    await _connect_shard(monkeypatch, service_log_records, channels)

    for message in ("sent join frame", "channel ack received"):
        lines = [r for r in service_log_records if r.getMessage() == message]
        assert sorted(r.channel for r in lines) == sorted(channels)
        assert {r.levelno for r in lines} == {logging.DEBUG}


@pytest.mark.asyncio
async def test_subscribe_all_logs_each_join_at_debug(service_log_records) -> None:
    connector = Connector(
        channels=["flow-alerts", "option_trades:SPY"], receive_queue=asyncio.Queue(maxsize=10)
    )

    await connector._subscribe_all(FakeWebSocket())

    lines = [r for r in service_log_records if r.getMessage() == "sent join frame"]
    assert [(r.channel, r.levelno) for r in lines] == [
        ("flow-alerts", logging.DEBUG),
        ("option_trades:SPY", logging.DEBUG),
    ]


@pytest.mark.parametrize(
    ("reply", "how"),
    [(None, "never answered"), (_NO_ACCESS, "refused with an error frame")],
)
@pytest.mark.asyncio
async def test_a_join_that_is_not_acked_is_named_in_a_warning(
    monkeypatch, service_log_records, short_join_wait, reply, how
) -> None:
    """A refused join never flips ``subscribed``, so it reads as unacked like a silent one."""
    channels = ["flow-alerts", "net_flow:SPY", "net_flow:QQQ"]

    await _connect_shard(
        monkeypatch, service_log_records, channels, replies={"net_flow:SPY": reply}
    )

    (line,) = _join_lines(service_log_records, "conn0")
    assert line.getMessage() == "shard join incomplete", f"join {how}"
    assert line.levelno == logging.WARNING
    assert line.unacked == ["net_flow:SPY"]
    assert [r for r in service_log_records if r.getMessage() == "shard joined"] == []


@pytest.mark.asyncio
async def test_the_summary_counts_are_right_when_some_channels_fail(
    monkeypatch, service_log_records, short_join_wait
) -> None:
    channels = ["a", "b", "c", "d", "e"]

    await _connect_shard(
        monkeypatch,
        service_log_records,
        channels,
        replies={"b": None, "d": _NO_ACCESS},
    )

    (line,) = _join_lines(service_log_records, "conn0")
    assert (line.channels, line.acked, line.unacked) == (5, 3, ["b", "d"])
    # The line comes when the existing wait ends, not before: the missing acks
    # could still have arrived.
    assert short_join_wait <= line.elapsed_s < 1.0


@pytest.mark.asyncio
async def test_a_drop_before_the_wait_ends_logs_no_summary_and_leaves_no_task(
    monkeypatch, service_log_records, short_join_wait
) -> None:
    """The socket dies with every join unanswered: no line claims a join result, and
    the task that would have logged one does not outlive the connection."""
    import connector as connector_mod

    channels = ["flow-alerts", "net_flow:SPY"]
    connector = Connector(channels=channels, receive_queue=asyncio.Queue(maxsize=10), name="conn0")
    # UW answers none of the joins, and the session ends at once.
    ws = _JoinReplyWS(dict.fromkeys(channels), until=lambda: True)
    monkeypatch.setattr(connector_mod.websockets, "connect", lambda *_a, **_k: _ConnectCtx(ws))

    await connector._connect_once()

    assert _join_lines(service_log_records, "conn0") == []
    assert _join_summary_tasks() == []


def _join_summary_tasks() -> list[asyncio.Task]:
    return [t for t in asyncio.all_tasks() if t.get_name().startswith("join-summary:")]


def _true_after(seconds: float) -> Callable[[], bool]:
    """A condition that turns true ``seconds`` after it is first asked."""
    first_asked: list[float] = []

    def holds() -> bool:
        now = asyncio.get_running_loop().time()
        if not first_asked:
            first_asked.append(now)
        return now - first_asked[0] >= seconds

    return holds


@pytest.mark.asyncio
async def test_a_drop_while_the_summary_task_waits_logs_no_summary_and_leaves_no_task(
    monkeypatch, service_log_records
) -> None:
    """The session ends with ``_report_join`` asleep in its poll, well inside its wait.

    The test above ends the session before the task runs its first step, so the cancel
    never reaches a sleep inside ``_report_join``. Here it does: that cancel must end the
    task, not turn into a join line for a wait that never finished.

    The wait is the real 30 s, so a stalled loop cannot run it out, and the test does not
    pause afterwards. A summary logged from a cancel handler is emitted before
    ``_connect_once`` returns, because its ``finally`` gathers the task; a task that
    outlived the session shows in ``_join_summary_tasks()``.
    """
    channels = ["flow-alerts", "net_flow:SPY"]

    await _connect_shard(
        monkeypatch,
        service_log_records,
        channels,
        replies={"net_flow:SPY": None},
        until=_true_after(0.05),
    )

    assert _join_lines(service_log_records, "conn0") == []
    assert _join_summary_tasks() == []


@pytest.mark.asyncio
async def test_an_outer_cancel_while_the_summary_task_waits_logs_no_summary_and_leaves_no_task(
    monkeypatch, service_log_records
) -> None:
    """A shutdown cancel of the connection while its summary task waits.

    The cancel must still propagate, since ``_connect_once`` swallowing it would keep the
    connector reconnecting instead of stopping, and the summary task must end cancelled,
    having logged nothing. The wait is the real 30 s and the test does not pause
    afterwards, for the reasons the test above gives.
    """
    import connector as connector_mod

    connector = Connector(
        channels=["flow-alerts", "net_flow:SPY"],
        receive_queue=asyncio.Queue(maxsize=100),
        name="conn0",
    )
    # The session never ends by itself, and one join is never answered.
    ws = _JoinReplyWS({"net_flow:SPY": None}, until=lambda: False)
    monkeypatch.setattr(connector_mod.websockets, "connect", lambda *_a, **_k: _ConnectCtx(ws))
    session = asyncio.create_task(connector._connect_once())
    try:
        async with asyncio.timeout(2.0):
            while not (tasks := _join_summary_tasks()):
                await asyncio.sleep(0.005)
        (join_task,) = tasks
        await asyncio.sleep(0.05)
        # The precondition: the task is mid-wait, with its line not yet due.
        assert not join_task.done()
        assert _join_lines(service_log_records, "conn0") == []

        session.cancel()
        with pytest.raises(asyncio.CancelledError):
            await session
    finally:
        session.cancel()
        await asyncio.gather(session, return_exceptions=True)

    assert _join_lines(service_log_records, "conn0") == []
    assert _join_summary_tasks() == []
    assert join_task.cancelled()


@pytest.mark.asyncio
async def test_session_start_gets_the_clock_read_the_session_timer_already_makes(
    monkeypatch,
) -> None:
    import connector as connector_mod

    # A counting clock: ``_connect_once`` reads it for ``connected_at``, then for
    # its session timer, then (no frames here) once more at the end. A fourth read
    # for the stats would push ``session_started_at`` off the timer's.
    reads = itertools.count(1)
    monkeypatch.setattr(
        connector_mod, "time", SimpleNamespace(monotonic=lambda: float(next(reads)))
    )
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10), name="conn0"
    )

    async def _noop_subscribe(_ws) -> None:
        return None

    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    monkeypatch.setattr(
        connector_mod.websockets, "connect", lambda *_a, **_k: _ConnectCtx(_SessionWS([]))
    )

    await connector._connect_once()

    assert connector._session_diag.connected_at == 1.0
    assert socket_stats.get("conn0").session_started_at == 2.0
    assert next(reads) == 4  # three reads in all: the timer, the stats and the diag share them


# --- force_reconnect ----------------------------------------------------------


class _KillableWS:
    """A connected socket that idles until ``transport.abort()``, then ends its
    receive loop the way websockets does after an abort: ConnectionClosedError,
    no close frame."""

    local_address = _LOCAL_ADDR
    remote_address = _REMOTE_ADDR
    response = None

    def __init__(self) -> None:
        self.aborted = 0
        self._dead = asyncio.Event()
        self.transport = SimpleNamespace(abort=self._abort)
        self.protocol = SimpleNamespace(close_rcvd=None, close_sent=None)

    def _abort(self) -> None:
        self.aborted += 1
        self._dead.set()

    def __aiter__(self):
        return self._iter()

    async def _iter(self):
        await self._dead.wait()
        raise _closed_from(None)
        yield b""  # makes this an async generator


async def _until(predicate, timeout_s: float = 1.0) -> None:
    """Yield to the loop until ``predicate()`` holds; fail the test after ``timeout_s``."""
    async with asyncio.timeout(timeout_s):
        while not predicate():
            await asyncio.sleep(0)


async def _end(task: asyncio.Task) -> None:
    """Wait for the ``run()`` task to end with the CancelledError the scripted connects raise."""
    async with asyncio.timeout(1.0):
        with pytest.raises(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_force_reconnect_drops_the_socket_and_the_connector_reconnects(
    monkeypatch, service_log_records
) -> None:
    first, second = _KillableWS(), _KillableWS()
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10), name="conn0"
    )
    _script_connects(monkeypatch, connector, [_ConnectCtx(first), _ConnectCtx(second)])
    task = asyncio.create_task(connector.run())
    await _until(lambda: state.connections.get("conn0") is True)

    acted = connector.force_reconnect("stuck trade socket")

    assert acted is True  # the receive loop was running and the abort was issued
    assert first.aborted == 1
    await _until(lambda: connector._ws is second and state.connections.get("conn0") is True)
    assert second.aborted == 0
    second.transport.abort()  # a genuine drop of the second session
    await _end(task)

    forced_line, genuine_line = (
        r for r in service_log_records if r.getMessage() == "WS connection unavailable"
    )
    # The line for the forced drop says so and why; the mark did not carry over.
    assert forced_line.forced == "stuck trade socket"
    assert genuine_line.forced is None


@pytest.mark.asyncio
async def test_a_forced_reconnect_during_the_join_wait_ends_that_sessions_summary_task(
    monkeypatch, service_log_records
) -> None:
    """The watchdog can drop a socket while its shard's join wait is still running.

    The abort ends the session through the receive loop's ``finally``, which cancels
    and gathers the summary task: the dropped session logs no join line, none outlives
    it, and the reconnect starts a task of its own. The wait is the real 30 s, so a
    stalled loop cannot run it out.
    """
    first, second = _KillableWS(), _KillableWS()
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10), name="conn0"
    )
    _script_connects(monkeypatch, connector, [_ConnectCtx(first), _ConnectCtx(second)])
    task = asyncio.create_task(connector.run())
    await _until(lambda: state.connections.get("conn0") is True)
    (first_join,) = _join_summary_tasks()
    await asyncio.sleep(0.05)
    # The precondition: the first session's task is mid-wait, its line not yet due.
    assert not first_join.done()
    assert _join_lines(service_log_records, "conn0") == []

    acted = connector.force_reconnect("stuck trade socket")

    assert acted is True
    await _until(lambda: connector._ws is second and state.connections.get("conn0") is True)
    assert first_join.cancelled()
    (second_join,) = _join_summary_tasks()
    assert second_join is not first_join
    second.transport.abort()
    await _end(task)

    assert _join_summary_tasks() == []
    assert second_join.cancelled()
    assert _join_lines(service_log_records, "conn0") == []


@pytest.mark.asyncio
async def test_force_reconnect_before_any_connection_is_a_no_op() -> None:
    connector = Connector(channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=1))

    acted = connector.force_reconnect("stuck trade socket")

    assert acted is False
    assert connector._session_diag.forced is None


@pytest.mark.asyncio
async def test_force_reconnect_while_not_connected_neither_aborts_nor_marks_the_next_drop() -> None:
    ws = _KillableWS()
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=1), name="conn0"
    )
    connector._ws = ws  # the last connection, still held between sessions
    state.set_connection("conn0", False)

    acted = connector.force_reconnect("stuck trade socket")

    assert acted is False
    assert ws.aborted == 0
    assert connector._session_diag.forced is None


class _EndedWS:
    """A connected socket whose receive loop ends at once with no error, as after a
    close the server started."""

    local_address = _LOCAL_ADDR
    remote_address = _REMOTE_ADDR
    response = None

    def __init__(self) -> None:
        self.aborted = 0
        self.transport = SimpleNamespace(abort=self._abort)
        self.protocol = SimpleNamespace(close_rcvd=None, close_sent=None)

    def _abort(self) -> None:
        self.aborted += 1

    def __aiter__(self):
        return self._iter()

    async def _iter(self):
        return
        yield b""  # makes this an async generator


@pytest.mark.asyncio
async def test_force_reconnect_in_the_window_after_the_receive_loop_ended_does_not_label_the_drop(
    monkeypatch, service_log_records
) -> None:
    """The receive loop ends when the server closes, but ``run`` marks the shard down
    only after the ``async with`` has finished closing the socket. A forced reconnect
    arriving in between would mark a drop the server started as forced.
    """
    ws = _EndedWS()
    in_exit, release = asyncio.Event(), asyncio.Event()

    class _SlowCloseCtx:
        async def __aenter__(self):
            return ws

        async def __aexit__(self, exc_type, exc, tb):
            in_exit.set()
            await release.wait()  # the closing handshake, still in progress
            return False

    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=1), name="conn0"
    )
    _script_connects(monkeypatch, connector, [_SlowCloseCtx()])
    task = asyncio.create_task(connector.run())
    await asyncio.wait_for(in_exit.wait(), timeout=1.0)
    # The window: the receive loop is over, and the shard is still marked up.
    assert state.connections.get("conn0") is True

    acted = connector.force_reconnect("stuck trade socket")

    assert acted is False  # not acted, so a watchdog must not count it as a forced reconnect
    assert ws.aborted == 0
    assert connector._session_diag.forced is None
    release.set()
    await _end(task)
    line = _only(service_log_records, "WS closed cleanly, reconnecting after grace")
    assert line.forced is None


@pytest.mark.asyncio
async def test_force_reconnect_reconnects_a_real_websockets_connection(
    monkeypatch, service_log_records
) -> None:
    """Against the installed websockets, not a stub: aborting the transport ends
    the receive loop with an exception, ``run`` reconnects, and the line says forced."""
    import connector as connector_mod

    async def _server_handler(connection) -> None:
        await connection.wait_closed()

    async with websockets.serve(_server_handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        monkeypatch.setattr(
            connector_mod,
            "settings",
            SimpleNamespace(ws_url=f"ws://127.0.0.1:{port}", channel_shards=[["flow-alerts"]]),
        )
        connector = Connector(
            channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=1), name="conn0"
        )

        async def _noop_subscribe(_ws) -> None:
            return None

        monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
        monkeypatch.setattr(connector_mod, "_INITIAL_BACKOFF_S", 0.0)
        monkeypatch.setattr(connector_mod, "capture_message", lambda *_a, **_k: None)

        def _connects() -> int:
            return sum(
                r.getMessage() == "WS connected, awaiting messages" for r in service_log_records
            )

        task = asyncio.create_task(connector.run())
        try:
            await _until(lambda: _connects() == 1, timeout_s=3.0)

            acted = connector.force_reconnect("stuck trade socket")

            assert acted is True
            await _until(lambda: _connects() == 2, timeout_s=3.0)
        finally:
            task.cancel()
            await asyncio.wait({task}, timeout=3.0)

    (line,) = (r for r in service_log_records if r.getMessage() == "WS connection unavailable")
    assert line.forced == "stuck trade socket"
    assert line.exc_type == "ConnectionClosedError"


# --- Cloudflare ray and egress trace -----------------------------------------
#
# Every session records which Cloudflare data centre it landed on (the handshake's
# CF-RAY) and, from one /cdn-cgi/trace lookup, the address Cloudflare saw it come
# from, so a drop's RST can be placed on Railway's side of the path or Cloudflare's.

_RAY = "a5a99a668950d873-MCI"


@pytest.mark.parametrize(
    ("headers", "expected"),
    [
        ([("CF-RAY", _RAY)], (_RAY, "MCI")),
        ([("cf-ray", _RAY)], (_RAY, "MCI")),  # the header name's case does not matter
        ([("Cf-Ray", "0123456789abcdef-DFW")], ("0123456789abcdef-DFW", "DFW")),
        ([("CF-RAY", "a-b-MCI")], ("a-b-MCI", "MCI")),  # the suffix is what follows the last dash
        ([], (None, None)),  # no header
        ([("CF-RAY", "")], (None, None)),
        ([("CF-RAY", "a5a99a668950d873")], ("a5a99a668950d873", None)),  # no suffix
        ([("CF-RAY", "MCI")], ("MCI", None)),  # no dash, so nothing is a suffix
        ([("CF-RAY", "a5a99a668950d873-")], ("a5a99a668950d873-", None)),  # empty suffix
        ([("CF-RAY", "a5a99a668950d873-mci")], ("a5a99a668950d873-mci", None)),  # lowercase
        ([("CF-RAY", "a5a99a668950d873-MC")], ("a5a99a668950d873-MC", None)),  # too short
        ([("CF-RAY", "a5a99a668950d873-MCIA")], ("a5a99a668950d873-MCIA", None)),  # too long
        ([("CF-RAY", "a5a99a668950d873-M1I")], ("a5a99a668950d873-M1I", None)),  # not letters
        # websockets' Headers.get raises on a repeated header; an odd header is None, not an error.
        ([("CF-RAY", _RAY), ("CF-RAY", "0123456789abcdef-DFW")], (None, None)),
    ],
)
def test_read_cf_ray_keeps_the_full_value_and_the_colo_only_when_it_is_one(
    headers: list[tuple[str, str]], expected: tuple[str | None, str | None]
) -> None:
    import connector as connector_mod

    ws = SimpleNamespace(response=Response(101, "Switching Protocols", Headers(headers)))

    assert connector_mod._read_cf_ray(ws) == expected


def test_read_cf_ray_without_a_handshake_response_is_none() -> None:
    import connector as connector_mod

    assert connector_mod._read_cf_ray(SimpleNamespace(response=None)) == (None, None)


@pytest.mark.asyncio
async def test_the_connected_line_carries_the_cf_ray_and_colo(
    monkeypatch, service_log_records
) -> None:
    ws = _SessionWS([], response=_handshake(_RAY))
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-4")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    rec = _only(service_log_records, "WS connected, awaiting messages")
    assert rec.levelno == logging.INFO
    assert rec.shard == "shard-4"
    assert rec.cf_ray == _RAY
    assert rec.cf_colo == "MCI"


@pytest.mark.parametrize(
    ("response", "cf_ray", "cf_colo"),
    [
        (_handshake(None), None, None),  # a response with no CF-RAY header
        (None, None, None),  # no response at all
        (_handshake("a5a99a668950d873-mci"), "a5a99a668950d873-mci", None),  # odd suffix
    ],
)
@pytest.mark.asyncio
async def test_a_missing_or_odd_ray_is_null_on_the_connected_line_and_the_session_goes_on(
    monkeypatch,
    service_log_records,
    response: Response | None,
    cf_ray: str | None,
    cf_colo: str | None,
) -> None:
    queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    ws = _SessionWS([b"f1"], response=response)
    connector = Connector(channels=["a"], receive_queue=queue, name="shard-4")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    rec = _only(service_log_records, "WS connected, awaiting messages")
    assert rec.cf_ray == cf_ray
    assert rec.cf_colo == cf_colo
    assert queue.qsize() == 1  # the receive loop ran: nothing about the header stopped it


@pytest.mark.parametrize(
    ("end", "message"),
    [
        (None, "WS closed cleanly, reconnecting after grace"),
        (
            _closed_from(ConnectionResetError(errno.ECONNRESET, "reset")),
            "WS connection unavailable",
        ),
        (OSError(errno.ETIMEDOUT, "timed out"), "WS transport error"),
    ],
    ids=["clean-close", "connection-closed", "transport-error"],
)
@pytest.mark.asyncio
async def test_every_disconnect_line_carries_the_ray_colo_and_egress_ip(
    monkeypatch, service_log_records, end: BaseException | None, message: str
) -> None:
    monkeypatch.setattr(egress, "lookup", _Lookup(result=_TRACE_RESULT))
    ws = _SessionWS([b"f1"], end=end, pre_frame_delay_s=0.02, response=_handshake(_RAY))
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-4")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    rec = _only(service_log_records, message)
    assert rec.cf_ray == _RAY
    assert rec.cf_colo == "MCI"
    assert rec.egress_ip == "203.0.113.9"


@pytest.mark.asyncio
async def test_a_connect_that_never_opened_a_socket_starts_no_lookup(
    monkeypatch, service_log_records, lookup: _Lookup
) -> None:
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-1")

    await _run_attempts(
        monkeypatch, connector, [_ConnectCtx(enter_exc=websockets.InvalidHandshake())]
    )

    assert lookup.urls == []
    assert _only(service_log_records, "WS connection unavailable").egress_ip is None


# --- the egress trace line ---


async def _connect_session(monkeypatch, connector: Connector, ws: _SessionWS) -> None:
    """Run one real ``_connect_once`` against ``ws`` until the session ends cleanly.

    Unlike ``run``, nothing starts another attempt afterwards, so
    ``connector._session_diag`` is still this session's record. It times out rather
    than hangs if anything holds the session up.
    """
    import connector as connector_mod

    async def _noop_subscribe(_ws) -> None:
        return None

    monkeypatch.setattr(connector_mod.websockets, "connect", lambda *_a, **_k: _ConnectCtx(ws))
    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    await asyncio.wait_for(connector._connect_once(), timeout=2.0)


@pytest.mark.asyncio
async def test_a_successful_lookup_logs_one_egress_trace_line_with_both_colos(
    monkeypatch, service_log_records
) -> None:
    probe = _Lookup(result=_TRACE_RESULT)
    monkeypatch.setattr(egress, "lookup", probe)
    ws = _SessionWS([b"f1", b"f2", b"f3"], pre_frame_delay_s=0.02, response=_handshake(_RAY))
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-4")

    await _connect_session(monkeypatch, connector, ws)

    rec = _only(service_log_records, "egress trace")
    assert rec.levelno == logging.INFO
    assert rec.shard == "shard-4"
    assert rec.egress_ip == "203.0.113.9"
    assert rec.trace_colo == "DFW"
    assert rec.trace_loc == "US"
    # The socket's own colo, next to the trace's: the trace is another connection.
    assert rec.cf_colo == "MCI"
    # Looked up once for the session, on the websocket's host, with no token in the URL.
    assert probe.urls == ["https://api.unusualwhales.com/cdn-cgi/trace"]
    assert settings.uw_api_key not in probe.urls[0]
    # And kept on the session's record.
    diag = connector._session_diag
    assert (diag.egress_ip, diag.trace_colo, diag.trace_loc) == ("203.0.113.9", "DFW", "US")


@pytest.mark.asyncio
async def test_the_egress_trace_line_says_null_for_a_colo_or_loc_the_trace_did_not_give(
    monkeypatch, service_log_records
) -> None:
    monkeypatch.setattr(egress, "lookup", _Lookup(result=egress.Trace("203.0.113.9", None, None)))
    ws = _SessionWS([], pre_frame_delay_s=0.02, response=_handshake(None))
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-4")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    rec = _only(service_log_records, "egress trace")
    assert (rec.egress_ip, rec.trace_colo, rec.trace_loc, rec.cf_colo) == (
        "203.0.113.9",
        None,
        None,
        None,
    )


@pytest.mark.asyncio
async def test_a_lookup_still_running_at_the_drop_leaves_the_disconnect_ip_null(
    monkeypatch, service_log_records, lookup: _Lookup
) -> None:
    ws = _SessionWS([b"f1"], end=_closed_from(None), pre_frame_delay_s=0.02)
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-4")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    assert lookup.started.is_set()  # it was running, so the null is not for want of a lookup
    assert _only(service_log_records, "WS connection unavailable").egress_ip is None
    assert [r for r in service_log_records if r.getMessage() == "egress trace"] == []


# --- a lookup that fails ---


@pytest.fixture
def sentry_events(monkeypatch) -> list[tuple[str, Any]]:
    """Everything the connector or the rate limiter would send to Sentry."""
    import connector as connector_mod

    events: list[tuple[str, Any]] = []
    monkeypatch.setattr(
        sentry_setup, "capture_message", lambda *a, **k: events.append(("capture_message", a))
    )
    monkeypatch.setattr(
        connector_mod, "capture_exception", lambda *a, **k: events.append(("capture_exception", a))
    )
    return events


@pytest.mark.parametrize(
    ("exc", "err"),
    [
        (TimeoutError(), None),
        (egress.TraceError("HTTP 403"), "HTTP 403"),
        (egress.TraceError("no valid ip line"), "no valid ip line"),
        (aiohttp.ClientConnectionError("reset"), None),
        (RuntimeError("unexpected"), None),
    ],
    ids=["timeout", "non-200", "garbled", "connection-error", "unexpected"],
)
@pytest.mark.asyncio
async def test_a_failed_lookup_stores_nothing_and_logs_one_warning_with_the_error_type(
    monkeypatch,
    service_log_records,
    sentry_events,
    exc: BaseException,
    err: str | None,
) -> None:
    monkeypatch.setattr(egress, "lookup", _Lookup(exc=exc))
    queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    ws = _SessionWS([b"f1"], pre_frame_delay_s=0.02, response=_handshake(_RAY))
    connector = Connector(channels=["a"], receive_queue=queue, name="shard-4")

    await _connect_session(monkeypatch, connector, ws)

    warning = _only(service_log_records, "egress trace lookup failed")
    assert warning.levelno == logging.WARNING
    assert warning.shard == "shard-4"
    assert warning.exc_type == type(exc).__name__
    assert warning.err == err
    # Nothing stored, and no "egress trace" line.
    diag = connector._session_diag
    assert (diag.egress_ip, diag.trace_colo, diag.trace_loc) == (None, None, None)
    assert [r for r in service_log_records if r.getMessage() == "egress trace"] == []
    # A WARNING, never an error and never a Sentry event, and the session carried on.
    assert [r for r in service_log_records if r.levelno >= logging.ERROR] == []
    assert sentry_events == []
    assert queue.qsize() == 1


@pytest.mark.asyncio
async def test_a_failed_lookup_leaves_the_disconnect_ip_null(
    monkeypatch, service_log_records
) -> None:
    monkeypatch.setattr(egress, "lookup", _Lookup(exc=egress.TraceError("HTTP 403")))
    ws = _SessionWS([b"f1"], pre_frame_delay_s=0.02, response=_handshake(_RAY))
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-4")

    await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    assert _only(service_log_records, "egress trace lookup failed")  # it failed, then:
    line = _only(service_log_records, "WS closed cleanly, reconnecting after grace")
    assert line.egress_ip is None
    assert line.cf_ray == _RAY


@pytest.mark.asyncio
async def test_a_shard_whose_lookups_keep_failing_logs_one_warning_per_window(
    monkeypatch, service_log_records
) -> None:
    """Two sessions of one shard fail inside the rate limit's window: one line. Another
    shard failing in the same window still gets its own, since the key is the shard."""
    monkeypatch.setattr(egress, "lookup", _Lookup(exc=TimeoutError()))

    def sessions() -> list[_ConnectCtx]:
        return [
            _ConnectCtx(_SessionWS([], pre_frame_delay_s=0.02, response=_handshake(_RAY)))
            for _ in range(2)
        ]

    for name in ("conn0", "conn1"):
        connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name=name)
        await _run_attempts(monkeypatch, connector, sessions())

    warnings = [r for r in service_log_records if r.getMessage() == "egress trace lookup failed"]
    assert [r.shard for r in warnings] == ["conn0", "conn1"]


# --- the lookup stays off the connect path ---


def _egress_tasks() -> list[asyncio.Task]:
    return [t for t in asyncio.all_tasks() if t.get_name().startswith("egress-trace:")]


@asynccontextmanager
async def _loop_reports() -> AsyncIterator[list[dict[str, Any]]]:
    """What the event loop is told of a problem while the block runs and as it ends.

    A task that ended with an exception nobody retrieved is reported when it is
    garbage collected ("Task exception was never retrieved"), so the block ends
    with a collection.
    """
    loop = asyncio.get_running_loop()
    reports: list[dict[str, Any]] = []
    previous = loop.get_exception_handler()
    loop.set_exception_handler(lambda _loop, context: reports.append(context))
    try:
        yield reports
        gc.collect()
        await asyncio.sleep(0)
    finally:
        loop.set_exception_handler(previous)


@pytest.mark.asyncio
async def test_a_lookup_that_never_answers_delays_neither_the_connect_line_nor_the_receive_loop(
    monkeypatch, service_log_records, lookup: _Lookup
) -> None:
    """The lookup waits on the network for up to five seconds. If anything awaited it,
    the session would not reach its receive loop, and this would time out."""
    queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    ws = _SessionWS([b"f1", b"f2", b"f3"], response=_handshake(_RAY))
    connector = Connector(channels=["a"], receive_queue=queue, name="shard-4")

    await _connect_session(monkeypatch, connector, ws)

    assert lookup.started.is_set()  # the lookup was started, and never answered
    _only(service_log_records, "WS connected, awaiting messages")
    assert queue.qsize() == 3


@pytest.mark.asyncio
async def test_the_session_ending_cancels_its_lookup_and_leaves_no_task_or_warning(
    monkeypatch, service_log_records, lookup: _Lookup
) -> None:
    ws = _SessionWS([b"f1"], end=_closed_from(None), pre_frame_delay_s=0.02)
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-4")

    async with _loop_reports() as reports:
        await _run_attempts(monkeypatch, connector, [_ConnectCtx(ws)])

    assert lookup.started.is_set()
    assert lookup.cancelled == 1  # the cancel reached the lookup
    assert _egress_tasks() == []
    assert reports == []  # no "Task exception was never retrieved", no unclosed session
    assert [r for r in service_log_records if r.getMessage().startswith("egress trace")] == []


@pytest.mark.asyncio
async def test_a_shutdown_cancel_cancels_the_lookup_and_still_stops_the_connector(
    monkeypatch, service_log_records, lookup: _Lookup
) -> None:
    ws = _SessionWS([], pre_frame_delay_s=3600)  # the session idles until shutdown
    connector = Connector(channels=["a"], receive_queue=asyncio.Queue(maxsize=10), name="shard-4")
    _script_connects(monkeypatch, connector, [_ConnectCtx(ws)])

    async with _loop_reports() as reports:
        task = asyncio.create_task(connector.run())
        await _until(lambda: lookup.started.is_set())

        task.cancel()  # main._shutdown cancelling the connector task
        done, _ = await asyncio.wait({task}, timeout=2.0)

    assert task in done
    assert task.cancelled()  # the cancel was not swallowed into a reconnect
    assert lookup.cancelled == 1
    assert _egress_tasks() == []
    assert reports == []
    assert [r for r in service_log_records if r.getMessage().startswith("egress trace")] == []


@pytest.mark.asyncio
async def test_a_reconnect_looks_up_again_and_the_old_lookup_ends_with_its_session(
    monkeypatch, service_log_records, lookup: _Lookup
) -> None:
    first, second = _KillableWS(), _KillableWS()
    connector = Connector(
        channels=["flow-alerts"], receive_queue=asyncio.Queue(maxsize=10), name="conn0"
    )
    _script_connects(monkeypatch, connector, [_ConnectCtx(first), _ConnectCtx(second)])
    task = asyncio.create_task(connector.run())
    await _until(lambda: state.connections.get("conn0") is True)
    (first_lookup,) = _egress_tasks()

    assert connector.force_reconnect("stuck trade socket") is True

    await _until(lambda: connector._ws is second and state.connections.get("conn0") is True)
    assert first_lookup.cancelled()  # it ended with the first session
    (second_lookup,) = _egress_tasks()
    assert second_lookup is not first_lookup  # the new session has a lookup of its own
    await _until(lambda: len(lookup.urls) == 2)  # and it runs: one call per session
    second.transport.abort()
    await _end(task)

    assert _egress_tasks() == []


# --- the net_flow mirror's shadow channels ----------------------------------
# In WS_REDUNDANT_NET_FLOW=shadow the mirror shard's connector hands its copies of
# the net_flow channels to their own queue, which only compares them, and leaves
# those channels' ``subscribed`` flags to the shard that writes them.


def _shadowing(
    receive_queue: asyncio.Queue, shadow_queue: asyncio.Queue, name: str = "conn8"
) -> Connector:
    """A mirror shard: one trade channel of its own, and ``net_flow:SPY`` in shadow."""
    return Connector(
        channels=["option_trades:SPY", "net_flow:SPY"],
        receive_queue=receive_queue,
        name=name,
        shadow_channels=frozenset({"net_flow:SPY"}),
        shadow_queue=shadow_queue,
    )


async def _receive(monkeypatch, connector: Connector, frames: list[str | bytes]) -> None:
    """Run one session of ``connector`` that delivers ``frames`` and then ends."""
    import connector as connector_mod

    async def _noop_subscribe(_ws):
        return None

    ws = _SessionWS(frames)
    monkeypatch.setattr(connector, "_subscribe_all", _noop_subscribe)
    monkeypatch.setattr(connector_mod.websockets, "connect", lambda *_a, **_k: _ConnectCtx(ws))
    await connector._connect_once()


def _drain(queue: asyncio.Queue) -> list:
    taken = []
    while not queue.empty():
        taken.append(queue.get_nowait())
    return taken


@pytest.mark.parametrize("kind", ["str", "bytes"])
@pytest.mark.asyncio
async def test_shadow_channel_frame_goes_to_the_shadow_queue_only(monkeypatch, kind) -> None:
    """A tick, a join ack and an error frame of the shadow channel all stay off the router."""
    frames = [
        '["net_flow:SPY",{"ticker":"SPY"}]',
        '["net_flow:SPY",{"response":{},"status":"ok"}]',
        '["net_flow:SPY",{"error":"no access"}]',
    ]
    raws = frames if kind == "str" else [f.encode() for f in frames]
    receive_queue, shadow_queue = asyncio.Queue(maxsize=10), asyncio.Queue(maxsize=10)

    await _receive(monkeypatch, _shadowing(receive_queue, shadow_queue), raws)

    assert _drain(shadow_queue) == raws
    assert _drain(receive_queue) == []
    # The socket's frame counters see them as any frame.
    assert socket_stats.get("conn8").frames == 3
    assert state.receive_queue_drops == 0


@pytest.mark.asyncio
async def test_other_frames_still_go_to_the_receive_queue(monkeypatch) -> None:
    """A longer ticker, another ticker and the shard's own channels are not diverted."""
    frames = [
        '["net_flow:SPYX",{"ticker":"SPYX"}]',
        '["net_flow:ORCL",{"ticker":"ORCL"}]',
        '["option_trades:SPY",{"id":"a"}]',
        b'["net_flow:SPYX",{"ticker":"SPYX"}]',
    ]
    receive_queue, shadow_queue = asyncio.Queue(maxsize=10), asyncio.Queue(maxsize=10)

    await _receive(monkeypatch, _shadowing(receive_queue, shadow_queue), frames)

    assert _drain(receive_queue) == frames
    assert _drain(shadow_queue) == []


@pytest.mark.asyncio
async def test_full_shadow_queue_drops_and_counts(monkeypatch) -> None:
    """A comparison that falls behind loses the new frame, counts it and warns (the real
    limiter keeps that to a line a minute): the mismatch alarm skips the interval.
    Nothing spills into the receive queue or its drop count."""
    import connector as connector_mod

    monkeypatch.setattr(state, "handlers", {})
    limiter = MagicMock()
    monkeypatch.setattr(connector_mod, "rate_limited_log", limiter)
    frames = [f'["net_flow:SPY",{{"n":{i}}}]' for i in range(3)]
    receive_queue, shadow_queue = asyncio.Queue(maxsize=10), asyncio.Queue(maxsize=1)

    await _receive(monkeypatch, _shadowing(receive_queue, shadow_queue), frames)

    assert _drain(shadow_queue) == frames[:1]
    assert state.handler("net_flow").mirror_frames_dropped == 2
    assert _drain(receive_queue) == []
    assert state.receive_queue_drops == 0
    assert socket_stats.get("conn8").frames == 3
    # One call per dropped frame, none for the frame that fitted.
    assert limiter.warning.call_count == 2
    assert limiter.warning.call_args.kwargs == {
        "scope": "connector",
        "kind": "shadow_queue_full",
        "key": "conn8",
        "message": "net_flow shadow queue full; frame dropped",
        "extra": {"shard": "conn8"},
    }


@pytest.mark.asyncio
async def test_no_shadow_channels_changes_nothing(monkeypatch) -> None:
    frames = [
        '["net_flow:SPY",{"n":1}]',
        b'["net_flow:SPY",{"n":2}]',
        '["net_flow:SPY",{"response":{},"status":"ok"}]',
    ]
    receive_queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    connector = Connector(channels=["net_flow:SPY"], receive_queue=receive_queue, name="conn5")

    await _receive(monkeypatch, connector, frames)

    assert _drain(receive_queue) == frames


@pytest.mark.asyncio
async def test_shadow_channels_keep_their_flags_and_are_never_rejoined() -> None:
    """``net_flow:SPY``'s flag is the writing shard's: the mirror joins the channel
    but never resets the flag, and never re-sends the join a lost ack would ask for."""
    connector = _shadowing(asyncio.Queue(maxsize=10), asyncio.Queue(maxsize=10))
    ws = FakeWebSocket()
    state.channel("net_flow:SPY").subscribed = True  # acked on the writing shard
    state.channel("option_trades:SPY").subscribed = True

    await connector._subscribe_all(ws)

    assert [json.loads(f)["channel"] for f in ws.sent] == ["option_trades:SPY", "net_flow:SPY"]
    assert state.channel("net_flow:SPY").subscribed is True
    assert state.channel("option_trades:SPY").subscribed is False

    state.channel("net_flow:SPY").subscribed = False  # the writing shard lost its join
    ws.sent.clear()

    assert await connector._reconcile_once(ws) == ["option_trades:SPY"]
    assert [json.loads(f)["channel"] for f in ws.sent] == ["option_trades:SPY"]


@pytest.mark.asyncio
async def test_join_report_leaves_shadow_channels_out(service_log_records) -> None:
    """The shard reports its own joins: an unacked shadow channel is neither counted
    nor named. ``started_at`` is a wait ago, so neither call waits."""
    import connector as connector_mod

    connector = _shadowing(asyncio.Queue(maxsize=10), asyncio.Queue(maxsize=10))
    waited_out = asyncio.get_running_loop().time() - connector_mod._RESUBSCRIBE_INITIAL_DELAY_S
    state.channel("net_flow:SPY").subscribed = False

    state.channel("option_trades:SPY").subscribed = True
    await connector._report_join(waited_out)
    state.channel("option_trades:SPY").subscribed = False
    await connector._report_join(waited_out)

    assert [
        (line.getMessage(), line.channels, line.acked, getattr(line, "unacked", None))
        for line in _join_lines(service_log_records, "conn8")
    ] == [
        ("shard joined", 1, 1, None),
        ("shard join incomplete", 1, 0, ["option_trades:SPY"]),
    ]
