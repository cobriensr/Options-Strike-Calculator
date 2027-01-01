"""Unit tests for main._shutdown — the graceful-shutdown ordering.

The full _run wiring (signals, pool, health server) isn't exercised here;
_shutdown is the part with a correctness-critical invariant: producers
must be cancelled BEFORE the consumer handlers are drained, so the router
can't enqueue a payload into a queue whose drain loop has already emptied
it. Push-notification flushing + session close are also verified.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from pydantic import SecretStr

import auth
import bounded
import main
import memory_stats
import notify
import rollups
import socket_stats
import ws_lease
from archive import ArchiveConfig
from handlers.base import Handler
from handlers.flow_alerts import FlowAlertsHandler
from handlers.gex_strike_expiry import GexStrikeExpiryHandler
from handlers.net_flow import NetFlowHandler
from handlers.off_lit_trades import OffLitTradesHandler
from handlers.periscope import PeriscopeHandler

# The longest a test lets ``main._run`` take. A run ends when the test sends SIGTERM and
# ``_shutdown`` finishes in well under a second; a regression there (a changed signature,
# a step that never returns) would otherwise hang the whole run, so it fails here instead.
_RUN_TIMEOUT_S = 30.0


@pytest.fixture(autouse=True)
def _reset_notify_state(monkeypatch):
    """Stub notify's drain/close so _shutdown doesn't touch real HTTP."""
    calls: list[str] = []

    async def _fake_drain_pending(*_a, **_k) -> None:
        calls.append("notify_drain")

    async def _fake_close(*_a, **_k) -> None:
        calls.append("notify_close")

    monkeypatch.setattr(notify, "drain_pending", _fake_drain_pending)
    monkeypatch.setattr(notify, "close_session", _fake_close)
    return calls


@pytest.fixture(autouse=True)
def _r2_not_configured(monkeypatch):
    """Start every test with the four R2 settings blank, so ``_run`` never starts a real
    archive. conftest takes the names out of the environment, but ``Settings`` also reads
    a ``.env`` file, which a developer may have filled for a local archive run."""
    monkeypatch.setattr(main.settings, "r2_access_key_id", SecretStr(""))
    monkeypatch.setattr(main.settings, "r2_secret_access_key", SecretStr(""))
    monkeypatch.setattr(main.settings, "r2_endpoint_url", "")
    monkeypatch.setattr(main.settings, "r2_bucket_fulltape", "")


class _FakeHandler:
    """Records when its drain runs and asserts producers are already gone."""

    def __init__(self, name: str, events: list[str], producers: list[asyncio.Task]):
        self.name = name
        self._events = events
        self._producers = producers

    async def drain(self) -> int:
        # The whole point of the ordering fix: by the time a handler is
        # drained, every producer must already be finished (cancelled).
        assert all(p.done() for p in self._producers), (
            "producers must be cancelled before handlers are drained"
        )
        self._events.append(f"drain:{self.name}")
        return 0


async def _forever(events: list[str], label: str) -> None:
    try:
        await asyncio.sleep(3600)
    except asyncio.CancelledError:
        events.append(f"cancelled:{label}")
        raise


@pytest.mark.asyncio
async def test_shutdown_cancels_producers_before_draining(_reset_notify_state):
    events: list[str] = []
    calls = _reset_notify_state

    connector = asyncio.create_task(_forever(events, "connector"))
    router = asyncio.create_task(_forever(events, "router"))
    producers = [connector, router]

    health = asyncio.create_task(_forever(events, "health"))
    stop_wait = asyncio.create_task(_forever(events, "stop_wait"))

    handler = _FakeHandler("fake", events, producers)

    # Let every task reach its suspension point so a subsequent cancel
    # is delivered INTO the running coroutine (otherwise a task cancelled
    # before it ever ran never executes its except block).
    await asyncio.sleep(0.02)

    await main._shutdown(
        producer_tasks=producers,
        handlers=[handler],
        other_tasks=[health, stop_wait],
        connectors=[],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
    )

    # Producers cancelled strictly before the handler drain ran.
    assert events.index("cancelled:connector") < events.index("drain:fake")
    assert events.index("cancelled:router") < events.index("drain:fake")
    # Notifications flushed + session closed during shutdown.
    assert calls == ["notify_drain", "notify_close"]
    # Background tasks were cancelled too.
    assert connector.cancelled() and router.cancelled()
    assert health.cancelled() and stop_wait.cancelled()


@pytest.mark.asyncio
async def test_shutdown_logs_but_survives_a_drain_failure(_reset_notify_state, monkeypatch):
    """A handler whose drain raises must not abort the shutdown — the
    other handlers, notify flush, and task cancellation still run. The failure
    goes to Sentry by name: the error log line alone is no longer an event.
    """
    events: list[str] = []
    calls = _reset_notify_state
    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))

    producer = asyncio.create_task(_forever(events, "connector"))

    class _BoomHandler:
        name = "boom"

        async def drain(self) -> int:
            raise RuntimeError("drain blew up")

    good = _FakeHandler("good", events, [producer])

    await asyncio.sleep(0.02)  # let the producer reach its await point

    await main._shutdown(
        producer_tasks=[producer],
        handlers=[_BoomHandler(), good],
        other_tasks=[],
        connectors=[],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
    )

    # The good handler still drained despite the boom handler raising.
    assert "drain:good" in events
    # Notify flush + close still happened.
    assert calls == ["notify_drain", "notify_close"]
    assert producer.cancelled()
    # One event, for the handler that failed, and none for the one that drained.
    ((exc, kwargs),) = captured
    assert isinstance(exc, RuntimeError)
    assert str(exc) == "drain blew up"
    assert kwargs["tags"] == {"component": "main", "stage": "drain", "handler": "boom"}


class _FakeLeaseSession:
    """Minimal aiohttp.ClientSession stand-in for lease wiring tests."""

    def __init__(self) -> None:
        self.closed = False

    async def close(self) -> None:
        self.closed = True


def _stub_pipeline(monkeypatch) -> None:
    """Stub Sentry, the pool and the data pipeline so _run reaches its wait.

    Every test that drives ``main._run`` past the lease step starts from this,
    and overrides only what it needs. The lease is off, so the only things that
    can wake _run are the stop Event and a background task finishing. The
    pipeline stats task, the rollups task, the stuck-socket watchdog and the
    futures-silence watch (started only with a ``futures_trades`` handler, which
    the stubbed ``_build_handlers`` leaves out) are stubbed like the other
    background tasks, and the socket registry and twin map
    are swapped for empty ones so ``_run``'s ``configure`` call leaves no
    ``conn{i}`` entries behind in the module for a later test.
    ``_pipeline_leak_guard`` fails a test that skips it.
    """
    monkeypatch.setattr(main, "init_sentry", lambda: None)
    monkeypatch.setattr(socket_stats, "_registry", {})
    monkeypatch.setattr(socket_stats, "_twins", {})

    # A None from init_pool means "stopped before the database answered", which ends
    # _run before the lease: the fake hands back a stand-in pool.
    async def _fake_pool(*, stop: asyncio.Event) -> object:
        return object()

    async def _noop_close() -> None:
        return None

    monkeypatch.setattr(main, "init_pool", _fake_pool)
    monkeypatch.setattr(main, "close_pool", _noop_close)
    monkeypatch.setattr(main.settings, "ws_lease_enabled", False, raising=False)
    monkeypatch.setattr(main, "_build_handlers", lambda _ch: {})

    class _ForeverConnector:
        def __init__(self, *_a, **kwargs) -> None:
            # main pre-registers each shard via c.name before tasks start.
            self.name = kwargs.get("name", "conn")

        def abort(self) -> None: ...

        async def run(self) -> None:
            await asyncio.sleep(3600)

    class _ForeverRouter:
        def __init__(self, *_a, **_k) -> None: ...

        async def run(self, _q) -> None:
            await asyncio.sleep(3600)

    async def _forever_bg() -> None:
        await asyncio.sleep(3600)

    async def _forever_watchdog(_connectors) -> None:
        await asyncio.sleep(3600)

    async def _forever_futures_watch(_handler, _connector) -> None:
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "Connector", _ForeverConnector)
    monkeypatch.setattr(main, "Router", _ForeverRouter)
    monkeypatch.setattr(main, "run_server", _forever_bg)
    monkeypatch.setattr(main, "run_subscription_watchdog", _forever_bg)
    monkeypatch.setattr(main, "run_pipeline_stats", _forever_bg)
    monkeypatch.setattr(main, "run_rollups", lambda *_a, **_k: _forever_bg())
    monkeypatch.setattr(main, "run_stuck_socket_watchdog", _forever_watchdog)
    monkeypatch.setattr(main, "run_futures_silence_watch", _forever_futures_watch)


@pytest.fixture(autouse=True)
def _pipeline_leak_guard(monkeypatch):
    """Fail any test in this module that runs the real pipeline-stats task,
    rollups task, stuck-socket watchdog or futures-silence watch, or fills the
    socket registry or twin map.

    A test that drives ``main._run`` past the lease step reaches
    ``socket_stats.configure`` and starts ``run_pipeline_stats``, ``run_rollups``
    and ``run_stuck_socket_watchdog``; without ``_stub_pipeline`` it leaves
    ``conn{i}`` entries in the module for every later test. Each test starts
    with a fresh, empty registry and twin map and watched tasks, so nothing it
    does reaches the real ones, and a test that skips ``_stub_pipeline`` leaves
    them filled or started. One that isolates replaces them first, through the
    same ``monkeypatch``, so these stay untouched. It checks its own objects, not
    the module's names, which the test may have swapped by then.
    """
    registry: dict = {}
    twins: dict = {}
    real_stats = main.run_pipeline_stats
    real_rollups = main.run_rollups
    real_watchdog = main.run_stuck_socket_watchdog
    real_futures_watch = main.run_futures_silence_watch
    stats_started: list[str] = []
    rollups_started: list[str] = []
    watchdog_started: list[str] = []
    futures_watch_started: list[str] = []

    async def _tracking_stats() -> None:
        stats_started.append("run_pipeline_stats")
        await real_stats()

    async def _tracking_rollups(net_flow_mark, flow_alerts_mark, *, row_sources=()) -> None:
        rollups_started.append("run_rollups")
        await real_rollups(net_flow_mark, flow_alerts_mark, row_sources=row_sources)

    async def _tracking_watchdog(connectors) -> None:
        watchdog_started.append("run_stuck_socket_watchdog")
        await real_watchdog(connectors)

    async def _tracking_futures_watch(handler, connector) -> None:
        futures_watch_started.append("run_futures_silence_watch")
        await real_futures_watch(handler, connector)

    monkeypatch.setattr(socket_stats, "_registry", registry)
    monkeypatch.setattr(socket_stats, "_twins", twins)
    monkeypatch.setattr(main, "run_pipeline_stats", _tracking_stats)
    monkeypatch.setattr(main, "run_rollups", _tracking_rollups)
    monkeypatch.setattr(main, "run_stuck_socket_watchdog", _tracking_watchdog)
    monkeypatch.setattr(main, "run_futures_silence_watch", _tracking_futures_watch)
    yield
    assert stats_started == [], "the test started the real run_pipeline_stats: use _stub_pipeline"
    assert rollups_started == [], "the test started the real run_rollups: use _stub_pipeline"
    assert watchdog_started == [], (
        "the test started the real run_stuck_socket_watchdog: use _stub_pipeline"
    )
    assert futures_watch_started == [], (
        "the test started the real run_futures_silence_watch: use _stub_pipeline"
    )
    assert not registry, (
        f"the test registered {sorted(registry)} in socket_stats: use _stub_pipeline"
    )
    assert not twins, f"the test linked twins {twins} in socket_stats: use _stub_pipeline"


@pytest.mark.asyncio
async def test_run_exits_nonzero_when_lease_acquire_times_out(monkeypatch):
    """The lease invariant: a booting daemon must NOT open any UW socket
    until it holds the lease. If acquire times out (a wedged prior gen
    still holds it), _run must exit non-zero (SystemExit) BEFORE building
    any Connector — never force-stealing — so Railway restarts + retries.
    """
    # No real Sentry / DB / aiohttp.
    monkeypatch.setattr(main, "init_sentry", lambda: None)

    pool_calls: list[str] = []

    async def _fake_init_pool(*, stop: asyncio.Event) -> object:
        pool_calls.append("init")
        return object()

    async def _fake_close_pool() -> None:
        pool_calls.append("close")

    monkeypatch.setattr(main, "init_pool", _fake_init_pool)
    monkeypatch.setattr(main, "close_pool", _fake_close_pool)

    # Lease enabled with creds present so _run takes the lease branch.
    monkeypatch.setattr(main.settings, "ws_lease_enabled", True, raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_url", "https://test.upstash.io", raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_token", "tok", raising=False)

    fake_session = _FakeLeaseSession()
    monkeypatch.setattr(main.aiohttp, "ClientSession", lambda *a, **k: fake_session)

    built_connectors: list[object] = []
    monkeypatch.setattr(main, "Connector", lambda *a, **k: built_connectors.append(object()))

    class _FakeLease:
        def __init__(self, **_kwargs) -> None:
            self.released = False

        async def acquire(self, _timeout_s: float, *, stop: asyncio.Event) -> bool:
            return False  # contended past timeout — wedged prior gen. ``stop`` stays clear.

        async def release(self) -> bool:
            self.released = True
            return False

    monkeypatch.setattr(main, "WsLease", _FakeLease)

    # AUD-H2: SystemExit bypasses main()'s `except Exception`, so the path must
    # report to Sentry itself.
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(main, "capture_message", lambda msg, **kw: messages.append((msg, kw)))

    with pytest.raises(SystemExit) as exc_info:
        await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert exc_info.value.code == 1
    # Pool was opened then closed on the fail path.
    assert pool_calls == ["init", "close"]
    # The lease's session was closed (no leaked connector pool).
    assert fake_session.closed is True
    # CRITICAL: we exited before building ANY connector / opening a socket.
    assert built_connectors == []
    # The acquire-timeout was reported to Sentry at error level (AUD-H2).
    assert len(messages) == 1
    msg, kw = messages[0]
    assert "acquire timed out" in msg
    assert kw.get("level") == "error"
    assert kw.get("tags", {}).get("reason") == "lease_acquire_timeout"


@pytest.mark.asyncio
async def test_run_exits_zero_when_stopped_while_acquiring(monkeypatch, service_log_records):
    """A SIGTERM while ``acquire`` waits (out an Upstash outage, or on a held lease) makes it
    return False with ``stop`` set. That is a deploy superseding this process, not a wedged
    peer: _run returns (exit 0, so Railway does not restart it), reports no timeout, builds
    no Connector, and the finally still closes the lease's session and the pool."""
    monkeypatch.setattr(main, "init_sentry", lambda: None)
    pool_calls: list[str] = []

    async def _fake_init_pool(*, stop: asyncio.Event) -> object:
        pool_calls.append("init")
        return object()

    async def _fake_close_pool() -> None:
        pool_calls.append("close")

    monkeypatch.setattr(main, "init_pool", _fake_init_pool)
    monkeypatch.setattr(main, "close_pool", _fake_close_pool)
    monkeypatch.setattr(main.settings, "ws_lease_enabled", True, raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_url", "https://test.upstash.io", raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_token", "tok", raising=False)
    fake_session = _FakeLeaseSession()
    monkeypatch.setattr(main.aiohttp, "ClientSession", lambda *a, **k: fake_session)
    built_connectors: list[object] = []
    monkeypatch.setattr(main, "Connector", lambda *a, **k: built_connectors.append(object()))
    acquire_args: list[float] = []

    class _FakeLease:
        def __init__(self, **_kwargs) -> None:
            pass

        async def acquire(self, timeout_s: float, *, stop: asyncio.Event) -> bool:
            acquire_args.append(timeout_s)
            stop.set()  # the SIGTERM, while it waits
            return False

        async def release(self) -> bool:
            return False

    monkeypatch.setattr(main, "WsLease", _FakeLease)
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(main, "capture_message", lambda msg, **kw: messages.append((msg, kw)))

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)  # no SystemExit

    assert acquire_args == [main.settings.ws_lease_acquire_timeout_s]
    assert messages == []
    assert built_connectors == []
    assert pool_calls == ["init", "close"]
    assert fake_session.closed is True
    log_messages = [r.getMessage() for r in service_log_records]
    assert "stopped while acquiring the ws lease; exiting" in log_messages
    assert not any("acquire timed out" in m for m in log_messages)


@pytest.mark.asyncio
async def test_run_exits_zero_before_the_pipeline_when_stopped_as_the_lease_is_acquired(
    monkeypatch, service_log_records
):
    """A SIGTERM during the last poll, which then returns OK, makes ``acquire`` return True
    with ``stop`` already set. We own the key with no socket open, so _run must not go on to
    build the handlers and connectors only to shut them down: it returns (exit 0), and the
    finally releases the lease (or the next generation waits out the 30 s TTL), closes the
    lease's session and closes the pool."""
    monkeypatch.setattr(main, "init_sentry", lambda: None)
    pool_calls: list[str] = []

    async def _fake_init_pool(*, stop: asyncio.Event) -> object:
        pool_calls.append("init")
        return object()

    async def _fake_close_pool() -> None:
        pool_calls.append("close")

    monkeypatch.setattr(main, "init_pool", _fake_init_pool)
    monkeypatch.setattr(main, "close_pool", _fake_close_pool)
    monkeypatch.setattr(main.settings, "ws_lease_enabled", True, raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_url", "https://test.upstash.io", raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_token", "tok", raising=False)
    fake_session = _FakeLeaseSession()
    monkeypatch.setattr(main.aiohttp, "ClientSession", lambda *a, **k: fake_session)
    built: list[str] = []
    monkeypatch.setattr(main, "_build_handlers", lambda _ch: built.append("handlers") or {})
    monkeypatch.setattr(main, "Connector", lambda *a, **k: built.append("Connector"))
    released_while_owned: list[bool] = []

    class _FakeLease:
        def __init__(self, **_kwargs) -> None:
            self.owned = False

        async def acquire(self, _timeout_s: float, *, stop: asyncio.Event) -> bool:
            self.owned = True
            stop.set()  # the SIGTERM, while the last poll was in flight
            return True

        async def release(self) -> bool:
            released_while_owned.append(self.owned)
            self.owned = False
            return True

    monkeypatch.setattr(main, "WsLease", _FakeLease)
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(main, "capture_message", lambda msg, **kw: messages.append((msg, kw)))

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)  # no SystemExit

    assert built == []
    assert released_while_owned == [True]
    assert messages == []
    assert pool_calls == ["init", "close"]
    assert fake_session.closed is True
    assert "stopped right after acquiring the ws lease; exiting" in [
        r.getMessage() for r in service_log_records
    ]


@pytest.mark.asyncio
async def test_run_wires_renewal_task_with_lease_lost_callback(monkeypatch):
    """_run must start the lease renewal task and pass an ``on_lost`` callback
    that sets BOTH the lease_lost flag and the stop Event — so a confirmed
    lease loss routes into the SAME graceful-shutdown path as a SIGTERM AND
    marks the run for a non-zero exit. Also confirms the lease is released on
    shutdown, and that a confirmed loss surfaces as SystemExit(1) so Railway
    restarts the container.
    """
    # The data pipeline is stubbed so _run reaches the renewal wiring and
    # asyncio.wait cleanly; the lease is switched back on below.
    _stub_pipeline(monkeypatch)
    monkeypatch.setattr(main.settings, "ws_lease_enabled", True, raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_url", "https://t.upstash.io", raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_token", "tok", raising=False)
    monkeypatch.setattr(main.aiohttp, "ClientSession", lambda *a, **k: _FakeLeaseSession())

    captured: dict[str, object] = {}

    class _FakeLease:
        def __init__(self, **_k) -> None:
            self.released = False

        async def acquire(self, _t: float, *, stop: asyncio.Event) -> bool:
            return True

        async def run_renewal(self, on_lost) -> None:
            captured["on_lost"] = on_lost
            captured["lease"] = self
            # Simulate a confirmed loss: fire on_lost (= stop.set) so the
            # main asyncio.wait wakes deterministically → graceful shutdown.
            on_lost()

        async def release(self) -> bool:
            self.released = True
            return True

    monkeypatch.setattr(main, "WsLease", _FakeLease)

    # A confirmed lease loss (run_renewal fires on_lost) must drain gracefully
    # AND exit non-zero so Railway's ON_FAILURE policy restarts the container.
    with pytest.raises(SystemExit) as exc_info:
        await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)
    assert exc_info.value.code == 1

    on_lost = captured.get("on_lost")
    assert on_lost is not None, "renewal task was never started"
    # on_lost must set BOTH the lease_lost flag (drives the non-zero exit) and
    # the stop Event (routes into the same graceful drain as a SIGTERM).
    assert callable(on_lost)
    # And the lease was released during shutdown (graceful drain still ran).
    assert captured["lease"].released is True  # type: ignore[attr-defined]


@pytest.mark.asyncio
async def test_run_exits_nonzero_and_reports_on_task_crash(_reset_notify_state, monkeypatch):
    """AUD-H1: if a pipeline/background task dies with an unhandled exception,
    _run must capture it to Sentry AND exit non-zero. An exit 0 here would NOT
    trip Railway's ON_FAILURE restart policy, silently stopping ingestion.
    """
    # _stub_pipeline leaves the lease off, so the ONLY thing that wakes _run is
    # the crashing task.
    _stub_pipeline(monkeypatch)

    class _CrashingRouter:
        def __init__(self, *_a, **_k) -> None: ...

        async def run(self, _q) -> None:
            raise RuntimeError("router boom")

    monkeypatch.setattr(main, "Router", _CrashingRouter)

    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))

    with pytest.raises(SystemExit) as exc_info:
        await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert exc_info.value.code == 1
    # The crash was reported to Sentry, tagged with the dead task's name.
    assert len(captured) == 1
    exc, kw = captured[0]
    assert isinstance(exc, RuntimeError)
    assert str(exc) == "router boom"
    assert kw.get("tags", {}).get("task") == "router"


@pytest.mark.asyncio
async def test_run_exits_zero_on_normal_sigterm(monkeypatch):
    """A normal SIGTERM (deploy supersession) must leave ``lease_lost`` UNSET,
    so _run returns cleanly (exit 0) — NOT SystemExit(1). Otherwise Railway's
    ON_FAILURE policy would restart-loop on every deploy.
    """
    # _stub_pipeline leaves the lease off (kill switch off) so there's no
    # renewal task — the only way _run wakes is the stop Event we set below
    # (simulating SIGTERM).
    _stub_pipeline(monkeypatch)

    # Capture every asyncio.Event _run constructs so we can fire the ``stop``
    # Event directly (a deterministic SIGTERM stand-in — real signal delivery
    # isn't reliable under pytest). _run builds two Events: lease_lost (first)
    # then stop. With the lease disabled the lease_lost Event stays unset, so a
    # stop-only trigger is exactly the normal-SIGTERM path → exit 0.
    created_events: list[asyncio.Event] = []
    real_event = asyncio.Event

    def _tracking_event() -> asyncio.Event:
        ev = real_event()
        created_events.append(ev)
        return ev

    monkeypatch.setattr(main.asyncio, "Event", _tracking_event)

    real_wait = asyncio.wait

    async def _wait_then_sigterm(tasks, **kwargs):
        # _run has now created lease_lost + stop and is awaiting them. Fire
        # ``stop`` (the LAST event created) to drive a clean graceful shutdown
        # WITHOUT touching lease_lost — the normal SIGTERM path.
        created_events[-1].set()
        return await real_wait(tasks, **kwargs)

    monkeypatch.setattr(main.asyncio, "wait", _wait_then_sigterm)

    # No SystemExit — clean return → exit 0 (lease_lost was never set).
    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)
    # The stop event was the last created; lease_lost (first) stayed unset.
    assert created_events[0].is_set() is False


@pytest.mark.asyncio
async def test_run_installs_the_signal_handlers_before_init_pool(monkeypatch):
    """A SIGTERM during the boot database wait must reach ``stop``: on PID 1 a signal with
    no handler is ignored, and the wait would run on to Railway's SIGKILL."""
    _stub_pipeline(monkeypatch)
    events: list[str] = []

    async def _recording_init_pool(*, stop: asyncio.Event) -> object:
        events.append("init_pool")
        return object()

    def _record_signal(sig, _callback) -> None:
        events.append(f"signal:{sig.name}")

    monkeypatch.setattr(main, "init_pool", _recording_init_pool)
    monkeypatch.setattr(asyncio.get_running_loop(), "add_signal_handler", _record_signal)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events[:3] == ["signal:SIGTERM", "signal:SIGINT", "init_pool"]


@pytest.mark.asyncio
async def test_run_hands_init_pool_the_event_the_signal_handlers_set(monkeypatch):
    """The ``stop`` that ``init_pool`` waits on is the one a SIGTERM sets, and the one the
    run waits on afterwards: one event, created before the pool."""
    _stub_pipeline(monkeypatch)
    handlers: list[tuple[object, object]] = []
    seen: list[asyncio.Event] = []

    async def _recording_init_pool(*, stop: asyncio.Event) -> object:
        seen.append(stop)
        return object()

    monkeypatch.setattr(main, "init_pool", _recording_init_pool)
    monkeypatch.setattr(
        asyncio.get_running_loop(),
        "add_signal_handler",
        lambda sig, callback: handlers.append((sig, callback)),
    )
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert [callback for _sig, callback in handlers] == [seen[0].set, seen[0].set]


@pytest.mark.asyncio
async def test_run_exits_zero_when_stopped_before_the_database_answers(
    monkeypatch, service_log_records
):
    """A SIGTERM during the boot wait leaves init_pool with no pool. _run returns (no
    SystemExit, so Railway does not restart it) before the lease, any session or any socket."""
    _stub_pipeline(monkeypatch)

    async def _stopped_init_pool(*, stop: asyncio.Event) -> None:
        stop.set()

    built: list[str] = []
    monkeypatch.setattr(main, "init_pool", _stopped_init_pool)
    monkeypatch.setattr(main.settings, "ws_lease_enabled", True, raising=False)
    monkeypatch.setattr(main, "WsLease", lambda **_kwargs: built.append("WsLease"))
    monkeypatch.setattr(main.aiohttp, "ClientSession", lambda *_a, **_k: built.append("session"))
    monkeypatch.setattr(main, "Connector", lambda *_a, **_k: built.append("Connector"))

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)  # no SystemExit

    assert built == []
    assert "stopped before the database answered; exiting" in [
        r.getMessage() for r in service_log_records
    ]


@pytest.mark.asyncio
async def test_shutdown_releases_lease_after_producers_then_closes_session(
    _reset_notify_state,
):
    """Release ordering: the lease may only be released AFTER our sockets
    are closed (producers cancelled), and the lease's session closes after
    the release. Releasing earlier would let the next gen connect while our
    sockets are still open — the overlap the lease exists to prevent.
    """
    events: list[str] = []

    producer = asyncio.create_task(_forever(events, "connector"))

    class _RecordingLease(ws_lease.WsLease):  # type: ignore[misc]
        def __init__(self, events_list: list[str]) -> None:
            # Skip the real __init__ — we only exercise release().
            self._events = events_list

        async def release(self) -> bool:
            # By the time release runs, the producer must be cancelled
            # (our sockets closed) — that's the invariant under test.
            assert producer.done(), "lease must be released only after producers are cancelled"
            self._events.append("lease_release")
            return True

    lease = _RecordingLease(events)
    session = _FakeLeaseSession()

    await asyncio.sleep(0.02)  # let the producer reach its await point

    await main._shutdown(
        producer_tasks=[producer],
        handlers=[],
        other_tasks=[],
        connectors=[],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
        lease=lease,
        lease_session=session,
    )

    # Producer cancelled, lease released, session closed — in order.
    assert events.index("cancelled:connector") < events.index("lease_release")
    assert session.closed is True


@pytest.mark.asyncio
async def test_shutdown_without_lease_is_unchanged(_reset_notify_state):
    """When no lease is active (kill switch off), _shutdown must behave
    exactly as before — no lease release, no session close, no error.
    """
    events: list[str] = []
    producer = asyncio.create_task(_forever(events, "connector"))

    await asyncio.sleep(0.02)

    # lease/lease_session default to None — must not raise.
    await main._shutdown(
        producer_tasks=[producer],
        handlers=[],
        other_tasks=[],
        connectors=[],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
    )

    assert producer.cancelled()


class _AbortRecorder:
    """The slice of a Connector ``_shutdown`` uses: a name and ``abort``."""

    def __init__(self, name: str, events: list[str]) -> None:
        self.name = name
        self._events = events

    def abort(self) -> None:
        self._events.append(f"abort:{self.name}")


@pytest.mark.asyncio
async def test_shutdown_stops_the_stuck_socket_watchdog_before_it_cancels_the_connectors(
    _reset_notify_state,
):
    """A cancelled connector leaves ``state.connections`` true and its last trade
    frame frozen, so a watchdog still running would find a quiet socket "stuck"
    mid-shutdown and report a forced reconnect of a socket that is already closed.
    The watchdog is cancelled and awaited first: it is fully stopped before the
    producers are even cancelled, not merely cancelled first.
    """
    events: list[str] = []

    async def _watchdog_slow_to_stop() -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("watchdog:cancelling")
            await asyncio.sleep(0.05)  # still unwinding when the producers' turn comes
            events.append("watchdog:stopped")
            raise

    watchdog = asyncio.create_task(_watchdog_slow_to_stop())
    connector = asyncio.create_task(_forever(events, "connector"))
    await asyncio.sleep(0.02)  # let both reach their await point

    await main._shutdown(
        producer_tasks=[connector],
        handlers=[],
        other_tasks=[watchdog],  # _run also lists it here, so step 4 cancels it again
        connectors=[_AbortRecorder("conn0", events)],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=watchdog,
        futures_silence_watch=None,
    )

    assert events == [
        "watchdog:cancelling",
        "watchdog:stopped",
        "cancelled:connector",
        "abort:conn0",
    ]
    assert watchdog.cancelled()


@pytest.mark.asyncio
async def test_shutdown_survives_a_watchdog_that_already_died(_reset_notify_state, monkeypatch):
    """The watchdog's own death is what ``_run`` reports; ``_shutdown`` must still run."""
    events: list[str] = []

    async def _dies() -> None:
        raise RuntimeError("watchdog boom")

    watchdog = asyncio.create_task(_dies())
    connector = asyncio.create_task(_forever(events, "connector"))
    await asyncio.sleep(0.02)
    assert watchdog.done()

    await main._shutdown(
        producer_tasks=[connector],
        handlers=[],
        other_tasks=[],
        connectors=[_AbortRecorder("conn0", events)],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=watchdog,
        futures_silence_watch=None,
    )

    assert events == ["cancelled:connector", "abort:conn0"]


def _slow_to_stop(events: list[str], label: str):
    """A task body that parks, then takes a moment to unwind after a cancel."""

    async def _body() -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append(f"{label}:cancelling")
            await asyncio.sleep(0.05)  # still unwinding when the producers' turn comes
            events.append(f"{label}:stopped")
            raise

    return _body()


@pytest.mark.asyncio
async def test_shutdown_stops_the_futures_silence_watch_at_step_0_before_the_producers(
    _reset_notify_state,
):
    """Once the producers stop, the futures handler's frame stamps freeze, and the drain can
    run for up to ``DRAIN_DEADLINE_S``: a root already near its limit would cross it and
    email during the shutdown. The watch is cancelled and awaited first, as the stuck-socket
    watchdog is: fully stopped before the producers are even cancelled.
    """
    events: list[str] = []
    futures_watch = asyncio.create_task(_slow_to_stop(events, "futures_watch"))
    connector = asyncio.create_task(_forever(events, "connector"))
    await asyncio.sleep(0.02)  # let both reach their await point

    await main._shutdown(
        producer_tasks=[connector],
        handlers=[],
        other_tasks=[futures_watch],  # _run also lists it here, so step 4 cancels it again
        connectors=[_AbortRecorder("conn1", events)],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=futures_watch,
    )

    assert events == [
        "futures_watch:cancelling",
        "futures_watch:stopped",
        "cancelled:connector",
        "abort:conn1",
    ]
    assert futures_watch.cancelled()


@pytest.mark.asyncio
async def test_shutdown_stops_both_watchers_at_step_0(_reset_notify_state):
    events: list[str] = []
    watchdog = asyncio.create_task(_slow_to_stop(events, "watchdog"))
    futures_watch = asyncio.create_task(_slow_to_stop(events, "futures_watch"))
    connector = asyncio.create_task(_forever(events, "connector"))
    await asyncio.sleep(0.02)

    await main._shutdown(
        producer_tasks=[connector],
        handlers=[],
        other_tasks=[watchdog, futures_watch],
        connectors=[_AbortRecorder("conn1", events)],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=watchdog,
        futures_silence_watch=futures_watch,
    )

    # Both stopped, in either order, before the producers' step began.
    assert sorted(events[:4]) == [
        "futures_watch:cancelling",
        "futures_watch:stopped",
        "watchdog:cancelling",
        "watchdog:stopped",
    ]
    assert events[4:] == ["cancelled:connector", "abort:conn1"]


@pytest.mark.asyncio
async def test_shutdown_survives_a_futures_silence_watch_that_already_died(_reset_notify_state):
    """The watch's own death is what ``_run`` reports; ``_shutdown`` must still run."""
    events: list[str] = []

    async def _dies() -> None:
        raise RuntimeError("futures watch boom")

    futures_watch = asyncio.create_task(_dies())
    connector = asyncio.create_task(_forever(events, "connector"))
    await asyncio.sleep(0.02)
    assert futures_watch.done()

    await main._shutdown(
        producer_tasks=[connector],
        handlers=[],
        other_tasks=[],
        connectors=[_AbortRecorder("conn1", events)],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=futures_watch,
    )

    assert events == ["cancelled:connector", "abort:conn1"]


@pytest.mark.asyncio
async def test_run_stops_the_stuck_socket_watchdog_before_the_first_connector_abort(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    monkeypatch.setattr(main.settings, "ws_channels", "option_trades:SPY")
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", True)
    events: list[str] = []

    class _RecordingConnector:
        def __init__(self, *_a, **kwargs) -> None:
            self.name = kwargs["name"]

        def abort(self) -> None:
            events.append(f"abort:{self.name}")

        async def run(self) -> None:
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                events.append(f"connector cancelled:{self.name}")
                raise

    async def _recording_watchdog(_connectors) -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("watchdog cancelled")
            raise

    monkeypatch.setattr(main, "Connector", _RecordingConnector)
    monkeypatch.setattr(main, "run_stuck_socket_watchdog", _recording_watchdog)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events[0] == "watchdog cancelled"
    assert events.index("watchdog cancelled") < events.index("connector cancelled:conn0")
    assert events.index("watchdog cancelled") < events.index("abort:conn0")
    assert events.index("watchdog cancelled") < events.index("abort:conn1")


# --- Per-step bounds ----------------------------------------------------------
#
# Railway SIGKILLs the container ``RAILWAY_DEPLOYMENT_DRAINING_SECONDS`` (a
# Railway service variable) after SIGTERM. _shutdown's steps run one after
# another, so each gets its own bound; a step that will not finish is abandoned
# (run_bounded) so the steps after it still run.
# test_drain_deadline_fits_railway_draining_seconds sums the bounds.

_BOUNDED_STEPS = ("stop_producers", "release_lease", "flush_notifications", "cancel_background")


async def _unkillable(release: asyncio.Event) -> None:
    """Park, then keep unwinding after a cancel until ``release`` is set."""
    try:
        await asyncio.sleep(3600)
    except asyncio.CancelledError:
        await release.wait()
        raise


@pytest.mark.asyncio
@pytest.mark.parametrize("hung_step", [None, *_BOUNDED_STEPS])
async def test_a_hung_shutdown_step_is_abandoned_and_the_later_steps_still_run(
    hung_step, monkeypatch
):
    events: list[str] = []
    release = asyncio.Event()
    messages: list[dict] = []
    monkeypatch.setattr(main, "capture_message", lambda _msg, **kw: messages.append(kw))
    for step in _BOUNDED_STEPS:
        monkeypatch.setitem(main._SHUTDOWN_STEP_TIMEOUTS_S, step, 0.05)

    async def _notify_drain(*_a, **_k) -> None:
        if hung_step == "flush_notifications":
            await asyncio.sleep(3600)
        events.append("notify_drain")

    async def _notify_close(*_a, **_k) -> None:
        events.append("notify_close")

    monkeypatch.setattr(notify, "drain_pending", _notify_drain)
    monkeypatch.setattr(notify, "close_session", _notify_close)

    class _Lease(ws_lease.WsLease):  # type: ignore[misc]
        def __init__(self) -> None:
            pass  # only release() is exercised

        async def release(self) -> bool:
            if hung_step == "release_lease":
                await asyncio.sleep(3600)
            events.append("lease_release")
            return True

    class _Handler:
        name = "good"

        async def drain(self) -> int:
            events.append("drain")
            return 0

    producer = asyncio.create_task(
        _unkillable(release) if hung_step == "stop_producers" else _forever(events, "connector")
    )
    background = asyncio.create_task(
        _unkillable(release) if hung_step == "cancel_background" else _forever(events, "health")
    )
    await asyncio.sleep(0.02)  # let both reach their await point

    shutdown = asyncio.ensure_future(
        main._shutdown(
            producer_tasks=[producer],
            handlers=[_Handler()],
            other_tasks=[background],
            connectors=[],
            receive_queue=asyncio.Queue(),
            lease_renewal=None,
            stuck_watchdog=None,
            futures_silence_watch=None,
            lease=_Lease(),
            lease_session=_FakeLeaseSession(),
        )
    )
    try:
        done, _ = await asyncio.wait({shutdown}, timeout=2.0)

        assert shutdown in done, f"the hung {hung_step} step held the shutdown"
        shutdown.result()
        expected = ["lease_release", "drain", "notify_drain", "notify_close"]
        if hung_step == "release_lease":
            expected.remove("lease_release")
        if hung_step == "flush_notifications":
            expected.remove("notify_drain")
            expected.remove("notify_close")
        assert [e for e in events if e in expected] == expected
        # Exactly one Sentry warning, naming the step that timed out.
        assert [m["tags"] for m in messages] == (
            [{"component": "main", "step": hung_step}] if hung_step else []
        )
    finally:
        release.set()
        pending = {t for t in (shutdown, producer, background, *bounded._unwinding) if not t.done()}
        if pending:
            await asyncio.wait(pending, timeout=2.0)


def test_shutdown_arguments_whose_omission_brings_a_bug_back_are_required():
    # A caller that forgot connectors= would release the lease with sockets still
    # open; one that forgot lease_renewal= would read its own release as a lost
    # lease; one that forgot stuck_watchdog= or futures_silence_watch= would leave
    # that watcher running through the shutdown, to alert on frozen clocks. A
    # default would let any of them compile and run.
    params = inspect.signature(main._shutdown).parameters
    for name in (
        "connectors",
        "receive_queue",
        "lease_renewal",
        "stuck_watchdog",
        "futures_silence_watch",
    ):
        assert params[name].kind is inspect.Parameter.KEYWORD_ONLY
        assert params[name].default is inspect.Parameter.empty, name


@pytest.mark.asyncio
async def test_shutdown_step_timeout_is_reported_with_its_bound(monkeypatch):
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(main, "capture_message", lambda msg, **kw: messages.append((msg, kw)))
    monkeypatch.setitem(main._SHUTDOWN_STEP_TIMEOUTS_S, "flush_notifications", 0.05)

    async def _hang(*_a, **_k) -> None:
        await asyncio.sleep(3600)

    monkeypatch.setattr(notify, "drain_pending", _hang)

    # wait_for only guards the test: an unbounded step fails it, not hangs it.
    await asyncio.wait_for(
        main._shutdown(
            producer_tasks=[],
            handlers=[],
            other_tasks=[],
            connectors=[],
            receive_queue=asyncio.Queue(),
            lease_renewal=None,
            stuck_watchdog=None,
            futures_silence_watch=None,
        ),
        timeout=5.0,
    )

    assert len(messages) == 1
    msg, kw = messages[0]
    assert "flush_notifications" in msg
    assert kw["level"] == "warning"
    assert kw["context"] == {"step": "flush_notifications", "timeout_s": 0.05}


@pytest.mark.asyncio
@pytest.mark.parametrize("close_hangs", [False, True])
async def test_shutdown_aborts_connector_sockets_before_the_lease_is_released(
    close_hangs, monkeypatch
):
    """A connector stuck in its closing handshake is cut off when the
    stop_producers step overruns, with its socket still open (see
    Connector.abort). _shutdown aborts every connector's socket after that step,
    whether or not it overran, and before the lease goes: the next deploy
    connects from another host the moment the lease is released.
    """
    events: list[str] = []
    release = asyncio.Event()
    monkeypatch.setattr(main, "capture_message", lambda *_a, **_k: None)
    monkeypatch.setitem(main._SHUTDOWN_STEP_TIMEOUTS_S, "stop_producers", 0.05)

    class _Connector:
        def __init__(self, name: str) -> None:
            self.name = name

        def abort(self) -> None:
            events.append(f"abort:{self.name}")

    class _Lease(ws_lease.WsLease):  # type: ignore[misc]
        def __init__(self) -> None:
            pass  # only release() is exercised

        async def release(self) -> bool:
            events.append("lease_release")
            return True

    producer = asyncio.create_task(
        _unkillable(release) if close_hangs else _forever(events, "connector")
    )
    await asyncio.sleep(0.02)
    try:
        await main._shutdown(
            producer_tasks=[producer],
            connectors=[_Connector("c0"), _Connector("c1")],
            handlers=[],
            other_tasks=[],
            receive_queue=asyncio.Queue(),
            lease_renewal=None,
            stuck_watchdog=None,
            futures_silence_watch=None,
            lease=_Lease(),
            lease_session=_FakeLeaseSession(),
        )

        assert [e for e in events if e.startswith(("abort", "lease"))] == [
            "abort:c0",
            "abort:c1",
            "lease_release",
        ]
        if not close_hangs:
            assert events.index("cancelled:connector") < events.index("abort:c0")
    finally:
        release.set()
        pending = {t for t in (producer, *bounded._unwinding) if not t.done()}
        if pending:
            await asyncio.wait(pending, timeout=2.0)


@pytest.mark.asyncio
async def test_a_connector_abort_failure_is_reported_and_the_shutdown_goes_on(monkeypatch):
    events: list[str] = []
    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))

    class _BrokenConnector:
        name = "c0"

        def abort(self) -> None:
            raise AttributeError("'NoneType' object has no attribute 'abort'")

    class _Connector:
        name = "c1"

        def abort(self) -> None:
            events.append("abort:c1")

    class _Handler:
        name = "good"

        async def drain(self) -> int:
            events.append("drain")
            return 0

    await main._shutdown(
        producer_tasks=[],
        connectors=[_BrokenConnector(), _Connector()],
        handlers=[_Handler()],
        other_tasks=[],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
    )

    assert events == ["abort:c1", "drain"]
    assert [str(exc) for exc, _ in captured] == ["'NoneType' object has no attribute 'abort'"]
    assert captured[0][1]["tags"] == {"component": "main", "step": "abort_connectors"}
    assert captured[0][1]["context"] == {"connector": "c0"}


@pytest.mark.asyncio
async def test_shutdown_counts_frames_left_in_the_receive_queue_as_dropped(monkeypatch):
    """Frames still in the receive queue once the router is cancelled are never
    routed. They are dropped, so they go in the counter the drop reporter's final
    pass reports. A frame the router took off the queue before dying is not one
    of them.
    """
    monkeypatch.setattr(main.state, "receive_queue_drops", 5)
    queue: asyncio.Queue = asyncio.Queue()
    for frame in (b"a", b"b", b"c"):
        queue.put_nowait(frame)

    async def _router() -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            queue.get_nowait()  # the frame it was routing when it was cancelled
            raise

    router = asyncio.create_task(_router())
    await asyncio.sleep(0.02)

    await main._shutdown(
        producer_tasks=[router],
        handlers=[],
        other_tasks=[],
        connectors=[],
        receive_queue=queue,
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
    )

    assert main.state.receive_queue_drops == 5 + 2


# --- _build_handlers: boot wiring of channel vs handler state (E5) ----------


@pytest.fixture
def _isolated_channel_handler_state():
    """Run against empty channel/handler maps, then restore the originals.

    Uses the real ``state`` singleton (not a swapped copy) so ``main`` and
    ``handlers.base`` write to the same object, exactly as they do at boot.
    """
    from state import state

    saved_channels = dict(state.channels)
    saved_handlers = dict(state.handlers)
    state.channels.clear()
    state.handlers.clear()
    yield state
    state.channels.clear()
    state.channels.update(saved_channels)
    state.handlers.clear()
    state.handlers.update(saved_handlers)


def test_build_handlers_keeps_shared_handler_names_out_of_channel_state(
    _isolated_channel_handler_state,
):
    """Real boot wiring with a mixed channel list: every configured channel is
    pre-registered unsubscribed, nothing else lands in ``state.channels``, and
    every handler (shared family ones included) gets only a ``state.handlers``
    row. Handler construction is pure (settings reads), so no I/O to stub.
    """
    state = _isolated_channel_handler_state
    channels = [
        "flow-alerts",
        "option_trades:SPY",  # dedicated Interval B/A handler, name == channel
        "option_trades:TSLA",
        "option_trades:NVDA",
        "net_flow:TSLA",
        "net_flow:NVDA",
        "gex_strike_expiry:TSLA",
        "gex_strike_expiry:NVDA",
    ]
    shared = {"option_trades", "net_flow", "gex_strike_expiry"}

    handlers = main._build_handlers(channels)

    assert set(handlers) == set(channels)
    assert set(state.channels) == set(channels)
    assert not any(ch.subscribed for ch in state.channels.values())
    assert shared <= set(state.handlers)
    assert shared.isdisjoint(state.channels)
    assert set(state.handlers) == shared | {"flow-alerts", "option_trades:SPY"}
    # One instance per family, shared across that family's tickers.
    assert handlers["net_flow:TSLA"] is handlers["net_flow:NVDA"]
    assert handlers["option_trades:TSLA"] is handlers["option_trades:NVDA"]
    assert handlers["option_trades:SPY"] is not handlers["option_trades:TSLA"]


def test_build_handlers_logs_each_handlers_own_queue_size_and_writers(
    _isolated_channel_handler_state, service_log_records
):
    """The shared option-trade handler holds 200,000 payloads and writes two
    batches at once; every other handler keeps ``ws_queue_size`` and one writer.
    Nothing else at boot shows the capacity a handler really has, so each
    unique handler logs it as it is built, once however many channels share it.
    """
    main._build_handlers(
        [
            "flow-alerts",
            "option_trades:SPY",
            "option_trades:TSLA",
            "option_trades:NVDA",
            "net_flow:TSLA",
        ]
    )

    built = [r for r in service_log_records if r.getMessage() == "handler built"]
    default_size = main.settings.ws_queue_size
    assert {r.handler: (r.queue_size, r.flush_concurrency) for r in built} == {
        "flow-alerts": (default_size, 1),
        "option_trades:SPY": (default_size, 1),
        "option_trades": (200_000, 2),
        "net_flow": (default_size, 1),
    }
    assert len(built) == 4  # option_trades:TSLA and :NVDA share one handler, one line


# --- drop reporter wiring (P2) -----------------------------------------------


def _sigterm_once_run_is_waiting(monkeypatch) -> None:
    """Fire the stop Event (the last one _run creates) once _run is waiting:
    the normal-SIGTERM path, as in test_run_exits_zero_on_normal_sigterm.
    """
    created_events: list[asyncio.Event] = []
    real_event = asyncio.Event

    def _tracking_event() -> asyncio.Event:
        ev = real_event()
        created_events.append(ev)
        return ev

    monkeypatch.setattr(main.asyncio, "Event", _tracking_event)
    real_wait = asyncio.wait

    async def _wait_then_sigterm(tasks, **kwargs):
        await asyncio.sleep(0)  # let the background tasks reach their first await
        created_events[-1].set()
        return await real_wait(tasks, **kwargs)

    monkeypatch.setattr(main.asyncio, "wait", _wait_then_sigterm)


@pytest.mark.asyncio
async def test_run_starts_drop_reporter_and_shutdown_cancels_it(_reset_notify_state, monkeypatch):
    _stub_pipeline(monkeypatch)
    events: list[str] = []

    async def _recording_reporter() -> None:
        events.append("started")
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("cancelled")
            raise

    monkeypatch.setattr(main, "run_drop_reporter", _recording_reporter)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events == ["started", "cancelled"]


@pytest.mark.asyncio
async def test_the_boot_line_names_the_setting_as_the_default_queue_size(
    _reset_notify_state, service_log_records, monkeypatch
):
    """A handler can set its own queue size, so WS_QUEUE_SIZE is the default,
    not "the" queue size; ``_build_handlers`` logs each handler's real one.
    """
    _stub_pipeline(monkeypatch)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    (boot,) = [r for r in service_log_records if r.getMessage() == "uw-stream starting"]
    assert boot.default_queue_size == main.settings.ws_queue_size
    assert not hasattr(boot, "queue_size")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("token", "reported"),
    [("short-token", True), ("", False), ("t" * 32, False)],
    ids=["short", "unset", "long-enough"],
)
async def test_a_short_metrics_token_is_reported_once_sentry_is_up_and_boot_goes_on(
    _reset_notify_state, monkeypatch, token, reported
):
    """The report comes right after ``init_sentry`` (an event needs the client), and the run
    carries on to the pool, the lease and the pipeline: a short token never stops boot."""
    _stub_pipeline(monkeypatch)
    events: list[object] = []

    async def _recording_pool(*, stop: asyncio.Event) -> object:
        events.append("init_pool")
        return object()

    monkeypatch.setattr(main, "init_sentry", lambda: events.append("init_sentry"))
    monkeypatch.setattr(main, "init_pool", _recording_pool)
    monkeypatch.setattr(
        auth,
        "capture_message",
        lambda message, **kwargs: events.append((message, kwargs["level"], kwargs["params"])),
    )
    monkeypatch.setattr(main.settings, "internal_metrics_token", token)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    report = (
        "Configured secret shorter than the minimum: %s",
        "error",
        ("INTERNAL_METRICS_TOKEN",),
    )
    assert events == (
        ["init_sentry", report, "init_pool"] if reported else ["init_sentry", "init_pool"]
    )


@pytest.mark.asyncio
async def test_run_starts_pipeline_stats_and_shutdown_cancels_it(_reset_notify_state, monkeypatch):
    _stub_pipeline(monkeypatch)
    events: list[str] = []

    async def _recording_stats() -> None:
        events.append("started")
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("cancelled")
            raise

    monkeypatch.setattr(main, "run_pipeline_stats", _recording_stats)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events == ["started", "cancelled"]


@pytest.mark.asyncio
async def test_run_starts_the_stuck_socket_watchdog_with_the_connectors_by_name(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    # One option_trades channel, joined on conn0 and (the mirror) conn1.
    monkeypatch.setattr(main.settings, "ws_channels", "option_trades:SPY")
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", True)
    built: list = []

    class _RecordingConnector:
        def __init__(self, *_a, **kwargs) -> None:
            self.name = kwargs["name"]
            built.append(self)

        def abort(self) -> None: ...

        async def run(self) -> None:
            await asyncio.sleep(3600)

    received: list[dict] = []
    events: list[str] = []

    async def _recording_watchdog(connectors) -> None:
        received.append(connectors)
        events.append("started")
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("cancelled")
            raise

    monkeypatch.setattr(main, "Connector", _RecordingConnector)
    monkeypatch.setattr(main, "run_stuck_socket_watchdog", _recording_watchdog)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    # The same connector objects the connector tasks run, keyed by shard name.
    (connectors,) = received
    assert list(connectors) == ["conn0", "conn1"]
    assert list(connectors.values()) == built
    assert events == ["started", "cancelled"]


class _QuietHandler(Handler):
    """A handler that takes nothing: stands in for every non-Periscope handler."""

    def _transform(self, payload: dict) -> tuple | None:
        return None

    async def _flush(self, rows: list[tuple]) -> None:
        return None


@pytest.mark.asyncio
async def test_run_binds_periscope_reconnect_to_its_shards_connector(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    # option_trades:SPY fills conn0 and periscope:SPX stands alone on conn1.
    monkeypatch.setattr(main.settings, "ws_channels", "option_trades:SPY,periscope:SPX")
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", False)
    other = _QuietHandler(name="other")
    periscope = PeriscopeHandler()
    assert periscope.reconnect is None
    built: list = []

    class _RecordingConnector:
        def __init__(self, *_a, **kwargs) -> None:
            self.name = kwargs["name"]
            self.channels = kwargs["channels"]
            built.append(self)

        def abort(self) -> None: ...

        def force_reconnect(self, reason: str) -> bool:
            return True

        async def run(self) -> None:
            await asyncio.sleep(3600)

    monkeypatch.setattr(main, "Connector", _RecordingConnector)
    monkeypatch.setattr(
        main,
        "_build_handlers",
        lambda _channels: {"option_trades:SPY": other, "periscope:SPX": periscope},
    )
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert [c.channels for c in built] == [["option_trades:SPY"], ["periscope:SPX"]]
    # The connector whose shard holds periscope:SPX, and no other.
    assert periscope.reconnect == built[1].force_reconnect
    assert periscope.reconnect != built[0].force_reconnect
    assert not hasattr(other, "reconnect")


class _ShardConnector:
    """Stands in for a Connector: ``_bind_periscope_reconnect`` reads only ``force_reconnect``."""

    def __init__(self, name: str) -> None:
        self.name = name

    def force_reconnect(self, reason: str) -> bool:
        return True


def _bind(shards: list[list[str]], monkeypatch) -> tuple[PeriscopeHandler, list, list]:
    """Run ``_bind_periscope_reconnect`` over ``shards``: (handler, connectors, Sentry events).

    Every channel starting with ``periscope:`` maps to the one Periscope handler,
    every other to a quiet one, as ``_build_handlers`` maps them.
    """
    periscope = PeriscopeHandler()
    other = _QuietHandler(name="other")
    handlers: dict[str, Handler] = {
        ch: periscope if ch.startswith("periscope:") else other for shard in shards for ch in shard
    }
    connectors = [_ShardConnector(f"conn{i}") for i in range(len(shards))]
    events: list[tuple[str, dict]] = []
    monkeypatch.setattr(main, "capture_message", lambda msg, **kw: events.append((msg, kw)))
    main._bind_periscope_reconnect(handlers, shards, connectors)
    return periscope, connectors, events


@pytest.mark.parametrize(
    ("shards", "bound_to"),
    [
        pytest.param([["periscope:SPX"]], 0, id="the only shard"),
        pytest.param([["option_trades:SPY"], ["periscope:SPX"]], 1, id="after a trade shard"),
        pytest.param([["periscope:SPX", "periscope:VIX"]], 0, id="every channel is Periscope"),
    ],
)
def test_the_periscope_self_heal_binds_to_a_shard_holding_only_periscope_channels(
    shards, bound_to, monkeypatch
):
    periscope, connectors, events = _bind(shards, monkeypatch)

    assert periscope.reconnect == connectors[bound_to].force_reconnect
    assert events == []


@pytest.mark.parametrize(
    ("shards", "shard_index", "others"),
    [
        pytest.param([["flow-alerts", "periscope:SPX"]], 0, ["flow-alerts"], id="a global"),
        pytest.param(
            [["option_trades:SPY"], ["futures_blocks:ESZ6", "periscope:SPX"]],
            1,
            ["futures_blocks:ESZ6"],
            id="second shard",
        ),
        pytest.param(
            [["flow-alerts", "periscope:SPX", "periscope:VIX"]],
            0,
            ["flow-alerts"],
            id="two Periscope channels: one event",
        ),
    ],
)
def test_a_periscope_channel_sharing_its_shard_is_not_bound_and_is_reported(
    shards, shard_index, others, monkeypatch
):
    """A forced reconnect would drop the trade or flow feed that shares the socket."""
    periscope, _connectors, events = _bind(shards, monkeypatch)

    assert periscope.reconnect is None
    ((message, kwargs),) = events
    assert "shard" in message
    assert kwargs["level"] == "error"
    assert kwargs["tags"] == {"component": "main", "alert": "periscope_shared_shard"}
    assert kwargs["context"] == {"shard_index": shard_index, "other_channels": others}


def test_periscope_reconnect_still_binds_with_iv_channels(monkeypatch):
    """The IV channels share a socket, never Periscope's: that would switch its self-heal off."""
    # Periscope is the only other family, so its shard is the one the IV channels could take.
    monkeypatch.setattr(
        main.settings,
        "ws_channels",
        "periscope:SPX,iv_term_structure:SPX,iv_term_structure:SPXW,interpolated_iv:SPX",
    )
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", False)

    periscope, connectors, events = _bind(main.settings.channel_shards, monkeypatch)

    assert periscope.reconnect == connectors[0].force_reconnect
    assert events == []


@pytest.mark.asyncio
async def test_run_reports_a_periscope_channel_on_a_shared_shard_at_boot(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    # The real layout: with no other family, flow-alerts folds onto Periscope's shard.
    monkeypatch.setattr(main.settings, "ws_channels", "flow-alerts,periscope:SPX")
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", False)
    periscope = PeriscopeHandler()
    other = _QuietHandler(name="other")
    events: list[tuple[str, dict]] = []

    class _RunConnector(_ShardConnector):
        def __init__(self, *_a, **kwargs) -> None:
            super().__init__(kwargs["name"])

        def abort(self) -> None: ...

        async def run(self) -> None:
            await asyncio.sleep(3600)

    monkeypatch.setattr(main, "Connector", _RunConnector)
    monkeypatch.setattr(main, "capture_message", lambda msg, **kw: events.append((msg, kw)))
    monkeypatch.setattr(
        main,
        "_build_handlers",
        lambda _channels: {"flow-alerts": other, "periscope:SPX": periscope},
    )
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert periscope.reconnect is None
    ((_message, kwargs),) = events
    assert kwargs["tags"]["alert"] == "periscope_shared_shard"
    assert kwargs["context"] == {"shard_index": 0, "other_channels": ["flow-alerts"]}


@pytest.mark.asyncio
async def test_run_exits_nonzero_when_the_stuck_socket_watchdog_dies(
    _reset_notify_state, monkeypatch
):
    # Like the other background tasks, the watchdog's death is not silent: its
    # own pass guard keeps it alive, so a death here is a bug that must restart.
    _stub_pipeline(monkeypatch)

    async def _crashing_watchdog(_connectors) -> None:
        raise RuntimeError("watchdog boom")

    monkeypatch.setattr(main, "run_stuck_socket_watchdog", _crashing_watchdog)
    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))

    with pytest.raises(SystemExit) as exc_info:
        await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert exc_info.value.code == 1
    assert [(str(e), kw["tags"]["task"]) for e, kw in captured] == [
        ("watchdog boom", "stuck_sockets")
    ]


def _futures_run(monkeypatch) -> tuple[_QuietHandler, list, list[str]]:
    """``_run`` with ``futures_trades`` and one option channel, joined on two sockets.

    Returns the stand-in futures handler, the connectors ``_run`` built, and a list that
    records each connector's cancel and abort.
    """
    _stub_pipeline(monkeypatch)
    monkeypatch.setattr(main.settings, "ws_channels", "option_trades:SPY,futures_trades")
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", True)
    # Built here, not in the lambda: a handler makes asyncio Events, and
    # ``_sigterm_once_run_is_waiting`` sets the last Event made, which must be _run's stop.
    futures = _QuietHandler(name="futures_trades")
    handlers = {"option_trades:SPY": _QuietHandler(name="other"), "futures_trades": futures}
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    built: list = []
    events: list[str] = []

    class _RecordingConnector:
        def __init__(self, *_a, **kwargs) -> None:
            self.name = kwargs["name"]
            self.channels = kwargs["channels"]
            built.append(self)

        def abort(self) -> None:
            events.append(f"abort:{self.name}")

        def force_reconnect(self, reason: str) -> bool:
            return True

        async def run(self) -> None:
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                events.append(f"connector cancelled:{self.name}")
                raise

    monkeypatch.setattr(main, "Connector", _RecordingConnector)
    _sigterm_once_run_is_waiting(monkeypatch)
    return futures, built, events


@pytest.mark.asyncio
async def test_run_starts_the_futures_silence_watch_with_the_handler_and_the_futures_socket(
    _reset_notify_state, monkeypatch
):
    futures, built, _events = _futures_run(monkeypatch)
    received: list[tuple] = []
    events: list[str] = []

    async def _recording_watch(handler, connector) -> None:
        received.append((handler, connector))
        events.append("started")
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("cancelled")
            raise

    monkeypatch.setattr(main, "run_futures_silence_watch", _recording_watch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    # Two sockets, one of which joins futures_trades: that one is the watch's.
    assert len(built) == 2
    (futures_socket,) = [c for c in built if "futures_trades" in c.channels]
    assert received == [(futures, futures_socket)]
    assert events == ["started", "cancelled"]


@pytest.mark.asyncio
async def test_run_starts_no_futures_silence_watch_without_a_futures_trades_channel(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)  # no handlers at all
    started: list[str] = []

    async def _recording_watch(handler, connector) -> None:
        started.append("started")

    monkeypatch.setattr(main, "run_futures_silence_watch", _recording_watch)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert started == []


@pytest.mark.asyncio
async def test_run_stops_the_futures_silence_watch_before_the_first_connector_abort(
    _reset_notify_state, monkeypatch
):
    _futures, _built, events = _futures_run(monkeypatch)

    async def _recording_watch(_handler, _connector) -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("futures watch cancelled")
            raise

    monkeypatch.setattr(main, "run_futures_silence_watch", _recording_watch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events[0] == "futures watch cancelled"
    for name in ("conn0", "conn1"):
        assert events.index("futures watch cancelled") < events.index(f"connector cancelled:{name}")
        assert events.index("futures watch cancelled") < events.index(f"abort:{name}")


@pytest.mark.asyncio
async def test_run_exits_nonzero_when_the_futures_silence_watch_dies(
    _reset_notify_state, monkeypatch
):
    # Its own pass guard keeps it alive, so a death is a bug that must restart the service.
    _futures_run(monkeypatch)

    async def _crashing_watch(_handler, _connector) -> None:
        raise RuntimeError("futures watch boom")

    monkeypatch.setattr(main, "run_futures_silence_watch", _crashing_watch)
    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))

    with pytest.raises(SystemExit) as exc_info:
        await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert exc_info.value.code == 1
    assert [(str(e), kw["tags"]["task"]) for e, kw in captured] == [
        ("futures watch boom", "futures_silence")
    ]


def test_the_futures_socket_is_the_connector_that_joins_futures_trades():
    sockets = [
        SimpleNamespace(name="conn0", channels=["option_trades:SPY"]),
        SimpleNamespace(name="conn1", channels=["option_trades:QQQ", "futures_trades"]),
    ]

    assert main._futures_socket(sockets) is sockets[1]
    # Every channel lands on a shard, so this can't happen; if it did, boot says why.
    with pytest.raises(RuntimeError, match="futures_trades"):
        main._futures_socket(sockets[:1])


@pytest.mark.asyncio
async def test_a_stubbed_run_neither_runs_the_real_stats_task_nor_fills_the_real_registry(
    _reset_notify_state, monkeypatch
):
    real_stats_task = main.run_pipeline_stats
    real_rollups = main.run_rollups
    real_watchdog = main.run_stuck_socket_watchdog
    # Start from empty module dicts, so anything ``_run`` leaves in them shows.
    real_registry: dict = {}
    real_twins: dict = {}
    monkeypatch.setattr(socket_stats, "_registry", real_registry)
    monkeypatch.setattr(socket_stats, "_twins", real_twins)
    _stub_pipeline(monkeypatch)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert main.run_pipeline_stats is not real_stats_task
    assert main.run_rollups is not real_rollups
    assert main.run_stuck_socket_watchdog is not real_watchdog
    # ``_run`` did register its shards, in the stand-in the stub put in place.
    assert list(socket_stats._registry)
    assert (real_registry, real_twins) == ({}, {})


@pytest.mark.asyncio
async def test_run_registers_every_shard_and_its_twin_before_the_connectors_are_built(
    _reset_notify_state, monkeypatch
):
    """The twin-silence check reads the twin's ring through the registry, so both
    shards must be registered, and linked, before either connector exists.
    """
    _stub_pipeline(monkeypatch)
    # One option_trades channel, joined on conn0 and (the mirror) conn1.
    monkeypatch.setattr(main.settings, "ws_channels", "option_trades:SPY")
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", True)
    built: list[tuple[str, list[str], str | None]] = []

    class _RecordingConnector:
        def __init__(self, *_a, **kwargs) -> None:
            self.name = kwargs["name"]
            built.append(
                (self.name, list(socket_stats.all_stats()), socket_stats.twin_of(self.name))
            )

        def abort(self) -> None: ...

        async def run(self) -> None:
            await asyncio.sleep(3600)

    monkeypatch.setattr(main, "Connector", _RecordingConnector)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert built == [
        ("conn0", ["conn0", "conn1"], "conn1"),
        ("conn1", ["conn0", "conn1"], "conn0"),
    ]


@pytest.mark.asyncio
async def test_run_does_not_wait_on_a_pool_close_that_never_returns(
    _reset_notify_state, monkeypatch
):
    # asyncpg's pool.close() waits for every acquired connection to be released,
    # and a drain flush abandoned at its deadline may still hold one. The close
    # is the last thing _run does, so it needs its own bound inside the window.
    _stub_pipeline(monkeypatch)
    messages: list[dict] = []
    monkeypatch.setattr(main, "capture_message", lambda _msg, **kw: messages.append(kw))
    monkeypatch.setitem(main._SHUTDOWN_STEP_TIMEOUTS_S, "close_pool", 0.05)

    async def _close_never_returns() -> None:
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "close_pool", _close_never_returns)
    _sigterm_once_run_is_waiting(monkeypatch)

    # wait_for only guards the test: an unbounded close fails it, not hangs it.
    await asyncio.wait_for(main._run(), timeout=5.0)

    assert [m["tags"] for m in messages] == [{"component": "main", "step": "close_pool"}]


@pytest.mark.asyncio
async def test_run_exits_nonzero_when_drop_reporter_dies(_reset_notify_state, monkeypatch):
    # The reporter sits in the same wait set as the pipeline, so its death gets
    # the AUD-H1 handling: Sentry event tagged with the task name, then exit 1.
    _stub_pipeline(monkeypatch)

    async def _crashing_reporter() -> None:
        raise RuntimeError("reporter boom")

    monkeypatch.setattr(main, "run_drop_reporter", _crashing_reporter)
    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))

    with pytest.raises(SystemExit) as exc_info:
        await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert exc_info.value.code == 1
    assert [(str(e), kw["tags"]["task"]) for e, kw in captured] == [
        ("reporter boom", "drop_reporter")
    ]


# --- rollups wiring ------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_starts_rollups_and_shutdown_cancels_it(_reset_notify_state, monkeypatch):
    _stub_pipeline(monkeypatch)
    events: list[str] = []

    async def _recording_rollups(_net_flow_mark, _flow_alerts_mark, *, row_sources=()) -> None:
        events.append("started")
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("cancelled")
            raise

    monkeypatch.setattr(main, "run_rollups", _recording_rollups)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events == ["started", "cancelled"]


@pytest.mark.asyncio
async def test_rollups_task_crash_exits_like_other_background_tasks(
    _reset_notify_state, monkeypatch
):
    # Same AUD-H1 handling as the drop reporter: a Sentry event tagged with the task
    # name, then exit 1, so Railway restarts a container whose rollups have died.
    _stub_pipeline(monkeypatch)

    async def _crashing_rollups(_net_flow_mark, _flow_alerts_mark, *, row_sources=()) -> None:
        raise RuntimeError("rollups boom")

    monkeypatch.setattr(main, "run_rollups", _crashing_rollups)
    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))

    with pytest.raises(SystemExit) as exc_info:
        await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert exc_info.value.code == 1
    assert [(str(e), kw["tags"]["task"]) for e, kw in captured] == [("rollups boom", "rollups")]


@pytest.mark.asyncio
async def test_rollups_gets_the_net_flow_mark_when_net_flow_is_joined(
    _reset_notify_state, _isolated_channel_handler_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    net_flow = NetFlowHandler()
    # Handlers are keyed by channel, and every net_flow:<TICKER> shares one instance.
    handlers = {
        "flow-alerts": _QuietHandler(name="other"),
        "net_flow:SPY": net_flow,
        "net_flow:QQQ": net_flow,
    }
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    received: list = []

    async def _recording_rollups(mark, _flow_alerts_mark, *, row_sources=()) -> None:
        received.append(mark)
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "run_rollups", _recording_rollups)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    (mark,) = received
    assert mark() is None
    stamp = datetime(2026, 12, 14, 15, 0, tzinfo=UTC)
    net_flow.flushed_through = stamp
    assert mark() == stamp  # the live attribute, not a value read at boot


@pytest.mark.asyncio
async def test_rollups_gets_no_net_flow_mark_when_net_flow_is_not_joined(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    handlers = {"flow-alerts": _QuietHandler(name="other")}
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    received: list = []

    async def _recording_rollups(mark, _flow_alerts_mark, *, row_sources=()) -> None:
        received.append(mark)
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "run_rollups", _recording_rollups)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert received == [None]


@pytest.mark.asyncio
async def test_rollups_gets_the_flow_alerts_mark_when_flow_alerts_is_joined(
    _reset_notify_state, _isolated_channel_handler_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    flow_alerts = FlowAlertsHandler()
    # Handlers are keyed by channel; the mark finds the handler by type.
    handlers = {"flow-alerts": flow_alerts, "net_flow:SPY": _QuietHandler(name="other")}
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    received: list = []

    async def _recording_rollups(_net_flow_mark, mark, *, row_sources=()) -> None:
        received.append(mark)
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "run_rollups", _recording_rollups)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    (mark,) = received
    assert mark() is None
    stamp = datetime(2026, 12, 14, 15, 0, tzinfo=UTC)
    flow_alerts.last_written_at = stamp
    assert mark() == stamp  # the live attribute, not a value read at boot


@pytest.mark.asyncio
async def test_rollups_gets_no_flow_alerts_mark_when_flow_alerts_is_not_joined(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    # A handler under the "flow-alerts" key that is not a FlowAlertsHandler does not count.
    handlers = {"flow-alerts": _QuietHandler(name="other")}
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    received: list = []

    async def _recording_rollups(_net_flow_mark, mark, *, row_sources=()) -> None:
        received.append(mark)
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "run_rollups", _recording_rollups)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert received == [None]


@pytest.mark.asyncio
async def test_rollups_gets_a_row_source_per_joined_table(
    _reset_notify_state, _isolated_channel_handler_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    dark_pool = OffLitTradesHandler()
    gex = GexStrikeExpiryHandler()
    # Handlers are keyed by channel, and every gex_strike_expiry:<TICKER> shares one instance.
    handlers = {
        "gex_strike_expiry:SPY": gex,
        "flow-alerts": _QuietHandler(name="other"),
        "off_lit_trades": dark_pool,
        "gex_strike_expiry:QQQ": gex,
    }
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    received: list = []

    async def _recording_rollups(_net_flow_mark, _flow_alerts_mark, *, row_sources=()) -> None:
        received.append(row_sources)
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "run_rollups", _recording_rollups)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    # Dark pool first, then gex; each with its sorted channels, whatever the dict order.
    assert received == [
        [
            rollups.RowsSource(handler=dark_pool, channels=("off_lit_trades",)),
            rollups.RowsSource(
                handler=gex, channels=("gex_strike_expiry:QQQ", "gex_strike_expiry:SPY")
            ),
        ]
    ]


@pytest.mark.asyncio
async def test_rollups_leaves_out_a_row_source_whose_table_is_not_joined(
    _reset_notify_state, _isolated_channel_handler_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    gex = GexStrikeExpiryHandler()
    # A handler under the "off_lit_trades" key that is not an OffLitTradesHandler does not count.
    handlers = {"off_lit_trades": _QuietHandler(name="other"), "gex_strike_expiry:SPY": gex}
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    received: list = []

    async def _recording_rollups(_net_flow_mark, _flow_alerts_mark, *, row_sources=()) -> None:
        received.append(row_sources)
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "run_rollups", _recording_rollups)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert received == [[rollups.RowsSource(handler=gex, channels=("gex_strike_expiry:SPY",))]]


@pytest.mark.asyncio
async def test_rollups_gets_no_row_sources_when_neither_table_is_joined(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    handlers = {"flow-alerts": _QuietHandler(name="other")}
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    received: list = []

    async def _recording_rollups(_net_flow_mark, _flow_alerts_mark, *, row_sources=()) -> None:
        received.append(row_sources)
        await asyncio.sleep(3600)

    monkeypatch.setattr(main, "run_rollups", _recording_rollups)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert received == [[]]


# --- shutdown order: drop reporter, lease renewal, lease release in _run -----


@pytest.mark.asyncio
async def test_the_drop_reporter_is_cancelled_after_the_handlers_drain(
    _reset_notify_state, monkeypatch
):
    """The reporter's final pass has to see what the drains lose, so shutdown
    cancels it after them. Cancelled first, a failed final flush's lost rows
    would never be reported: the next tick never comes.
    """
    import drop_reporter
    from state import State

    _stub_pipeline(monkeypatch)
    fresh = State()
    reports: list[dict] = []
    monkeypatch.setattr(drop_reporter, "state", fresh)
    monkeypatch.setattr(drop_reporter, "capture_message", lambda _msg, **kw: reports.append(kw))

    class _LossyHandler:
        name = "lossy"

        async def run(self) -> None:
            await asyncio.sleep(3600)

        async def drain(self) -> int:
            fresh.handler("lossy").lost_rows += 7  # the final flush failed
            return 0

    monkeypatch.setattr(main, "_build_handlers", lambda _ch: {"lossy": _LossyHandler()})
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert [(r["tags"]["handler"], r["context"]["lost_rows"]) for r in reports] == [("lossy", 7)]


class _UpstashResponse:
    status = 200

    def __init__(self, command: list) -> None:
        self._command = command

    async def __aenter__(self) -> _UpstashResponse:
        return self

    async def __aexit__(self, *_exc) -> bool:
        return False

    async def json(self) -> dict:
        return {"result": "OK" if self._command[0] == "SET" else 1}


class _UpstashSession:
    """Answers every lease command as a holder would. Like aiohttp's, a closed
    session raises RuntimeError on post(), which is not a ClientError.
    """

    def __init__(self) -> None:
        self.closed = False

    def post(self, _url, *, json, headers) -> _UpstashResponse:
        if self.closed:
            raise RuntimeError("Session is closed")
        return _UpstashResponse(json)

    async def close(self) -> None:
        self.closed = True


@pytest.mark.asyncio
async def test_a_drain_longer_than_a_renew_interval_does_not_read_as_a_lost_lease(
    _reset_notify_state, monkeypatch
):
    """The renewal task used to be cancelled last, after the release step had
    closed the lease's session. Its next tick then called post() on a closed
    session, which raises RuntimeError rather than a lease error, and
    run_renewal reads any such error as a lost lease: an error event, on_lost,
    and an exit-1 restart. Any drain longer than the renew interval did that.
    """
    _stub_pipeline(monkeypatch)
    monkeypatch.setattr(main.settings, "ws_lease_enabled", True, raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_url", "https://t.upstash.io", raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_token", "tok", raising=False)
    monkeypatch.setattr(main.settings, "ws_lease_ttl_ms", 600, raising=False)
    monkeypatch.setattr(main.settings, "ws_lease_renew_ms", 20, raising=False)
    session = _UpstashSession()
    monkeypatch.setattr(main.aiohttp, "ClientSession", lambda *_a, **_k: session)
    lease_events: list[str] = []
    monkeypatch.setattr(ws_lease, "capture_message", lambda msg, **_kw: lease_events.append(msg))

    class _SlowDrainHandler:
        name = "slow"

        async def run(self) -> None:
            await asyncio.sleep(3600)

        async def drain(self) -> int:
            await asyncio.sleep(0.2)  # ten renew intervals
            return 0

    monkeypatch.setattr(main, "_build_handlers", lambda _ch: {"slow": _SlowDrainHandler()})
    _sigterm_once_run_is_waiting(monkeypatch)

    # A SystemExit(1) here is the false lease loss.
    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert lease_events == []
    assert session.closed is True


@pytest.mark.asyncio
async def test_run_does_not_wait_on_a_lease_release_that_never_returns(monkeypatch):
    """_run's finally releases the lease on every exit that skipped _shutdown
    (here, an acquire timeout). That release gets the same bound as the
    _shutdown step; unbounded, a wedged Upstash request held the exit until
    Railway's SIGKILL.
    """
    monkeypatch.setattr(main, "init_sentry", lambda: None)
    pool_calls: list[str] = []

    async def _fake_init_pool(*, stop: asyncio.Event) -> object:
        pool_calls.append("init")
        return object()

    async def _fake_close_pool() -> None:
        pool_calls.append("close")

    monkeypatch.setattr(main, "init_pool", _fake_init_pool)
    monkeypatch.setattr(main, "close_pool", _fake_close_pool)
    monkeypatch.setattr(main.settings, "ws_lease_enabled", True, raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_url", "https://test.upstash.io", raising=False)
    monkeypatch.setattr(main.settings, "kv_rest_api_token", "tok", raising=False)
    monkeypatch.setattr(main.aiohttp, "ClientSession", lambda *_a, **_k: _FakeLeaseSession())
    monkeypatch.setitem(main._SHUTDOWN_STEP_TIMEOUTS_S, "release_lease", 0.05)

    class _WedgedLease:
        def __init__(self, **_kwargs) -> None:
            pass

        async def acquire(self, _timeout_s: float, *, stop: asyncio.Event) -> bool:
            return False  # a wedged prior generation still holds it

        async def release(self) -> bool:
            await asyncio.sleep(3600)
            return True

    monkeypatch.setattr(main, "WsLease", _WedgedLease)
    messages: list[dict] = []
    monkeypatch.setattr(main, "capture_message", lambda _msg, **kw: messages.append(kw))

    # wait_for only guards the test: an unbounded release fails it, not hangs it.
    with pytest.raises(SystemExit) as exc_info:
        await asyncio.wait_for(main._run(), timeout=5.0)

    assert exc_info.value.code == 1
    assert [m["tags"]["step"] for m in messages if "step" in m.get("tags", {})] == ["release_lease"]
    assert pool_calls == ["init", "close"]  # the exit went on to close the pool


# --- Periscope R2 archive wiring ---------------------------------------------

# Throwaway test fixtures, never credentials.
_R2_KEY_ID = "fixture-access-key-id"
_R2_SECRET = "fixture-secret-access-key"
_R2_ENDPOINT = "https://fixture-account.r2.example"
_R2_BUCKET = "fixture-bucket"


def _set_r2(monkeypatch, *, bucket: str = _R2_BUCKET, endpoint: str = _R2_ENDPOINT) -> None:
    monkeypatch.setattr(main.settings, "r2_access_key_id", SecretStr(_R2_KEY_ID))
    monkeypatch.setattr(main.settings, "r2_secret_access_key", SecretStr(_R2_SECRET))
    monkeypatch.setattr(main.settings, "r2_endpoint_url", endpoint)
    monkeypatch.setattr(main.settings, "r2_bucket_fulltape", bucket)


class _FakeArchive:
    """Stands in for ``PeriscopeArchive``: keeps the config it was built with and counts
    its calls. ``start_error`` makes ``start`` raise."""

    writer_id = "1765000000000_ab12"

    def __init__(self, config: ArchiveConfig, start_error: Exception | None = None) -> None:
        self.config = config
        self.start_error = start_error
        self.starts = 0
        self.stops = 0

    def start(self) -> None:
        if self.start_error is not None:
            raise self.start_error
        self.starts += 1

    def stop(self) -> int:
        self.stops += 1
        return 0

    def queued_bytes(self) -> int:
        return 123


@pytest.fixture
def fake_archives(monkeypatch) -> SimpleNamespace:
    """Replace ``main.PeriscopeArchive``; ``made`` lists every one main builds and
    ``start_error`` is handed to the next."""
    recorder = SimpleNamespace(made=[], start_error=None)

    def _build(config: ArchiveConfig) -> _FakeArchive:
        fake = _FakeArchive(config, recorder.start_error)
        recorder.made.append(fake)
        return fake

    monkeypatch.setattr(main, "PeriscopeArchive", _build)
    return recorder


@pytest.fixture
def sentry_calls(monkeypatch) -> SimpleNamespace:
    messages: list[tuple[str, dict]] = []
    exceptions: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_message", lambda msg, **kw: messages.append((msg, kw)))
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: exceptions.append((exc, kw)))
    return SimpleNamespace(messages=messages, exceptions=exceptions)


def _archive_lines(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.getMessage().startswith("periscope archive")]


def test_start_archive_off_when_unconfigured(fake_archives, sentry_calls, service_log_records):
    periscope = PeriscopeHandler()

    assert main._start_archive({"periscope:SPX": periscope}) is None

    (line,) = _archive_lines(service_log_records)
    assert line.levelno == logging.INFO
    assert line.getMessage() == "periscope archive off: R2 not configured"
    assert sentry_calls.messages == []
    assert sentry_calls.exceptions == []
    assert fake_archives.made == []
    assert periscope.archive is None


@pytest.mark.parametrize(
    ("overrides", "problems"),
    [
        pytest.param({"bucket": ""}, ["R2_BUCKET_FULLTAPE"], id="bucket blank"),
        pytest.param({"endpoint": "http://plain.example"}, ["R2_ENDPOINT_URL"], id="not https"),
    ],
)
def test_start_archive_reports_partial_config_by_name(
    overrides, problems, monkeypatch, fake_archives, sentry_calls
):
    _set_r2(monkeypatch, **overrides)
    periscope = PeriscopeHandler()

    assert main._start_archive({"periscope:SPX": periscope}) is None

    ((message, kwargs),) = sentry_calls.messages
    assert message == "uw-stream periscope archive off: R2 variables missing or invalid"
    assert kwargs == {
        "level": "error",
        "tags": {"component": "main", "alert": "periscope_archive_config"},
        "context": {"problems": problems},
    }
    # Names only: no credential value reaches the event.
    shown = repr((message, kwargs))
    assert _R2_KEY_ID not in shown
    assert _R2_SECRET not in shown
    assert sentry_calls.exceptions == []
    assert fake_archives.made == []
    assert periscope.archive is None


def test_start_archive_binds_and_starts(monkeypatch, fake_archives, service_log_records):
    _set_r2(monkeypatch)
    periscope = PeriscopeHandler()
    other = _QuietHandler(name="other")
    # One handler instance serves every periscope:<TICKER> channel, as _build_handlers maps them.
    handlers: dict[str, Handler] = {
        "periscope:SPX": periscope,
        "periscope:VIX": periscope,
        "flow-alerts": other,
    }

    archive = main._start_archive(handlers)

    (made,) = fake_archives.made
    assert archive is made
    assert made.config == ArchiveConfig(
        access_key_id=_R2_KEY_ID,
        secret_access_key=_R2_SECRET,
        endpoint_url=_R2_ENDPOINT,
        bucket=_R2_BUCKET,
    )
    assert made.starts == 1
    assert periscope.archive is made
    assert not hasattr(other, "archive")  # only a PeriscopeHandler is bound
    assert memory_stats.read_gauges()["periscope_archive.queued_bytes"] == 123
    (line,) = _archive_lines(service_log_records)
    assert line.levelno == logging.INFO
    assert line.getMessage() == "periscope archive on"
    assert (line.writer_id, line.bucket) == (made.writer_id, _R2_BUCKET)
    # No log line carries a credential.
    assert all(_R2_SECRET not in repr(vars(r)) for r in service_log_records)
    assert all(_R2_KEY_ID not in repr(vars(r)) for r in service_log_records)


def test_start_archive_skips_without_a_periscope_channel(
    monkeypatch, fake_archives, sentry_calls, service_log_records
):
    _set_r2(monkeypatch)

    assert main._start_archive({"flow-alerts": _QuietHandler(name="other")}) is None

    (line,) = _archive_lines(service_log_records)
    assert line.levelno == logging.INFO
    assert line.getMessage() == "periscope archive off: no periscope channel"
    assert fake_archives.made == []
    assert sentry_calls.messages == []
    assert sentry_calls.exceptions == []
    assert "periscope_archive.queued_bytes" not in memory_stats.read_gauges()


def test_start_archive_survives_a_start_failure(monkeypatch, fake_archives, sentry_calls):
    _set_r2(monkeypatch)
    fake_archives.start_error = RuntimeError("worker would not start")
    periscope = PeriscopeHandler()

    assert main._start_archive({"periscope:SPX": periscope}) is None  # never raises

    ((exc, kwargs),) = sentry_calls.exceptions
    assert exc is fake_archives.made[0].start_error
    assert kwargs["tags"] == {"component": "main", "stage": "archive_start"}
    assert periscope.archive is None
    assert sentry_calls.messages == []
    assert "periscope_archive.queued_bytes" not in memory_stats.read_gauges()


def test_start_archive_unbinds_and_stops_when_a_step_after_the_start_fails(
    monkeypatch, fake_archives, sentry_calls
):
    _set_r2(monkeypatch)
    periscope = PeriscopeHandler()

    def _broken_register(name, fn) -> None:
        raise RuntimeError("registry blew up")

    monkeypatch.setattr(memory_stats, "register_gauge", _broken_register)

    assert main._start_archive({"periscope:SPX": periscope}) is None

    ((_exc, kwargs),) = sentry_calls.exceptions
    assert kwargs["tags"] == {"component": "main", "stage": "archive_start"}
    assert periscope.archive is None  # unbound again: nothing submits to a half-started archive
    (made,) = fake_archives.made
    assert (made.starts, made.stops) == (1, 1)  # and its worker is not left running


class _StopRecorder:
    """The slice of ``PeriscopeArchive`` that ``_shutdown`` uses: ``stop``."""

    def __init__(self, events: list[str], error: Exception | None = None) -> None:
        self._events = events
        self._error = error

    def stop(self) -> int:
        self._events.append("archive.stop")
        if self._error is not None:
            raise self._error
        return 0


@pytest.mark.asyncio
async def test_shutdown_stops_the_archive_after_the_drains(monkeypatch):
    events: list[str] = []

    async def _drain_pending(*_a, **_k) -> None:
        events.append("notify_drain")

    monkeypatch.setattr(notify, "drain_pending", _drain_pending)

    await main._shutdown(
        producer_tasks=[],
        handlers=[_FakeHandler("a", events, []), _FakeHandler("b", events, [])],
        other_tasks=[],
        connectors=[],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
        archive=_StopRecorder(events),  # type: ignore[arg-type]
    )

    # Every handler's drain, then the archive (so the snapshots the drains finalized are
    # counted in its line), then step 3.
    assert sorted(events[:2]) == ["drain:a", "drain:b"]
    assert events[2:] == ["archive.stop", "notify_drain"]


@pytest.mark.asyncio
async def test_shutdown_without_an_archive_is_unchanged(_reset_notify_state):
    events: list[str] = []

    await main._shutdown(
        producer_tasks=[],
        handlers=[_FakeHandler("a", events, [])],
        other_tasks=[],
        connectors=[],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
    )

    assert events == ["drain:a"]
    assert _reset_notify_state == ["notify_drain", "notify_close"]
    assert inspect.signature(main._shutdown).parameters["archive"].default is None


@pytest.mark.asyncio
async def test_a_failing_archive_stop_is_reported_and_the_shutdown_goes_on(
    _reset_notify_state, monkeypatch
):
    captured: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(main, "capture_exception", lambda exc, **kw: captured.append((exc, kw)))
    events: list[str] = []
    background = asyncio.create_task(_forever(events, "background"))
    await asyncio.sleep(0.02)

    await main._shutdown(
        producer_tasks=[],
        handlers=[_FakeHandler("a", events, [])],
        other_tasks=[background],
        connectors=[],
        receive_queue=asyncio.Queue(),
        lease_renewal=None,
        stuck_watchdog=None,
        futures_silence_watch=None,
        archive=_StopRecorder(events, RuntimeError("stop blew up")),  # type: ignore[arg-type]
    )

    ((exc, kwargs),) = captured
    assert str(exc) == "stop blew up"
    assert kwargs["tags"] == {"component": "main", "stage": "archive_stop"}
    # The steps after it still ran.
    assert _reset_notify_state == ["notify_drain", "notify_close"]
    assert background.cancelled()


@pytest.mark.asyncio
async def test_run_starts_the_archive_before_any_connector_task_and_stops_it_after_the_drains(
    _reset_notify_state, monkeypatch
):
    _stub_pipeline(monkeypatch)
    events: list[str] = []
    archive = _StopRecorder(events)
    started_with: list[dict[str, Handler]] = []

    class _DrainRecorder(_QuietHandler):
        async def drain(self, *args, **kwargs) -> int:
            events.append("drain")
            return await super().drain(*args, **kwargs)

    handlers: dict[str, Handler] = {"periscope:SPX": _DrainRecorder(name="periscope")}

    class _TaskRecordingConnector:
        """``run`` is a plain function, so ``events`` gets "connector_task" at the moment
        ``_run`` builds the task, not when the task first gets a turn."""

        def __init__(self, *_a, **kwargs) -> None:
            self.name = kwargs["name"]

        def abort(self) -> None: ...

        def force_reconnect(self, reason: str) -> bool:
            return True

        def run(self):
            events.append("connector_task")
            return asyncio.sleep(3600)

    def _start_archive(handlers_arg: dict[str, Handler]) -> _StopRecorder:
        events.append("archive_start")
        started_with.append(handlers_arg)
        return archive

    monkeypatch.setattr(main.settings, "ws_channels", "periscope:SPX")
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", False)
    monkeypatch.setattr(main, "Connector", _TaskRecordingConnector)
    monkeypatch.setattr(main, "_build_handlers", lambda _channels: handlers)
    monkeypatch.setattr(main, "_bind_periscope_reconnect", lambda *_a: events.append("bind"))
    monkeypatch.setattr(main, "_start_archive", _start_archive)
    _sigterm_once_run_is_waiting(monkeypatch)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert started_with == [handlers]
    assert events == ["bind", "archive_start", "connector_task", "drain", "archive.stop"]


def _stub_net_flow_mirror_boot(
    monkeypatch, *, channels: str, mirrors: bool, switch: str
) -> list[object]:
    """Stub a boot with the given ``net_flow`` mirror settings; return its event log.

    The log takes ``init_sentry``, every ``capture_message`` call and each connector
    that starts, in order, so a test sees when an event went out and that the run
    went on.
    """
    _stub_pipeline(monkeypatch)
    monkeypatch.setattr(main.settings, "ws_channels", channels)
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", mirrors)
    monkeypatch.setattr(main.settings, "ws_redundant_net_flow", switch)
    # As ``_build_handlers`` maps them: every net_flow channel shares one handler,
    # built after the switch it reads is set.
    net_flow = NetFlowHandler()
    monkeypatch.setattr(
        main,
        "_build_handlers",
        lambda joined: {ch: net_flow for ch in joined if ch.startswith("net_flow:")},
    )
    events: list[object] = []
    monkeypatch.setattr(main, "init_sentry", lambda: events.append("init_sentry"))
    monkeypatch.setattr(main, "capture_message", lambda msg, **kw: events.append((msg, kw)))

    class _RecordingConnector:
        def __init__(self, *_a, **kwargs) -> None:
            self.name = kwargs["name"]

        def abort(self) -> None: ...

        async def run(self) -> None:
            events.append(f"connector:{self.name}")
            await asyncio.sleep(3600)

    monkeypatch.setattr(main, "Connector", _RecordingConnector)
    _sigterm_once_run_is_waiting(monkeypatch)
    return events


async def test_run_reports_a_skipped_net_flow_mirror_once(_reset_notify_state, monkeypatch):
    # No trade mirror, so the group has nowhere to go: one error, and the feeds boot.
    events = _stub_net_flow_mirror_boot(
        monkeypatch, channels="net_flow:SPY", mirrors=False, switch="shadow"
    )

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events == [
        "init_sentry",
        (
            "uw-stream net_flow mirror skipped",
            {
                "level": "error",
                "tags": {"component": "stuck_sockets", "alert": "net_flow_mirror_skipped"},
                "context": {"shard_count": 1, "shard_sizes": [1]},
            },
        ),
        "connector:conn0",
    ]


@pytest.mark.parametrize("switch", ["shadow", "live"])
async def test_run_reports_nothing_when_the_mirror_is_whole(
    _reset_notify_state, monkeypatch, switch
):
    events = _stub_net_flow_mirror_boot(
        monkeypatch, channels="option_trades:SPY,net_flow:SPY", mirrors=True, switch=switch
    )

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events == ["init_sentry", "connector:conn0", "connector:conn1", "connector:conn2"]


async def test_run_reports_nothing_when_switch_is_off(_reset_notify_state, monkeypatch):
    # With no trade mirror there is nowhere to put the group, and off asks for none.
    events = _stub_net_flow_mirror_boot(
        monkeypatch, channels="net_flow:SPY", mirrors=False, switch="off"
    )

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events == ["init_sentry", "connector:conn0"]


async def test_run_reports_a_switch_value_it_does_not_understand(_reset_notify_state, monkeypatch):
    # It reads as off, so no skipped event although there is no trade mirror.
    events = _stub_net_flow_mirror_boot(
        monkeypatch, channels="net_flow:SPY", mirrors=False, switch=" Bogus "
    )

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert events == [
        "init_sentry",
        (
            "uw-stream WS_REDUNDANT_NET_FLOW not understood",
            {
                "level": "error",
                "tags": {"component": "stuck_sockets", "alert": "net_flow_mirror_bad_setting"},
                "context": {"value": " Bogus "},
            },
        ),
        "connector:conn0",
    ]


def _stub_net_flow_shadow_boot(
    monkeypatch, *, switch: str, mirrors: bool = True
) -> tuple[dict[str, dict], NetFlowHandler, list[str], list[asyncio.Queue]]:
    """Stub a boot with a real net-flow handler whose ``run_shadow`` only records.

    With the trade mirror on, the three shards are ``conn0`` (trades), ``conn1`` (the two
    net_flow channels) and ``conn2``, the mirror the net_flow group is folded onto. Returns
    each connector's keyword arguments by name, the handler, the event log and the queues
    ``run_shadow`` was given.
    """
    _stub_pipeline(monkeypatch)
    monkeypatch.setattr(main.settings, "ws_channels", "option_trades:SPY,net_flow:SPY,net_flow:QQQ")
    monkeypatch.setattr(main.settings, "ws_redundant_option_trades", mirrors)
    monkeypatch.setattr(main.settings, "ws_redundant_net_flow", switch)
    net_flow = NetFlowHandler()
    monkeypatch.setattr(
        main,
        "_build_handlers",
        lambda _channels: {"net_flow:SPY": net_flow, "net_flow:QQQ": net_flow},
    )
    built: dict[str, dict] = {}
    events: list[str] = []
    queues: list[asyncio.Queue] = []

    class _RecordingConnector:
        def __init__(self, *_a, **kwargs) -> None:
            self.name = kwargs["name"]
            built[self.name] = kwargs

        def abort(self) -> None: ...

        async def run(self) -> None:
            await asyncio.sleep(3600)

    async def _run_shadow(shadow_queue: asyncio.Queue) -> None:
        queues.append(shadow_queue)
        events.append("shadow_started")
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            events.append("shadow_cancelled")
            raise

    monkeypatch.setattr(main, "Connector", _RecordingConnector)
    monkeypatch.setattr(net_flow, "run_shadow", _run_shadow)
    _sigterm_once_run_is_waiting(monkeypatch)
    return built, net_flow, events, queues


async def test_shadow_wires_only_the_mirror_connector(_reset_notify_state, monkeypatch):
    built, _, _, queues = _stub_net_flow_shadow_boot(monkeypatch, switch="shadow")

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    (queue,) = queues
    assert queue.maxsize == 10_000
    assert {name: (kw["shadow_channels"], kw["shadow_queue"]) for name, kw in built.items()} == {
        "conn0": (frozenset(), None),
        "conn1": (frozenset(), None),
        "conn2": (frozenset({"net_flow:QQQ", "net_flow:SPY"}), queue),
    }


@pytest.mark.parametrize(
    ("switch", "mirrors"),
    [("live", True), ("off", True), ("shadow", False)],
    ids=["live", "off", "shadow with no trade mirror"],
)
async def test_live_and_off_wire_no_shadow_queue(_reset_notify_state, monkeypatch, switch, mirrors):
    built, _, events, _ = _stub_net_flow_shadow_boot(monkeypatch, switch=switch, mirrors=mirrors)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    assert {(kw["shadow_channels"], kw["shadow_queue"]) for kw in built.values()} == {
        (frozenset(), None)
    }
    assert events == []


async def test_shadow_task_is_a_producer_and_is_cancelled_on_shutdown(
    _reset_notify_state, monkeypatch
):
    _, net_flow, events, _ = _stub_net_flow_shadow_boot(monkeypatch, switch="shadow")
    real_drain = net_flow.drain

    async def _recording_drain(*args) -> int:
        events.append("drain")
        return await real_drain(*args)

    monkeypatch.setattr(net_flow, "drain", _recording_drain)

    await asyncio.wait_for(main._run(), timeout=_RUN_TIMEOUT_S)

    # A producer is cancelled before any handler drains; a background task, after.
    assert events == ["shadow_started", "shadow_cancelled", "drain"]
