"""Tests for the subscription watchdog's pure strike/alert logic.

The watchdog detects SILENT per-channel subscription failures (the 2026-06-02
50-channel-cap outage went unnoticed for ~20h). ``_evaluate`` is the pure core:
it accumulates a consecutive-unsubscribed strike count per channel and reports
channels that NEWLY cross the alert threshold, without re-spamming. These pin
that behavior so a regression can't silently re-open the detection gap.

The loop also sends the IV feeds' silence alarm (``iv_watch``, its rules in
test_iv_watch.py); the tests at the end cover what the loop adds: the tags that
email the owner, the gate, and a failure of that check.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

import logger_setup
import subscription_watchdog
from state import ChannelMetrics
from subscription_watchdog import (
    _CHECK_INTERVAL_S,
    _STARTUP_GRACE_S,
    _STRIKES_TO_ALERT,
    _configured_subscription_state,
    _evaluate,
    run_subscription_watchdog,
)
from tests.iv_support import ct


def test_subscribed_channels_never_strike_or_alert():
    strikes: dict[str, int] = {}
    alerted: set[str] = set()
    newly = _evaluate({"a": True, "b": True}, strikes, alerted)
    assert newly == []
    assert strikes == {"a": 0, "b": 0}
    assert alerted == set()


def test_single_unsubscribed_check_does_not_alert():
    # One missed check tolerates a transient reconnect — must NOT alert yet.
    strikes: dict[str, int] = {}
    alerted: set[str] = set()
    newly = _evaluate({"a": False}, strikes, alerted)
    assert newly == []
    assert strikes["a"] == 1
    assert _STRIKES_TO_ALERT >= 2  # guards the "tolerate one reconnect" intent


def test_alerts_after_consecutive_strikes():
    strikes: dict[str, int] = {}
    alerted: set[str] = set()
    subscribed = {"a": False}
    # Strike up to the threshold; the check that crosses it returns the channel.
    for _ in range(_STRIKES_TO_ALERT - 1):
        assert _evaluate(subscribed, strikes, alerted) == []
    assert _evaluate(subscribed, strikes, alerted) == ["a"]
    assert "a" in alerted


def test_does_not_realert_while_still_stuck():
    strikes: dict[str, int] = {}
    alerted: set[str] = set()
    subscribed = {"a": False}
    for _ in range(_STRIKES_TO_ALERT):
        _evaluate(subscribed, strikes, alerted)
    assert "a" in alerted
    # Still stuck on later checks — no repeat alert (we don't spam Sentry).
    assert _evaluate(subscribed, strikes, alerted) == []
    assert _evaluate(subscribed, strikes, alerted) == []


def test_resubscribe_resets_and_allows_realert():
    strikes: dict[str, int] = {}
    alerted: set[str] = set()
    # Get it stuck + alerted.
    for _ in range(_STRIKES_TO_ALERT):
        _evaluate({"a": False}, strikes, alerted)
    assert "a" in alerted
    # It re-subscribes: strikes reset, alerted flag cleared.
    assert _evaluate({"a": True}, strikes, alerted) == []
    assert strikes["a"] == 0
    assert "a" not in alerted
    # A later re-failure must be able to alert again.
    for _ in range(_STRIKES_TO_ALERT - 1):
        assert _evaluate({"a": False}, strikes, alerted) == []
    assert _evaluate({"a": False}, strikes, alerted) == ["a"]


def test_independent_channels_strike_independently():
    strikes: dict[str, int] = {}
    alerted: set[str] = set()
    # 'a' stuck, 'b' healthy across all checks.
    for _ in range(_STRIKES_TO_ALERT - 1):
        _evaluate({"a": False, "b": True}, strikes, alerted)
    newly = _evaluate({"a": False, "b": True}, strikes, alerted)
    assert newly == ["a"]
    assert strikes["b"] == 0
    assert "b" not in alerted


# --- run_subscription_watchdog loop (lines 63-80) -----------------------------
#
# The loop is `while True: await asyncio.sleep(...)`, so each test patches
# asyncio.sleep with a counter that raises CancelledError after a fixed number
# of iterations — the same loop-exit pattern as test_connector.py — and asserts
# on the observable side effects (log.warning / capture_message spies). state,
# log, and capture_message are all module-level imports in subscription_watchdog
# so we patch them there (not at their definition site).


@dataclass
class _FakeChannel:
    subscribed: bool
    last_row_at: float | None = None


@dataclass
class _FakeState:
    """Minimal stand-in for state.State used by the watchdog loop."""

    started_at: datetime
    ws_any_connected: bool = True
    channels: dict[str, _FakeChannel] = field(default_factory=dict)


class _Spy:
    """Records every call's (args, kwargs) for later assertions."""

    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def __call__(self, *args, **kwargs) -> None:
        self.calls.append((args, kwargs))


def _patch_loop(monkeypatch, fake_state, *, iterations: int, configured=None):
    """Wire up the watchdog's module globals and bound the infinite loop.

    asyncio.sleep is replaced with a no-op that raises CancelledError after
    ``iterations`` calls so the `while True` loop terminates deterministically.
    ``configured`` (when given) replaces the watchdog's ``settings`` so its
    configured subscription set is exactly that list; when omitted the real
    ``settings`` is used (callers patch ``settings.ws_channels`` themselves).
    Returns (log_spy, capture_spy) so callers can assert on the alert path.
    """
    if configured is not None:
        monkeypatch.setattr(
            subscription_watchdog, "settings", SimpleNamespace(channels=list(configured))
        )
    count = {"n": 0}

    async def _fake_sleep(_seconds: float) -> None:
        count["n"] += 1
        if count["n"] > iterations:
            raise asyncio.CancelledError()

    log_spy = type("_Log", (), {"warning": staticmethod(_Spy()), "info": staticmethod(_Spy())})()
    capture_spy = _Spy()

    monkeypatch.setattr(subscription_watchdog.asyncio, "sleep", _fake_sleep)
    monkeypatch.setattr(subscription_watchdog, "state", fake_state)
    monkeypatch.setattr(subscription_watchdog, "log", log_spy)
    monkeypatch.setattr(subscription_watchdog, "capture_message", capture_spy)
    return log_spy, capture_spy


async def test_loop_skips_during_startup_grace(monkeypatch):
    # Daemon just booted — uptime < grace — so even a stuck channel is ignored.
    fake_state = _FakeState(
        started_at=datetime.now(UTC),  # ~0s uptime
        ws_any_connected=True,
        channels={"a": _FakeChannel(subscribed=False)},
    )
    _, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=2, configured=list(fake_state.channels)
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()
    assert capture_spy.calls == []


async def test_loop_skips_when_fully_disconnected(monkeypatch):
    # Past the grace window, but the socket is fully down — the connector's
    # reconnect/health path owns that case, so the watchdog stays quiet.
    fake_state = _FakeState(
        started_at=datetime.now(UTC) - timedelta(seconds=_STARTUP_GRACE_S + 60),
        ws_any_connected=False,
        channels={"a": _FakeChannel(subscribed=False)},
    )
    _, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=2, configured=list(fake_state.channels)
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()
    assert capture_spy.calls == []


async def test_loop_no_alert_when_all_subscribed(monkeypatch):
    # Past grace, connected, every channel subscribed — _evaluate returns no
    # newly-stuck channels, so neither log.warning nor capture_message fire.
    fake_state = _FakeState(
        started_at=datetime.now(UTC) - timedelta(seconds=_STARTUP_GRACE_S + 60),
        ws_any_connected=True,
        channels={"a": _FakeChannel(subscribed=True), "b": _FakeChannel(subscribed=True)},
    )
    log_spy, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=3, configured=list(fake_state.channels)
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()
    assert capture_spy.calls == []
    assert log_spy.warning.calls == []


async def test_loop_alerts_after_consecutive_stuck_checks(monkeypatch):
    # Past grace, connected, one channel stuck unsubscribed across enough checks
    # to cross _STRIKES_TO_ALERT. Run exactly that many evaluating iterations so
    # the strike threshold is reached and the alert branch (lines 74-89) fires.
    fake_state = _FakeState(
        started_at=datetime.now(UTC) - timedelta(seconds=_STARTUP_GRACE_S + 60),
        ws_any_connected=True,
        channels={"a": _FakeChannel(subscribed=False), "b": _FakeChannel(subscribed=True)},
    )
    log_spy, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=_STRIKES_TO_ALERT, configured=list(fake_state.channels)
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    # Exactly one alert — fired on the check that crossed the threshold, then
    # suppressed on subsequent stuck checks (no Sentry spam).
    assert len(capture_spy.calls) == 1
    args, kwargs = capture_spy.calls[0]
    assert args[0] == "uw-stream channels stuck unsubscribed"
    assert kwargs["level"] == "warning"
    assert kwargs["tags"] == {"component": "subscription_watchdog"}
    ctx = kwargs["context"]
    assert ctx["newly_count"] == 1
    assert ctx["stuck_total"] == 1  # only 'a' is unsubscribed
    assert ctx["sample"] == ["a"]

    # The structured log warning mirrors the alert.
    assert len(log_spy.warning.calls) == 1
    log_args, log_kwargs = log_spy.warning.calls[0]
    assert log_args[0] == "channels stuck unsubscribed"
    assert log_kwargs["extra"]["newly"] == ["a"]
    assert log_kwargs["extra"]["stuck_total"] == 1


async def test_loop_uses_check_interval_for_sleep(monkeypatch):
    # The loop sleeps the configured cadence between checks (guards against an
    # accidental zero/tight-loop regression).
    fake_state = _FakeState(
        started_at=datetime.now(UTC),
        ws_any_connected=True,
        channels={},
    )
    sleeps: list[float] = []

    async def _record_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        raise asyncio.CancelledError()

    monkeypatch.setattr(subscription_watchdog.asyncio, "sleep", _record_sleep)
    monkeypatch.setattr(subscription_watchdog, "state", fake_state)
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()
    assert sleeps == [_CHECK_INTERVAL_S]


# --- E5 regression: shared-handler phantom entries ----------------------------
#
# The three shared handlers are named after their channel FAMILY
# (``option_trades`` / ``net_flow`` / ``gex_strike_expiry``), which is not a
# subscribable channel. Their counter writes used to go through the get-or-create
# ``state.channel(handler.name)``, leaving a ``subscribed=False`` entry that never
# acks. The watchdog then flagged it once per deploy (Sentry E5). These tests use
# the REAL State class and the REAL handler classes.
#
# Either half of the fix alone hides the phantom from the end-to-end alert test,
# so each half is also pinned on its own: the state split by
# ``test_shared_handler_counters_never_touch_channel_state`` (all three family
# handlers), and the watchdog's configured-set filter by the
# ``_configured_subscription_state`` unit tests and the partial-state loop test.

_SHARED_FAMILY_HANDLERS = pytest.mark.parametrize(
    ("handler_path", "configured"),
    [
        ("handlers.option_trades.OptionTradesHandler", "option_trades:TSLA,option_trades:NVDA"),
        ("handlers.net_flow.NetFlowHandler", "net_flow:TSLA,net_flow:NVDA"),
        (
            "handlers.gex_strike_expiry.GexStrikeExpiryHandler",
            "gex_strike_expiry:TSLA,gex_strike_expiry:NVDA",
        ),
    ],
)


async def _shared_handler_with_traffic(monkeypatch, handler_path, configured):
    """Fresh real State, every configured channel acked, one payload enqueued.

    Returns (fresh_state, handler). Counter writes land in ``fresh`` because the
    handler base module's ``state`` is swapped for it.
    """
    import importlib

    import handlers.base as handlers_base
    from config import settings
    from state import State

    module_name, cls_name = handler_path.rsplit(".", 1)
    handler_cls = getattr(importlib.import_module(module_name), cls_name)

    fresh = State()
    fresh.started_at = datetime.now(UTC) - timedelta(seconds=_STARTUP_GRACE_S + 60)
    fresh.set_connection("conn0", True)
    monkeypatch.setattr(handlers_base, "state", fresh)
    monkeypatch.setattr(settings, "ws_channels", configured)

    # Every configured channel joined and acked (what the router does per ack).
    for ch in settings.channels:
        fresh.channel(ch).subscribed = True

    # Steady-state traffic: the shared handler bumps its counters by its own
    # (family) name. This is the write that used to mint the phantom entry.
    handler = handler_cls()
    await handler.enqueue({"ticker": "TSLA"})
    return fresh, handler


@_SHARED_FAMILY_HANDLERS
async def test_shared_handler_counters_never_touch_channel_state(
    monkeypatch, handler_path, configured
):
    from config import settings

    fresh, handler = await _shared_handler_with_traffic(monkeypatch, handler_path, configured)

    assert handler.name not in fresh.channels
    assert set(fresh.channels) == set(settings.channels)
    assert fresh.handlers[handler.name].queue_depth == 1


@_SHARED_FAMILY_HANDLERS
async def test_shared_handler_counters_do_not_raise_phantom_alert(
    monkeypatch, handler_path, configured
):
    fresh, _ = await _shared_handler_with_traffic(monkeypatch, handler_path, configured)

    log_spy, capture_spy = _patch_loop(monkeypatch, fresh, iterations=_STRIKES_TO_ALERT + 1)
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    assert capture_spy.calls == []
    assert log_spy.warning.calls == []


async def test_stuck_configured_channel_still_alerts_alongside_handler_counters(monkeypatch):
    # The defence must not blind the watchdog: a REAL configured channel whose
    # join was never acked (or was NACKed) is still flagged, by its channel
    # name, while the shared handler's family-name counters stay out of it.
    import handlers.base as handlers_base
    from config import settings
    from handlers.net_flow import NetFlowHandler
    from state import State

    fresh = State()
    fresh.started_at = datetime.now(UTC) - timedelta(seconds=_STARTUP_GRACE_S + 60)
    fresh.set_connection("conn0", True)
    monkeypatch.setattr(handlers_base, "state", fresh)
    monkeypatch.setattr(settings, "ws_channels", "net_flow:TSLA,net_flow:NVDA")

    fresh.channel("net_flow:NVDA").subscribed = True
    fresh.channel("net_flow:TSLA").subscribed = False  # join sent, never acked
    await NetFlowHandler().enqueue({"ticker": "NVDA"})
    assert "net_flow" in fresh.handlers  # counters landed in the handler map

    log_spy, capture_spy = _patch_loop(monkeypatch, fresh, iterations=_STRIKES_TO_ALERT + 1)
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    assert len(capture_spy.calls) == 1
    ctx = capture_spy.calls[0][1]["context"]
    assert ctx["sample"] == ["net_flow:TSLA"]
    assert ctx["stuck_total"] == 1
    assert log_spy.warning.calls[0][1]["extra"]["newly"] == ["net_flow:TSLA"]


# --- R4: empty / partially populated state -------------------------------------


def test_configured_state_ignores_unconfigured_keys():
    channels = {
        "net_flow:TSLA": ChannelMetrics(subscribed=True),
        "net_flow": ChannelMetrics(subscribed=False),  # phantom, not configured
    }
    assert _configured_subscription_state(["net_flow:TSLA"], channels) == {"net_flow:TSLA": True}


def test_configured_state_missing_entry_counts_as_unsubscribed():
    assert _configured_subscription_state(["a", "b"], {}) == {"a": False, "b": False}


def test_configured_state_empty_configured_set_is_empty():
    assert _configured_subscription_state([], {"a": ChannelMetrics(subscribed=False)}) == {}


async def test_loop_empty_state_alerts_every_configured_channel_without_raising(monkeypatch):
    # Nothing was ever pre-registered or joined: no KeyError, and every
    # configured channel counts as unsubscribed.
    fake_state = _FakeState(
        started_at=datetime.now(UTC) - timedelta(seconds=_STARTUP_GRACE_S + 60),
        ws_any_connected=True,
        channels={},
    )
    _, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=_STRIKES_TO_ALERT, configured=["a", "b"]
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    assert len(capture_spy.calls) == 1
    ctx = capture_spy.calls[0][1]["context"]
    assert ctx["sample"] == ["a", "b"]
    assert ctx["stuck_total"] == 2


async def test_loop_partially_populated_state_flags_only_missing_or_unacked(monkeypatch):
    fake_state = _FakeState(
        started_at=datetime.now(UTC) - timedelta(seconds=_STARTUP_GRACE_S + 60),
        ws_any_connected=True,
        channels={
            "a": _FakeChannel(subscribed=True),
            "b": _FakeChannel(subscribed=False),
            "phantom": _FakeChannel(subscribed=False),  # not configured
        },
    )
    _, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=_STRIKES_TO_ALERT, configured=["a", "b", "c"]
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    assert len(capture_spy.calls) == 1
    ctx = capture_spy.calls[0][1]["context"]
    assert ctx["sample"] == ["b", "c"]  # 'c' has no entry; 'phantom' is ignored
    assert ctx["stuck_total"] == 2


async def test_loop_empty_configured_set_and_empty_state_is_quiet(monkeypatch):
    fake_state = _FakeState(
        started_at=datetime.now(UTC) - timedelta(seconds=_STARTUP_GRACE_S + 60),
        ws_any_connected=True,
        channels={},
    )
    log_spy, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=_STRIKES_TO_ALERT + 1, configured=[]
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    assert capture_spy.calls == []
    assert log_spy.warning.calls == []


# --- the IV feeds' silence alarm (iv_watch) ------------------------------------

_IV_QUIET = "iv_term_structure:SPX"
_IV_FRESH = "interpolated_iv:SPX"
_IV_NOW = ct(10, 0)  # Monday 2027-01-04, inside the session
_IV_MONO = 50_000.0


def _iv_state(monkeypatch, *, connected: bool = True, **channels: _FakeChannel) -> _FakeState:
    """Both clocks pinned at 10:00 CT: one IV channel 900 s without a row, one with a fresh one."""
    monkeypatch.setattr(
        subscription_watchdog, "datetime", SimpleNamespace(now=lambda _tz=None: _IV_NOW)
    )
    monkeypatch.setattr(subscription_watchdog, "time", SimpleNamespace(monotonic=lambda: _IV_MONO))
    return _FakeState(
        started_at=ct(7, 0),
        ws_any_connected=connected,
        channels={
            _IV_QUIET: _FakeChannel(subscribed=True, last_row_at=_IV_MONO - 900.0),
            _IV_FRESH: _FakeChannel(subscribed=True, last_row_at=_IV_MONO - 10.0),
            **channels,
        },
    )


async def test_silent_iv_channel_sends_the_emailed_tags(monkeypatch):
    fake_state = _iv_state(monkeypatch)
    _, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=3, configured=[_IV_QUIET, _IV_FRESH]
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    # One event over three passes: a channel alerts once a session.
    assert capture_spy.calls == [
        (
            ("uw-stream IV feed silent: iv_term_structure:SPX",),
            {
                "level": "error",
                "tags": {"component": "stuck_sockets", "alert": "iv_feed_silent"},
                "context": {"channel": _IV_QUIET, "silent_s": 900.0},
            },
        )
    ]


async def test_a_failing_iv_check_does_not_end_the_watchdog(monkeypatch):
    stuck = "net_flow:SPY"
    fake_state = _iv_state(monkeypatch, **{stuck: _FakeChannel(subscribed=False)})
    _, capture_spy = _patch_loop(
        monkeypatch, fake_state, iterations=_STRIKES_TO_ALERT, configured=[_IV_QUIET, stuck]
    )

    def _broken(*_args, **_kwargs):
        raise RuntimeError("calendar broke")

    monkeypatch.setattr(subscription_watchdog, "newly_silent", _broken)
    # The limiters' windows outlive a test, so both start empty. A stuck-socket check
    # that failed just before, on the shared limiter, must not mute this failure.
    shared = logger_setup.rate_limited_log
    monkeypatch.setattr(shared, "_state", {})
    monkeypatch.setattr(subscription_watchdog._iv_failure_log, "_state", {})
    sent = _Spy()
    monkeypatch.setattr("sentry_setup.capture_message", sent)
    shared.error(scope="stuck_sockets", kind="check", message="stuck-socket check failed")

    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    # The stuck channel alerts in the same run.
    assert [args[0] for args, _ in capture_spy.calls] == ["uw-stream channels stuck unsubscribed"]
    # Both passes failed: one event, tagged so that it emails.
    assert [args[0] for args, _ in sent.calls] == [
        "stuck-socket check failed",
        "IV feed check failed",
    ]
    kwargs = sent.calls[1][1]
    assert kwargs["level"] == "error"
    assert kwargs["tags"] == {"component": "stuck_sockets", "kind": "check"}
    assert kwargs["context"]["err_type"] == "RuntimeError"
    assert kwargs["context"]["err"] == "calendar broke"


def test_a_check_that_keeps_failing_reports_once_an_hour(monkeypatch):
    def _broken(*_args, **_kwargs):
        raise RuntimeError("calendar broke")

    monkeypatch.setattr(subscription_watchdog, "newly_silent", _broken)
    sent = _Spy()
    monkeypatch.setattr("sentry_setup.capture_message", sent)
    # The module's own limiter, with its real window, on a clock the test moves.
    clock = [1_000.0]
    limiter = subscription_watchdog._iv_failure_log
    monkeypatch.setattr(limiter, "_state", {})
    monkeypatch.setattr(limiter, "_clock", lambda: clock[0])

    def _failing_pass(at: float) -> int:
        clock[0] = at
        subscription_watchdog._check_iv_feeds((_IV_QUIET,), {}, _IV_NOW)
        return len(sent.calls)

    assert _failing_pass(1_000.0) == 1
    assert _failing_pass(1_000.0 + _CHECK_INTERVAL_S) == 1  # the next pass
    assert _failing_pass(4_599.0) == 1  # a second short of an hour after the first
    assert _failing_pass(4_601.0) == 2


async def test_the_iv_alarm_goes_out_before_a_failing_subscription_check(monkeypatch):
    _, capture_spy = _patch_loop(
        monkeypatch, _iv_state(monkeypatch), iterations=2, configured=[_IV_QUIET]
    )

    def _broken(*_args, **_kwargs):
        raise RuntimeError("subscription check broke")

    monkeypatch.setattr(subscription_watchdog, "_evaluate", _broken)
    with pytest.raises(RuntimeError, match="subscription check broke"):
        await run_subscription_watchdog()

    assert [args[0] for args, _ in capture_spy.calls] == [f"uw-stream IV feed silent: {_IV_QUIET}"]


async def test_no_iv_alarm_while_every_socket_is_down(monkeypatch):
    # ``socket_down`` already reports that.
    _, capture_spy = _patch_loop(
        monkeypatch,
        _iv_state(monkeypatch, connected=False),
        iterations=2,
        configured=[_IV_QUIET],
    )
    with pytest.raises(asyncio.CancelledError):
        await run_subscription_watchdog()

    assert capture_spy.calls == []
