"""Tests for NightHoldHandler: rows held overnight, written once an hour at minute 3.

A local ``_Toy`` subclass stands in for the futures handlers. Its ``_flush``
holds at night and writes in the day; its ``_write_rows`` and ``_after_held_write``
are mocks. The clock is ``night_window.now``, monkeypatched per test, starting at
2026-09-10T06:10:00Z (01:10 CDT), so the first slot is 07:03Z.

The last section splits a held write that failed on row data (spec
2026-12-16-uw-stream-flush-bad-row-isolation, D5). There ``_write_rows`` is a ``_Writes``
fake that raises a real ``asyncpg.exceptions.DataError`` for chosen rows, and the two
real futures handlers run with only ``db`` replaced.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import asyncpg.exceptions
import asyncpg.exceptions._base as asyncpg_base
import pytest

import bounded
import db
import handlers.base as base_mod
import night_window
from handlers import night_hold
from handlers.futures_blocks import FuturesBlocksHandler
from handlers.futures_trades import FuturesTradesHandler
from handlers.night_hold import STUCK_WARNING_S, TRANSIENT_RETRY_S, NightHoldHandler
from state import state

_NIGHT_START = datetime(2026, 9, 10, 6, 10, tzinfo=UTC)  # 01:10 CDT


def _at(hour: int, minute: int, second: int = 0) -> datetime:
    return datetime(2026, 9, 10, hour, minute, second, tzinfo=UTC)


def _sum_rows(rows: list[tuple]) -> int:
    return len(rows)


class _Toy(NightHoldHandler):
    """Rows are ``(value,)`` tuples; ``_write_rows`` returns how many it was given."""

    def __init__(self, name: str = "night-toy") -> None:
        super().__init__(name)
        self._write_rows = AsyncMock(side_effect=_sum_rows)
        self._after_held_write = AsyncMock()
        # The connection-retry flag as each ``_flush`` saw it.
        self.flush_retry_flags: list[bool] = []

    def _transform(self, payload: dict) -> tuple | None:
        return (payload["v"],)

    async def _flush(self, rows: list[tuple]) -> int | None:
        self.flush_retry_flags.append(db._connection_retry_only.get())
        if self._holding():
            self._hold(rows)
            return 0
        return await self._write_rows(rows)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[datetime]:
    now = [_NIGHT_START]
    monkeypatch.setattr(night_window, "now", lambda: now[0])
    return now


@pytest.fixture
def reports(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """What the handler sent to Sentry (exceptions, messages), the retry log and
    the ``log.info`` and ``log.error`` lines as ``(message, extra)`` pairs.

    The project logger sets ``propagate=False``, so ``caplog`` never sees it
    (same note as tests/test_option_trades_dedupe.py::info_logs).
    """
    seen = SimpleNamespace(exceptions=[], messages=[], retry_logs=[], info_logs=[], error_logs=[])
    monkeypatch.setattr(
        night_hold.log,
        "info",
        lambda msg, *args, **kw: seen.info_logs.append((msg, kw.get("extra", {}))),
    )
    monkeypatch.setattr(
        night_hold.log,
        "error",
        lambda msg, *args, **kw: seen.error_logs.append((msg, kw.get("extra", {}))),
    )
    monkeypatch.setattr(
        night_hold, "capture_exception", lambda exc, **kw: seen.exceptions.append((exc, kw))
    )
    monkeypatch.setattr(
        night_hold, "capture_message", lambda msg, **kw: seen.messages.append((msg, kw))
    )
    monkeypatch.setattr(
        night_hold,
        "rate_limited_log",
        SimpleNamespace(warning=lambda **kw: seen.retry_logs.append(kw)),
    )
    return seen


@pytest.fixture
def handler(clock: list[datetime], reports: SimpleNamespace):
    state.handlers.clear()
    toy = _Toy()
    yield toy
    state.handlers.clear()


async def _hold_at(h: _Toy, clock: list[datetime], when: datetime, *values: int) -> None:
    clock[0] = when
    await h._flush([(value,) for value in values])


async def _tick(h: _Toy, clock: list[datetime], when: datetime) -> None:
    clock[0] = when
    await h._on_tick()


def _written_logs(reports: SimpleNamespace) -> list[dict]:
    """The ``extra`` of each ``held rows written`` line, oldest first."""
    return [extra for msg, extra in reports.info_logs if msg == "held rows written"]


# ----------------------------------------------------------------------
# The hourly write
# ----------------------------------------------------------------------


async def test_rows_held_at_night_are_not_written_before_the_slot(handler, clock):
    await _hold_at(handler, clock, _NIGHT_START, 1, 2)

    assert handler._held == [(1,), (2,)]
    assert handler._due_at == _at(7, 3)
    handler._write_rows.assert_not_awaited()  # the night flush held them

    await _tick(handler, clock, _at(7, 2, 59))

    handler._write_rows.assert_not_awaited()
    assert handler._held == [(1,), (2,)]


async def test_rows_held_after_the_slot_but_before_its_tick_join_that_write(handler, clock):
    await _hold_at(handler, clock, _NIGHT_START, 1)
    # The consumer flushes, then ticks: a flush just past the slot holds more rows
    # before the tick that writes the first ones. The slot stays 07:03, not 08:03.
    await _hold_at(handler, clock, _at(7, 3, 1), 2)

    assert handler._due_at == _at(7, 3)

    await _tick(handler, clock, _at(7, 3, 1))

    handler._write_rows.assert_awaited_once_with([(1,), (2,)])


async def test_held_rows_written_once_at_the_slot_without_new_rows(handler, clock, reports):
    await _hold_at(handler, clock, _NIGHT_START, 1, 2)

    await _tick(handler, clock, _at(7, 3))

    handler._write_rows.assert_awaited_once_with([(1,), (2,)])
    # A write that landed first try says so: no transient retry held it.
    (written,) = _written_logs(reports)
    assert (written["channel"], written["rows"]) == (handler.name, 2)
    assert written["after_retry"] is False
    handler._after_held_write.assert_awaited_once()
    assert state.handler(handler.name).write_count == 2
    assert handler._held == []
    assert handler._due_at is None

    await _tick(handler, clock, _at(7, 3, 2))
    await _tick(handler, clock, _at(8, 3))

    handler._write_rows.assert_awaited_once()
    handler._after_held_write.assert_awaited_once()


async def test_tick_with_nothing_held_makes_no_call(handler, clock):
    for when in (_at(7, 3), _at(8, 3), _at(10, 0), _at(15, 0)):
        await _tick(handler, clock, when)

    handler._write_rows.assert_not_awaited()
    handler._after_held_write.assert_not_awaited()


async def test_a_pending_slot_with_no_rows_still_runs_after_held_write(handler, clock):
    """A subclass marks a slot pending for state other than rows (a tally). The
    slot calls ``_after_held_write`` and makes no ``_write_rows`` call."""
    handler._mark_pending()
    assert handler._due_at == _at(7, 3)

    await _tick(handler, clock, _at(7, 2, 59))
    handler._after_held_write.assert_not_awaited()

    await _tick(handler, clock, _at(7, 3))

    handler._write_rows.assert_not_awaited()
    handler._after_held_write.assert_awaited_once()
    assert handler._due_at is None


async def test_holding_no_rows_does_not_mark_a_slot_pending(handler):
    handler._hold([])

    assert handler._due_at is None
    assert state.handler(handler.name).held_rows == 0


async def test_a_pending_slot_is_written_by_the_first_day_tick(handler, clock):
    await _hold_at(handler, clock, _at(9, 30), 1)  # 04:30 CDT
    assert handler._due_at == _at(10, 3)

    await _tick(handler, clock, _at(9, 59, 58))  # 04:59:58, still night
    handler._write_rows.assert_not_awaited()

    await _tick(handler, clock, _at(10, 0, 0))  # 05:00 CDT, day

    handler._write_rows.assert_awaited_once_with([(1,)])
    handler._after_held_write.assert_awaited_once()


async def test_rows_held_while_a_write_is_in_flight_are_kept_for_the_next_slot(handler, clock):
    """A flush task (``flush_concurrency`` above 1) can hold rows while the
    consumer's write awaits. They must survive it, and be written at the next slot."""

    async def write_and_hold_more(rows: list[tuple]) -> int:
        handler._hold([(9,)])
        return len(rows)

    handler._write_rows.side_effect = write_and_hold_more
    await _hold_at(handler, clock, _NIGHT_START, 1, 2)

    await _tick(handler, clock, _at(7, 3))

    assert handler._held == [(9,)]
    assert state.handler(handler.name).held_rows == 1
    assert state.handler(handler.name).write_count == 2
    assert handler._due_at == _at(8, 3)

    handler._write_rows.side_effect = _sum_rows
    await _tick(handler, clock, _at(8, 3))

    assert handler._write_rows.await_args.args[0] == [(9,)]
    assert handler._held == []


async def test_the_consumer_loop_drives_the_hourly_write(handler, clock):
    """``run()`` ticks through ``_safe_tick``: the slot writes with no new payload."""
    handler._batch_interval = 0.01
    task = asyncio.create_task(handler.run())
    try:
        await handler.enqueue({"v": 1})
        await _until(lambda: handler._held == [(1,)])
        handler._write_rows.assert_not_awaited()

        clock[0] = _at(7, 3)
        await _until(lambda: handler._write_rows.await_count == 1)

        handler._write_rows.assert_awaited_once_with([(1,)])
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


async def _until(predicate, *, timeout_s: float = 5.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout_s
    while not predicate():
        assert asyncio.get_running_loop().time() < deadline, "condition not reached"
        await asyncio.sleep(0.005)


# ----------------------------------------------------------------------
# Transient failures: keep the rows, retry 60 s later
# ----------------------------------------------------------------------


async def test_transient_failure_keeps_rows_and_retries_after_60s(handler, clock, reports):
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3)
    handler._write_rows.side_effect = ConnectionResetError("neon waking")
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert metrics.lost_rows == 0
    assert reports.exceptions == []
    assert metrics.held_retries == 1
    handler._after_held_write.assert_not_awaited()
    assert handler._retry_at == _at(7, 4)
    assert TRANSIENT_RETRY_S == 60.0
    assert handler._held == [(1,), (2,), (3,)]
    assert metrics.held_rows == 3  # the gauges still show what is held
    assert [(log["scope"], log["kind"]) for log in reports.retry_logs] == [
        (handler.name, "held_write_retry")
    ]
    assert _written_logs(reports) == []  # nothing landed yet

    handler._write_rows.side_effect = _sum_rows
    await _tick(handler, clock, _at(7, 3, 59))
    assert handler._write_rows.await_count == 1  # the retry waits its 60 s

    await _tick(handler, clock, _at(7, 4))

    assert handler._write_rows.await_count == 2
    assert handler._write_rows.await_args.args[0] == [(1,), (2,), (3,)]
    # The write that landed after the transient failure says so.
    (written,) = _written_logs(reports)
    assert (written["channel"], written["rows"]) == (handler.name, 3)
    assert written["after_retry"] is True
    assert handler._retry_at is None
    assert handler._held == []
    assert metrics.write_count == 3
    assert metrics.held_rows == 0
    handler._after_held_write.assert_awaited_once()


async def test_a_day_mode_retry_waits_60s(handler, clock):
    await _hold_at(handler, clock, _at(9, 30), 1)
    handler._write_rows.side_effect = ConnectionResetError("neon waking")

    await _tick(handler, clock, _at(10, 0, 0))  # 05:00 CDT: the first day tick fails
    assert handler._write_rows.await_count == 1
    assert handler._retry_at == _at(10, 1, 0)

    handler._write_rows.side_effect = _sum_rows
    for second in range(2, 60, 2):  # a tick every 2 s, like the consumer loop
        await _tick(handler, clock, _at(10, 0, second))
    assert handler._write_rows.await_count == 1  # an outage is retried once a minute

    await _tick(handler, clock, _at(10, 1, 0))

    assert handler._write_rows.await_count == 2
    assert handler._held == []


async def test_stuck_rows_warn_once_and_rearm_after_success(handler, clock, reports):
    await _hold_at(handler, clock, _NIGHT_START, 1, 2)
    handler._write_rows.side_effect = ConnectionResetError("neon down")

    assert STUCK_WARNING_S == 1800.0
    for minute in range(3, 33):  # 07:03 to 07:32: less than 30 min since due
        await _tick(handler, clock, _at(7, minute))
    assert reports.messages == []

    for minute in range(33, 41):  # 07:33 is 30 min after 07:03
        await _tick(handler, clock, _at(7, minute))

    assert len(reports.messages) == 1
    message, kwargs = reports.messages[0]
    assert message == "uw-stream held rows not written for 30 min"
    assert kwargs["level"] == "warning"
    assert kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "stage": "held_write",
    }
    assert kwargs["context"] == {"held_rows": 2, "first_due_at": _at(7, 3).isoformat()}
    assert reports.exceptions == []

    handler._write_rows.side_effect = _sum_rows
    await _tick(handler, clock, _at(7, 41))
    assert handler._held == []

    # A success re-arms the warning: a second outage warns again, once.
    await _hold_at(handler, clock, _at(7, 50), 3, 4)
    handler._write_rows.side_effect = ConnectionResetError("neon down again")
    for minute in range(3, 41):  # 08:03 to 08:40
        await _tick(handler, clock, _at(8, minute))

    assert len(reports.messages) == 2
    assert reports.messages[1][1]["context"]["first_due_at"] == _at(8, 3).isoformat()


async def test_the_stuck_warning_counts_from_the_first_attempt_when_a_day_tick_is_early(
    handler, clock, reports
):
    """Rows held at 04:30 CDT are due at 05:03, but the 05:00 day tick writes them
    early. The 30 minutes run from that first attempt, not from the slot."""
    await _hold_at(handler, clock, _at(9, 30), 1)
    handler._write_rows.side_effect = ConnectionResetError("neon down")

    await _tick(handler, clock, _at(10, 0))
    assert handler._first_due_at == _at(10, 0)  # the earlier of due (10:03) and now

    for minute in range(1, 30):  # 10:01 to 10:29
        await _tick(handler, clock, _at(10, minute))
    assert reports.messages == []

    await _tick(handler, clock, _at(10, 30))
    assert len(reports.messages) == 1


# ----------------------------------------------------------------------
# Non-transient failures: drop and report, never retry all night
# ----------------------------------------------------------------------


@pytest.mark.parametrize(
    "error",
    [
        ValueError("bad row"),
        RuntimeError("a bug in _write_rows"),
        asyncpg.exceptions.UndefinedTableError("relation does not exist"),
    ],
    ids=["value_error", "runtime_error", "server_error"],
)
async def test_non_transient_failure_drops_rows_into_lost_rows(handler, clock, reports, error):
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3)
    handler._write_rows.side_effect = error
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert metrics.lost_rows == 3
    assert metrics.held_retries == 0
    assert metrics.write_count == 0
    assert len(reports.exceptions) == 1
    exc, kwargs = reports.exceptions[0]
    assert exc is error
    assert kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "stage": "held_write",
    }
    assert handler._held == []
    assert (metrics.held_rows, metrics.held_since) == (0, None)
    handler._after_held_write.assert_awaited_once()
    assert (handler._due_at, handler._retry_at, handler._first_due_at) == (None, None, None)
    assert handler._stuck_warned is False


async def test_a_non_db_exception_counts_as_non_transient(handler, clock, reports):
    await _hold_at(handler, clock, _NIGHT_START, 1, 2)
    handler._write_rows.side_effect = TypeError("row has the wrong shape")
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert metrics.lost_rows == 2
    assert metrics.held_retries == 0
    assert len(reports.exceptions) == 1
    assert reports.exceptions[0][1]["tags"]["stage"] == "held_write"
    assert handler._held == []
    assert handler._retry_at is None
    handler._after_held_write.assert_awaited_once()

    # The handler keeps working: later rows are held and written at the next slot.
    handler._write_rows.side_effect = _sum_rows
    await _hold_at(handler, clock, _at(7, 30), 4)
    await _tick(handler, clock, _at(8, 3))

    assert handler._write_rows.await_count == 2
    assert handler._write_rows.await_args.args[0] == [(4,)]
    assert metrics.write_count == 1


@pytest.mark.parametrize(
    ("error", "transient_by_class"),
    [
        # What asyncpg 0.32 raises for a value the codec cannot encode: a
        # PostgresError (SQLSTATE 22000), neither an InterfaceError nor a
        # ValueError, so it is not in _TRANSIENT_DB_EXC and is_transient_db_error
        # calls it non-transient on its own.
        (asyncpg.exceptions.DataError("bad value"), False),
        # asyncpg 0.32 never raises this one. It is an InterfaceError, so
        # is_transient_db_error calls it transient, and a ValueError, which
        # _is_transient_write_error checks first. The case is what keeps that check
        # tested: nothing asyncpg raises today needs it.
        (asyncpg_base.DataError("bad value"), True),
    ],
    ids=["exceptions.DataError", "_base.DataError"],
)
async def test_an_asyncpg_data_error_is_not_retried(
    handler, clock, reports, error, transient_by_class
):
    # Retrying it every minute all night could not succeed.
    assert db.is_transient_db_error(error) is transient_by_class
    # One row: a held write of more than one row now splits on a row-data error (the
    # Phase 2 tests at the end of this file cover that path).
    await _hold_at(handler, clock, _NIGHT_START, 1)
    handler._write_rows.side_effect = error
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert metrics.lost_rows == 1
    assert metrics.held_retries == 0
    assert handler._retry_at is None
    assert len(reports.exceptions) == 1
    assert handler._held == []


# ----------------------------------------------------------------------
# Shutdown
# ----------------------------------------------------------------------


async def test_drain_writes_held_rows_with_connection_retry(handler, clock):
    seen_flags: list[bool] = []

    async def write(rows: list[tuple]) -> int:
        seen_flags.append(db._connection_retry_only.get())
        return len(rows)

    handler._write_rows.side_effect = write
    await _hold_at(handler, clock, _NIGHT_START, 1, 2)
    handler._stopped.set()  # no consumer is running in this test

    flushed = await handler.drain(deadline_s=5.0)

    assert flushed == 0
    assert seen_flags == [True]
    handler._write_rows.assert_awaited_once_with([(1,), (2,)])
    handler._after_held_write.assert_awaited_once()
    assert state.handler(handler.name).write_count == 2
    assert db._connection_retry_only.get() is False


async def test_drain_at_night_writes_the_rows_the_final_flush_held(handler, clock):
    await _hold_at(handler, clock, _NIGHT_START, 1)
    handler.queue.put_nowait({"v": 2})
    handler.queue.put_nowait({"v": 3})
    handler._stopped.set()

    flushed = await handler.drain(deadline_s=5.0)

    assert flushed == 2  # the rows the final flush took
    handler._write_rows.assert_awaited_once_with([(1,), (2,), (3,)])
    handler._after_held_write.assert_awaited_once()
    assert handler._held == []
    # The connection-only retry wraps the held write alone: the base's final
    # flush (the second ``_flush``; the first was the hold above) ran without it.
    assert handler.flush_retry_flags == [False, False]


async def test_drain_in_day_mode_with_nothing_held_still_runs_after_held_write(handler, clock):
    clock[0] = _at(15, 0)  # 10:00 CDT
    handler.queue.put_nowait({"v": 1})
    handler._stopped.set()

    await handler.drain(deadline_s=5.0)

    handler._write_rows.assert_awaited_once_with([(1,)])  # the final flush wrote it
    handler._after_held_write.assert_awaited_once()
    assert handler.flush_retry_flags == [False]


async def test_drain_write_failure_counts_rows_lost(handler, clock, reports):
    await _hold_at(handler, clock, _NIGHT_START, 1, 2)
    handler._write_rows.side_effect = ConnectionResetError("neon down")
    handler._stopped.set()
    metrics = state.handler(handler.name)

    await handler.drain(deadline_s=5.0)

    assert metrics.lost_rows == 2
    assert metrics.held_retries == 0  # final: a connection error is not held for a retry
    assert handler._retry_at is None
    assert len(reports.exceptions) == 1
    assert reports.exceptions[0][1]["tags"]["stage"] == "held_write"
    assert handler._held == []
    handler._write_rows.assert_awaited_once()
    handler._after_held_write.assert_awaited_once()


@pytest.mark.parametrize("unwind", ["cancelled", "interface_error"])
async def test_drain_deadline_during_the_held_write_counts_rows_once(
    handler, clock, reports, monkeypatch, unwind
):
    """The deadline event reports the held rows (``held_rows`` and ``lost_rows``).
    The write it cancels adds nothing to ``state`` ``lost_rows``, even when asyncpg
    turns the cancel into an ``InterfaceError`` while unwinding."""
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(base_mod, "capture_message", lambda msg, **kw: messages.append((msg, kw)))

    async def stuck_write(rows: list[tuple]) -> int:
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            if unwind == "interface_error":
                raise asyncpg_base.InterfaceError("connection is closed") from None
            raise
        return len(rows)

    handler._write_rows.side_effect = stuck_write
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3)
    handler._stopped.set()

    flushed = await handler.drain(deadline_s=0.2)

    assert flushed == 0
    assert len(messages) == 1
    # The base names the drain stage in the event's tags: the held write, not
    # the base's idle / consumer_busy / final_flush.
    assert messages[0][1]["tags"]["stage"] == "held_write"
    context = messages[0][1]["context"]
    assert context["held_rows"] == 3
    assert context["in_memory_batch"] == 0
    assert context["queue_remaining"] == 0
    assert context["lost_rows"] == 3

    await asyncio.wait(set(bounded._unwinding), timeout=5.0)  # the cancelled write unwinds

    assert state.handler(handler.name).lost_rows == 0
    assert reports.exceptions == []
    assert handler._held == [(1,), (2,), (3,)]  # nothing was dropped or counted


# ----------------------------------------------------------------------
# Gauges, the held count and the subclass hooks
# ----------------------------------------------------------------------


async def test_held_gauges_track_hold_and_write(handler, clock):
    metrics = state.handler(handler.name)
    assert (metrics.held_rows, metrics.held_since, metrics.held_retries) == (0, None, 0)

    await _hold_at(handler, clock, _NIGHT_START, 1, 2)

    assert metrics.held_rows == 2
    assert metrics.held_since == _NIGHT_START.isoformat()
    assert handler._held_row_count() == 2

    await _hold_at(handler, clock, _at(6, 40), 3)

    assert metrics.held_rows == 3
    assert metrics.held_since == _NIGHT_START.isoformat()  # the oldest held row's time
    assert handler._held_row_count() == 3

    await _tick(handler, clock, _at(7, 3))

    assert metrics.held_rows == 0
    assert metrics.held_since is None
    assert handler._held_row_count() == 0


async def test_the_subclass_hooks_default_to_not_implemented_and_a_no_op(clock):
    class _Bare(NightHoldHandler):
        def _transform(self, payload: dict) -> tuple | None:
            return None

        async def _flush(self, rows: list[tuple]) -> int | None:
            return None

    state.handlers.clear()
    bare = _Bare("night-bare")

    with pytest.raises(NotImplementedError):
        await bare._write_rows([(1,)])
    assert await bare._after_held_write() is None
    state.handlers.clear()


# ----------------------------------------------------------------------
# A held write that failed on row data is split (spec
# 2026-12-16-uw-stream-flush-bad-row-isolation, D5)
# ----------------------------------------------------------------------


class _Writes:
    """A fake ``_write_rows`` over ``(value,)`` rows that records what it was given.

    A call that holds a value in ``bad`` raises a fresh ``asyncpg.exceptions.DataError``
    (SQLSTATE 22000, a row-data error), recorded in ``raised`` with the call's values;
    any other call adds its values to ``written`` and returns how many. ``on_call`` runs
    first on every call and may hold rows, move a clock, raise or set ``_stopping``.
    """

    def __init__(
        self,
        bad: set[int] | None = None,
        on_call: Callable[[list[int]], Awaitable[None]] | None = None,
    ) -> None:
        self.bad = bad or set()
        self.on_call = on_call
        self.calls: list[list[int]] = []
        self.written: list[int] = []
        self.raised: list[tuple[list[int], BaseException]] = []

    async def __call__(self, rows: list[tuple]) -> int:
        values = [row[0] for row in rows]
        self.calls.append(values)
        if self.on_call is not None:
            await self.on_call(values)
        bad = sorted(self.bad.intersection(values))
        if bad:
            exc = asyncpg.exceptions.DataError(f"invalid input in rows {bad}")
            self.raised.append((values, exc))
            raise exc
        self.written.extend(values)
        return len(rows)

    def raised_for(self, values: list[int]) -> BaseException:
        """The error the one call with exactly these values raised."""
        (exc,) = [exc for call_values, exc in self.raised if call_values == values]
        return exc


@pytest.fixture
def mono(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """One monotonic clock for ``handlers.base`` and ``handlers.night_hold``, at ``mono.t``
    until a test moves it.

    The split's time limit and the cooldown read the first, the held write's own timing
    the second. Only each module's ``time`` name is replaced, so asyncio's clock is
    untouched.
    """
    now = SimpleNamespace(t=1_000.0)
    fake = SimpleNamespace(monotonic=lambda: now.t)
    monkeypatch.setattr(base_mod, "time", fake)
    monkeypatch.setattr(night_hold, "time", fake)
    return now


@pytest.fixture
def fresh_state():
    """A clean handlers map for a test that builds a real futures handler."""
    state.handlers.clear()
    yield
    state.handlers.clear()


def _held_tags(h: NightHoldHandler) -> dict[str, str]:
    return {"component": "handler", "channel": h.name, "stage": "held_write"}


def _holds_99_while_the_first_call_awaits(
    h: NightHoldHandler,
) -> Callable[[list[int]], Awaitable[None]]:
    """An ``on_call`` that holds ``(99,)`` during the held write's first call, as a flush
    task can while the consumer's write awaits. That row must survive whatever comes of
    the write."""
    done = False

    async def on_call(_values: list[int]) -> None:
        nonlocal done
        if not done:
            done = True
            h._hold([(99,)])

    return on_call


def _held_split_report(
    reports: SimpleNamespace, h: NightHoldHandler, *, cooldown: bool = False
) -> tuple[BaseException, dict]:
    """The one capture and the one error line of a held split that lost rows (D5).

    Both carry the same context; returns the captured exception and that context.
    ``cooldown`` says the split started the cooldown: only then does the context hold
    ``cooldown_s``.
    """
    assert len(reports.exceptions) == 1
    assert reports.messages == []
    exc, kwargs = reports.exceptions[0]
    assert kwargs["tags"] == _held_tags(h)
    context = kwargs["context"]
    keys = {"held_rows", "lost_rows", "split_calls", "stop_reason", "sample", "final"}
    assert set(context) == keys | ({"cooldown_s"} if cooldown else set())
    assert context["final"] is False
    if cooldown:
        assert context["cooldown_s"] == base_mod.SPLIT_COOLDOWN_S == 60.0
    assert reports.error_logs == [
        ("held write failed; rows dropped", {"channel": h.name, **context, "err": str(exc)})
    ]
    return exc, context


# D5's order: cancel, row data, transient, anything else.


async def test_a_cancel_comes_before_the_split(handler, clock, reports):
    """D5's first check: a write whose task is being cancelled re-raises what it raised,
    even a row-data error, with no split and nothing counted."""
    entered = asyncio.Event()

    async def stuck_write(rows: list[tuple]) -> int:
        entered.set()
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            raise asyncpg.exceptions.DataError("unwinding a cancelled query") from None
        return len(rows)

    handler._write_rows.side_effect = stuck_write
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3)
    clock[0] = _at(7, 3)
    task = asyncio.create_task(handler._on_tick())
    try:
        await asyncio.wait_for(entered.wait(), timeout=2.0)
    finally:
        task.cancel()

    with pytest.raises(asyncpg.exceptions.DataError):
        await task

    handler._write_rows.assert_awaited_once()
    metrics = state.handler(handler.name)
    assert (metrics.write_count, metrics.lost_rows, metrics.held_retries) == (0, 0, 0)
    assert reports.exceptions == []
    assert handler._held == [(1,), (2,), (3,)]
    handler._after_held_write.assert_not_awaited()


async def test_a_row_data_error_on_a_held_write_splits_it(handler, clock, reports):
    """D5's second check: the held rows are written again in halves, in order, and only
    the row that still fails is dropped and reported."""
    writes = _Writes(bad={2})
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert writes.calls == [[1, 2, 3, 4], [1, 2], [1], [2], [3, 4]]
    assert writes.written == [1, 3, 4]
    assert (metrics.write_count, metrics.lost_rows, metrics.held_retries) == (3, 1, 0)
    exc, context = _held_split_report(reports, handler)
    assert exc is writes.raised_for([2])
    assert context == {
        "held_rows": 4,
        "lost_rows": 1,
        "split_calls": 4,
        "stop_reason": "done",
        "sample": "(2,)",
        "final": False,
    }
    assert _written_logs(reports) == []
    assert handler._held == []
    assert (metrics.held_rows, metrics.held_since) == (0, None)
    handler._after_held_write.assert_awaited_once()
    assert (handler._due_at, handler._retry_at, handler._first_due_at) == (None, None, None)


async def test_the_held_split_runs_outside_the_except_block(handler, clock, reports):
    """An error raised inside an ``except`` carries the handled error as
    ``__context__``, and Sentry walks it: no sub-call's error may carry the first
    write's."""
    writes = _Writes(bad={2})
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)

    await _tick(handler, clock, _at(7, 3))

    assert [values for values, _ in writes.raised] == [[1, 2, 3, 4], [1, 2], [2]]
    assert [exc.__context__ for _, exc in writes.raised[1:]] == [None, None]
    exc, _ = _held_split_report(reports, handler)
    assert exc.__context__ is not writes.raised_for([1, 2, 3, 4])


@pytest.mark.parametrize(
    "error",
    [ConnectionResetError("neon waking"), TimeoutError("command_timeout")],
    ids=["ConnectionResetError", "TimeoutError"],
)
async def test_a_transient_error_on_a_held_write_is_retried_without_a_split(
    handler, clock, reports, error
):
    """D5's third check: a transient error is not row data, so the rows stay held for
    the retry after one call."""
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    handler._write_rows.side_effect = error

    await _tick(handler, clock, _at(7, 3))

    handler._write_rows.assert_awaited_once()
    assert handler._held == [(1,), (2,), (3,), (4,)]
    assert state.handler(handler.name).held_retries == 1
    assert handler._retry_at == _at(7, 4)
    assert reports.exceptions == []


@pytest.mark.parametrize(
    "error",
    [
        asyncpg.exceptions.UndefinedTableError("relation does not exist"),
        asyncpg.exceptions.QueryCanceledError("canceling statement due to statement timeout"),
        asyncpg.exceptions.DeadlockDetectedError("deadlock detected"),
        ValueError("bad row"),
        RuntimeError("a bug in _write_rows"),
    ],
    ids=["UndefinedTable-42P01", "QueryCanceled-57014", "Deadlock-40P01", "ValueError", "bug"],
)
async def test_any_other_error_on_a_held_write_drops_it_without_a_split(
    handler, clock, reports, error
):
    """D5's last check: an error that is neither row data nor transient drops the held
    rows whole, with today's report, after one call."""
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    handler._write_rows.side_effect = error

    await _tick(handler, clock, _at(7, 3))

    handler._write_rows.assert_awaited_once()
    assert state.handler(handler.name).lost_rows == 4
    assert reports.exceptions == [
        (error, {"tags": _held_tags(handler), "context": {"held_rows": 4, "final": False}})
    ]
    assert handler._held == []
    handler._after_held_write.assert_awaited_once()


async def test_the_final_held_write_never_splits(handler, clock, reports):
    """At shutdown (``final``) a row-data error drops the held rows, as today: a split
    there could push the drain past its deadline (D5)."""
    writes = _Writes(bad={2})
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    handler._stopped.set()  # no consumer is running in this test

    await handler.drain(deadline_s=5.0)

    assert writes.calls == [[1, 2, 3, 4]]
    metrics = state.handler(handler.name)
    assert (metrics.write_count, metrics.lost_rows) == (0, 4)
    assert reports.exceptions == [
        (
            writes.raised_for([1, 2, 3, 4]),
            {"tags": _held_tags(handler), "context": {"held_rows": 4, "final": True}},
        )
    ]
    assert handler._held == []
    handler._after_held_write.assert_awaited_once()


async def test_the_final_flag_alone_refuses_the_split(handler, clock, reports):
    """The drain sets ``_stopping`` before its final write, which refuses a split by
    itself. ``final`` refuses it on its own too: a final write made with ``_stopping``
    still False drops the rows whole."""
    writes = _Writes(bad={2})
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    assert handler._stopping is False

    await handler._write_held(final=True)

    assert writes.calls == [[1, 2, 3, 4]]
    assert state.handler(handler.name).lost_rows == 4
    assert reports.exceptions == [
        (
            writes.raised_for([1, 2, 3, 4]),
            {"tags": _held_tags(handler), "context": {"held_rows": 4, "final": True}},
        )
    ]


async def test_a_one_row_held_write_takes_todays_path(handler, clock, reports):
    """A split needs more than one row (D4's rule, kept for the night): one bad held row
    is dropped with today's report, after one call."""
    writes = _Writes(bad={1})
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1)

    await _tick(handler, clock, _at(7, 3))

    assert writes.calls == [[1]]
    assert state.handler(handler.name).lost_rows == 1
    assert reports.exceptions == [
        (
            writes.raised_for([1]),
            {"tags": _held_tags(handler), "context": {"held_rows": 1, "final": False}},
        )
    ]
    handler._after_held_write.assert_awaited_once()


async def test_a_held_write_that_fails_once_shutdown_has_begun_takes_todays_path(
    handler, clock, reports
):
    """No split once shutdown has begun (D4's rule, kept for the night): ``_take_backlog``
    can set ``_stopping`` just before ``run`` ticks a held write that is not the final
    one. A row-data error there drops the rows whole, with today's report, and starts no
    cooldown. A split already running when shutdown begins stops at its next call
    instead (``test_a_split_stopped_by_shutdown_drops_the_rest``)."""
    writes = _Writes(bad={2})
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    handler._stopping = True

    await _tick(handler, clock, _at(7, 3))

    assert writes.calls == [[1, 2, 3, 4]]
    metrics = state.handler(handler.name)
    assert (metrics.write_count, metrics.lost_rows, metrics.held_retries) == (0, 4, 0)
    first = writes.raised_for([1, 2, 3, 4])
    assert reports.exceptions == [
        (first, {"tags": _held_tags(handler), "context": {"held_rows": 4, "final": False}})
    ]
    assert reports.error_logs == [
        (
            "held write failed; rows dropped",
            {"channel": handler.name, "rows": 4, "final": False, "err": str(first)},
        )
    ]
    assert handler._split_cooldown_until is None
    assert handler._held == []
    handler._after_held_write.assert_awaited_once()


# D5's stop-reason table. Each test holds (99,) while the first call awaits: the rows a
# flush task held meanwhile survive every outcome, behind any rows the split kept.


async def test_a_split_stopped_by_a_transient_error_keeps_the_rest_held_for_the_retry(
    handler, clock, reports
):
    """The rows the split did not reach stay held, ahead of the rows held while it ran,
    and are retried 60 s later; ``_after_held_write`` waits for that retry. The row it
    dropped is reported with its own error, not the transient one."""
    hold_99 = _holds_99_while_the_first_call_awaits(handler)

    async def on_call(values: list[int]) -> None:
        await hold_99(values)
        if values == [3, 4]:
            raise ConnectionResetError("neon went away")

    writes = _Writes(bad={1}, on_call=on_call)
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert writes.calls == [[1, 2, 3, 4], [1, 2], [1], [2], [3, 4]]
    assert handler._held == [(3,), (4,), (99,)]
    assert (metrics.held_rows, metrics.held_since) == (3, _NIGHT_START.isoformat())
    assert (metrics.write_count, metrics.lost_rows, metrics.held_retries) == (1, 1, 1)
    assert handler._retry_at == _at(7, 4)
    handler._after_held_write.assert_not_awaited()
    (retry_log,) = reports.retry_logs
    assert (retry_log["extra"]["rows"], retry_log["extra"]["err"]) == (2, "neon went away")
    exc, context = _held_split_report(reports, handler)
    assert exc is writes.raised_for([1])
    assert context == {
        "held_rows": 4,
        "lost_rows": 1,
        "split_calls": 4,
        "stop_reason": "error",
        "sample": "(1,)",
        "final": False,
    }
    assert _written_logs(reports) == []

    writes.on_call = None
    await _tick(handler, clock, _at(7, 4))

    assert writes.calls[5:] == [[3, 4, 99]]
    assert handler._held == []
    assert (metrics.write_count, metrics.lost_rows, metrics.held_rows) == (4, 1, 0)
    handler._after_held_write.assert_awaited_once()
    (written,) = _written_logs(reports)
    assert (written["rows"], written["after_retry"]) == (3, True)
    assert "split_calls" not in written  # the retry wrote at once: no split ran


async def test_a_transient_stop_with_nothing_dropped_sends_no_capture(handler, clock, reports):
    """Rule 3's other case: nothing was lost, so the retry's warning is the only report."""

    async def on_call(values: list[int]) -> None:
        if values == [3, 4]:
            raise ConnectionResetError("neon went away")

    writes = _Writes(bad={3}, on_call=on_call)
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert writes.calls == [[1, 2, 3, 4], [1, 2], [3, 4]]
    assert handler._held == [(3,), (4,)]
    assert (metrics.write_count, metrics.lost_rows, metrics.held_retries) == (2, 0, 1)
    assert metrics.held_rows == 2
    assert reports.exceptions == []
    assert reports.error_logs == []
    (retry_log,) = reports.retry_logs
    assert retry_log["extra"]["rows"] == 2
    handler._after_held_write.assert_not_awaited()


async def test_a_split_stopped_by_the_budget_drops_the_rest(handler, clock, reports):
    writes = _Writes(bad=set(range(1, 101)), on_call=_holds_99_while_the_first_call_awaits(handler))
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, *range(1, 101))
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert len(writes.calls) == 1 + base_mod.SPLIT_CALL_BUDGET
    assert (metrics.write_count, metrics.lost_rows, metrics.held_retries) == (0, 100, 0)
    exc, context = _held_split_report(reports, handler, cooldown=True)
    assert exc is writes.raised[-1][1]  # the last row-data error before the budget ran out
    assert context == {
        "held_rows": 100,
        "lost_rows": 100,
        "split_calls": base_mod.SPLIT_CALL_BUDGET,
        "stop_reason": "budget",
        "sample": "(1,)",
        "final": False,
        "cooldown_s": 60.0,
    }
    assert handler._held == [(99,)]
    assert handler._due_at == _at(8, 3)  # the row held meanwhile waits for the next slot
    handler._after_held_write.assert_awaited_once()


async def test_a_split_stopped_by_the_time_limit_drops_the_rest(handler, clock, reports, mono):
    hold_99 = _holds_99_while_the_first_call_awaits(handler)

    async def on_call(values: list[int]) -> None:
        await hold_99(values)
        mono.t += 10.0  # Neon is slow: every call takes 10 s

    writes = _Writes(bad={1, 2, 3, 4}, on_call=on_call)
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    # Three sub-calls take the split's 30 s; rows 3 and 4 are never reached.
    assert writes.calls == [[1, 2, 3, 4], [1, 2], [1], [2]]
    assert (metrics.write_count, metrics.lost_rows) == (0, 4)
    exc, context = _held_split_report(reports, handler, cooldown=True)
    assert exc is writes.raised_for([2])  # the last row-data error before the time ran out
    assert context == {
        "held_rows": 4,
        "lost_rows": 4,
        "split_calls": 3,
        "stop_reason": "time",
        "sample": "(1,)",
        "final": False,
        "cooldown_s": 60.0,
    }
    assert handler._held == [(99,)]
    handler._after_held_write.assert_awaited_once()


@pytest.mark.parametrize(
    "error",
    [
        asyncpg.exceptions.UndefinedTableError("relation does not exist"),
        asyncpg.exceptions.QueryCanceledError("canceling statement due to statement timeout"),
    ],
    ids=["UndefinedTable-42P01", "QueryCanceled-57014"],
)
async def test_a_split_stopped_by_an_error_that_is_not_transient_drops_the_rest(
    handler, clock, reports, error
):
    """An error that is neither transient nor row data drops what the split had not
    reached, as today's last check does, and starts no cooldown."""
    hold_99 = _holds_99_while_the_first_call_awaits(handler)

    async def on_call(values: list[int]) -> None:
        await hold_99(values)
        if values == [3, 4]:
            raise error

    writes = _Writes(bad={1}, on_call=on_call)
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert writes.calls == [[1, 2, 3, 4], [1, 2], [1], [2], [3, 4]]
    assert (metrics.write_count, metrics.lost_rows, metrics.held_retries) == (1, 3, 0)
    exc, context = _held_split_report(reports, handler)
    assert exc is error
    assert context == {
        "held_rows": 4,
        "lost_rows": 3,
        "split_calls": 4,
        "stop_reason": "error",
        "sample": "(1,)",
        "final": False,
    }
    assert handler._held == [(99,)]
    assert handler._retry_at is None
    handler._after_held_write.assert_awaited_once()


async def test_a_split_stopped_by_shutdown_drops_the_rest(handler, clock, reports):
    """SIGTERM lands mid-split: it stops at the next sub-call. Nothing was dropped and no
    error stopped it, so the report carries the first call's error and the first row
    left unresolved."""
    hold_99 = _holds_99_while_the_first_call_awaits(handler)

    async def on_call(values: list[int]) -> None:
        await hold_99(values)
        if values == [1, 2]:
            handler._stopping = True

    writes = _Writes(bad={1}, on_call=on_call)
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert writes.calls == [[1, 2, 3, 4], [1, 2]]
    assert (metrics.write_count, metrics.lost_rows) == (0, 4)
    exc, context = _held_split_report(reports, handler)
    assert exc is writes.raised_for([1, 2, 3, 4])
    assert context == {
        "held_rows": 4,
        "lost_rows": 4,
        "split_calls": 1,
        "stop_reason": "shutdown",
        "sample": "(1,)",
        "final": False,
    }
    assert handler._held == [(99,)]
    handler._after_held_write.assert_awaited_once()


async def test_a_held_split_that_writes_every_row_reports_no_loss(handler, clock, reports, mono):
    """The first write fails for the rows as a whole (54000, say), its halves don't:
    nothing is lost or captured, and today's info line gains ``split_calls``."""
    hold_99 = _holds_99_while_the_first_call_awaits(handler)

    async def on_call(values: list[int]) -> None:
        await hold_99(values)
        mono.t += 0.25
        if len(values) == 4:
            raise asyncpg.exceptions.ProgramLimitExceededError("index row size exceeds maximum")

    writes = _Writes(on_call=on_call)
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert writes.calls == [[1, 2, 3, 4], [1, 2], [3, 4]]
    assert (metrics.write_count, metrics.lost_rows) == (4, 0)
    assert reports.exceptions == []
    assert reports.error_logs == []
    assert _written_logs(reports) == [
        {
            "channel": handler.name,
            "rows": 4,
            "seconds": 0.75,  # the first call and the split
            "after_retry": False,
            "split_calls": 2,
        }
    ]
    assert handler._held == [(99,)]
    assert handler._due_at == _at(8, 3)
    handler._after_held_write.assert_awaited_once()


async def test_a_cancel_mid_split_reraises_and_counts_nothing(handler, clock, reports):
    """D3's cancel rule on the night path: the rows stay held, nothing is lost or
    reported, and what the left half wrote is missing from ``write_count``."""
    entered = asyncio.Event()

    async def block_the_right_half(values: list[int]) -> None:
        if values == [3, 4]:
            entered.set()
            await asyncio.sleep(10)

    writes = _Writes(bad={4}, on_call=block_the_right_half)
    handler._write_rows = writes
    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    clock[0] = _at(7, 3)
    task = asyncio.create_task(handler._on_tick())
    try:
        await asyncio.wait_for(entered.wait(), timeout=2.0)
    finally:
        task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task

    assert writes.written == [1, 2]
    metrics = state.handler(handler.name)
    assert (metrics.write_count, metrics.lost_rows, metrics.held_retries) == (0, 0, 0)
    assert reports.exceptions == []
    assert handler._held == [(1,), (2,), (3,), (4,)]
    handler._after_held_write.assert_not_awaited()


# The cooldown is the handler's, shared with _safe_flush (D3).


async def test_a_night_split_that_starts_the_cooldown_turns_splitting_off_for_60_seconds(
    handler, clock, reports, mono, monkeypatch
):
    """A night split that drops every row starts the cooldown: for 60 s neither the next
    night write nor a day ``_safe_flush`` splits. A split after that runs again."""
    flush_captures: list[tuple[BaseException, dict]] = []
    monkeypatch.setattr(
        "sentry_setup.capture_exception", lambda exc, **kw: flush_captures.append((exc, kw))
    )
    handler.isolate_bad_rows = True  # so a day _safe_flush may split as well
    writes = _Writes(bad={1, 2, 3, 4, 5, 6, 7, 8})
    handler._write_rows = writes

    await _hold_at(handler, clock, _NIGHT_START, 1, 2, 3, 4)
    await _tick(handler, clock, _at(7, 3))
    assert len(writes.calls) == 7  # the first call and six sub-calls: every row dropped
    _held_split_report(reports, handler, cooldown=True)

    mono.t += 59.0
    reports.exceptions.clear()
    await _hold_at(handler, clock, _at(7, 30), 5, 10)
    await _tick(handler, clock, _at(8, 3))
    assert writes.calls[7:] == [[5, 10]]  # dropped whole, as today
    assert reports.exceptions[-1][1]["context"] == {"held_rows": 2, "final": False}

    clock[0] = _at(15, 0)  # 10:00 CDT: _Toy's _flush writes
    await handler._safe_flush([(6,), (11,)])
    assert writes.calls[8:] == [[6, 11]]
    assert flush_captures[-1][1]["context"] == {"batch_size": 2, "failures_not_sent": 0}

    mono.t += 1.0  # 60 s after the split ended: both split again
    await handler._safe_flush([(7,), (12,)])
    assert writes.calls[9:] == [[7, 12], [7], [12]]
    await _hold_at(handler, clock, _at(8, 30), 8, 13)
    await _tick(handler, clock, _at(9, 3))
    assert writes.calls[12:] == [[8, 13], [8], [13]]


async def test_a_safe_flush_split_that_starts_the_cooldown_turns_the_night_split_off(
    handler, clock, reports, mono, monkeypatch
):
    monkeypatch.setattr("sentry_setup.capture_exception", lambda exc, **kw: None)
    handler.isolate_bad_rows = True
    writes = _Writes(bad={1, 2, 5})
    handler._write_rows = writes

    clock[0] = _at(15, 0)  # 10:00 CDT: _Toy's _flush writes
    await handler._safe_flush([(1,), (2,)])
    assert writes.calls == [[1, 2], [1], [2]]  # every row dropped: the cooldown starts

    await _hold_at(handler, clock, _NIGHT_START, 5, 6)
    mono.t += 59.0
    await _tick(handler, clock, _at(7, 3))
    assert writes.calls[3:] == [[5, 6]]  # no night split inside the 60 s

    mono.t += 1.0
    await _hold_at(handler, clock, _at(7, 30), 5, 6)
    await _tick(handler, clock, _at(8, 3))
    assert writes.calls[4:] == [[5, 6], [5], [6]]


# The two real users, with only ``db`` replaced.


async def test_a_futures_trades_held_write_splits_though_it_has_not_opted_in(
    clock, reports, fresh_state, monkeypatch
):
    """The night split doesn't read ``isolate_bad_rows`` (D5). FuturesTradesHandler keeps
    it False because its ``_flush`` takes prints, but its ``_write_rows``, one DO NOTHING
    insert of completed bars, is safe to call again on a subset, in order."""
    h = FuturesTradesHandler()
    assert h.isolate_bad_rows is False
    calls: list[list[int]] = []

    async def insert(*, table, columns, rows, conflict_cols):
        calls.append([row[0] for row in rows])
        if (3,) in rows:
            raise asyncpg.exceptions.NumericValueOutOfRangeError("numeric field overflow")
        return len(rows)

    monkeypatch.setattr(db, "bulk_insert_ignore_conflict", insert)
    h._hold([(value,) for value in range(1, 7)])

    await _tick(h, clock, _at(7, 3))

    assert calls == [[1, 2, 3, 4, 5, 6], [1, 2, 3], [1], [2, 3], [2], [3], [4, 5, 6]]
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (5, 1)
    exc, context = _held_split_report(reports, h)
    assert isinstance(exc, asyncpg.exceptions.NumericValueOutOfRangeError)
    assert (context["lost_rows"], context["sample"]) == (1, "(3,)")
    assert h._held == []


async def test_a_futures_blocks_held_write_loses_only_its_bad_row(
    clock, reports, fresh_state, monkeypatch
):
    """One block among twenty that the upsert rejects: the other nineteen are written in
    arrival order (the reported-at tie rule relies on it), the bad one is dropped, and
    one capture says so."""
    h = FuturesBlocksHandler()
    bad_row = (12, "block 12, a corrupt value")
    rows = [bad_row if value == 12 else (value, f"block {value}") for value in range(1, 21)]
    written: list[tuple] = []
    raised: list[BaseException] = []

    async def upsert(*, table, columns, rows, conflict_cols, version_col, touch_col):
        if bad_row in rows:
            raised.append(asyncpg.exceptions.NumericValueOutOfRangeError("numeric field overflow"))
            raise raised[-1]
        written.extend(rows)
        return len(rows)

    monkeypatch.setattr(db, "bulk_upsert_if_newer", upsert)
    h._hold(rows)

    await _tick(h, clock, _at(7, 3))

    assert written == [row for row in rows if row != bad_row]
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows, metrics.held_rows) == (19, 1, 0)
    exc, context = _held_split_report(reports, h)
    assert exc is raised[-1]  # the bad row's own error
    assert context == {
        "held_rows": 20,
        "lost_rows": 1,
        "split_calls": 8,
        "stop_reason": "done",
        "sample": str(bad_row),
        "final": False,
    }
    assert h._held == []
