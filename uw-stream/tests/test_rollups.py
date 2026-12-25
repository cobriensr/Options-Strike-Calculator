"""The rollups background task: scheduler loop, heartbeat watch and the once-per-session alarm.

``run_rollups`` is a scheduler loop and a heartbeat watch over one list of passes.
Both loops sleep and read the wall clock through the module's ``asyncio.sleep`` and
``datetime.now``, so these tests replace the two with one virtual clock
(``_Clock``): ``run_for(seconds)`` wakes each sleeper at its time, in order, and lets
the tasks settle between wakes, so a test covers hours of loop time in no real time.
The alarm goes through ``rollups.capture_message``, replaced here by a list.

``main`` treats the end of a background task as a crash, so most of this file pins
that no failure in a pass, in ``is_active`` or in ``next_wake`` ends the task. The
heartbeat's silence outside every pass's window is pinned with a pass on the real
trade window, at the two hours the plan names: Saturday noon and Tuesday 02:00 CT.
"""

from __future__ import annotations

import asyncio
import contextlib
import heapq
import itertools
import logging
import re
from collections.abc import Callable, Collection, Mapping
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

import asyncpg
import pytest

import config
import rollups
from handlers.flow_alerts import FlowAlertsHandler
from handlers.gex_strike_expiry import GexStrikeExpiryHandler
from handlers.off_lit_trades import OffLitTradesHandler
from logger_setup import RateLimitedLogger
from market_calendar import in_trade_window, session_bounds
from rollups import ROLLUP_STUCK_S, RollupPass, build_passes, fire_once, run_rollups
from state import State

# Captured before any test replaces ``asyncio.sleep``: the clock's own yields.
_REAL_SLEEP = asyncio.sleep
_CT = ZoneInfo("America/Chicago")
_ET = ZoneInfo("America/New_York")

_FAILED = "rollup pass %s failed: %s"
_STUCK = "rollup pass %s has not succeeded in over %d s while active"
_LOOP_FAILED = "rollup %s loop failed: %s"

# Monday 2026-12-14, 10:00 CT (16:00 UTC): inside the session, on a minute boundary.
_MONDAY_10_CT = datetime(2026, 12, 14, 10, 0, tzinfo=_CT)
_MINUTE = 60


def _ct(day: int, hour: int, minute: int = 0) -> datetime:
    """A December 2026 CT wall-clock time as a UTC instant."""
    return datetime(2026, 12, day, hour, minute, tzinfo=_CT).astimezone(UTC)


async def _settle() -> None:
    """Let every runnable task run until it parks on a sleep (or finishes)."""
    for _ in range(25):
        await _REAL_SLEEP(0)


class _Clock:
    """Virtual time for ``asyncio.sleep`` and ``datetime.now`` in ``rollups``.

    ``early_by`` makes a sleep longer than a second wake that many seconds early,
    the way a monotonic timer can end a hair before a wall-clock deadline.
    """

    def __init__(self, start: datetime, early_by: float = 0.0) -> None:
        self.now = start.astimezone(UTC)
        self.early_by = early_by
        self.sleeps: list[float] = []
        self._waiters: list[tuple[datetime, int, asyncio.Future[None]]] = []
        self._count = 0

    async def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        early = self.early_by if seconds > 1 else 0.0
        future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._count += 1
        wake = self.now + timedelta(seconds=seconds - early)
        heapq.heappush(self._waiters, (wake, self._count, future))
        await future

    async def run_for(self, seconds: float) -> None:
        """Advance ``seconds``: wake each sleeper due by then, earliest first."""
        end = self.now + timedelta(seconds=seconds)
        await _settle()
        while self._waiters and self._waiters[0][0] <= end:
            wake, _n, future = heapq.heappop(self._waiters)
            if future.done():  # its task was cancelled
                continue
            self.now = max(self.now, wake)
            future.set_result(None)
            await _settle()
        self.now = end


@pytest.fixture
def start_clock(monkeypatch) -> Callable[..., _Clock]:
    """Start a virtual clock at an instant and put it in ``rollups``' place."""

    def _start(at: datetime, early_by: float = 0.0) -> _Clock:
        clock = _Clock(at, early_by)

        class _FakeDatetime(datetime):
            @classmethod
            def now(cls, tz=None):
                return clock.now if tz is None else clock.now.astimezone(tz)

        monkeypatch.setattr(rollups, "datetime", _FakeDatetime)
        monkeypatch.setattr(rollups.asyncio, "sleep", clock.sleep)
        return clock

    return _start


@pytest.fixture
def fresh(monkeypatch) -> State:
    """A fresh State in place of the singleton, so no test shares a success time."""
    s = State()
    monkeypatch.setattr(rollups, "state", s)
    return s


@pytest.fixture(autouse=True)
def _fresh_fired(monkeypatch):
    """An empty fired set per test: the module keeps it for the life of the process."""
    monkeypatch.setattr(rollups, "_fired", set())


@pytest.fixture(autouse=True)
def _fresh_failure_log(monkeypatch):
    """A fresh throttle for the failure log lines: the module's keeps its windows for the
    life of the process, so a line logged by an earlier test would silence this one's."""
    monkeypatch.setattr(rollups, "rate_limited_log", RateLimitedLogger())


@pytest.fixture
def events(monkeypatch) -> list[tuple[str, dict]]:
    """Every ``capture_message`` the module makes, as (template, keyword arguments)."""
    out: list[tuple[str, dict]] = []
    monkeypatch.setattr(rollups, "capture_message", lambda msg, **kw: out.append((msg, kw)))
    return out


@pytest.fixture
async def spawn():
    """Start a coroutine as a task, and cancel and await every one at the end."""
    tasks: list[asyncio.Task] = []

    def _spawn(coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        tasks.append(task)
        return task

    yield _spawn
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


class _Probe:
    """A fake pass that records its runs; ``fail`` makes each run raise it.

    ``own_failure_alarm`` marks a pass that files its own failure alarm before it raises
    (the trade-volume passes do), so ``_run_pass`` does not add ``rollup_failed``.
    """

    def __init__(
        self,
        name: str = "p",
        *,
        active: Callable[[datetime], bool] = lambda _now: True,
        fail: Exception | None = None,
        next_wake: Callable[[datetime], datetime] = lambda now: now + timedelta(days=1),
        own_failure_alarm: bool = False,
    ) -> None:
        self.runs: list[datetime] = []
        self.fail = fail
        self._active = active
        self._next_wake = next_wake
        self._own_failure_alarm = own_failure_alarm
        self.name = name

    async def _run(self, now: datetime) -> None:
        self.runs.append(now)
        if self.fail is not None:
            raise self.fail

    @property
    def rollup_pass(self) -> RollupPass:
        return RollupPass(
            name=self.name,
            is_active=self._active,
            run=self._run,
            next_wake=self._next_wake,
            own_failure_alarm=self._own_failure_alarm,
        )


def _only(events: list[tuple[str, dict]], template: str) -> list[tuple[str, dict]]:
    return [e for e in events if e[0] == template]


def _event_for(events: list[tuple[str, dict]], source: str) -> dict:
    """The keyword arguments of the one event whose first parameter is ``source``."""
    (kwargs,) = [kw for _template, kw in events if kw["params"][0] == source]
    return kwargs


# ----------------------------------------------------------------------
# fire_once: one event per (alarm, source, session), evicted after five days
# ----------------------------------------------------------------------


def test_fire_once_sends_the_template_and_params_apart_at_warning_level(start_clock, events):
    start_clock(_ct(14, 10))

    fire_once(
        "rollup_failed", "net_flow", date(2026, 12, 14), "pass %s failed: %s", "net_flow", "x"
    )

    # Sentry routes on tags, and groups by the template: the tags do not split an issue.
    assert events == [
        (
            "pass %s failed: %s",
            {
                "level": "warning",
                "tags": {"component": "rollups", "alert": "rollup_failed", "source": "net_flow"},
                "params": ("net_flow", "x"),
            },
        )
    ]


def test_fire_once_sends_one_event_per_alarm_source_and_session(start_clock, events):
    start_clock(_ct(14, 10))
    today = date(2026, 12, 14)

    for _ in range(3):
        fire_once("rollup_failed", "net_flow", today, "t")
    fire_once("rollup_stuck", "net_flow", today, "t")  # another alarm
    fire_once("rollup_failed", "trade_volume", today, "t")  # another source

    assert len(events) == 3


def test_fire_once_alternating_sessions_fires_once_each(start_clock, events):
    # The trade-volume passes work on D and D-1 in the same minute. Clearing the set
    # when the session changes would send an event on every call here.
    start_clock(_ct(14, 10))
    today, yesterday = date(2026, 12, 14), date(2026, 12, 11)

    for session in (today, yesterday, today, yesterday):
        fire_once("rollup_failed", "trade_volume", session, "t")

    assert len(events) == 2


def test_fire_once_evicts_sessions_older_than_five_days(start_clock, events):
    clock = start_clock(_ct(14, 10))
    oldest_kept = date(2026, 12, 9)  # today (12-14) minus 5 days
    fire_once("a", "s", oldest_kept, "t")
    fire_once("b", "s", date(2026, 12, 14), "t")  # a new key runs the eviction: 12-09 stays
    assert len(events) == 2
    fire_once("a", "s", oldest_kept, "t")
    assert len(events) == 2

    # A day later 12-09 is six days old. Evicting happens when a new key is added,
    # so it stays until then, and a repeat of it is quiet ...
    clock.now += timedelta(days=1)
    fire_once("a", "s", oldest_kept, "t")
    assert len(events) == 2
    # ... and a new key evicts it, so the next call for it fires again.
    fire_once("c", "s", date(2026, 12, 15), "t")
    fire_once("a", "s", oldest_kept, "t")
    assert len(events) == 4


def test_fire_once_keeps_the_friday_session_on_the_tuesday_after_a_monday_holiday(
    start_clock, events
):
    # Tuesday 12-15: Friday 12-11 is four days back, the D-1 of the trade-volume passes.
    # A key for today runs the eviction in between, and must not drop it.
    start_clock(_ct(15, 10))
    friday = date(2026, 12, 11)

    fire_once("rollup_failed", "trade_volume", friday, "t")
    fire_once("rollup_failed", "trade_volume", date(2026, 12, 15), "t")
    fire_once("rollup_failed", "trade_volume", friday, "t")

    assert len(events) == 2


def test_fire_once_sends_a_session_older_than_the_window_only_once(start_clock, events):
    # Tuesday 12-15: Wednesday 12-09 is six days back, outside the five-day window.
    start_clock(_ct(15, 10))
    wednesday = date(2026, 12, 9)

    for _ in range(3):
        fire_once("rollup_failed", "trade_volume", wednesday, "t")

    assert len(events) == 1


def test_fire_once_keeps_the_set_bounded_over_many_sessions(start_clock, events):
    clock = start_clock(_ct(14, 10))

    for _ in range(40):
        fire_once("rollup_failed", "net_flow", clock.now.astimezone(_ET).date(), "t")
        clock.now += timedelta(days=1)

    assert len(events) == 40  # a new session each day: every one fires
    assert len(rollups._fired) <= 6  # today and the five days before it


# ----------------------------------------------------------------------
# build_passes: the net-flow pass is there when a mark is given (Task 8); the two
# trade-volume passes (Task 12) are always there
# ----------------------------------------------------------------------


def test_build_passes_has_the_net_flow_pass_when_a_mark_is_given():
    assert [p.name for p in build_passes(lambda: None)] == [
        "net_flow",
        "trade_volume_evening",
        "trade_volume_catchup",
    ]


def test_only_the_trade_volume_passes_file_their_own_failure_alarm():
    # _TradeVolume._run alarms trade_volume_failed before it raises; _NetFlowPass.run does
    # not (it raises, and rollup_failed is its alarm).
    flags = {p.name: p.own_failure_alarm for p in build_passes(lambda: None)}

    assert flags == {
        "net_flow": False,
        "trade_volume_evening": True,
        "trade_volume_catchup": True,
    }


def test_build_passes_builds_the_trade_volume_passes_without_a_mark():
    # They read the tape, not the net-flow handler, so no mark is no reason to leave them out.
    assert [p.name for p in build_passes(None)] == ["trade_volume_evening", "trade_volume_catchup"]


# ----------------------------------------------------------------------
# run_rollups: scheduler
# ----------------------------------------------------------------------


async def test_run_rollups_runs_active_pass_and_records_success(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    active, idle = _Probe("active"), _Probe("idle", active=lambda _now: False)
    monkeypatch.setattr(
        rollups, "build_passes", lambda *_a, **_k: [active.rollup_pass, idle.rollup_pass]
    )
    start = clock.now

    task = spawn(run_rollups(None))
    await clock.run_for(0)

    # At once on start, so a deploy mid-session does not wait for the next minute.
    assert active.runs == [start]
    assert fresh.rollup_last_success == {"active": start}

    await clock.run_for(3 * _MINUTE)

    assert active.runs == [start + timedelta(minutes=k) for k in range(4)]
    assert fresh.rollup_last_success == {"active": start + timedelta(minutes=3)}
    assert idle.runs == []
    assert events == []
    assert not task.done()


async def test_scheduler_wakes_at_the_earliest_next_wake_else_the_minute(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    early = _Probe("early", next_wake=lambda now: now + timedelta(seconds=20))
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [early.rollup_pass])
    start = clock.now

    spawn(run_rollups(None))
    await clock.run_for(70)

    # Asked every 20 s; the minute boundary at +60 s coincides with the third ask.
    assert early.runs == [start + timedelta(seconds=s) for s in (0, 20, 40, 60)]


async def test_an_inactive_pass_does_not_bring_the_scheduler_forward(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    day_away = _Probe("active", next_wake=lambda now: now + timedelta(days=1))
    asks_soon = _Probe(
        "inactive", active=lambda _now: False, next_wake=lambda now: now + timedelta(seconds=20)
    )
    monkeypatch.setattr(
        rollups, "build_passes", lambda *_a, **_k: [day_away.rollup_pass, asks_soon.rollup_pass]
    )
    start = clock.now

    spawn(run_rollups(None))
    await clock.run_for(_MINUTE)

    # Only an active pass's ask counts, so the minute boundary sets the pace.
    assert day_away.runs == [start, start + timedelta(minutes=1)]
    assert asks_soon.runs == []


async def test_a_next_wake_that_is_not_in_the_future_is_floored_at_one_second(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    asks = 0

    def _in_the_past(now: datetime) -> datetime:
        nonlocal asks
        asks += 1
        if asks > 100:
            # A loop that does not advance the clock would not end the test, so a spin
            # is cut off here: the loop's own guard catches this, and the assertion
            # below fails on the count of runs.
            raise AssertionError("the scheduler is spinning on a wake in the past")
        return now - timedelta(seconds=1)

    stale = _Probe("stale", next_wake=_in_the_past)
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [stale.rollup_pass])
    start = clock.now

    spawn(run_rollups(None))
    await clock.run_for(5)

    # A wake in the past is a rate cap of one a second, not a loop with no sleep.
    assert stale.runs == [start + timedelta(seconds=s) for s in range(6)]
    assert events == []


@pytest.fixture
def ticking_clock(monkeypatch) -> Callable[[timedelta], None]:
    """Put a wall clock in ``rollups`` that moves a fixed step on every read.

    A real clock differs a little between any two reads, which is what lets a wake that
    looked ahead be behind the clock a moment later. ``asyncio.sleep`` stays real.
    """

    def _tick_by(step: timedelta) -> None:
        reads = 0
        base = _MONDAY_10_CT.astimezone(UTC)

        class _Ticking(datetime):
            @classmethod
            def now(cls, tz=None):
                nonlocal reads
                reads += 1
                return base + step * reads

        monkeypatch.setattr(rollups, "datetime", _Ticking)

    return _tick_by


async def _first_turn_of_a_sibling_task(
    spawn, spinner: _Probe, *, real_seconds: float
) -> tuple[int, int]:
    """Run the scheduler over ``spinner`` beside a sibling task; (runs the sibling saw at its
    first turn, runs after ``real_seconds``)."""
    seen: list[int] = []

    async def sibling() -> None:
        while True:
            seen.append(len(spinner.runs))
            await _REAL_SLEEP(0.001)

    spawn(rollups._scheduler_loop([spinner.rollup_pass]))
    spawn(sibling())
    await _REAL_SLEEP(real_seconds)
    return seen[0], len(spinner.runs)


def _asks_for_right_now(limit: int) -> Callable[[datetime], datetime]:
    """A ``next_wake`` that returns the clock's reading, and raises after ``limit`` asks.

    A loop that never suspends cannot be stopped by a timeout, so a spin is cut off here
    through the loop's own guard, and the test's assertions then fail instead of hanging.
    """
    asks = 0

    def _right_now(_now: datetime) -> datetime:
        nonlocal asks
        asks += 1
        if asks > limit:
            raise AssertionError("the scheduler is spinning")
        return rollups.datetime.now(UTC)

    return _right_now


async def test_a_wake_a_few_microseconds_ahead_does_not_starve_the_other_tasks(
    ticking_clock, fresh, events, spawn
):
    # A pass asks for "right now" by reading the clock, and its run never suspends. The
    # wake is a few microseconds past the time of the check, but the clock has moved on
    # by the time the loop sleeps, so without a floor it returns without awaiting.
    ticking_clock(timedelta(microseconds=5))
    spinner = _Probe("spinner", next_wake=_asks_for_right_now(200))

    first_turn, runs = await _first_turn_of_a_sibling_task(spawn, spinner, real_seconds=0.05)

    # The scheduler suspended after its first run, so the sibling had its turn then,
    # and in 50 ms a once-a-second floor lets it run no more.
    assert first_turn == 1
    assert runs == 1


async def test_a_wake_the_clock_has_passed_by_the_time_of_the_sleep_still_yields(
    ticking_clock, fresh, events, spawn
):
    # A stall between asking for the wake and sleeping to it (a long GC pause, a blocking
    # call) puts the clock more than the floor ahead of it, so even a floored wake is past
    # and the sleep returns without awaiting. The iteration's own ``sleep(0)`` is then the
    # only thing that hands the event loop on.
    ticking_clock(timedelta(seconds=2))
    spinner = _Probe("spinner", next_wake=_asks_for_right_now(50))

    first_turn, _runs = await _first_turn_of_a_sibling_task(spawn, spinner, real_seconds=0.05)

    assert first_turn == 1


async def test_an_early_wake_sleeps_the_remainder_instead_of_running_the_pass_early(
    monkeypatch, start_clock, fresh, events, spawn
):
    # asyncio's timers run on the monotonic clock and the deadline is wall clock, so a
    # sleep can end a hair before it. Running then would run the minute twice.
    clock = start_clock(_MONDAY_10_CT, early_by=0.0004)
    probe = _Probe()
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [probe.rollup_pass])
    start = clock.now

    spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    assert probe.runs == [start + timedelta(minutes=k) for k in range(3)]
    assert any(s == pytest.approx(0.0004) for s in clock.sleeps)


async def test_failed_pass_alarms_once_per_session_and_loop_continues(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    failing = _Probe("failing", fail=RuntimeError("boom"))
    after = _Probe("after")
    monkeypatch.setattr(
        rollups, "build_passes", lambda *_a, **_k: [failing.rollup_pass, after.rollup_pass]
    )

    task = spawn(run_rollups(None))
    await clock.run_for(5 * _MINUTE)

    # The loop kept going, and a failure did not skip the pass after it.
    assert len(failing.runs) == len(after.runs) == 6
    assert "failing" not in fresh.rollup_last_success
    assert "after" in fresh.rollup_last_success
    # One alarm for the session, naming the pass and carrying the error.
    ((_template, kwargs),) = _only(events, _FAILED)
    assert kwargs["level"] == "warning"
    assert kwargs["params"] == ("failing", "RuntimeError: boom")
    assert not task.done()


async def test_a_pass_with_its_own_failure_alarm_does_not_also_send_rollup_failed(
    monkeypatch, start_clock, fresh, events, spawn, service_log_records
):
    # A pass that files its own alarm before it raises (the trade-volume passes) would
    # otherwise send two emails for one failure. The flag is on the pass, not its name.
    clock = start_clock(_MONDAY_10_CT)
    own = _Probe("own", fail=RuntimeError("boom own"), own_failure_alarm=True)
    plain = _Probe("plain", fail=RuntimeError("boom plain"))
    monkeypatch.setattr(
        rollups, "build_passes", lambda *_a, **_k: [own.rollup_pass, plain.rollup_pass]
    )

    spawn(run_rollups(None))
    await clock.run_for(5 * _MINUTE)

    assert len(own.runs) == len(plain.runs) == 6
    # A failing pass without its own alarm still gets rollup_failed, and only it.
    ((_template, kwargs),) = _only(events, _FAILED)
    assert kwargs["params"][0] == "plain"
    # The failure is still logged, with its traceback, and still not a success.
    lines = [r for r in service_log_records if r.getMessage() == "rollup pass failed"]
    assert sorted(r.rollup for r in lines) == ["own", "plain"]
    assert fresh.rollup_last_success == {}


# ---- what an alarm says about an error that has no text ---------------------
#
# asyncpg's ``command_timeout`` raises a bare ``TimeoutError()``: ``str`` of it is empty, so an
# alarm that formatted the raw exception ended in ": " with no reason (the 12-21 email did).
# The alarms pass ``_describe_error(exc)`` instead; the templates, which Sentry groups by,
# are unchanged.


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        (TimeoutError(), "TimeoutError"),
        (RuntimeError(""), "RuntimeError"),
        (ValueError("boom"), "ValueError: boom"),
        (ConnectionError("neon is down"), "ConnectionError: neon is down"),
    ],
    ids=["bare timeout", "empty text", "text", "subclass with text"],
)
def test_describe_error_names_the_type_and_adds_the_text_when_there_is_some(exc, expected):
    assert rollups._describe_error(exc) == expected


async def test_a_pass_failure_alarm_names_a_timeout_that_has_no_text(events):
    probe = _Probe("net_flow", fail=TimeoutError())

    await rollups._run_pass(probe.rollup_pass, _MONDAY_10_CT)

    ((template, kwargs),) = _only(events, _FAILED)
    assert template == "rollup pass %s failed: %s"
    assert kwargs["params"] == ("net_flow", "TimeoutError")


def test_a_loop_failure_alarm_names_a_timeout_that_has_no_text(events):
    rollups._report_loop_failure("scheduler", TimeoutError(), "net_flow")

    ((template, kwargs),) = _only(events, _LOOP_FAILED)
    assert template == "rollup %s loop failed: %s"
    assert kwargs["params"] == ("scheduler:net_flow", "TimeoutError")


async def test_a_pass_with_its_own_failure_alarm_still_escalates_to_rollup_stuck(
    monkeypatch, start_clock, fresh, events, spawn
):
    # Skipping rollup_failed leaves the success unrecorded, so the heartbeat still
    # escalates once the pass has been active for ROLLUP_STUCK_S without one.
    clock = start_clock(_MONDAY_10_CT)
    own = _Probe("own", fail=RuntimeError("boom own"), own_failure_alarm=True)
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [own.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(ROLLUP_STUCK_S)  # 15 minutes in: not yet over the limit
    assert _only(events, _STUCK) == []

    await clock.run_for(_MINUTE)
    ((_template, kwargs),) = _only(events, _STUCK)
    assert kwargs["params"] == ("own", ROLLUP_STUCK_S)
    assert _only(events, _FAILED) == []


async def test_failed_pass_alarms_again_on_the_next_session(
    monkeypatch, start_clock, fresh, events, spawn
):
    # 23:58 ET on Monday 12-14: three minutes later it is Tuesday's session.
    clock = start_clock(datetime(2026, 12, 14, 23, 58, tzinfo=_ET))
    failing = _Probe("failing", fail=RuntimeError("boom"))
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [failing.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(3 * _MINUTE)

    assert len(_only(events, _FAILED)) == 2


async def test_a_failing_pass_logs_one_line_a_window_with_its_traceback(
    monkeypatch, start_clock, fresh, events, spawn, service_log_records
):
    # At Task 8's 5 s cadence an unthrottled traceback would be a line every 5 s.
    # Sentry already gets one event (fire_once), so the log line is the throttled
    # detail: one per pass in a window, with the traceback for the first.
    clock = start_clock(_MONDAY_10_CT)
    a = _Probe("a", fail=RuntimeError("boom a"))
    b = _Probe("b", fail=ValueError("boom b"))
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [a.rollup_pass, b.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(5 * _MINUTE)

    assert len(a.runs) == len(b.runs) == 6
    lines = [r for r in service_log_records if r.getMessage() == "rollup pass failed"]
    assert sorted((r.rollup, r.err_type, r.err) for r in lines) == [
        ("a", "RuntimeError", "boom a"),
        ("b", "ValueError", "boom b"),
    ]
    assert all("Traceback" in r.traceback for r in lines)
    assert all(r.levelno == logging.WARNING for r in lines)


def _raises_value_error(*_args: object):
    raise ValueError("bad pass")


async def test_scheduler_survives_a_raising_next_wake(
    monkeypatch, start_clock, fresh, events, spawn, service_log_records
):
    clock = start_clock(_MONDAY_10_CT)
    broken = _Probe("broken", next_wake=_raises_value_error)
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [broken.rollup_pass])
    start = clock.now

    task = spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    # One alarm, sent by the scheduler, however many times it is asked. It names the pass.
    ((_template, kwargs),) = _only(events, _LOOP_FAILED)
    assert kwargs["params"] == ("scheduler:broken", "ValueError: bad pass")
    assert kwargs["tags"]["source"] == "scheduler:broken"
    # Still running, and the pass runs at the minute boundaries without its own wake.
    assert not task.done()
    assert broken.runs == [start + timedelta(minutes=k) for k in range(3)]
    # One log line, not one for each of the three failures.
    (line,) = [r for r in service_log_records if r.getMessage() == "rollup loop failed"]
    assert (line.loop, line.rollup, line.err_type) == ("scheduler", "broken", "ValueError")


async def test_scheduler_survives_an_unexpected_failure_in_an_iteration(
    monkeypatch, start_clock, fresh, events, spawn
):
    # What is outside every pass's own guard (here the whole iteration) is caught too.
    real_schedule_once = rollups._schedule_once
    calls = 0

    async def _fails_once(passes: list[RollupPass]) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("clock broke")
        await real_schedule_once(passes)

    monkeypatch.setattr(rollups, "_schedule_once", _fails_once)
    clock = start_clock(_MONDAY_10_CT)
    probe = _Probe()
    start = clock.now

    task = spawn(rollups._scheduler_loop([probe.rollup_pass]))
    await clock.run_for(2 * _MINUTE)

    ((_template, kwargs),) = _only(events, _LOOP_FAILED)
    assert kwargs["params"] == ("scheduler", "RuntimeError: clock broke")
    assert not task.done()
    # The first iteration failed before it ran anything; the retry came 60 s later.
    assert probe.runs == [start + timedelta(minutes=1), start + timedelta(minutes=2)]


async def test_one_raising_is_active_does_not_stop_the_passes_after_it(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    broken = _Probe("broken", active=_raises_value_error)
    healthy = _Probe("healthy", fail=RuntimeError("never lands"))
    monkeypatch.setattr(
        rollups, "build_passes", lambda *_a, **_k: [broken.rollup_pass, healthy.rollup_pass]
    )
    start = clock.now

    task = spawn(run_rollups(None))
    await clock.run_for(ROLLUP_STUCK_S + 2 * _MINUTE)

    # The pass after the broken one still runs every minute ...
    assert healthy.runs == [start + timedelta(minutes=k) for k in range(18)]
    assert broken.runs == []
    # ... and the heartbeat still watches it: stuck after the limit.
    ((_template, kwargs),) = _only(events, _STUCK)
    assert kwargs["params"] == ("healthy", ROLLUP_STUCK_S)
    # Each loop alarms once for the broken one, by name.
    sources = sorted(kw["params"][0] for _t, kw in _only(events, _LOOP_FAILED))
    assert sources == ["heartbeat:broken", "scheduler:broken"]
    assert not task.done()


async def test_one_raising_next_wake_does_not_stop_the_passes_after_it(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    broken = _Probe("broken", next_wake=_raises_value_error)
    early = _Probe("early", next_wake=lambda now: now + timedelta(seconds=20))
    monkeypatch.setattr(
        rollups, "build_passes", lambda *_a, **_k: [broken.rollup_pass, early.rollup_pass]
    )
    start = clock.now

    spawn(run_rollups(None))
    await clock.run_for(60)

    # The wake the second pass asks for is still taken.
    assert early.runs == [start + timedelta(seconds=s) for s in (0, 20, 40, 60)]
    assert len(_only(events, _LOOP_FAILED)) == 1


async def test_one_raising_is_active_does_not_lose_the_wake_another_pass_asks_for(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    broken = _Probe("broken", active=_raises_value_error)
    early = _Probe("early", next_wake=lambda now: now + timedelta(seconds=20))
    monkeypatch.setattr(
        rollups, "build_passes", lambda *_a, **_k: [broken.rollup_pass, early.rollup_pass]
    )
    start = clock.now

    spawn(run_rollups(None))
    await clock.run_for(60)

    # The broken pass asks for no wake; it does not cost the 20 s one its turn.
    assert early.runs == [start + timedelta(seconds=s) for s in (0, 20, 40, 60)]


async def test_each_pass_that_raises_is_logged_by_name(
    monkeypatch, start_clock, fresh, events, spawn, service_log_records
):
    clock = start_clock(_MONDAY_10_CT)
    a = _Probe("a", active=_raises_value_error)
    b = _Probe("b", next_wake=_raises_value_error)
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [a.rollup_pass, b.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    # One line a pass and loop in the window, however many iterations fail; the one
    # Sentry event for the loop does not say which pass, so the line has to.
    lines = [r for r in service_log_records if r.getMessage() == "rollup loop failed"]
    assert sorted((r.loop, r.rollup) for r in lines) == [
        ("heartbeat", "a"),
        ("scheduler", "a"),
        ("scheduler", "b"),
    ]
    assert all("ValueError" in r.traceback for r in lines)


async def test_two_passes_that_raise_in_one_loop_each_send_an_alarm(
    monkeypatch, start_clock, fresh, events, spawn
):
    # The alarm is once per loop, pass and session. Once per loop alone would let the
    # first pass to raise hide every later one from Sentry for the rest of the session.
    clock = start_clock(_MONDAY_10_CT)
    a = _Probe("a", active=_raises_value_error)
    b = _Probe("b", active=_raises_value_error)
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [a.rollup_pass, b.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(3 * _MINUTE)  # four iterations of each loop, all failing

    sources = sorted(kw["params"][0] for _t, kw in _only(events, _LOOP_FAILED))
    assert sources == ["heartbeat:a", "heartbeat:b", "scheduler:a", "scheduler:b"]
    assert sorted(kw["tags"]["source"] for _t, kw in _only(events, _LOOP_FAILED)) == sources


async def test_a_pass_whose_next_wake_raises_still_runs_each_minute_and_is_watched(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    broken = _Probe("broken", next_wake=_raises_value_error, fail=RuntimeError("never lands"))
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [broken.rollup_pass])
    start = clock.now

    spawn(run_rollups(None))
    await clock.run_for(ROLLUP_STUCK_S + 2 * _MINUTE)

    # Only the early wake is lost: the pass is active, so it runs at every boundary ...
    assert broken.runs == [start + timedelta(minutes=k) for k in range(18)]
    # ... and the heartbeat, which never asks for a wake, still reports it stuck.
    ((_template, kwargs),) = _only(events, _STUCK)
    assert kwargs["params"] == ("broken", ROLLUP_STUCK_S)
    assert [kw["params"][0] for _t, kw in _only(events, _LOOP_FAILED)] == ["scheduler:broken"]


async def test_a_pass_that_raises_in_is_active_loses_its_window_start(
    monkeypatch, start_clock, fresh, events
):
    clock = start_clock(_MONDAY_10_CT)
    broken = _Probe("broken", active=_raises_value_error)
    active_since = {"broken": clock.now - timedelta(hours=1)}

    rollups._check_stuck([broken.rollup_pass], active_since, clock.now)

    # Counted as inactive: the entry goes, so a return to the window counts from then.
    assert active_since == {}
    ((_template, kwargs),) = _only(events, _LOOP_FAILED)
    assert kwargs["params"][0] == "heartbeat:broken"


async def test_run_rollups_unwinds_on_cancel(monkeypatch, start_clock, fresh, events):
    clock = start_clock(_MONDAY_10_CT)
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [_Probe().rollup_pass])
    before = asyncio.all_tasks()

    task = asyncio.create_task(run_rollups(None))
    await clock.run_for(_MINUTE)
    assert not task.done()

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=2)

    assert task.cancelled()
    assert asyncio.all_tasks() == before  # the scheduler and the heartbeat went with it


# ----------------------------------------------------------------------
# run_rollups: one pass list, built once
# ----------------------------------------------------------------------


async def test_scheduler_and_heartbeat_read_one_pass_list(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    seen: list[tuple[object, ...]] = []
    probe = _Probe("only", fail=RuntimeError("never lands"))

    def _build(*marks, **keywords):
        seen.append((marks, keywords))
        return [probe.rollup_pass]

    def net_flow_mark() -> None:
        return None

    def flow_alerts_mark() -> None:
        return None

    row_sources = (_dark_pool_source(),)
    monkeypatch.setattr(rollups, "build_passes", _build)

    spawn(run_rollups(net_flow_mark, flow_alerts_mark, row_sources=row_sources))
    await clock.run_for(ROLLUP_STUCK_S + 2 * _MINUTE)

    # called once, with both marks and the row sources
    assert seen == [((net_flow_mark, flow_alerts_mark), {"row_sources": row_sources})]
    assert probe.runs  # the scheduler runs it ...
    ((_template, kwargs),) = _only(events, _STUCK)  # ... and the heartbeat watches it
    assert kwargs["params"] == ("only", ROLLUP_STUCK_S)


async def test_run_rollups_logs_once_when_there_is_no_net_flow_mark(
    monkeypatch, start_clock, fresh, events, spawn, service_log_records
):
    clock = start_clock(_MONDAY_10_CT)

    spawn(run_rollups(None))
    await clock.run_for(3 * _MINUTE)

    off = [r for r in service_log_records if "net-flow pass is off" in r.getMessage()]
    assert [r.levelno for r in off] == [logging.INFO]


async def test_run_rollups_is_silent_about_the_net_flow_pass_when_a_mark_is_given(
    monkeypatch, start_clock, fresh, events, spawn, service_log_records, flow_db
):
    # Monday 10:00 CT is inside the net-flow pass's hours, so the real pass runs here,
    # against the in-memory tables.
    clock = start_clock(_MONDAY_10_CT)

    spawn(run_rollups(lambda: None))
    await clock.run_for(_MINUTE)

    assert not [r for r in service_log_records if "net-flow pass is off" in r.getMessage()]


# ----------------------------------------------------------------------
# Heartbeat
# ----------------------------------------------------------------------


async def test_heartbeat_warns_after_rollup_stuck_s(monkeypatch, start_clock, fresh, events, spawn):
    clock = start_clock(_MONDAY_10_CT)
    probe = _Probe("stuck", fail=RuntimeError("never lands"))
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [probe.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(ROLLUP_STUCK_S)  # 15 minutes in: not yet over the limit
    assert _only(events, _STUCK) == []

    await clock.run_for(_MINUTE)
    ((_template, kwargs),) = _only(events, _STUCK)
    assert kwargs["level"] == "warning"
    assert kwargs["params"] == ("stuck", ROLLUP_STUCK_S)

    await clock.run_for(10 * _MINUTE)  # once per session, however long it stays stuck
    assert len(_only(events, _STUCK)) == 1


async def test_heartbeat_counts_from_the_last_success(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    probe = _Probe("stalls")
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [probe.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(3 * _MINUTE)  # succeeds at 10:00 through 10:03
    last_success = fresh.rollup_last_success["stalls"]
    probe.fail = RuntimeError("now it fails")

    await clock.run_for(ROLLUP_STUCK_S)  # 10:18: exactly the limit after 10:03
    assert fresh.rollup_last_success["stalls"] == last_success
    assert _only(events, _STUCK) == []

    await clock.run_for(_MINUTE)
    assert len(_only(events, _STUCK)) == 1


async def test_heartbeat_quiet_after_a_mid_window_start(
    monkeypatch, start_clock, fresh, events, spawn
):
    # Active since 08:30 CT, but this process starts at 15:10: it is owed
    # ROLLUP_STUCK_S to land a first success, not blamed for the six hours before it.
    clock = start_clock(_ct(14, 15, 10))
    window_open = _ct(14, 8, 30)
    probe = _Probe("late", active=lambda now: now >= window_open, fail=RuntimeError("down"))
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [probe.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(15 * _MINUTE)  # up to 15:25
    assert _only(events, _STUCK) == []

    await clock.run_for(_MINUTE)  # 15:26
    assert len(_only(events, _STUCK)) == 1


async def test_a_success_left_from_yesterday_does_not_alarm_at_the_windows_start(
    monkeypatch, start_clock, fresh, events, spawn
):
    # The pass last succeeded yesterday at 15:00, so "no success for over 15 minutes"
    # is true the moment today's window opens at 08:30. It has to have been active for
    # ROLLUP_STUCK_S as well before it counts as stuck.
    clock = start_clock(_ct(15, 8, 0))
    fresh.rollup_last_success["daily"] = _ct(14, 15, 0)
    window_open = _ct(15, 8, 30)
    probe = _Probe("daily", active=lambda now: now >= window_open, fail=RuntimeError("down"))
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [probe.rollup_pass])

    spawn(run_rollups(None))
    await clock.run_for(30 * _MINUTE + ROLLUP_STUCK_S)  # 08:45, 15 minutes into the window
    assert _only(events, _STUCK) == []

    await clock.run_for(_MINUTE)  # 08:46
    assert len(_only(events, _STUCK)) == 1


async def test_a_break_in_the_window_starts_the_count_again(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_ct(15, 8, 30))
    first_end, second_start = _ct(15, 8, 40), _ct(15, 8, 50)
    probe = _Probe(
        "split",
        active=lambda now: now < first_end or now >= second_start,
        fail=RuntimeError("down"),
    )
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [probe.rollup_pass])

    spawn(run_rollups(None))
    # 08:30 to 08:40 is ten minutes of window, the break to 08:50 resets the count,
    # and only 15 minutes after 08:50 is it stuck: 09:05 is quiet, 09:06 alarms. With
    # the first window's start kept, it would alarm the moment it is active again, at 08:50.
    await clock.run_for(35 * _MINUTE)
    assert _only(events, _STUCK) == []

    await clock.run_for(_MINUTE)
    assert len(_only(events, _STUCK)) == 1


@pytest.mark.parametrize(
    "start",
    [_ct(12, 12), _ct(15, 2)],
    ids=["Saturday 12:00 CT", "Tuesday 02:00 CT"],
)
async def test_heartbeat_silent_when_no_pass_active(
    monkeypatch, start_clock, fresh, events, spawn, start
):
    clock = start_clock(start)
    probe = _Probe("market", active=in_trade_window, fail=RuntimeError("would be stuck"))
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [probe.rollup_pass])

    task = spawn(run_rollups(None))
    await clock.run_for(2 * ROLLUP_STUCK_S)

    assert not in_trade_window(start)
    assert events == []
    assert probe.runs == []
    assert fresh.rollup_last_success == {}
    assert not task.done()


async def test_heartbeat_survives_a_raising_is_active(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    calls: list[datetime] = []

    def _flaky(now: datetime) -> bool:
        calls.append(now)
        if len(calls) <= 2:
            raise ValueError("bad is_active")
        return True

    probe = _Probe("flaky", active=_flaky)

    task = spawn(rollups._heartbeat_watch([probe.rollup_pass]))
    await clock.run_for(ROLLUP_STUCK_S + 4 * _MINUTE)

    # One alarm from the heartbeat, though two iterations failed.
    ((_template, kwargs),) = _only(events, _LOOP_FAILED)
    assert kwargs["params"] == ("heartbeat:flaky", "ValueError: bad is_active")
    # It went on to the next minute and then did its job: the pass, active from the
    # third look on and never succeeding, is reported stuck.
    assert not task.done()
    assert len(_only(events, _STUCK)) == 1


async def test_heartbeat_survives_an_unexpected_failure_in_an_iteration(
    monkeypatch, start_clock, fresh, events, spawn
):
    real_check_stuck = rollups._check_stuck
    calls = 0

    def _fails_once(passes, active_since, now) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("check broke")
        real_check_stuck(passes, active_since, now)

    monkeypatch.setattr(rollups, "_check_stuck", _fails_once)
    clock = start_clock(_MONDAY_10_CT)
    probe = _Probe("never_lands")

    task = spawn(rollups._heartbeat_watch([probe.rollup_pass]))
    await clock.run_for(ROLLUP_STUCK_S + 3 * _MINUTE)

    ((_template, kwargs),) = _only(events, _LOOP_FAILED)
    assert kwargs["params"] == ("heartbeat", "RuntimeError: check broke")
    assert not task.done()
    assert calls == 19  # one a minute through 10:18, the failed one included
    assert len(_only(events, _STUCK)) == 1  # first seen at 10:01, over the limit at 10:17


async def test_run_rollups_survives_a_raising_is_active_in_both_loops(
    monkeypatch, start_clock, fresh, events, spawn
):
    def _raises(_now: datetime) -> bool:
        raise ValueError("bad is_active")

    clock = start_clock(_MONDAY_10_CT)
    broken = _Probe("broken", active=_raises)
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [broken.rollup_pass])

    task = spawn(run_rollups(None))
    await clock.run_for(3 * _MINUTE)

    sources = sorted(kwargs["params"][0] for _t, kwargs in _only(events, _LOOP_FAILED))
    assert sources == ["heartbeat:broken", "scheduler:broken"]
    assert not task.done()


async def test_a_cancel_is_not_taken_for_a_loop_failure(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    task = spawn(rollups._scheduler_loop([_Probe().rollup_pass]))
    await clock.run_for(_MINUTE)

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=2)

    assert events == []


# ----------------------------------------------------------------------
# Net flow into flow_data (Task 8): the labels, when one is ready, and the pass
#
# The pass reads and writes through ``rollups.db.fetch`` and ``rollups.db.execute``,
# which ``flow_db`` replaces with an in-memory stand-in for the two tables it touches
# (``ws_net_flow_per_ticker`` and ``flow_data``). No SQL runs: the stand-in plays what
# the statement is meant to do, so the tests that name the SQL text pin the parts a
# stand-in cannot (the strict ``<``, ``created_at``, the conflict clause, the casts).
# ----------------------------------------------------------------------

_DAY = date(2026, 12, 14)  # a Monday
_HALF_DAY = date(2026, 12, 24)  # an early close, 13:00 ET
_HOLIDAY = date(2026, 12, 25)
_CUTOFF = timedelta(seconds=90)  # the owner's pick, 2026-12-14
_WHOLE = timedelta(minutes=5)  # a pre-open label's whole window
_STALE = "net-flow source %s is stale: newest tick %s, over %d s old"
_BEHIND = "net-flow source %s is falling behind: newest label %s, but %s should be written"
_GAP = "net-flow source %s has a row for label %s but none for the later label %s"


def _et(hour: int, minute: int = 0, second: int = 0, *, day: date = _DAY) -> datetime:
    """An ET wall-clock time on ``day``, as a UTC instant."""
    return datetime(day.year, day.month, day.day, hour, minute, second, tzinfo=_ET).astimezone(UTC)


def _secs(seconds: float) -> timedelta:
    return timedelta(seconds=seconds)


def _ticks(start: datetime, end: datetime, step_s: int = 10) -> list[datetime]:
    out: list[datetime] = []
    stamp = start
    while stamp <= end:
        out.append(stamp)
        stamp += _secs(step_s)
    return out


class _FlowDb:
    """``ws_net_flow_per_ticker`` and ``flow_data`` behind ``db.fetch`` and ``db.execute``.

    ``ticks`` maps a ticker to its tick stamps. With a ``clock`` a tick is visible once
    ``lag`` has passed since its stamp, so a stream "lands" as the clock moves; without
    one every tick is visible. ``rows`` maps (source, session date) to the labels in
    ``flow_data``. ``execute`` plays the INSERT: a label gets a row when a visible tick
    lies in [session start, label + cutoff), and an existing row is left alone.
    """

    def __init__(self) -> None:
        self.ticks: dict[str, list[datetime]] = {}
        self.rows: dict[tuple[str, date], set[datetime]] = {}
        self.calls: list[tuple[str, str, tuple]] = []  # (fetch or execute, sql, args)
        self.at: list[datetime | None] = []  # the clock at each call
        self.clock: Callable[[], datetime] | None = None
        self.lag = _secs(1)
        self.fail_writes: dict[str, Exception] = {}  # by flow_data source
        self.fail_reads: Exception | None = None
        self.before_write: Callable[[tuple], None] | None = None

    def _visible(self, ticker: str) -> list[datetime]:
        stamps = self.ticks.get(ticker, [])
        if self.clock is None:
            return stamps
        return [s for s in stamps if s + self.lag <= self.clock()]

    def _record(self, kind: str, sql: str, args: tuple) -> None:
        self.calls.append((kind, sql, args))
        self.at.append(self.clock() if self.clock else None)

    async def fetch(self, _label: str, sql: str, *args):
        self._record("fetch", sql, args)
        if self.fail_reads is not None:
            raise self.fail_reads
        if sql == rollups.NET_FLOW_PRESENT_SQL:
            day, source = args
            return [{"label": lab} for lab in sorted(self.rows.get((source, day), ()))]
        if sql == rollups.NET_FLOW_NEWEST_TICK_SQL:
            (tickers,) = args
            # One row per ticker asked for, NULL for a ticker with no tick: what the
            # LEFT JOIN LATERAL returns.
            newest = [(t, self._visible(t)) for t in tickers]
            return [{"ticker": t, "newest": max(v) if v else None} for t, v in newest]
        raise AssertionError(f"an unexpected read: {sql!r}")

    async def execute(self, _label: str, sql: str, *args) -> str:
        self._record("execute", sql, args)
        assert sql == rollups.NET_FLOW_INSERT_SQL, f"an unexpected write: {sql!r}"
        day, labels, source, tickers, session_start, cutoff = args
        if source in self.fail_writes:
            raise self.fail_writes[source]
        if self.before_write is not None:
            self.before_write(args)
        present = self.rows.setdefault((source, day), set())
        visible = [stamp for ticker in tickers for stamp in self._visible(ticker)]
        written = 0
        for lab in labels:
            if lab not in present and any(session_start <= t < lab + cutoff for t in visible):
                present.add(lab)
                written += 1
        return f"INSERT 0 {written}"

    @property
    def writes(self) -> list[tuple]:
        """The args of every INSERT, in order."""
        return [args for kind, _sql, args in self.calls if kind == "execute"]

    def reads_of(self, sql: str) -> list[tuple]:
        return [args for kind, s, args in self.calls if kind == "fetch" and s == sql]


@pytest.fixture
def flow_db(monkeypatch) -> _FlowDb:
    fake = _FlowDb()
    monkeypatch.setattr(rollups.db, "fetch", fake.fetch)
    monkeypatch.setattr(rollups.db, "execute", fake.execute)
    return fake


@pytest.fixture
def failure_logs(monkeypatch) -> list[dict]:
    """Every throttled warning the module logs, as its keyword arguments.

    The project logger sets ``propagate=False``, so ``caplog`` never sees it; the throttle
    is replaced on its own instance, so no window hides a second line.
    """
    out: list[dict] = []
    monkeypatch.setattr(rollups.rate_limited_log, "warning", lambda **kw: out.append(kw))
    return out


def _net_flow(mark: Callable[[], datetime | None] = lambda: None) -> RollupPass:
    (net_flow,) = [p for p in build_passes(mark) if p.name == "net_flow"]
    return net_flow


def _labels_through(at: datetime, day: date = _DAY) -> set[datetime]:
    """The labels due by ``at``: what ``flow_data`` holds if the pass kept up to then."""
    return {label for label, _cutoff in rollups.due_labels(day, at)}


def _all_tickers() -> list[str]:
    """Every ticker a source is summed from: SPY, QQQ, SPX and SPXW."""
    return [ticker for tickers in rollups.NET_FLOW_SOURCES.values() for ticker in tickers]


def _stream(flow_db: _FlowDb, start: datetime, end: datetime) -> None:
    """A tick every 10 s on every ticker."""
    for ticker in _all_tickers():
        flow_db.ticks[ticker] = _ticks(start, end)


def test_net_flow_constants_are_the_owners_picks():
    picked = (
        rollups.NET_FLOW_SOURCES,
        rollups.NET_FLOW_CUTOFF,
        rollups.NET_FLOW_SESSION_START,
        rollups.NET_FLOW_FIRST_LABEL,
        rollups.NET_FLOW_FIRST_LIVE_RUN,
        rollups.NET_FLOW_FINAL_SWEEP_CT,
    )
    assert picked == (
        {"spy_flow": ("SPY",), "qqq_flow": ("QQQ",), "spx_flow": ("SPX", "SPXW")},
        timedelta(seconds=90),
        "et_midnight",
        time(7, 30),  # 06:30 CT
        time(9, 26),
        time(17, 0),
    )
    knobs = (rollups.SETTLE_S, rollups.MAX_WAIT_S, rollups.STALE_TICK_S, rollups.BEHIND_S)
    assert knobs == (5, 180, 120, 600)


# ----------------------------------------------------------------------
# due_labels: which labels there are, and with what cutoff
# ----------------------------------------------------------------------


def test_first_label_is_net_flow_first_label(monkeypatch):
    labels = rollups.due_labels(_DAY, _et(23))

    assert labels[0][0] == _et(7, 30)  # 06:30 CT, where the REST rows begin
    assert labels[0][0] == datetime.combine(_DAY, rollups.NET_FLOW_FIRST_LABEL, tzinfo=_ET)

    monkeypatch.setattr(rollups, "NET_FLOW_FIRST_LABEL", time(8, 0))

    assert rollups.due_labels(_DAY, _et(23))[0][0] == _et(8, 0)


def test_labels_run_every_five_minutes_through_the_close_label():
    labels = [label for label, _cutoff in rollups.due_labels(_DAY, _et(23))]

    assert labels[-1] == _et(16, 0)
    assert len(labels) == 103  # 07:30 through 16:00
    assert all(b - a == timedelta(minutes=5) for a, b in itertools.pairwise(labels))


def test_a_label_is_due_once_its_cutoff_has_passed():
    assert (_et(10), _CUTOFF) not in rollups.due_labels(_DAY, _et(10, 1, 29))
    assert (_et(10), _CUTOFF) in rollups.due_labels(_DAY, _et(10, 1, 30))


def test_pre_open_labels_use_the_whole_window():
    cutoffs = dict(rollups.due_labels(_DAY, _et(9, 30)))

    assert cutoffs[_et(9, 15)] == _WHOLE  # its window closed before the cron's first run
    assert cutoffs[_et(9, 20)] == _WHOLE  # 09:20 + 5 min = 09:25, before 09:26
    assert cutoffs[_et(9, 25)] == _CUTOFF  # 09:25 + 5 min is 09:30, after 09:26
    assert _et(9, 30) not in cutoffs  # not due until 09:31:30
    assert cutoffs[_et(7, 30)] == _WHOLE


def test_a_label_whose_window_closes_at_the_first_live_run_is_a_whole_window(monkeypatch):
    # "L + 5 min <= the first live run": equal counts.
    monkeypatch.setattr(rollups, "NET_FLOW_FIRST_LIVE_RUN", time(9, 25))

    cutoffs = dict(rollups.due_labels(_DAY, _et(9, 30)))

    assert cutoffs[_et(9, 20)] == _WHOLE
    assert cutoffs[_et(9, 25)] == _CUTOFF


def test_half_day_labels_end_at_early_close():
    labels = rollups.due_labels(_HALF_DAY, _et(23, day=_HALF_DAY))

    assert labels[-1][0] == _et(13, 0, day=_HALF_DAY)
    assert labels[0][0] == _et(7, 30, day=_HALF_DAY)


@pytest.mark.parametrize("day", [_HOLIDAY, date(2026, 12, 12)])  # Christmas, a Saturday
def test_no_labels_on_a_holiday_or_a_weekend(day):
    assert rollups.due_labels(day, _et(23, day=day)) == []


# ----------------------------------------------------------------------
# ready: the spec's two rules
# ----------------------------------------------------------------------

_LABEL = _et(10, 0)
_BOUNDARY = _LABEL + _CUTOFF  # 10:01:30


@pytest.mark.parametrize(
    ("newest_after_boundary_s", "expected"), [(5, True), (4.9, False), (60, True), (-30, False)]
)
def test_label_ready_by_stream_progress(newest_after_boundary_s, expected):
    newest = _BOUNDARY + _secs(newest_after_boundary_s)

    assert rollups.ready(_LABEL, _CUTOFF, newest, _BOUNDARY + _secs(30), None) is expected


def test_label_with_no_tick_at_all_is_not_ready_by_stream_progress():
    assert rollups.ready(_LABEL, _CUTOFF, None, _BOUNDARY + _secs(30), None) is False


def test_label_ready_by_max_wait_once_the_writer_is_past_the_cutoff():
    quiet = _BOUNDARY - timedelta(minutes=1)  # this ticker went quiet
    waited = _BOUNDARY + _secs(180)

    assert rollups.ready(_LABEL, _CUTOFF, quiet, waited, _BOUNDARY) is True  # mark at the cutoff
    assert rollups.ready(_LABEL, _CUTOFF, None, waited, _BOUNDARY + _secs(60)) is True
    # Not waited the whole 180 s yet, whatever the mark says.
    assert rollups.ready(_LABEL, _CUTOFF, quiet, waited - _secs(1), _BOUNDARY + _secs(60)) is False


def test_not_ready_by_max_wait_while_the_mark_is_behind():
    long_after = _BOUNDARY + timedelta(minutes=10)

    # A backlog: the handler has written nothing stamped at the cutoff yet.
    assert rollups.ready(_LABEL, _CUTOFF, None, long_after, _BOUNDARY - _secs(1)) is False
    # No mark at all (after a restart) is never satisfied.
    assert rollups.ready(_LABEL, _CUTOFF, None, long_after, None) is False


def test_final_sweep_ignores_the_mark_after_1700_ct():
    label = _et(15, 55)
    quiet = _et(15, 50)
    just_before = datetime(2026, 12, 14, 16, 59, 59, tzinfo=_CT)
    sweep = datetime(2026, 12, 14, 17, 0, tzinfo=_CT)

    assert rollups.ready(label, _CUTOFF, quiet, just_before, None) is False
    assert rollups.ready(label, _CUTOFF, quiet, sweep, None) is True
    assert rollups.ready(label, _CUTOFF, quiet, sweep, _et(15, 0)) is True  # a mark far behind


# ----------------------------------------------------------------------
# The SQL: casts, the cutoff, created_at, the conflict clause
# ----------------------------------------------------------------------


def _flat(sql: str) -> str:
    return " ".join(sql.split())


def test_every_sql_param_is_cast():
    queries = {
        "insert": rollups.NET_FLOW_INSERT_SQL,
        "present": rollups.NET_FLOW_PRESENT_SQL,
        "newest": rollups.NET_FLOW_NEWEST_TICK_SQL,
    }
    for name, sql in queries.items():
        assert re.findall(r"\$\d+(?!\d)(?!::)", sql) == [], f"{name} has an uncast parameter"
    # The insert's six parameters, each cast to the type the plan names. ``$4`` is the
    # source's list of tickers.
    for cast in ("$1::date", "$2::timestamptz[]", "$3::text", "$4::text[]"):
        assert cast in rollups.NET_FLOW_INSERT_SQL
    assert "$5::timestamptz" in rollups.NET_FLOW_INSERT_SQL
    assert "$6::interval" in rollups.NET_FLOW_INSERT_SQL
    # The newest-tick read's one parameter is that same list.
    assert "$1::text[]" in rollups.NET_FLOW_NEWEST_TICK_SQL


def test_the_insert_joins_on_any_of_the_sources_tickers():
    sql = _flat(rollups.NET_FLOW_INSERT_SQL)

    assert "ON t.ticker = ANY($4::text[])" in sql
    assert "t.ticker = $4" not in sql  # the single-ticker join is gone


def test_the_newest_tick_read_keeps_the_backward_scan_per_ticker_and_one_row_each():
    sql = _flat(rollups.NET_FLOW_NEWEST_TICK_SQL)

    # One lateral probe per ticker (ORDER BY ts DESC LIMIT 1 rides the covering unique
    # index backward), and a LEFT join so a ticker with no tick still returns its row.
    assert "FROM unnest($1::text[]) AS k(ticker) LEFT JOIN LATERAL (" in sql
    assert "WHERE t.ticker = k.ticker ORDER BY t.ts DESC LIMIT 1" in sql
    assert sql.endswith(") n ON true")
    assert "MIN(" not in sql.upper()  # SQL MIN skips NULLs and would lose the no-tick case


def test_tick_at_cutoff_excluded():
    sql = _flat(rollups.NET_FLOW_INSERT_SQL)

    # A tick exactly at label + cutoff belongs to the next label: the upper bound is
    # strict, and the lower bound (the session start) is not.
    assert "t.ts < l.label + $6::interval" in sql
    assert "t.ts <= " not in sql
    assert "t.ts >= $5::timestamptz" in sql


def test_insert_is_on_conflict_do_nothing():
    sql = _flat(rollups.NET_FLOW_INSERT_SQL)

    assert sql.endswith("ON CONFLICT (date, timestamp, source) DO NOTHING")
    assert "DO UPDATE" not in sql


def test_insert_names_the_flow_data_columns_in_order():
    sql = _flat(rollups.NET_FLOW_INSERT_SQL)

    assert sql.startswith(
        "INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at) SELECT"
    )
    assert "SUM(t.net_call_prem), SUM(t.net_put_prem), SUM(t.net_call_vol + t.net_put_vol)" in sql
    assert "FROM unnest($2::timestamptz[]) AS l(label) JOIN ws_net_flow_per_ticker t" in sql
    assert "GROUP BY l.label" in sql


# ----------------------------------------------------------------------
# The pass: what it reads and writes
# ----------------------------------------------------------------------


async def test_pre_open_labels_are_written_with_their_own_cutoff_in_two_statements(
    start_clock, flow_db
):
    start_clock(_et(9, 30))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(9, 40))

    await _net_flow().run(_et(9, 30))

    spy_writes = [args for args in flow_db.writes if args[2] == "spy_flow"]
    assert [(a[1][0], a[1][-1], len(a[1]), a[5]) for a in spy_writes] == [
        (_et(7, 30), _et(9, 20), 23, _WHOLE),  # the 09:15 label among them: a whole window
        (_et(9, 25), _et(9, 25), 1, _CUTOFF),
    ]
    assert {(a[0], a[2], a[4]) for a in spy_writes} == {
        (_DAY, "spy_flow", _et(0, 0))  # the session starts at ET midnight
    }
    assert {tuple(a[3]) for a in spy_writes} == {("SPY",)}


async def test_a_source_is_read_then_written_then_read_again(start_clock, flow_db):
    start_clock(_et(9, 30))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(9, 40))

    await _net_flow().run(_et(9, 30))

    spy_calls = flow_db.calls[:5]
    assert [(kind, sql) for kind, sql, _args in spy_calls] == [
        ("fetch", rollups.NET_FLOW_PRESENT_SQL),
        ("fetch", rollups.NET_FLOW_NEWEST_TICK_SQL),
        ("execute", rollups.NET_FLOW_INSERT_SQL),
        ("execute", rollups.NET_FLOW_INSERT_SQL),
        ("fetch", rollups.NET_FLOW_PRESENT_SQL),  # which of them got a row
    ]
    assert spy_calls[0][2] == (_DAY, "spy_flow")
    assert spy_calls[1][2] == (["SPY"],)  # the tickers go as a list, even a source's one
    assert type(spy_calls[0][2][0]) is date  # a date, not a datetime


async def test_many_labels_go_in_one_statement_with_created_at_label_plus_cutoff(
    start_clock, flow_db
):
    start_clock(_et(11, 0, 30))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(11, 0))
    flow_db.rows[("spy_flow", _DAY)] = _labels_through(_et(9, 30))  # up to 09:25 is there

    await _net_flow().run(_et(11, 0, 30))

    (write,) = flow_db.writes
    assert write[1] == [_et(9, 30) + timedelta(minutes=5 * k) for k in range(18)]  # to 10:55
    assert write[5] == _CUTOFF
    # Each row's created_at is its label + the cutoff, in the select list's last place.
    assert re.search(r"l\.label \+ \$6::interval\s+FROM unnest\(\$2", rollups.NET_FLOW_INSERT_SQL)


async def test_late_fill_after_restart(start_clock, flow_db):
    # The service restarted at 11:00:30: its handler has flushed nothing yet (no mark),
    # and flow_data has the labels through 10:00. The ticks the last process stored,
    # and the new ones, are in the table.
    start_clock(_et(11, 0, 30))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(11, 0, 29))
    flow_db.rows[("spy_flow", _DAY)] = _labels_through(_et(10, 1, 30))  # through 10:00

    await _net_flow(lambda: None).run(_et(11, 0, 30))

    (write,) = flow_db.writes
    assert write[1] == [_et(10, 5) + timedelta(minutes=5 * k) for k in range(11)]  # to 10:55


async def test_missing_close_label_filled_after_close(start_clock, flow_db):
    start_clock(_et(16, 30))
    _stream(flow_db, _et(7, 0), _et(16, 0, 10))  # the feed stopped just after the close
    for source in rollups.NET_FLOW_SOURCES:
        flow_db.rows[(source, _DAY)] = _labels_through(_et(16, 0))  # through 15:55

    # The writer has gone on to 16:20 (other tickers), so rule (b) holds.
    await _net_flow(lambda: _et(16, 20)).run(_et(16, 30))

    assert [(a[2], a[1]) for a in flow_db.writes] == [
        ("spy_flow", [_et(16, 0)]),
        ("qqq_flow", [_et(16, 0)]),
        ("spx_flow", [_et(16, 0)]),
    ]
    assert _et(16, 0) in flow_db.rows[("spy_flow", _DAY)]
    assert _et(16, 0) in flow_db.rows[("spx_flow", _DAY)]


async def test_session_done_once_the_close_label_is_present(start_clock, flow_db):
    start_clock(_et(16, 10))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(16, 20))  # QQQ, SPX and SPXW have none
    net_flow = _net_flow()

    await net_flow.run(_et(16, 10))

    assert _et(16, 0) in flow_db.rows[("spy_flow", _DAY)]
    first_run = len(flow_db.calls)

    await net_flow.run(_et(16, 11))

    # Only QQQ and SPX (not done: no tick, no mark) are asked about; SPY makes no db call.
    # The tickers travel as a list, so SPY's read is the argument ``["SPY"]``.
    new_calls = flow_db.calls[first_run:]
    assert new_calls
    assert all("spy_flow" not in args and ["SPY"] not in args for _k, _s, args in new_calls)
    assert any(["QQQ"] in args for _k, _s, args in new_calls)
    assert any(["SPX", "SPXW"] in args for _k, _s, args in new_calls)


async def test_a_present_close_label_does_not_finish_a_source_with_a_gap(start_clock, flow_db):
    # The REST cron left the close label and a gap at 10:00, and the stream died at
    # 09:00: the gap is not ready (no tick past it, no mark), so the source is not done.
    start_clock(_et(16, 10))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(9, 0))
    flow_db.rows[("spy_flow", _DAY)] = _labels_through(_et(16, 10)) - {_et(10, 0)}
    net_flow = _net_flow()
    await net_flow.run(_et(16, 10))
    first_run = len(flow_db.calls)

    await net_flow.run(_et(16, 11))

    assert any("spy_flow" in args for _k, _s, args in flow_db.calls[first_run:])  # asked again
    assert _et(10, 0) not in flow_db.rows[("spy_flow", _DAY)]

    # At 17:00 CT the wall clock alone readies it: written, and the source is done.
    sweep = datetime(2026, 12, 14, 17, 0, tzinfo=_CT)
    await net_flow.run(sweep)

    assert _et(10, 0) in flow_db.rows[("spy_flow", _DAY)]
    after_sweep = len(flow_db.calls)
    await net_flow.run(sweep + timedelta(minutes=1))
    assert not any("spy_flow" in args for _k, _s, args in flow_db.calls[after_sweep:])


async def test_a_session_with_every_source_done_makes_no_db_call(start_clock, flow_db):
    start_clock(_et(16, 10))
    _stream(flow_db, _et(7, 0), _et(16, 20))
    net_flow = _net_flow()
    await net_flow.run(_et(16, 10))
    first_run = len(flow_db.calls)

    await net_flow.run(_et(16, 11))
    await net_flow.run(_et(17, 0))

    assert len(flow_db.calls) == first_run


async def test_empty_ready_label_is_not_retried(start_clock, flow_db):
    # The service rejoined at 09:31:40: the 09:25 and 09:30 windows hold no tick, and no
    # replay will bring one. Each is tried once, then never again.
    start_clock(_et(9, 45))
    flow_db.ticks["SPY"] = _ticks(_et(9, 31, 40), _et(9, 50))
    net_flow = _net_flow()

    await net_flow.run(_et(9, 45))
    await net_flow.run(_et(9, 46))
    await net_flow.run(_et(9, 47))  # the 09:45 label comes due

    tried = [lab for args in flow_db.writes if args[2] == "spy_flow" for lab in args[1]]
    assert tried.count(_et(9, 25)) == 1
    assert tried.count(_et(9, 30)) == 1
    assert tried.count(_et(7, 30)) == 1  # the pre-open windows are empty too
    assert tried.count(_et(9, 35)) == 1  # a label with ticks is written, and so not tried again
    assert tried.count(_et(9, 45)) == 1
    assert _et(9, 25) not in flow_db.rows[("spy_flow", _DAY)]  # and nothing was written for it


async def test_next_wake_does_not_spin_on_labels_marked_empty(start_clock, flow_db):
    # Both streams start at 09:31:40, so every label before 09:35 holds no tick: tried once,
    # marked empty, and not a reason to wake every 5 s from then on.
    start_clock(_et(9, 50))
    _stream(flow_db, _et(9, 31, 40), _et(9, 50))
    net_flow = _net_flow()

    await net_flow.run(_et(9, 50))

    assert _et(9, 25) not in flow_db.rows[("spy_flow", _DAY)]
    assert _et(9, 45) in flow_db.rows[("spy_flow", _DAY)]
    # Nothing waits: the next wake is the 09:50 label's cutoff, 09:51:30.
    assert net_flow.next_wake(_et(9, 50)) == _et(9, 51, 30)


async def test_next_wake_at_a_labels_cutoff_is_the_5s_wake(start_clock, flow_db):
    start_clock(_et(10, 1, 20))
    _stream(flow_db, _et(7, 0), _et(10, 1, 20))
    net_flow = _net_flow()

    await net_flow.run(_et(10, 1, 20))  # every label through 09:55 is written

    assert net_flow.next_wake(_et(10, 1, 20)) == _et(10, 1, 30)  # the 10:00 label's cutoff
    assert net_flow.next_wake(_et(10, 1, 29)) == _et(10, 1, 30)
    # At the cutoff the label is due, and waits to be ready.
    assert net_flow.next_wake(_et(10, 1, 30)) == _et(10, 1, 35)


async def test_a_label_another_writer_filled_meanwhile_is_not_marked_empty(start_clock, flow_db):
    start_clock(_et(10, 3))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(10, 3))
    flow_db.rows[("spy_flow", _DAY)] = _labels_through(_et(9, 57))  # through 09:55
    net_flow = _net_flow()

    def _other_generation_writes_it(_args: tuple) -> None:
        # The second daemon generation of a deploy handoff gets there first.
        flow_db.rows[("spy_flow", _DAY)].add(_et(10, 0))

    flow_db.before_write = _other_generation_writes_it
    await net_flow.run(_et(10, 3))

    assert net_flow.run.__self__._empty == set()  # it has a row, so it is not empty


_NET_FLOW_SOURCE_NAMES = ["spy_flow", "qqq_flow", "spx_flow"]  # spx_flow's insert gets two tickers


@pytest.mark.parametrize("failing", _NET_FLOW_SOURCE_NAMES)
async def test_one_source_failing_does_not_stop_the_others(start_clock, flow_db, failing):
    start_clock(_et(10, 3))
    _stream(flow_db, _et(7, 0), _et(10, 3))
    flow_db.fail_writes[failing] = RuntimeError("insert broke")

    with pytest.raises(RuntimeError, match="insert broke"):
        await _net_flow().run(_et(10, 3))

    for source in _NET_FLOW_SOURCE_NAMES:
        if source == failing:
            assert flow_db.rows.get((source, _DAY), set()) == set()  # the failing one wrote nothing
        else:
            assert _et(10, 0) in flow_db.rows[(source, _DAY)]  # every other source still rolled


@pytest.mark.parametrize("failing", _NET_FLOW_SOURCE_NAMES)
async def test_a_failing_net_flow_write_is_reported_by_name_through_the_scheduler(
    start_clock, fresh, events, spawn, flow_db, failure_logs, failing
):
    clock = start_clock(_et(10, 3))
    _stream(flow_db, _et(7, 0), _et(10, 3))
    flow_db.fail_writes[failing] = RuntimeError("insert broke")
    fresh.rollup_last_success["net_flow"] = _et(9, 55)  # the last good run

    spawn(run_rollups(lambda: None))
    await clock.run_for(10)  # the runs at 10:03:00, 10:03:05 and 10:03:10, each failing

    # The pass is reported failed, once, under its own name; it is not counted a success.
    (failed,) = _only(events, _FAILED)
    assert failed[1]["tags"] == {
        "component": "rollups",
        "alert": "rollup_failed",
        "source": "net_flow",
    }
    assert failed[1]["params"][0] == "net_flow"
    assert failed[1]["params"][1] == "RuntimeError: insert broke"
    assert len(events) == 1
    assert fresh.rollup_last_success["net_flow"] == _et(9, 55)
    # The other sources are rolled in the same run; the failing one has no rows.
    for other in _NET_FLOW_SOURCE_NAMES:
        if other != failing:
            assert _et(10, 0) in flow_db.rows[(other, _DAY)]
    assert flow_db.rows.get((failing, _DAY), set()) == set()
    # The failing source is named in its own log line, each run, ahead of the pass failure.
    source_failed = [kw for kw in failure_logs if kw["kind"] == "net_flow_source_failed"]
    assert len(source_failed) == 3
    assert {kw["key"] for kw in source_failed} == {failing}
    assert {kw["extra"]["source"] for kw in source_failed} == {failing}
    assert {kw["extra"]["err"] for kw in source_failed} == {"insert broke"}
    assert {kw["key"] for kw in failure_logs if kw["kind"] == "pass_failed"} == {"net_flow"}


async def test_a_tick_stamped_ahead_of_the_clock_does_not_ready_a_label(start_clock, flow_db):
    # 10:01:31: the 10:00 label's cutoff (10:01:30) has just passed, and the stream is at
    # 10:01:20. One tick is stamped 3.5 minutes ahead (the handler accepts up to 5). Were
    # the newest tick trusted as stored, it would be well past the cutoff and the label
    # would be frozen early.
    start_clock(_et(10, 1, 31))
    _stream(flow_db, _et(7, 0), _et(10, 1, 20))
    for ticker in _all_tickers():
        flow_db.ticks[ticker].append(_et(10, 5))
    for source in rollups.NET_FLOW_SOURCES:
        flow_db.rows[(source, _DAY)] = _labels_through(_et(10, 0))  # through 09:55
    net_flow = _net_flow()

    await net_flow.run(_et(10, 1, 31))

    assert flow_db.writes == []

    # By the clock the label is 5 s past its cutoff at 10:01:35: the tick counts as then.
    await net_flow.run(_et(10, 1, 35))

    assert {args[2] for args in flow_db.writes} == {"spy_flow", "qqq_flow", "spx_flow"}
    assert _et(10, 0) in flow_db.rows[("spy_flow", _DAY)]


@pytest.mark.parametrize(
    ("broken", "first_written", "first_hole"),
    [
        (_WHOLE, _et(7, 30), _et(7, 35)),
        (_CUTOFF, _et(9, 25), _et(9, 30)),
    ],
    ids=["the whole-window statement", "the 90 s statement"],
)
async def test_a_label_left_empty_after_a_written_one_in_a_statement_raises_the_gap_alarm(
    monkeypatch, start_clock, flow_db, events, broken, first_written, first_hole
):
    # A later label's window holds an earlier one's ticks, so a statement that writes one
    # label and leaves a later label of its own group empty is wrong. Each source runs two
    # statements (the whole windows, then the 90 s labels); one of them is broken here.
    start_clock(_et(10, 3))
    _stream(flow_db, _et(7, 0), _et(10, 3))
    honest = flow_db.execute

    async def _one_statement_writes_only_its_first_label(*args):
        _label, _sql, day, labels, source, _ticker, _start, cutoff = args
        if cutoff != broken:
            return await honest(*args)
        flow_db.rows.setdefault((source, day), set()).add(min(labels))
        return "INSERT 0 1"

    monkeypatch.setattr(rollups.db, "execute", _one_statement_writes_only_its_first_label)

    await _net_flow().run(_et(10, 3))

    gaps = _only(events, _GAP)
    assert len(gaps) == 3  # one alarm per source
    assert {kw["tags"]["source"] for _t, kw in gaps} == {"spy_flow", "qqq_flow", "spx_flow"}
    assert {kw["tags"]["alert"] for _t, kw in gaps} == {"net_flow_gap"}
    assert _event_for(gaps, "spy_flow")["params"] == (
        "spy_flow",
        first_written.isoformat(),
        first_hole.isoformat(),
    )


async def test_labels_empty_before_the_first_written_one_raise_no_gap_alarm(
    start_clock, flow_db, events
):
    # The stream joined late: every label before 09:35 holds no tick. That is the normal
    # empty label, and it comes before the written ones.
    start_clock(_et(10, 3))
    _stream(flow_db, _et(9, 31, 40), _et(10, 3))

    await _net_flow().run(_et(10, 3))

    assert _et(9, 30) not in flow_db.rows[("spy_flow", _DAY)]
    assert _et(9, 35) in flow_db.rows[("spy_flow", _DAY)]
    assert events == []


@pytest.mark.parametrize("session_start", ["et_midnight", "rth_open"])
async def test_session_start_comes_from_the_constant(
    monkeypatch, start_clock, flow_db, session_start
):
    monkeypatch.setattr(rollups, "NET_FLOW_SESSION_START", session_start)
    start_clock(_et(10, 3))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(10, 3))

    await _net_flow().run(_et(10, 3))

    expected = {"et_midnight": _et(0, 0), "rth_open": _et(9, 30)}[session_start]
    assert {args[4] for args in flow_db.writes} == {expected}


async def test_a_read_that_raises_surfaces_and_writes_nothing(start_clock, flow_db):
    start_clock(_et(10, 3))
    _stream(flow_db, _et(7, 0), _et(10, 3))
    flow_db.fail_reads = ConnectionError("neon is down")

    with pytest.raises(ConnectionError, match="neon is down"):
        await _net_flow().run(_et(10, 3))

    assert flow_db.writes == []


async def test_state_older_than_today_is_evicted(start_clock, flow_db):
    start_clock(_et(16, 10))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(16, 20))  # QQQ and SPX are quiet all day
    net_flow = _net_flow(lambda: _et(16, 20))  # the writer is past the close
    state = net_flow.run.__self__
    await net_flow.run(_et(16, 10))
    # Each of the three is keyed by the session date, so each has Monday in it.
    assert {day for _src, day in state._done} == {_DAY}
    assert {day for _src, day, _label in state._empty} == {_DAY}  # their labels hold no tick
    assert {day for _src, day in state._present} == {_DAY}

    tuesday = date(2026, 12, 15)
    start_clock(_et(9, 30, day=tuesday))
    await net_flow.run(_et(9, 30, day=tuesday))

    assert all(day >= tuesday for _src, day in state._done)
    assert all(day >= tuesday for _src, day, _label in state._empty)
    assert all(day >= tuesday for _src, day in state._present)


# ----------------------------------------------------------------------
# The pass's hours, and next_wake
# ----------------------------------------------------------------------


@pytest.mark.parametrize(
    ("at", "active"),
    [
        (_et(9, 29, 59), False),  # before the open
        (_et(9, 30), True),  # the open
        (datetime(2026, 12, 14, 17, 29, 59, tzinfo=_CT), True),
        (datetime(2026, 12, 14, 17, 30, tzinfo=_CT), False),  # 17:30 CT: the pass is over
        (datetime(2026, 12, 12, 10, 0, tzinfo=_CT), False),  # a Saturday
        (datetime(2026, 12, 25, 10, 0, tzinfo=_CT), False),  # Christmas
        (datetime(2026, 12, 15, 2, 0, tzinfo=_CT), False),  # 02:00 CT, Neon's sleep
        (datetime(2026, 12, 14, 18, 0, tzinfo=_CT), False),
    ],
)
def test_no_pass_on_holiday_or_after_1730_ct(at, active):
    assert _net_flow().is_active(at) is active


async def test_next_wake_every_5s_while_a_label_waits(start_clock, flow_db):
    start_clock(_et(10, 1, 31))
    _stream(flow_db, _et(7, 0), _et(10, 1, 20))  # the stream is a little behind
    for source in rollups.NET_FLOW_SOURCES:
        flow_db.rows[(source, _DAY)] = _labels_through(_et(10, 0))  # through 09:55
    net_flow = _net_flow()
    now = _et(10, 1, 31)

    await net_flow.run(now)

    # The 10:00 label was due at 10:01:30 and cannot be ready yet.
    assert net_flow.next_wake(now) == now + _secs(5)

    for ticker in _all_tickers():
        flow_db.ticks[ticker].append(_et(10, 1, 40))
    later = _et(10, 1, 41)
    await net_flow.run(later)

    assert _et(10, 0) in flow_db.rows[("spy_flow", _DAY)]
    # Nothing waits: the next wake is the 10:05 label's cutoff, 10:06:30.
    assert net_flow.next_wake(later) == _et(10, 6, 30)


async def test_next_wake_asks_for_nothing_early_once_every_source_is_done(start_clock, flow_db):
    start_clock(_et(16, 10))
    _stream(flow_db, _et(7, 0), _et(16, 20))
    net_flow = _net_flow()
    now = _et(16, 10)
    await net_flow.run(now)

    assert net_flow.next_wake(now) >= now + timedelta(hours=1)


async def test_scheduler_wakes_every_5s_while_a_label_waits_and_writes_it(
    start_clock, fresh, events, spawn, flow_db
):
    clock = start_clock(_et(10, 0, 30))
    flow_db.clock = lambda: clock.now
    _stream(flow_db, _et(7, 0), _et(10, 5))
    for source in rollups.NET_FLOW_SOURCES:
        flow_db.rows[(source, _DAY)] = _labels_through(_et(10, 0, 30))  # through 09:55

    spawn(run_rollups(lambda: None))
    await clock.run_for(100)  # to 10:02:10

    # When the pass looked at SPY's labels: each run once, though a run that writes looks
    # again after the write.
    spy_reads = [
        at
        for (kind, sql, args), at in zip(flow_db.calls, flow_db.at, strict=True)
        if kind == "fetch" and sql == rollups.NET_FLOW_PRESENT_SQL and args[1] == "spy_flow"
    ]
    runs = [at for at, _same in itertools.groupby(spy_reads)]
    # Each minute; then, from the 10:00 label's cutoff (10:01:30), every 5 s until a tick
    # stamped 5 s past it (10:01:40, landed at 10:01:41) is stored: written at 10:01:45.
    assert runs == [
        _et(10, 0, 30),
        _et(10, 1, 0),
        _et(10, 1, 30),
        _et(10, 1, 35),
        _et(10, 1, 40),
        _et(10, 1, 45),
        _et(10, 2, 0),
    ]
    written_at = [
        at
        for (kind, _s, _a), at in zip(flow_db.calls, flow_db.at, strict=True)
        if kind == "execute"
    ]
    assert written_at == [_et(10, 1, 45)] * 3  # SPY, QQQ and SPX
    assert fresh.rollup_last_success["net_flow"] == _et(10, 2, 0)
    assert events == []


async def test_net_flow_off_when_no_mark(start_clock, fresh, events, spawn, flow_db):
    assert "net_flow" not in [p.name for p in build_passes(None)]
    clock = start_clock(_MONDAY_10_CT)

    spawn(run_rollups(None))
    await clock.run_for(ROLLUP_STUCK_S + 5 * _MINUTE)

    # No net-flow pass, and the trade-volume passes have no window open at 10:00 CT: so no
    # run, and no heartbeat alarm for a pass that never succeeds.
    assert flow_db.calls == []
    assert fresh.rollup_last_success == {}
    assert events == []


# ----------------------------------------------------------------------
# The two alarms
# ----------------------------------------------------------------------


async def test_no_behind_alarm_on_the_first_run_at_the_open(start_clock, flow_db, events):
    start_clock(_et(9, 30))
    _stream(flow_db, _et(7, 0), _et(9, 40))

    # The handler has a mark: without one the alarm would wait, whatever the labels say.
    await _net_flow(lambda: _et(9, 30)).run(_et(9, 30))

    # The pre-open labels were due long before the pass began; its first run writes them
    # before it judges, so nothing is behind.
    assert _et(9, 25) in flow_db.rows[("spy_flow", _DAY)]
    assert events == []


async def test_no_behind_alarm_while_no_label_is_due_yet(monkeypatch, start_clock, flow_db, events):
    # Were the first label at the open itself, nothing is due until 09:34:30, and a pass
    # with nothing resolved yet must not read that as "behind".
    monkeypatch.setattr(rollups, "NET_FLOW_FIRST_LABEL", time(9, 30))
    start_clock(_et(9, 30))

    # With a mark, so the quiet comes from the clock and not from the missing mark.
    await _net_flow(lambda: _et(9, 30)).run(_et(9, 30))

    assert _only(events, _BEHIND) == []


async def test_behind_alarm_silent_until_first_label_due(monkeypatch, start_clock, flow_db, events):
    # A dead stream, and the first label at 09:30. Its cutoff is 09:31:30, and it is due
    # for the alarm 180 s after that. The baseline for "nothing resolved yet" is the
    # label before it, 09:25, and the alarm needs a gap of more than 600 s.
    monkeypatch.setattr(rollups, "NET_FLOW_FIRST_LABEL", time(9, 30))
    start_clock(_et(9, 30))
    # The handler wrote once, at the open, and no label has reached its cutoff since.
    net_flow = _net_flow(lambda: _et(9, 30))

    for now in (_et(9, 34, 29), _et(9, 34, 30), _et(9, 39, 30), _et(9, 44, 29)):
        await net_flow.run(now)
    # 09:30 is due for the alarm at 09:34:30, but it is 300 s over the baseline. 09:35 is
    # exactly 600 s over it: not more than BEHIND_S. 09:40 is not due for the alarm yet.
    assert _only(events, _BEHIND) == []

    await net_flow.run(_et(9, 44, 30))  # 09:40 is: 900 s over the 09:25 baseline

    fired = _only(events, _BEHIND)
    assert sorted(kwargs["params"][0] for _t, kwargs in fired) == [
        "qqq_flow",
        "spx_flow",
        "spy_flow",
    ]
    spy = _event_for(fired, "spy_flow")
    assert spy["params"] == ("spy_flow", _et(9, 25).isoformat(), _et(9, 40).isoformat())
    assert spy["tags"] == {"component": "rollups", "alert": "net_flow_behind", "source": "spy_flow"}
    assert spy["level"] == "warning"

    for now in (_et(9, 50), _et(10, 30)):  # once per source per session
        await net_flow.run(now)
    assert len(_only(events, _BEHIND)) == 3


async def test_behind_alarm_compares_with_the_newest_written_label(start_clock, flow_db, events):
    # The stream stops at 10:02, so the labels through 10:00 are written, and 10:05 on
    # cannot be ready: nothing is stored past 10:02, and the mark (the handler's last
    # write, 10:02) is short of those labels' cutoffs.
    start_clock(_et(10, 0))
    _stream(flow_db, _et(7, 0), _et(10, 2))
    net_flow = _net_flow(lambda: _et(10, 2))

    await net_flow.run(_et(10, 3))
    assert _et(10, 0) in flow_db.rows[("spy_flow", _DAY)]
    assert _only(events, _BEHIND) == []

    await net_flow.run(_et(10, 19, 30))  # 10:15 should be written; the newest is 10:00

    fired = _only(events, _BEHIND)
    assert len(fired) == 3
    spy = _event_for(fired, "spy_flow")
    assert spy["params"] == ("spy_flow", _et(10, 0).isoformat(), _et(10, 15).isoformat())


async def test_an_empty_label_counts_as_resolved_for_the_behind_alarm(start_clock, flow_db, events):
    # QQQ and SPX are quiet all day while the writer (other tickers) has reached 10:30.
    # Rule (b) makes their labels ready, and none has a tick: each is marked empty, which
    # is as resolved as a written row. Counting only written rows would call them behind.
    start_clock(_et(10, 30))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(10, 30))

    await _net_flow(lambda: _et(10, 30)).run(_et(10, 30))

    assert flow_db.rows.get(("qqq_flow", _DAY), set()) == set()  # nothing written for QQQ
    assert flow_db.rows.get(("spx_flow", _DAY), set()) == set()  # nor for SPX
    assert _only(events, _BEHIND) == []
    assert [kw["params"][0] for _t, kw in _only(events, _STALE)] == [
        "qqq_flow",
        "spx_flow",
    ]  # they are quiet


async def test_stale_alarm_silent_until_open_plus_stale_tick_s(start_clock, flow_db, events):
    start_clock(_et(9, 31))
    _stream(flow_db, _et(7, 0), _et(9, 25))  # the feed went quiet at 09:25
    net_flow = _net_flow()

    await net_flow.run(_et(9, 31, 59))
    assert _only(events, _STALE) == []

    await net_flow.run(_et(9, 32))  # open + STALE_TICK_S

    fired = _only(events, _STALE)
    assert sorted(kwargs["params"][0] for _t, kwargs in fired) == [
        "qqq_flow",
        "spx_flow",
        "spy_flow",
    ]
    spy = _event_for(fired, "spy_flow")
    assert spy["params"] == ("spy_flow", _et(9, 25).isoformat(), 120)
    assert spy["tags"] == {"component": "rollups", "alert": "net_flow_stale", "source": "spy_flow"}

    for now in (_et(9, 33), _et(11, 0)):  # once per source per session
        await net_flow.run(now)
    assert len(_only(events, _STALE)) == 3


async def test_stale_alarm_reports_a_source_with_no_tick_at_all(start_clock, flow_db, events):
    start_clock(_et(9, 40))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(9, 40))  # QQQ and SPX never sent one

    await _net_flow().run(_et(9, 40))

    fired = _only(events, _STALE)
    assert sorted(kwargs["params"] for _t, kwargs in fired) == [
        ("qqq_flow", "none", 120),
        ("spx_flow", "none", 120),
    ]


@pytest.mark.parametrize(("age_s", "fires"), [(120, False), (121, True)])
async def test_stale_alarm_needs_a_tick_older_than_the_limit(
    start_clock, flow_db, events, age_s, fires
):
    start_clock(_et(10, 0))
    now = _et(10, 0)
    _stream(flow_db, _et(7, 0), now - _secs(age_s))

    await _net_flow().run(now)

    assert bool(_only(events, _STALE)) is fires


async def test_each_alarm_fires_again_on_the_next_session(start_clock, flow_db, events):
    # A dead stream: the stale and the falling-behind alarm, for each of three sources.
    # The handler wrote once at 07:00, long before any label's cutoff, and has not since.
    net_flow = _net_flow(lambda: _et(7, 0))
    start_clock(_et(10, 0))
    await net_flow.run(_et(10, 0))
    assert len(events) == 6

    tuesday = date(2026, 12, 15)
    start_clock(_et(10, 0, day=tuesday))
    await net_flow.run(_et(10, 0, day=tuesday))

    assert len(events) == 12


@pytest.mark.parametrize(
    ("day", "close_hour"), [(_DAY, 16), (_HALF_DAY, 13)], ids=["full day", "early close"]
)
async def test_no_alarm_after_close(start_clock, flow_db, events, day, close_hour):
    # A dead stream all day (the handler's last write was at 07:00): both alarms fire right
    # up to the close, and not after it.
    start_clock(_et(close_hour - 1, 59, 59, day=day))
    net_flow = _net_flow(lambda: _et(7, 0, day=day))

    await net_flow.run(_et(close_hour - 1, 59, 59, day=day))
    assert {kw["tags"]["alert"] for _t, kw in events} == {"net_flow_stale", "net_flow_behind"}

    events.clear()
    rollups._fired.clear()
    await net_flow.run(_et(close_hour, 0, day=day))
    await net_flow.run(_et(close_hour, 30, day=day))

    assert events == []


# ----------------------------------------------------------------------
# spx_flow: one source summed from two tickers (SPX and SPXW)
#
# REST's ``SPX`` net-premium ticks are both chains, so the source reads two tickers of
# ``ws_net_flow_per_ticker``. Its newest tick is the oldest of the two, which makes a label
# wait for the slower ticker and one stalled ticker raise the stale alarm.
# ----------------------------------------------------------------------

_SPX = ["SPX", "SPXW"]
_NEWEST_NOW = _et(10, 1, 31)


async def test_spx_flow_sums_spx_and_spxw(start_clock, flow_db):
    start_clock(_et(10, 3))
    _stream(flow_db, _et(7, 0), _et(10, 3))

    await _net_flow().run(_et(10, 3))

    spx_writes = [args for args in flow_db.writes if args[2] == "spx_flow"]
    assert spx_writes
    assert [args[3] for args in spx_writes] == [_SPX] * len(spx_writes)  # a list, not a tuple
    # SPY and QQQ still read one ticker each.
    assert {tuple(a[3]) for a in flow_db.writes if a[2] == "spy_flow"} == {("SPY",)}
    assert {tuple(a[3]) for a in flow_db.writes if a[2] == "qqq_flow"} == {("QQQ",)}
    # The statement joins every ticker of the list, and the newest-tick read is one statement.
    assert "ON t.ticker = ANY($4::text[])" in _flat(rollups.NET_FLOW_INSERT_SQL)
    assert flow_db.reads_of(rollups.NET_FLOW_NEWEST_TICK_SQL).count((_SPX,)) == 1


@pytest.mark.parametrize(
    ("rows", "expected"),
    [
        pytest.param([("SPX", _et(10, 1, 20)), ("SPXW", None)], None, id="a NULL from the join"),
        pytest.param([("SPX", _et(10, 1, 20))], None, id="a ticker with no row"),
        pytest.param([], None, id="no rows at all"),
        pytest.param(
            [("SPX", _et(10, 1, 20)), ("SPXW", _et(10, 1, 10))],
            _et(10, 1, 10),
            id="the oldest of the two",
        ),
        pytest.param(
            [("SPXW", _et(10, 1, 10)), ("SPX", _et(10, 1, 20))],
            _et(10, 1, 10),
            id="whatever order the rows come in",
        ),
        pytest.param(
            [("SPX", _et(10, 5)), ("SPXW", _et(10, 1, 10))],
            _et(10, 1, 10),
            id="one ahead of the clock",
        ),
        pytest.param(
            [("SPX", _et(10, 5)), ("SPXW", _et(10, 6))],
            _NEWEST_NOW,
            id="both ahead of the clock are held to it",
        ),
    ],
)
async def test_newest_is_none_when_one_ticker_has_no_tick(monkeypatch, rows, expected):
    # The oldest of the tickers' newest ticks, each capped at ``now``; None when any ticker
    # has no tick (a missing row or a NULL), which SQL's MIN would skip.
    async def fetch(_label: str, sql: str, *args):
        assert sql == rollups.NET_FLOW_NEWEST_TICK_SQL
        assert args == (_SPX,)
        return [{"ticker": ticker, "newest": newest} for ticker, newest in rows]

    monkeypatch.setattr(rollups.db, "fetch", fetch)

    assert await rollups._read_newest_tick(("SPX", "SPXW"), _NEWEST_NOW) == expected


async def test_label_waits_for_the_slower_ticker(start_clock, flow_db):
    # The 10:00 label's cutoff is 10:01:30, so rule (a) wants both tickers' newest tick at
    # 10:01:35 or later. SPXW is past it; SPX is one second short.
    now = _et(10, 3)  # before the 180 s of rule (b)
    start_clock(now)
    for source in rollups.NET_FLOW_SOURCES:
        flow_db.rows[(source, _DAY)] = _labels_through(_et(10, 0))  # through 09:55
    for ticker in ("SPY", "QQQ", "SPXW"):
        flow_db.ticks[ticker] = _ticks(_et(7, 0), _et(10, 2))
    flow_db.ticks["SPX"] = [*_ticks(_et(7, 0), _et(10, 1, 20)), _et(10, 1, 34)]
    net_flow = _net_flow()

    await net_flow.run(now)

    assert {args[2] for args in flow_db.writes} == {"spy_flow", "qqq_flow"}  # not spx_flow
    assert _et(10, 0) not in flow_db.rows[("spx_flow", _DAY)]
    assert net_flow.next_wake(now) == now + _secs(5)  # the label still waits

    flow_db.ticks["SPX"].append(_et(10, 1, 35))  # SETTLE_S past the cutoff
    later = _et(10, 3, 5)
    await net_flow.run(later)

    assert [args[1] for args in flow_db.writes if args[2] == "spx_flow"] == [[_et(10, 0)]]
    assert _et(10, 0) in flow_db.rows[("spx_flow", _DAY)]
    assert net_flow.next_wake(later) == _et(10, 6, 30)


async def test_a_ticker_with_no_tick_holds_the_label_and_the_alarm_says_none(
    start_clock, flow_db, events
):
    # SPX ticks all day and SPXW never has: the source has no newest tick, so rule (a)
    # never readies a label, and the stale alarm names none.
    now = _et(10, 3)
    start_clock(now)
    flow_db.ticks["SPX"] = _ticks(_et(7, 0), now)
    flow_db.rows[("spx_flow", _DAY)] = _labels_through(_et(10, 0))  # through 09:55

    await _net_flow().run(now)

    assert [args for args in flow_db.writes if args[2] == "spx_flow"] == []
    assert _event_for(_only(events, _STALE), "spx_flow")["params"] == ("spx_flow", "none", 120)


@pytest.mark.parametrize("stalled", ["SPX", "SPXW"])
async def test_stale_alarm_when_one_ticker_is_stale(start_clock, flow_db, events, stalled):
    # One ticker stopped three minutes ago and the other ticks on: the source's newest
    # tick is the older one, so the source is stale. SPY and QQQ are not.
    now = _et(10, 0)
    start_clock(now)
    _stream(flow_db, _et(7, 0), now)
    flow_db.ticks[stalled] = _ticks(_et(7, 0), now - _secs(180))

    await _net_flow().run(now)

    ((_t, kwargs),) = _only(events, _STALE)
    assert kwargs["params"] == ("spx_flow", flow_db.ticks[stalled][-1].isoformat(), 120)


async def test_spx_pre_open_labels_resolve_empty_without_alarm(start_clock, flow_db, events):
    # The first SPX and SPXW ticks of a session come at 08:30:02 CT (09:30:02 ET), so the
    # 06:30-08:25 CT labels (07:30-09:25 ET) hold no tick. SPY and QQQ have pre-open flow.
    start_clock(_et(9, 30))
    _stream(flow_db, _et(7, 0), _et(9, 40))
    flow_db.ticks["SPX"] = []
    flow_db.ticks["SPXW"] = []
    net_flow = _net_flow(lambda: _et(9, 30))  # the handler has been writing other tickers
    state = net_flow.run.__self__
    pre_open = {label for label, _cutoff in rollups.due_labels(_DAY, _et(9, 30))}
    assert len(pre_open) == 24

    await net_flow.run(_et(9, 30))  # 08:30:00 CT, two seconds before the first tick

    # No newest tick today: rule (b) readies each label, and none has a tick, so each is
    # marked empty. Nothing is written for SPX, and nothing alarms.
    assert {lab for source, _d, lab in state._empty if source == "spx_flow"} == pre_open
    assert flow_db.rows.get(("spx_flow", _DAY), set()) == set()
    assert events == []

    for ticker in ("SPX", "SPXW"):
        flow_db.ticks[ticker] = _ticks(_et(9, 30, 2), _et(9, 40))
    await net_flow.run(_et(9, 40))

    # 08:30 CT onward is written; the 08:25 CT label (window closed at 09:26:30 ET) is not.
    assert flow_db.rows[("spx_flow", _DAY)] == {_et(9, 30), _et(9, 35)}
    assert events == []  # no gap, stale or falling-behind alarm


async def test_no_behind_alarm_before_the_handler_has_a_mark(start_clock, flow_db, events):
    # uw-stream restarts at 08:29:58 CT. SPX and SPXW have no tick today: their newest is
    # the previous session's, so rule (a) cannot ready a pre-open label, and rule (b) needs
    # the handler's mark. With no mark nothing can resolve, which is not "falling behind".
    start_clock(_et(9, 30))
    _stream(flow_db, _et(7, 0), _et(9, 40))  # SPY and QQQ resolve through rule (a)
    friday = date(2026, 12, 11)
    for ticker in _SPX:
        flow_db.ticks[ticker] = [_et(15, 59, day=friday)]
    mark: list[datetime | None] = [None]
    net_flow = _net_flow(lambda: mark[0])

    await net_flow.run(_et(9, 30))  # the 08:30 CT run: no mark

    assert _only(events, _BEHIND) == []
    assert events == []
    assert flow_db.rows.get(("spx_flow", _DAY), set()) == set()
    assert net_flow.next_wake(_et(9, 30)) == _et(9, 30, 5)  # the labels still wait

    mark[0] = _et(9, 30, 5)  # the handler's first flush
    await net_flow.run(_et(9, 30, 10))

    # Now (b) holds: the pre-open labels resolve empty, still without an alarm.
    state = net_flow.run.__self__
    assert {lab for source, _d, lab in state._empty if source == "spx_flow"} == {
        label for label, _cutoff in rollups.due_labels(_DAY, _et(9, 30))
    }
    assert events == []


async def test_a_handler_that_never_writes_is_the_stale_alarms_case(start_clock, flow_db, events):
    # No tick and no mark all morning: the stale alarm says so for every source, and the
    # falling-behind alarm, which waits for a mark, stays quiet.
    start_clock(_et(10, 0))

    await _net_flow().run(_et(10, 0))

    assert _only(events, _BEHIND) == []
    stale = _only(events, _STALE)
    assert sorted(kwargs["params"][0] for _t, kwargs in stale) == [
        "qqq_flow",
        "spx_flow",
        "spy_flow",
    ]


# ----------------------------------------------------------------------
# Trade volume into strike_trade_volume (Task 12): the roots, the sessions a pass may
# write, and the two passes
#
# The passes read through ``rollups.db.fetch`` (the presence probe) and write through
# ``rollups.db.execute_in_transaction``, which ``tv_db`` replaces with an in-memory
# stand-in for ``strike_trade_volume``. No SQL runs, so the tests that name the SQL text
# pin what a stand-in cannot: the casts, ``canceled``, the conflict clause, the bounds.
# ----------------------------------------------------------------------

_EVENING = "trade_volume_evening"
_CATCHUP = "trade_volume_catchup"
_TV_FAILED = "trade-volume rollup %s failed for session %s: %s"
_TV_EMPTY = "trade-volume rollup %s wrote no rows for session %s, empty labels: %s"
_FRIDAY = date(2026, 12, 11)
_TUESDAY = date(2026, 12, 15)
_API_DIR = Path(__file__).resolve().parents[2] / "api"


def _api_source(relative: str) -> str:
    """A TypeScript file under api/, or a skip where api/ is absent (the Docker build context)."""
    path = _API_DIR / relative
    if not path.is_file():
        pytest.skip(f"{path} not present (partial checkout)")
    return path.read_text(encoding="utf-8")


def _bounds(day: date) -> tuple[datetime, datetime]:
    bounds = session_bounds(day)
    assert bounds is not None, f"{day} is not a trading day"
    return bounds


class _TradeVolumeDb:
    """``strike_trade_volume`` behind ``db.fetch`` (the probes) and ``db.execute_in_transaction``.

    ``rows`` holds (ticker, ts) of each row in the table. ``execute_in_transaction`` plays
    what the 17 statements are meant to do, one row at the session open per label (command
    tag ``INSERT 0 1``), once the queued ``failures`` (one per call) and ``fail_always``
    have not raised: a raise writes nothing, as a rollback leaves nothing.

    A label in ``zero_labels`` writes nothing and answers ``INSERT 0 0``: its tape was
    empty. If it is also in ``raced_labels`` its row is in the table all the same, as when
    another writer got there between the first probe and the transaction. ``counts`` sets
    the row count of a label that writes (default 1). ``calls`` is every db call in
    order, as ("fetch", sql, args) or ("transaction", label, statements).
    ``fail_probe`` makes the first (is the session written) probe raise, and
    ``fail_labels_probe`` the follow-up one (which labels have rows). ``timeouts`` is the
    ``timeout`` of each ``execute_in_transaction`` call: None when it asked for none, which
    leaves the statements the pool's ``command_timeout``. ``settings`` is the ``settings``
    of each call, copied: None when it asked for none. The call returns one (command tag,
    seconds) per statement, as the real one does: ``seconds`` is what each label took
    (default 0.5), and a raise from the call, a failed ``set_config`` among them, writes
    nothing.
    """

    def __init__(self) -> None:
        self.rows: list[tuple[str, datetime]] = []
        self.calls: list[tuple] = []
        self.timeouts: list[float | None] = []
        self.settings: list[dict[str, str] | None] = []
        self.seconds: dict[str, float] = {}
        self.transactions: list[list[tuple[str, tuple]]] = []
        self.transaction_at: list[datetime] = []
        self.failures: list[Exception] = []
        self.fail_always: Exception | None = None
        self.fail_probe: Exception | None = None
        self.fail_labels_probe: Exception | None = None
        self.zero_labels: set[str] = set()
        self.raced_labels: set[str] = set()
        self.counts: dict[str, int] = {}
        self.clock: Callable[[], datetime] | None = None

    async def fetch(self, _label: str, sql: str, *args):
        self.calls.append(("fetch", sql, args))
        tickers, open_utc, close_utc = args
        in_session = {t for t, ts in self.rows if open_utc <= ts < close_utc}
        if sql == rollups.TRADE_VOLUME_PRESENT_SQL:
            if self.fail_probe is not None:
                raise self.fail_probe
            return [{"present": 1}] if in_session & set(tickers) else []
        assert sql == rollups.TRADE_VOLUME_LABELS_WITH_ROWS_SQL, f"an unexpected read: {sql!r}"
        if self.fail_labels_probe is not None:
            raise self.fail_labels_probe
        return [{"label": t} for t in tickers if t in in_session]

    async def execute_in_transaction(
        self,
        label: str,
        statements,
        *,
        timeout: float | None = None,
        settings: Mapping[str, str] | None = None,
    ) -> list[tuple[str, float]]:
        statements = [(sql, tuple(params)) for sql, params in statements]
        self.calls.append(("transaction", label, statements))
        self.transactions.append(statements)
        self.timeouts.append(timeout)
        self.settings.append(None if settings is None else dict(settings))
        if self.clock is not None:
            self.transaction_at.append(self.clock())
        if self.fail_always is not None:
            raise self.fail_always
        if self.failures:
            raise self.failures.pop(0)
        results: list[tuple[str, float]] = []
        for sql, params in statements:
            assert sql == rollups.TRADE_VOLUME_INSERT_SQL, f"an unexpected write: {sql!r}"
            label_ticker, _underlyings, open_utc, _close, _roots = params
            seconds = self.seconds.get(label_ticker, 0.5)
            if label_ticker in self.zero_labels:
                results.append(("INSERT 0 0", seconds))
                if label_ticker in self.raced_labels:
                    self.rows.append((label_ticker, open_utc))
                continue
            self.rows.append((label_ticker, open_utc))
            results.append((f"INSERT 0 {self.counts.get(label_ticker, 1)}", seconds))
        return results

    @property
    def fetches(self) -> list[tuple]:
        return [c for c in self.calls if c[0] == "fetch"]


@pytest.fixture
def tv_db(monkeypatch) -> _TradeVolumeDb:
    fake = _TradeVolumeDb()
    monkeypatch.setattr(rollups.db, "fetch", fake.fetch)
    monkeypatch.setattr(rollups.db, "execute_in_transaction", fake.execute_in_transaction)
    return fake


def _tv_passes() -> dict[str, RollupPass]:
    """Both trade-volume passes of one ``build_passes`` call, so they share their state."""
    return {p.name: p for p in build_passes(None)}


# ---- the roots, and what the TypeScript side says ----------------------


def test_roots_drift_matches_strike_iv_tickers():
    src = _api_source("_lib/constants.ts")
    match = re.search(r"STRIKE_IV_TICKERS\s*=\s*\[(.*?)\]", src, re.DOTALL)
    assert match, "STRIKE_IV_TICKERS array not found in the TS file"
    body = re.sub(r"//[^\n]*", "", match.group(1))
    ts_labels = re.findall(r"'([A-Z0-9]+)'", body)

    assert len(ts_labels) == 17
    assert set(rollups.STRIKE_TRADE_VOLUME_ROOTS) == set(ts_labels)


def test_retention_days_matches_ts():
    src = _api_source("_lib/constants.ts")
    match = re.search(r"WS_OPTION_TRADES_RETENTION_DAYS\s*=\s*(\d+)\s*;", src)
    assert match, "WS_OPTION_TRADES_RETENTION_DAYS not found in the TS file"

    assert int(match.group(1)) == rollups.WS_OPTION_TRADES_RETENTION_DAYS


def test_the_labels_are_within_the_lottery_universe():
    # The ``option_trades_lottery`` shorthand joins ``option_trades:<ticker>`` for each of
    # these tickers (``config.Settings.channels``). A label outside the set has no tape
    # unless WS_CHANNELS names its channel, and would roll empty every day.
    assert set(rollups.STRIKE_TRADE_VOLUME_ROOTS) <= config._LOTTERY_TICKERS


def test_the_sweep_cutoff_formula_has_not_changed():
    # ``_eligible`` is a model of this formula. If it changes, so does the model.
    src = _api_source("cron/cleanup-ws-option-trades.ts")

    assert "(($1::date - INTERVAL '${WS_OPTION_TRADES_RETENTION_DAYS} days') " in src
    assert "AT TIME ZONE 'America/New_York')" in src
    assert "executed_at < ${CUTOFF_SQL}" in src


def test_each_label_folds_its_weekly_root_with_the_monthly_one():
    roots = rollups.STRIKE_TRADE_VOLUME_ROOTS
    folded = {"SPXW": {"SPX", "SPXW"}, "NDXP": {"NDX", "NDXP"}, "RUTW": {"RUT", "RUTW"}}

    assert len(roots) == 17
    for label, label_roots in roots.items():
        assert label_roots == frozenset(folded.get(label, {label}))


# ---- the sessions a pass may write --------------------------------------


def test_eligible_sessions_friday_read_sat_sun_mon():
    # The sweep deletes rows before ET midnight of today - 2: Friday's session is whole on
    # Saturday and Sunday and gone from Monday 00:00 ET.
    assert _FRIDAY in rollups._eligible(_ct(12, 12))  # Saturday noon CT
    assert _FRIDAY in rollups._eligible(_ct(13, 12))  # Sunday noon CT
    # 23:01 CT on Sunday is 00:01 ET on Monday, the minute after the sweep's cutoff.
    assert _FRIDAY not in rollups._eligible(_ct(13, 23, 1))
    assert _FRIDAY in rollups._eligible(_ct(13, 22, 59))  # 22:59 CT is 23:59 ET: whole
    assert list(rollups._eligible(_ct(14, 7))) == []  # Monday morning: Friday gone, Monday open
    assert list(rollups._eligible(_ct(12, 12))) == [date(2026, 12, 10), _FRIDAY]


def test_eligible_sessions_agree_with_the_sweeps_cutoff():
    """Hour by hour over three weeks, with a half day and a holiday in them: a session is
    eligible exactly when the sweep has not touched it and its close + 30 min has passed.
    """

    def swept_before(today: date) -> datetime:
        cutoff_date = today - timedelta(days=rollups.WS_OPTION_TRADES_RETENTION_DAYS)
        return datetime.combine(cutoff_date, time.min, tzinfo=_ET).astimezone(UTC)

    first = datetime(2026, 12, 7, tzinfo=_CT)
    for hour in range(21 * 24):
        now = first + timedelta(hours=hour)
        today = now.astimezone(_ET).date()
        expected = []
        for back in range(6, -1, -1):  # wider than the window, so a wrong bound shows
            day = today - timedelta(days=back)
            bounds = session_bounds(day)
            if bounds is None:
                continue
            if bounds[0] >= swept_before(today) and bounds[1] + timedelta(minutes=30) <= now:
                expected.append(day)
        assert list(rollups._eligible(now)) == expected, now


def test_a_session_is_eligible_from_thirty_minutes_after_its_close():
    close = _bounds(_DAY)[1]
    assert list(rollups._eligible(close + timedelta(minutes=30, seconds=-1))) == []
    assert list(rollups._eligible(close + timedelta(minutes=30))) == [_DAY]

    half_close = _bounds(_HALF_DAY)[1]  # 13:00 ET
    assert _HALF_DAY not in rollups._eligible(half_close + timedelta(minutes=29))
    assert list(rollups._eligible(half_close + timedelta(minutes=30)))[-1] == _HALF_DAY


# ---- the SQL ------------------------------------------------------------


def test_every_trade_volume_sql_param_is_cast():
    queries = {
        "insert": rollups.TRADE_VOLUME_INSERT_SQL,
        "present": rollups.TRADE_VOLUME_PRESENT_SQL,
        "labels with rows": rollups.TRADE_VOLUME_LABELS_WITH_ROWS_SQL,
    }
    for name, sql in queries.items():
        assert re.findall(r"\$\d+(?!\d)(?!::)", sql) == [], f"{name} has an uncast parameter"
    insert = _flat(rollups.TRADE_VOLUME_INSERT_SQL)
    for cast in ("$1::text", "$2::text[]", "$3::timestamptz", "$4::timestamptz", "$5::text[]"):
        assert cast in insert
    for probe in (rollups.TRADE_VOLUME_PRESENT_SQL, rollups.TRADE_VOLUME_LABELS_WITH_ROWS_SQL):
        for cast in ("$1::text[]", "$2::timestamptz", "$3::timestamptz"):
            assert cast in _flat(probe)


def test_insert_has_canceled_false_and_on_conflict_do_nothing():
    sql = _flat(rollups.TRADE_VOLUME_INSERT_SQL)

    assert "AND canceled = FALSE" in sql
    assert sql.endswith("ON CONFLICT (ticker, strike, side, ts) DO NOTHING")
    assert "DO UPDATE" not in sql


def test_insert_is_the_specs_statement():
    sql = _flat(rollups.TRADE_VOLUME_INSERT_SQL)

    assert sql.startswith(
        "INSERT INTO strike_trade_volume "
        "(ticker, strike, side, ts, bid_side_vol, ask_side_vol, mid_vol, total_vol) "
        "SELECT $1::text, round(strike, 2), "
        "CASE option_type WHEN 'C' THEN 'call' ELSE 'put' END, "
        "date_trunc('minute', executed_at),"
    )
    # An explicit NULL into a NOT NULL DEFAULT 0 column raises: the sums are coalesced.
    assert "COALESCE(SUM(size) FILTER (WHERE side = 'bid'), 0)" in sql
    assert "COALESCE(SUM(size) FILTER (WHERE side = 'ask'), 0)" in sql
    # mid_vol keeps the cron's definition, total - ask - bid, so it includes no_side.
    assert (
        "SUM(size) - COALESCE(SUM(size) FILTER (WHERE side = 'ask'), 0) "
        "- COALESCE(SUM(size) FILTER (WHERE side = 'bid'), 0), SUM(size) FROM ws_option_trades"
    ) in sql
    assert "WHERE ticker = ANY($2::text[])" in sql
    # The session is [open, close): a trade at the close belongs to no regular-session minute.
    assert "executed_at >= $3::timestamptz AND executed_at < $4::timestamptz" in sql
    assert "left(option_chain, length(option_chain) - 15) = ANY($5::text[])" in sql
    assert "GROUP BY 2, 3, 4" in sql


def _select_items(sql: str) -> list[str]:
    """The top-level items of the statement's SELECT list, split on commas outside brackets."""
    head = _flat(sql).split(" SELECT ", 1)[1].split(" FROM ", 1)[0]
    items: list[str] = []
    depth = 0
    current = ""
    for char in head:
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
        if char == "," and depth == 0:
            items.append(current.strip())
            current = ""
        else:
            current += char
    items.append(current.strip())
    return items


def test_insert_rounds_the_strike_to_the_target_column_and_groups_on_the_rounded_value():
    # ws_option_trades.strike is NUMERIC(10,3), strike_trade_volume.strike NUMERIC(10,2).
    # Two strikes that differ only in the third decimal would be two groups, then collide on
    # the unique key (ticker, strike, side, ts) once the insert rounds them, and
    # ON CONFLICT DO NOTHING would drop the second group's volume. Rounding in the SELECT
    # and grouping on the rounded value makes them one row.
    items = _select_items(rollups.TRADE_VOLUME_INSERT_SQL)
    sql = _flat(rollups.TRADE_VOLUME_INSERT_SQL)

    assert items[1] == "round(strike, 2)"
    # GROUP BY takes select-list positions: 2, 3, 4 are the rounded strike, side and minute.
    assert "GROUP BY 2, 3, 4" in sql
    assert [items[n - 1] for n in (2, 3, 4)] == [
        "round(strike, 2)",
        "CASE option_type WHEN 'C' THEN 'call' ELSE 'put' END",
        "date_trunc('minute', executed_at)",
    ]
    # No raw strike column is left in the select list or among the grouped items.
    assert "strike" not in [item for item in items if not item.startswith("round(")]


def test_the_probe_looks_for_any_label_ticker_inside_the_session():
    sql = _flat(rollups.TRADE_VOLUME_PRESENT_SQL)

    assert "FROM strike_trade_volume" in sql
    assert "ticker = ANY($1::text[])" in sql
    assert "ts >= $2::timestamptz AND ts < $3::timestamptz" in sql
    assert sql.endswith("LIMIT 1")


def test_the_follow_up_probe_names_the_labels_that_have_rows_inside_the_session():
    sql = _flat(rollups.TRADE_VOLUME_LABELS_WITH_ROWS_SQL)

    # One round trip for every empty label: the label list is unnested, each label asked
    # about with an EXISTS (served by the (ticker, ts DESC) index, ending at the first hit).
    assert "FROM unnest($1::text[]) AS t(label)" in sql
    assert "WHERE EXISTS (" in sql
    assert "FROM strike_trade_volume s WHERE s.ticker = t.label" in sql
    # The session is [open, close), as for the insert and the first probe.
    assert "s.ts >= $2::timestamptz AND s.ts < $3::timestamptz" in sql
    assert sql.startswith("SELECT t.label")


# ---- the windows --------------------------------------------------------


@pytest.mark.parametrize(
    ("at", "active"),
    [
        (_ct(14, 15, 29), False),  # close 15:00 CT + 30 min not yet
        (_ct(14, 15, 30), True),
        (datetime(2026, 12, 14, 17, 29, 59, tzinfo=_CT), True),
        (_ct(14, 17, 30), False),  # 17:30 CT: the window is over
        (_ct(14, 7, 0), False),
        (_ct(12, 16, 0), False),  # a Saturday
        (_ct(25, 16, 0), False),  # Christmas
        (_ct(24, 12, 29), False),  # the half day closes 12:00 CT: 12:30 CT is the first minute
        (_ct(24, 12, 30), True),
    ],
)
def test_the_evening_pass_runs_on_trading_days_from_close_plus_30_min_to_1730_ct(at, active):
    assert _tv_passes()[_EVENING].is_active(at) is active


@pytest.mark.parametrize(
    ("at", "active"),
    [
        (_ct(15, 6, 59), False),
        (_ct(15, 7, 0), True),
        (datetime(2026, 12, 15, 7, 29, 59, tzinfo=_CT), True),
        (_ct(15, 7, 30), False),
        (_ct(15, 10, 0), False),
        (_ct(12, 7, 0), True),  # a Saturday: every day
        (_ct(25, 7, 15), True),  # Christmas
    ],
)
def test_the_catchup_pass_runs_every_day_from_0700_to_0730_ct(at, active):
    assert _tv_passes()[_CATCHUP].is_active(at) is active


@pytest.mark.parametrize("name", [_EVENING, _CATCHUP])
def test_the_trade_volume_passes_ask_for_no_early_wake(name):
    # Each wakes on the UTC minute and keeps its own five-minute cadence.
    now = _ct(14, 15, 30)
    assert _tv_passes()[name].next_wake(now) >= now + timedelta(hours=1)


@pytest.mark.parametrize(
    "start",
    [_ct(12, 12), _ct(15, 2)],
    ids=["Saturday 12:00 CT", "Tuesday 02:00 CT"],
)
async def test_the_real_trade_volume_passes_are_silent_outside_their_windows(
    start_clock, fresh, events, spawn, tv_db, start
):
    # The same hours as ``test_heartbeat_silent_when_no_pass_active``, with the real passes
    # in place of the stub: neither is active, so no db call is made and the heartbeat has
    # no pass to call stuck, for twice the stuck limit.
    clock = start_clock(start)
    passes = _tv_passes()
    assert not any(p.is_active(start) for p in passes.values())

    task = spawn(run_rollups(None))
    await clock.run_for(2 * ROLLUP_STUCK_S)

    assert tv_db.calls == []
    assert events == []
    assert fresh.rollup_last_success == {}
    assert not task.done()


# ---- what a pass writes -------------------------------------------------


async def test_root_folding_and_underlyings_params(start_clock, tv_db):
    now = _ct(14, 15, 30)
    start_clock(now)

    await _tv_passes()[_EVENING].run(now)

    (statements,) = tv_db.transactions
    open_utc, close_utc = _bounds(_DAY)
    by_label = {params[0]: params for _sql, params in statements}
    assert by_label["SPXW"] == ("SPXW", ["SPX", "SPXW"], open_utc, close_utc, ["SPX", "SPXW"])
    assert by_label["NDXP"] == ("NDXP", ["NDX", "NDXP"], open_utc, close_utc, ["NDX", "NDXP"])
    assert by_label["RUTW"] == ("RUTW", ["RUT", "RUTW"], open_utc, close_utc, ["RUT", "RUTW"])
    assert by_label["SPY"] == ("SPY", ["SPY"], open_utc, close_utc, ["SPY"])
    # $2 (the underlyings) and $5 (the roots) are the one set, for every label.
    for label, (_l, underlyings, _o, _c, roots) in by_label.items():
        assert underlyings == roots == sorted(rollups.STRIKE_TRADE_VOLUME_ROOTS[label])


async def test_one_transaction_per_date_with_17_statements(start_clock, tv_db):
    now = _ct(12, 7)  # Saturday: Thursday and Friday are both still inside the window
    start_clock(now)

    await _tv_passes()[_CATCHUP].run(now)

    assert [c[0] for c in tv_db.calls] == ["fetch", "transaction", "fetch", "transaction"]
    assert len(tv_db.transactions) == 2
    for statements, day in zip(tv_db.transactions, [date(2026, 12, 10), _FRIDAY], strict=True):
        assert len(statements) == 17
        assert [params[0] for _sql, params in statements] == list(rollups.STRIKE_TRADE_VOLUME_ROOTS)
        assert {sql for sql, _params in statements} == {rollups.TRADE_VOLUME_INSERT_SQL}
        assert {params[2:4] for _sql, params in statements} == {_bounds(day)}
    assert {c[1] for c in tv_db.calls if c[0] == "transaction"} == {"rollups:trade_volume_insert"}


async def test_the_insert_transaction_gets_its_own_statement_timeout(start_clock, tv_db):
    now = _ct(14, 15, 30)
    start_clock(now)

    await _tv_passes()[_EVENING].run(now)

    # The 17 inserts take 107 to 161 s together and the biggest sits at the pool's 30 s
    # command_timeout, so the transaction asks for more. Only the transaction does: the
    # presence probe is a ``db.fetch``, which takes no timeout and keeps the pool's.
    assert tv_db.timeouts == [rollups.TRADE_VOLUME_STATEMENT_TIMEOUT_S]
    assert rollups.TRADE_VOLUME_STATEMENT_TIMEOUT_S == 120


async def test_the_catchup_pass_gives_each_session_the_same_statement_timeout(start_clock, tv_db):
    now = _ct(12, 7)  # Saturday: Thursday and Friday, one transaction each
    start_clock(now)

    await _tv_passes()[_CATCHUP].run(now)

    assert tv_db.timeouts == [rollups.TRADE_VOLUME_STATEMENT_TIMEOUT_S] * 2


# The planner settings of the insert transaction. With plain index scans and sequential scans
# off, each of the 17 statements reads only its own ticker's rows, through
# ``ws_option_trades_ticker_executed_idx``, instead of walking the whole session by
# ``executed_at`` 17 times over (spec 2026-12-23-trade-volume-ticker-read-design.md). The
# values are written out here, not read from the constant: a changed value is a changed query.
_PLANNER_SETTINGS = {"enable_indexscan": "off", "enable_seqscan": "off"}


async def test_the_planner_settings_are_the_two_the_spec_names():
    assert rollups.TRADE_VOLUME_PLANNER_SETTINGS == _PLANNER_SETTINGS


async def test_the_insert_transaction_turns_off_plain_index_and_sequential_scans(
    start_clock, tv_db
):
    now = _ct(14, 15, 30)
    start_clock(now)

    await _tv_passes()[_EVENING].run(now)

    assert tv_db.settings == [_PLANNER_SETTINGS]


async def test_the_catchup_pass_sets_the_same_planner_settings_for_each_session(start_clock, tv_db):
    now = _ct(12, 7)  # Saturday: Thursday and Friday, one transaction each
    start_clock(now)

    await _tv_passes()[_CATCHUP].run(now)

    assert tv_db.settings == [_PLANNER_SETTINGS] * 2


async def test_the_probe_names_every_label_ticker_and_the_regular_session(start_clock, tv_db):
    now = _ct(14, 15, 30)
    start_clock(now)

    await _tv_passes()[_EVENING].run(now)

    ((_kind, _sql, args),) = tv_db.fetches
    assert args == (list(rollups.STRIKE_TRADE_VOLUME_ROOTS), *_bounds(_DAY))


@pytest.mark.parametrize("hour", [7, 10])
async def test_catchup_never_writes_todays_session(start_clock, tv_db, hour):
    now = _ct(15, hour)  # Tuesday: the session under way, Monday's is the one to catch up
    start_clock(now)
    passes = _tv_passes()

    await passes[_CATCHUP].run(now)
    await passes[_EVENING].run(now)

    (statements,) = tv_db.transactions
    assert {params[2] for _sql, params in statements} == {_bounds(_DAY)[0]}
    assert _bounds(_TUESDAY)[0] not in {params[2] for _s, params in statements}


async def test_the_evening_pass_writes_only_todays_session(start_clock, tv_db):
    # Monday's was missed, and it is the catch-up pass's to write the next morning.
    now = _ct(15, 15, 30)
    start_clock(now)

    await _tv_passes()[_EVENING].run(now)

    (statements,) = tv_db.transactions
    assert {params[2:4] for _sql, params in statements} == {_bounds(_TUESDAY)}


async def test_the_evening_pass_on_a_half_day_writes_with_the_early_close(start_clock, tv_db):
    now = _ct(24, 12, 30)
    start_clock(now)

    await _tv_passes()[_EVENING].run(now)

    (statements,) = tv_db.transactions
    assert {params[2:4] for _sql, params in statements} == {_bounds(_HALF_DAY)}
    assert _bounds(_HALF_DAY)[1] == _et(13, day=_HALF_DAY)


# ---- a date with rows is skipped whole, and not asked about again --------


async def test_date_with_any_row_is_skipped_whole(start_clock, fresh, spawn, tv_db):
    clock = start_clock(_ct(14, 15, 30))
    # One row, for one label, in one regular-session minute: the cutover day's REST rows.
    tv_db.rows = [("MU", _bounds(_DAY)[0] + timedelta(hours=3))]

    spawn(run_rollups(None))
    await clock.run_for(3600)

    assert [c[0] for c in tv_db.calls] == ["fetch"]  # the probe, once; no write, no second look
    assert tv_db.transactions == []
    assert fresh.rollup_last_success[_EVENING] == _ct(14, 16, 30)  # it ran, and succeeded


@pytest.mark.parametrize(
    "offset", [timedelta(minutes=-90), timedelta(0)], ids=["before the open", "at the close"]
)
async def test_a_row_outside_the_regular_session_does_not_count(start_clock, tv_db, offset):
    now = _ct(14, 15, 30)
    start_clock(now)
    open_utc, close_utc = _bounds(_DAY)
    # The REST cron ran from 07:00 CT, so rows before the open exist. A row stamped at the
    # close is no regular-session minute either (the session is [open, close)).
    stamp = open_utc + offset if offset < timedelta(0) else close_utc
    tv_db.rows = [("SPY", stamp)]

    await _tv_passes()[_EVENING].run(now)

    assert len(tv_db.transactions) == 1


async def test_done_date_is_not_queried_again(start_clock, fresh, events, spawn, tv_db):
    clock = start_clock(_ct(14, 15, 30))

    spawn(run_rollups(None))
    await clock.run_for(2 * 3600)  # to 17:30 CT

    # One probe and one write at 15:30 and then nothing, to the end of the window; the
    # runs in between do no work and still count as a success.
    assert [c[0] for c in tv_db.calls] == ["fetch", "transaction"]
    assert fresh.rollup_last_success[_EVENING] == _ct(14, 17, 29)
    assert events == []


async def test_a_date_the_evening_wrote_is_not_asked_about_by_the_catchup(start_clock, tv_db):
    start_clock(_ct(14, 15, 30))
    passes = _tv_passes()
    await passes[_EVENING].run(_ct(14, 15, 30))
    calls_after_the_write = len(tv_db.calls)

    start_clock(_ct(15, 7))
    await passes[_CATCHUP].run(_ct(15, 7))  # Monday is eligible, and done

    assert len(tv_db.calls) == calls_after_the_write


async def test_a_date_the_evening_found_present_is_not_asked_about_by_the_catchup(
    start_clock, tv_db
):
    start_clock(_ct(14, 15, 30))
    tv_db.rows = [("SPY", _bounds(_DAY)[0] + timedelta(hours=2))]
    passes = _tv_passes()
    await passes[_EVENING].run(_ct(14, 15, 30))
    assert len(tv_db.calls) == 1

    start_clock(_ct(15, 7))
    await passes[_CATCHUP].run(_ct(15, 7))

    assert len(tv_db.calls) == 1
    assert tv_db.transactions == []


async def test_state_older_than_the_retention_window_is_evicted(start_clock, tv_db):
    passes = _tv_passes()
    state = passes[_EVENING].run.__self__
    start_clock(_ct(14, 15, 30))
    await passes[_EVENING].run(_ct(14, 15, 30))  # Monday, by the evening pass
    start_clock(_ct(16, 7))
    await passes[_CATCHUP].run(_ct(16, 7))  # Wednesday: Monday still counts, Tuesday is written
    assert {day for _pass, day in state._done} == {_DAY, _TUESDAY}
    fetches_before = len(tv_db.fetches)

    start_clock(_ct(17, 7))
    await passes[_CATCHUP].run(_ct(17, 7))  # Thursday: today - 2 is Tuesday

    # Monday is evicted and Tuesday, the oldest session kept, is not asked about again.
    assert {day for _pass, day in state._done} == {_TUESDAY, date(2026, 12, 16)}
    assert len(tv_db.fetches) == fetches_before + 1  # only Wednesday's probe


# ---- failure: retried every five minutes, alarmed once per session ---------


async def test_evening_retries_until_1730_ct(start_clock, fresh, events, spawn, tv_db):
    clock = start_clock(_ct(14, 15, 30))
    tv_db.clock = lambda: clock.now
    tv_db.fail_always = ConnectionError("neon is down")

    spawn(run_rollups(None))
    await clock.run_for(2 * 3600 + 10 * 60)  # to 17:40 CT

    # One attempt every five minutes from 15:30, the last at 17:25: the window ends at 17:30.
    expected = [_ct(14, 15, 30) + timedelta(minutes=5 * k) for k in range(24)]
    assert expected[-1] == _ct(14, 17, 25)
    assert tv_db.transaction_at == expected
    # A failing pass is not counted a success in the minutes between attempts either, so the
    # heartbeat sees it: the session's alarm, then the heartbeat's, each once. The pass files
    # its own alarm, so ``rollup_failed`` is not sent on top of it.
    assert fresh.rollup_last_success == {}
    assert [t for t, _kw in events].count(_TV_FAILED) == 1
    assert [t for t, _kw in events].count(_FAILED) == 0
    assert [t for t, _kw in events].count(_STUCK) == 1
    assert len(events) == 2


async def test_a_failed_attempt_is_not_a_success_until_one_works(
    start_clock, fresh, events, spawn, tv_db
):
    clock = start_clock(_ct(14, 15, 30))
    tv_db.clock = lambda: clock.now
    tv_db.failures = [ConnectionError("neon is down")]  # the 15:30 attempt only

    spawn(run_rollups(None))
    await clock.run_for(4 * _MINUTE)  # to 15:34, the attempt failed and the minutes since too
    assert fresh.rollup_last_success == {}

    await clock.run_for(2 * _MINUTE)  # to 15:36: the 15:35 attempt wrote the session

    assert tv_db.transaction_at == [_ct(14, 15, 30), _ct(14, 15, 35)]
    assert fresh.rollup_last_success[_EVENING] == _ct(14, 15, 36)
    assert len(tv_db.rows) == 17


async def test_one_attempt_per_five_minute_slot(start_clock, tv_db):
    start_clock(_ct(14, 15, 30))
    tv_db.fail_always = ConnectionError("neon is down")
    evening = _tv_passes()[_EVENING]

    with pytest.raises(ConnectionError):
        await evening.run(_ct(14, 15, 30))
    calls = len(tv_db.calls)
    for minute in (31, 34):
        with pytest.raises(ConnectionError, match="neon is down"):
            await evening.run(_ct(14, 15, minute))  # the slot's failure again, with no db call
    assert len(tv_db.calls) == calls

    with pytest.raises(ConnectionError):
        await evening.run(_ct(14, 15, 35))  # the next slot tries again
    assert len(tv_db.calls) > calls

    # A process that starts mid-slot tries at once.
    restarted = _tv_passes()[_EVENING]
    before = len(tv_db.calls)
    with pytest.raises(ConnectionError):
        await restarted.run(_ct(14, 15, 42))
    assert len(tv_db.calls) > before


async def test_failed_pass_alarms(start_clock, fresh, events, spawn, tv_db):
    clock = start_clock(_ct(14, 15, 30))
    tv_db.fail_always = RuntimeError("insert broke")

    spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    # One failure is one alarm: the session's own, with no ``rollup_failed`` on top of it.
    assert _only(events, _FAILED) == []
    (session_failed,) = _only(events, _TV_FAILED)
    assert session_failed[1]["tags"] == {
        "component": "rollups",
        "alert": "trade_volume_failed",
        "source": _EVENING,
    }
    assert session_failed[1]["params"][:2] == (_EVENING, "2026-12-14")
    assert session_failed[1]["params"][2] == "RuntimeError: insert broke"
    assert fresh.rollup_last_success == {}


async def test_a_statement_timeout_is_alarmed_by_name_and_writes_nothing(
    start_clock, fresh, events, spawn, tv_db
):
    # What the 12-21 evening hit: asyncpg's ``TimeoutError`` (no message) from the insert
    # transaction, once its retries are spent. It must alarm, not read as a success.
    clock = start_clock(_ct(14, 15, 30))
    tv_db.fail_always = TimeoutError()

    spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    (session_failed,) = _only(events, _TV_FAILED)
    assert session_failed[1]["tags"] == {
        "component": "rollups",
        "alert": "trade_volume_failed",
        "source": _EVENING,
    }
    assert session_failed[1]["params"][:2] == (_EVENING, "2026-12-14")
    # The message names the error, not an empty text after the colon.
    assert session_failed[1]["params"][2] == "TimeoutError"
    assert _only(events, _FAILED) == []
    assert tv_db.rows == []
    assert fresh.rollup_last_success == {}


async def test_a_refused_planner_setting_is_alarmed_by_name_and_writes_nothing(
    start_clock, fresh, events, spawn, tv_db
):
    # What a role that may not change ``enable_indexscan`` raises, from the first ``set_config``
    # of the transaction: no insert ran, so nothing was written. The pass must alarm by the
    # error's name, not read as a success or retry silently (R4).
    clock = start_clock(_ct(14, 15, 30))
    tv_db.fail_always = asyncpg.exceptions.InsufficientPrivilegeError(
        'permission denied to set parameter "enable_indexscan"'
    )

    spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    (session_failed,) = _only(events, _TV_FAILED)
    assert session_failed[1]["tags"] == {
        "component": "rollups",
        "alert": "trade_volume_failed",
        "source": _EVENING,
    }
    assert session_failed[1]["params"][:2] == (_EVENING, "2026-12-14")
    assert session_failed[1]["params"][2] == (
        'InsufficientPrivilegeError: permission denied to set parameter "enable_indexscan"'
    )
    assert _only(events, _FAILED) == []
    assert tv_db.rows == []
    assert fresh.rollup_last_success == {}


async def test_the_alarm_is_filed_under_the_session_being_written(start_clock, events, tv_db):
    tv_db.fail_always = RuntimeError("insert broke")
    passes = _tv_passes()

    start_clock(_ct(15, 7))  # Tuesday morning: the catch-up pass works on Monday, D-1
    with pytest.raises(RuntimeError):
        await passes[_CATCHUP].run(_ct(15, 7))
    start_clock(_ct(15, 15, 30))  # Tuesday evening: the evening pass works on Tuesday, D
    with pytest.raises(RuntimeError):
        await passes[_EVENING].run(_ct(15, 15, 30))

    assert {k for k in rollups._fired if k[0] == "trade_volume_failed"} == {
        ("trade_volume_failed", _CATCHUP, _DAY),
        ("trade_volume_failed", _EVENING, _TUESDAY),
    }
    assert [kw["params"][:2] for t, kw in events if t == _TV_FAILED] == [
        (_CATCHUP, "2026-12-14"),
        (_EVENING, "2026-12-15"),
    ]


async def test_a_date_that_fails_does_not_stop_the_next_one(start_clock, events, tv_db):
    now = _ct(12, 7)  # Saturday: Thursday, then Friday
    start_clock(now)
    tv_db.failures = [RuntimeError("thursday broke")]
    catchup = _tv_passes()[_CATCHUP]

    with pytest.raises(RuntimeError, match="thursday broke"):
        await catchup.run(now)

    assert len(tv_db.transactions) == 2  # Friday was still tried, and written
    assert len(tv_db.rows) == 17
    assert [kw["params"][1] for t, kw in events if t == _TV_FAILED] == ["2026-12-10"]

    await catchup.run(_ct(12, 7, 5))  # the next slot: only Thursday is left
    assert len(tv_db.transactions) == 3
    assert len(tv_db.rows) == 34


async def test_a_probe_that_raises_surfaces_and_writes_nothing(start_clock, events, tv_db):
    now = _ct(14, 15, 30)
    start_clock(now)
    tv_db.fail_probe = ConnectionError("neon is down")

    with pytest.raises(ConnectionError, match="neon is down"):
        await _tv_passes()[_EVENING].run(now)

    assert tv_db.transactions == []
    assert [kw["params"][:2] for t, kw in events if t == _TV_FAILED] == [(_EVENING, "2026-12-14")]


async def test_the_throttle_keys_of_the_failure_log_come_from_a_small_closed_set(
    monkeypatch, start_clock, events, tv_db
):
    # ``RateLimitedLogger`` never evicts a key, so a key with the date in it would grow by a
    # key a day for as long as the process runs. The key carries how many days back the
    # session is instead (0 to the retention window), and the date goes in ``extra``.
    keys: list[str] = []
    dates: list[str] = []

    def _record(**kw) -> None:
        keys.append(kw["key"])
        dates.append(kw["extra"]["date"])

    monkeypatch.setattr(rollups.rate_limited_log, "warning", _record)
    tv_db.fail_always = RuntimeError("insert broke")
    passes = _tv_passes()

    for day in range(1, 29):  # four weeks of mornings and evenings, weekends included
        for pass_name, now in (
            (_CATCHUP, datetime(2026, 12, day, 7, 0, tzinfo=_CT)),
            (_EVENING, datetime(2026, 12, day, 15, 30, tzinfo=_CT)),
        ):
            start_clock(now)
            # A run that finds a session fails, and one that finds none (a weekend's evening,
            # a Monday's morning) does not: the failure is the point, either way is fine.
            with contextlib.suppress(RuntimeError):
                await passes[pass_name].run(now)

    allowed = {
        f"{name}:{back}"
        for name in (_EVENING, _CATCHUP)
        for back in range(rollups.WS_OPTION_TRADES_RETENTION_DAYS + 1)
    }
    assert len(set(dates)) > 10  # the dates did vary
    assert keys
    assert set(keys) <= allowed


# ---- a label that rolls empty is alarmed, once a pass and session --------


def _rolled_line(records: list[logging.LogRecord]) -> logging.LogRecord:
    (line,) = [r for r in records if r.getMessage() == "rollups: trade volume rolled"]
    return line


async def test_the_rolled_line_carries_the_row_count_of_every_label_and_the_total(
    start_clock, events, tv_db, service_log_records
):
    now = _ct(14, 15, 30)
    start_clock(now)
    tv_db.counts = {"SPY": 5000, "MU": 7}

    await _tv_passes()[_EVENING].run(now)

    line = _rolled_line(service_log_records)
    expected = dict.fromkeys(rollups.STRIKE_TRADE_VOLUME_ROOTS, 1) | {"SPY": 5000, "MU": 7}
    assert line.rows_by_label == expected
    assert list(line.rows_by_label) == list(rollups.STRIKE_TRADE_VOLUME_ROOTS)
    assert line.rows == 5000 + 7 + 15
    assert line.labels == 17
    assert line.date == "2026-12-14"
    # Every label wrote: nothing to look up, and nothing to alarm.
    assert [c[0] for c in tv_db.calls] == ["fetch", "transaction"]
    assert events == []


async def test_the_rolled_line_carries_the_seconds_of_every_label_in_label_order(
    start_clock, tv_db, service_log_records
):
    now = _ct(14, 15, 30)
    start_clock(now)
    # The biggest label first, as in production; seconds are rounded to one decimal.
    tv_db.seconds = {"SPY": 120.04, "SPXW": 12.34, "MU": 0.06}

    await _tv_passes()[_EVENING].run(now)

    line = _rolled_line(service_log_records)
    assert len(line.elapsed_by_label) == 17
    assert list(line.elapsed_by_label) == list(rollups.STRIKE_TRADE_VOLUME_ROOTS)
    expected = dict.fromkeys(rollups.STRIKE_TRADE_VOLUME_ROOTS, 0.5)
    assert line.elapsed_by_label == expected | {"SPY": 120.0, "SPXW": 12.3, "MU": 0.1}


async def test_one_empty_label_that_the_probe_confirms_alarms_once_naming_it(
    start_clock, fresh, events, tv_db, service_log_records
):
    now = _ct(14, 15, 30)
    start_clock(now)
    tv_db.zero_labels = {"SNDK"}  # its tape was empty: it wrote 0 rows
    evening = _tv_passes()[_EVENING]

    await evening.run(now)  # the pass itself returns: the write worked

    (empty,) = _only(events, _TV_EMPTY)
    assert empty[1]["level"] == "warning"
    assert empty[1]["tags"] == {
        "component": "rollups",
        "alert": "trade_volume_empty_labels",
        "source": _EVENING,
    }
    assert empty[1]["params"] == (_EVENING, "2026-12-14", "SNDK")
    assert len(events) == 1
    # One follow-up probe, for the one label alone, over the session's regular hours.
    (follow_up,) = [c for c in tv_db.fetches if c[1] == rollups.TRADE_VOLUME_LABELS_WITH_ROWS_SQL]
    assert follow_up[2] == (["SNDK"], *_bounds(_DAY))
    # The log shows the count it is: 0 for SNDK, 1 for the other 16.
    line = _rolled_line(service_log_records)
    assert line.rows_by_label["SNDK"] == 0
    assert line.rows == 16

    # The date is done either way: the next slot makes no db call and no second alarm.
    calls = len(tv_db.calls)
    await evening.run(_ct(14, 15, 35))
    assert len(tv_db.calls) == calls
    assert len(events) == 1
    assert ("trade_volume_empty_labels", _EVENING, _DAY) in rollups._fired


async def test_every_label_empty_and_confirmed_is_one_alarm_naming_all_17(
    start_clock, events, tv_db, service_log_records
):
    now = _ct(14, 15, 30)
    start_clock(now)
    tv_db.zero_labels = set(rollups.STRIKE_TRADE_VOLUME_ROOTS)  # the whole feed was down
    evening = _tv_passes()[_EVENING]

    await evening.run(now)

    (empty,) = _only(events, _TV_EMPTY)  # one event, not one for each label
    assert len(events) == 1
    name, session, labels = empty[1]["params"]
    assert (name, session) == (_EVENING, "2026-12-14")
    assert labels.split(", ") == list(rollups.STRIKE_TRADE_VOLUME_ROOTS)
    (follow_up,) = [c for c in tv_db.fetches if c[1] == rollups.TRADE_VOLUME_LABELS_WITH_ROWS_SQL]
    assert follow_up[2] == (list(rollups.STRIKE_TRADE_VOLUME_ROOTS), *_bounds(_DAY))
    line = _rolled_line(service_log_records)
    assert line.rows == 0
    assert set(line.rows_by_label.values()) == {0}
    # A session with no row at all is done too, as the ``_done`` docstring says: the next
    # slot makes no db call and no second alarm.
    calls = len(tv_db.calls)
    await evening.run(_ct(14, 15, 35))
    assert len(tv_db.calls) == calls
    assert len(_only(events, _TV_EMPTY)) == 1


async def test_labels_that_the_probe_finds_present_are_not_alarmed(
    start_clock, events, tv_db, service_log_records
):
    now = _ct(14, 15, 30)
    start_clock(now)
    # Another writer's rows for these two landed after the first probe: the inserts
    # found their keys taken and wrote 0, and the labels are full all the same.
    tv_db.zero_labels = {"MU", "TSM"}
    tv_db.raced_labels = {"MU", "TSM"}
    evening = _tv_passes()[_EVENING]

    await evening.run(now)

    assert events == []
    assert [c[0] for c in tv_db.calls] == ["fetch", "transaction", "fetch"]
    # An info line says so, so the zeros in the rolled line are explained in the log.
    (info,) = [
        r for r in service_log_records if r.getMessage() == "rollups: trade volume labels present"
    ]
    assert info.levelno == logging.INFO
    assert info.rollup == _EVENING
    assert info.date == "2026-12-14"
    assert info.labels_present == ["TSM", "MU"]  # in label order
    # And the date is done.
    calls = len(tv_db.calls)
    await evening.run(_ct(14, 15, 35))
    assert len(tv_db.calls) == calls


async def test_only_the_labels_still_empty_after_the_probe_are_named(start_clock, events, tv_db):
    now = _ct(14, 15, 30)
    start_clock(now)
    tv_db.zero_labels = {"MU", "TSM", "SNDK"}
    tv_db.raced_labels = {"MU"}

    await _tv_passes()[_EVENING].run(now)

    (empty,) = _only(events, _TV_EMPTY)
    assert empty[1]["params"][2] == "TSM, SNDK"  # in label order; MU was written by the other
    (follow_up,) = [c for c in tv_db.fetches if c[1] == rollups.TRADE_VOLUME_LABELS_WITH_ROWS_SQL]
    assert follow_up[2][0] == ["TSM", "SNDK", "MU"]  # the three that wrote 0, in label order


async def test_each_session_with_an_empty_label_gets_its_own_alarm(start_clock, events, tv_db):
    now = _ct(12, 7)  # Saturday: Thursday's session, then Friday's
    start_clock(now)
    tv_db.zero_labels = {"MU"}
    catchup = _tv_passes()[_CATCHUP]

    await catchup.run(now)
    await catchup.run(_ct(12, 7, 5))  # a later slot: both are done, nothing more

    assert [kw["params"] for t, kw in events if t == _TV_EMPTY] == [
        (_CATCHUP, "2026-12-10", "MU"),
        (_CATCHUP, "2026-12-11", "MU"),
    ]
    assert {k for k in rollups._fired if k[0] == "trade_volume_empty_labels"} == {
        ("trade_volume_empty_labels", _CATCHUP, date(2026, 12, 10)),
        ("trade_volume_empty_labels", _CATCHUP, _FRIDAY),
    }


async def test_the_catchup_does_not_alarm_a_session_the_evening_already_alarmed(
    start_clock, events, tv_db
):
    tv_db.zero_labels = {"MU"}
    passes = _tv_passes()
    start_clock(_ct(14, 15, 30))
    await passes[_EVENING].run(_ct(14, 15, 30))
    assert len(_only(events, _TV_EMPTY)) == 1

    start_clock(_ct(15, 7))
    await passes[_CATCHUP].run(_ct(15, 7))  # Monday is done: no write, so no second alarm

    assert len(_only(events, _TV_EMPTY)) == 1


async def test_a_follow_up_probe_that_raises_surfaces_and_the_date_stays_done(
    start_clock, events, tv_db, service_log_records
):
    now = _ct(14, 15, 30)
    start_clock(now)
    tv_db.zero_labels = {"MU"}
    tv_db.fail_labels_probe = ConnectionError("neon is down")
    evening = _tv_passes()[_EVENING]

    with pytest.raises(ConnectionError, match="neon is down"):
        await evening.run(now)

    # The write committed, so the date is done and is not written again; the failure is
    # alarmed by name, and the counts that the probe would have sorted out are in the log.
    assert [kw["params"][:2] for t, kw in events if t == _TV_FAILED] == [(_EVENING, "2026-12-14")]
    assert _only(events, _TV_EMPTY) == []
    assert _rolled_line(service_log_records).rows_by_label["MU"] == 0
    calls = len(tv_db.calls)
    await evening.run(_ct(14, 15, 35))
    assert len(tv_db.calls) == calls


# ----------------------------------------------------------------------
# flow_alerts_watch: alarm when the flow-alerts channel goes quiet while its socket stays up
#
# ``ws_flow_alerts`` is the only source of whale flow, and the channel shares a socket with
# other channels, so the stuck-socket watchdog stays quiet when only flow-alerts stops. The
# clock is the handler's ``last_written_at``, which the pass reads through a mark the way the
# net-flow pass reads ``flushed_through``.
# ----------------------------------------------------------------------

_WATCH = "flow_alerts_watch"
_SILENT = "flow-alerts has written no row for over %d s (newest write, or the start: %s)"
_SILENT_S = 300  # the owner's threshold: five minutes


class _Mark:
    """A stand-in for ``FlowAlertsHandler.last_written_at``: a mark the test moves."""

    def __init__(self, at: datetime | None = None) -> None:
        self.at = at

    def __call__(self) -> datetime | None:
        return self.at


def _watch(mark: Callable[[], datetime | None]) -> RollupPass:
    """The watch pass out of the real list. Build it after the clock starts: it keeps the
    start time."""
    (watch,) = [p for p in build_passes(None, mark) if p.name == _WATCH]
    return watch


def _only_the_watch(monkeypatch, mark: Callable[[], datetime | None]) -> None:
    """Make the watch the whole pass list, so a run across 07:00 or 15:30 CT does not wake
    the trade-volume passes, which read the database."""
    watch = _watch(mark)
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: [watch])


async def test_the_flow_alerts_watch_fires_once_after_more_than_five_minutes_of_no_writes(
    start_clock, events
):
    start_clock(_ct(14, 10))  # Monday 10:00 CT, inside the window: the process starts here
    watch = _watch(_Mark())

    for minute in range(6):  # 10:00 through 10:05: at most five minutes old
        await watch.run(_ct(14, 10, minute))
    assert events == []  # exactly five minutes is not over five minutes

    for minute in (6, 7, 30):
        await watch.run(_ct(14, 10, minute))

    ((template, kwargs),) = events  # one event for the session, however long it stays quiet
    assert template == _SILENT
    assert kwargs == {
        "level": "warning",
        # component=rollups is what routes it to the owner's email (Sentry workflow 6507899)
        "tags": {"component": "rollups", "alert": "flow_alerts_silent", "source": "flow-alerts"},
        "params": (_SILENT_S, "2026-12-14T16:00:00+00:00"),
    }


async def test_a_write_resets_the_flow_alerts_clock(start_clock, events):
    start_clock(_ct(14, 10))
    mark = _Mark()
    watch = _watch(mark)

    await watch.run(_ct(14, 10, 4))  # four minutes of quiet
    mark.at = _ct(14, 10, 4)  # a write
    for minute in range(5, 10):  # up to exactly five minutes after it
        await watch.run(_ct(14, 10, minute))
    assert events == []

    await watch.run(_ct(14, 10, 10))  # six minutes after the write

    ((_template, kwargs),) = events
    assert kwargs["params"] == (_SILENT_S, _ct(14, 10, 4).isoformat())


async def test_the_flow_alerts_clock_starts_at_the_process_start_whatever_the_last_write(
    start_clock, events
):
    # A deploy in mid-session: the new process has not seen a write yet, and an old one is
    # not a reason to alarm at once. The clock counts from the start.
    start_clock(_ct(14, 10))
    watch = _watch(_Mark(_ct(11, 15)))  # last Friday afternoon
    await watch.run(_ct(14, 10))
    await watch.run(_ct(14, 10, 5))
    assert events == []

    await watch.run(_ct(14, 10, 6))

    ((_template, kwargs),) = events
    assert kwargs["params"][1] == "2026-12-14T16:00:00+00:00"  # the start, not Friday


async def test_a_second_session_can_fire_again(start_clock, events):
    start_clock(_ct(14, 10))
    watch = _watch(_Mark())

    await watch.run(_ct(14, 10, 6))
    await watch.run(_ct(14, 11))
    assert len(events) == 1

    await watch.run(_ct(15, 10))  # Tuesday: a new session
    await watch.run(_ct(15, 10, 1))

    assert len(events) == 2


@pytest.mark.parametrize(
    ("when", "active"),
    [
        (datetime(2026, 12, 14, 8, 44, 59, tzinfo=_CT), False),  # open 08:30 CT, +15 min not yet
        (datetime(2026, 12, 14, 8, 45, tzinfo=_CT), True),  # open + 15 minutes
        (datetime(2026, 12, 14, 14, 59, 59, tzinfo=_CT), True),
        (datetime(2026, 12, 14, 15, 0, tzinfo=_CT), False),  # the 16:00 ET close
        (datetime(2026, 12, 12, 10, 0, tzinfo=_CT), False),  # Saturday
        (datetime(2026, 12, 25, 10, 0, tzinfo=_CT), False),  # Christmas
        (datetime(2026, 12, 24, 8, 44, 59, tzinfo=_CT), False),  # half day, before open + 15
        (datetime(2026, 12, 24, 11, 59, 59, tzinfo=_CT), True),
        (datetime(2026, 12, 24, 12, 0, tzinfo=_CT), False),  # the 13:00 ET early close
    ],
    ids=lambda v: v.isoformat() if isinstance(v, datetime) else str(v),
)
def test_the_flow_alerts_watch_is_active_from_open_plus_fifteen_to_the_close(when, active):
    assert _watch(_Mark()).is_active(when.astimezone(UTC)) is active


@pytest.mark.parametrize(
    ("start", "minutes"),
    [
        (datetime(2026, 12, 14, 7, 0, tzinfo=_CT), 104),  # to 08:44 CT: before open + 15
        (datetime(2026, 12, 14, 14, 57, tzinfo=_CT), 32),  # to 15:29 CT: after the close
        (datetime(2026, 12, 12, 10, 0, tzinfo=_CT), 120),  # a Saturday
        (datetime(2026, 12, 25, 10, 0, tzinfo=_CT), 120),  # a holiday
        (datetime(2026, 12, 24, 12, 10, tzinfo=_CT), 60),  # after a half day's early close
    ],
    ids=["before-open-plus-15", "after-the-close", "saturday", "holiday", "after-early-close"],
)
async def test_the_flow_alerts_watch_never_fires_outside_its_window(
    monkeypatch, start_clock, fresh, events, spawn, start, minutes
):
    clock = start_clock(start)
    _only_the_watch(monkeypatch, _Mark())

    spawn(run_rollups(None, _Mark()))
    await clock.run_for(minutes * _MINUTE)

    assert events == []


async def test_the_flow_alerts_watch_fires_the_minute_the_window_opens_on_a_dead_channel(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(datetime(2026, 12, 14, 7, 0, tzinfo=_CT))  # the process is up since 07:00
    _only_the_watch(monkeypatch, _Mark())

    spawn(run_rollups(None, _Mark()))
    await clock.run_for(104 * _MINUTE)  # to 08:44 CT
    assert events == []

    await clock.run_for(_MINUTE)  # 08:45 CT, open + 15 minutes

    assert len(_only(events, _SILENT)) == 1


async def test_an_ordinary_day_at_the_half_days_hour_is_still_inside_the_window(
    monkeypatch, start_clock, fresh, events, spawn
):
    # The control for the early-close row above: Wednesday 12-23 closes at 15:00 CT, so the
    # same 12:10 CT start is inside its window and the silent channel is alarmed.
    clock = start_clock(datetime(2026, 12, 23, 12, 10, tzinfo=_CT))
    _only_the_watch(monkeypatch, _Mark())

    spawn(run_rollups(None, _Mark()))
    await clock.run_for(60 * _MINUTE)

    assert len(_only(events, _SILENT)) == 1


async def test_the_flow_alerts_watch_runs_every_minute_through_the_scheduler(
    start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)

    spawn(run_rollups(None, _Mark()))  # the real pass list, no net-flow mark
    await clock.run_for(5 * _MINUTE)
    assert events == []  # five minutes old, not over
    assert fresh.rollup_last_success[_WATCH] == clock.now  # it ran at 10:05 and succeeded

    await clock.run_for(_MINUTE)  # 10:06: the first wake over five minutes

    assert len(_only(events, _SILENT)) == 1


async def test_the_flow_alerts_watch_fires_again_on_the_next_days_session_through_the_scheduler(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    _only_the_watch(monkeypatch, _Mark())
    spawn(run_rollups(None, _Mark()))

    await clock.run_for(330 * _MINUTE)  # to 15:30 CT Monday, past the close
    assert len(_only(events, _SILENT)) == 1

    await clock.run_for((18 * 60 + 40) * _MINUTE)  # to 10:10 CT Tuesday

    assert len(_only(events, _SILENT)) == 2


async def test_a_mark_that_raises_is_reported_by_name_and_does_not_stop_the_watch(
    start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)

    def _broken() -> datetime | None:
        raise RuntimeError("mark broke")

    task = spawn(run_rollups(None, _broken))
    await clock.run_for(3 * _MINUTE)

    ((_template, kwargs),) = _only(events, _FAILED)
    assert kwargs["params"][0] == _WATCH
    assert kwargs["params"][1] == "RuntimeError: mark broke"
    assert _WATCH not in fresh.rollup_last_success
    assert not task.done()


def test_build_passes_has_the_flow_alerts_watch_first_when_a_flow_alerts_mark_is_given():
    assert [p.name for p in build_passes(None, lambda: None)] == [
        _WATCH,
        "trade_volume_evening",
        "trade_volume_catchup",
    ]
    assert [p.name for p in build_passes(lambda: None, lambda: None)] == [
        _WATCH,
        "net_flow",
        "trade_volume_evening",
        "trade_volume_catchup",
    ]


def test_the_flow_alerts_watch_leaves_the_failure_alarm_to_rollup_failed():
    # It has no alarm of its own for a failure to read the mark: rollup_failed is it.
    (watch,) = [p for p in build_passes(None, lambda: None) if p.name == _WATCH]

    assert watch.own_failure_alarm is False


async def test_run_rollups_logs_once_when_there_is_no_flow_alerts_mark(
    start_clock, fresh, events, spawn, service_log_records
):
    clock = start_clock(_MONDAY_10_CT)

    spawn(run_rollups(None, None))
    await clock.run_for(3 * _MINUTE)

    off = [r for r in service_log_records if "flow-alerts watch is off" in r.getMessage()]
    assert [r.levelno for r in off] == [logging.INFO]


async def test_run_rollups_is_silent_about_the_flow_alerts_watch_when_a_mark_is_given(
    start_clock, fresh, events, spawn, service_log_records
):
    clock = start_clock(_MONDAY_10_CT)

    spawn(run_rollups(None, _Mark()))
    await clock.run_for(_MINUTE)

    assert not [r for r in service_log_records if "flow-alerts watch is off" in r.getMessage()]


async def test_the_flow_alerts_watch_still_fires_once_per_session_through_a_rearm(
    start_clock, events
):
    # The rows watches re-arm when a write lands. The flow-alerts watch does not: a second
    # outage in the same session sends nothing more, as the owner chose (decision 6).
    start_clock(_ct(14, 10))
    mark = _Mark()
    watch = _watch(mark)

    await watch.run(_ct(14, 10, 6))
    assert len(events) == 1

    mark.at = _ct(14, 10, 20)  # a write lands
    await watch.run(_ct(14, 10, 21))
    mark.at = _ct(14, 13)  # and the last write of the second outage
    await watch.run(_ct(14, 13, 1))
    await watch.run(_ct(14, 13, 6))  # more than five minutes after it

    assert len(events) == 1


async def test_the_flow_alerts_watch_still_fires_during_a_hold(start_clock, fresh, events):
    # Decision 7 drops the hold skip for the new watches only. The flow-alerts watch never
    # skipped a hold, and its message carries no held rows.
    start_clock(_ct(14, 10))
    fresh.handler("flow-alerts").held_rows = 40
    watch = _watch(_Mark())

    await watch.run(_ct(14, 10, 6))

    ((template, kwargs),) = events
    assert template == _SILENT
    assert kwargs["params"] == (_SILENT_S, _ct(14, 10).isoformat())


# ----------------------------------------------------------------------
# rows_stopped: the dark pool and gex tables stop getting rows while frames may still arrive
#
# One watch per table, built from a ``RowsSource`` (the handler and the channels it serves).
# It reads the handler's write clock through a mark, as the flow-alerts watch does, and the
# newest frame time over the table's channels and the handler's held rows for the message.
# Unlike flow-alerts it re-arms: a write that lands after the event ends the outage, so the
# next stop sends again, with at most one event per table per ``ROWS_ALERT_FLOOR_S``.
# ----------------------------------------------------------------------

_ROWS_STOPPED = (
    "%s has written no row for over %d s "
    "(newest write, or the start: %s; newest frame: %s; held rows: %d)"
)
_HELD_BACK = "alarm held back by the alert floor"
_DARK_POOL = "off_lit_trades"
_GEX = "gex_strike_expiry"
_GEX_CHANNELS = ("gex_strike_expiry:QQQ", "gex_strike_expiry:SPY")


def _dark_pool_source() -> rollups.RowsSource:
    return rollups.RowsSource(handler=OffLitTradesHandler(), channels=(_DARK_POOL,))


def _gex_source() -> rollups.RowsSource:
    return rollups.RowsSource(handler=GexStrikeExpiryHandler(), channels=_GEX_CHANNELS)


def _rows_pass(source: rollups.RowsSource) -> RollupPass:
    """The source's watch pass out of the real list, with N from ``ROWS_STOPPED_S``. Build it
    after the clock starts: it keeps the start time."""
    name = f"{source.handler.name}_watch"
    (watch,) = [p for p in build_passes(None, None, row_sources=[source]) if p.name == name]
    return watch


def _rows_watch(source: rollups.RowsSource, n_s: int) -> rollups._RowsWatch:
    """A per-outage watch with its own N, for the floor tests: N under the 300 s floor."""
    return rollups._RowsWatch(
        source=source.handler.name,
        alarm=rollups.ROWS_STOPPED,
        n_s=n_s,
        mark=lambda: source.handler.last_written_at,
        per_outage=True,
        rows_source=source,
    )


def _only_these(monkeypatch, *passes: RollupPass) -> None:
    """Make these passes the whole pass list, so a run across 07:00 or 15:30 CT does not wake
    the trade-volume passes, which read the database."""
    monkeypatch.setattr(rollups, "build_passes", lambda *_a, **_k: list(passes))


def _held_back_lines(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.getMessage() == _HELD_BACK]


def _land(source: rollups.RowsSource, at: datetime, *, empty: Collection[str] = ()) -> None:
    """One write of one row lands at ``at``, with a value in every watched column but ``empty``.

    It goes through the handler's own ``_mark_written``, so the write clock and the column
    clocks move as a flush moves them: a value fills a column's clock, a NULL leaves it.
    """
    handler = source.handler
    watched = handler.watched_columns
    assert set(empty) <= {name for name, _index in watched}, f"{empty} is not a watched column"
    row: list[object] = [None] * (1 + max(index for _name, index in watched))
    for name, index in watched:
        if name not in empty:
            row[index] = 1
    with patch("handlers.base.datetime") as module_datetime:
        module_datetime.now.return_value = at
        handler._mark_written([tuple(row)])


def _alerts(events: list[tuple[str, dict]]) -> list[str]:
    return [kw["tags"]["alert"] for _template, kw in events]


async def test_rows_watch_fires_once_per_outage_and_not_again_while_stopped(
    start_clock, fresh, events
):
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    source.handler.last_written_at = _ct(14, 10)  # the last write, then nothing
    watch = _rows_pass(source)

    for minute in range(6):  # 10:00 through 10:05: at most five minutes old
        await watch.run(_ct(14, 10, minute))
    assert events == []  # exactly five minutes is not over five minutes

    for minute in (6, 7, 30):
        await watch.run(_ct(14, 10, minute))

    ((template, kwargs),) = events  # one event for the outage, however long it lasts
    assert template == _ROWS_STOPPED
    assert kwargs == {
        "level": "warning",
        # component=rollups is what routes it to the owner's email (Sentry workflow 6507899)
        "tags": {"component": "rollups", "alert": "rows_stopped", "source": _DARK_POOL},
        "params": (_DARK_POOL, 300, "2026-12-14T16:00:00+00:00", "none since the start", 0),
    }


async def test_rows_watch_rearms_when_a_write_lands(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    source.handler.last_written_at = _ct(14, 10)  # the last write before the first stop
    watch = _rows_pass(source)

    await watch.run(_ct(14, 10, 6))  # 10:00 + N: the first event
    assert [kw["params"][2] for _t, kw in events] == [_ct(14, 10).isoformat()]

    _land(source, _ct(14, 10, 20))  # rows are back
    await watch.run(_ct(14, 10, 21))
    (resumed,) = [r for r in service_log_records if r.getMessage() == "rows resumed"]
    assert (resumed.source, resumed.stopped_s) == (_DARK_POOL, 20 * 60)
    assert resumed.levelno == logging.INFO

    _land(source, _ct(14, 13))  # the last write before the second stop
    await watch.run(_ct(14, 13, 1))
    await watch.run(_ct(14, 13, 5))
    assert len(events) == 1  # exactly N after it is not over N

    await watch.run(_ct(14, 13, 6))  # 13:00 + N

    assert [kw["params"][2] for _t, kw in events] == [
        _ct(14, 10).isoformat(),
        _ct(14, 13).isoformat(),
    ]


async def test_rows_watch_does_not_rearm_on_a_mark_that_has_not_moved(
    start_clock, fresh, events, service_log_records
):
    # A write at the very clock it fired on is not a new write: only a later one ends the outage.
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    source.handler.last_written_at = _ct(14, 10)
    watch = _rows_pass(source)

    for minute in (6, 7, 8):
        await watch.run(_ct(14, 10, minute))

    assert len(events) == 1
    # Not re-armed: no "rows resumed" line, and no second event for the floor to hold back.
    assert [r.getMessage() for r in service_log_records] == []


async def test_rows_watch_holds_an_event_under_the_floor_and_sends_it_when_due(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    source.handler.last_written_at = _ct(14, 10)
    watch = _rows_watch(source, n_s=60)  # under the 300 s floor, so a second stop can be held

    await watch.run(_ct(14, 10, 1))  # exactly 60 s old: not over
    assert events == []
    await watch.run(_ct(14, 10, 2))  # the first event
    assert len(events) == 1

    source.handler.last_written_at = _ct(14, 10, 3)  # rows come back and stop again
    await watch.run(_ct(14, 10, 4))
    assert len(events) == 1  # 60 s old: not over
    await watch.run(_ct(14, 10, 5))  # 120 s old, but only 180 s after the last event
    assert len(events) == 1
    (held,) = _held_back_lines(service_log_records)
    assert held.levelno == logging.WARNING
    assert (held.source, held.alarm, held.since_last_event_s) == (_DARK_POOL, "rows_stopped", 180)

    await watch.run(_ct(14, 10, 6))  # still held: the line logs once per outage
    assert len(events) == 1
    assert len(_held_back_lines(service_log_records)) == 1

    await watch.run(_ct(14, 10, 7))  # 300 s after the last event: the floor is clear

    assert len(events) == 2  # the held event went out, once
    assert events[1][1]["params"][2] == _ct(14, 10, 3).isoformat()
    await watch.run(_ct(14, 10, 8))
    assert len(events) == 2


async def test_rows_watch_sends_nothing_if_rows_came_back_before_the_floor_lifted(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    source.handler.last_written_at = _ct(14, 10)
    watch = _rows_watch(source, n_s=60)

    await watch.run(_ct(14, 10, 2))  # the first event
    source.handler.last_written_at = _ct(14, 10, 3)
    await watch.run(_ct(14, 10, 5))  # due again, held by the floor
    assert len(_held_back_lines(service_log_records)) == 1

    source.handler.last_written_at = _ct(14, 10, 6)  # rows come back first
    await watch.run(_ct(14, 10, 6))
    await watch.run(_ct(14, 10, 7))  # the floor lifts with the clock 60 s old: not over

    assert len(events) == 1  # the held event is gone, not sent late


async def test_the_held_back_line_logs_again_for_the_next_outage(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    source.handler.last_written_at = _ct(14, 10)
    watch = _rows_watch(source, n_s=60)
    second = _ct(14, 10, 2) + timedelta(seconds=30)
    third = _ct(14, 10, 3) + timedelta(seconds=40)

    await watch.run(_ct(14, 10, 2))  # the first event; the floor runs to 10:07
    source.handler.last_written_at = second
    await watch.run(_ct(14, 10, 3) + timedelta(seconds=31))  # 61 s old: held, line one
    await watch.run(_ct(14, 10, 3) + timedelta(seconds=35))  # held again: no second line
    assert len(_held_back_lines(service_log_records)) == 1

    source.handler.last_written_at = third  # rows come back for a moment
    await watch.run(_ct(14, 10, 3) + timedelta(seconds=45))
    await watch.run(_ct(14, 10, 4) + timedelta(seconds=41))  # stopped again: 61 s old, held

    assert len(_held_back_lines(service_log_records)) == 2  # one a stop
    assert len(events) == 1  # and still nothing sent through the floor


async def test_rows_watch_rearms_on_a_new_session(start_clock, fresh, events):
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    source.handler.last_written_at = _ct(14, 10)
    watch = _rows_watch(source, n_s=60)

    await watch.run(_ct(14, 10, 2))
    await watch.run(_ct(14, 10, 30))
    assert len(events) == 1  # fired, and quiet for the rest of the outage

    # No write in between: only the session changed. Tuesday's first pass is a new session.
    await watch.run(_ct(15, 10))

    assert len(events) == 2


async def test_rows_watch_fires_during_a_hold_with_held_rows_in_the_message(
    start_clock, fresh, events
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    source.handler.last_written_at = _ct(14, 10)
    fresh.handler(_GEX).held_rows = 12_000  # a Neon outage holds the batch
    watch = _rows_pass(source)

    await watch.run(_ct(14, 10, 6))

    ((template, kwargs),) = events
    assert template == _ROWS_STOPPED
    assert kwargs["tags"]["source"] == _GEX
    assert kwargs["params"] == (_GEX, 300, _ct(14, 10).isoformat(), "none since the start", 12_000)


async def test_a_second_hold_the_same_day_fires_again(start_clock, fresh, events):
    start_clock(_ct(14, 10))
    source = _gex_source()
    source.handler.last_written_at = _ct(14, 10)
    fresh.handler(_GEX).held_rows = 5_000
    watch = _rows_pass(source)

    await watch.run(_ct(14, 10, 6))  # the first hold lasts N

    source.handler.last_written_at = _ct(14, 10, 20)  # the held retry lands
    fresh.handler(_GEX).held_rows = 0
    await watch.run(_ct(14, 10, 21))
    fresh.handler(_GEX).held_rows = 9_000  # a second hold begins
    await watch.run(_ct(14, 10, 26))  # 10:20 + N

    assert [kw["params"][2:] for _t, kw in events] == [
        (_ct(14, 10).isoformat(), "none since the start", 5_000),
        (_ct(14, 10, 20).isoformat(), "none since the start", 9_000),
    ]


async def test_two_tables_stopped_by_one_outage_each_get_an_event(start_clock, fresh, events):
    start_clock(_ct(14, 10))
    dark_pool, gex = _dark_pool_source(), _gex_source()
    dark_pool.handler.last_written_at = _ct(14, 10)
    gex.handler.last_written_at = _ct(14, 10)
    fresh.handler(_DARK_POOL).held_rows = 3
    fresh.handler(_GEX).held_rows = 8
    passes = build_passes(None, None, row_sources=[dark_pool, gex])
    watches = [p for p in passes if p.name.endswith("_watch")]

    for watch in watches:  # the scheduler runs both in one round, at one ``now``
        await watch.run(_ct(14, 10, 6))

    # Each table's own held rows, and neither held back by the other's event.
    assert [(kw["params"][0], kw["params"][4]) for _t, kw in events] == [
        (_DARK_POOL, 3),
        (_GEX, 8),
    ]


@pytest.mark.parametrize(
    "minutes_before_start",
    [None, 2],
    ids=["no-write-clock", "write-stamped-before-the-start"],
)
async def test_rows_watch_after_a_restart_fires_at_start_plus_n_with_no_write(
    start_clock, fresh, events, service_log_records, minutes_before_start
):
    # A crash-restart mid-session: the new handler has no write clock (None). A write clock
    # stamped before the watch started does not count either, since the clock is the later of
    # the two. With no write after the start, the event fires at start + N.
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    if minutes_before_start is None:
        assert source.handler.last_written_at is None
    else:
        source.handler.last_written_at = _ct(14, 10) - timedelta(minutes=minutes_before_start)
    watch = _rows_pass(source)

    await watch.run(_ct(14, 10))
    await watch.run(_ct(14, 10, 5))
    assert events == []

    await watch.run(_ct(14, 10, 6))

    ((_template, kwargs),) = events
    assert kwargs["params"][2] == _ct(14, 10).isoformat()  # the start

    await watch.run(_ct(14, 10, 7))
    await watch.run(_ct(14, 10, 30))
    # The same outage: no write landed, so nothing re-armed and no second event went out.
    assert len(events) == 1
    assert [r for r in service_log_records if r.getMessage() == "rows resumed"] == []


@pytest.mark.parametrize(
    ("frame_ages_s", "expected"),
    [
        # The newest frame over the table's channels, not the oldest or the sum.
        ({"gex_strike_expiry:SPY": 20, "gex_strike_expiry:QQQ": 100}, "20 s ago"),
        # A frame on a channel this table does not serve is not its frame.
        ({"gex_strike_expiry:QQQ": 100, "gex_strike_expiry:IWM": 1}, "100 s ago"),
        # A frame stamped after the pass read its clock is no negative age.
        ({"gex_strike_expiry:SPY": -5}, "0 s ago"),
        ({}, "none since the start"),
    ],
    ids=["newest-of-two", "other-channel-ignored", "stamped-after-now", "none"],
)
async def test_rows_watch_message_carries_the_newest_frame_age(
    start_clock, fresh, events, frame_ages_s, expected
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    source.handler.last_written_at = _ct(14, 10)
    now = _ct(14, 10, 6)
    for channel, age in frame_ages_s.items():
        fresh.channel(channel).last_message_ts = now - timedelta(seconds=age)
    watch = _rows_pass(source)

    await watch.run(now)

    ((_template, kwargs),) = events
    assert kwargs["params"][3] == expected


@pytest.mark.parametrize(
    ("start", "minutes"),
    [
        (datetime(2026, 12, 14, 7, 0, tzinfo=_CT), 104),  # to 08:44 CT: before open + 15
        (datetime(2026, 12, 14, 14, 57, tzinfo=_CT), 32),  # to 15:29 CT: after the close
        (datetime(2026, 12, 12, 10, 0, tzinfo=_CT), 120),  # a Saturday
        (datetime(2026, 12, 25, 10, 0, tzinfo=_CT), 120),  # a holiday
        (datetime(2026, 12, 24, 12, 10, tzinfo=_CT), 60),  # after a half day's early close
    ],
    ids=["before-open-plus-15", "after-the-close", "saturday", "holiday", "after-early-close"],
)
async def test_rows_watch_never_fires_before_open_plus_fifteen_after_the_close_or_on_a_holiday(
    monkeypatch, start_clock, fresh, events, spawn, start, minutes
):
    clock = start_clock(start)
    source = _dark_pool_source()
    _only_these(monkeypatch, _rows_pass(source))  # no write, ever: stopped the whole time

    spawn(run_rollups(None, None, row_sources=[source]))
    await clock.run_for(minutes * _MINUTE)

    assert events == []


@pytest.mark.parametrize(
    ("when", "active"),
    [
        (datetime(2026, 12, 14, 8, 44, 59, tzinfo=_CT), False),  # open 08:30 CT, +15 min not yet
        (datetime(2026, 12, 14, 8, 45, tzinfo=_CT), True),  # open + 15 minutes
        (datetime(2026, 12, 14, 14, 59, 59, tzinfo=_CT), True),
        (datetime(2026, 12, 14, 15, 0, tzinfo=_CT), False),  # the 16:00 ET close
        (datetime(2026, 12, 12, 10, 0, tzinfo=_CT), False),  # Saturday
        (datetime(2026, 12, 25, 10, 0, tzinfo=_CT), False),  # Christmas
    ],
    ids=lambda v: v.isoformat() if isinstance(v, datetime) else str(v),
)
def test_rows_watch_is_active_from_open_plus_fifteen_to_the_close(when, active):
    assert _rows_pass(_gex_source()).is_active(when.astimezone(UTC)) is active


async def test_rows_watch_window_ends_at_the_early_close_on_a_half_day(
    monkeypatch, start_clock, fresh, events, spawn
):
    # 12-24 closes at 13:00 ET, 12:00 CT. A table with no write since 11:56 CT would be over N
    # at 12:02 CT, after the close.
    clock = start_clock(datetime(2026, 12, 24, 11, 56, tzinfo=_CT))
    source = _gex_source()
    watch = _rows_pass(source)
    assert watch.is_active(_ct(24, 11, 59)) is True
    assert watch.is_active(_ct(24, 12, 0)) is False
    _only_these(monkeypatch, watch)

    spawn(run_rollups(None, None, row_sources=[source]))
    await clock.run_for(30 * _MINUTE)

    assert events == []


async def test_rows_watch_fires_at_the_same_hour_on_an_ordinary_day(
    monkeypatch, start_clock, fresh, events, spawn
):
    # The control for the half day above: Wednesday 12-23 closes at 15:00 CT, so the same
    # 11:56 CT start is inside its window and the stopped table is reported.
    clock = start_clock(datetime(2026, 12, 23, 11, 56, tzinfo=_CT))
    source = _gex_source()
    _only_these(monkeypatch, _rows_pass(source))

    spawn(run_rollups(None, None, row_sources=[source]))
    await clock.run_for(30 * _MINUTE)

    assert len(_only(events, _ROWS_STOPPED)) == 1


async def test_rows_watch_fires_the_minute_the_window_opens_on_a_table_that_never_wrote(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(datetime(2026, 12, 14, 7, 0, tzinfo=_CT))  # the process is up since 07:00
    source = _dark_pool_source()
    _only_these(monkeypatch, _rows_pass(source))

    spawn(run_rollups(None, None, row_sources=[source]))
    await clock.run_for(104 * _MINUTE)  # to 08:44 CT
    assert events == []

    await clock.run_for(_MINUTE)  # 08:45 CT, open + 15 minutes

    assert len(_only(events, _ROWS_STOPPED)) == 1


async def test_a_rows_watch_mark_read_that_raises_sends_rollup_failed(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)

    def _broken() -> datetime | None:
        raise RuntimeError("mark broke")

    source = _dark_pool_source()
    watch = rollups._RowsWatch(
        source=_DARK_POOL,
        alarm=rollups.ROWS_STOPPED,
        n_s=300,
        mark=_broken,
        per_outage=True,
        rows_source=source,
    )
    broken = RollupPass(
        name=f"{_DARK_POOL}_watch",
        is_active=watch.is_active,
        run=watch.run,
        next_wake=lambda now: now + timedelta(days=1),
    )
    _only_these(monkeypatch, broken)

    task = spawn(run_rollups(None, None, row_sources=[source]))
    await clock.run_for(3 * _MINUTE)

    ((_template, kwargs),) = _only(events, _FAILED)
    assert kwargs["params"] == (f"{_DARK_POOL}_watch", "RuntimeError: mark broke")
    assert f"{_DARK_POOL}_watch" not in fresh.rollup_last_success
    assert not task.done()


def test_a_per_outage_rows_watch_needs_a_rows_source():
    with pytest.raises(ValueError, match="rows_source"):
        rollups._RowsWatch(
            source=_DARK_POOL,
            alarm=rollups.ROWS_STOPPED,
            n_s=300,
            mark=lambda: None,
            per_outage=True,
        )


def test_a_once_per_session_rows_watch_is_the_flow_alerts_watch():
    # Its message template names flow-alerts, so another source would send a wrong message.
    with pytest.raises(ValueError, match="flow-alerts"):
        rollups._RowsWatch(
            source=_DARK_POOL,
            alarm="flow_alerts_silent",
            n_s=300,
            mark=lambda: None,
            per_outage=False,
        )


async def test_the_row_watches_run_every_minute_through_the_scheduler(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    dark_pool, gex = _dark_pool_source(), _gex_source()
    _only_these(monkeypatch, _rows_pass(dark_pool), _rows_pass(gex))

    spawn(run_rollups(None, None, row_sources=[dark_pool, gex]))
    await clock.run_for(6 * _MINUTE)  # 10:06: the first wake over five minutes

    assert fresh.rollup_last_success.keys() == {"off_lit_trades_watch", "gex_strike_expiry_watch"}
    assert sorted(kw["params"][0] for _t, kw in _only(events, _ROWS_STOPPED)) == [_GEX, _DARK_POOL]


def test_build_passes_puts_the_row_watches_after_flow_alerts_and_before_net_flow():
    gex, dark_pool = _gex_source(), _dark_pool_source()

    passes = build_passes(lambda: None, lambda: None, row_sources=[gex, dark_pool])

    assert [p.name for p in passes] == [
        _WATCH,
        "gex_strike_expiry_watch",  # the order row_sources came in
        "off_lit_trades_watch",
        "net_flow",
        "trade_volume_evening",
        "trade_volume_catchup",
    ]
    assert [p.own_failure_alarm for p in passes[:3]] == [False, False, False]


def test_build_passes_without_row_sources_has_no_row_watches():
    assert [p.name for p in build_passes(lambda: None, lambda: None)] == [
        _WATCH,
        "net_flow",
        "trade_volume_evening",
        "trade_volume_catchup",
    ]


# ----------------------------------------------------------------------
# column_empty: rows keep landing, but a watched column is NULL on every row
#
# A UW field rename makes a parser write NULL where the value was, and the rows still land,
# so ``rows_stopped`` stays quiet. Each watched column has a clock: the time a landed write
# last carried a value in it (``Handler.column_filled_at``, moved by ``_mark_written``). The
# watch judges the columns only while rows land. It floors a column's clock at its own start
# and at the pass that saw rows resume, so a restart or an outage is no reason to alarm. One
# event per pass names every armed column whose clock is over N old, under the alert floor
# ``rows_stopped`` shares, and a column fires once until a value lands in it again.
#
# ``_land`` puts a write through the handler's own ``_mark_written``, so these tests move
# the clocks the way a flush does.
# ----------------------------------------------------------------------

_COLUMN_EMPTY = "%s rows are landing with %s empty on every row for over %d s (newest write: %s)"
_FILLED_AGAIN = "column filled again"
_CALL_GAMMA = "call_gamma_oi"
_PUT_GAMMA = "put_gamma_oi"
_CALL_CHARM = "call_charm_oi"


async def test_column_empty_fires_once_for_a_column_null_on_every_row_for_n(
    start_clock, fresh, events
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_pass(source)

    for minute in range(1, 6):  # 10:01 to 10:05: rows land, the column has no value
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert events == []  # the column's clock, the start, is exactly five minutes old: not over

    for minute in range(6, 31):  # 10:06: over five minutes. The outage then lasts to 10:30
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))

    ((template, kwargs),) = events  # one event for the column, however long it stays empty
    assert template == _COLUMN_EMPTY
    assert kwargs == {
        "level": "warning",
        "tags": {"component": "rollups", "alert": "column_empty", "source": _GEX},
        "params": (_GEX, _CALL_GAMMA, 300, _ct(14, 10, 6).isoformat()),
    }


async def test_a_value_rearms_the_column_and_a_second_outage_fires_again(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_pass(source)
    for minute in range(1, 7):
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert len(events) == 1  # the first outage, at 10:06

    _land(source, _ct(14, 10, 10))  # one row carries a value
    await watch.run(_ct(14, 10, 10))
    (filled,) = [r for r in service_log_records if r.getMessage() == _FILLED_AGAIN]
    assert (filled.source, filled.column) == (_GEX, _CALL_GAMMA)
    assert filled.levelno == logging.INFO

    for minute in range(11, 16):  # empty again: its clock is the value at 10:10
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert len(events) == 1  # 10:15 is exactly five minutes after it: not over

    for minute in range(16, 31):
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))

    assert [kw["params"][1::2] for _t, kw in events] == [
        (_CALL_GAMMA, _ct(14, 10, 6).isoformat()),
        (_CALL_GAMMA, _ct(14, 10, 16).isoformat()),
    ]
    # The second outage fired once too, and a value that has not moved re-arms nothing.
    assert len([r for r in service_log_records if r.getMessage() == _FILLED_AGAIN]) == 1


async def test_two_columns_empty_at_one_pass_share_an_event_and_a_third_later_gets_its_own(
    start_clock, fresh, events
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_pass(source)

    for minute in range(1, 8):  # two columns carry no value; the third does until 10:07
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA, _PUT_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert [kw["params"][1] for _t, kw in events] == [f"{_CALL_GAMMA}, {_PUT_GAMMA}"]

    for minute in range(8, 14):  # then the third goes empty too, its clock the 10:07 write
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA, _PUT_GAMMA, _CALL_CHARM])
        await watch.run(_ct(14, 10, minute))

    # 10:12 is exactly five minutes after its last value: not over. 10:13 is, and the first
    # event went out at 10:06, so the floor has lifted. The first two are not named again.
    assert [kw["params"][1:] for _t, kw in events] == [
        (f"{_CALL_GAMMA}, {_PUT_GAMMA}", 300, _ct(14, 10, 6).isoformat()),
        (_CALL_CHARM, 300, _ct(14, 10, 13).isoformat()),
    ]


async def test_a_column_held_by_the_floor_stays_due_and_goes_out_once_it_lifts(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_watch(source, n_s=60)  # under the 300 s floor, so a second event can be held
    for minute in (1, 2):  # the first column carries no value: its event goes out at 10:02
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert len(events) == 1
    _land(source, _ct(14, 10, 3), empty=[_CALL_GAMMA])  # the second column's last value
    await watch.run(_ct(14, 10, 3))

    for minute in (4, 5):  # 10:05: the second column is 120 s empty, 180 s after the event
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA, _PUT_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert len(events) == 1
    (held,) = _held_back_lines(service_log_records)
    assert held.levelno == logging.WARNING
    assert (held.source, held.alarm, held.since_last_event_s) == (_GEX, "column_empty", 180)

    _land(source, _ct(14, 10, 6), empty=[_CALL_GAMMA, _PUT_GAMMA])
    await watch.run(_ct(14, 10, 6))  # still held: the line logs once while it is held
    assert len(events) == 1
    assert len(_held_back_lines(service_log_records)) == 1

    _land(source, _ct(14, 10, 7), empty=[_CALL_GAMMA, _PUT_GAMMA])
    await watch.run(_ct(14, 10, 7))  # 300 s after the event: the floor is clear

    assert [kw["params"][1::2] for _t, kw in events] == [
        (_CALL_GAMMA, _ct(14, 10, 2).isoformat()),
        (_PUT_GAMMA, _ct(14, 10, 7).isoformat()),  # the held event went out, once
    ]
    _land(source, _ct(14, 10, 8), empty=[_CALL_GAMMA, _PUT_GAMMA])
    await watch.run(_ct(14, 10, 8))
    assert len(events) == 2


async def test_a_held_column_that_fills_before_the_floor_lifts_is_not_sent(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_watch(source, n_s=60)
    for minute in (1, 2):
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    _land(source, _ct(14, 10, 3), empty=[_CALL_GAMMA])
    await watch.run(_ct(14, 10, 3))
    for minute in (4, 5):
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA, _PUT_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert len(_held_back_lines(service_log_records)) == 1  # the second column is due, held

    for minute in (6, 7):  # a value lands before the floor lifts, at 10:07
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))

    assert len(events) == 1  # the held event is gone, not sent late


async def test_the_held_back_column_line_logs_again_for_the_next_held_stretch(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_watch(source, n_s=30)  # a column is due at the pass after its last value
    for minute in (1, 2):  # the first column's event goes out at 10:01
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert len(events) == 1

    _land(source, _ct(14, 10, 3), empty=[_CALL_GAMMA, _PUT_GAMMA])  # due, 120 s after the event
    await watch.run(_ct(14, 10, 3))
    assert len(_held_back_lines(service_log_records)) == 1

    _land(source, _ct(14, 10, 4), empty=[_CALL_GAMMA])  # a value lands: nothing is due
    await watch.run(_ct(14, 10, 4))
    _land(source, _ct(14, 10, 5), empty=[_CALL_GAMMA, _PUT_GAMMA])  # due again, 240 s after
    await watch.run(_ct(14, 10, 5))
    assert len(events) == 1
    assert len(_held_back_lines(service_log_records)) == 2  # one line a held stretch

    _land(source, _ct(14, 10, 6), empty=[_CALL_GAMMA, _PUT_GAMMA])  # 300 s: the floor lifts
    await watch.run(_ct(14, 10, 6))
    assert [kw["params"][1] for _t, kw in events] == [_CALL_GAMMA, _PUT_GAMMA]
    assert len(_held_back_lines(service_log_records)) == 2


async def test_a_rows_stopped_event_holds_back_a_column_event_inside_the_floor(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_watch(source, n_s=60)
    _land(source, _ct(14, 10))  # the last write before rows stop
    await watch.run(_ct(14, 10, 2))
    assert _alerts(events) == ["rows_stopped"]

    for minute in range(3, 6):  # rows resume at 10:03, the column with no value
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert _alerts(events) == ["rows_stopped"]  # due at 10:05, 180 s after the event: held
    (held,) = _held_back_lines(service_log_records)
    assert (held.alarm, held.since_last_event_s) == ("column_empty", 180)

    for minute in (6, 7):
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))

    assert _alerts(events) == ["rows_stopped", "column_empty"]  # sent at 10:07, 300 s on


async def test_a_column_event_holds_back_a_rows_stopped_event_inside_the_floor(
    start_clock, fresh, events, service_log_records
):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_watch(source, n_s=60)
    for minute in (1, 2):  # the column event goes out at 10:02, and these are the last writes
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert _alerts(events) == ["column_empty"]

    await watch.run(_ct(14, 10, 4))  # no write since 10:02: over 60 s, 120 s after the event
    assert _alerts(events) == ["column_empty"]
    (held,) = _held_back_lines(service_log_records)
    assert (held.alarm, held.since_last_event_s) == ("rows_stopped", 120)

    await watch.run(_ct(14, 10, 7))  # 300 s after the event, and rows are still stopped

    assert _alerts(events) == ["column_empty", "rows_stopped"]


async def test_no_column_empty_at_the_first_flush_after_rows_resume(start_clock, fresh, events):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_pass(source)
    _land(source, _ct(14, 10))  # every watched column has a value at 10:00, then rows stop
    for minute in (6, 10, 19):
        await watch.run(_ct(14, 10, minute))
    assert _alerts(events) == ["rows_stopped"]

    # Rows resume at 10:20, and the column has no value. Its clock is the 10:00 write, twenty
    # minutes old, but rows had stopped: it is floored at the pass that saw them resume.
    _land(source, _ct(14, 10, 20), empty=[_CALL_GAMMA])
    await watch.run(_ct(14, 10, 20))
    assert _alerts(events) == ["rows_stopped"]

    for minute in range(21, 26):  # 10:25 is exactly five minutes after the resume: not over
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert _alerts(events) == ["rows_stopped"]

    _land(source, _ct(14, 10, 26), empty=[_CALL_GAMMA])
    await watch.run(_ct(14, 10, 26))  # a column that stays empty is reported after the floor

    assert _alerts(events) == ["rows_stopped", "column_empty"]
    assert events[1][1]["params"] == (_GEX, _CALL_GAMMA, 300, _ct(14, 10, 26).isoformat())


@pytest.mark.parametrize("held_rows", [0, 12_000], ids=["no-hold", "a-hold"])
async def test_with_rows_stopped_only_rows_stopped_fires(start_clock, fresh, events, held_rows):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_pass(source)
    # One write with no value anywhere at 10:00, then nothing: no column was ever filled, so
    # every one would read as empty if the watch judged them while rows were stopped.
    _land(source, _ct(14, 10), empty=[name for name, _index in source.handler.watched_columns])
    fresh.handler(_GEX).held_rows = held_rows  # a Neon hold: no write lands, as for a stop

    for minute in range(1, 31):
        await watch.run(_ct(14, 10, minute))

    ((_template, kwargs),) = events
    assert kwargs["tags"]["alert"] == "rows_stopped"
    assert kwargs["params"][4] == held_rows


async def test_a_column_not_watched_is_never_judged(monkeypatch, start_clock, fresh, events):
    # The dark pool, with only ``volume`` on its list: the quote columns it watches today have
    # no value on any row below, and they are not judged.
    volume = next(w for w in OffLitTradesHandler.watched_columns if w[0] == "volume")
    monkeypatch.setattr(OffLitTradesHandler, "watched_columns", (volume,))
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    watch = _rows_pass(source)
    assert list(source.handler.column_filled_at) == ["volume"]

    for minute in range(1, 31):  # rows with a volume and no quote
        _land(source, _ct(14, 10, minute))
        await watch.run(_ct(14, 10, minute))
    assert events == []

    for minute in range(31, 38):  # the watched column goes empty: only it is named
        _land(source, _ct(14, 10, minute), empty=["volume"])
        await watch.run(_ct(14, 10, minute))

    assert [kw["params"][1] for _t, kw in events] == ["volume"]


async def test_a_watch_over_a_handler_with_no_watched_columns_judges_none(
    start_clock, fresh, events
):
    start_clock(_ct(14, 10))
    handler = FlowAlertsHandler()
    assert handler.column_filled_at == {}
    watch = _rows_watch(rollups.RowsSource(handler=handler, channels=("flow-alerts",)), n_s=60)

    for minute in range(1, 31):
        handler.last_written_at = _ct(14, 10, minute)
        await watch.run(_ct(14, 10, minute))

    assert events == []


async def test_a_new_session_rearms_every_column(start_clock, fresh, events):
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_watch(source, n_s=60)
    for minute in (1, 2):
        _land(source, _ct(14, 10, minute), empty=[_CALL_GAMMA, _PUT_GAMMA])
        await watch.run(_ct(14, 10, minute))
    assert len(events) == 1  # both fired on Monday

    # Tuesday's first pass: rows land, and the two columns still have no value. Nothing was
    # filled in between, so only the new session arms them again.
    _land(source, _ct(15, 10), empty=[_CALL_GAMMA, _PUT_GAMMA])
    await watch.run(_ct(15, 10))
    _land(source, _ct(15, 10, 1), empty=[_CALL_GAMMA, _PUT_GAMMA])
    await watch.run(_ct(15, 10, 1))

    assert [kw["params"][1] for _t, kw in events] == [f"{_CALL_GAMMA}, {_PUT_GAMMA}"] * 2


async def test_a_new_session_reports_a_column_with_no_value_since_yesterday_at_its_first_pass(
    start_clock, fresh, events
):
    # Yesterday's last pass saw rows stopped, so the resume floor was armed. A new session
    # clears it with the fired state: the column has had no value since yesterday's 10:00
    # write, and today's first pass (08:45 CT, open + 15) reports it, as the flow-alerts watch
    # reports a channel that was already quiet at the open.
    start_clock(_ct(14, 10))
    source = _gex_source()
    watch = _rows_pass(source)
    _land(source, _ct(14, 10))  # every watched column has a value at 10:00, then rows stop
    await watch.run(_ct(14, 10, 6))
    assert _alerts(events) == ["rows_stopped"]

    _land(source, _ct(15, 8, 45), empty=[_CALL_GAMMA])  # Tuesday: rows land, the column is empty
    await watch.run(_ct(15, 8, 45))

    assert _alerts(events) == ["rows_stopped", "column_empty"]
    assert events[1][1]["params"] == (_GEX, _CALL_GAMMA, 300, _ct(15, 8, 45).isoformat())


async def test_after_a_restart_rows_with_values_trip_no_column_at_start_plus_n(
    start_clock, fresh, events
):
    # A crash-restart mid-session: the new handler has no write clock and no column clock. The
    # first flush has values. At start + N the columns' clocks are that flush, not the start.
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    watch = _rows_pass(source)
    assert set(source.handler.column_filled_at.values()) == {None}

    _land(source, _ct(14, 10, 4))
    await watch.run(_ct(14, 10, 6))  # start + N
    for minute in range(7, 31):
        _land(source, _ct(14, 10, minute))
        await watch.run(_ct(14, 10, minute))

    assert events == []


async def test_after_a_restart_a_column_with_no_value_fires_at_start_plus_n(
    start_clock, fresh, events
):
    # The control for the test above: the first flush has no value in one column, and none
    # follows. Its clock is the start, so it is reported at the first pass over N.
    start_clock(_ct(14, 10))
    source = _dark_pool_source()
    watch = _rows_pass(source)

    for minute in range(1, 6):
        _land(source, _ct(14, 10, minute), empty=["nbbo_bid"])
        await watch.run(_ct(14, 10, minute))
    assert events == []

    _land(source, _ct(14, 10, 6), empty=["nbbo_bid"])
    await watch.run(_ct(14, 10, 6))

    ((_template, kwargs),) = events
    assert kwargs["params"] == (_DARK_POOL, "nbbo_bid", 300, _ct(14, 10, 6).isoformat())
