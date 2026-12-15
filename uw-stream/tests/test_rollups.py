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
import heapq
import itertools
import logging
import re
from collections.abc import Callable
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import pytest

import rollups
from logger_setup import RateLimitedLogger
from market_calendar import in_trade_window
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
    """A fake pass that records its runs; ``fail`` makes each run raise it."""

    def __init__(
        self,
        name: str = "p",
        *,
        active: Callable[[datetime], bool] = lambda _now: True,
        fail: Exception | None = None,
        next_wake: Callable[[datetime], datetime] = lambda now: now + timedelta(days=1),
    ) -> None:
        self.runs: list[datetime] = []
        self.fail = fail
        self._active = active
        self._next_wake = next_wake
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
# build_passes: the net-flow pass is there when a mark is given (Task 8);
# the trade-volume passes come in Task 12
# ----------------------------------------------------------------------


def test_build_passes_has_the_net_flow_pass_when_a_mark_is_given():
    assert [p.name for p in build_passes(lambda: None)] == ["net_flow"]


# ----------------------------------------------------------------------
# run_rollups: scheduler
# ----------------------------------------------------------------------


async def test_run_rollups_runs_active_pass_and_records_success(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    active, idle = _Probe("active"), _Probe("idle", active=lambda _now: False)
    monkeypatch.setattr(
        rollups, "build_passes", lambda _mark: [active.rollup_pass, idle.rollup_pass]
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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [early.rollup_pass])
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
        rollups, "build_passes", lambda _mark: [day_away.rollup_pass, asks_soon.rollup_pass]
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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [stale.rollup_pass])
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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [probe.rollup_pass])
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
        rollups, "build_passes", lambda _mark: [failing.rollup_pass, after.rollup_pass]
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
    name, exc = kwargs["params"]
    assert (name, str(exc), type(exc)) == ("failing", "boom", RuntimeError)
    assert not task.done()


async def test_failed_pass_alarms_again_on_the_next_session(
    monkeypatch, start_clock, fresh, events, spawn
):
    # 23:58 ET on Monday 12-14: three minutes later it is Tuesday's session.
    clock = start_clock(datetime(2026, 12, 14, 23, 58, tzinfo=_ET))
    failing = _Probe("failing", fail=RuntimeError("boom"))
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [failing.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [a.rollup_pass, b.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [broken.rollup_pass])
    start = clock.now

    task = spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    # One alarm, sent by the scheduler, however many times it is asked. It names the pass.
    ((_template, kwargs),) = _only(events, _LOOP_FAILED)
    source, exc = kwargs["params"]
    assert (source, str(exc)) == ("scheduler:broken", "bad pass")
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
    source, exc = kwargs["params"]
    assert (source, str(exc)) == ("scheduler", "clock broke")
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
        rollups, "build_passes", lambda _mark: [broken.rollup_pass, healthy.rollup_pass]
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
        rollups, "build_passes", lambda _mark: [broken.rollup_pass, early.rollup_pass]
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
        rollups, "build_passes", lambda _mark: [broken.rollup_pass, early.rollup_pass]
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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [a.rollup_pass, b.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [a.rollup_pass, b.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [broken.rollup_pass])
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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [_Probe().rollup_pass])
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
    seen: list[object] = []
    probe = _Probe("only", fail=RuntimeError("never lands"))

    def _build(mark):
        seen.append(mark)
        return [probe.rollup_pass]

    def mark() -> None:
        return None

    monkeypatch.setattr(rollups, "build_passes", _build)

    spawn(run_rollups(mark))
    await clock.run_for(ROLLUP_STUCK_S + 2 * _MINUTE)

    assert seen == [mark]  # called once, with the mark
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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [probe.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [probe.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [probe.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [probe.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [probe.rollup_pass])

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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [probe.rollup_pass])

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
    source, exc = kwargs["params"]
    assert (source, str(exc)) == ("heartbeat:flaky", "bad is_active")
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
    source, exc = kwargs["params"]
    assert (source, str(exc)) == ("heartbeat", "check broke")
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
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [broken.rollup_pass])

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
            (ticker,) = args
            visible = self._visible(ticker)
            return [{"newest": max(visible)}] if visible else []
        raise AssertionError(f"an unexpected read: {sql!r}")

    async def execute(self, _label: str, sql: str, *args) -> str:
        self._record("execute", sql, args)
        assert sql == rollups.NET_FLOW_INSERT_SQL, f"an unexpected write: {sql!r}"
        day, labels, source, ticker, session_start, cutoff = args
        if source in self.fail_writes:
            raise self.fail_writes[source]
        if self.before_write is not None:
            self.before_write(args)
        present = self.rows.setdefault((source, day), set())
        visible = self._visible(ticker)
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


def _stream(flow_db: _FlowDb, start: datetime, end: datetime) -> None:
    """A tick every 10 s on both tickers."""
    for ticker in rollups.NET_FLOW_SOURCES:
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
        {"SPY": "spy_flow", "QQQ": "qqq_flow"},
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
    # The insert's six parameters, each cast to the type the plan names.
    for cast in ("$1::date", "$2::timestamptz[]", "$3::text", "$4::text"):
        assert cast in rollups.NET_FLOW_INSERT_SQL
    assert "$5::timestamptz" in rollups.NET_FLOW_INSERT_SQL
    assert "$6::interval" in rollups.NET_FLOW_INSERT_SQL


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
    assert {(a[0], a[2], a[3], a[4]) for a in spy_writes} == {
        (_DAY, "spy_flow", "SPY", _et(0, 0))  # the session starts at ET midnight
    }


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
    assert spy_calls[1][2] == ("SPY",)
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
    for source in rollups.NET_FLOW_SOURCES.values():
        flow_db.rows[(source, _DAY)] = _labels_through(_et(16, 0))  # through 15:55

    # The writer has gone on to 16:20 (other tickers), so rule (b) holds.
    await _net_flow(lambda: _et(16, 20)).run(_et(16, 30))

    assert [a[1] for a in flow_db.writes] == [[_et(16, 0)], [_et(16, 0)]]  # SPY then QQQ
    assert _et(16, 0) in flow_db.rows[("spy_flow", _DAY)]


async def test_session_done_once_the_close_label_is_present(start_clock, flow_db):
    start_clock(_et(16, 10))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(16, 20))  # QQQ has no ticks at all
    net_flow = _net_flow()

    await net_flow.run(_et(16, 10))

    assert _et(16, 0) in flow_db.rows[("spy_flow", _DAY)]
    first_run = len(flow_db.calls)

    await net_flow.run(_et(16, 11))

    # Only QQQ (not done: no tick, no mark) is asked about; SPY makes no db call.
    new_calls = flow_db.calls[first_run:]
    assert new_calls
    assert all("spy_flow" not in args and "SPY" not in args for _k, _s, args in new_calls)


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


async def test_one_source_failing_does_not_stop_the_other(start_clock, flow_db):
    start_clock(_et(10, 3))
    _stream(flow_db, _et(7, 0), _et(10, 3))
    flow_db.fail_writes["spy_flow"] = RuntimeError("insert broke")

    with pytest.raises(RuntimeError, match="insert broke"):
        await _net_flow().run(_et(10, 3))

    assert _et(10, 0) in flow_db.rows[("qqq_flow", _DAY)]  # QQQ still rolled


@pytest.mark.parametrize(("failing", "other"), [("spy_flow", "qqq_flow"), ("qqq_flow", "spy_flow")])
async def test_a_failing_net_flow_write_is_reported_by_name_through_the_scheduler(
    start_clock, fresh, events, spawn, flow_db, failure_logs, failing, other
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
    assert str(failed[1]["params"][1]) == "insert broke"
    assert len(events) == 1
    assert fresh.rollup_last_success["net_flow"] == _et(9, 55)
    # The other source is rolled in the same run; the failing one has no rows.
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
    for ticker, source in rollups.NET_FLOW_SOURCES.items():
        flow_db.ticks[ticker].append(_et(10, 5))
        flow_db.rows[(source, _DAY)] = _labels_through(_et(10, 0))  # through 09:55
    net_flow = _net_flow()

    await net_flow.run(_et(10, 1, 31))

    assert flow_db.writes == []

    # By the clock the label is 5 s past its cutoff at 10:01:35: the tick counts as then.
    await net_flow.run(_et(10, 1, 35))

    assert {args[2] for args in flow_db.writes} == {"spy_flow", "qqq_flow"}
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
    assert len(gaps) == 2  # one alarm per source
    assert {kw["tags"]["source"] for _t, kw in gaps} == {"spy_flow", "qqq_flow"}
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
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(16, 20))  # QQQ is quiet all day
    net_flow = _net_flow(lambda: _et(16, 20))  # the writer is past the close
    state = net_flow.run.__self__
    await net_flow.run(_et(16, 10))
    # Each of the three is keyed by the session date, so each has Monday in it.
    assert {day for _src, day in state._done} == {_DAY}
    assert {day for _src, day, _label in state._empty} == {_DAY}  # QQQ's labels hold no tick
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
    for source in rollups.NET_FLOW_SOURCES.values():
        flow_db.rows[(source, _DAY)] = _labels_through(_et(10, 0))  # through 09:55
    net_flow = _net_flow()
    now = _et(10, 1, 31)

    await net_flow.run(now)

    # The 10:00 label was due at 10:01:30 and cannot be ready yet.
    assert net_flow.next_wake(now) == now + _secs(5)

    for ticker in rollups.NET_FLOW_SOURCES:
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
    for source in rollups.NET_FLOW_SOURCES.values():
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
    assert written_at == [_et(10, 1, 45), _et(10, 1, 45)]  # SPY and QQQ
    assert fresh.rollup_last_success["net_flow"] == _et(10, 2, 0)
    assert events == []


async def test_net_flow_off_when_no_mark(start_clock, fresh, events, spawn, flow_db):
    assert [p.name for p in build_passes(None)] == []
    clock = start_clock(_MONDAY_10_CT)

    spawn(run_rollups(None))
    await clock.run_for(ROLLUP_STUCK_S + 5 * _MINUTE)

    # No pass, so no run, and no heartbeat alarm for a pass that never succeeds.
    assert flow_db.calls == []
    assert fresh.rollup_last_success == {}
    assert events == []


# ----------------------------------------------------------------------
# The two alarms
# ----------------------------------------------------------------------


async def test_no_behind_alarm_on_the_first_run_at_the_open(start_clock, flow_db, events):
    start_clock(_et(9, 30))
    _stream(flow_db, _et(7, 0), _et(9, 40))

    await _net_flow().run(_et(9, 30))

    # The pre-open labels were due long before the pass began; its first run writes them
    # before it judges, so nothing is behind.
    assert _et(9, 25) in flow_db.rows[("spy_flow", _DAY)]
    assert events == []


async def test_no_behind_alarm_while_no_label_is_due_yet(monkeypatch, start_clock, flow_db, events):
    # Were the first label at the open itself, nothing is due until 09:34:30, and a pass
    # with nothing resolved yet must not read that as "behind".
    monkeypatch.setattr(rollups, "NET_FLOW_FIRST_LABEL", time(9, 30))
    start_clock(_et(9, 30))

    await _net_flow().run(_et(9, 30))

    assert _only(events, _BEHIND) == []


async def test_behind_alarm_silent_until_first_label_due(monkeypatch, start_clock, flow_db, events):
    # A dead stream, and the first label at 09:30. Its cutoff is 09:31:30, and it is due
    # for the alarm 180 s after that. The baseline for "nothing resolved yet" is the
    # label before it, 09:25, and the alarm needs a gap of more than 600 s.
    monkeypatch.setattr(rollups, "NET_FLOW_FIRST_LABEL", time(9, 30))
    start_clock(_et(9, 30))
    net_flow = _net_flow()

    for now in (_et(9, 34, 29), _et(9, 34, 30), _et(9, 39, 30), _et(9, 44, 29)):
        await net_flow.run(now)
    # 09:30 is due for the alarm at 09:34:30, but it is 300 s over the baseline. 09:35 is
    # exactly 600 s over it: not more than BEHIND_S. 09:40 is not due for the alarm yet.
    assert _only(events, _BEHIND) == []

    await net_flow.run(_et(9, 44, 30))  # 09:40 is: 900 s over the 09:25 baseline

    fired = _only(events, _BEHIND)
    assert sorted(kwargs["params"][0] for _t, kwargs in fired) == ["qqq_flow", "spy_flow"]
    spy = _event_for(fired, "spy_flow")
    assert spy["params"] == ("spy_flow", _et(9, 25).isoformat(), _et(9, 40).isoformat())
    assert spy["tags"] == {"component": "rollups", "alert": "net_flow_behind", "source": "spy_flow"}
    assert spy["level"] == "warning"

    for now in (_et(9, 50), _et(10, 30)):  # once per source per session
        await net_flow.run(now)
    assert len(_only(events, _BEHIND)) == 2


async def test_behind_alarm_compares_with_the_newest_written_label(start_clock, flow_db, events):
    # The stream stops at 10:02, so the labels through 10:00 are written, and 10:05 on
    # cannot be ready: nothing is stored past 10:02, and no mark says otherwise.
    start_clock(_et(10, 0))
    _stream(flow_db, _et(7, 0), _et(10, 2))
    net_flow = _net_flow()

    await net_flow.run(_et(10, 3))
    assert _et(10, 0) in flow_db.rows[("spy_flow", _DAY)]
    assert _only(events, _BEHIND) == []

    await net_flow.run(_et(10, 19, 30))  # 10:15 should be written; the newest is 10:00

    fired = _only(events, _BEHIND)
    assert len(fired) == 2
    spy = _event_for(fired, "spy_flow")
    assert spy["params"] == ("spy_flow", _et(10, 0).isoformat(), _et(10, 15).isoformat())


async def test_an_empty_label_counts_as_resolved_for_the_behind_alarm(start_clock, flow_db, events):
    # QQQ is quiet all day while the writer (other tickers) has reached 10:30. Rule (b)
    # makes its labels ready, and none has a tick: each is marked empty, which is as
    # resolved as a written row. Counting only written rows would call QQQ behind.
    start_clock(_et(10, 30))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(10, 30))

    await _net_flow(lambda: _et(10, 30)).run(_et(10, 30))

    assert flow_db.rows.get(("qqq_flow", _DAY), set()) == set()  # nothing written for QQQ
    assert _only(events, _BEHIND) == []
    assert [kw["params"][0] for _t, kw in _only(events, _STALE)] == ["qqq_flow"]  # it is quiet


async def test_stale_alarm_silent_until_open_plus_stale_tick_s(start_clock, flow_db, events):
    start_clock(_et(9, 31))
    _stream(flow_db, _et(7, 0), _et(9, 25))  # the feed went quiet at 09:25
    net_flow = _net_flow()

    await net_flow.run(_et(9, 31, 59))
    assert _only(events, _STALE) == []

    await net_flow.run(_et(9, 32))  # open + STALE_TICK_S

    fired = _only(events, _STALE)
    assert sorted(kwargs["params"][0] for _t, kwargs in fired) == ["qqq_flow", "spy_flow"]
    spy = _event_for(fired, "spy_flow")
    assert spy["params"] == ("spy_flow", _et(9, 25).isoformat(), 120)
    assert spy["tags"] == {"component": "rollups", "alert": "net_flow_stale", "source": "spy_flow"}

    for now in (_et(9, 33), _et(11, 0)):  # once per source per session
        await net_flow.run(now)
    assert len(_only(events, _STALE)) == 2


async def test_stale_alarm_reports_a_source_with_no_tick_at_all(start_clock, flow_db, events):
    start_clock(_et(9, 40))
    flow_db.ticks["SPY"] = _ticks(_et(7, 0), _et(9, 40))  # QQQ never sent one

    await _net_flow().run(_et(9, 40))

    ((_t, kwargs),) = _only(events, _STALE)
    assert kwargs["params"] == ("qqq_flow", "none", 120)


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
    # A dead stream: the stale and the falling-behind alarm, for each of two sources.
    net_flow = _net_flow()
    start_clock(_et(10, 0))
    await net_flow.run(_et(10, 0))
    assert len(events) == 4

    tuesday = date(2026, 12, 15)
    start_clock(_et(10, 0, day=tuesday))
    await net_flow.run(_et(10, 0, day=tuesday))

    assert len(events) == 8


@pytest.mark.parametrize(
    ("day", "close_hour"), [(_DAY, 16), (_HALF_DAY, 13)], ids=["full day", "early close"]
)
async def test_no_alarm_after_close(start_clock, flow_db, events, day, close_hour):
    # A dead stream all day: both alarms fire right up to the close, and not after it.
    start_clock(_et(close_hour - 1, 59, 59, day=day))
    net_flow = _net_flow()

    await net_flow.run(_et(close_hour - 1, 59, 59, day=day))
    assert {kw["tags"]["alert"] for _t, kw in events} == {"net_flow_stale", "net_flow_behind"}

    events.clear()
    rollups._fired.clear()
    await net_flow.run(_et(close_hour, 0, day=day))
    await net_flow.run(_et(close_hour, 30, day=day))

    assert events == []
