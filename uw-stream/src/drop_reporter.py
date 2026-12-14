"""Drop reporter: sends queue drops, lost rows and bad-stamp alarms to Sentry every 60 s.

Every handler queue (``HandlerMetrics.drop_count``) and the shared receive
queue (``state.receive_queue_drops``) count the payloads they evict. Those
counters are cumulative and, before this task, were visible only on
/metrics, so a Neon stall could shed rows for hours without an alert.

Handlers also count ``lost_rows``: the rows of flushes that failed after
the db retries. Each interval this task sends one Sentry warning per handler
with new drops or new lost rows, and one for the receive queue, carrying the
amounts since the previous report (the deltas) plus the running totals. A
quiet interval sends nothing. When shutdown cancels the task it runs one more
pass first, so the last minute's drops, which are the ones a deploy causes, are
not left waiting for a tick that never comes.

The same pass watches ``bad_stamps``, the rows (frames, for Periscope) a handler
dropped because no usable UW timestamp was left. The counter is cumulative from
process start, and a rejection otherwise leaves only a rate-limited log line, so a
UW change of stamp unit or name would stop a table filling with nothing to show
for it. Per handler the reporter keeps a record of the Eastern day it is counting,
the total when that day began (0 for the boot day) and whether it has alarmed.
When a day's count reaches ``BAD_STAMP_ALARM_MIN`` the pass sends one Sentry
warning, tagged ``component=stamp_guard``, and sends no more for that handler that
day. The email comes from a Sentry workflow that matches the tag (see the README);
the cap here is what holds it to one a day. A pass checks the record's day before
it rolls to a new one, so a burst just before midnight counts toward the day it
happened in. A restart resets the counters and forgets the alarms, so it can send
one more for a day that already had its email.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

from logger_setup import log
from sentry_setup import capture_message
from state import state

# How often to report. Matches the cadence the README has always promised.
_REPORT_INTERVAL_S = 60.0

# Rows one handler must reject for a bad timestamp in an ET day before its one email.
BAD_STAMP_ALARM_MIN = 10

_ET = ZoneInfo("America/New_York")


@dataclass
class _StampDay:
    """One handler's bad-stamp count for the ET day it is counting.

    ``baseline`` is ``bad_stamps`` when the day began: 0 for the boot day, because
    the counters start at 0 with the process. ``alarmed`` is set once the day's
    event has gone out. ``last_total`` is ``bad_stamps`` at the previous pass; only
    the event's ``rejected_since_last_pass`` reads it.
    """

    day: date
    baseline: int = 0
    alarmed: bool = False
    last_total: int = 0


@dataclass
class _Reported:
    """What earlier passes already sent, so each pass sends only the delta."""

    # (drop_count, lost_rows) totals per handler name. Bounded: handler names are
    # the closed set built at boot.
    handlers: dict[str, tuple[int, int]] = field(default_factory=dict)
    receive: int = 0
    # The bad-stamp record per handler name, bounded the same way.
    stamps: dict[str, _StampDay] = field(default_factory=dict)


def _today_et() -> date:
    """The Eastern calendar date now: the day the stamp alarm counts in."""
    return datetime.now(UTC).astimezone(_ET).date()


def _stamp_alarm_due(rejected_that_day: int, alarmed: bool) -> bool:
    """Whether a handler's day has earned its one email: threshold reached, none sent yet."""
    return rejected_that_day >= BAD_STAMP_ALARM_MIN and not alarmed


def _report_stamps(reported: _Reported, today: date) -> None:
    """Email a handler whose bad stamps reached the threshold in its ET day, once a day.

    A handler with no record yet gets one for ``today`` with baseline 0: at boot that
    is the boot day (the counters start at 0), and a handler first seen later was
    registered after the process began, so its counter began at 0 too. Per handler,
    in this order: check the record's day, then roll. The first pass after ET midnight
    therefore still checks the day before with everything rejected up to that pass, and
    only then starts the new day from the current total.

    Like the backpressure events, ``capture_message`` never raises, so the pass cannot
    stop the loop and a send that the SDK lost is not retried the next minute.
    """
    for name, metrics in list(state.handlers.items()):
        total = metrics.bad_stamps
        record = reported.stamps.get(name)
        if record is None:
            record = reported.stamps[name] = _StampDay(today)
        rejected_that_day = total - record.baseline
        if _stamp_alarm_due(rejected_that_day, record.alarmed):
            # No ``params``: the handler name stays in the message text so each
            # handler is its own Sentry issue (a workflow's action interval applies
            # per issue).
            capture_message(
                f"uw-stream {name} rejected timestamps",
                level="warning",
                tags={"component": "stamp_guard", "handler": name},
                context={
                    "day": record.day.isoformat(),
                    "rejected_that_day": rejected_that_day,
                    "rejected_since_last_pass": total - record.last_total,
                    "rejected_total": total,
                },
            )
            record.alarmed = True
        if today > record.day:
            record.day, record.baseline, record.alarmed = today, total, False
        record.last_total = total


def _report_new(reported: _Reported) -> None:
    """Run one pass: backpressure warnings first, then the stamp alarms.

    Sends one warning per queue that dropped or lost rows since the last pass.
    capture_message never raises: sentry_setup catches an SDK failure and logs
    it. So a pass cannot stop the loop, and it always moves the baseline.
    """
    for name, metrics in list(state.handlers.items()):
        drop_total, lost_total = metrics.drop_count, metrics.lost_rows
        prev_drops, prev_lost = reported.handlers.get(name, (0, 0))
        dropped, lost = drop_total - prev_drops, lost_total - prev_lost
        if dropped <= 0 and lost <= 0:
            continue
        capture_message(
            "uw-stream handler dropped or lost rows",
            level="warning",
            tags={"component": "backpressure", "queue": "handler", "handler": name},
            context={
                "dropped": dropped,
                "drop_total": drop_total,
                "lost_rows": lost,
                "lost_rows_total": lost_total,
                "queue_depth": metrics.queue_depth,
                "interval_s": _REPORT_INTERVAL_S,
            },
        )
        reported.handlers[name] = (drop_total, lost_total)

    total = state.receive_queue_drops
    dropped = total - reported.receive
    if dropped > 0:
        capture_message(
            "uw-stream receive queue dropped frames",
            level="warning",
            tags={"component": "backpressure", "queue": "receive"},
            context={
                "dropped": dropped,
                "drop_total": total,
                "queue_depth": state.receive_queue_depth,
                "interval_s": _REPORT_INTERVAL_S,
            },
        )
        reported.receive = total

    _report_stamps(reported, _today_et())


async def run_drop_reporter() -> None:
    """Report new queue drops, lost flush rows and bad-stamp alarms every interval."""
    reported = _Reported()
    try:
        while True:
            await asyncio.sleep(_REPORT_INTERVAL_S)
            _report_new(reported)
    except asyncio.CancelledError:
        # _shutdown cancels this task after the handlers have drained, so a
        # failed final flush has already counted its lost rows. The pass is
        # synchronous: a second cancel cannot interrupt it.
        log.info("drop reporter cancelled; sending the final report")
        _report_new(reported)
        raise
