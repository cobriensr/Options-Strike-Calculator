"""The rollups background task: SQL rollups from the ``ws_*`` tables into the legacy tables.

``run_rollups`` runs a scheduler loop and a heartbeat watch over one list of
``RollupPass`` objects, built once at start by ``build_passes``. A pass that is off
is in neither loop, so the heartbeat cannot alarm on it. The list is empty today:
the net-flow pass and the two trade-volume passes arrive in later tasks, so this task
runs and does nothing.

A pass is three callables and a name. ``is_active(now)`` says whether the pass has a
window open, ``run(now)`` does one pass of its work, and ``next_wake(now)`` asks for a
wake earlier than the next UTC minute boundary. A pass decides inside ``run`` whether
it has work: the loop only calls it once per wake while it is active, and a run that
finds nothing to do counts as a success.

The scheduler wakes on each UTC minute boundary, or earlier when an active pass asks
(``next_wake``), and runs every active pass once. It sleeps the remainder after an
early wake, the way ``pipeline_stats._run_reporter`` does: asyncio's timers run on the
monotonic clock and the deadline is wall clock, so a sleep can end a hair before it.
A run that succeeds sets ``state.rollup_last_success[name]``, which ``/metrics`` and
the pipeline minute line read without importing this module.

The heartbeat looks once a minute. A pass that has been active for more than
``ROLLUP_STUCK_S`` and has no success within that long is stuck, and the heartbeat
alarms. It is silent while no pass is active, so a night or a weekend is quiet, and a
process that starts mid-window is owed ``ROLLUP_STUCK_S`` to land its first success,
not blamed for the hours before it started: the window's start is the first minute the
heartbeat saw the pass active, and it looks first at the moment this task starts.

Neither loop may end. ``main`` treats a finished background task as a crash and exits
uw-stream, and Railway restarts it into the same bug with every websocket feed down. So
each loop guards its whole iteration: a failure is logged, sent once as
``rollup_loop_failed`` (see ``fire_once``), and the loop goes on. Only a cancel ends one.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from logger_setup import log
from sentry_setup import capture_message
from state import state

# A pass that is active, and has gone longer than this without a success, is stuck.
ROLLUP_STUCK_S = 900
# After a scheduler iteration fails, the loop waits this long before the next one.
_LOOP_RETRY_S = 60
# ``fire_once`` keeps an alarm for the session it names and this many days after it.
_FIRED_KEEP_DAYS = 3

_ET = ZoneInfo("America/New_York")

# (alarm, source, session) of every alarm ``fire_once`` has sent. Evicted on every call,
# not cleared on a session change: the trade-volume passes work on D and D-1 in the same
# minute, and clearing on change would send the alarm again at every call.
_fired: set[tuple[str, str, date]] = set()


@dataclass(frozen=True)
class RollupPass:
    """One rollup: when it is active, how to run it once, and when it wants a wake.

    ``name`` keys ``state.rollup_last_success`` and the heartbeat's bookkeeping, so it
    is unique across the list ``build_passes`` returns.
    """

    name: str
    is_active: Callable[[datetime], bool]
    run: Callable[[datetime], Awaitable[None]]
    next_wake: Callable[[datetime], datetime]


def build_passes(net_flow_mark: Callable[[], datetime | None] | None) -> list[RollupPass]:
    """The passes this process runs. Empty for now.

    The net-flow pass is built as a closure over ``net_flow_mark``, and only when it is
    not None (no ``net_flow:`` channel is joined). The trade-volume passes are always
    built. ``run_rollups`` calls this once.
    """
    return []


def _today_et(now: datetime) -> date:
    """The Eastern calendar date of ``now``, the session every alarm here is filed under."""
    return now.astimezone(_ET).date()


def _next_minute(now: datetime) -> datetime:
    """The first UTC minute boundary after ``now``; a whole minute on a boundary."""
    return now.replace(second=0, microsecond=0) + timedelta(minutes=1)


def fire_once(alarm: str, source: str, session: date, template: str, *params: object) -> None:
    """Send a Sentry warning at most once per ``(alarm, source, session)``.

    ``template`` is a ``%``-style message and ``params`` its arguments, sent apart so
    Sentry groups every event of one template into one issue, whatever the arguments.

    The fired set is evicted, not cleared on a session change. Each call first drops
    the keys whose session is older than today ET minus three days, so the set holds
    the last few days of a few alarms and sources, and stays bounded.
    """
    oldest_kept = _today_et(datetime.now(UTC)) - timedelta(days=_FIRED_KEEP_DAYS)
    _fired.difference_update({key for key in _fired if key[2] < oldest_kept})
    key = (alarm, source, session)
    if key in _fired:
        return
    _fired.add(key)
    capture_message(template, level="warning", params=params)


def _report_loop_failure(source: str, exc: Exception) -> None:
    """Log a loop iteration that raised, and send ``rollup_loop_failed`` once per session.

    ``source`` names the loop, ``scheduler`` or ``heartbeat``: each has its own alarm.
    """
    log.error(
        "rollup loop iteration failed",
        extra={"loop": source, "err_type": type(exc).__name__, "err": str(exc)},
        exc_info=exc,
    )
    fire_once(
        "rollup_loop_failed",
        source,
        _today_et(datetime.now(UTC)),
        "rollup %s loop failed: %s",
        source,
        exc,
    )


async def _sleep_until(target: datetime) -> None:
    """Sleep to the wall-clock instant ``target``; the remainder again after an early wake."""
    now = datetime.now(UTC)
    while now < target:
        await asyncio.sleep((target - now).total_seconds())
        now = datetime.now(UTC)


async def _run_pass(rollup: RollupPass, now: datetime) -> None:
    """Run one pass; a success is recorded, a failure is logged and sent once per session.

    The failure does not end the loop, or skip the passes after this one.
    """
    try:
        await rollup.run(now)
    except Exception as exc:
        log.error(
            "rollup pass failed",
            extra={"rollup": rollup.name, "err_type": type(exc).__name__, "err": str(exc)},
            exc_info=exc,
        )
        fire_once(
            "rollup_failed",
            rollup.name,
            _today_et(now),
            "rollup pass %s failed: %s",
            rollup.name,
            exc,
        )
        return
    state.rollup_last_success[rollup.name] = now


async def _schedule_once(passes: list[RollupPass]) -> None:
    """Run every active pass once, then sleep to the earliest wake any of them asks for.

    The wake is the next UTC minute boundary unless an active pass asks for an earlier
    one. A wake not after the clock is dropped: sleeping zero would run the passes again
    and again, so such a pass is run at the next boundary like one that asked for none.
    """
    now = datetime.now(UTC)
    for rollup in [p for p in passes if p.is_active(now)]:
        await _run_pass(rollup, now)
    now = datetime.now(UTC)  # a pass can take a while
    asked = [p.next_wake(now) for p in passes if p.is_active(now)]
    await _sleep_until(min([_next_minute(now), *(wake for wake in asked if wake > now)]))


async def _scheduler_loop(passes: list[RollupPass]) -> None:
    """Run ``_schedule_once`` forever; an iteration that raises is reported and retried.

    The guard is ``except Exception``, so a cancel still ends the loop. A pass's own
    failure is handled inside ``_run_pass``; this catches what is outside it, such as
    a raising ``is_active`` or ``next_wake``. The retry waits ``_LOOP_RETRY_S``, so a bug
    that raises every time costs a log line a minute, not a spin.
    """
    while True:
        try:
            await _schedule_once(passes)
        except Exception as exc:
            _report_loop_failure("scheduler", exc)
            await asyncio.sleep(_LOOP_RETRY_S)


def _check_stuck(
    passes: list[RollupPass], active_since: dict[str, datetime], now: datetime
) -> None:
    """Alarm for each pass that has been active, and without a success, for over the limit.

    ``active_since`` holds, by pass name, the first minute the heartbeat saw the pass
    active in its current unbroken run, and drops the entry when the pass is not
    active, so it is as small as the pass list. The heartbeat's first look is when this
    task starts, so a window already open then counts from that moment: that is the
    later of the window's start and the start of ``run_rollups``.

    A pass with no success yet counts from ``active_since``. A success from before the
    window (yesterday's) is old by the time the window opens, which on its own would
    alarm at once, so the window has to have been open for the limit too.
    """
    limit = timedelta(seconds=ROLLUP_STUCK_S)
    for rollup in passes:
        if not rollup.is_active(now):
            active_since.pop(rollup.name, None)
            continue
        since = active_since.setdefault(rollup.name, now)
        if now - since <= limit:
            continue
        if now - state.rollup_last_success.get(rollup.name, since) > limit:
            fire_once(
                "rollup_stuck",
                rollup.name,
                _today_et(now),
                "rollup pass %s has not succeeded in over %d s while active",
                rollup.name,
                ROLLUP_STUCK_S,
            )


async def _heartbeat_watch(passes: list[RollupPass]) -> None:
    """Check for stuck passes at each UTC minute boundary, forever, starting at once.

    An iteration that raises (a raising ``is_active``, say) is reported and the loop
    goes on to the next minute. The guard is ``except Exception``: a cancel ends it.
    """
    active_since: dict[str, datetime] = {}
    while True:
        now = datetime.now(UTC)
        try:
            _check_stuck(passes, active_since, now)
        except Exception as exc:
            _report_loop_failure("heartbeat", exc)
        await _sleep_until(_next_minute(now))


async def run_rollups(net_flow_mark: Callable[[], datetime | None] | None) -> None:
    """Run the scheduler and the heartbeat until cancelled. Never returns.

    ``net_flow_mark`` reads how far the net-flow handler has written
    (``NetFlowHandler.flushed_through``), or is None when no ``net_flow:`` channel is
    joined: then there is nothing to roll up, ``build_passes`` leaves the net-flow pass
    out, and this logs that once. The other passes still run.

    A TaskGroup, so a cancel stops both loops. Neither loop raises (see the module
    docstring), so the group never has an exception to propagate.
    """
    if net_flow_mark is None:
        log.info("rollups: no net_flow channel is joined, so the net-flow pass is off")
    passes = build_passes(net_flow_mark)
    async with asyncio.TaskGroup() as group:
        group.create_task(_scheduler_loop(passes), name="rollups:scheduler")
        group.create_task(_heartbeat_watch(passes), name="rollups:heartbeat")
