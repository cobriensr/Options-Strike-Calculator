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
import logging
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

import rollups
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


# ----------------------------------------------------------------------
# fire_once: one event per (alarm, source, session), evicted after three days
# ----------------------------------------------------------------------


def test_fire_once_sends_the_template_and_params_apart_at_warning_level(start_clock, events):
    start_clock(_ct(14, 10))

    fire_once(
        "rollup_failed", "net_flow", date(2026, 12, 14), "pass %s failed: %s", "net_flow", "x"
    )

    assert events == [("pass %s failed: %s", {"level": "warning", "params": ("net_flow", "x")})]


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


def test_fire_once_evicts_sessions_older_than_three_days(start_clock, events):
    clock = start_clock(_ct(14, 10))
    oldest_kept = date(2026, 12, 11)  # today (12-14) minus 3 days
    fire_once("a", "s", oldest_kept, "t")
    fire_once("b", "s", date(2026, 12, 10), "t")
    assert len(events) == 2

    # The same day: neither key has aged out, so a repeat of the kept one is quiet.
    fire_once("a", "s", oldest_kept, "t")
    assert len(events) == 2

    # A day later, 12-11 is four days old (and 12-10 five): both are evicted, so
    # each fires again. Another call, for a key in range, is what runs the eviction.
    clock.now += timedelta(days=1)
    fire_once("a", "s", oldest_kept, "t")
    fire_once("b", "s", date(2026, 12, 10), "t")
    assert len(events) == 4


def test_fire_once_keeps_the_set_bounded_over_many_sessions(start_clock, events):
    clock = start_clock(_ct(14, 10))

    for _ in range(40):
        fire_once("rollup_failed", "net_flow", clock.now.astimezone(_ET).date(), "t")
        clock.now += timedelta(days=1)

    assert len(events) == 40  # a new session each day: every one fires
    assert len(rollups._fired) <= 4  # today and the three days before it


# ----------------------------------------------------------------------
# build_passes: empty until Task 8 and Task 12 add passes
# ----------------------------------------------------------------------


def test_build_passes_is_empty_for_now():
    assert build_passes(None) == []
    assert build_passes(lambda: None) == []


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


async def test_a_next_wake_that_is_not_in_the_future_does_not_spin(
    monkeypatch, start_clock, fresh, events, spawn
):
    clock = start_clock(_MONDAY_10_CT)
    asks = 0

    def _in_the_past(now: datetime) -> datetime:
        nonlocal asks
        asks += 1
        if asks > 100:
            # A loop that never sleeps never yields either, so no timeout could end the
            # test. Raising here ends the spin through the loop's own guard, and the
            # assertions below then fail on the count of runs.
            raise AssertionError("the scheduler is spinning on a wake in the past")
        return now - timedelta(seconds=1)

    stale = _Probe("stale", next_wake=_in_the_past)
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [stale.rollup_pass])
    start = clock.now

    spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    # Run at the next minute boundary, like a pass that asked for no earlier wake.
    assert stale.runs == [start + timedelta(minutes=k) for k in range(3)]
    assert events == []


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


async def test_scheduler_survives_a_raising_next_wake(
    monkeypatch, start_clock, fresh, events, spawn
):
    def _raises(_now: datetime) -> datetime:
        raise ValueError("bad next_wake")

    clock = start_clock(_MONDAY_10_CT)
    broken = _Probe("broken", next_wake=_raises)
    monkeypatch.setattr(rollups, "build_passes", lambda _mark: [broken.rollup_pass])
    start = clock.now

    task = spawn(run_rollups(None))
    await clock.run_for(2 * _MINUTE)

    # One alarm, sent by the scheduler, however many times the iteration fails.
    ((_template, kwargs),) = _only(events, _LOOP_FAILED)
    source, exc = kwargs["params"]
    assert (source, str(exc)) == ("scheduler", "bad next_wake")
    # Still running, and retrying after the 60 s pause rather than stopped.
    assert not task.done()
    assert broken.runs == [start + timedelta(seconds=s) for s in (0, 60, 120)]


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
    monkeypatch, start_clock, fresh, events, spawn, service_log_records
):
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
    assert (source, str(exc)) == ("heartbeat", "bad is_active")
    # It went on to the next minute and then did its job: the pass, active from the
    # third look on and never succeeding, is reported stuck.
    assert not task.done()
    assert len(_only(events, _STUCK)) == 1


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
    assert sources == ["heartbeat", "scheduler"]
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
