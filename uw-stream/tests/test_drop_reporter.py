"""Tests for the 60 s drop reporter: backpressure drops, lost rows and the stamp alarm.

The handler queues and the receive queue count every payload they evict, but
those counters were only visible on /metrics, so a stalled Neon could shed
rows for hours with nothing in Sentry. ``run_drop_reporter`` sends the drops
since its last report, once per queue per interval. The same pass also sends the
stamp alarm, one email per handler per ET day once its ``bad_stamps`` reach the
threshold; its tests (the last section) script the ET date with the ``clock``
fixture, which replaces ``drop_reporter.datetime``.

The loop is ``while True: await asyncio.sleep(...)``. Each test replaces
asyncio.sleep with a scripted stand-in (the pattern in
test_subscription_watchdog.py): call N runs ``steps[N]`` to change the drop
counters before the reporter's Nth check, and the call after the last step
raises CancelledError to end the loop.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import pytest

import drop_reporter
from drop_reporter import _REPORT_INTERVAL_S, BAD_STAMP_ALARM_MIN, run_drop_reporter
from state import State

_ET = ZoneInfo("America/New_York")


class _CaptureSpy:
    """Records each capture_message call."""

    def __init__(self) -> None:
        self.calls: list[tuple[tuple, dict]] = []

    def __call__(self, *args, **kwargs) -> None:
        self.calls.append((args, kwargs))


def _run_script(
    monkeypatch,
    steps: list[Callable[[State], None]],
    capture: _CaptureSpy | None,
    *,
    at_cancel: Callable[[State], None] | None = None,
):
    """Wire a fresh State + capture spy into the reporter, script its sleeps.

    ``at_cancel`` changes the counters just before the final sleep raises
    CancelledError, i.e. after the last check and before shutdown cancels the
    task. Returns (state, sleeps) so callers can assert on the sleep cadence.
    """
    fresh = State()
    sleeps: list[float] = []

    async def _scripted_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        i = len(sleeps) - 1
        if i >= len(steps):
            if at_cancel is not None:
                at_cancel(fresh)
            raise asyncio.CancelledError()
        steps[i](fresh)

    monkeypatch.setattr(drop_reporter.asyncio, "sleep", _scripted_sleep)
    monkeypatch.setattr(drop_reporter, "state", fresh)
    if capture is not None:
        monkeypatch.setattr(drop_reporter, "capture_message", capture)
    return fresh, sleeps


def _drops(handler: str, n: int) -> Callable[[State], None]:
    def _apply(s: State) -> None:
        s.handler(handler).drop_count += n

    return _apply


def _receive_drops(n: int) -> Callable[[State], None]:
    def _apply(s: State) -> None:
        s.receive_queue_drops += n

    return _apply


def _nothing(_s: State) -> None:
    return None


def _handler_events(capture: _CaptureSpy) -> list[dict]:
    return [kw for _a, kw in capture.calls if kw["tags"].get("queue") == "handler"]


def _receive_events(capture: _CaptureSpy) -> list[dict]:
    return [kw for _a, kw in capture.calls if kw["tags"].get("queue") == "receive"]


async def test_emits_once_per_delta_per_handler(monkeypatch):
    capture = _CaptureSpy()
    _run_script(
        monkeypatch,
        [_drops("option_trades", 5), _drops("option_trades", 3), _nothing],
        capture,
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _handler_events(capture)
    # Two checks saw new drops (5, then 3), the third saw none.
    assert [e["context"]["dropped"] for e in events] == [5, 3]
    assert [e["context"]["drop_total"] for e in events] == [5, 8]
    for e in events:
        assert e["level"] == "warning"
        assert e["tags"]["component"] == "backpressure"
        assert e["tags"]["handler"] == "option_trades"
        assert e["context"]["interval_s"] == _REPORT_INTERVAL_S


async def test_one_event_per_handler_with_new_drops(monkeypatch):
    capture = _CaptureSpy()

    def _mixed(s: State) -> None:
        s.handler("option_trades").drop_count += 2
        s.handler("net_flow").drop_count += 7
        s.handler("flow-alerts")  # registered, zero drops: no event

    _run_script(monkeypatch, [_mixed], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    by_handler = {e["tags"]["handler"]: e["context"]["dropped"] for e in _handler_events(capture)}
    assert by_handler == {"option_trades": 2, "net_flow": 7}


async def test_silent_without_new_drops(monkeypatch):
    capture = _CaptureSpy()

    def _registered_only(s: State) -> None:
        s.handler("option_trades")
        s.handler("net_flow")

    _run_script(monkeypatch, [_registered_only, _nothing, _nothing], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert capture.calls == []


async def test_old_drops_are_not_re_reported(monkeypatch):
    # Drops that were already reported stay in the cumulative counter, but a
    # later quiet interval must not send them again.
    capture = _CaptureSpy()
    _run_script(monkeypatch, [_drops("net_flow", 4), _nothing, _nothing], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert len(capture.calls) == 1


async def test_includes_receive_queue_drops(monkeypatch):
    capture = _CaptureSpy()
    _run_script(monkeypatch, [_receive_drops(11), _receive_drops(4), _nothing], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _receive_events(capture)
    assert [e["context"]["dropped"] for e in events] == [11, 4]
    assert [e["context"]["drop_total"] for e in events] == [11, 15]
    for e in events:
        assert e["level"] == "warning"
        assert e["tags"]["component"] == "backpressure"
        assert "handler" not in e["tags"]
    assert _handler_events(capture) == []


async def test_a_failing_sentry_forward_does_not_stop_the_reporter(monkeypatch):
    # The reporter has no handler of its own around capture_message because
    # capture_message never raises: sentry_setup catches an SDK failure and
    # logs it. This runs the real capture_message with the SDK raising.
    import sentry_sdk

    import sentry_setup

    forwarded: list[str] = []

    def _sdk_down(message, **_kwargs):
        forwarded.append(message)
        raise RuntimeError("sentry transport down")

    monkeypatch.setattr(sentry_setup, "_sentry_enabled", True)
    monkeypatch.setattr(sentry_sdk, "capture_message", _sdk_down)
    _, sleeps = _run_script(
        monkeypatch, [_drops("option_trades", 5), _drops("option_trades", 2)], capture=None
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    # Both intervals were attempted: the first failure did not end the loop.
    assert len(forwarded) == 2
    assert len(sleeps) == 3


async def test_cancel_reports_the_drops_since_the_last_check(monkeypatch):
    # Shutdown cancels the reporter after the handlers drain. Whatever dropped or
    # was lost since the last 60 s check is what a deploy causes, so the cancel
    # runs one more pass before the task exits.
    capture = _CaptureSpy()

    def _last_minute(s: State) -> None:
        s.handler("option_trades").drop_count += 2
        s.handler("net_flow").lost_rows += 500
        s.receive_queue_drops += 7

    _run_script(monkeypatch, [_drops("option_trades", 5)], capture, at_cancel=_last_minute)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    contexts = [
        (e["tags"]["handler"], e["context"]["dropped"], e["context"]["lost_rows"])
        for e in _handler_events(capture)
    ]
    # option_trades: 5 at the check, then only the 2 since. net_flow: its lost rows.
    assert contexts == [("option_trades", 5, 0), ("option_trades", 2, 0), ("net_flow", 0, 500)]
    assert [e["context"]["drop_total"] for e in _receive_events(capture)] == [7]


async def test_cancelling_the_running_task_reports_before_it_exits(monkeypatch):
    # The real cancel path: a task parked in its 60 s sleep, cancelled by shutdown.
    capture = _CaptureSpy()
    fresh = State()
    monkeypatch.setattr(drop_reporter, "state", fresh)
    monkeypatch.setattr(drop_reporter, "capture_message", capture)

    task = asyncio.create_task(run_drop_reporter())
    await asyncio.sleep(0)  # let it reach its first sleep
    fresh.handler("net_flow").drop_count += 4
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task

    assert task.cancelled()
    assert [e["context"]["dropped"] for e in _handler_events(capture)] == [4]


async def test_sleeps_the_report_interval(monkeypatch):
    capture = _CaptureSpy()
    _, sleeps = _run_script(monkeypatch, [_nothing, _nothing], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert _REPORT_INTERVAL_S == 60.0
    assert sleeps == [_REPORT_INTERVAL_S] * 3


# --- lost rows (P1): rows whose flush failed after the db retries ------------


def _lost(handler: str, n: int) -> Callable[[State], None]:
    def _apply(s: State) -> None:
        s.handler(handler).lost_rows += n

    return _apply


async def test_reports_lost_rows_deltas(monkeypatch):
    capture = _CaptureSpy()
    _run_script(
        monkeypatch, [_lost("option_trades", 500), _lost("option_trades", 250), _nothing], capture
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _handler_events(capture)
    assert [e["context"]["lost_rows"] for e in events] == [500, 250]
    assert [e["context"]["lost_rows_total"] for e in events] == [500, 750]
    assert [e["context"]["dropped"] for e in events] == [0, 0]
    assert all(e["tags"]["handler"] == "option_trades" for e in events)


async def test_drops_and_lost_rows_in_one_interval_send_one_event(monkeypatch):
    capture = _CaptureSpy()

    def _both(s: State) -> None:
        s.handler("net_flow").drop_count += 3
        s.handler("net_flow").lost_rows += 500

    _run_script(monkeypatch, [_both], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _handler_events(capture)
    assert len(events) == 1
    ctx = events[0]["context"]
    assert (ctx["dropped"], ctx["lost_rows"]) == (3, 500)


# --- rejected timestamps: one email per handler per ET day ---------------------
#
# ``bad_stamps`` is cumulative from process start. The reporter keeps, per handler,
# the ET day it is counting and the total when that day began (0 for the boot day),
# and alarms once the day's count reaches BAD_STAMP_ALARM_MIN. Each pass checks the
# record's day first and only then rolls to a new ET day, so a burst just before
# midnight still counts toward the day it happened in. A test script's steps run
# before the pass of the same index, so a step that moves the clock sets the date
# the next pass reads. The clock fixture replaces ``drop_reporter.datetime``, as
# test_rollups.py replaces ``rollups.datetime``.


class _Clock:
    """The instant ``drop_reporter.datetime.now`` reads; a script step moves it."""

    def __init__(self, at: datetime) -> None:
        self.now = at.astimezone(UTC)


def _et(day: int, hour: int, minute: int = 0) -> datetime:
    """A December 2026 Eastern wall-clock time."""
    return datetime(2026, 12, day, hour, minute, tzinfo=_ET)


@pytest.fixture
def clock(monkeypatch) -> _Clock:
    """A frozen clock at noon ET on Monday 2026-12-14, in place of ``datetime`` in the reporter."""
    frozen = _Clock(_et(14, 12))

    class _FakeDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return frozen.now if tz is None else frozen.now.astimezone(tz)

    monkeypatch.setattr(drop_reporter, "datetime", _FakeDatetime)
    return frozen


def _rejects(handler: str, n: int) -> Callable[[State], None]:
    def _apply(s: State) -> None:
        s.handler(handler).bad_stamps += n

    return _apply


def _clock_to(clock: _Clock, at: datetime) -> Callable[[State], None]:
    def _apply(_s: State) -> None:
        clock.now = at.astimezone(UTC)

    return _apply


def _steps(*steps: Callable[[State], None]) -> Callable[[State], None]:
    """One script step that runs several, in order."""

    def _apply(s: State) -> None:
        for step in steps:
            step(s)

    return _apply


def _stamp_events(capture: _CaptureSpy) -> list[tuple[str, dict]]:
    """Every stamp alarm as (message, keyword arguments)."""
    return [
        (args[0], kw) for args, kw in capture.calls if kw["tags"].get("component") == "stamp_guard"
    ]


def test_the_alarm_threshold_is_ten_rows_a_day():
    assert BAD_STAMP_ALARM_MIN == 10


async def test_rejections_before_the_first_pass_count_toward_the_boot_day(monkeypatch, clock):
    # The counters start at 0 with the process, so the boot baseline is 0: the 10
    # rejected before the first pass alarm at that pass, not a pass later, and all
    # 10 are both the day's count and what came in since the (nonexistent) last pass.
    capture = _CaptureSpy()
    after_first_pass: list[list[tuple[str, dict]]] = []
    _run_script(
        monkeypatch,
        [
            _rejects("net_flow", 10),
            lambda _s: after_first_pass.append(list(_stamp_events(capture))),
        ],
        capture,
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert len(after_first_pass) == 1
    assert [e[1]["context"] for e in after_first_pass[0]] == [
        {
            "day": "2026-12-14",
            "rejected_that_day": 10,
            "rejected_since_last_pass": 10,
            "rejected_total": 10,
        }
    ]
    assert len(_stamp_events(capture)) == 1


async def test_ten_new_bad_stamps_send_one_event_with_the_agreed_shape(monkeypatch, clock):
    capture = _CaptureSpy()
    _run_script(
        monkeypatch, [_rejects("option_trades", 3), _rejects("option_trades", 7), _nothing], capture
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _stamp_events(capture)
    assert len(events) == 1
    message, kwargs = events[0]
    assert message == "uw-stream option_trades rejected timestamps"
    # Exact equality: no ``params`` (the handler name has to stay in the message so
    # each handler is its own Sentry issue), and nothing else rides along.
    assert kwargs == {
        "level": "warning",
        "tags": {"component": "stamp_guard", "handler": "option_trades"},
        "context": {
            "day": "2026-12-14",
            "rejected_that_day": 10,
            "rejected_since_last_pass": 7,
            "rejected_total": 10,
        },
    }


async def test_nine_bad_stamps_send_nothing(monkeypatch, clock):
    capture = _CaptureSpy()
    _run_script(monkeypatch, [_rejects("net_flow", 9), _nothing, _nothing], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert capture.calls == []


async def test_nine_then_one_more_in_a_later_pass_of_the_same_day_sends_one(monkeypatch, clock):
    capture = _CaptureSpy()
    _run_script(
        monkeypatch, [_rejects("net_flow", 9), _nothing, _rejects("net_flow", 1), _nothing], capture
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _stamp_events(capture)
    assert len(events) == 1
    context = events[0][1]["context"]
    assert (context["rejected_that_day"], context["rejected_since_last_pass"]) == (10, 1)


async def test_a_handler_that_has_alarmed_sends_nothing_more_that_day(monkeypatch, clock):
    capture = _CaptureSpy()
    _run_script(
        monkeypatch,
        [_rejects("net_flow", 10), _rejects("net_flow", 40), _rejects("net_flow", 40)],
        capture,
        at_cancel=_rejects("net_flow", 40),
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert len(_stamp_events(capture)) == 1


async def test_the_next_et_day_counts_from_its_first_pass_and_alarms_again_at_ten(
    monkeypatch, clock
):
    capture = _CaptureSpy()
    _run_script(
        monkeypatch,
        [
            _rejects("net_flow", 10),  # day D: alarms
            # D+1's first pass checks D (already alarmed), then starts D+1 from the
            # total, 14. The 4 rejected since the last pass do not count toward D+1.
            _steps(_clock_to(clock, _et(15, 0, 5)), _rejects("net_flow", 4)),
            _rejects("net_flow", 9),  # 9 on D+1: not yet
            _rejects("net_flow", 1),  # the tenth
            _nothing,
        ],
        capture,
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _stamp_events(capture)
    assert [e[1]["context"]["day"] for e in events] == ["2026-12-14", "2026-12-15"]
    day2 = events[1][1]["context"]
    # rejected_that_day counts from D+1's start (14); rejected_total is the process total.
    assert (
        day2["rejected_that_day"],
        day2["rejected_since_last_pass"],
        day2["rejected_total"],
    ) == (
        10,
        1,
        24,
    )


async def test_a_burst_after_the_last_pass_of_a_day_counts_toward_that_day(monkeypatch, clock):
    # 9 on D, then 1 more after D's last pass. The first pass of D+1 checks D with
    # everything rejected up to that pass, sends one event for D, and only then starts
    # D+1 from the current total (10): 9 more on D+1 send nothing, the tenth sends one.
    capture = _CaptureSpy()
    _run_script(
        monkeypatch,
        [
            _steps(_clock_to(clock, _et(14, 23, 58)), _rejects("net_flow", 9)),
            _steps(_clock_to(clock, _et(15, 0, 1)), _rejects("net_flow", 1)),
            _rejects("net_flow", 9),
            _nothing,
            _rejects("net_flow", 1),
            _nothing,
        ],
        capture,
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _stamp_events(capture)
    assert [
        (
            e[1]["context"]["day"],
            e[1]["context"]["rejected_that_day"],
            e[1]["context"]["rejected_total"],
        )
        for e in events
    ] == [("2026-12-14", 10, 10), ("2026-12-15", 10, 20)]


async def test_the_day_rolls_at_eastern_midnight_not_utc_midnight(monkeypatch, clock):
    # 04:30 UTC on 12-15 is 23:30 ET on 12-14: still day D. A reporter that rolled at
    # UTC midnight would restart the count at 02:00 UTC and see 1, not 10, at the end.
    capture = _CaptureSpy()
    _run_script(
        monkeypatch,
        [
            _steps(
                _clock_to(clock, datetime(2026, 12, 14, 22, 0, tzinfo=UTC)), _rejects("net_flow", 9)
            ),
            _clock_to(clock, datetime(2026, 12, 15, 2, 0, tzinfo=UTC)),
            _steps(
                _clock_to(clock, datetime(2026, 12, 15, 4, 30, tzinfo=UTC)), _rejects("net_flow", 1)
            ),
        ],
        capture,
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _stamp_events(capture)
    assert len(events) == 1
    assert events[0][1]["context"]["day"] == "2026-12-14"
    assert events[0][1]["context"]["rejected_that_day"] == 10


async def test_two_handlers_reaching_ten_in_one_pass_send_one_event_each(monkeypatch, clock):
    capture = _CaptureSpy()

    def _both(s: State) -> None:
        s.handler("net_flow").bad_stamps += 10
        s.handler("off_lit_trades").bad_stamps += 12
        s.handler("flow-alerts").bad_stamps += 9  # one short: no event

    _run_script(monkeypatch, [_both], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _stamp_events(capture)
    assert sorted((msg, kw["tags"]["handler"]) for msg, kw in events) == [
        ("uw-stream net_flow rejected timestamps", "net_flow"),
        ("uw-stream off_lit_trades rejected timestamps", "off_lit_trades"),
    ]


async def test_drops_and_bad_stamps_on_one_handler_in_one_pass_send_both_events(monkeypatch, clock):
    capture = _CaptureSpy()
    _run_script(
        monkeypatch,
        [_steps(_drops("net_flow", 4), _rejects("net_flow", 10))],
        capture,
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert sorted(kw["tags"]["component"] for _a, kw in capture.calls) == [
        "backpressure",
        "stamp_guard",
    ]
    # The backpressure event is the one it always was.
    assert [e["context"]["dropped"] for e in _handler_events(capture)] == [4]


async def test_a_handler_first_seen_after_the_first_pass_counts_from_zero(monkeypatch, clock):
    capture = _CaptureSpy()
    _run_script(monkeypatch, [_nothing, _rejects("late_handler", 10)], capture)

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert [msg for msg, _kw in _stamp_events(capture)] == [
        "uw-stream late_handler rejected timestamps"
    ]


async def test_the_cancel_pass_reports_a_handler_that_reached_ten_since_the_last_pass(
    monkeypatch, clock
):
    capture = _CaptureSpy()
    _run_script(
        monkeypatch,
        [_rejects("net_flow", 4)],
        capture,
        at_cancel=_rejects("net_flow", 6),
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    events = _stamp_events(capture)
    assert len(events) == 1
    context = events[0][1]["context"]
    assert (context["rejected_that_day"], context["rejected_since_last_pass"]) == (10, 6)


async def test_a_failing_sentry_forward_does_not_stop_the_stamp_alarm_or_repeat_it(
    monkeypatch, clock
):
    # The real capture_message with the SDK raising: the alarm is attempted once, the
    # reporter keeps its loop, and the failed send is not retried every minute.
    import sentry_sdk

    import sentry_setup

    forwarded: list[str] = []

    def _sdk_down(message, **_kwargs):
        forwarded.append(message)
        raise RuntimeError("sentry transport down")

    monkeypatch.setattr(sentry_setup, "_sentry_enabled", True)
    monkeypatch.setattr(sentry_sdk, "capture_message", _sdk_down)
    _, sleeps = _run_script(
        monkeypatch, [_rejects("net_flow", 10), _rejects("net_flow", 5)], capture=None
    )

    with pytest.raises(asyncio.CancelledError):
        await run_drop_reporter()

    assert forwarded == ["uw-stream net_flow rejected timestamps"]
    assert len(sleeps) == 3
