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
An asked wake is floored at ``_MIN_WAKE_S`` ahead, not dropped when it is not ahead:
the clock moves between the check and the sleep, so a wake a few microseconds ahead is
already behind it, and a loop whose passes do not suspend would then never yield. Every
iteration also ends in ``asyncio.sleep(0)``, so no sequence of early returns can hold
the event loop. A run that succeeds sets ``state.rollup_last_success[name]``, which
``/metrics`` and the pipeline minute line read without importing this module.

The heartbeat looks once a minute. A pass that has been active for more than
``ROLLUP_STUCK_S`` and has no success within that long is stuck, and the heartbeat
alarms. It is silent while no pass is active, so a night or a weekend is quiet, and a
process that starts mid-window is owed ``ROLLUP_STUCK_S`` to land its first success,
not blamed for the hours before it started: the window's start is the first minute the
heartbeat saw the pass active, and it looks first at the moment this task starts.

Neither loop may end. ``main`` treats a finished background task as a crash and exits
uw-stream, and Railway restarts it into the same bug with every websocket feed down. So
each loop guards its whole iteration, and each pass's ``is_active`` and ``next_wake``
call on its own. A pass whose ``is_active`` raises counts as inactive: it does not run
and the heartbeat drops its window. One whose ``next_wake`` raises still runs at each
minute boundary and is still watched, and only loses its early wake. The passes after
either still run and are still watched. A failure is logged, sent once per loop, pass
and session as ``rollup_loop_failed`` (see ``fire_once``), and the loop goes on. Only a
cancel ends one. The log lines are throttled per pass (``rate_limited_log``): Sentry
has the one event, and a pass that fails every few seconds must not write a traceback
every few seconds.
"""

from __future__ import annotations

import asyncio
import traceback
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from logger_setup import log, rate_limited_log
from sentry_setup import capture_message
from state import state

# A pass that is active, and has gone longer than this without a success, is stuck.
ROLLUP_STUCK_S = 900
# The nearest a pass can ask the scheduler to wake it: a floor on an asked wake only, so
# the next UTC minute boundary can still be under a second away. A rate cap, not a
# cadence (the fast cadence a pass asks for is 5 s). It holds a wake that is not ahead
# of the clock, or only just, to a second, so a pass cannot make the scheduler run it
# again at once.
_MIN_WAKE_S = 1
# After a scheduler iteration fails, the loop waits this long before the next one.
_LOOP_RETRY_S = 60
# ``fire_once`` keeps an alarm for the session it names and this many days after it. Five
# covers the Friday session on the Tuesday after a Monday holiday (four days back), the
# D-1 the trade-volume passes work on.
_FIRED_KEEP_DAYS = 5

_ET = ZoneInfo("America/New_York")

# (alarm, source, session) of every alarm ``fire_once`` has sent. Evicted when a key is
# added, not cleared on a session change: the trade-volume passes work on D and D-1 in
# the same minute, and clearing on change would send the alarm again at every call.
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
    not None (None means no ``net_flow:`` channel is joined). The trade-volume passes
    are always built. ``run_rollups`` calls this once.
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

    The event carries tags for routing (``alert``, ``source``); they do not change the
    grouping, which follows the template.

    The fired set is evicted, not cleared on a session change. A call that adds a key
    first drops the keys whose session is older than today ET minus ``_FIRED_KEEP_DAYS``,
    so the set holds the last few days of a few alarms and sources, and stays bounded. A
    key already in the set returns before that, so a session older than the window is
    sent once, not on every call: it stays in the set until the next key is added, and
    an alarm for it after that is sent once more.
    """
    key = (alarm, source, session)
    if key in _fired:
        return
    oldest_kept = _today_et(datetime.now(UTC)) - timedelta(days=_FIRED_KEEP_DAYS)
    _fired.difference_update({k for k in _fired if k[2] < oldest_kept})
    _fired.add(key)
    capture_message(
        template,
        level="warning",
        tags={"component": "rollups", "alert": alarm, "source": source},
        params=params,
    )


def _error_fields(exc: Exception) -> dict[str, str]:
    """What a failure log line carries about ``exc``: its type, its text and its traceback.

    The throttled logger takes ``extra`` and no ``exc_info``, so the traceback is text.
    """
    return {
        "err_type": type(exc).__name__,
        "err": str(exc),
        "traceback": "".join(traceback.format_exception(exc)),
    }


def _report_loop_failure(source: str, exc: Exception, pass_name: str = "") -> None:
    """Log a loop failure, and send ``rollup_loop_failed`` once per session.

    ``source`` names the loop, ``scheduler`` or ``heartbeat``: each has its own alarm.
    ``pass_name`` is the pass whose ``is_active`` or ``next_wake`` raised, or empty for
    a failure of the whole iteration. The log line is throttled per loop and pass, and
    so is the alarm: it is filed under ``<loop>:<pass>``, so the first pass to raise
    does not hide the next one from Sentry for the rest of the session. The names come
    from the pass list, which is small and fixed, so the fired set stays bounded.
    """
    key = f"{source}:{pass_name}"
    rate_limited_log.warning(
        scope="rollups",
        kind="loop_failed",
        message="rollup loop failed",
        extra={"loop": source, "rollup": pass_name, **_error_fields(exc)},
        key=key,
    )
    alarm_source = key if pass_name else source
    fire_once(
        "rollup_loop_failed",
        alarm_source,
        _today_et(datetime.now(UTC)),
        "rollup %s loop failed: %s",
        alarm_source,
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
        rate_limited_log.warning(
            scope="rollups",
            kind="pass_failed",
            message="rollup pass failed",
            extra={"rollup": rollup.name, **_error_fields(exc)},
            key=rollup.name,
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


def _is_active(rollup: RollupPass, now: datetime, source: str) -> bool:
    """Whether ``rollup`` is active at ``now``; a raise counts as inactive and is reported.

    ``source`` is the loop asking. One pass's bug must not keep the passes after it from
    running, or from being watched.
    """
    try:
        return rollup.is_active(now)
    except Exception as exc:
        _report_loop_failure(source, exc, rollup.name)
        return False


def _asked_wake(rollup: RollupPass, now: datetime) -> datetime | None:
    """The wake ``rollup`` asks for, at least ``_MIN_WAKE_S`` after ``now``; None if it raises.

    The floor is applied, not a filter: a wake not ahead of the clock still means the
    pass wants to run again soon. A pass whose ``next_wake`` raises (or returns what
    cannot be compared with a time) asks for nothing, and the other passes' wakes count.
    """
    try:
        return max(rollup.next_wake(now), now + timedelta(seconds=_MIN_WAKE_S))
    except Exception as exc:
        _report_loop_failure("scheduler", exc, rollup.name)
        return None


async def _schedule_once(passes: list[RollupPass]) -> None:
    """Run every active pass once, then sleep to the earliest wake any of them asks for.

    The wake is the next UTC minute boundary unless an active pass asks for an earlier
    one. An asked wake is never nearer than ``_MIN_WAKE_S``; the boundary has no floor,
    and can be less than that away. An inactive pass's ``next_wake`` is not asked.
    """
    now = datetime.now(UTC)
    for rollup in [p for p in passes if _is_active(p, now, "scheduler")]:
        await _run_pass(rollup, now)
    now = datetime.now(UTC)  # a pass can take a while
    wakes = [_next_minute(now)]
    for rollup in passes:
        if not _is_active(rollup, now, "scheduler"):
            continue
        wake = _asked_wake(rollup, now)
        if wake is not None:
            wakes.append(wake)
    await _sleep_until(min(wakes))


async def _scheduler_loop(passes: list[RollupPass]) -> None:
    """Run ``_schedule_once`` forever; an iteration that raises is reported and retried.

    The guard is ``except Exception``, so a cancel still ends the loop. A pass's own
    failure is handled inside ``_run_pass``, and a raising ``is_active`` or ``next_wake``
    inside ``_is_active`` and ``_asked_wake``; this catches what is outside them. The
    retry waits ``_LOOP_RETRY_S``, so a bug that raises every time costs a log line a
    minute, not a spin.

    Each iteration ends in ``asyncio.sleep(0)``. An iteration can return without ever
    awaiting (a pass that does not suspend, and a wake the clock has already passed by
    the time the loop sleeps), and the loop must not hold the event loop however that
    goes: the websocket feeds share it.
    """
    while True:
        try:
            await _schedule_once(passes)
        except Exception as exc:
            _report_loop_failure("scheduler", exc)
            await asyncio.sleep(_LOOP_RETRY_S)
        await asyncio.sleep(0)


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
        if not _is_active(rollup, now, "heartbeat"):  # a raise counts as inactive too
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
