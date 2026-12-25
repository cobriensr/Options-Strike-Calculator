"""Unit tests for the message router."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime
from typing import Any

import orjson
import pytest

import router as router_module
from router import Router
from sentry_setup import CAPTURE_THROTTLE_S
from state import state


class FakeHandler:
    """Test double that records enqueue calls."""

    def __init__(self, name: str) -> None:
        self.name = name
        self.received: list[dict] = []

    async def enqueue(self, payload: dict) -> None:
        self.received.append(payload)


@pytest.fixture
def fake() -> FakeHandler:
    return FakeHandler("flow-alerts")


@pytest.fixture
def router(fake: FakeHandler) -> Router:
    return Router({"flow-alerts": fake})


@pytest.fixture(autouse=True)
def _reset_state():
    """Each test gets a clean channel-state map."""
    state.channels.clear()
    yield
    state.channels.clear()


def _wire(channel: str, payload: Any) -> bytes:
    return orjson.dumps([channel, payload])


@pytest.mark.asyncio
async def test_dispatches_payload_to_handler(router: Router, fake: FakeHandler):
    payload = {"ticker": "SPY", "option_chain": "SPY261019P00415000"}
    await router.dispatch(_wire("flow-alerts", payload))
    assert fake.received == [payload]


@pytest.mark.asyncio
async def test_join_ack_marks_subscribed_and_skips_handler(router: Router, fake: FakeHandler):
    await router.dispatch(_wire("flow-alerts", {"response": {}, "status": "ok"}))
    assert fake.received == []
    assert state.channel("flow-alerts").subscribed is True


@pytest.mark.asyncio
async def test_join_ack_records_subscribed_at(router: Router, monkeypatch):
    """The ack's wall-clock time is what an Interval B/A handler anchors its
    first judged bucket on. A later ack (a reconnect) moves it."""
    first = datetime(2026, 5, 12, 15, 7, 15, tzinfo=UTC)
    second = datetime(2026, 5, 12, 15, 9, 0, tzinfo=UTC)
    assert state.channel("flow-alerts").subscribed_at is None

    monkeypatch.setattr(router_module, "_now", lambda: first)
    await router.dispatch(_wire("flow-alerts", {"response": {}, "status": "ok"}))
    assert state.channel("flow-alerts").subscribed is True
    assert state.channel("flow-alerts").subscribed_at == first

    monkeypatch.setattr(router_module, "_now", lambda: second)
    await router.dispatch(_wire("flow-alerts", {"response": {}, "status": "ok"}))
    assert state.channel("flow-alerts").subscribed_at == second


@pytest.mark.asyncio
async def test_a_data_frame_does_not_set_subscribed_at(router: Router, fake: FakeHandler):
    await router.dispatch(_wire("flow-alerts", {"x": 1}))
    assert state.channel("flow-alerts").subscribed_at is None


@pytest.mark.asyncio
async def test_malformed_json_does_not_raise(router: Router, fake: FakeHandler):
    await router.dispatch(b"not-json")
    assert fake.received == []


@pytest.mark.asyncio
async def test_non_array_envelope_is_dropped(router: Router, fake: FakeHandler):
    await router.dispatch(orjson.dumps({"channel": "flow-alerts", "msg": "x"}))
    assert fake.received == []


@pytest.mark.asyncio
async def test_wrong_array_length_is_dropped(router: Router, fake: FakeHandler):
    await router.dispatch(orjson.dumps(["flow-alerts"]))
    assert fake.received == []


@pytest.mark.asyncio
async def test_non_string_channel_is_dropped(router: Router, fake: FakeHandler):
    await router.dispatch(orjson.dumps([123, {"x": 1}]))
    assert fake.received == []


@pytest.mark.asyncio
async def test_unknown_channel_is_logged_not_raised(router: Router, fake: FakeHandler):
    await router.dispatch(_wire("unknown-channel", {"x": 1}))
    assert fake.received == []


@pytest.mark.asyncio
async def test_payload_must_be_dict(router: Router, fake: FakeHandler):
    await router.dispatch(_wire("flow-alerts", "not-a-dict"))
    assert fake.received == []


@pytest.mark.asyncio
async def test_handler_exception_does_not_propagate(monkeypatch):
    """A bad handler must not crash the router."""

    class BadHandler:
        name = "flow-alerts"

        async def enqueue(self, payload: dict) -> None:
            raise RuntimeError("boom")

    r = Router({"flow-alerts": BadHandler()})
    # If this raises, the test fails. We just care that it doesn't.
    await r.dispatch(_wire("flow-alerts", {"x": 1}))


class _RaisingHandler:
    """A handler whose ``enqueue`` always raises, as a payload shape change makes it."""

    def __init__(self, name: str) -> None:
        self.name = name

    async def enqueue(self, payload: dict) -> None:
        raise RuntimeError("boom")


@pytest.mark.asyncio
async def test_enqueue_exceptions_send_ten_events_a_window_per_handler(
    captured_exceptions, service_log_records
):
    r = Router({"flow-alerts": _RaisingHandler("flow-alerts")})

    for _ in range(100):
        await r.dispatch(_wire("flow-alerts", {"x": 1}))

    assert len(captured_exceptions.events) == 10
    assert {tuple(kw["tags"].items()) for _, kw in captured_exceptions.events} == {
        (("component", "router"), ("channel", "flow-alerts"))
    }
    # The 90 held back write nothing: no error line beside the sends (the patched
    # capture writes none of its own).
    assert [rec for rec in service_log_records if rec.levelno >= logging.ERROR] == []

    captured_exceptions.advance(CAPTURE_THROTTLE_S)
    await r.dispatch(_wire("flow-alerts", {"x": 1}))

    assert len(captured_exceptions.events) == 11
    assert captured_exceptions.failures_not_sent[-1] == 90


@pytest.mark.asyncio
async def test_two_channels_of_one_handler_share_the_key(captured_exceptions):
    shared = _RaisingHandler("net_flow")
    r = Router({"net_flow:SPY": shared, "net_flow:QQQ": shared})

    for i in range(20):
        await r.dispatch(_wire(("net_flow:SPY", "net_flow:QQQ")[i % 2], {"x": 1}))

    assert len(captured_exceptions.events) == 10
    sent_channels = [kw["tags"]["channel"] for _, kw in captured_exceptions.events]
    assert sent_channels[0] == "net_flow:SPY"  # the channel that raised first
    assert sent_channels == ["net_flow:SPY", "net_flow:QQQ"] * 5


@pytest.mark.asyncio
async def test_two_handlers_each_get_their_own_ten_events_a_window(captured_exceptions):
    r = Router({"a": _RaisingHandler("a"), "b": _RaisingHandler("b")})

    for _ in range(20):
        await r.dispatch(_wire("a", {"x": 1}))
        await r.dispatch(_wire("b", {"x": 1}))

    channels = [kw["tags"]["channel"] for _, kw in captured_exceptions.events]
    assert sorted(channels) == ["a"] * 10 + ["b"] * 10


@pytest.mark.asyncio
async def test_dispatch_accepts_str_and_bytes(router: Router, fake: FakeHandler):
    payload = {"a": 1}
    await router.dispatch(_wire("flow-alerts", payload).decode())
    await router.dispatch(_wire("flow-alerts", payload))
    assert len(fake.received) == 2


@pytest.mark.asyncio
async def test_touch_updates_state_on_real_payload(router: Router, fake: FakeHandler):
    await router.dispatch(_wire("flow-alerts", {"x": 1}))
    assert state.channel("flow-alerts").last_message_ts is not None


@pytest.mark.asyncio
async def test_touch_not_called_for_join_ack(router: Router, fake: FakeHandler):
    """ACK frames shouldn't bump last_message_ts; that's reserved for
    real channel data. Otherwise /healthz would never go stale on a
    channel that's only sending acks."""
    await router.dispatch(_wire("flow-alerts", {"response": {}, "status": "ok"}))
    assert state.channel("flow-alerts").last_message_ts is None


@pytest.mark.asyncio
async def test_a_join_ack_is_a_debug_line_not_an_info_line(
    router: Router, fake: FakeHandler, monkeypatch
):
    """A full connect brings about 250 acks inside one second, and Railway drops log
    lines past 500 a second. Each ack is a debug line, which production does not emit;
    the connector logs one line per shard instead."""
    import router as router_module

    seen: list[tuple[str, str, dict]] = []
    for level in ("debug", "info"):
        monkeypatch.setattr(
            router_module.log,
            level,
            lambda msg, *_a, _level=level, **kw: seen.append((_level, msg, kw["extra"])),
        )

    await router.dispatch(_wire("flow-alerts", {"response": {}, "status": "ok"}))

    assert seen == [("debug", "channel ack received", {"channel": "flow-alerts"})]


@pytest.mark.asyncio
async def test_run_consumes_from_receive_queue(router: Router, fake: FakeHandler):
    """Phase 1 / C2: ``Router.run`` pulls raw frames off the connector
    → router queue and dispatches them. Verifies the new architecture
    (decoupled receive task) wires together end-to-end.
    """
    queue: asyncio.Queue = asyncio.Queue(maxsize=4)
    queue.put_nowait(_wire("flow-alerts", {"x": 1}))
    queue.put_nowait(_wire("flow-alerts", {"x": 2}))

    # Run two iterations of the consume loop. We can't await
    # ``router.run`` directly — it never returns — so step through it
    # by awaiting the queue.get() + dispatch path manually for each
    # known item, matching what ``run`` does in production.
    state.receive_queue_depth = 0
    for _ in range(2):
        raw = await queue.get()
        try:
            await router.dispatch(raw)
        finally:
            queue.task_done()
            state.receive_queue_depth = queue.qsize()

    assert len(fake.received) == 2
    assert fake.received == [{"x": 1}, {"x": 2}]
    assert state.receive_queue_depth == 0


@pytest.mark.asyncio
async def test_run_iterates_until_cancelled(router: Router, fake: FakeHandler):
    """Belt-and-suspenders: actually start ``router.run`` as a task,
    push items, then cancel it. Confirms the full ``run`` coroutine
    (not just inline reproduction) consumes from the receive queue.
    """
    queue: asyncio.Queue = asyncio.Queue(maxsize=4)
    task = asyncio.create_task(router.run(queue))
    try:
        await queue.put(_wire("flow-alerts", {"x": 99}))
        await asyncio.wait_for(queue.join(), timeout=1.0)
        assert fake.received == [{"x": 99}]
        assert state.receive_queue_depth == 0
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


# ----------------------------------------------------------------------
# Bare ``{"error": ...}`` frames (UW answering a join it refused)
# ----------------------------------------------------------------------


class _Clock:
    """Stands in for ``router.time``: the router reads only ``monotonic``.

    Starts at 1000 s, not 0: ``time.monotonic()`` counts from an arbitrary point.
    """

    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now


@pytest.fixture
def clock(monkeypatch) -> _Clock:
    fake_clock = _Clock()
    monkeypatch.setattr(router_module, "time", fake_clock)
    return fake_clock


@pytest.fixture
def sentry(monkeypatch) -> list[dict]:
    """Every ``capture_message`` the router sends: its message plus its keyword arguments."""
    sent: list[dict] = []
    monkeypatch.setattr(
        router_module, "capture_message", lambda msg, **kw: sent.append({"message": msg, **kw})
    )
    return sent


@pytest.fixture
def log_calls(monkeypatch) -> list[dict]:
    """Every ``rate_limited_log.warning`` call the router makes, as its keyword arguments."""
    seen: list[dict] = []
    monkeypatch.setattr(router_module.rate_limited_log, "warning", lambda **kw: seen.append(kw))
    return seen


def _bare_error(text: object) -> bytes:
    return orjson.dumps({"error": text})


@pytest.mark.asyncio
async def test_bare_error_frame_is_reported_not_malformed(
    router: Router, fake: FakeHandler, sentry, log_calls, clock
):
    text = "Channel subscription limit of 50 reached"
    await router.dispatch(_bare_error(text))

    assert fake.received == []
    assert state.channels == {}
    assert [w["kind"] for w in log_calls] == ["uw_error_frame"]
    assert log_calls[0]["scope"] == "router"
    assert log_calls[0]["extra"] == {"error": text}
    assert len(sentry) == 1
    assert sentry[0]["level"] == "error"
    assert sentry[0]["tags"] == {"component": "router"}
    assert sentry[0]["params"] == (text,)  # request-derived text rides in params, not the message
    assert text not in sentry[0]["message"]


@pytest.mark.asyncio
async def test_bare_error_frame_text_is_cut_to_200_characters(
    router: Router, sentry, log_calls, clock
):
    await router.dispatch(_bare_error("x" * 500))

    assert log_calls[0]["extra"] == {"error": "x" * 200}
    assert sentry[0]["params"] == ("x" * 200,)


@pytest.mark.asyncio
async def test_bare_error_frame_with_a_non_string_error_is_reported_by_its_repr(
    router: Router, sentry, log_calls, clock
):
    await router.dispatch(_bare_error({"code": 7}))

    assert sentry[0]["params"] == ("{'code': 7}",)


@pytest.mark.asyncio
async def test_enveloped_error_frame_still_dispatched(sentry, log_calls, clock):
    """``["futures_blocks", {"error": "x"}]`` is the handler's to alert on: the
    router hands it over untouched and sends nothing itself."""
    blocks = FakeHandler("futures_blocks")
    r = Router({"futures_blocks": blocks})

    await r.dispatch(_wire("futures_blocks", {"error": "x"}))

    assert blocks.received == [{"error": "x"}]
    assert sentry == []
    assert log_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "frame",
    [
        b'"just a string"',
        b"42",
        b"null",
        b'{"channel": "flow-alerts", "msg": "x"}',
        b'{"errors": ["x"]}',
    ],
)
async def test_other_non_envelope_frames_are_still_malformed_envelopes(
    router: Router, fake: FakeHandler, sentry, log_calls, clock, frame: bytes
):
    await router.dispatch(frame)

    assert fake.received == []
    assert [w["kind"] for w in log_calls] == ["malformed_envelope"]
    assert sentry == []


@pytest.mark.asyncio
async def test_same_error_text_reported_once_per_hour(router: Router, sentry, log_calls, clock):
    await router.dispatch(_bare_error("denied"))
    clock.now += 3599.0
    await router.dispatch(_bare_error("denied"))
    assert len(sentry) == 1

    clock.now += 1.0  # an hour since the report
    await router.dispatch(_bare_error("denied"))
    assert len(sentry) == 2
    # Every frame is still logged (rate_limited_log throttles that on its own).
    assert [w["kind"] for w in log_calls] == ["uw_error_frame"] * 3


@pytest.mark.asyncio
async def test_error_reports_capped_at_5_per_hour(router: Router, sentry, log_calls, clock):
    """A repeat of a reported text does not use up the budget, and a text the cap
    held back is reported once the window frees (it was never marked reported)."""
    for text in ["dup", "dup", "dup", "e0", "e1", "e2", "e3"]:
        await router.dispatch(_bare_error(text))
    assert [s["params"][0] for s in sentry] == ["dup", "e0", "e1", "e2", "e3"]

    clock.now += 1000.0
    await router.dispatch(_bare_error("e4"))
    await router.dispatch(_bare_error("e5"))
    clock.now += 2599.0  # 3599 s after the first report: the window is still full
    await router.dispatch(_bare_error("e4"))
    assert len(sentry) == 5

    clock.now += 1.0  # the five reports are an hour old: the window is free again
    await router.dispatch(_bare_error("e4"))
    await router.dispatch(_bare_error("e5"))
    assert [s["params"][0] for s in sentry[5:]] == ["e4", "e5"]


@pytest.mark.asyncio
async def test_error_text_cache_is_capped_at_100(router: Router, sentry, clock):
    """Five reports an hour fill the cache slowly: 21 hours of fresh texts."""
    for i in range(105):
        await router.dispatch(_bare_error(f"e-{i}"))
        if i % 5 == 4:
            clock.now += 3601.0

    assert len(sentry) == 105
    assert len(router._error_texts) == 100
    assert "e-0" not in router._error_texts  # the oldest went first
    assert "e-104" in router._error_texts


@pytest.mark.asyncio
async def test_a_text_reported_again_moves_to_the_newest_end_of_the_cache(
    router: Router, sentry, clock
):
    """Otherwise the next new text would evict a text reported a moment ago, and
    the same text could go out twice inside one hour."""
    for i in range(100):
        await router.dispatch(_bare_error(f"e-{i}"))
        if i % 5 == 4:
            clock.now += 3601.0

    await router.dispatch(_bare_error("e-0"))  # an hour on: reported again, newest now
    for i in range(100, 104):
        await router.dispatch(_bare_error(f"e-{i}"))  # four more evict the four oldest

    assert len(sentry) == 105
    assert len(router._error_texts) == 100
    assert "e-0" in router._error_texts
    assert not {f"e-{i}" for i in range(1, 5)} & router._error_texts.keys()


# ----------------------------------------------------------------------
# ``ChannelMetrics.last_data_at``: a monotonic stamp of a channel's latest data frame
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_dispatch_stamps_last_data_at_for_a_data_frame(
    router: Router, fake: FakeHandler, clock
):
    assert state.channel("flow-alerts").last_data_at is None

    await router.dispatch(_wire("flow-alerts", {"x": 1}))
    assert state.channel("flow-alerts").last_data_at == 1000.0

    clock.now += 7.5
    await router.dispatch(_wire("flow-alerts", {"x": 2}))
    assert state.channel("flow-alerts").last_data_at == 1007.5
    assert state.channel("other-channel").last_data_at is None  # one channel's frame, one stamp


@pytest.mark.asyncio
async def test_dispatch_stamps_last_data_at_when_the_handler_raises(clock):
    """The stamp says data arrived on the wire, not that a handler took it: a handler
    that fails on every frame must not read as a silent socket."""

    class BadHandler:
        name = "flow-alerts"

        async def enqueue(self, payload: dict) -> None:
            raise RuntimeError("boom")

    r = Router({"flow-alerts": BadHandler()})
    await r.dispatch(_wire("flow-alerts", {"x": 1}))
    await r.dispatch(_wire("unregistered", {"x": 1}))  # no handler at all

    assert state.channel("flow-alerts").last_data_at == 1000.0
    assert state.channel("unregistered").last_data_at == 1000.0


async def _assert_frame_leaves_last_data_at(router: Router, clock, frame: bytes) -> None:
    """``frame`` stamps nothing on a fresh channel and moves no earlier stamp."""
    await router.dispatch(frame)
    assert state.channel("flow-alerts").last_data_at is None

    await router.dispatch(_wire("flow-alerts", {"x": 1}))
    assert state.channel("flow-alerts").last_data_at == 1000.0
    clock.now += 50.0
    await router.dispatch(frame)
    assert state.channel("flow-alerts").last_data_at == 1000.0


@pytest.mark.asyncio
async def test_dispatch_leaves_last_data_at_for_a_join_ack(router: Router, clock):
    ack = _wire("flow-alerts", {"response": {}, "status": "ok"})
    await _assert_frame_leaves_last_data_at(router, clock, ack)
    assert state.channel("flow-alerts").subscribed is True  # the ack was handled, not dropped


@pytest.mark.asyncio
async def test_dispatch_leaves_last_data_at_for_an_error_payload(
    router: Router, fake: FakeHandler, clock
):
    """An ``{"error": ...}`` payload is not data: a dead channel that answers a re-join
    with one must still read as silent. ``last_message_ts`` keeps counting it, and the
    handler keeps getting it to alert on."""
    error = _wire("flow-alerts", {"error": "channel unavailable"})
    await _assert_frame_leaves_last_data_at(router, clock, error)
    assert state.channel("flow-alerts").last_message_ts is not None
    assert {"error": "channel unavailable"} in fake.received


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "frame",
    [
        pytest.param(b"not-json", id="not-json"),
        pytest.param(orjson.dumps(["flow-alerts"]), id="not-a-2-element-list"),
        pytest.param(_wire("flow-alerts", "not-a-dict"), id="non-dict-payload"),
    ],
)
async def test_dispatch_leaves_last_data_at_for_a_malformed_frame(
    router: Router, clock, frame: bytes
):
    await _assert_frame_leaves_last_data_at(router, clock, frame)
