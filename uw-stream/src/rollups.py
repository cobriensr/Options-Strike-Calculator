"""The rollups background task: SQL rollups from the ``ws_*`` tables into the legacy tables.

``run_rollups`` runs a scheduler loop and a heartbeat watch over one list of
``RollupPass`` objects, built once at start by ``build_passes``. A pass that is off
is in neither loop, so the heartbeat cannot alarm on it. The list holds the flow-alerts
watch (see "Rows watches" at the end of this module), only when a ``flow-alerts`` channel
is joined; then one rows watch per joined table, the dark pool and gex ones (same
section); the net-flow pass (see "Net flow into flow_data" below), only when a
``net_flow:`` channel is joined; then the two trade-volume passes (see "Trade volume into
strike_trade_volume" at the end of this module), which are always there.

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
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import TYPE_CHECKING, Literal
from zoneinfo import ZoneInfo

import db
from logger_setup import log, rate_limited_log
from market_calendar import session_bounds
from sentry_setup import capture_message
from state import state

if TYPE_CHECKING:
    # Only annotations name it, so nothing here imports the handlers at run time.
    from handlers.base import Handler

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
_CT = ZoneInfo("America/Chicago")

# (alarm, source, session) of every alarm ``fire_once`` has sent. Evicted when a key is
# added, not cleared on a session change: the trade-volume passes work on D and D-1 in
# the same minute, and clearing on change would send the alarm again at every call.
_fired: set[tuple[str, str, date]] = set()


@dataclass(frozen=True)
class RollupPass:
    """One rollup: when it is active, how to run it once, and when it wants a wake.

    ``name`` keys ``state.rollup_last_success`` and the heartbeat's bookkeeping, so it
    is unique across the list ``build_passes`` returns.

    ``own_failure_alarm`` marks a pass that sends its own alarm, with the detail of what
    failed, before its ``run`` raises (the trade-volume passes send ``trade_volume_failed``
    per session). ``_run_pass`` then logs the failure but sends no ``rollup_failed`` on
    top of it: one failure is one email. The success stays unrecorded either way, so the
    heartbeat's ``rollup_stuck`` is still the escalation after ``ROLLUP_STUCK_S`` of
    failing.
    """

    name: str
    is_active: Callable[[datetime], bool]
    run: Callable[[datetime], Awaitable[None]]
    next_wake: Callable[[datetime], datetime]
    own_failure_alarm: bool = False


def build_passes(
    net_flow_mark: Callable[[], datetime | None] | None,
    flow_alerts_mark: Callable[[], datetime | None] | None = None,
    *,
    row_sources: Sequence[RowsSource] = (),
) -> list[RollupPass]:
    """The passes this process runs: the flow-alerts watch, a rows watch for each source
    given, and the net-flow pass when their marks are given, then the two trade-volume passes.

    The flow-alerts watch reads ``flow_alerts_mark`` (the time the flow-alerts handler last
    wrote a row; None means no ``flow-alerts`` channel is joined, and then it is left out).
    Each of ``row_sources`` (a joined table's handler and channels, in the order given) gets
    a watch named ``<handler name>_watch``, which reads that handler's ``last_written_at``
    live; a table that is not joined has no source and no watch. The net-flow pass reads
    ``net_flow_mark`` (None means no ``net_flow:`` channel is joined, and then it is left
    out). The trade-volume passes read the tape in ``ws_option_trades``, not a mark, so
    they are always built. ``run_rollups`` calls this once, and each watch counts its N from
    the moment it is built.
    """
    passes: list[RollupPass] = []
    if flow_alerts_mark is not None:
        watch = _RowsWatch(
            source=_FLOW_ALERTS_SOURCE,
            alarm="flow_alerts_silent",
            n_s=FLOW_ALERTS_SILENT_S,
            mark=flow_alerts_mark,
            per_outage=False,
        )
        passes.append(
            RollupPass(
                name=FLOW_ALERTS_WATCH,
                is_active=watch.is_active,
                run=watch.run,
                next_wake=_no_early_wake,
            )
        )
    for rows_source in row_sources:
        handler = rows_source.handler
        rows_watch = _RowsWatch(
            source=handler.name,
            alarm=ROWS_STOPPED,
            n_s=ROWS_STOPPED_S[handler.name],
            mark=_write_clock_of(handler),
            per_outage=True,
            rows_source=rows_source,
        )
        passes.append(
            RollupPass(
                name=f"{handler.name}_watch",
                is_active=rows_watch.is_active,
                run=rows_watch.run,
                next_wake=_no_early_wake,
            )
        )
    if net_flow_mark is not None:
        net_flow = _NetFlowPass(net_flow_mark)
        passes.append(
            RollupPass(
                name="net_flow",
                is_active=net_flow.is_active,
                run=net_flow.run,
                next_wake=net_flow.next_wake,
            )
        )
    passes.extend(_TradeVolume().passes())
    return passes


def _today_et(now: datetime) -> date:
    """The Eastern calendar date of ``now``, the session every alarm here is filed under."""
    return now.astimezone(_ET).date()


def _next_minute(now: datetime) -> datetime:
    """The first UTC minute boundary after ``now``; a whole minute on a boundary."""
    return now.replace(second=0, microsecond=0) + timedelta(minutes=1)


def _send_alarm(alarm: str, source: str, template: str, *params: object) -> None:
    """Send one rollup alarm to Sentry: a warning with the routing tags.

    ``component=rollups`` is what routes the event to the owner's email (Sentry workflow
    6507899, which emails every event), so every alarm here is sent through this one call.
    ``template`` is a ``%``-style message and ``params`` its arguments, sent apart so Sentry
    groups every event of one template into one issue, whatever the arguments. The tags
    ``alert`` and ``source`` do not change the grouping, which follows the template.
    """
    capture_message(
        template,
        level="warning",
        tags={"component": "rollups", "alert": alarm, "source": source},
        params=params,
    )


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
    _send_alarm(alarm, source, template, *params)


def _error_fields(exc: Exception) -> dict[str, str]:
    """What a failure log line carries about ``exc``: its type, its text and its traceback.

    The throttled logger takes ``extra`` and no ``exc_info``, so the traceback is text.
    """
    return {
        "err_type": type(exc).__name__,
        "err": str(exc),
        "traceback": "".join(traceback.format_exception(exc)),
    }


def _describe_error(exc: Exception) -> str:
    """``exc`` as an alarm message says it: ``Type: text``, or just ``Type`` with no text.

    An alarm that formats the raw exception ends in ``: `` when its text is empty, as
    asyncpg's ``TimeoutError`` at ``command_timeout`` is, and so names nothing.
    """
    text = str(exc)
    return f"{type(exc).__name__}: {text}" if text else type(exc).__name__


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
        _describe_error(exc),
    )


async def _sleep_until(target: datetime) -> None:
    """Sleep to the wall-clock instant ``target``; the remainder again after an early wake."""
    now = datetime.now(UTC)
    while now < target:
        await asyncio.sleep((target - now).total_seconds())
        now = datetime.now(UTC)


async def _run_pass(rollup: RollupPass, now: datetime) -> None:
    """Run one pass; a success is recorded, a failure is logged and sent once per session.

    The failure does not end the loop, or skip the passes after this one. A pass with its
    own failure alarm (``RollupPass.own_failure_alarm``) is logged but not sent as
    ``rollup_failed``: it has already alarmed, and ``rollup_stuck`` escalates a failure that
    lasts. No success is recorded for it either.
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
        if not rollup.own_failure_alarm:
            fire_once(
                "rollup_failed",
                rollup.name,
                _today_et(now),
                "rollup pass %s failed: %s",
                rollup.name,
                _describe_error(exc),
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


async def run_rollups(
    net_flow_mark: Callable[[], datetime | None] | None,
    flow_alerts_mark: Callable[[], datetime | None] | None = None,
    *,
    row_sources: Sequence[RowsSource] = (),
) -> None:
    """Run the scheduler and the heartbeat until cancelled. Never returns.

    ``net_flow_mark`` reads how far the net-flow handler has written
    (``NetFlowHandler.flushed_through``), or is None when no ``net_flow:`` channel is
    joined: then the net-flow pass has nothing to read, ``build_passes`` leaves it out,
    and this logs that once. ``flow_alerts_mark`` reads when the flow-alerts handler last
    wrote a row (``FlowAlertsHandler.last_written_at``), or is None when no ``flow-alerts``
    channel is joined: the watch is then left out and this logs that once. ``row_sources``
    are the joined dark pool and gex tables, one rows watch each (empty when neither is
    joined). The trade-volume passes still run.

    A TaskGroup, so a cancel stops both loops. Neither loop raises (see the module
    docstring), so the group never has an exception to propagate.
    """
    if net_flow_mark is None:
        log.info("rollups: no net_flow channel is joined, so the net-flow pass is off")
    if flow_alerts_mark is None:
        log.info("rollups: no flow-alerts channel is joined, so the flow-alerts watch is off")
    passes = build_passes(net_flow_mark, flow_alerts_mark, row_sources=row_sources)
    async with asyncio.TaskGroup() as group:
        group.create_task(_scheduler_loop(passes), name="rollups:scheduler")
        group.create_task(_heartbeat_watch(passes), name="rollups:heartbeat")


# ----------------------------------------------------------------------
# Net flow into flow_data
#
# The REST cron ``fetch-net-flow`` wrote one ``flow_data`` row per 5-minute label for
# SPY, QQQ and SPX: the running total of the day's ticks as of about a minute and a half
# past the label. This pass writes the same rows from the websocket's ticks in
# ``ws_net_flow_per_ticker``, so the cron can stop. Spec: "Net flow -> flow_data" in
# docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md.
# ----------------------------------------------------------------------

# The ``ws_net_flow_per_ticker`` tickers each ``flow_data`` source is summed from, keyed by
# source. ``spx_flow`` sums two: REST's ``SPX`` net-premium ticks are both chains, which the
# websocket stores as ``SPX`` and ``SPXW`` (Phase 4b: ``SPX`` alone missed the net-flow gate
# on 3 of 5 sessions, the sum passed on all). SPX has no tick before the open, so its
# 06:30-08:25 CT labels (07:30-09:25 ET) hold none and resolve empty. Until the day's first
# tick arrives the newest tick is the previous session's, so only rule (b) of ``ready`` can
# resolve them, and rule (b) needs the handler's mark (see ``_NetFlowPass._judge``).
NET_FLOW_SOURCES: dict[str, tuple[str, ...]] = {
    "spy_flow": ("SPY",),
    "qqq_flow": ("QQQ",),
    "spx_flow": ("SPX", "SPXW"),
}
# A label's value sums the ticks stamped before label + this. Phase 0a fit it to the REST
# rows, where it is the cron's own write time (``created_at`` is label + 89.5 s), and the
# owner chose it over 60 s on 2026-12-14 (the spec's Phase 0 results).
NET_FLOW_CUTOFF = timedelta(seconds=90)
# Where the running total starts. Also 0a's fit: ET midnight, not the 09:30 open.
NET_FLOW_SESSION_START: Literal["et_midnight", "rth_open"] = "et_midnight"
# The first label of a session, ET: the first REST row is 06:30 CT on every session (0a).
NET_FLOW_FIRST_LABEL = time(7, 30)
# The cron's first run, ET. A label whose whole window closed by then holds the whole
# window in the REST rows (0a: ``label + 300 s`` reproduces them exactly), so it is
# written with a cutoff of one label step, not ``NET_FLOW_CUTOFF``.
NET_FLOW_FIRST_LIVE_RUN = time(9, 26)
# From this time (CT) a label is ready on the wall clock alone: any backlog has drained
# or been lost by then, and a full outage still gets what landed.
NET_FLOW_FINAL_SWEEP_CT = time(17, 0)
# The pass runs from the session open until this time (CT).
NET_FLOW_PASS_END_CT = time(17, 30)

# How far past a label's cutoff the source's newest stored tick must be (stream time).
SETTLE_S = 5
# How long past a label's cutoff the wall clock must be before the mark can ready it.
MAX_WAIT_S = 180
# The stale-source alarm starts this long after the open: from then until the close, a
# source whose newest tick is older than this (or that has none) is stale.
STALE_TICK_S = 120
# The falling-behind alarm compares the newest resolved label (written or marked empty)
# with the latest label whose cutoff plus ``MAX_WAIT_S`` has passed: more than this apart
# is a falling-behind source.
BEHIND_S = 600

_LABEL_STEP = timedelta(minutes=5)
# While a due label waits to be ready, the pass asks the scheduler to wake it this often.
_NET_FLOW_WAKE_S = 5
# What ``next_wake`` asks for when nothing waits: later than any minute boundary.
_NO_EARLY_WAKE = timedelta(days=1)

# The labels already in ``flow_data`` for one (date, source). ``idx_flow_data_date_source_ts``
# (date, source, timestamp) serves it.
NET_FLOW_PRESENT_SQL = """
SELECT f.timestamp AS label
FROM flow_data f
WHERE f.date = $1::date AND f.source = $2::text
"""

# The newest stored tick of each of a source's tickers ($1, a list): one row per ticker, with
# ``newest`` NULL for a ticker that has no tick. Each ticker's own lateral probe keeps the
# backward scan of the covering unique index ``ws_net_flow_per_ticker_cov_uq`` (ticker, ts),
# and the LEFT join keeps a ticker with no tick in the result. A SQL ``MIN`` over the rows
# would skip the NULLs and lose that case, so ``_read_newest_tick`` takes the minimum.
NET_FLOW_NEWEST_TICK_SQL = """
SELECT k.ticker, n.newest
FROM unnest($1::text[]) AS k(ticker)
LEFT JOIN LATERAL (
    SELECT t.ts AS newest
    FROM ws_net_flow_per_ticker t
    WHERE t.ticker = k.ticker
    ORDER BY t.ts DESC
    LIMIT 1
) n ON true
"""

# One statement writes every ready missing label of one (source, cutoff): $1 the session
# date, $2 the labels, $3 the ``flow_data`` source, $4 the source's tickers (a list, summed
# together), $5 the session start, $6 the cutoff. A tick at label + cutoff belongs to the
# next label (strict ``<``).
# ``created_at`` is the moment the value is complete, not a default: labels written in one
# statement would tie on NOW(), and the prior-day reader takes the newest ``created_at``.
# An inner join leaves out a label with no tick at all. The conflict target is the
# table's unique key, ``UNIQUE(date, timestamp, source)`` from migration #4.
NET_FLOW_INSERT_SQL = """
INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at)
SELECT $1::date, l.label, $3::text,
       SUM(t.net_call_prem), SUM(t.net_put_prem), SUM(t.net_call_vol + t.net_put_vol),
       l.label + $6::interval
FROM unnest($2::timestamptz[]) AS l(label)
JOIN ws_net_flow_per_ticker t
  ON t.ticker = ANY($4::text[])
 AND t.ts >= $5::timestamptz
 AND t.ts < l.label + $6::interval
GROUP BY l.label
ON CONFLICT (date, timestamp, source) DO NOTHING
"""


def _label_grid(day: date) -> list[tuple[datetime, timedelta]]:
    """Every (label, cutoff) of ``day``'s session, due or not; empty on a closed day.

    From ``NET_FLOW_FIRST_LABEL`` through the close label, every five minutes, so a
    half day ends at its early close. A label whose window had closed by
    ``NET_FLOW_FIRST_LIVE_RUN`` has a cutoff of one label step (a whole window); every
    other label has ``NET_FLOW_CUTOFF``.
    """
    bounds = session_bounds(day)
    if bounds is None:
        return []
    close = bounds[1]
    first_live_run = datetime.combine(day, NET_FLOW_FIRST_LIVE_RUN, tzinfo=_ET)
    grid: list[tuple[datetime, timedelta]] = []
    label = datetime.combine(day, NET_FLOW_FIRST_LABEL, tzinfo=_ET).astimezone(UTC)
    while label <= close:
        whole_window = label + _LABEL_STEP <= first_live_run
        grid.append((label, _LABEL_STEP if whole_window else NET_FLOW_CUTOFF))
        label += _LABEL_STEP
    return grid


def due_labels(day: date, now: datetime) -> list[tuple[datetime, timedelta]]:
    """The (label, cutoff) pairs of ``day`` whose cutoff has passed at ``now``.

    ``day`` is the ET session date. A label is due once ``label + cutoff <= now``; whether
    it is ready to be written is ``ready``'s question.
    """
    return [(label, cutoff) for label, cutoff in _label_grid(day) if label + cutoff <= now]


def ready(
    label: datetime,
    cutoff: timedelta,
    newest_tick: datetime | None,
    now: datetime,
    mark: datetime | None,
) -> bool:
    """Whether every tick of ``label``'s window has been stored, so its value can be frozen.

    The insert keeps the first value for good, so a label written early stays wrong.
    Either:

    - (a) the source's newest stored tick is ``SETTLE_S`` past the cutoff. For a source
      summed from more than one ticker that is the oldest of their newest ticks, and None
      when any of them has none (``_read_newest_tick``), so a label waits for the slower
      ticker. Per daemon generation, the handler stores in order, so a stored tick past
      the cutoff means the earlier ones are stored too. That does not hold across a deploy
      handoff:
      ``main._shutdown`` releases the WS lease (step 1b) before it drains the handlers
      (step 2), so the new generation can store a tick past the cutoff while the old
      one's drain still holds earlier ones, and a label read in that moment can freeze
      short (see "Deploy handoff" in the README's net-flow section). Nor does it hold
      for a tick ``net_flow`` shifts because another has its millisecond: the flush's
      second insert writes it after the first committed later ticks, so a backlog flush
      that spans more than ``SETTLE_S`` past a label's cutoff can freeze the label
      without that tick, if it is read between the two inserts. The caller caps the
      tick at the clock (``_read_newest_tick``), so a stamp ahead of the clock does not
      count; or
    - (b) the wall clock is ``MAX_WAIT_S`` past the cutoff, and the net-flow handler has
      written a row stamped at or past the cutoff (``mark``), or it is past
      ``NET_FLOW_FINAL_SWEEP_CT``. That covers a quiet ticker and the close label. The mark
      stops (b) from freezing a value while a backlog is still draining.

    ``mark`` is None until the handler's first flush, and after a restart: that is no
    mark, never a satisfied one.
    """
    boundary = label + cutoff
    if newest_tick is not None and newest_tick >= boundary + timedelta(seconds=SETTLE_S):
        return True
    if now < boundary + timedelta(seconds=MAX_WAIT_S):
        return False
    return (mark is not None and mark >= boundary) or now >= _final_sweep(label)


def _final_sweep(label: datetime) -> datetime:
    """17:00 CT on ``label``'s CT date: from then on the wall clock alone readies a label."""
    return datetime.combine(label.astimezone(_CT).date(), NET_FLOW_FINAL_SWEEP_CT, tzinfo=_CT)


def _session_start(day: date, open_utc: datetime) -> datetime:
    """Where ``day``'s running total starts, as a UTC instant."""
    # Keep the ``rth_open`` branch although nothing selects it today: ``NET_FLOW_SESSION_START``
    # is "et_midnight" (Phase 0a's fit for SPY and QQQ, and Phase 4b's for SPX: 09:30 ET gives
    # identical values there), so only a test reaches it.
    if NET_FLOW_SESSION_START == "rth_open":
        return open_utc
    return datetime.combine(day, time.min, tzinfo=_ET).astimezone(UTC)


async def _read_present(source: str, day: date) -> set[datetime]:
    rows = await db.fetch("rollups:net_flow_present", NET_FLOW_PRESENT_SQL, day, source)
    return {row["label"] for row in rows}


async def _read_newest_tick(tickers: tuple[str, ...], now: datetime) -> datetime | None:
    """The source's newest stored tick, no later than ``now``; None when it has none.

    The oldest of its tickers' newest ticks, each capped at ``now``: a label is complete
    only once the slower ticker has passed it. None when any ticker has no tick, a ticker
    with a NULL ``newest`` and one with no row alike. The minimum is taken here, not in
    SQL, whose ``MIN`` skips NULLs and would turn "one ticker has no tick" into "the
    other's tick".

    The handler accepts a stamp up to 5 minutes ahead of the clock, and one such tick would
    make rule (a) of ``ready`` true early. The cap is the pass's own clock (not the
    database's ``now()``), the way the handler caps the mark it publishes
    (``NetFlowHandler.flushed_through``). A tick that lands after ``now`` is held to ``now``
    too, which only holds a label back for a run.
    """
    rows = await db.fetch("rollups:net_flow_newest_tick", NET_FLOW_NEWEST_TICK_SQL, list(tickers))
    newest = {row["ticker"]: row["newest"] for row in rows}
    capped: list[datetime] = []
    for ticker in tickers:
        stamp = newest.get(ticker)
        if stamp is None:
            return None
        capped.append(min(stamp, now))
    return min(capped)


def _by_cutoff(labels: list[tuple[datetime, timedelta]]) -> dict[timedelta, list[datetime]]:
    """``labels`` grouped by cutoff: one INSERT each, and the unit ``_alarm_on_gap`` checks."""
    groups: dict[timedelta, list[datetime]] = {}
    for label, cutoff in labels:
        groups.setdefault(cutoff, []).append(label)
    return groups


def _alarm_on_gap(
    source: str,
    day: date,
    attempted: list[tuple[datetime, timedelta]],
    present: set[datetime],
) -> None:
    """Alarm, once per source and session, when a statement wrote a label but not a later one.

    Within one statement every label sums the ticks from the same session start up to its
    own cutoff, so a later label's window holds the earlier one's: if the earlier label has
    a row (a tick lies in its window), the later one has a row too. A label with no row
    after a label with one means the statement itself is wrong (a bad bound, a cast, a
    join), and the rows it did write are wrong with it. Empty labels before the first
    written one are the normal case: a stream that joined late.

    It cannot see a statement that writes nothing at all, which looks like a quiet ticker.
    A deploy handoff can in theory raise it falsely: the other generation writes the
    earlier label with a tick this statement's snapshot did not yet hold.
    """
    for group in _by_cutoff(attempted).values():
        written = [label for label in group if label in present]
        if not written:
            continue
        holes = [label for label in group if label not in present and label > min(written)]
        if holes:
            fire_once(
                "net_flow_gap",
                source,
                day,
                "net-flow source %s has a row for label %s but none for the later label %s",
                source,
                min(written).isoformat(),
                min(holes).isoformat(),
            )
            return


class _NetFlowPass:
    """The net-flow pass: state, the three ``RollupPass`` callables, and the alarms.

    ``run`` rolls each source in turn: it reads the labels present and the source's
    newest tick (the oldest of its tickers' newest ticks, see ``_read_newest_tick``),
    writes every ready missing label (one statement per cutoff), and
    judges the stale and falling-behind alarms (a write that leaves a hole raises a third,
    ``net_flow_gap``). A source with an error does not stop the next one: the first
    error is raised once every source has had its turn, so the heartbeat and the
    once-per-session alarm see a failed pass.

    Three pieces of in-process state, each keyed by session date and evicted when the
    date is before today ET (R1):

    - ``_done``: (source, date) with every label resolved, the close label included. The
      pass makes no more db calls for it that session, so it does not wake Neon every 5 s
      until 17:30 CT.
    - ``_empty``: (source, date, label) that was ready and wrote no row. No tick lies in
      its window and no replay will bring one, so it is not tried again.
    - ``_present``: the labels in ``flow_data`` as of the source's last read. With
      ``_empty`` it tells ``next_wake`` which due labels still wait, with no db call.
    """

    def __init__(self, mark: Callable[[], datetime | None]) -> None:
        self._mark = mark
        self._done: set[tuple[str, date]] = set()
        self._empty: set[tuple[str, date, datetime]] = set()
        self._present: dict[tuple[str, date], set[datetime]] = {}

    def is_active(self, now: datetime) -> bool:
        """A trading day, from the session open until ``NET_FLOW_PASS_END_CT``."""
        day = _today_et(now)
        bounds = session_bounds(day)
        if bounds is None:
            return False
        end = datetime.combine(day, NET_FLOW_PASS_END_CT, tzinfo=_CT)
        return bounds[0] <= now < end

    def next_wake(self, now: datetime) -> datetime:
        """Five seconds on while a due label waits; else the next label's cutoff.

        A due label that is not yet resolved (written, or marked empty) waits to become
        ready, and the pass looks again every ``_NET_FLOW_WAKE_S``, so a label is written
        within seconds of being ready. Otherwise it wakes at the earliest cutoff still
        ahead, when a label comes due. A source with every label resolved asks for nothing.
        """
        day = _today_et(now)
        grid = _label_grid(day)
        due = due_labels(day, now)
        soonest = now + _NO_EARLY_WAKE
        for source in NET_FLOW_SOURCES:
            resolved = self._resolved(source, day)
            if any(label not in resolved for label, _cutoff in due):
                return now + timedelta(seconds=_NET_FLOW_WAKE_S)
            # Every due label of this source is resolved, so what is left is not due yet.
            soonest = min(
                [soonest, *(label + cutoff for label, cutoff in grid if label not in resolved)]
            )
        return soonest

    async def run(self, now: datetime) -> None:
        """Roll every source that is not done; raise the first error, after all have run."""
        day = _today_et(now)
        self._evict(day)
        bounds = session_bounds(day)
        if bounds is None:
            return
        errors: list[Exception] = []
        for source, tickers in NET_FLOW_SOURCES.items():
            if (source, day) in self._done:
                continue
            try:
                await self._roll(tickers, source, day, now, bounds)
            except Exception as exc:
                rate_limited_log.warning(
                    scope="rollups",
                    kind="net_flow_source_failed",
                    message="net-flow rollup failed for a source",
                    extra={"source": source, **_error_fields(exc)},
                    key=source,
                )
                errors.append(exc)
        if errors:
            raise errors[0]

    def _empties(self, source: str, day: date) -> set[datetime]:
        return {label for s, d, label in self._empty if s == source and d == day}

    def _resolved(self, source: str, day: date) -> set[datetime]:
        """The labels of (source, day) that need no more attention: written or empty."""
        return self._present.get((source, day), set()) | self._empties(source, day)

    def _evict(self, today: date) -> None:
        """Drop state for sessions before ``today`` ET, so each set stays a day or two long."""
        self._done = {key for key in self._done if key[1] >= today}
        self._empty = {key for key in self._empty if key[1] >= today}
        self._present = {key: v for key, v in self._present.items() if key[1] >= today}

    async def _roll(
        self,
        tickers: tuple[str, ...],
        source: str,
        day: date,
        now: datetime,
        bounds: tuple[datetime, datetime],
    ) -> None:
        """One source, one run: read, write what is ready, then judge the alarms.

        ``now`` is the scheduler's wake time, taken before the reads. That only holds a
        label back: a clock that is a little old never readies one early.
        """
        grid = _label_grid(day)
        present = await _read_present(source, day)
        newest = await _read_newest_tick(tickers, now)
        mark = self._mark()
        resolved = present | self._empties(source, day)

        # ``ready`` implies due now that the newest tick is capped at ``now``; the grid walk is
        # ``due_labels``' so that the one definition of "due" is the one that runs.
        ready_missing = [
            (label, cutoff)
            for label, cutoff in due_labels(day, now)
            if label not in resolved and ready(label, cutoff, newest, now, mark)
        ]
        if ready_missing:
            await self._write(tickers, source, day, bounds[0], ready_missing)
            present = await self._note_outcome(source, day, ready_missing)
        self._present[(source, day)] = present

        resolved = self._resolved(source, day)
        # Done: the close label is resolved, and so is every label before it. The close
        # label alone would not do: the REST cron on the cutover evening can leave it
        # present beside a gap that is not yet ready.
        if all(label in resolved for label, _cutoff in grid):
            self._done.add((source, day))
        self._judge(source, day, now, bounds, grid, newest, mark, resolved)

    async def _write(
        self,
        tickers: tuple[str, ...],
        source: str,
        day: date,
        open_utc: datetime,
        labels: list[tuple[datetime, timedelta]],
    ) -> None:
        """One INSERT per cutoff among ``labels``: at most two, a whole window and 90 s."""
        start = _session_start(day, open_utc)
        for cutoff, group in _by_cutoff(labels).items():
            await db.execute(
                "rollups:net_flow_insert",
                NET_FLOW_INSERT_SQL,
                day,
                group,
                source,
                list(tickers),
                start,
                cutoff,
            )

    async def _note_outcome(
        self, source: str, day: date, attempted: list[tuple[datetime, timedelta]]
    ) -> set[datetime]:
        """Read the labels present after a write, and mark each attempted one still absent.

        A statement can write fewer rows than labels it was given: a label with no tick
        in its window gets none (and no replay will bring one), and a label the other
        daemon generation of a deploy handoff wrote first is skipped by ``DO NOTHING``.
        The read tells the two apart, so only the first kind is marked empty. A statement
        whose outcome has a hole in it raises ``net_flow_gap`` (see ``_alarm_on_gap``).
        Returns the labels present.
        """
        present = await _read_present(source, day)
        labels = [label for label, _cutoff in attempted]
        empty = [label for label in labels if label not in present]
        self._empty.update((source, day, label) for label in empty)
        _alarm_on_gap(source, day, attempted, present)
        log.info(
            "rollups: net flow rolled",
            extra={
                "source": source,
                "date": day.isoformat(),
                "labels": len(labels),
                "written": len(labels) - len(empty),
                "empty": len(empty),
                "first_label": labels[0].isoformat(),
                "last_label": labels[-1].isoformat(),
            },
        )
        return present

    def _judge(
        self,
        source: str,
        day: date,
        now: datetime,
        bounds: tuple[datetime, datetime],
        grid: list[tuple[datetime, timedelta]],
        newest: datetime | None,
        mark: datetime | None,
        resolved: set[datetime],
    ) -> None:
        """The stale-source and falling-behind alarms, each once per source and session.

        Both stop at the close. The stale alarm starts ``STALE_TICK_S`` after the open,
        so it does not fire at every open before the first tick has had time to arrive.
        The falling-behind alarm starts once the first label is due for it (its cutoff
        plus ``MAX_WAIT_S``), and compares the newest resolved label (written or marked
        empty) with the latest label whose own cutoff plus ``MAX_WAIT_S`` has passed.
        With nothing resolved yet, the newest resolved label counts as the one before the
        first label, so a first label before the open does not alarm on a pass that has
        only just begun.

        It also waits while the handler has no ``mark``. Nothing can resolve through rule
        (b) of ``ready`` then, and a source with no tick yet today (``spx_flow`` before
        08:30 CT: its newest tick is the previous session's) resolves its pre-open labels
        only through (b). A restart before the open would otherwise leave them all
        unresolved and alarm. A handler that never writes is the stale alarm's case.
        """
        open_utc, close_utc = bounds
        if now >= close_utc:
            return
        stale_limit = timedelta(seconds=STALE_TICK_S)
        if now >= open_utc + stale_limit and (newest is None or now - newest > stale_limit):
            fire_once(
                "net_flow_stale",
                source,
                day,
                "net-flow source %s is stale: newest tick %s, over %d s old",
                source,
                "none" if newest is None else newest.isoformat(),
                STALE_TICK_S,
            )
        if mark is None:
            return
        wait = timedelta(seconds=MAX_WAIT_S)
        first_label, first_cutoff = grid[0]
        if now < first_label + first_cutoff + wait:
            return
        should_be_written = max(label for label, cutoff in grid if label + cutoff + wait <= now)
        newest_resolved = max(resolved, default=first_label - _LABEL_STEP)
        if should_be_written - newest_resolved > timedelta(seconds=BEHIND_S):
            fire_once(
                "net_flow_behind",
                source,
                day,
                "net-flow source %s is falling behind: newest label %s, but %s should be written",
                source,
                newest_resolved.isoformat(),
                should_be_written.isoformat(),
            )


# ----------------------------------------------------------------------
# Trade volume into strike_trade_volume
#
# The REST cron ``fetch-strike-trade-volume`` wrote one ``strike_trade_volume`` row per
# (label ticker, strike, side, minute) from UW's per-strike endpoint. These two passes
# write the rows from the websocket tape in ``ws_option_trades`` once a session is over,
# so the cron can stop. Spec: "Trade volume -> strike_trade_volume" in
# docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md.
# ----------------------------------------------------------------------

# The root set behind each ``strike_trade_volume`` label: the 17 ``STRIKE_IV_TICKERS`` of
# api/_lib/constants.ts, which ``test_roots_drift_matches_strike_iv_tickers`` holds equal.
# The statement binds this one set twice, as the underlyings (``ws_option_trades.ticker``)
# and as the OCC roots, so it is right whichever spelling UW stores. The three index labels
# fold the monthly root in with the weekly one, because the REST cron's paths covered every
# option on the underlying. Measured in production on 2026-12-14 (Phase 0e): the weekly
# roots are stored under the tickers SPXW, NDXP and RUTW, and the ``option_trades:SPXW``
# channel carried no SPX-root trade (NDXP and RUTW likewise no NDX- or RUT-root one). So
# today those three labels cover the weekly roots only; the monthly spellings are bound for
# the day UW stores them under the label.
STRIKE_TRADE_VOLUME_ROOTS: dict[str, frozenset[str]] = {
    "SPY": frozenset({"SPY"}),
    "SPXW": frozenset({"SPX", "SPXW"}),
    "NDXP": frozenset({"NDX", "NDXP"}),
    "RUTW": frozenset({"RUT", "RUTW"}),
    "QQQ": frozenset({"QQQ"}),
    "IWM": frozenset({"IWM"}),
    "SMH": frozenset({"SMH"}),
    "NVDA": frozenset({"NVDA"}),
    "TSLA": frozenset({"TSLA"}),
    "META": frozenset({"META"}),
    "MSFT": frozenset({"MSFT"}),
    "GOOGL": frozenset({"GOOGL"}),
    "NFLX": frozenset({"NFLX"}),
    "TSM": frozenset({"TSM"}),
    "SNDK": frozenset({"SNDK"}),
    "MSTR": frozenset({"MSTR"}),
    "MU": frozenset({"MU"}),
}

# Days of ``ws_option_trades`` the cleanup cron keeps: WS_OPTION_TRADES_RETENTION_DAYS in
# api/_lib/constants.ts, which ``test_retention_days_matches_ts`` holds equal. The sweep
# deletes the rows before ET midnight of (today ET minus this many calendar days)
# (``CUTOFF_SQL`` in api/cron/cleanup-ws-option-trades.ts). So a session dated D is whole
# while D >= today ET minus this, and is being pruned after: it must not be written then,
# or a half-pruned session would be frozen half full. A Friday session is whole on
# Saturday and Sunday, and gone from Monday 00:00 ET.
WS_OPTION_TRADES_RETENTION_DAYS = 2

# A session is written from its close plus this. The insert keeps the first value for good,
# so a session still in progress, or whose last prints have not landed, must wait.
TRADE_VOLUME_SETTLE = timedelta(minutes=30)
# The evening pass runs on a trading day from close + ``TRADE_VOLUME_SETTLE`` until this (CT).
TRADE_VOLUME_EVENING_END_CT = time(17, 30)
# The catch-up pass runs every day, weekends included, from the first of these to the
# second (CT): before the open, so never against market-hours inserts.
TRADE_VOLUME_CATCHUP_START_CT = time(7, 0)
TRADE_VOLUME_CATCHUP_END_CT = time(7, 30)
# A pass that failed tries again in the next slot of this many seconds: its retry cadence.
TRADE_VOLUME_RETRY_S = 300
# The limit, in seconds, of each of the 17 insert statements. The pool's is 30 s
# (``command_timeout``), and the biggest statement sat at that edge: before the planner
# settings below, a committed run took 107 to 161 s for the 17, and the 15:30 CT attempt
# timed out on 12-17, 12-18 and 12-21 (at 30 s) and 12-22 and 12-23 (at 120 s). The limit
# stays 120 s, with the retry as the backstop: one first-read bitmap run of SPY's SELECT
# on 12-23 ran past 170 s, which is unexplained.
TRADE_VOLUME_STATEMENT_TIMEOUT_S = 120

# Postgres settings of the insert transaction (``db.execute_in_transaction(settings=...)``),
# which end with it: plain index scans and sequential scans off, so each of the 17 inserts
# reads only its own label's rows of ``ws_option_trades`` through
# ``ws_option_trades_ticker_executed_idx`` (a bitmap scan on ``ticker`` and ``executed_at``),
# each heap page once, in physical order.
#
# Why. Without them the planner walks ``ws_option_trades_executed_idx`` over the whole
# session and applies ``ticker = ANY(...)`` as a filter, the custom plan for SPY, SPXW and
# NVDA and the generic plan alike (plain ``EXPLAIN``, read-only, 2026-12-23). An
# ``INSERT ... SELECT`` gets no parallel workers, so each statement read every ticker's rows
# of the session, 17 times over: about 12 GB a session against a 6 GB file cache and 909 MB
# of ``shared_buffers``. The 15:30 CT attempt hit the 120 s limit on its first statement
# (SPY) on 12-22 and 12-23. SPY's rows sit on about 19 to 21% of a session's heap pages.
# SPY's SELECT body, ``EXPLAIN (ANALYZE, BUFFERS)`` with no parallel workers, on the
# 12-21 to 12-23 sessions: the bitmap plan took 19.0 s cold and 10.8 s warm; the walk took
# 37.7 s warm and was past the statement timeout (110 s) cold.
#
# Both are needed. With only ``enable_indexscan`` off, a full sequential scan of the heap is
# within about 15% of the bitmap plan's cost for SPY (about 3.9M), and a busy day could tip
# the planner to a serial scan of 32 GB. ``enable_indexscan = off`` turns off index-only
# scans too; bitmap scans stay. Only the access path changes: the rows written, and the
# ``ON CONFLICT`` check on ``strike_trade_volume``, are the same. Spec:
# docs/superpowers/specs/2026-12-23-trade-volume-ticker-read-design.md.
#
# Statement ``i`` of the transaction is the ``i``-th label of ``STRIKE_TRADE_VOLUME_ROOTS``
# (SPY is 0), which is how the ``db transaction statement failed`` warning and
# ``elapsed_by_label`` name a statement.
TRADE_VOLUME_PLANNER_SETTINGS = {"enable_indexscan": "off", "enable_seqscan": "off"}

TRADE_VOLUME_EVENING = "trade_volume_evening"
TRADE_VOLUME_CATCHUP = "trade_volume_catchup"

# The label tickers in ``strike_trade_volume`` for one session: $1 the label tickers, $2 the
# session open, $3 the close. A row for any of them in a regular-session minute means the
# session is written, or was written by the REST cron. ``idx_strike_trade_volume_ticker_ts``
# (ticker, ts DESC) serves it, and a hit ends the scan.
TRADE_VOLUME_PRESENT_SQL = """
SELECT 1 AS present
FROM strike_trade_volume
WHERE ticker = ANY($1::text[])
  AND ts >= $2::timestamptz AND ts < $3::timestamptz
LIMIT 1
"""

# Which of the label tickers in $1 have a row in a session ($2 the open, $3 the close). It
# sorts the labels whose insert wrote 0 rows: a label with rows (another writer's, which
# got there between the presence probe and the transaction) is full, one without had an
# empty tape. One round trip for all of them: each label is an EXISTS, which the same
# index serves and which ends at its first hit.
TRADE_VOLUME_LABELS_WITH_ROWS_SQL = """
SELECT t.label
FROM unnest($1::text[]) AS t(label)
WHERE EXISTS (
    SELECT 1
    FROM strike_trade_volume s
    WHERE s.ticker = t.label
      AND s.ts >= $2::timestamptz AND s.ts < $3::timestamptz
)
"""

# One statement writes one label ticker's session: $1 the label ticker, $2 the underlyings
# and $5 the OCC roots (the label's one root set twice), $3 the session open, $4 the close.
# ``ws_option_trades`` has no root column: the root is the OCC symbol less its last 15
# characters (YYMMDD, C or P, the 8-digit strike). ``mid_vol`` is total - ask - bid, as the
# cron had it, so it includes ``no_side``. Expiries are combined, as UW's endpoint combined
# them. The COALESCEs are needed: an explicit NULL into a NOT NULL DEFAULT 0 column raises,
# it does not take the default. ``GROUP BY 2, 3, 4`` is strike, side and minute, by select-list
# position, so the strike grouped on is the rounded one: ``ws_option_trades.strike`` is
# NUMERIC(10,3) and ``strike_trade_volume.strike`` NUMERIC(10,2), so two strikes that differ
# only in the third decimal are one row here. (Grouped on the raw strike they would be two
# groups, collide on the unique key after the insert rounds them, and DO NOTHING would drop
# the second one's volume.) Keep the position: ``GROUP BY strike`` would name the table's raw
# column, and the rounded expression has no name of its own to group by. The conflict target
# is the unique index ``uniq_strike_trade_volume_key``.
TRADE_VOLUME_INSERT_SQL = """
INSERT INTO strike_trade_volume
    (ticker, strike, side, ts, bid_side_vol, ask_side_vol, mid_vol, total_vol)
SELECT $1::text, round(strike, 2),
       CASE option_type WHEN 'C' THEN 'call' ELSE 'put' END,
       date_trunc('minute', executed_at),
       COALESCE(SUM(size) FILTER (WHERE side = 'bid'), 0),
       COALESCE(SUM(size) FILTER (WHERE side = 'ask'), 0),
       SUM(size) - COALESCE(SUM(size) FILTER (WHERE side = 'ask'), 0)
                 - COALESCE(SUM(size) FILTER (WHERE side = 'bid'), 0),
       SUM(size)
FROM ws_option_trades
WHERE ticker = ANY($2::text[])
  AND executed_at >= $3::timestamptz AND executed_at < $4::timestamptz
  AND canceled = FALSE
  AND left(option_chain, length(option_chain) - 15) = ANY($5::text[])
GROUP BY 2, 3, 4
ON CONFLICT (ticker, strike, side, ts) DO NOTHING
"""

_Bounds = tuple[datetime, datetime]


def _eligible(now: datetime) -> dict[date, _Bounds]:
    """The sessions a trade-volume pass may write at ``now``, oldest first, with their bounds.

    A trading day D with D >= today ET minus ``WS_OPTION_TRADES_RETENTION_DAYS`` (the sweep
    has not started on it) and its close plus ``TRADE_VOLUME_SETTLE`` passed. The close is
    the real one, 13:00 ET on a half day. Today's session is in it only once it is over.
    """
    today = _today_et(now)
    sessions: dict[date, _Bounds] = {}
    for back in range(WS_OPTION_TRADES_RETENTION_DAYS, -1, -1):
        day = today - timedelta(days=back)
        bounds = session_bounds(day)
        if bounds is not None and bounds[1] + TRADE_VOLUME_SETTLE <= now:
            sessions[day] = bounds
    return sessions


def _evening_is_active(now: datetime) -> bool:
    """A trading day, from its close + ``TRADE_VOLUME_SETTLE`` until 17:30 CT."""
    day = _today_et(now)
    bounds = session_bounds(day)
    if bounds is None:
        return False
    end = datetime.combine(day, TRADE_VOLUME_EVENING_END_CT, tzinfo=_CT)
    return bounds[1] + TRADE_VOLUME_SETTLE <= now < end


def _catchup_is_active(now: datetime) -> bool:
    """Every day, from 07:00 CT until 07:30 CT."""
    day = now.astimezone(_CT).date()
    start = datetime.combine(day, TRADE_VOLUME_CATCHUP_START_CT, tzinfo=_CT)
    end = datetime.combine(day, TRADE_VOLUME_CATCHUP_END_CT, tzinfo=_CT)
    return start <= now < end


def _no_early_wake(now: datetime) -> datetime:
    """These passes keep to the scheduler's UTC minute, and their own slot cadence inside it."""
    return now + _NO_EARLY_WAKE


class _TradeVolume:
    """The state the two trade-volume passes share, and the two ``RollupPass`` entries.

    The evening pass writes today's session once it is over. The catch-up pass writes any
    session still inside the retention window that has no rows: what an evening that
    failed, or a restart or a deploy that fell across it, left. For each session a pass
    has no record of, it asks whether the session has any row, and if not writes all 17
    label tickers in one transaction (``db.execute_in_transaction``). The insert keeps
    the first value for good, so a session is written whole or not at all, and one with
    any row is skipped whole. That keeps the REST cron's rows on the cutover day and makes
    a rerun harmless.

    A label whose tape is empty writes 0 rows and its insert still succeeds. The row
    count of each label is read from the transaction's command tags and logged, with the
    seconds each statement took (``elapsed_by_label``); the labels with 0 are looked up
    once more, and those still without rows are alarmed as one
    ``trade_volume_empty_labels`` event for the pass and session (``_alarm_empty_labels``).
    The transaction sets ``TRADE_VOLUME_PLANNER_SETTINGS``, so each statement reads its own
    label's rows through the ticker index and not the whole session.

    In-process state, keyed by session date and bounded (R1):

    - ``_done``: (pass name, date) of each session written by that pass or already
      present. A session whose 17 labels all wrote 0 rows is written too: it is in the
      set (and alarmed) with no rows in the table. A date in it is not asked about again
      by either pass (a session the evening wrote costs the morning's catch-up no db
      call), so after the write the evening makes no db call until 17:30 CT. Evicted by
      date, below today ET minus ``WS_OPTION_TRADES_RETENTION_DAYS``: no pass may write
      an older session.
    - ``_failed``: by pass name, the slot and the first error of its last attempt, while
      that attempt failed. One entry a pass.

    A failed pass tries again at the next ``TRADE_VOLUME_RETRY_S`` slot. In the minutes
    between, a run raises the failure again without a db call, so the minutes are not
    counted as successes: the pass reads as failing to the heartbeat until an attempt
    works, and ``state.rollup_last_success`` shows it only after one has.

    A uw-stream deploy handoff can run the same pass in two generations at once. The
    second's writes find the first's keys and do nothing; if both are inside their
    transaction at once, Postgres can abort one for a deadlock. That one raises, alarms,
    and the next slot finds the session written.
    """

    def __init__(self) -> None:
        self._done: set[tuple[str, date]] = set()
        self._failed: dict[str, tuple[int, Exception]] = {}

    def passes(self) -> list[RollupPass]:
        # Both file ``trade_volume_failed`` per session before they raise, so the generic
        # ``rollup_failed`` is left out (``RollupPass.own_failure_alarm``).
        return [
            RollupPass(
                name=TRADE_VOLUME_EVENING,
                is_active=_evening_is_active,
                run=self._run_evening,
                next_wake=_no_early_wake,
                own_failure_alarm=True,
            ),
            RollupPass(
                name=TRADE_VOLUME_CATCHUP,
                is_active=_catchup_is_active,
                run=self._run_catchup,
                next_wake=_no_early_wake,
                own_failure_alarm=True,
            ),
        ]

    async def _run_evening(self, now: datetime) -> None:
        today = _today_et(now)
        sessions = {day: bounds for day, bounds in _eligible(now).items() if day == today}
        await self._run(TRADE_VOLUME_EVENING, now, sessions)

    async def _run_catchup(self, now: datetime) -> None:
        await self._run(TRADE_VOLUME_CATCHUP, now, _eligible(now))

    def _is_done(self, day: date) -> bool:
        return any(done_day == day for _name, done_day in self._done)

    def _evict(self, today: date) -> None:
        oldest = today - timedelta(days=WS_OPTION_TRADES_RETENTION_DAYS)
        self._done = {key for key in self._done if key[1] >= oldest}

    async def _run(self, name: str, now: datetime, sessions: dict[date, _Bounds]) -> None:
        """Write each of ``sessions`` that has no record of rows; raise the first error after all.

        A session whose attempt fails does not stop the next one, and is alarmed under its
        own date (``trade_volume_failed``): the date written, not today's, so a D-1
        catch-up failure and a D evening failure are different alarms.
        """
        self._evict(_today_et(now))
        pending = {day: bounds for day, bounds in sessions.items() if not self._is_done(day)}
        if not pending:
            self._failed.pop(name, None)
            return
        slot = int(now.timestamp()) // TRADE_VOLUME_RETRY_S
        failed = self._failed.get(name)
        if failed is not None and failed[0] == slot:
            raise failed[1]
        errors: list[Exception] = []
        for day, bounds in pending.items():
            try:
                await self._roll_day(name, day, bounds)
            except Exception as exc:
                rate_limited_log.warning(
                    scope="rollups",
                    kind="trade_volume_failed",
                    message="trade-volume rollup failed for a session",
                    extra={"rollup": name, "date": day.isoformat(), **_error_fields(exc)},
                    key=f"{name}:{(_today_et(now) - day).days}",
                )
                fire_once(
                    "trade_volume_failed",
                    name,
                    day,
                    "trade-volume rollup %s failed for session %s: %s",
                    name,
                    day.isoformat(),
                    _describe_error(exc),
                )
                errors.append(exc)
        if errors:
            self._failed[name] = (slot, errors[0])
            raise errors[0]
        self._failed.pop(name, None)

    async def _roll_day(self, name: str, day: date, bounds: _Bounds) -> None:
        """One session: skip it if it has rows, else write all 17 label tickers at once."""
        open_utc, close_utc = bounds
        started = asyncio.get_running_loop().time()
        present = await db.fetch(
            "rollups:trade_volume_present",
            TRADE_VOLUME_PRESENT_SQL,
            list(STRIKE_TRADE_VOLUME_ROOTS),
            open_utc,
            close_utc,
        )
        if present:
            self._done.add((name, day))
            log.info(
                "rollups: trade volume already present",
                extra={"rollup": name, "date": day.isoformat()},
            )
            return
        statements: list[tuple[str, tuple[object, ...]]] = []
        for label, roots in STRIKE_TRADE_VOLUME_ROOTS.items():
            members = sorted(roots)
            statements.append(
                (TRADE_VOLUME_INSERT_SQL, (label, members, open_utc, close_utc, members))
            )
        # One (command tag, seconds) per statement, in label order: statement ``i`` is the
        # ``i``-th label of ``STRIKE_TRADE_VOLUME_ROOTS``.
        results = await db.execute_in_transaction(
            "rollups:trade_volume_insert",
            statements,
            timeout=TRADE_VOLUME_STATEMENT_TIMEOUT_S,
            settings=TRADE_VOLUME_PLANNER_SETTINGS,
        )
        self._done.add((name, day))
        by_label = dict(zip(STRIKE_TRADE_VOLUME_ROOTS, results, strict=True))
        rows_by_label = {
            label: db.parse_insert_status(tag) for label, (tag, _s) in by_label.items()
        }
        log.info(
            "rollups: trade volume rolled",
            extra={
                "rollup": name,
                "date": day.isoformat(),
                "labels": len(statements),
                "rows": sum(rows_by_label.values()),
                "rows_by_label": rows_by_label,
                "elapsed_by_label": {
                    label: round(seconds, 1) for label, (_tag, seconds) in by_label.items()
                },
                "elapsed_s": round(asyncio.get_running_loop().time() - started, 1),
            },
        )
        empty = [label for label, rows in rows_by_label.items() if rows == 0]
        if empty:
            await self._alarm_empty_labels(name, day, bounds, empty)

    async def _alarm_empty_labels(
        self, name: str, day: date, bounds: _Bounds, empty: list[str]
    ) -> None:
        """Alarm on the labels that wrote 0 rows and are still without rows in the session.

        A label with an empty tape (its channel not joined, a ticker UW spells another way,
        the feed down) writes nothing and the insert still succeeds, so nothing else would
        say so. One follow-up probe finds which of ``empty`` have rows after all (another
        writer's, ahead of this transaction): those are logged, and the rest are one
        ``trade_volume_empty_labels`` alarm for the session, not one event a label. The
        date was marked done before this: the write committed, and the next slot has
        nothing to write. A probe that raises propagates, and ``_run`` alarms it by name.
        """
        open_utc, close_utc = bounds
        rows = await db.fetch(
            "rollups:trade_volume_labels",
            TRADE_VOLUME_LABELS_WITH_ROWS_SQL,
            empty,
            open_utc,
            close_utc,
        )
        present = {row["label"] for row in rows}
        if present:
            log.info(
                "rollups: trade volume labels present",
                extra={
                    "rollup": name,
                    "date": day.isoformat(),
                    "labels_present": [label for label in empty if label in present],
                },
            )
        still_empty = [label for label in empty if label not in present]
        if still_empty:
            fire_once(
                "trade_volume_empty_labels",
                name,
                day,
                "trade-volume rollup %s wrote no rows for session %s, empty labels: %s",
                name,
                day.isoformat(),
                ", ".join(still_empty),
            )


# ----------------------------------------------------------------------
# Rows watches
#
# ``ws_flow_alerts`` is the only source of whale flow (``computeWhaleFlowPositioning`` in
# api/_lib/uw-deltas.ts reads it, and so does the analyze prompt). The ``flow-alerts``
# channel shares a socket with option_trades channels, so when only it stops, the
# stuck-socket watchdog stays quiet: ``subscription_watchdog`` catches a missing ack or a
# NACK for it, not a channel that went silent after joining. This pass alarms on that.
#
# The clock is the time the handler last wrote a flow-alert row (``last_written_at``, set
# after a flush returns), whatever the ticker. A ticker's own gaps are long (SPXW alone goes
# quiet for up to five minutes), so a filter by ticker would be noisy. Production, 12-14 to
# 12-16, 08:45 to 15:00 CT: the worst gap between rows of any ticker was 16 to 18 s
# (p99.9 8 s), so five minutes is more than 17 times it.
#
# The dark pool (``off_lit_trades``) and gex (``gex_strike_expiry``) tables get the same
# watch, one each, because a UW field rename on a firehose channel makes the handler reject
# every row while its frames keep arriving: no handler error, no rows. They differ from
# flow-alerts in one way: a flow-alerts outage emails once per session, and these re-arm once
# a write lands, so a second outage the same day emails too (owner decision 6, spec
# 2026-12-24-uw-stream-tier2b-design.md). Neither skips a Neon outage hold (decision 7): the
# message carries the handler's held rows, so the owner can tell a hold from a shape change.
#
# The same two watches also check for empty columns (``column_empty``, owner decision 5). A
# UW rename of one field leaves the rows landing, since the parsers write NULL for a key that
# is gone, so the table's clock keeps moving. Each handler names the columns UW always fills
# (``Handler.watched_columns``) and keeps a clock for each, the time a landed write last had
# a value there. A column that has none for more than N seconds, while rows are landing, is
# reported once until a value comes back.
# ----------------------------------------------------------------------

FLOW_ALERTS_WATCH = "flow_alerts_watch"
# The owner's pick: a newest write older than this is a silent channel.
FLOW_ALERTS_SILENT_S = 300
# The watch opens this long after the session's open, so the first quarter hour, when the
# channel may not have its first row yet, is not watched. The clock is not re-based at the
# open: a process that has been up since yesterday, with no row in the five minutes before
# 08:45 CT, alarms at 08:45 CT, the first minute of the window. It closes at the session's
# close, the early one on a half day.
FLOW_ALERTS_WATCH_AFTER_OPEN = timedelta(minutes=15)

ROWS_STOPPED = "rows_stopped"
# The empty-column alarm that shares ``rows_stopped``'s alert floor.
COLUMN_EMPTY = "column_empty"
# Per table, a newest write more than this many seconds old is a stopped table: N = max(300 s,
# 3 x the worst gap seen). Dark pool: worst gap 34 s over the 8 sessions 12-15 to 12-24. Gex:
# worst gap 15 s on 12-24, a half day (the first full session is still to measure). The keys
# are the handlers' names, and the closed set of sources.
ROWS_STOPPED_S: Mapping[str, int] = {"off_lit_trades": 300, "gex_strike_expiry": 300}
# At most one event per table in this many seconds, shared by ``rows_stopped`` and
# ``column_empty``: a Neon slowdown that stops one table must not send an email a minute.
ROWS_ALERT_FLOOR_S = 300

_FLOW_ALERTS_SOURCE = "flow-alerts"
_FLOW_ALERTS_SILENT_TEMPLATE = (
    "flow-alerts has written no row for over %d s (newest write, or the start: %s)"
)
_ROWS_STOPPED_TEMPLATE = (
    "%s has written no row for over %d s "
    "(newest write, or the start: %s; newest frame: %s; held rows: %d)"
)
_COLUMN_EMPTY_TEMPLATE = (
    "%s rows are landing with %s empty on every row for over %d s (newest write: %s)"
)


@dataclass(frozen=True)
class RowsSource:
    """A table a rows watch covers: the handler that writes it, and the channels it serves.

    Both are read live. ``handler.last_written_at`` and ``handler.column_filled_at`` are read
    on every run of the watch. The handler's ``held_rows`` (``state.handler(handler.name)``)
    and each channel's ``ChannelMetrics.last_message_ts`` are read only when an event fires.
    ``channels`` is every channel that maps to this handler (``main._row_sources`` sorts
    them).
    """

    handler: Handler
    channels: tuple[str, ...]


def _write_clock_of(handler: Handler) -> Callable[[], datetime | None]:
    """A mark that reads ``handler.last_written_at`` on each call, not the value it has now."""
    return lambda: handler.last_written_at


class _RowsWatch:
    """A rows-stopped watch: one ``RollupPass`` that alarms when a table has no new row.

    ``mark`` reads the handler's ``last_written_at`` (None until its first flush). The clock
    is the later of that and the start of this process: a deploy in mid-session starts a
    fresh clock, and a write left from yesterday (or last Friday) is not a reason to alarm
    at once. The alarm is due when the clock is more than ``n_s`` old (``>``: exactly N is
    not over N). The pass runs on each UTC minute while the window is open. Nothing here
    skips a hold: a Neon outage that stops the writes is a stopped table.

    ``per_outage=False`` is flow-alerts: the alarm goes through ``fire_once``, so it is sent at
    most once per session however long the channel stays silent, and it keeps no state.

    ``per_outage=True`` (the dark pool and gex tables, which need a ``rows_source``) sends
    ``capture_message`` itself, since ``fire_once`` allows one per session, and keeps its own
    state: armed or fired, the clock it fired on, the session, whether the held-back line was
    logged, and the time of its last event. It is one set per source, and a source is one of
    a closed set (R1), so nothing grows or needs evicting.

    - It fires once while the source is armed and the clock is over N old.
    - A write later than the clock it fired on ends the outage: the source is armed again and
      a line logs that rows resumed. A new ET session arms it as well.
    - At most one event goes out per ``ROWS_ALERT_FLOOR_S`` (``_last_event_at``, which the
      empty-column check shares). An event the floor holds back stays due: a line logs it
      once per outage, and it is sent at the first later pass where it is still due and the
      floor has lifted. If rows come back first, nothing is sent.

    The same pass also judges the handler's ``watched_columns``, the empty-column check
    (``_judge_columns``), and only while rows land (the clock is at most ``n_s`` old): with
    rows stopped, ``rows_stopped`` says so and the columns stay quiet, so one outage is one
    email. A column's own clock is the latest of ``column_filled_at[name]`` (the time a landed
    write last had a value there), the start of this process, and ``_resumed_at``, the first
    pass that saw rows landing after a pass that saw them stopped. The last two keep a restart
    or an outage that ended from reading as a column that has been empty. It is due when that
    clock is more than ``n_s`` old. Its state is one entry a watched column (a fixed list, so
    a closed set, R1): the clock the event went out on, None while armed.

    - One event a pass names every armed column that is due, with the newest write. It
      shares the floor above, and moves ``_last_event_at`` when it is sent. A column the floor
      holds back stays due, and is sent at the first later pass where it is still due.
    - A column fires once. A value that lands later than the clock it fired on arms it again,
      and a line logs that the column filled again. A new ET session arms every column and
      clears the resume floor, so a column with no value since the previous session is
      reported at the session's first pass.
    - Not covered: a column empty on some rows only. That is a partial loss.

    The pass records a success on every run it finishes, a stopped table included: what it
    watches is the table, and its alarm is the event. A failure to read the mark raises,
    and ``rollup_failed`` is its alarm, and ``rollup_stuck`` the escalation.
    """

    def __init__(
        self,
        *,
        source: str,
        alarm: str,
        n_s: int,
        mark: Callable[[], datetime | None],
        per_outage: bool,
        rows_source: RowsSource | None = None,
    ) -> None:
        if per_outage and rows_source is None:
            raise ValueError(
                "a per-outage rows watch needs a rows_source (its handler and channels)"
            )
        if not per_outage and source != _FLOW_ALERTS_SOURCE:
            # The once-per-session message names flow-alerts in its template.
            raise ValueError(f"a once-per-session rows watch is the {_FLOW_ALERTS_SOURCE} watch")
        self._source = source
        self._alarm = alarm
        self._n_s = n_s
        self._mark = mark
        self._per_outage = per_outage
        self._started = datetime.now(UTC)
        self.rows_source = rows_source
        self._handler_name = source if rows_source is None else rows_source.handler.name
        self._channels = () if rows_source is None else rows_source.channels
        # The per-outage state. ``_fired_on`` is the clock the event went out on: None while
        # the source is armed, and a write later than it ends the outage.
        self._fired_on: datetime | None = None
        self._session: date | None = None
        self._held_back_logged = False
        # When this source last sent an event: the floor counts from it.
        self._last_event_at: datetime | None = None
        # The empty-column state, one entry per watched column of the handler (a fixed list).
        # ``_column_fired_on`` is the clock each column's event went out on, None while it is
        # armed. ``_was_stopped`` says the last pass saw rows stopped, and ``_resumed_at`` is
        # the first pass that saw them land after that: both floor a column's clock, and a new
        # session clears both.
        self._handler = None if rows_source is None else rows_source.handler
        self._columns: tuple[str, ...] = (
            () if self._handler is None else tuple(n for n, _i in self._handler.watched_columns)
        )
        self._column_fired_on: dict[str, datetime | None] = dict.fromkeys(self._columns)
        self._column_held_back_logged = False
        self._was_stopped = False
        self._resumed_at: datetime | None = None

    def is_active(self, now: datetime) -> bool:
        """A trading day, from its open + ``FLOW_ALERTS_WATCH_AFTER_OPEN`` until its close."""
        bounds = session_bounds(_today_et(now))
        if bounds is None:
            return False
        open_utc, close_utc = bounds
        return open_utc + FLOW_ALERTS_WATCH_AFTER_OPEN <= now < close_utc

    async def run(self, now: datetime) -> None:
        last = self._mark()
        since = self._started if last is None else max(last, self._started)
        if self._per_outage:
            self._judge(now, last, since)
        elif now - since > timedelta(seconds=self._n_s):
            fire_once(
                self._alarm,
                self._source,
                _today_et(now),
                _FLOW_ALERTS_SILENT_TEMPLATE,
                self._n_s,
                since.isoformat(),
            )

    def _judge(self, now: datetime, last: datetime | None, since: datetime) -> None:
        """One per-outage pass: re-arm, then send the event or hold it back.

        While rows land (the clock at most ``n_s`` old), the pass also re-arms the watched
        columns and judges them (``_judge_columns``). While rows are stopped it does not.
        """
        session = _today_et(now)
        if session != self._session:
            self._session = session
            self._fired_on = None
            self._held_back_logged = False
            self._column_fired_on = dict.fromkeys(self._columns)
            self._column_held_back_logged = False
            # The resume floor is not carried over: a column with no value since the previous
            # session is reported at this session's first pass, as flow-alerts reports a
            # channel that was already quiet at the open.
            self._was_stopped = False
            self._resumed_at = None
        if self._fired_on is not None and last is not None and last > self._fired_on:
            log.info(
                "rows resumed",
                extra={
                    "source": self._source,
                    "stopped_s": int((last - self._fired_on).total_seconds()),
                },
            )
            self._fired_on = None
        self._rearm_filled_columns()
        if now - since <= timedelta(seconds=self._n_s):
            self._held_back_logged = False  # rows are landing: any outage is over
            if self._was_stopped:
                # The first pass to see rows land after a pass that saw them stopped.
                self._was_stopped = False
                self._resumed_at = now
            self._judge_columns(now, since)
            return
        # Rows are stopped: ``rows_stopped`` says so, and the columns are not judged.
        self._was_stopped = True
        if self._fired_on is not None:
            return  # this outage has had its event
        held_for = self._inside_floor(now)
        if held_for is not None:
            if not self._held_back_logged:
                self._held_back_logged = True
                self._log_held_back(self._alarm, held_for)
            return
        params = (
            self._source,
            self._n_s,
            since.isoformat(),
            self._frame_age(now),
            state.handler(self._handler_name).held_rows,
        )
        self._fired_on = since
        self._last_event_at = now
        _send_alarm(self._alarm, self._source, _ROWS_STOPPED_TEMPLATE, *params)

    def _inside_floor(self, now: datetime) -> timedelta | None:
        """How long ago the last event went out, when that is inside the alert floor.

        None when there has been none, or it went out ``ROWS_ALERT_FLOOR_S`` ago or longer.
        """
        if self._last_event_at is None:
            return None
        since_last_event = now - self._last_event_at
        if since_last_event < timedelta(seconds=ROWS_ALERT_FLOOR_S):
            return since_last_event
        return None

    def _log_held_back(self, alarm: str, since_last_event: timedelta) -> None:
        log.warning(
            "alarm held back by the alert floor",
            extra={
                "source": self._source,
                "alarm": alarm,
                "since_last_event_s": int(since_last_event.total_seconds()),
            },
        )

    def _rearm_filled_columns(self) -> None:
        """Arm each fired column that a value has landed in since the clock it fired on."""
        if self._handler is None:
            return
        for name in self._columns:
            fired_on = self._column_fired_on[name]
            filled = self._handler.column_filled_at[name]
            if fired_on is not None and filled is not None and filled > fired_on:
                log.info("column filled again", extra={"source": self._source, "column": name})
                self._column_fired_on[name] = None

    def _judge_columns(self, now: datetime, since: datetime) -> None:
        """The empty-column check: send one event naming every armed column that is due.

        Called only while rows land: ``now - since`` is at most ``n_s``. ``since`` is the
        newest write whenever a column is due, and the message names it as that. A due column
        has a clock over ``n_s`` old that is no earlier than the start, so the start is over
        ``n_s`` old too, and ``since``, the later of the start and the mark, is not: it is the
        mark. A column the floor holds back stays armed and due, and is sent at a later pass
        where it still is. A column with no value since the previous session is due at the
        session's first pass (08:45 CT), since a new session clears the resume floor, as the
        flow-alerts watch reports a channel that was already quiet at the open.
        """
        if self._handler is None:
            return
        n = timedelta(seconds=self._n_s)
        due: dict[str, datetime] = {}
        for name in self._columns:
            if self._column_fired_on[name] is not None:
                continue
            clock = max(
                c
                for c in (self._handler.column_filled_at[name], self._started, self._resumed_at)
                if c is not None
            )
            if now - clock > n:
                due[name] = clock
        if not due:
            self._column_held_back_logged = False
            return
        held_for = self._inside_floor(now)
        if held_for is not None:
            if not self._column_held_back_logged:
                self._column_held_back_logged = True
                self._log_held_back(COLUMN_EMPTY, held_for)
            return
        self._column_held_back_logged = False
        self._column_fired_on.update(due)
        self._last_event_at = now
        _send_alarm(
            COLUMN_EMPTY,
            self._source,
            _COLUMN_EMPTY_TEMPLATE,
            self._source,
            ", ".join(due),
            self._n_s,
            since.isoformat(),
        )

    def _frame_age(self, now: datetime) -> str:
        """How old the newest frame on the source's channels is, as the alarm message says it.

        That age is how the owner tells a renamed field (frames fresh, rows stopped) from a
        silent channel (both stale). A frame stamped after ``now`` was read counts as 0 s.
        """
        stamps = [
            stamp
            for channel in self._channels
            if (stamp := state.channel(channel).last_message_ts) is not None
        ]
        if not stamps:
            return "none since the start"
        return f"{max(0, int((now - max(stamps)).total_seconds()))} s ago"
