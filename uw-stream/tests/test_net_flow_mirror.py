"""Tests for the net_flow mirror in NetFlowHandler: dedupe, shadow comparison, mismatch alarm.

With WS_REDUNDANT_NET_FLOW ``shadow`` or ``live``, the net_flow channels of SPX, SPXW,
SPY and QQQ are joined on a second, mirror socket as well. In ``live`` ``enqueue`` drops
the second copy of a tick before the queue. In ``shadow`` the mirror's frames go to
``run_shadow``, which only compares them with the primary's copies. In both, a dedupe log
interval that can be judged and has 1% or more of its keys from one socket only raises a
Sentry event, once until a judged interval is under 1%. Spec:
docs/superpowers/specs/2026-12-29-net-flow-mirror-socket-design.md.

Every value here is made up. The monotonic clock is faked at the module boundary
(``mirror_dedupe.monotonic``) and the wall clock at ``net_flow.datetime``.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import orjson
import pytest

import memory_stats
import mirror_dedupe
import socket_stats
from config import Settings
from handlers import net_flow
from handlers.net_flow import NetFlowHandler
from mirror_dedupe import MirrorInterval
from state import state

# The four mirrored tickers, IWM (never mirrored), and a trade channel so that there is a
# trade mirror shard for the four to fold onto.
_CHANNELS = "net_flow:QQQ,net_flow:SPX,net_flow:SPXW,net_flow:SPY,net_flow:IWM,option_trades:SPY"

# 2026-05-12 17:05:00Z, a tick time well in the past.
_MS = 1_778_605_500_000

# Tuesday 2026-05-12, 13:00 ET, and that session's open and close.
_SESSION_NOW = datetime(2026, 5, 12, 17, 0, tzinfo=UTC)
_OPEN = datetime(2026, 5, 12, 13, 30, tzinfo=UTC)
_CLOSE = datetime(2026, 5, 12, 20, 0, tzinfo=UTC)

_MISMATCH = "uw-stream net_flow copies do not match"
_TAGS = {"component": "stuck_sockets", "alert": "net_flow_mirror_mismatch"}
_LIVE_LINE = "net_flow redundant-socket dedupe"
_SHADOW_LINE = "net_flow mirror shadow"


class _Clock:
    """The dedupe's monotonic clock. Starts away from zero."""

    START = 1_000.0

    def __init__(self) -> None:
        self.now = self.START

    def __call__(self) -> float:
        return self.now


class _Wall:
    """The handler module's ``datetime``: ``now`` returns ``utc``, which a test moves."""

    def __init__(self) -> None:
        self.utc = _SESSION_NOW

    def now(self, _tz=None) -> datetime:
        return self.utc


@pytest.fixture(autouse=True)
def _isolated(monkeypatch):
    """No counters, connections, channel stamps or socket stats left by another test."""
    monkeypatch.setattr(state, "handlers", {})
    monkeypatch.setattr(state, "connections", {})
    monkeypatch.setattr(state, "channels", {})
    monkeypatch.setattr(state, "receive_queue_drops", 0)
    monkeypatch.setattr(socket_stats, "_registry", {})


@pytest.fixture(autouse=True)
def clock(monkeypatch) -> _Clock:
    fake = _Clock()
    monkeypatch.setattr(mirror_dedupe, "monotonic", fake)
    return fake


@pytest.fixture(autouse=True)
def wall(monkeypatch) -> _Wall:
    """Regular hours until a test moves it."""
    fake = _Wall()
    monkeypatch.setattr(net_flow, "datetime", fake)
    return fake


@pytest.fixture(autouse=True)
def events(monkeypatch) -> MagicMock:
    """Every Sentry event the handler sends."""
    mock = MagicMock()
    monkeypatch.setattr(net_flow, "capture_message", mock)
    return mock


@pytest.fixture
def logged(monkeypatch) -> MagicMock:
    """The handler module's ``rate_limited_log``, so no test shares another's windows."""
    mock = MagicMock()
    monkeypatch.setattr(net_flow, "rate_limited_log", mock)
    return mock


@pytest.fixture
def info_logs(monkeypatch) -> list[tuple[str, dict]]:
    """Capture ``log.info``: the project logger sets ``propagate=False``."""
    captured: list[tuple[str, dict]] = []

    def _info(msg, *args, **kwargs):
        captured.append((msg, kwargs.get("extra", {})))

    monkeypatch.setattr(mirror_dedupe.log, "info", _info)
    return captured


def _handler(monkeypatch, mode: str, channels: str = _CHANNELS) -> NetFlowHandler:
    settings = Settings(
        database_url="postgresql://test",
        uw_api_key="test",
        ws_channels=channels,
        ws_redundant_net_flow=mode,
    )
    monkeypatch.setattr(net_flow, "settings", settings)
    return NetFlowHandler()


def _shards() -> dict[str, str]:
    """The connector names of the two shards that hold a mirrored channel."""
    primary, mirror = net_flow.settings.net_flow_mirror_shards
    return {"primary": socket_stats.shard_name(primary), "mirror": socket_stats.shard_name(mirror)}


def _connect() -> None:
    """Both shards up, on sessions that began before any key."""
    for name in _shards().values():
        state.set_connection(name, True)
        socket_stats.get(name).session_start(0.0)


def _tick(i: int = 0, ticker: object = "SPY", **changes) -> dict:
    """A made-up payload. ``i`` moves its millisecond, so each ``i`` is its own key."""
    payload = {
        "ticker": ticker,
        "net_call_prem": "1716.00",
        "net_call_vol": 6,
        "net_put_prem": "1990.00",
        "net_put_vol": 17,
        "time": _MS + i,
    }
    payload.update(changes)
    return payload


def _frame(payload: object, channel: str = "net_flow:SPY") -> str:
    return orjson.dumps([channel, payload]).decode()


def _queued(handler: NetFlowHandler) -> list[dict]:
    return list(handler.queue._queue)  # type: ignore[attr-defined]


def _keys_held() -> int:
    return memory_stats.read_gauges()["net_flow.dedupe_keys"]


async def _mirror_frames(handler: NetFlowHandler, *frames: str) -> None:
    """Run ``run_shadow`` over ``frames``, check it is still running, and cancel it."""
    queue: asyncio.Queue = asyncio.Queue()
    task = asyncio.create_task(handler.run_shadow(queue))
    for frame in frames:
        queue.put_nowait(frame)
    await asyncio.wait_for(queue.join(), 1)
    assert not task.done()
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task


async def _feed(
    handler: NetFlowHandler,
    *,
    matched: int = 0,
    primary_only: int = 0,
    mirror_only: int = 0,
    start: int = 0,
) -> None:
    """Give the handler ``matched`` ticks from both sockets and the rest from one.

    In ``live`` both sockets' copies reach ``enqueue``; in ``shadow`` the mirror's is a
    frame for ``run_shadow``.
    """
    ticks = [_tick(start + i) for i in range(matched + primary_only + mirror_only)]
    primary = ticks[: matched + primary_only]
    mirror = ticks[:matched] + ticks[matched + primary_only :]
    for tick in primary:
        await handler.enqueue(tick)
    if net_flow.settings.net_flow_mirror_mode == "shadow":
        await _mirror_frames(handler, *(_frame(tick) for tick in mirror))
    else:
        for tick in mirror:
            await handler.enqueue(copy.deepcopy(tick))


async def _close_interval(handler: NetFlowHandler, clock: _Clock) -> None:
    """301 s on, one more tick retires every key fed so far and writes the interval's line.

    It comes from both sockets, so the interval it starts gains one matched key, not a single.
    """
    clock.now += 301
    await _feed(handler, matched=1, start=10_000)


# ----------------------------------------------------------------------
# enqueue: the key, and what it drops.
# ----------------------------------------------------------------------


async def test_live_drops_the_second_copy_of_a_mirrored_tick(monkeypatch):
    handler = _handler(monkeypatch, "live")

    await handler.enqueue(_tick())
    await handler.enqueue(_tick())

    assert len(_queued(handler)) == 1
    assert state.handler("net_flow").dupes_dropped == 1


@pytest.mark.parametrize(
    ("field", "other"),
    [
        ("net_call_prem", "1716.01"),
        ("net_call_vol", 7),
        ("net_put_prem", "1990.01"),
        ("net_put_vol", 18),
    ],
)
async def test_live_keeps_two_ticks_that_differ_in_one_amount(monkeypatch, field, other):
    handler = _handler(monkeypatch, "live")

    await handler.enqueue(_tick())
    await handler.enqueue(_tick(**{field: other}))

    assert len(_queued(handler)) == 2
    assert state.handler("net_flow").dupes_dropped == 0


async def test_live_keeps_the_same_numbers_of_two_tickers(monkeypatch):
    handler = _handler(monkeypatch, "live")

    await handler.enqueue(_tick(ticker="SPY"))
    await handler.enqueue(_tick(ticker="QQQ"))

    assert len(_queued(handler)) == 2


async def test_key_takes_the_time_transform_stores(monkeypatch):
    # `time` is unusable here, so `_transform` stamps the row from `tape_time`.
    handler = _handler(monkeypatch, "live")

    await handler.enqueue(_tick(time="not a time", tape_time=_MS))
    await handler.enqueue(_tick(time="not a time", tape_time=_MS))
    assert len(_queued(handler)) == 1

    await handler.enqueue(_tick(time="not a time", tape_time=_MS + 1))
    assert len(_queued(handler)) == 2


async def test_unmirrored_ticker_is_never_keyed(monkeypatch):
    handler = _handler(monkeypatch, "live")

    await handler.enqueue(_tick(ticker="IWM"))
    await handler.enqueue(_tick(ticker="IWM"))

    assert len(_queued(handler)) == 2
    assert _keys_held() == 0


async def _assert_passes_unkeyed(handler: NetFlowHandler, payload: dict) -> None:
    """Both copies reach the queue, neither is keyed, and ``_transform`` rejects them."""
    await handler.enqueue(payload)
    await handler.enqueue(copy.deepcopy(payload))

    assert _queued(handler) == [payload, payload]
    assert _keys_held() == 0
    assert handler._transform(payload) is None


@pytest.mark.parametrize("stamp", [None, "not a time", 0])
async def test_tick_without_a_usable_time_is_not_keyed(monkeypatch, logged, stamp):
    await _assert_passes_unkeyed(_handler(monkeypatch, "live"), _tick(time=stamp))


@pytest.mark.parametrize("bad", [["1"], {"v": 1}])
@pytest.mark.parametrize("field", ["net_call_prem", "net_call_vol", "net_put_prem", "net_put_vol"])
async def test_tick_with_an_unhashable_amount_is_not_keyed(monkeypatch, logged, field, bad):
    await _assert_passes_unkeyed(_handler(monkeypatch, "live"), _tick(**{field: bad}))


@pytest.mark.parametrize("ticker", [["SPY"], {"s": "SPY"}])
async def test_tick_with_a_list_ticker_is_not_keyed(monkeypatch, logged, ticker):
    await _assert_passes_unkeyed(_handler(monkeypatch, "live"), _tick(ticker=ticker))


@pytest.mark.parametrize(
    ("mode", "channels"),
    [
        ("off", _CHANNELS),
        # On, but with no trade mirror shard to fold onto: nothing is joined twice.
        ("live", "net_flow:SPY"),
    ],
)
async def test_off_keys_nothing(monkeypatch, clock, info_logs, mode, channels):
    handler = _handler(monkeypatch, mode, channels)

    await handler.enqueue(_tick())
    await handler.enqueue(_tick())
    clock.now += 301
    await handler.enqueue(_tick())

    assert len(_queued(handler)) == 3
    assert state.handler("net_flow").dupes_dropped == 0
    assert "net_flow.dedupe_keys" not in memory_stats.read_gauges()
    assert info_logs == []


async def test_shadow_writes_every_primary_copy(monkeypatch, clock, info_logs):
    handler = _handler(monkeypatch, "shadow")

    await handler.enqueue(_tick())
    await handler.enqueue(_tick())

    assert len(_queued(handler)) == 2
    assert state.handler("net_flow").dupes_dropped == 0

    await _close_interval(handler, clock)
    line = info_logs[0][1]
    assert (line["retired_interval"], line["primary_only_interval"]) == (1, 1)


async def test_dedupe_keys_gauge_reads_the_keys_held(monkeypatch):
    handler = _handler(monkeypatch, "live")

    await handler.enqueue(_tick(0))
    await handler.enqueue(_tick(0))
    await handler.enqueue(_tick(1))

    assert _keys_held() == 2


async def test_raising_interval_callback_still_queues_the_tick(monkeypatch, clock, events):
    failures = MagicMock()
    monkeypatch.setattr(mirror_dedupe, "rate_limited_log", failures)
    handler = _handler(monkeypatch, "live")
    _connect()
    events.side_effect = RuntimeError("made-up Sentry failure")
    await _feed(handler, primary_only=20)
    before = len(_queued(handler))

    clock.now += 301
    await handler.enqueue(_tick(500))

    assert len(_queued(handler)) == before + 1
    assert failures.warning.call_args.kwargs["kind"] == "interval_callback_failed"

    # The event never went out, so the next bad interval sends it.
    await _feed(handler, primary_only=20, start=600)
    await _close_interval(handler, clock)
    assert events.call_count == 2


# ----------------------------------------------------------------------
# run_shadow: the mirror's frames are compared, never written.
# ----------------------------------------------------------------------


async def test_run_shadow_compares_without_writing(monkeypatch, clock, info_logs):
    handler = _handler(monkeypatch, "shadow")

    await _mirror_frames(handler, _frame(_tick()))

    assert _queued(handler) == []
    assert _keys_held() == 1

    await _close_interval(handler, clock)
    line = info_logs[0][1]
    assert (line["mirror_only_interval"], line["primary_only_interval"]) == (1, 0)


async def test_run_shadow_matches_the_primary_copy(monkeypatch, clock, info_logs):
    handler = _handler(monkeypatch, "shadow")

    await handler.enqueue(_tick())
    await _mirror_frames(handler, _frame(_tick()))
    await _close_interval(handler, clock)

    line = info_logs[0][1]
    assert (line["matched_interval"], line["retired_interval"]) == (1, 1)


@pytest.mark.parametrize("before", [False, True])
async def test_run_shadow_counts_join_acks_and_sets_no_flag(
    monkeypatch, clock, info_logs, logged, before
):
    handler = _handler(monkeypatch, "shadow")
    channel = state.channel("net_flow:SPY")
    channel.subscribed = before

    await _mirror_frames(handler, _frame({"response": {}, "status": "ok"}))

    assert (channel.subscribed, channel.subscribed_at) == (before, None)
    assert _keys_held() == 0
    logged.warning.assert_not_called()

    await _close_interval(handler, clock)
    await _close_interval(handler, clock)
    assert [extra["mirror_acks_interval"] for _, extra in info_logs] == [1, 0]


async def test_run_shadow_logs_an_error_frame_and_writes_nothing(monkeypatch, logged):
    handler = _handler(monkeypatch, "shadow")

    await _mirror_frames(handler, _frame({"error": "made-up refusal"}))

    assert _queued(handler) == []
    assert _keys_held() == 0
    logged.warning.assert_called_once()
    warning = logged.warning.call_args.kwargs
    assert (warning["scope"], warning["kind"]) == ("net_flow", "mirror_error_frame")
    assert "made-up refusal" in warning["extra"]["sample"]


@pytest.mark.parametrize(
    ("bad", "kind"),
    [
        ("not json", "mirror_frame_failed"),  # raises while it is parsed
        ('{"ticker": "SPY", "time": 1}', "mirror_bad_frame"),
        ('["net_flow:SPY"]', "mirror_bad_frame"),
        ('["net_flow:SPY", 5]', "mirror_bad_frame"),
        (_frame(_tick(net_call_prem=["1"])), "mirror_unkeyed_frame"),
        (_frame(_tick(ticker=["SPY"])), "mirror_unkeyed_frame"),
        (_frame(_tick(ticker="IWM"), "net_flow:IWM"), "mirror_unkeyed_frame"),
    ],
)
async def test_run_shadow_skips_a_malformed_frame_and_carries_on(monkeypatch, logged, bad, kind):
    handler = _handler(monkeypatch, "shadow")

    await _mirror_frames(handler, bad, _frame(_tick()))

    logged.warning.assert_called_once()
    assert logged.warning.call_args.kwargs["kind"] == kind
    assert _keys_held() == 1  # the good frame after it was still compared
    assert _queued(handler) == []


# ----------------------------------------------------------------------
# The copy-mismatch alarm.
# ----------------------------------------------------------------------


@pytest.mark.parametrize(
    ("mode", "feed", "message", "context"),
    [
        (
            "live",
            {"matched": 99, "primary_only": 1},
            _MISMATCH,
            {"retired": 100, "matched": 99, "singles": 1, "dupes_dropped": 99},
        ),
        (
            "shadow",
            {"matched": 198, "primary_only": 1, "mirror_only": 1},
            _MISMATCH + " (shadow)",
            {
                "retired": 200,
                "matched": 198,
                "singles": 2,
                "dupes_dropped": 0,
                "primary_only": 1,
                "mirror_only": 1,
            },
        ),
    ],
)
async def test_alarm_fires_at_one_percent_singles(
    monkeypatch, clock, events, mode, feed, message, context
):
    handler = _handler(monkeypatch, mode)
    _connect()

    await _feed(handler, **feed)
    events.assert_not_called()
    await _close_interval(handler, clock)

    events.assert_called_once_with(message, level="error", tags=_TAGS, context=context)


async def test_alarm_stays_quiet_under_one_percent(monkeypatch, clock, events, info_logs):
    handler = _handler(monkeypatch, "live")
    _connect()

    await _feed(handler, matched=100, primary_only=1)
    await _close_interval(handler, clock)

    events.assert_not_called()
    assert info_logs[0][1]["judged"] is True


@pytest.mark.parametrize(("keys", "judged"), [(19, False), (20, True)])
async def test_alarm_needs_twenty_retired_keys(monkeypatch, clock, events, info_logs, keys, judged):
    handler = _handler(monkeypatch, "live")
    _connect()

    await _feed(handler, primary_only=keys)
    await _close_interval(handler, clock)

    assert events.called is judged
    assert info_logs[0][1]["judged"] is judged


@pytest.mark.parametrize("shard", ["primary", "mirror"])
@pytest.mark.parametrize(
    "fault",
    [
        "session_began_as_the_key_span_did",
        # Rotation is lazy, so a key can retire well over 120 s after it was seen.
        "reconnected_200s_before_the_end",
        "down_at_the_end",
        "never_connected",
    ],
)
async def test_alarm_needs_both_shards_up_for_the_whole_key_span(
    monkeypatch, clock, events, info_logs, shard, fault
):
    handler = _handler(monkeypatch, "shadow")
    _connect()
    name = _shards()[shard]
    if fault == "never_connected":
        socket_stats.get(name).session_started_at = None

    await _feed(handler, primary_only=20)
    if fault == "session_began_as_the_key_span_did":
        socket_stats.get(name).session_start(_Clock.START)
    elif fault == "reconnected_200s_before_the_end":
        socket_stats.get(name).session_start(_Clock.START + 100)
    elif fault == "down_at_the_end":
        state.set_connection(name, False)
    await _close_interval(handler, clock)

    events.assert_not_called()
    assert info_logs[0][1]["judged"] is False


def _drop(counter: str) -> None:
    """One frame dropped for load, on the shared receive queue or the comparison's."""
    if counter == "receive_queue_drops":
        state.receive_queue_drops += 1
    else:
        state.handler("net_flow").mirror_frames_dropped += 1


@pytest.mark.parametrize("reader", ["enqueue", "mirror_frame"])
@pytest.mark.parametrize("counter", ["receive_queue_drops", "mirror_frames_dropped"])
async def test_alarm_skips_only_the_intervals_a_drop_touched(
    monkeypatch, clock, events, counter, reader
):
    handler = _handler(monkeypatch, "shadow")
    _connect()
    await _feed(handler, primary_only=20)

    clock.now += 5
    _drop(counter)
    # Whoever reads the counter next stamps the drop's time.
    if reader == "enqueue":
        await handler.enqueue(_tick(500))
    else:
        await _mirror_frames(handler, _frame(_tick(500)))
    await _close_interval(handler, clock)
    events.assert_not_called()

    await _feed(handler, primary_only=20, start=600)
    await _close_interval(handler, clock)
    events.assert_called_once()


@pytest.mark.parametrize("counter", ["receive_queue_drops", "mirror_frames_dropped"])
async def test_interval_callback_reads_the_drops_itself(monkeypatch, counter):
    handler = _handler(monkeypatch, "shadow")
    _connect()
    interval = MirrorInterval(
        started_at=_Clock.START - 300,
        ended_at=_Clock.START + 300,
        # The drop is first read at this instant, which counts as "since" it.
        keys_since=_Clock.START,
        retired=20,
        singles=0,
        matched=20,
        primary_only=0,
        mirror_only=0,
        dupes_dropped=0,
    )
    assert handler._on_mirror_interval(interval)["judged"] is True

    _drop(counter)

    assert handler._on_mirror_interval(interval)["judged"] is False


@pytest.mark.parametrize(
    ("now", "judged"),
    [
        # The key span is the 301 s before "now".
        (_OPEN + timedelta(seconds=301), True),
        (_OPEN + timedelta(seconds=300), False),
        (_CLOSE, True),
        (_CLOSE + timedelta(seconds=1), False),
        (datetime(2026, 5, 16, 17, 0, tzinfo=UTC), False),  # a Saturday
        (datetime(2026, 12, 25, 17, 0, tzinfo=UTC), False),  # a holiday
    ],
)
async def test_alarm_judges_only_a_key_span_inside_the_session(
    monkeypatch, clock, wall, events, now, judged
):
    handler = _handler(monkeypatch, "live")
    _connect()
    await _feed(handler, primary_only=20)
    wall.utc = now

    await _close_interval(handler, clock)

    assert events.called is judged


async def test_alarm_fires_once_until_a_judged_interval_is_under_one_percent(
    monkeypatch, clock, events
):
    handler = _handler(monkeypatch, "live")
    _connect()
    mirror = _shards()["mirror"]
    sent = []

    for singles, up in [
        (5, True),  # fires
        (5, True),  # already sent
        (0, False),  # clean, but not judged: re-arms nothing
        (5, True),
        (0, True),  # a judged interval under 1% re-arms
        (5, True),  # fires again
    ]:
        state.set_connection(mirror, up)
        await _feed(handler, matched=40, primary_only=singles)
        await _close_interval(handler, clock)
        sent.append(events.call_count)

    assert sent == [1, 1, 1, 1, 1, 2]


@pytest.mark.parametrize(
    ("mode", "message", "fields"),
    [
        (
            "live",
            _LIVE_LINE,
            {"dupes_dropped": 20, "dupes_dropped_interval": 20},
        ),
        (
            "shadow",
            _SHADOW_LINE,
            {
                "dupes_dropped": 0,
                "dupes_dropped_interval": 0,
                "primary_only_interval": 2,
                "mirror_only_interval": 1,
                "shadow_frames_dropped_interval": 2,
                "mirror_acks_interval": 1,
            },
        ),
    ],
)
async def test_interval_line_carries_the_mirror_fields(
    monkeypatch, clock, info_logs, mode, message, fields
):
    handler = _handler(monkeypatch, mode)
    _connect()
    await _feed(handler, matched=20, primary_only=2, mirror_only=1)
    state.receive_queue_drops += 3
    state.handler("net_flow").mirror_frames_dropped += 2
    if mode == "shadow":
        await _mirror_frames(handler, _frame({"response": {}, "status": "ok"}))

    await _close_interval(handler, clock)
    await _close_interval(handler, clock)

    first_message, first = info_logs[0]
    assert first_message == message
    assert first == {
        "handler": "net_flow",
        "single_copy": 3,
        "single_copy_interval": 3,
        "judged": False,  # the drops
        "retired_interval": 23,
        "matched_interval": 20,
        "receive_queue_drops_interval": 3,
        **fields,
    }
    second = info_logs[1][1]
    assert second["receive_queue_drops_interval"] == 0
    assert second["retired_interval"] == 1
    if mode == "shadow":
        assert second["shadow_frames_dropped_interval"] == 0
        assert second["mirror_acks_interval"] == 0
