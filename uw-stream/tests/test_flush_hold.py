"""Tests for the flush hold: an opted-in handler holds a failed batch through a Neon outage.

Spec: docs/superpowers/specs/2026-12-20-uw-stream-lease-acquire-and-flush-hold-design.md,
Part 3 (the mechanism in ``Handler``). Most tests drive a test-local ``_Held`` handler with
``hold_on_outage`` set, whose ``_flush`` follows a script of outcomes (an exception to
raise, or ``"ok"``). The last section is Part 4: the table that pins ``hold_on_outage`` for
every real handler, the check that each opted-in ``_flush`` leaves its rows alone, and
the Interval B/A handler losing a failed batch as before.

The waits are patched at ``base_mod.pause_or_stop`` (see the ``pauses`` fixture), the wall
clock at ``base_mod.datetime`` (``wall``) and the monotonic clock at ``base_mod.time``
(``clock``); nothing sleeps. Every database error is a real asyncpg class, so ``sqlstate``
is set as in production. No test touches a database.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

import asyncpg.exceptions
import asyncpg.exceptions._base
import pytest

import db
import handlers.base as base_mod
from conftest import retry_policy
from handlers.base import Handler
from handlers.interpolated_iv import SPXInterpolatedIvHandler
from handlers.interval_ba import IntervalBAHandler, SPXWIntervalBAHandler
from handlers.iv_feed import IvFeedHandler
from handlers.iv_term_structure import SPXIvTermStructureHandler, SPXWIvTermStructureHandler
from handlers.net_flow import _COLUMNS as _NET_FLOW_COLUMNS
from handlers.net_flow import NetFlowHandler
from handlers.option_trades import OptionTradesHandler
from state import state
from tests.handler_scan import assert_table_has_every_handler, handler_classes
from tests.net_flow_support import FakeNetFlowDb
from tests.write_clock import assert_the_same_rows, spy_mark_written
from utils import timestamps

_exc = asyncpg.exceptions

_HANDLER = "flush-hold-test"
_FLUSH_TAGS = {"component": "handler", "channel": _HANDLER, "stage": "flush"}
_HOLD_TAGS = {"component": "handler", "channel": _HANDLER, "stage": "hold"}
_T0 = datetime(2026, 12, 21, 15, 0, tzinfo=UTC)
# What the ``wall`` script gives to a clock read that is not a hold's start: a landed write
# reads the clock too (``Handler._mark_written``), and a test that scripts a hold's start
# times scripts those reads, in order, beside them. Its value is not asserted.
_LANDED = datetime(2026, 12, 21, 16, 0, tzinfo=UTC)

_DEFAULT_POLICY = (False, False, False)  # (refusal, connection_only, single)
_SINGLE_ATTEMPT = (False, False, True)


def _outage() -> Exception:
    return _exc.CannotConnectNowError("57P03")


def _rows(n: int) -> list[tuple]:
    return [(seq,) for seq in range(n)]


@pytest.fixture
def reports(monkeypatch, captured_exceptions):
    """A clean handlers map; Sentry captures and log lines recorded, not sent.

    ``captured`` holds every ``capture_exception`` call as ``(exc, kwargs)``: the flush
    reports are throttled (``ThrottledCapture``) and send through ``sentry_setup``'s own
    ``capture_exception``, which ``captured_exceptions`` records, and a send's context
    carries ``failures_not_sent``. ``messages`` holds every ``capture_message`` call as
    ``(msg, kwargs)``, ``errors`` and ``infos`` every ``log.error`` and ``log.info`` call
    as ``(msg, extra)``, and ``retry_warnings`` the keyword arguments of every
    ``rate_limited_log.warning`` call.
    """
    saved = dict(state.handlers)
    state.handlers.clear()
    seen = SimpleNamespace(
        captured=captured_exceptions.events, messages=[], errors=[], infos=[], retry_warnings=[]
    )
    monkeypatch.setattr(
        base_mod, "capture_message", lambda msg, **kw: seen.messages.append((msg, kw))
    )
    monkeypatch.setattr(
        base_mod.log, "error", lambda msg, *_a, **kw: seen.errors.append((msg, kw.get("extra")))
    )
    monkeypatch.setattr(
        base_mod.log, "info", lambda msg, *_a, **kw: seen.infos.append((msg, kw.get("extra")))
    )
    monkeypatch.setattr(
        base_mod,
        "rate_limited_log",
        SimpleNamespace(warning=lambda **kw: seen.retry_warnings.append(kw)),
    )
    yield seen
    state.handlers.clear()
    state.handlers.update(saved)


@pytest.fixture
def clock(monkeypatch):
    """``handlers.base``'s monotonic clock, at ``clock.t`` until the test moves it."""
    now = SimpleNamespace(t=1_000.0)
    monkeypatch.setattr(base_mod, "time", SimpleNamespace(monotonic=lambda: now.t))
    return now


@pytest.fixture
def wall(monkeypatch):
    """``handlers.base``'s ``datetime``, whose ``now(tz)`` gives the next of ``wall.times``.

    A hold's start reads it, and so does each landed write (the write clock, ``_LANDED``),
    in the order they happen. ``wall.tz`` records the zone each call asked for. An empty
    script raises, so a call the test did not expect fails loudly.
    """
    script = SimpleNamespace(times=[], tz=[])

    def now(tz=None):
        script.tz.append(tz)
        return script.times.pop(0)

    monkeypatch.setattr(base_mod, "datetime", SimpleNamespace(now=now))
    return script


@pytest.fixture
def pauses(monkeypatch, clock):
    """``base_mod.pause_or_stop``, recording each wait's ``seconds`` in ``pauses.seconds``.

    ``pauses.mode`` is ``"return"`` (the default: advance ``clock`` by the wait and give
    back ``stop.is_set()`` at once), ``"wait"`` (wait for the stop event, then give back
    True) or ``"never"`` (wait on an event nobody sets, so only a cancel ends it).
    """
    rec = SimpleNamespace(seconds=[], mode="return")

    async def pause_or_stop(stop: asyncio.Event, seconds: float) -> bool:
        rec.seconds.append(seconds)
        if rec.mode == "wait":
            await stop.wait()
            return True
        if rec.mode == "never":
            await asyncio.Event().wait()
        clock.t += seconds
        return stop.is_set()

    monkeypatch.setattr(base_mod, "pause_or_stop", pause_or_stop)
    return rec


class _Held(Handler):
    """Opted in to the hold and to the split. ``_flush`` follows ``script``.

    Each call takes the next outcome of ``script``: an exception is raised, ``"ok"`` or an
    empty script writes. A call that holds a seq in ``bad`` raises a client-side
    ``DataError`` after the script. ``calls`` records each call's seqs, ``policies`` the
    retry contexts it ran in (``conftest.retry_policy``), ``written`` the seqs written. A
    write returns ``len(rows)``, or ``inserted`` when that is set. ``on_call`` runs first on
    every call and may block.
    """

    hold_on_outage = True
    isolate_bad_rows = True

    def __init__(self, *script: Exception | str, name: str = _HANDLER) -> None:
        super().__init__(name=name)
        self.script: list[Exception | str] = list(script)
        self.bad: set[int] = set()
        self.inserted: int | None = None
        self.on_call: Callable[[list[int]], Awaitable[None]] | None = None
        self.calls: list[list[int]] = []
        self.policies: list[tuple[bool, bool, bool]] = []
        self.written: list[int] = []

    def _transform(self, payload: dict) -> tuple | None:
        return (payload["seq"],)

    async def _flush(self, rows: list[tuple]) -> int:
        seqs = [row[0] for row in rows]
        self.calls.append(seqs)
        self.policies.append(retry_policy())
        if self.on_call is not None:
            await self.on_call(seqs)
        outcome = self.script.pop(0) if self.script else "ok"
        if isinstance(outcome, Exception):
            raise outcome
        if bad := [seq for seq in seqs if seq in self.bad]:
            raise _exc.DataError(f"invalid input in rows {bad}")
        self.written.extend(seqs)
        return len(rows) if self.inserted is None else self.inserted


class _NotOptedIn(_Held):
    hold_on_outage = False


class _Held2(_Held):
    """Two writers, as ``OptionTradesHandler``."""

    flush_concurrency = 2


async def _until(predicate: Callable[[], bool], timeout: float = 2.0) -> None:
    """Poll until ``predicate()`` holds; fail with a plain message, not a hang."""
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            pytest.fail("condition not reached within the timeout")
        await asyncio.sleep(0.005)


async def _cancel(task: asyncio.Task) -> None:
    if not task.done():
        task.cancel()
    with contextlib.suppress(BaseException):
        await task


def _start(monkeypatch, h: Handler, batch_size: int = 5) -> asyncio.Task:
    """Run the real consumer; a batch is ``batch_size`` rows, and no timed flush fires."""
    monkeypatch.setattr(h, "_batch_size", batch_size)
    monkeypatch.setattr(h, "_batch_interval", 60.0)
    return asyncio.create_task(h.run())


async def _enqueue(h: Handler, seqs: range) -> None:
    for seq in seqs:
        await h.enqueue({"seq": seq})


def _assert_lost_as_today(reports, exc: BaseException, batch_size: int) -> None:
    """Today's report of a failed flush: one capture, one ``flush failed`` line."""
    sent = {"batch_size": batch_size, "failures_not_sent": 0}
    assert reports.captured == [(exc, {"tags": _FLUSH_TAGS, "context": sent})]
    assert reports.errors == [
        (
            "flush failed",
            {
                "channel": _HANDLER,
                "batch_size": batch_size,
                "err": str(exc),
                "sent_to_sentry": True,
            },
        )
    ]
    metrics = state.handler(_HANDLER)
    assert metrics.lost_rows == batch_size
    assert metrics.write_count == 0


def _hold_messages(reports) -> list[tuple[str, dict]]:
    """The ``stage=hold`` Sentry messages, leaving out a drain deadline event."""
    return [(msg, kw) for msg, kw in reports.messages if kw["tags"]["stage"] == "hold"]


def test_the_owner_numbers():
    """Spec Part 3.3: wait 1, 2, 4, 8, 15, then 30 s; and nothing opts in by default."""
    assert base_mod.HOLD_BACKOFF_S == (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)
    assert Handler.hold_on_outage is False


# ----------------------------------------------------------------------
# The hold at concurrency 1: retries, gauges, reports
# ----------------------------------------------------------------------


async def test_an_outage_holds_the_batch_and_writes_it_once_on_recovery(reports, pauses):
    h = _Held(_outage(), _outage(), _outage(), "ok")

    await h._safe_flush(_rows(5))

    m = state.handler(h.name)
    assert pauses.seconds == [1, 2, 4]
    assert h.written == [0, 1, 2, 3, 4]
    assert h.calls == [[0, 1, 2, 3, 4]] * 4  # the first write and three retries
    assert (m.lost_rows, m.write_count, m.write_attempted) == (0, 5, 5)
    assert (m.held_rows, m.held_since, m.held_retries, m.flushes) == (0, None, 2, 4)
    assert m.flush_rows == 20
    assert len(reports.messages) == 1
    msg, kw = reports.messages[0]
    assert msg == "uw-stream flush held: database unavailable"
    assert kw["level"] == "warning"
    assert kw["tags"] == _HOLD_TAGS
    assert kw["context"] == {
        "err_type": "CannotConnectNowError",
        "sqlstate": "57P03",
        "batch_size": 5,
    }
    assert reports.infos == [
        (
            "flush hold recovered",
            {"channel": _HANDLER, "batch_size": 5, "held_s": 7.0, "retries": 3},
        )
    ]
    assert reports.captured == []  # no per-attempt flush-failed capture
    assert reports.errors == []


async def test_the_first_write_keeps_the_default_retry_and_each_retry_is_one_attempt(
    reports, pauses
):
    """The first write runs as today. A retry runs under ``single_attempt()``, so the hold
    loop alone sets the pace and a retry cannot add its own backoff."""
    h = _Held(_outage(), _outage(), "ok")

    await h._safe_flush(_rows(5))

    assert h.policies == [_DEFAULT_POLICY, _SINGLE_ATTEMPT, _SINGLE_ATTEMPT]


async def test_the_gauges_show_the_hold_while_it_waits(reports, pauses, wall):
    wall.times = [_T0, _LANDED]  # the hold's start, then the retry that lands
    h = _Held(_outage(), _outage(), _outage(), "ok")
    m = state.handler(h.name)
    seen: list[tuple[int, str | None, int]] = []

    async def snapshot(_seqs: list[int]) -> None:
        seen.append((m.held_rows, m.held_since, m.held_retries))

    h.on_call = snapshot

    await h._safe_flush(_rows(5))

    held = (5, _T0.isoformat())
    assert seen == [(0, None, 0), (*held, 0), (*held, 1), (*held, 2)]
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 2)
    assert wall.tz == [UTC, UTC]  # the start and the landing, each asking for UTC


async def test_the_gauges_stay_up_while_the_wait_lasts(reports, pauses, wall):
    pauses.mode = "never"
    wall.times = [_T0]
    h = _Held(_outage())
    m = state.handler(h.name)

    task = asyncio.create_task(h._safe_flush(_rows(5)))
    await _until(lambda: pauses.seconds == [1])

    assert (m.held_rows, m.held_since, m.lost_rows) == (5, _T0.isoformat(), 0)
    await _cancel(task)
    assert (m.held_rows, m.held_since) == (0, None)


async def test_the_backoff_holds_at_thirty_seconds(reports, pauses):
    h = _Held(*[_outage() for _ in range(9)], "ok")  # the first write and 8 retries fail

    await h._safe_flush(_rows(5))

    assert pauses.seconds == [1, 2, 4, 8, 15, 30, 30, 30, 30]
    assert h.written == [0, 1, 2, 3, 4]
    m = state.handler(h.name)
    assert (m.held_retries, m.lost_rows, m.write_count) == (8, 0, 5)


async def test_each_failed_retry_logs_through_the_rate_limiter_and_sends_nothing(reports, pauses):
    h = _Held(_outage(), _outage(), _outage(), "ok")

    await h._safe_flush(_rows(5))

    assert len(reports.retry_warnings) == 2  # the two retries that failed
    for retry, warning in enumerate(reports.retry_warnings, start=1):
        assert (warning["scope"], warning["kind"], warning["key"]) == (
            "handler",
            "flush_hold_retry",
            _HANDLER,
        )
        assert warning["extra"]["channel"] == _HANDLER
        assert warning["extra"]["retry"] == retry
        assert warning["extra"]["err_type"] == "CannotConnectNowError"
    assert len(reports.messages) == 1  # only the hold's own report
    assert reports.captured == []


@pytest.mark.parametrize(
    "make",
    [
        pytest.param(lambda: _exc.OutOfMemoryError("53200"), id="OutOfMemory-53200"),
        pytest.param(lambda: _exc.TooManyConnectionsError("53300"), id="TooManyConnections-53300"),
        pytest.param(lambda: TimeoutError("command_timeout"), id="TimeoutError"),
    ],
)
async def test_these_errors_are_held(make, reports, pauses):
    h = _Held(make(), "ok")

    await h._safe_flush(_rows(5))

    assert pauses.seconds == [1]
    assert h.written == [0, 1, 2, 3, 4]
    m = state.handler(h.name)
    assert (m.lost_rows, m.write_count, m.held_rows) == (0, 5, 0)
    assert len(_hold_messages(reports)) == 1
    assert reports.captured == []


@pytest.mark.parametrize(
    "make",
    [
        pytest.param(lambda: _exc.DiskFullError("53100"), id="DiskFull-53100"),
        pytest.param(lambda: _exc.ConfigurationLimitExceededError("53400"), id="ConfigLimit-53400"),
        pytest.param(lambda: asyncpg.exceptions._base.DataError("bad value"), id="base-DataError"),
        pytest.param(lambda: _exc.DeadlockDetectedError("40P01"), id="Deadlock-40P01"),
    ],
)
async def test_these_errors_are_lost_as_today(make, reports, pauses):
    error = make()
    h = _Held(error)

    await h._safe_flush(_rows(5))

    assert pauses.seconds == []
    assert h.calls == [[0, 1, 2, 3, 4]]  # no retry, no split
    _assert_lost_as_today(reports, error, 5)
    assert reports.messages == []
    m = state.handler(h.name)
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 0)


_SPENDING_LIMIT = "SPENDING_LIMIT_EXCEEDED: the project reached its limit"


def _limit_in_the_detail() -> Exception:
    """As read off the wire: 57P03 whose message is plain and whose detail has the marker.

    asyncpg's ``str()`` of such an error appends ``DETAIL:  <detail>``, so the marker is in
    ``str(error)`` too; ``_limit_only_in_the_detail`` is the one that needs the detail read.
    """
    return _exc.PostgresError.new(
        {"C": "57P03", "M": "the compute is suspended", "D": _SPENDING_LIMIT}
    )


def _limit_in_the_message() -> Exception:
    """As built in code: the marker is the message and ``detail`` is None."""
    return _exc.CannotConnectNowError(_SPENDING_LIMIT)


class _StrWithoutTheDetail(_exc.CannotConnectNowError):
    """A 57P03 whose ``str()`` is its message alone, as asyncpg's is not.

    Stands for any error whose text leaves the detail out: only reading ``detail``
    finds the marker in it.
    """

    def __str__(self) -> str:
        return self.args[0]


def _limit_only_in_the_detail() -> Exception:
    error = _StrWithoutTheDetail("the compute is suspended")
    error.detail = _SPENDING_LIMIT
    return error


_LIMIT_REPORT = "uw-stream flush held: Neon spending limit reached"
_LIMIT_TAGS = {**_HOLD_TAGS, "reason": "neon_spending_limit"}


@pytest.mark.parametrize(
    "make",
    [
        pytest.param(_limit_in_the_detail, id="in-the-detail"),
        pytest.param(_limit_in_the_message, id="in-the-message-detail-None"),
    ],
)
async def test_a_spending_limit_suspension_is_held_and_reported_as_an_error(make, reports, pauses):
    error = make()
    assert error.sqlstate == "57P03"
    h = _Held(error, "ok")

    await h._safe_flush(_rows(5))

    assert h.written == [0, 1, 2, 3, 4]  # held, then written once the owner raises the limit
    ((msg, kw),) = reports.messages
    assert msg == "uw-stream flush held: Neon spending limit reached"
    assert kw["level"] == "error"
    assert kw["tags"] == {**_HOLD_TAGS, "reason": "neon_spending_limit"}
    assert kw["context"]["sqlstate"] == "57P03"
    assert kw["context"]["err_type"] == "CannotConnectNowError"


@pytest.mark.parametrize(
    "make",
    [
        pytest.param(lambda: _exc.CannotConnectNowError("starting up"), id="57P03-other-text"),
        pytest.param(lambda: _exc.TooManyConnectionsError(_SPENDING_LIMIT), id="other-sqlstate"),
    ],
)
async def test_the_spending_limit_report_needs_57p03_and_its_text(make, reports, pauses):
    h = _Held(make(), "ok")

    await h._safe_flush(_rows(5))

    ((msg, kw),) = reports.messages
    assert msg == "uw-stream flush held: database unavailable"
    assert kw["level"] == "warning"
    assert kw["tags"] == _HOLD_TAGS


# A hold that starts on another error and later meets the spending limit: Sentry rule 6550371
# emails the owner only on ``reason=neon_spending_limit``, so a retry sends that one report.


@pytest.mark.parametrize(
    "make",
    [
        pytest.param(_limit_in_the_detail, id="in-the-detail"),
        pytest.param(_limit_in_the_message, id="in-the-message-detail-None"),
    ],
)
async def test_a_hold_that_starts_on_a_timeout_reports_the_spending_limit_once_when_a_retry_meets_it(
    make, reports, pauses
):
    """The start's warning, then one error on the first retry that meets the limit; the
    second retry that meets it sends nothing, and the rows are written once on recovery."""
    h = _Held(TimeoutError("command_timeout"), make(), make(), "ok")

    await h._safe_flush(_rows(5))

    assert pauses.seconds == [1, 2, 4]
    assert h.calls == [[0, 1, 2, 3, 4]] * 4  # the first write and three retries
    assert h.written == [0, 1, 2, 3, 4]  # once
    assert len(reports.messages) == 2
    (start_msg, start_kw), (limit_msg, limit_kw) = reports.messages
    assert start_msg == "uw-stream flush held: database unavailable"
    assert start_kw["level"] == "warning"
    assert start_kw["tags"] == _HOLD_TAGS  # no reason
    assert start_kw["context"] == {"err_type": "TimeoutError", "sqlstate": None, "batch_size": 5}
    assert limit_msg == _LIMIT_REPORT
    assert limit_kw["level"] == "error"
    assert limit_kw["tags"] == _LIMIT_TAGS
    assert limit_kw["context"] == {
        "err_type": "CannotConnectNowError",
        "sqlstate": "57P03",
        "batch_size": 5,
    }
    assert reports.captured == []  # still no per-attempt flush-failed capture
    m = state.handler(h.name)
    assert (m.lost_rows, m.write_count, m.held_retries, m.held_rows) == (0, 5, 2, 0)


async def test_a_hold_that_starts_on_the_spending_limit_sends_no_second_report_on_its_retries(
    reports, pauses
):
    """Today's behaviour, pinned: the start's error-level report is the one."""
    h = _Held(_limit_in_the_detail(), _limit_in_the_detail(), _limit_in_the_message(), "ok")

    await h._safe_flush(_rows(5))

    assert pauses.seconds == [1, 2, 4]
    assert h.written == [0, 1, 2, 3, 4]
    ((msg, kw),) = reports.messages
    assert msg == _LIMIT_REPORT
    assert kw["level"] == "error"
    assert kw["tags"] == _LIMIT_TAGS
    assert state.handler(h.name).held_retries == 2


@pytest.mark.parametrize(
    "make",
    [
        pytest.param(lambda: _exc.CannotConnectNowError("starting up"), id="57P03-other-text"),
        pytest.param(lambda: _exc.TooManyConnectionsError(_SPENDING_LIMIT), id="other-sqlstate"),
    ],
)
async def test_a_retry_that_is_not_the_spending_limit_sends_no_report(make, reports, pauses):
    h = _Held(TimeoutError("command_timeout"), make(), make(), "ok")

    await h._safe_flush(_rows(5))

    assert h.written == [0, 1, 2, 3, 4]
    ((msg, kw),) = reports.messages  # only the start's
    assert msg == "uw-stream flush held: database unavailable"
    assert kw["level"] == "warning"
    assert kw["tags"] == _HOLD_TAGS


@pytest.mark.parametrize(
    "start_error",
    [
        pytest.param(_outage, id="chain-started-on-another-error"),
        pytest.param(_limit_in_the_detail, id="start-error-is-the-limit-but-sent-nothing"),
    ],
)
async def test_a_chain_round_sends_the_spending_limit_report_when_its_retry_meets_it(
    start_error, reports, pauses
):
    """A round that continues a chain (``report=False``) sends no start message, so it is
    the retry's report that tells the owner. Even when the round's own start error is the
    limit: the report is owed unless this call's start sent it."""
    h = _Held(_limit_in_the_message(), "ok")

    await h._hold_batch(_rows(5), start_error(), retry_from=2, report=False)

    assert h.written == [0, 1, 2, 3, 4]
    ((msg, kw),) = reports.messages
    assert msg == _LIMIT_REPORT
    assert kw["level"] == "error"
    assert kw["tags"] == _LIMIT_TAGS
    assert kw["context"] == {
        "err_type": "CannotConnectNowError",
        "sqlstate": "57P03",
        "batch_size": 5,
    }
    assert pauses.seconds == [4.0, 8.0]


async def test_a_marker_only_in_the_detail_counts_on_a_retry(reports, pauses):
    error = _limit_only_in_the_detail()
    assert _SPENDING_LIMIT not in str(error)  # the text has no marker: only ``detail`` does
    assert error.detail == _SPENDING_LIMIT
    assert error.sqlstate == "57P03"
    h = _Held(TimeoutError("command_timeout"), error, "ok")

    await h._safe_flush(_rows(5))

    assert [(msg, kw["level"]) for msg, kw in reports.messages] == [
        ("uw-stream flush held: database unavailable", "warning"),
        (_LIMIT_REPORT, "error"),
    ]
    assert reports.messages[1][1]["tags"] == _LIMIT_TAGS


async def test_a_chain_that_started_on_a_timeout_reports_the_limit_from_its_second_round(
    reports, pauses
):
    """A chain, end to end, row 2 bad. Call 1, the first write, times out: the start's
    warning. Call 2, the first retry, fails on bad data and splits. Call 3, the split's
    first sub-call, meets the limit: it stops, and the hold that takes the rows is a chain
    round (``report=False``, sends no start message). Call 4, that round's first retry,
    meets the limit: the one report. Call 5 fails on bad data again, and the split lands
    the good rows."""
    h = _Held(
        TimeoutError("command_timeout"), "ok", _limit_in_the_message(), _limit_in_the_message()
    )
    h.bad = {2}

    await h._safe_flush(_rows(5))

    assert [(msg, kw["level"]) for msg, kw in reports.messages] == [
        ("uw-stream flush held: database unavailable", "warning"),
        (_LIMIT_REPORT, "error"),
    ]
    assert pauses.seconds == [1.0, 2.0, 4.0]  # the chain keeps its backoff
    assert h.written == [0, 1, 3, 4]  # the bad row is dropped, the others are written once
    assert state.handler(h.name).lost_rows == 1


async def test_a_retry_that_returns_a_count_adds_that_count_to_write_count(reports, pauses):
    h = _Held(_outage(), "ok")
    h.inserted = 3  # DO NOTHING skipped two rows it already had

    await h._safe_flush(_rows(5))

    m = state.handler(h.name)
    assert (m.write_attempted, m.write_count, m.lost_rows) == (5, 3, 0)


async def test_overlapping_holds_sum_the_gauges_and_report_once(reports, pauses, wall):
    """At concurrency 2 two holds can overlap: ``held_rows`` is their sum and
    ``held_since`` the oldest start. Only a hold that starts at 0 reports."""
    pauses.mode = "never"
    later = _T0 + timedelta(minutes=1)
    wall.times = [_T0, later, _T0 + timedelta(minutes=2)]
    h = _Held(_outage(), _outage(), _outage())
    m = state.handler(h.name)

    first = asyncio.create_task(h._safe_flush(_rows(3)))
    await _until(lambda: m.held_rows == 3)
    second = asyncio.create_task(h._safe_flush(_rows(4)))
    await _until(lambda: m.held_rows == 7)

    assert m.held_since == _T0.isoformat()
    assert len(_hold_messages(reports)) == 1
    await _cancel(first)
    assert (m.held_rows, m.held_since) == (4, later.isoformat())
    await _cancel(second)
    assert (m.held_rows, m.held_since) == (0, None)

    third = asyncio.create_task(h._safe_flush(_rows(2)))  # back from 0: a new hold reports
    await _until(lambda: m.held_rows == 2)
    assert len(_hold_messages(reports)) == 2
    await _cancel(third)


async def test_an_overlapping_hold_that_starts_on_the_limit_reports_it_from_its_first_retry(
    reports, monkeypatch
):
    """``option_trades`` at concurrency 2: hold A starts on a timeout and is still waiting
    when hold B starts on the spending limit. B's start sends nothing (A is running), so
    B's first retry that meets the limit owes the report. Only B's retry sends it: the
    message count is read as each write begins, to tell that from B's start sending it."""
    waits = 0

    async def a_waits_for_ever_b_goes_straight_to_its_retry(
        stop: asyncio.Event, seconds: float
    ) -> bool:
        nonlocal waits
        waits += 1
        if waits == 1:  # A
            await asyncio.Event().wait()
        return stop.is_set()  # B: no wait

    monkeypatch.setattr(base_mod, "pause_or_stop", a_waits_for_ever_b_goes_straight_to_its_retry)
    h = _Held(TimeoutError("command_timeout"), _limit_in_the_message(), _limit_in_the_message())
    m = state.handler(h.name)
    seen: list[int] = []

    async def count_messages(_seqs: list[int]) -> None:
        seen.append(len(reports.messages))

    h.on_call = count_messages
    a_rows, b_rows = _rows(3), [(seq,) for seq in range(10, 14)]

    a = asyncio.create_task(h._safe_flush(a_rows))
    await _until(lambda: m.held_rows == 3)
    b = asyncio.create_task(h._safe_flush(b_rows))
    await _until(lambda: h.written == [10, 11, 12, 13])  # B's third write lands
    try:
        assert seen == [0, 1, 1, 2]  # A's write, B's write, B's retry, B's second retry
        assert [(msg, kw["level"]) for msg, kw in reports.messages] == [
            ("uw-stream flush held: database unavailable", "warning"),  # A's start
            (_LIMIT_REPORT, "error"),  # B's first retry
        ]
        assert reports.messages[1][1]["tags"] == _LIMIT_TAGS
        assert reports.messages[1][1]["context"]["batch_size"] == 4  # B's rows
        assert m.held_rows == 3  # A is still held
    finally:
        await _cancel(a)
        await _cancel(b)


# ----------------------------------------------------------------------
# A retry that fails differently
# ----------------------------------------------------------------------


async def test_a_row_data_error_on_a_retry_takes_the_split(reports, pauses):
    h = _Held(_outage())
    h.bad = {2}

    await h._safe_flush(_rows(5))

    assert h.written == [0, 1, 3, 4]
    assert h.calls == [
        [0, 1, 2, 3, 4],  # the first write
        [0, 1, 2, 3, 4],  # the retry, which failed on the bad row
        [0, 1],  # the split: halves, not repeating the retry
        [2, 3, 4],
        [2],
        [3, 4],
    ]
    m = state.handler(h.name)
    assert (m.write_attempted, m.write_count, m.lost_rows) == (5, 4, 1)
    assert (m.held_rows, m.held_since) == (0, None)
    assert (m.flushes, m.flush_rows) == (2, 10)  # the first write, and the retry with its split
    assert [kw["tags"]["stage"] for _, kw in reports.messages] == ["hold"]
    ((error, kw),) = reports.captured
    assert isinstance(error, _exc.DataError)
    assert kw["tags"] == _FLUSH_TAGS
    assert kw["context"]["lost_rows"] == 1
    assert kw["context"]["sample"] == str((2,))


async def test_another_error_on_a_retry_is_lost_as_today(reports, pauses):
    boom = RuntimeError("boom")
    h = _Held(_outage(), boom)

    await h._safe_flush(_rows(5))

    assert pauses.seconds == [1]
    assert h.written == []
    _assert_lost_as_today(reports, boom, 5)
    assert [kw["tags"]["stage"] for _, kw in reports.messages] == ["hold"]
    m = state.handler(h.name)
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 0)
    assert (m.flushes, m.write_attempted) == (2, 5)  # one record for the first write, one here
    assert reports.infos == []  # no "recovered" line


async def test_a_retry_that_unwinds_a_cancel_is_not_a_failed_retry(reports, pauses):
    """asyncpg raises InterfaceError while a cancelled query unwinds. That is the cancel
    we asked for: not counted as a retry, not lost, and the hold leaves the gauges clean."""
    h = _Held(_outage())
    in_retry = asyncio.Event()
    unwound = False

    async def block_the_retry(_seqs: list[int]) -> None:
        nonlocal unwound
        if len(h.calls) < 2:
            return  # the first write
        in_retry.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            if unwound:
                raise  # only the first cancel unwinds as an InterfaceError
            unwound = True
            raise _exc.InterfaceError("connection is closed") from None

    h.on_call = block_the_retry
    task = asyncio.create_task(h._safe_flush(_rows(5)))
    await asyncio.wait_for(in_retry.wait(), timeout=2.0)

    task.cancel()
    with pytest.raises(_exc.InterfaceError):
        # A hold that took the error for an outage would go on to a second retry, and
        # this wait would time out.
        await asyncio.wait_for(task, timeout=2.0)

    m = state.handler(h.name)
    assert (m.lost_rows, m.held_retries, m.write_count) == (0, 0, 0)
    assert (m.held_rows, m.held_since) == (0, None)
    assert reports.captured == []
    assert reports.errors == []
    assert h._handed_back == []


# ----------------------------------------------------------------------
# A stop: hand the batch back for the drain
# ----------------------------------------------------------------------


async def test_a_first_write_that_fails_after_stopping_is_handed_back(reports, pauses):
    h = _Held(_outage())
    h._stopping = True
    rows = _rows(5)

    await h._safe_flush(rows)

    assert h._handed_back == rows  # a flat list of rows, extended not appended
    assert h._hand_back_closed is False
    m = state.handler(h.name)
    assert (m.lost_rows, m.write_attempted, m.write_count, m.flushes) == (0, 5, 0, 1)
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 0)
    assert reports.messages == []
    assert reports.captured == []
    assert pauses.seconds == []


async def test_a_stop_during_the_wait_hands_the_batch_back_without_another_write(reports, pauses):
    pauses.mode = "wait"
    h = _Held(_outage())
    m = state.handler(h.name)
    task = asyncio.create_task(h._safe_flush(_rows(5)))
    await _until(lambda: m.held_rows == 5)

    h._stopping = True
    h._stop_requested.set()
    await task

    assert h._handed_back == _rows(5)
    assert h.calls == [[0, 1, 2, 3, 4]]  # only the first write: no retry after the stop
    assert (m.lost_rows, m.held_rows, m.held_since, m.held_retries) == (0, 0, None, 0)
    assert reports.infos == []  # not "recovered"


async def test_a_stop_set_during_a_failed_retry_hands_the_batch_back_at_the_next_wait(
    reports, pauses
):
    h = _Held(_outage(), _outage(), "ok")

    async def stop_during_the_retry(_seqs: list[int]) -> None:
        if len(h.calls) == 2:
            h._stopping = True
            h._stop_requested.set()

    h.on_call = stop_during_the_retry

    await h._safe_flush(_rows(5))

    assert pauses.seconds == [1, 2]
    assert h.calls == [[0, 1, 2, 3, 4]] * 2  # no third write
    assert h._handed_back == _rows(5)
    m = state.handler(h.name)
    assert (m.lost_rows, m.held_rows, m.held_since, m.held_retries) == (0, 0, None, 1)


async def test_a_first_write_that_fails_during_a_drain_is_written_once_by_it(
    reports, pauses, monkeypatch
):
    h = _Held(_outage())
    gate = asyncio.Event()

    async def hold_the_first_write(_seqs: list[int]) -> None:
        await gate.wait()

    h.on_call = hold_the_first_write
    consumer = _start(monkeypatch, h)
    try:
        await _enqueue(h, range(5))
        await _until(lambda: h.calls == [[0, 1, 2, 3, 4]])
        await _enqueue(h, range(5, 7))
        drain = asyncio.create_task(h.drain(deadline_s=5.0))
        await _until(lambda: h._stopping)

        gate.set()  # the first write now raises the outage, with the drain running
        flushed = await drain
    finally:
        await _cancel(consumer)

    assert flushed == 7
    # The hand-back goes ahead of the queue, as a slice of its own.
    assert h.calls == [[0, 1, 2, 3, 4], [0, 1, 2, 3, 4], [5, 6]]
    assert h.written == [0, 1, 2, 3, 4, 5, 6]  # each row once
    m = state.handler(h.name)
    assert (m.lost_rows, m.write_count, m.held_rows) == (0, 7, 0)
    assert h._handed_back == []
    assert h._hand_back_closed is True
    assert reports.messages == []  # no stage=hold message: it never held
    assert reports.captured == []
    assert pauses.seconds == []


async def test_a_drain_during_a_hold_writes_the_batch_once_before_newer_rows(
    reports, pauses, monkeypatch
):
    """The clean hand-back: it goes ahead of the newer rows in a slice of its own, and
    nothing is lost."""
    pauses.mode = "wait"
    h = _Held(_outage())
    m = state.handler(h.name)
    consumer = _start(monkeypatch, h)
    try:
        await _enqueue(h, range(5))
        await _until(lambda: m.held_rows == 5)
        await _enqueue(h, range(5, 8))

        flushed = await h.drain(deadline_s=5.0)
    finally:
        await _cancel(consumer)

    assert flushed == 8
    assert h.calls == [[0, 1, 2, 3, 4], [0, 1, 2, 3, 4], [5, 6, 7]]  # the hand-back, then the rest
    assert h.written == [0, 1, 2, 3, 4, 5, 6, 7]  # the held batch first, each row once
    assert (m.lost_rows, m.write_count, m.held_rows, m.held_since) == (0, 8, 0, None)
    assert len(_hold_messages(reports)) == 1
    assert reports.captured == []
    assert (h._handed_back, h._hand_back_sizes) == ([], [])


async def test_at_concurrency_two_the_hand_back_goes_ahead_of_the_rows_the_consumer_built(
    reports, pauses, monkeypatch
):
    """A flush task holds batch 0-4 while the consumer, free at concurrency 2, builds the
    newer rows 5-7 into ``_batch``. The drain writes the handed-back rows first, so a
    last-write-wins key keeps the newer row."""
    pauses.mode = "wait"
    h = _Held2(_outage())
    m = state.handler(h.name)
    consumer = _start(monkeypatch, h)
    try:
        await _enqueue(h, range(5))
        await _until(lambda: m.held_rows == 5)
        await _enqueue(h, range(5, 8))
        await _until(lambda: h._batch == [(5,), (6,), (7,)])

        flushed = await h.drain(deadline_s=5.0)
    finally:
        await _cancel(consumer)

    assert flushed == 8
    assert h.calls == [[0, 1, 2, 3, 4], [0, 1, 2, 3, 4], [5, 6, 7]]  # the hand-back, then the rest
    assert h.written == [0, 1, 2, 3, 4, 5, 6, 7]
    assert (m.lost_rows, m.write_count, m.held_rows, m.held_since) == (0, 8, 0, None)
    assert h._handed_back == []


async def test_an_outage_in_the_final_flush_is_lost_as_today(reports, pauses):
    """Review Focus 1. The drain's own final flush runs with ``_stopping`` set. Its rows
    must not be handed back: nothing writes or counts what is handed back after the drain
    has moved the hand-back into its batch."""
    error = _outage()
    h = _Held(error)
    h._stopped.set()  # no consumer was started
    await _enqueue(h, range(4))

    await h.drain(deadline_s=5.0)

    assert h._handed_back == []
    _assert_lost_as_today(reports, error, 4)
    assert reports.messages == []
    assert pauses.seconds == []
    assert h.calls == [[0, 1, 2, 3]]  # one attempt, no retry


async def test_a_write_after_the_hand_back_closes_is_lost_as_today(reports, pauses):
    """NightHold's held write and Periscope's finalize run after ``super()._drain_inner()``.
    A hand-back made then would sit in ``_handed_back`` with nothing to write it."""

    class _AfterSuper(_Held):
        async def _drain_inner(self) -> int:
            flushed = await super()._drain_inner()
            await self._safe_flush(_rows(3))
            return flushed

    error = _outage()
    h = _AfterSuper(error)
    h._stopped.set()

    await h.drain(deadline_s=5.0)

    assert h._handed_back == []
    _assert_lost_as_today(reports, error, 3)
    assert reports.messages == []  # no stage=hold message
    assert pauses.seconds == []


async def test_write_attempted_counts_the_first_write_and_the_drain(reports, pauses):
    h = _Held(_outage())
    h._stopping = True
    await h._safe_flush(_rows(5))  # fails and is handed back
    h._stopped.set()

    await h.drain(deadline_s=5.0)

    m = state.handler(h.name)
    assert h.written == [0, 1, 2, 3, 4]
    assert (m.write_attempted, m.write_count, m.lost_rows) == (10, 5, 0)  # 2 * 5, not 5


# ----------------------------------------------------------------------
# The drain deadline
# ----------------------------------------------------------------------


async def test_the_drain_deadline_during_a_hold_counts_the_rows_lost_once(
    reports, pauses, monkeypatch
):
    pauses.mode = "never"
    h = _Held(_outage())
    m = state.handler(h.name)
    consumer = _start(monkeypatch, h)
    try:
        await _enqueue(h, range(5))
        await _until(lambda: m.held_rows == 5)

        assert await h.drain(deadline_s=0.05) == 0
        await _until(lambda: consumer.done())  # the drain cancelled it; the hold unwinds
    finally:
        await _cancel(consumer)

    ((_msg, kw),) = [(msg, kw) for msg, kw in reports.messages if "drain deadline" in msg]
    assert kw["tags"]["stage"] == "consumer_busy"
    assert kw["context"]["in_memory_batch"] == 5
    assert kw["context"]["lost_rows"] == 5  # counted once, here
    assert (m.held_rows, m.held_since) == (0, None)
    assert m.lost_rows == 0  # the hold's unwind adds nothing to it
    assert h._handed_back == []


async def test_the_drain_deadline_after_a_hand_back_counts_the_handed_back_rows(
    reports, pauses, monkeypatch
):
    pauses.mode = "wait"
    ticking = asyncio.Event()

    class _BlockedTick(_Held):
        async def _on_tick(self) -> None:
            if self._handed_back:
                ticking.set()
                await asyncio.Event().wait()

    h = _BlockedTick(_outage())
    m = state.handler(h.name)
    consumer = _start(monkeypatch, h)
    try:
        await _enqueue(h, range(5))
        await _until(lambda: m.held_rows == 5)

        drain = asyncio.create_task(h.drain(deadline_s=0.2))
        await asyncio.wait_for(ticking.wait(), timeout=2.0)  # handed back; the tick never ends
        assert h._handed_back == _rows(5)
        assert await drain == 0
    finally:
        await _cancel(consumer)

    ((_msg, kw),) = [(msg, kw) for msg, kw in reports.messages if "drain deadline" in msg]
    assert kw["context"]["in_memory_batch"] == 5  # the handed-back rows, not in _batch
    assert kw["context"]["lost_rows"] == 5
    assert (m.held_rows, m.held_since) == (0, None)


# ----------------------------------------------------------------------
# Two writers (flush_concurrency 2)
# ----------------------------------------------------------------------


async def _hold_two_batches_and_park_a_third(h: Handler) -> None:
    """With ``pauses.mode == "wait"`` and a script of two outages: batches A (0, 1) and B
    (2, 3) hold, and the consumer sits on batch C (4, 5), waiting for a writer."""
    m = state.handler(h.name)
    await _enqueue(h, range(2))
    await _until(lambda: m.held_rows == 2)
    await _enqueue(h, range(2, 4))
    await _until(lambda: m.held_rows == 4)
    await _enqueue(h, range(4, 6))
    await _until(lambda: h._batch == [(4,), (5,)])
    assert h.calls == [[0, 1], [2, 3]]  # no flush for C: both writers are holding


async def test_one_writer_holds_while_the_other_writes(reports, pauses, monkeypatch):
    pauses.mode = "wait"
    h = _Held2(_outage())  # A's first write fails; every later write lands
    m = state.handler(h.name)
    consumer = _start(monkeypatch, h)
    try:
        await _enqueue(h, range(5))
        await _until(lambda: m.held_rows == 5)
        await _enqueue(h, range(5, 10))
        await _until(lambda: h.written == [5, 6, 7, 8, 9])  # B written during A's hold

        assert (m.held_rows, m.lost_rows, m.write_count) == (5, 0, 5)
        flushed = await h.drain(deadline_s=5.0)
    finally:
        await _cancel(consumer)

    assert flushed == 5
    assert h.written == [5, 6, 7, 8, 9, 0, 1, 2, 3, 4]  # each row once; A by the drain
    assert (m.lost_rows, m.write_count, m.held_rows, m.held_since) == (0, 10, 0, None)
    assert len(_hold_messages(reports)) == 1


async def test_two_holds_keep_the_older_start_until_both_end(reports, pauses, wall):
    """``held_since`` is the oldest running hold's start: A's t0 while both run, B's t1
    once A has landed, None once B has too."""
    t1 = _T0 + timedelta(minutes=1)
    wall.times = [_T0, t1, _LANDED, _LANDED]  # a read per hold start, A's first, then per landing
    h = _Held2(_outage(), _outage())  # the first writes of A and B
    m = state.handler(h.name)
    a_rows, b_rows = _rows(3), [(10,), (11,)]
    retry_gates = {(0, 1, 2): asyncio.Event(), (10, 11): asyncio.Event()}

    async def park_each_retry(seqs: list[int]) -> None:
        if h.calls.count(seqs) >= 2:  # a retry, not the first write
            await retry_gates[tuple(seqs)].wait()

    h.on_call = park_each_retry
    a = asyncio.create_task(h._safe_flush(a_rows))
    b = asyncio.create_task(h._safe_flush(b_rows))
    try:
        await _until(lambda: len(h.calls) == 4)  # both first writes failed, both retries parked

        assert (m.held_rows, m.held_since) == (5, _T0.isoformat())
        assert len(_hold_messages(reports)) == 1  # B started with A running: no second message

        retry_gates[(0, 1, 2)].set()
        await a
        assert (m.held_rows, m.held_since) == (2, t1.isoformat())

        retry_gates[(10, 11)].set()
        await b
    finally:
        await _cancel(a)
        await _cancel(b)

    assert (m.held_rows, m.held_since, m.lost_rows, m.write_count) == (0, None, 0, 5)
    assert h.written == [0, 1, 2, 10, 11]


async def test_when_both_writers_hold_the_consumer_waits_and_the_queue_drops_oldest(
    reports, pauses, monkeypatch
):
    class _SmallQueue(_Held2):
        queue_size = 3

    pauses.mode = "wait"
    h = _SmallQueue(_outage(), _outage())
    monkeypatch.setattr(h, "_policy", "drop_oldest")
    m = state.handler(h.name)
    consumer = _start(monkeypatch, h, batch_size=2)
    try:
        await _hold_two_batches_and_park_a_third(h)

        await _enqueue(h, range(6, 12))  # six payloads into a queue of three
        await asyncio.sleep(0.05)  # room for a flush the consumer should not start

        assert m.drop_count == 3
        assert [h.queue.get_nowait()["seq"] for _ in range(3)] == [9, 10, 11]  # the newest
        assert h.calls == [[0, 1], [2, 3]]  # still no third flush call
        assert h._batch == [(4,), (5,)]  # the consumer still holds C for a writer
        assert (m.held_rows, m.lost_rows) == (4, 0)
    finally:
        await _cancel(consumer)


async def test_a_drain_while_both_hold_starts_no_new_flush_task(reports, pauses, monkeypatch):
    """The first hold to hand back frees a writer. The consumer, waiting with batch C,
    must not start a task for it (spec 3.4): that first write could spend the drain's
    whole deadline on a Neon that is down. The drain's final flush writes C instead."""
    pauses.mode = "wait"
    h = _Held2(_outage(), _outage())
    m = state.handler(h.name)
    consumer = _start(monkeypatch, h, batch_size=2)
    try:
        await _hold_two_batches_and_park_a_third(h)

        flushed = await h.drain(deadline_s=5.0)
    finally:
        await _cancel(consumer)

    assert flushed == 6  # the two hand-backs and C
    # No flush of C before the final one; there, A and B each in a slice of their own, then C.
    assert h.calls == [[0, 1], [2, 3], [0, 1], [2, 3], [4, 5]]
    assert h.written == [0, 1, 2, 3, 4, 5]  # A, B (hand-back order), then C
    assert (m.lost_rows, m.write_count, m.held_rows, m.held_since) == (0, 6, 0, None)
    assert (h._handed_back, h._batch) == ([], [])
    assert consumer.done()


# ----------------------------------------------------------------------
# The write clock (``Handler.last_written_at``): a held batch moves it when a retry lands,
# not while it waits and not when it is handed back.
# ----------------------------------------------------------------------


@pytest.mark.parametrize("inserted", [None, 0], ids=["rows-written", "every-row-hit-do-nothing"])
async def test_write_clock_moves_on_a_landed_held_retry(
    reports, pauses, wall, monkeypatch, inserted
):
    wall.times = [_T0, _T0 + timedelta(minutes=1)]  # the hold's start, then the landing
    h = _Held(_outage(), _outage(), "ok")
    h.inserted = inserted  # 0: the retry's rows all hit DO NOTHING, and they landed
    calls = spy_mark_written(h, monkeypatch)
    rows = _rows(5)
    clock_at_each_write: list[datetime | None] = []

    async def read_the_clock(_seqs: list[int]) -> None:
        clock_at_each_write.append(h.last_written_at)

    h.on_call = read_the_clock

    await h._safe_flush(rows)

    # Before each of the three writes (the first and two retries) the clock had not moved.
    assert clock_at_each_write == [None, None, None]
    assert h.last_written_at == _T0 + timedelta(minutes=1)  # then the retry that landed
    assert wall.tz == [UTC, UTC]
    assert len(calls) == 1
    assert_the_same_rows(calls[0], rows)


async def test_write_clock_stays_on_a_batch_handed_back_to_the_drain(reports, pauses, wall):
    h = _Held(_outage())
    h._stopping = True  # shutdown has begun: the held batch goes to the drain, unwritten

    await h._safe_flush(_rows(3))

    assert h._handed_back == _rows(3)
    assert h.last_written_at is None


async def test_write_clock_moves_for_the_rows_a_split_landed_then_for_the_rows_it_held(
    reports, pauses, wall, monkeypatch
):
    """Row 3 is bad and dropped; rows 0 to 2 land in the split; the right half meets an
    outage and is held, and its retry lands. Two marks, in that order, for exactly the rows
    each landed, and the clock is the split's until the retry has landed."""
    wall.times = [_T0, _T0 + timedelta(minutes=1), _T0 + timedelta(minutes=2)]
    #             the split's landing    the hold's start        the retry's landing
    h = _Held()
    h.bad = {3}
    calls = spy_mark_written(h, monkeypatch)
    rows = _rows(8)
    clock_at_the_retry: list[datetime | None] = []

    async def outage_on_the_right_half(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7]:
            if h.calls.count(seqs) == 1:
                raise _outage()
            clock_at_the_retry.append(h.last_written_at)

    h.on_call = outage_on_the_right_half

    await h._safe_flush(rows)

    assert clock_at_the_retry == [_T0]  # the split's landing; the retry had not landed yet
    assert h.last_written_at == _T0 + timedelta(minutes=2)
    assert len(calls) == 2
    assert_the_same_rows(calls[0], rows[:3])  # not row 3, dropped, nor rows 4 to 7, unresolved
    assert_the_same_rows(calls[1], rows[4:])


async def test_write_clock_stays_on_a_split_whose_unresolved_rows_are_handed_back(
    reports, pauses, wall
):
    """The split stops on shutdown with every row unresolved: handed back, none landed."""
    h = _Held()
    h.bad = {0}  # the first write, and the split's first sub-call, fail on row data

    async def shutdown_begins(seqs: list[int]) -> None:
        if seqs == [0, 1]:  # the split's first sub-call: it fails, then the split sees shutdown
            h._stopping = True

    h.on_call = shutdown_begins

    await h._safe_flush(_rows(4))

    assert h._handed_back == _rows(4)
    assert h.written == []
    assert h.last_written_at is None


# ----------------------------------------------------------------------
# An outage that stops a split (spec 3.3)
# ----------------------------------------------------------------------


async def test_an_outage_that_stops_a_split_holds_the_unresolved_rows(reports, pauses):
    """Rows 0..7 with row 3 bad. The split drops row 3, then the sub-call on the right half
    meets an outage: those four rows are held, not lost, and written once by the hold."""
    h = _Held()
    h.bad = {3}
    m = state.handler(h.name)
    books_at_the_retry: list[tuple[int, int]] = []

    async def outage_on_the_right_half(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7]:
            if h.calls.count(seqs) == 1:
                raise _outage()
            books_at_the_retry.append((m.lost_rows, len(reports.captured)))

    h.on_call = outage_on_the_right_half

    await h._safe_flush(_rows(8))

    # The hold, which may run for minutes, starts after the split's counts and its report.
    assert books_at_the_retry == [(1, 1)]
    assert h.written == [0, 1, 2, 4, 5, 6, 7]  # [4..7] once, by the hold
    assert h.calls == [
        [0, 1, 2, 3, 4, 5, 6, 7],  # the first write: row-data error
        [0, 1, 2, 3],  # the split's halves
        [0, 1],
        [2, 3],
        [2],
        [3],  # row 3 dropped
        [4, 5, 6, 7],  # the outage
        [4, 5, 6, 7],  # the hold's retry
    ]
    assert (m.write_attempted, m.write_count, m.lost_rows) == (8, 7, 1)
    assert (m.held_rows, m.held_since, m.flushes) == (0, None, 2)  # the split's record, the retry's
    assert pauses.seconds == [1]
    ((msg, kw),) = _hold_messages(reports)
    assert msg == "uw-stream flush held: database unavailable"
    assert kw["context"] == {
        "err_type": "CannotConnectNowError",
        "sqlstate": "57P03",
        "batch_size": 4,
    }
    # The split reports the one row it lost, with that row's error: not the outage, which
    # the hold took (and Sentry groups a transient database error as an outage).
    ((error, capture),) = reports.captured
    assert isinstance(error, _exc.DataError)
    assert capture["tags"] == _FLUSH_TAGS
    assert capture["context"] == {
        "batch_size": 8,
        "lost_rows": 1,
        "split_calls": 6,
        "stop_reason": "error",
        "sample": str((3,)),
        "held_rows": 4,  # where the other rows went: [4..7] to the hold
        "failures_not_sent": 0,
    }
    assert [msg for msg, _ in reports.errors] == ["flush failed"]
    assert (reports.errors[0][1]["lost_rows"], reports.errors[0][1]["held_rows"]) == (1, 4)
    assert reports.infos == [  # no "flush split recovered": the hold's line only
        (
            "flush hold recovered",
            {"channel": _HANDLER, "batch_size": 4, "held_s": 1.0, "retries": 1},
        )
    ]
    assert h._split_cooldown_until is None  # an error stop starts none


async def test_an_outage_on_the_first_sub_call_holds_every_row(reports, pauses):
    """Nothing was dropped and nothing written, so every row is taken. The split has
    nothing to report: no flush capture, no ``flush split recovered`` line (it did not)."""
    h = _Held(_exc.DataError("invalid input"), _outage(), "ok")
    #          the first write      the first sub-call   the hold's retry

    await h._safe_flush(_rows(8))

    assert h.written == [0, 1, 2, 3, 4, 5, 6, 7]  # once
    assert h.calls == [list(range(8)), [0, 1, 2, 3], list(range(8))]
    m = state.handler(h.name)
    assert (m.write_attempted, m.write_count, m.lost_rows) == (8, 8, 0)
    assert (m.held_rows, m.held_since, m.flushes) == (0, None, 2)
    assert reports.captured == []  # no stage=flush capture
    assert reports.errors == []
    assert len(_hold_messages(reports)) == 1
    assert reports.infos == [
        (
            "flush hold recovered",
            {"channel": _HANDLER, "batch_size": 8, "held_s": 1.0, "retries": 1},
        )
    ]
    assert h._split_cooldown_until is None


async def test_a_hold_that_fails_on_a_bad_row_and_meets_an_outage_in_its_split_holds_again(
    reports, pauses, wall
):
    """The chain the two methods allow: the first write meets an outage and the batch is
    held; the hold's retry fails on a bad row, so its split runs; a sub-call of that split
    meets an outage and the rest are held again; that second hold's retry lands. Each good
    row is written once and the bad one is the only loss. The chain is one hold to the
    operator: one ``stage=hold`` message, and the second hold waits the next backoff step
    (2 s), not the first (1 s) again. The gauges still drop to 0 while the split runs (the
    first hold ends in ``_hold_batch``'s ``finally`` before it) and come back with the
    second hold's own start."""
    # The reads, in order: the first hold starts, the split lands rows 0 to 2, the second hold
    # starts, its retry lands.
    wall.times = [_T0, _LANDED, _T0 + timedelta(minutes=1), _LANDED]
    h = _Held(_outage())  # the first write
    h.bad = {3}
    m = state.handler(h.name)
    held_at_the_second_retry: list[tuple[int, str | None]] = []

    async def outage_on_the_right_half(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7]:
            if h.calls.count(seqs) == 1:
                raise _outage()
            held_at_the_second_retry.append((m.held_rows, m.held_since))

    h.on_call = outage_on_the_right_half

    await h._safe_flush(_rows(8))

    assert h.calls == [
        list(range(8)),  # the first write: an outage, held
        list(range(8)),  # the hold's retry: row 3 is bad
        [0, 1, 2, 3],  # the split
        [0, 1],
        [2, 3],
        [2],
        [3],  # row 3 dropped
        [4, 5, 6, 7],  # an outage: held again
        [4, 5, 6, 7],  # the second hold's retry lands
    ]
    assert h.written == [0, 1, 2, 4, 5, 6, 7]  # every good row, once
    assert held_at_the_second_retry == [(4, (_T0 + timedelta(minutes=1)).isoformat())]
    assert pauses.seconds == [1, 2]  # the second hold goes on from the next step
    assert (m.write_attempted, m.write_count, m.lost_rows) == (8, 7, 1)  # the dropped row only
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 0)
    ((_msg, hold_message),) = _hold_messages(reports)  # one message: the chain reports once
    assert hold_message["context"]["batch_size"] == 8
    ((error, _capture),) = reports.captured
    assert isinstance(error, _exc.DataError)  # the dropped row's, not either outage
    assert [msg for msg, _ in reports.infos] == ["flush hold recovered"]  # the second hold's


async def test_a_chain_goes_on_from_the_step_after_the_hold_before_it_left_off(
    reports, pauses, wall
):
    """The first hold has waited 1 s and 2 s (two outage retries) when its third retry
    fails on a bad row; the split meets the outage; the second hold's first wait is the
    step after, 4 s: not the first step (1 s), not the second again (2 s). One message."""
    # The reads, in order: the first hold starts, the split lands rows 0 to 2, the second hold
    # starts, its retry lands.
    wall.times = [_T0, _LANDED, _T0 + timedelta(minutes=1), _LANDED]
    h = _Held(_outage(), _outage())  # the first write, then the first hold's first retry
    h.bad = {3}

    async def outage_on_the_right_half_once(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7] and h.calls.count(seqs) == 1:
            raise _outage()

    h.on_call = outage_on_the_right_half_once

    await h._safe_flush(_rows(8))

    assert h.calls == [
        list(range(8)),  # the first write: an outage, held
        list(range(8)),  # the first retry: an outage
        list(range(8)),  # the second retry: row 3 is bad
        [0, 1, 2, 3],  # the split
        [0, 1],
        [2, 3],
        [2],
        [3],  # row 3 dropped
        [4, 5, 6, 7],  # an outage: held again
        [4, 5, 6, 7],  # the second hold's retry lands
    ]
    assert pauses.seconds == [1, 2, 4]
    assert h.written == [0, 1, 2, 4, 5, 6, 7]
    m = state.handler(h.name)
    assert (m.write_attempted, m.write_count, m.lost_rows) == (8, 7, 1)
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 1)  # one failed retry
    assert len(_hold_messages(reports)) == 1


async def test_a_chain_of_three_holds_steps_on_through_each_round(reports, pauses, wall):
    """Two rounds of hold, split and hold again, each with an outage retry before its bad
    row: the waits run 1, 2 | 4, 8 | 15 s, so a round continues from where the one before
    it stopped, however many retries each made. Still one message."""
    # The reads, in order: hold 1 starts, split 1 lands rows 0 to 2, hold 2 starts, split 2
    # lands rows 4 and 5, hold 3 starts, its retry lands.
    wall.times = [
        _T0,
        _LANDED,
        _T0 + timedelta(minutes=1),
        _LANDED,
        _T0 + timedelta(minutes=2),
        _LANDED,
    ]
    h = _Held(_outage(), _outage())  # the first write, then the first hold's first retry
    h.bad = {3, 6}

    async def outage_on_the_right_halves(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7] and h.calls.count(seqs) <= 2:
            raise _outage()  # the first split's sub-call, then the second hold's first retry
        if seqs == [7] and h.calls.count(seqs) == 1:
            raise _outage()  # the second split's last sub-call

    h.on_call = outage_on_the_right_halves

    await h._safe_flush(_rows(8))

    assert h.calls == [
        list(range(8)),  # the first write: an outage, held
        list(range(8)),  # the first hold's retry: an outage
        list(range(8)),  # its next retry: rows 3 and 6 are bad
        [0, 1, 2, 3],  # the first split
        [0, 1],
        [2, 3],
        [2],
        [3],  # row 3 dropped
        [4, 5, 6, 7],  # an outage: held again
        [4, 5, 6, 7],  # the second hold's retry: an outage
        [4, 5, 6, 7],  # its next retry: row 6 is bad
        [4, 5],  # the second split
        [6, 7],
        [6],  # row 6 dropped
        [7],  # an outage: held a third time
        [7],  # the third hold's retry lands
    ]
    assert pauses.seconds == [1, 2, 4, 8, 15]
    assert h.written == [0, 1, 2, 4, 5, 7]
    m = state.handler(h.name)
    assert (m.write_attempted, m.write_count, m.lost_rows) == (8, 6, 2)
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 2)  # one failed retry a hold
    assert len(_hold_messages(reports)) == 1


async def test_a_shutdown_stop_that_dropped_a_row_reports_it_and_hands_back_the_rest(
    reports, pauses
):
    """Row 1 is bad and dropped; the drain begins; the six unresolved rows are handed back,
    not lost. The one capture counts the dropped row only and says where the rest went."""
    h = _Held(_exc.DataError("invalid input"))
    h.bad = {1}

    async def sigterm_lands(seqs: list[int]) -> None:
        if seqs == [1]:  # the split's fourth call, as it drops row 1
            h._stopping = True

    h.on_call = sigterm_lands

    await h._safe_flush(_rows(8))

    assert h.written == [0]
    assert h._handed_back == [(2,), (3,), (4,), (5,), (6,), (7,)]
    m = state.handler(h.name)
    assert (m.write_count, m.lost_rows) == (1, 1)
    ((error, capture),) = reports.captured
    assert isinstance(error, _exc.DataError)
    assert capture["context"] == {
        "batch_size": 8,
        "lost_rows": 1,
        "split_calls": 4,
        "stop_reason": "shutdown",
        "sample": str((1,)),
        "held_rows": 6,  # handed back to the drain
        "failures_not_sent": 0,
    }
    assert reports.messages == []  # no hold started
    assert pauses.seconds == []


async def test_a_shutdown_that_stops_a_split_hands_the_rest_back(reports, pauses):
    h = _Held(_exc.DataError("invalid input"))  # only the first write fails

    async def sigterm_lands(seqs: list[int]) -> None:
        if seqs == [0, 1, 2, 3]:
            h._stopping = True  # the drain begins while the split runs

    h.on_call = sigterm_lands

    await h._safe_flush(_rows(8))

    assert h.calls == [list(range(8)), [0, 1, 2, 3]]  # no call for [4..7]
    assert h._handed_back == [(4,), (5,), (6,), (7,)]
    m = state.handler(h.name)
    assert (m.write_count, m.lost_rows, m.held_rows) == (4, 0, 0)
    assert reports.captured == []  # nothing lost, so no stage=flush capture
    assert reports.errors == []
    assert reports.infos == []  # and the split did not recover either
    assert reports.messages == []  # a shutdown stop starts no hold
    assert pauses.seconds == []
    assert h._split_cooldown_until is None

    h._stopped.set()  # no consumer was started
    flushed = await h.drain(deadline_s=5.0)

    assert flushed == 4
    assert h.written == [0, 1, 2, 3, 4, 5, 6, 7]  # the drain wrote the handed-back rows once
    assert (m.write_attempted, m.write_count, m.lost_rows) == (12, 8, 0)


async def test_an_outage_that_stops_a_split_during_a_drain_hands_every_row_back(reports, pauses):
    """The same outage as a held split, but ``_stopping`` is already set: the rows go to the
    drain at once, with no hold and no wait."""
    h = _Held(_exc.DataError("invalid input"))

    async def drain_begins_on_a_down_neon(seqs: list[int]) -> None:
        if seqs == [0, 1, 2, 3]:
            h._stopping = True
            raise _outage()

    h.on_call = drain_begins_on_a_down_neon

    await h._safe_flush(_rows(8))

    assert h._handed_back == _rows(8)
    m = state.handler(h.name)
    assert (m.write_count, m.lost_rows, m.held_rows) == (0, 0, 0)
    assert reports.captured == []
    assert reports.messages == []  # no hold ever started
    assert pauses.seconds == []


@pytest.mark.parametrize(
    "make",
    [
        pytest.param(lambda: RuntimeError("boom"), id="RuntimeError"),
        pytest.param(lambda: _exc.DiskFullError("53100"), id="DiskFull-53100"),
    ],
)
async def test_a_split_stopped_by_an_error_that_is_not_an_outage_loses_the_rest(
    make, reports, pauses
):
    """Only an outage error is taken. Anything else that stops the split is lost as today:
    the dropped row and the four unresolved ones, reported with the stopping error."""
    error = make()
    h = _Held()
    h.bad = {3}

    async def fail_the_right_half(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7]:
            raise error

    h.on_call = fail_the_right_half

    await h._safe_flush(_rows(8))

    assert h.written == [0, 1, 2]
    assert h._handed_back == []
    m = state.handler(h.name)
    assert (m.write_count, m.lost_rows, m.held_rows) == (3, 5, 0)
    ((exc, capture),) = reports.captured
    assert exc is error
    assert capture["context"]["lost_rows"] == 5
    assert capture["context"]["stop_reason"] == "error"
    assert "held_rows" not in capture["context"]  # nothing was taken
    assert reports.messages == []
    assert pauses.seconds == []


@pytest.mark.parametrize(
    ("stop", "written", "lost"),
    [("outage", 0, 8), ("shutdown", 4, 4)],
    ids=["outage-stop", "shutdown-stop"],
)
async def test_a_split_stopped_after_the_hand_back_closed_loses_the_rest(
    stop, written, lost, reports, pauses
):
    """Once the drain has moved ``_handed_back`` into its batch nothing would write a later
    hand-back, so a split that stops then counts its unresolved rows lost, as today."""
    outage = _outage()
    first_error = _exc.DataError("invalid input")
    h = _Held(first_error)
    h._hand_back_closed = True

    async def stop_on_the_left_half(seqs: list[int]) -> None:
        if seqs == [0, 1, 2, 3]:
            if stop == "outage":
                raise outage
            h._stopping = True  # the left half writes, then the split sees the shutdown

    h.on_call = stop_on_the_left_half

    await h._safe_flush(_rows(8))

    assert h._handed_back == []
    m = state.handler(h.name)
    assert (m.write_count, m.lost_rows, m.held_rows) == (written, lost, 0)
    ((exc, capture),) = reports.captured
    assert exc is (outage if stop == "outage" else first_error)
    assert capture["context"]["lost_rows"] == lost
    assert reports.messages == []
    assert pauses.seconds == []


async def test_two_hand_backs_leave_a_flat_list_of_rows(reports, pauses):
    """One batch handed back by a stopped split, one by a failed first write: the list
    keeps both, in order, as plain row tuples (``extend``, not ``append`` or assignment)."""
    h = _Held(_exc.DataError("invalid input"), "ok", _outage())

    async def sigterm_lands(seqs: list[int]) -> None:
        if seqs == [0, 1]:
            h._stopping = True

    h.on_call = sigterm_lands

    await h._safe_flush(_rows(4))  # the split writes [0, 1] and hands back [2, 3]
    assert h._handed_back == [(2,), (3,)]
    await h._safe_flush([(10,), (11,)])  # the stop is set: its failed first write is handed back

    assert h._handed_back == [(2,), (3,), (10,), (11,)]
    assert all(isinstance(row, tuple) for row in h._handed_back)
    assert state.handler(h.name).lost_rows == 0


async def test_the_drain_deadline_counts_a_hand_back_and_a_hung_retry_once_each(
    reports, monkeypatch
):
    """A (3 rows) is handed back; B (4 rows) is inside a retry that never returns. The
    deadline event counts A through ``len(_handed_back)`` and B through its flush task:
    7 rows, each once."""
    waits = 0

    async def a_waits_b_goes_straight_to_its_retry(stop: asyncio.Event, seconds: float) -> bool:
        nonlocal waits
        waits += 1
        if waits == 1:  # A
            await stop.wait()
            return True
        return stop.is_set()  # B: no wait

    monkeypatch.setattr(base_mod, "pause_or_stop", a_waits_b_goes_straight_to_its_retry)
    h = _Held2(_outage(), _outage())
    m = state.handler(h.name)
    b_seqs = [3, 4, 5, 6]

    async def hang_b_retry(seqs: list[int]) -> None:
        if seqs == b_seqs and h.calls.count(seqs) >= 2:
            await asyncio.Event().wait()

    h.on_call = hang_b_retry
    consumer = _start(monkeypatch, h, batch_size=3)
    try:
        await _enqueue(h, range(3))  # A
        await _until(lambda: m.held_rows == 3)
        monkeypatch.setattr(h, "_batch_size", 4)
        await _enqueue(h, range(3, 7))  # B
        await _until(lambda: h.calls.count(b_seqs) == 2)  # B's retry is the hung call

        assert await h.drain(deadline_s=0.05) == 0
        await _until(lambda: m.held_rows == 0)  # the drain cancelled B's task; its hold unwinds
    finally:
        await _cancel(consumer)

    ((_msg, kw),) = [(msg, kw) for msg, kw in reports.messages if "drain deadline" in msg]
    assert kw["context"]["in_memory_batch"] == 7  # A: 3 handed back, B: 4 in its flush task
    assert kw["context"]["lost_rows"] == 7
    assert kw["context"]["in_flight_flushes"] == 1
    assert h._handed_back == [(0,), (1,), (2,)]  # not touched by the deadline
    assert (m.held_rows, m.held_since, m.lost_rows) == (0, None, 0)


# ----------------------------------------------------------------------
# The drain writes each hand-back as a slice of its own
# ----------------------------------------------------------------------


@pytest.mark.parametrize(
    ("cls", "flushed", "final_calls"),
    [
        pytest.param(_Held, 16, [[4, 5, 6, 7], list(range(8, 20))], id="opted-in"),
        pytest.param(_NotOptedIn, 12, [list(range(8, 20))], id="not-opted-in-today"),
    ],
)
async def test_a_hand_back_that_holds_the_bad_row_does_not_take_newer_rows_down_with_it(
    cls, flushed, final_calls, reports, pauses, monkeypatch
):
    """Rows 0..7 with row 5 bad. The split's first sub-call is parked, newer rows 8..19 queue
    up, and the drain begins. The split stops on shutdown with rows 4..7 unresolved, row 5
    among them. Once the drain has begun a slice that fails on row data is lost whole
    (``_may_split`` is False), so the hand-back must not share a slice with the newer rows:
    only its own four are lost, as they are for a handler that never held."""
    h = cls()
    h.bad = {5}
    gate = asyncio.Event()

    async def park_the_first_sub_call(seqs: list[int]) -> None:
        if seqs == [0, 1, 2, 3]:
            await gate.wait()

    h.on_call = park_the_first_sub_call
    consumer = _start(monkeypatch, h, batch_size=8)
    try:
        await _enqueue(h, range(8))
        await _until(lambda: [0, 1, 2, 3] in h.calls)
        await _enqueue(h, range(8, 20))
        drain = asyncio.create_task(h.drain(deadline_s=5.0))
        await _until(lambda: h._stopping)
        gate.set()
        assert await drain == flushed
    finally:
        await _cancel(consumer)

    assert h.calls[2:] == final_calls  # [0..7] and the parked [0..3] came first
    assert h.written == [0, 1, 2, 3, *range(8, 20)]  # the newer rows are written
    m = state.handler(h.name)
    assert (m.lost_rows, m.held_rows) == (4, 0)
    assert len(reports.captured) == 1


async def test_two_hand_backs_become_two_slices_ahead_of_the_rest(reports, pauses, monkeypatch):
    """At concurrency 2 both writers hold and hand back; the consumer waits with C. The
    drain writes A, then B, each as its own slice, then C and the queued rows together."""
    pauses.mode = "wait"
    h = _Held2(_outage(), _outage())
    consumer = _start(monkeypatch, h, batch_size=2)
    try:
        await _hold_two_batches_and_park_a_third(h)
        await _enqueue(h, range(6, 9))

        flushed = await h.drain(deadline_s=5.0)
    finally:
        await _cancel(consumer)

    assert flushed == 9
    assert h.calls[2:] == [[0, 1], [2, 3], [4, 5, 6, 7, 8]]  # the first two are the held writes
    assert h.written == list(range(9))
    m = state.handler(h.name)
    assert (m.lost_rows, m.write_count, m.held_rows) == (0, 9, 0)
    assert (h._handed_back, h._hand_back_sizes, h._batch) == ([], [], [])


async def test_a_hand_back_over_the_slice_cap_is_cut_and_not_merged_with_the_rest(
    reports, pauses, monkeypatch
):
    """A batch can exceed ``BACKLOG_BATCH_MAX`` only when ``ws_batch_size`` does, which
    nothing bounds. The cap is lowered to 3 here: the hand-back of 5 goes in pieces of 3
    and 2, and the 2 does not take the first rows of the rest."""
    monkeypatch.setattr(base_mod, "BACKLOG_BATCH_MAX", 3)
    pauses.mode = "wait"
    h = _Held(_outage())
    m = state.handler(h.name)
    consumer = _start(monkeypatch, h, batch_size=5)
    try:
        await _enqueue(h, range(5))
        await _until(lambda: m.held_rows == 5)
        await _enqueue(h, range(5, 10))

        flushed = await h.drain(deadline_s=5.0)
    finally:
        await _cancel(consumer)

    assert flushed == 10
    assert h.calls[1:] == [[0, 1, 2], [3, 4], [5, 6, 7], [8, 9]]
    assert h.written == list(range(10))
    assert (m.lost_rows, m.write_count) == (0, 10)


@pytest.mark.parametrize(
    ("retry_from", "failures", "waits"),
    [
        pytest.param(0, 0, [1.0], id="a-new-hold"),
        pytest.param(3, 0, [8.0], id="continued-from-step-3"),
        pytest.param(4, 2, [15.0, 30.0, 30.0], id="climbs-and-stays-at-30"),
        pytest.param(9, 1, [30.0, 30.0], id="past-the-last-step"),
    ],
)
async def test_a_hold_continued_from_a_backoff_step_goes_on_from_that_step(
    retry_from, failures, waits, reports, pauses
):
    h = _Held(*[_outage() for _ in range(failures)])  # the retries that fail, then one lands

    await h._hold_batch(_rows(5), _outage(), retry_from=retry_from, report=False)

    assert pauses.seconds == waits
    assert h.written == [0, 1, 2, 3, 4]
    assert state.handler(h.name).held_retries == failures


@pytest.mark.parametrize(("report", "messages"), [(True, 1), (False, 0)], ids=["new", "chain"])
async def test_a_hold_that_continues_a_chain_sends_no_message_but_shows_in_the_gauges(
    report, messages, reports, pauses
):
    h = _Held()
    m = state.handler(h.name)
    seen: list[int] = []

    async def snapshot(_seqs: list[int]) -> None:
        seen.append(m.held_rows)

    h.on_call = snapshot

    await h._hold_batch(_rows(5), _outage(), report=report)

    assert len(_hold_messages(reports)) == messages
    assert seen == [5]  # the gauges show the hold either way
    assert (m.held_rows, m.held_since) == (0, None)


# ----------------------------------------------------------------------
# Not opted in
# ----------------------------------------------------------------------


async def test_a_handler_that_has_not_opted_in_loses_the_batch_as_today(reports, pauses):
    error = _outage()
    h = _NotOptedIn(error)

    await h._safe_flush(_rows(5))

    assert pauses.seconds == []
    assert h.calls == [[0, 1, 2, 3, 4]]
    _assert_lost_as_today(reports, error, 5)
    assert reports.messages == []
    m = state.handler(h.name)
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 0)
    assert h._handed_back == []


async def test_a_handler_that_has_not_opted_in_does_not_hand_back_after_stopping(reports, pauses):
    error = _outage()
    h = _NotOptedIn(error)
    h._stopping = True

    await h._safe_flush(_rows(5))

    assert h._handed_back == []
    _assert_lost_as_today(reports, error, 5)


# ----------------------------------------------------------------------
# Phase 4 (spec Part 4): which real handlers opt in
# ----------------------------------------------------------------------

# Every concrete handler in src/handlers/, by dotted name, with the value of its
# ``hold_on_outage`` and the reason for it. A hold calls ``_flush`` again on the same rows,
# after the first attempt may have written part or all of them, so a handler is True only
# when that leaves the same end state. A new handler has to choose: the test below fails
# until it has a row here. The isolate_bad_rows table in test_flush_isolation.py has the same
# keys and a different question.
_HOLD_TABLE: dict[str, tuple[bool, str]] = {
    "handlers.option_trades.OptionTradesHandler": (
        True,
        "sorted DO NOTHING insert; sorted() leaves rows alone",
    ),
    "handlers.flow_alerts.FlowAlertsHandler": (
        True,
        "DO NOTHING insert; last_written_at moves on success",
    ),
    "handlers.off_lit_trades.OffLitTradesHandler": (True, "DO NOTHING insert"),
    "handlers.net_flow.NetFlowHandler": (
        True,
        "insert with RETURNING, plus a read and a second insert on a clash, so a landed "
        "row comes back as a repeat; flushed_through moves on success",
    ),
    "handlers.gex_strike_expiry.GexStrikeExpiryHandler": (
        True,
        "dedupe into a new list, then an upsert",
    ),
    "handlers.interval_ba.IntervalBAHandler": (
        False,
        "owner decision 2: live detection must keep real time",
    ),
    "handlers.interval_ba.SPYIntervalBAHandler": (False, "as IntervalBAHandler"),
    "handlers.interval_ba.SPXWIntervalBAHandler": (False, "as IntervalBAHandler"),
    "handlers.interval_ba.QQQIntervalBAHandler": (False, "as IntervalBAHandler"),
    "handlers.periscope.PeriscopeHandler": (
        False,
        "folds frames into snapshots; gets refusal_retry",
    ),
    "handlers.futures_trades.FuturesTradesHandler": (
        False,
        "ingests prints into bars; gets refusal_retry",
    ),
    "handlers.futures_blocks.FuturesBlocksHandler": (
        False,
        "night hold, own repair cron; gets refusal_retry",
    ),
    "handlers.iv_term_structure.SPXIvTermStructureHandler": (
        True,
        "dedupe into a new list, then an upsert; enqueue built the rows",
    ),
    "handlers.iv_term_structure.SPXWIvTermStructureHandler": (
        True,
        "as SPXIvTermStructureHandler",
    ),
    "handlers.interpolated_iv.SPXInterpolatedIvHandler": (
        True,
        "as SPXIvTermStructureHandler",
    ),
}


def test_every_handler_has_a_row_in_the_hold_table():
    assert_table_has_every_handler(_HOLD_TABLE.keys(), flag="hold_on_outage", ref="spec Part 4")


@pytest.mark.parametrize("name", sorted(_HOLD_TABLE))
def test_each_handler_holds_as_its_row_says(name):
    expected, reason = _HOLD_TABLE[name]

    assert handler_classes()[name].hold_on_outage is expected, (
        f"{name} must have hold_on_outage = {expected}: {reason}"
    )


def test_interval_ba_sets_its_own_false():
    """It inherits from ``OptionTradesHandler``, which holds. Leaving the attribute off
    would pass the table test only while the parent said False; naming it on the class is
    what keeps live detection in real time, so the class itself must carry it."""
    assert "hold_on_outage" in IntervalBAHandler.__dict__
    assert IntervalBAHandler.hold_on_outage is False
    assert issubclass(IntervalBAHandler, OptionTradesHandler)
    assert OptionTradesHandler.hold_on_outage is True


# Review Focus 2, the hold's safety condition. A hold calls ``_flush`` again on the same
# list, so each opted-in ``_flush`` must leave ``rows`` as it found it: no sort in place, no
# dedupe in place, no pop. Each batch below comes from the handler's own ``_transform`` over
# a payload from ``tests/fixtures/``, built so a handler that did edit its rows in place
# would show it: rows out of key order, and for gex_strike_expiry a repeated conflict key.
_FIXTURES = Path(__file__).parent / "fixtures"
# After every fixture stamp, so the timestamp guard (``utils.timestamps``) admits them all.
_CLOCK_MS = int(datetime(2026, 6, 1, tzinfo=UTC).timestamp() * 1000)
_GEX_EXPIRY = date(2026, 5, 1)  # the gex fixture's expiry: its ``_transform`` keeps 0DTE only


def _option_trades_batch(base: dict) -> list[dict]:
    """Four trades with descending ids; ``_flush`` sorts by id."""
    return [{**base, "id": str(UUID(int=9 - n))} for n in range(4)]


def _flow_alerts_batch(base: dict) -> list[dict]:
    return [{**base, "id": str(UUID(int=9 - n))} for n in range(4)]


def _off_lit_trades_batch(base: dict) -> list[dict]:
    """Four prints a second apart, newest first."""
    return [{**base, "executed_at": f"2026-04-22T14:35:0{n}Z"} for n in (3, 1, 2, 0)]


def _net_flow_batch(base: dict) -> list[dict]:
    """Four ticks a second apart, the newest not last: ``_flush`` reads the newest stamp."""
    return [{**base, "time": base["time"] + ms} for ms in (3000, 1000, 2000, 0)]


def _gex_strike_expiry_batch(base: dict) -> list[dict]:
    """Three strikes out of order, then a second write to the first one's key: it dedupes."""
    writes = [("725", "0"), ("722", "1"), ("724", "2"), ("725", "9")]
    return [{**base, "strike": strike, "call_gamma_oi": gamma} for strike, gamma in writes]


# A made-up receive time inside the IV write window: 10:00:30 CT on a Monday.
_IV_RECEIVED_AT = datetime(2027, 1, 4, 16, 0, 30, tzinfo=UTC)


def _iv_batch(handler: type[IvFeedHandler], key: str, keys: tuple) -> Callable[[dict], list[dict]]:
    """Three keys out of order, then a second write to the first one's key: it dedupes.

    An IV handler builds its row on arrival and ``_transform`` only hands it over, so each
    payload here is the queue item ``enqueue`` would have put there.
    """

    def build(base: dict) -> list[dict]:
        builder = handler()
        frames = [
            {**base, key: value, "volatility": 0.15 + n / 100}
            for n, value in enumerate((*keys, keys[0]))
        ]
        return [{"row": builder._build_row(frame, _IV_RECEIVED_AT)} for frame in frames]

    return build


_IV_EXPIRIES = ("2027-02-19", "2027-01-04", "2027-01-15")

# Dotted name -> (fixture file, the batch builder). One entry per True row of the hold table:
# the test below fails for a True row with no entry here, and for an entry with no True row.
_REPLAY_BATCHES: dict[str, tuple[str, Callable[[dict], list[dict]]]] = {
    "handlers.option_trades.OptionTradesHandler": (
        "option_trades_sample.json",
        _option_trades_batch,
    ),
    "handlers.flow_alerts.FlowAlertsHandler": ("flow_alerts_sample.json", _flow_alerts_batch),
    "handlers.off_lit_trades.OffLitTradesHandler": (
        "off_lit_trades_sample.json",
        _off_lit_trades_batch,
    ),
    "handlers.net_flow.NetFlowHandler": ("net_flow_sample.json", _net_flow_batch),
    "handlers.gex_strike_expiry.GexStrikeExpiryHandler": (
        "gex_strike_expiry_sample.json",
        _gex_strike_expiry_batch,
    ),
    "handlers.iv_term_structure.SPXIvTermStructureHandler": (
        "iv_term_structure_sample.json",
        _iv_batch(SPXIvTermStructureHandler, "expiry", _IV_EXPIRIES),
    ),
    "handlers.iv_term_structure.SPXWIvTermStructureHandler": (
        "iv_term_structure_sample.json",
        _iv_batch(SPXWIvTermStructureHandler, "expiry", _IV_EXPIRIES),
    ),
    "handlers.interpolated_iv.SPXInterpolatedIvHandler": (
        "interpolated_iv_sample.json",
        _iv_batch(SPXInterpolatedIvHandler, "days", (30, 1, 5)),
    ),
}
_HOLDING = sorted(name for name, (holds, _) in _HOLD_TABLE.items() if holds)


def test_every_opted_in_handler_has_a_replay_batch():
    assert set(_HOLDING) == _REPLAY_BATCHES.keys(), (
        "a handler that holds needs a realistic batch in _REPLAY_BATCHES, to show its _flush "
        "leaves its rows alone (Review Focus 2); and a batch needs a True row in _HOLD_TABLE"
    )


def _real_handler_and_rows(name: str, monkeypatch) -> tuple[Handler, list[tuple]]:
    """The real handler ``name`` and its rows: its fixture batch through its own ``_transform``.

    Pins the two clocks that would otherwise reject the fixtures (the timestamp guard, and
    ``gex_strike_expiry``'s 0DTE date). Call it before any test double of ``db`` is built.
    """
    fixture, make_batch = _REPLAY_BATCHES[name]
    monkeypatch.setattr(timestamps, "_now_ms", lambda: _CLOCK_MS)
    monkeypatch.setattr("handlers.gex_strike_expiry._today_et", lambda: _GEX_EXPIRY)
    h = handler_classes()[name]()
    base = json.loads((_FIXTURES / fixture).read_text())
    rows = [h._transform(payload) for payload in make_batch(base)]
    assert None not in rows
    return h, rows


@pytest.mark.parametrize("name", _HOLDING)
async def test_an_opted_in_flush_leaves_its_rows_unchanged_when_run_again(
    name, reports, monkeypatch
):
    h, rows = _real_handler_and_rows(name, monkeypatch)
    writes: list[list[tuple]] = []

    async def record(*, table, columns, rows, conflict_cols):
        writes.append(list(rows))  # what the database helper was handed, as a copy
        return len(rows)

    store = FakeNetFlowDb()  # keeps what net_flow wrote, so its second run finds repeats

    async def record_returning(**kwargs):
        await record(**kwargs)
        return await store.insert(**kwargs)

    monkeypatch.setattr(db, "bulk_insert_ignore_conflict", record)
    monkeypatch.setattr(db, "bulk_upsert_replace", record)
    monkeypatch.setattr(db, "bulk_insert_returning_keys", record_returning)
    monkeypatch.setattr(db, "fetch", store.fetch)
    before = copy.deepcopy(rows)  # deep: an edit to a row's payload dict shows too
    identities = [id(row) for row in rows]

    await h._flush(rows)
    await h._flush(rows)

    assert rows == before
    assert [id(row) for row in rows] == identities
    assert len(writes) == 2
    assert writes[0] == writes[1]
    assert writes[0]  # it did write something


# The stamp, where a handler has one, that moves only once a write has landed.
# ``NetFlowHandler._flush`` sets ``flushed_through`` after its insert returns; the base class
# sets ``last_written_at`` (``_mark_written``, called by ``_safe_flush`` and ``_hold_batch``)
# once a write lands. Net-flow's ``flushed_through`` gates when the rollup labels freeze, so
# a hold that moved it early would freeze them short.
_STAMP_ATTRS = {
    "handlers.flow_alerts.FlowAlertsHandler": "last_written_at",
    "handlers.net_flow.NetFlowHandler": "flushed_through",
}
_BEFORE_THE_OUTAGE = datetime(2026, 1, 1, tzinfo=UTC)  # earlier than every fixture stamp
# How many rows a write hands the database: every row of the batch, except for the handlers
# that keep the last write to a conflict key (their four rows are three keys).
_ROWS_WRITTEN = {
    "handlers.gex_strike_expiry.GexStrikeExpiryHandler": 3,
    "handlers.iv_term_structure.SPXIvTermStructureHandler": 3,
    "handlers.iv_term_structure.SPXWIvTermStructureHandler": 3,
    "handlers.interpolated_iv.SPXInterpolatedIvHandler": 3,
}


@pytest.mark.parametrize("name", _HOLDING)
async def test_a_real_handler_holds_a_timed_out_batch_and_writes_it_once(
    name, reports, pauses, monkeypatch
):
    """The mechanism is tested above through ``_Held``; this runs each real opted-in handler
    through ``_safe_flush``. The first write times out (the commonest Neon failure), the
    second lands. Nothing is lost, one ``stage=hold`` warning names the ``TimeoutError``,
    the retry writes the same rows, and a handler's stamp moves only after that write."""
    h, rows = _real_handler_and_rows(name, monkeypatch)
    m = state.handler(h.name)
    stamp = _STAMP_ATTRS.get(name)
    if stamp is not None:
        setattr(h, stamp, _BEFORE_THE_OUTAGE)
    timeout = TimeoutError("command_timeout")
    writes: list[list[tuple]] = []
    during_retry: dict[str, object] = {}

    async def times_out_once(*, table, columns, rows, conflict_cols):
        writes.append(list(rows))
        if len(writes) == 1:
            raise timeout
        during_retry["held_rows"] = m.held_rows
        during_retry["stamp"] = getattr(h, stamp) if stamp is not None else None
        return len(rows)

    store = FakeNetFlowDb()

    async def times_out_once_returning(**kwargs):
        await times_out_once(**kwargs)  # raises the first time, having stored nothing
        return await store.insert(**kwargs)

    monkeypatch.setattr(db, "bulk_insert_ignore_conflict", times_out_once)
    monkeypatch.setattr(db, "bulk_upsert_replace", times_out_once)
    monkeypatch.setattr(db, "bulk_insert_returning_keys", times_out_once_returning)
    monkeypatch.setattr(db, "fetch", store.fetch)

    await h._safe_flush(rows)

    expected = _ROWS_WRITTEN.get(name, len(rows))
    assert len(writes) == 2
    assert writes[0]  # the first write got rows, so the equality below is not two empty lists
    assert len(writes[0]) == expected
    assert writes[1] == writes[0]  # the retry got the rows the first write got (gex dedupes alike)
    assert pauses.seconds == [1.0]  # one wait, the first backoff step
    # During the retry the batch showed as held and the stamp had not moved.
    assert during_retry == {
        "held_rows": len(rows),
        "stamp": _BEFORE_THE_OUTAGE if stamp is not None else None,
    }
    assert (m.lost_rows, m.write_attempted, m.write_count) == (0, len(rows), expected)
    assert (m.held_rows, m.held_since, m.held_retries) == (0, None, 0)
    if stamp is not None:
        assert getattr(h, stamp) > _BEFORE_THE_OUTAGE  # moved, after the write
    ((message, kwargs),) = reports.messages
    assert message == "uw-stream flush held: database unavailable"
    assert kwargs["level"] == "warning"
    assert kwargs["tags"] == {"component": "handler", "channel": h.name, "stage": "hold"}
    assert kwargs["context"]["err_type"] == "TimeoutError"
    assert kwargs["context"]["batch_size"] == len(rows)
    assert reports.captured == []  # no stage=flush capture
    assert reports.errors == []


async def test_interval_ba_loses_a_failed_batch_and_keeps_observing(reports, pauses, monkeypatch):
    """Owner decision 2: a Neon outage on the Interval B/A handler's first write is lost
    exactly as before the hold existed, and its consumer is never parked in a hold: the
    next payloads are read, transformed and written."""
    monkeypatch.setattr(timestamps, "_now_ms", lambda: _CLOCK_MS)
    outage = _outage()
    tick_writes: list[list[tuple]] = []

    async def down_once(*, table, columns, rows, conflict_cols):
        if table != "ws_option_trades":  # the once-per-process live settings row
            return len(rows)
        tick_writes.append(list(rows))
        if len(tick_writes) == 1:
            raise outage
        return len(rows)

    monkeypatch.setattr(db, "bulk_insert_ignore_conflict", down_once)
    h = SPXWIntervalBAHandler()
    m = state.handler(h.name)
    base = json.loads((_FIXTURES / "interval_ba_sample.json").read_text())
    run = _start(monkeypatch, h, batch_size=2)
    try:
        for n in (1, 2):
            await h.enqueue({**base, "id": str(UUID(int=n))})
        await _until(lambda: m.lost_rows == 2)
        assert m.write_count == 0

        for n in (3, 4):  # the consumer is free: these are transformed and written
            await h.enqueue({**base, "id": str(UUID(int=n))})
        await _until(lambda: m.write_count == 2)
    finally:
        await _cancel(run)

    assert pauses.seconds == []  # it never waited in a hold
    assert reports.messages == []  # no stage=hold warning
    assert reports.captured == [
        (
            outage,
            {
                "tags": {"component": "handler", "channel": h.name, "stage": "flush"},
                "context": {"batch_size": 2, "failures_not_sent": 0},
            },
        )
    ]
    assert (m.lost_rows, m.write_count, m.held_rows, m.held_retries) == (2, 2, 0, 0)
    assert h._handed_back == []
    assert [len(batch) for batch in tick_writes] == [2, 2]
    first, second = tick_writes
    assert {row[0] for row in first} == {UUID(int=1), UUID(int=2)}
    assert {row[0] for row in second} == {UUID(int=3), UUID(int=4)}  # not the lost ones again


@pytest.mark.parametrize(
    "stored_before_the_raise", [False, True], ids=["rolled-back", "reply-lost"]
)
async def test_net_flow_hold_retry_after_the_second_insert_raised_writes_nothing_twice(
    stored_before_the_raise, reports, pauses, monkeypatch
):
    """Review Focus 4: a net_flow flush makes two inserts, and the second raises an outage
    error once. The hold's retry runs the whole ``_flush`` again: the leads the first attempt
    landed come back as repeats, each tick is stored once, and ``flushed_through`` moves only
    after the retry returns. Parametrized over whether the failed insert stored its row."""
    monkeypatch.setattr(timestamps, "_now_ms", lambda: _CLOCK_MS)
    base = json.loads((_FIXTURES / "net_flow_sample.json").read_text())
    h = NetFlowHandler()
    lead = h._transform(base)
    follower = h._transform({**base, "net_call_vol": 99})  # the same millisecond
    later = h._transform({**base, "time": base["time"] + 1000})
    h.flushed_through = _BEFORE_THE_OUTAGE
    store = FakeNetFlowDb()
    store.install(monkeypatch)
    marks: list[datetime] = []  # the mark each insert call saw
    outage = _outage()

    async def second_insert_raises(**kwargs):
        marks.append(h.flushed_through)
        second = len(marks) == 2
        if second and not stored_before_the_raise:
            raise outage
        keys = await store.insert(**kwargs)
        if second:
            raise outage
        return keys

    monkeypatch.setattr(db, "bulk_insert_returning_keys", second_insert_raises)

    await h._safe_flush([lead, follower, later])

    ts_at = _NET_FLOW_COLUMNS.index("ts")
    stamp = lead[ts_at]
    assert sorted(
        (ticker, ts, row["net_call_vol"]) for (ticker, ts), row in store.stored.items()
    ) == [
        ("TSLA", stamp, 6),
        ("TSLA", stamp + timedelta(microseconds=1), 99),
        ("TSLA", later[ts_at], 6),
    ]
    assert pauses.seconds == [1.0]  # one wait, then the retry landed
    assert marks == [_BEFORE_THE_OUTAGE] * len(marks)  # no insert call saw it move
    assert h.flushed_through == later[ts_at]
    m = state.handler(h.name)
    # The leads landed in the failed attempt, so write_count never counts them; the follower
    # counts only when the retry is what stored it.
    kept = 0 if stored_before_the_raise else 1
    repeats = 3 if stored_before_the_raise else 2
    assert (m.lost_rows, m.write_attempted, m.write_count) == (0, 3, kept)
    assert (m.same_ms_kept, m.same_ms_repeats, m.same_ms_lost) == (kept, repeats, 0)
    assert (m.held_rows, m.held_since) == (0, None)
    assert [message for message, _ in reports.messages] == [
        "uw-stream flush held: database unavailable"
    ]
    assert reports.errors == []
