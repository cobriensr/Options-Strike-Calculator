"""Tests for NightHoldHandler: rows held overnight, written once an hour at minute 3.

A local ``_Toy`` subclass stands in for the futures handlers. Its ``_flush``
holds at night and writes in the day; its ``_write_rows`` and ``_after_held_write``
are mocks. The clock is ``night_window.now``, monkeypatched per test, starting at
2026-09-10T06:10:00Z (01:10 CDT), so the first slot is 07:03Z.
"""

from __future__ import annotations

import asyncio
import contextlib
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
    the ``log.info`` lines as ``(message, extra)`` pairs.

    The project logger sets ``propagate=False``, so ``caplog`` never sees it
    (same note as tests/test_option_trades_dedupe.py::info_logs).
    """
    seen = SimpleNamespace(exceptions=[], messages=[], retry_logs=[], info_logs=[])
    monkeypatch.setattr(
        night_hold.log,
        "info",
        lambda msg, *args, **kw: seen.info_logs.append((msg, kw.get("extra", {}))),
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
    await _hold_at(handler, clock, _NIGHT_START, 1, 2)
    handler._write_rows.side_effect = error
    metrics = state.handler(handler.name)

    await _tick(handler, clock, _at(7, 3))

    assert metrics.lost_rows == 2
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
