"""Tests for isolating a bad row in a handler flush.

Spec: docs/superpowers/specs/2026-12-16-uw-stream-flush-bad-row-isolation.md.
This file holds the pieces in the order they land: ``db.is_row_data_error``, the
predicate that says an error belongs to the rows rather than to the statement or the
connection (D1); the split in ``Handler._safe_flush``, its helper
``Handler._isolate_bad_rows`` and its cooldown (D3, D4), driven through a test-local
handler whose ``_flush`` fails on chosen rows; the per-handler opt-in (D2) closes the
file: a table that pins every handler's value, a pin of the night hold's two users,
whose ``_write_rows`` a held write's split calls again (D5), and splits through real
handlers, among them those whose safety rests on more than DO NOTHING
(GexStrikeExpiry, NetFlow, an IV handler).

No real database. Every database error is a real asyncpg exception class, built as asyncpg
builds it, so ``sqlstate`` is set the way it is in production: as a class attribute
for an error asyncpg raises client-side (``asyncpg.exceptions.DataError``), and as an
instance attribute, copied from the server's ``C`` field, for an error read off the
wire (``PostgresError.new``).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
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
from db import is_row_data_error
from handlers.base import Handler, SplitOutcome
from handlers.flow_alerts import _COLUMNS as _FLOW_ALERT_COLUMNS
from handlers.flow_alerts import FlowAlertsHandler
from handlers.gex_strike_expiry import _COLUMNS as _GEX_COLUMNS
from handlers.gex_strike_expiry import GexStrikeExpiryHandler
from handlers.iv_term_structure import SPXIvTermStructureHandler
from handlers.net_flow import _COLUMNS as _NET_FLOW_COLUMNS
from handlers.net_flow import NetFlowHandler
from handlers.night_hold import NightHoldHandler
from sentry_setup import CAPTURE_THROTTLE_S
from state import state
from tests.handler_scan import assert_table_has_every_handler, handler_classes
from tests.net_flow_support import FakeNetFlowDb
from tests.write_clock import assert_the_same_rows, spy_mark_written

_exc = asyncpg.exceptions

# (exception class, is_row_data_error). True is SQLSTATE class 22 (data exception), class
# 23 (integrity constraint violation) or exactly 54000 (program limit exceeded). Everything
# else fails every row of a batch, or is not a database error at all.
_CASES: list[tuple[type[BaseException], bool]] = [
    # Row data: a split can isolate the row.
    (_exc.DataError, True),  # 22000: asyncpg's client-side bind-encode failure
    (_exc.NumericValueOutOfRangeError, True),  # 22003
    (_exc.UntranslatableCharacterError, True),  # 22P05
    (_exc.NotNullViolationError, True),  # 23502
    (_exc.CheckViolationError, True),  # 23514
    (_exc.UniqueViolationError, True),  # 23505
    (_exc.ProgramLimitExceededError, True),  # 54000: an index row that is too large
    # 54000's subclasses are statement-wide: only the exact code counts.
    (_exc.StatementTooComplexError, False),  # 54001
    (_exc.TooManyColumnsError, False),  # 54011
    (_exc.TooManyArgumentsError, False),  # 54023
    # Resource, timeout, lock, state and schema errors fail every row alike.
    (_exc.InsufficientResourcesError, False),  # 53000
    (_exc.DiskFullError, False),  # 53100
    (_exc.OutOfMemoryError, False),  # 53200
    (_exc.QueryCanceledError, False),  # 57014: a statement timeout
    (_exc.DeadlockDetectedError, False),  # 40P01
    (_exc.ReadOnlySQLTransactionError, False),  # 25006
    (_exc.UndefinedTableError, False),  # 42P01: a migration that has not run
    # Not a PostgresError: handler bugs and client-side connection errors.
    (TimeoutError, False),
    (ValueError, False),
    (TypeError, False),
    # asyncpg 0.32 never raises this one; it is an InterfaceError and a ValueError.
    (asyncpg.exceptions._base.DataError, False),
]


def _case_id(exc_class: type[BaseException]) -> str:
    return f"{exc_class.__module__.removeprefix('asyncpg.')}.{exc_class.__name__}"


_CASE_IDS = [_case_id(exc_class) for exc_class, _ in _CASES]
_POSTGRES_CASES = [
    (exc_class, expected)
    for exc_class, expected in _CASES
    if issubclass(exc_class, _exc.PostgresError)
]


@pytest.mark.parametrize(("exc_class", "expected"), _CASES, ids=_CASE_IDS)
def test_is_row_data_error_over_real_asyncpg_classes(exc_class, expected):
    assert is_row_data_error(exc_class("boom")) is expected


@pytest.mark.parametrize(
    ("exc_class", "expected"),
    _POSTGRES_CASES,
    ids=[_case_id(exc_class) for exc_class, _ in _POSTGRES_CASES],
)
def test_is_row_data_error_for_an_error_read_off_the_wire(exc_class, expected):
    """A server error reaches the code through ``PostgresError.new``, which sets
    ``sqlstate`` on the instance from the ``C`` field. The class it builds is the
    one the case names, so the table is not guessing what asyncpg maps a code to."""
    exc = _exc.PostgresError.new({"C": exc_class.sqlstate, "M": "boom"})

    assert type(exc) is exc_class
    assert exc.sqlstate == exc_class.sqlstate
    assert is_row_data_error(exc) is expected


@pytest.mark.parametrize(
    ("sqlstate", "expected"),
    [
        ("22999", True),  # class 22, a code asyncpg has no class for
        ("23999", True),  # class 23, likewise
        ("21999", False),  # one class below 22
        ("24999", False),  # one class above 23
        ("42999", False),
        ("54999", False),  # only the exact code 54000 counts in class 54
    ],
)
def test_an_unlisted_sqlstate_is_judged_by_its_text(sqlstate, expected):
    """asyncpg maps a code it does not list to ``UnknownPostgresError``, whose class
    attribute ``sqlstate`` is None: the instance carries the real code, set by
    ``PostgresError.new`` from the wire. A class list would miss it."""
    code_class = type(_exc.PostgresError).get_message_class_for_sqlstate(sqlstate)
    assert code_class is _exc.UnknownPostgresError  # the code really is unlisted
    exc = _exc.PostgresError.new({"C": sqlstate, "M": "boom"})
    assert isinstance(exc, _exc.UnknownPostgresError)
    assert type(exc).sqlstate is None
    assert exc.sqlstate == sqlstate

    assert is_row_data_error(exc) is expected


def test_a_postgres_error_with_no_sqlstate_is_not_a_row_data_error():
    """``UnknownPostgresError`` built directly has ``sqlstate`` None. It must give
    False, not raise on ``None.startswith``."""
    exc = _exc.UnknownPostgresError("no code")
    assert exc.sqlstate is None

    assert is_row_data_error(exc) is False


# ----------------------------------------------------------------------
# The split in Handler._safe_flush (D3, D4)
# ----------------------------------------------------------------------

_HANDLER = "flush-isolation-test"
_TAGS = {"component": "handler", "channel": _HANDLER, "stage": "flush"}

# Errors that are not row data: each fails every row alike, so none may start a split.
_NOT_ROW_DATA = [
    pytest.param(lambda: TimeoutError("command_timeout"), id="TimeoutError"),
    pytest.param(
        lambda: _exc.QueryCanceledError("canceling statement due to statement timeout"),
        id="QueryCanceledError-57014",
    ),
    pytest.param(
        lambda: _exc.DeadlockDetectedError("deadlock detected"), id="DeadlockDetected-40P01"
    ),
]


@pytest.fixture
def reports(monkeypatch, captured_exceptions):
    """A clean handlers map; Sentry captures and log lines recorded, not sent.

    ``captured`` holds every ``capture_exception`` call as ``(exc, kwargs)``: the
    throttled reports (``ThrottledCapture``) send through ``sentry_setup``'s own
    ``capture_exception``, which ``captured_exceptions`` records, and a send's context
    carries ``failures_not_sent``. ``messages`` holds every ``capture_message`` call as
    ``(msg, kwargs)``, and ``errors`` / ``infos`` every ``log.error`` / ``log.info`` call
    as ``(msg, extra)``.
    """
    saved = dict(state.handlers)
    state.handlers.clear()
    seen = SimpleNamespace(captured=captured_exceptions.events, messages=[], errors=[], infos=[])
    monkeypatch.setattr(
        base_mod, "capture_message", lambda msg, **kw: seen.messages.append((msg, kw))
    )
    monkeypatch.setattr(
        base_mod.log, "error", lambda msg, *_a, **kw: seen.errors.append((msg, kw.get("extra")))
    )
    monkeypatch.setattr(
        base_mod.log, "info", lambda msg, *_a, **kw: seen.infos.append((msg, kw.get("extra")))
    )
    yield seen
    state.handlers.clear()
    state.handlers.update(saved)


@pytest.fixture
def clock(monkeypatch):
    """``handlers.base``'s monotonic clock, at ``clock.t`` until the test moves it.

    Only the module's own ``time`` name is replaced, so asyncio's clock is untouched,
    and it gives a value on every read, however many the split takes.
    """
    now = SimpleNamespace(t=1_000.0)
    monkeypatch.setattr(base_mod, "time", SimpleNamespace(monotonic=lambda: now.t))
    return now


class _Recording(Handler):
    """``_flush`` writes each row's ``seq`` in order, or raises. Not opted in.

    A call that holds a seq in ``bad`` raises a fresh ``asyncpg.exceptions.DataError``,
    recorded in ``raised`` with the call's seqs. So does a call of ``fail_from`` rows or
    more, though no row is bad: a statement that fails only for the batch as a whole.
    ``on_call`` runs first on every call and may block, raise or set ``_stopping``.
    """

    def __init__(self) -> None:
        super().__init__(name=_HANDLER)
        self.bad: set[int] = set()
        self.fail_from: int | None = None
        self.returns_zero = False
        self.on_call: Callable[[list[int]], Awaitable[None]] | None = None
        self.calls: list[list[int]] = []
        self.written: list[int] = []
        self.raised: list[tuple[list[int], BaseException]] = []

    def _transform(self, payload: dict) -> tuple | None:
        return (payload["seq"],)

    async def _flush(self, rows: list[tuple]) -> int:
        seqs = [row[0] for row in rows]
        self.calls.append(seqs)
        if self.on_call is not None:
            await self.on_call(seqs)
        bad = [seq for seq in seqs if seq in self.bad]
        if bad or (self.fail_from is not None and len(rows) >= self.fail_from):
            exc = _exc.DataError(f"invalid input in rows {bad}")
            self.raised.append((seqs, exc))
            raise exc
        self.written.extend(seqs)
        return 0 if self.returns_zero else len(rows)

    def raised_for(self, seqs: list[int]) -> BaseException:
        """The error the call with exactly these seqs raised."""
        (exc,) = [exc for call_seqs, exc in self.raised if call_seqs == seqs]
        return exc


class _Rows(_Recording):
    """Opted in."""

    isolate_bad_rows = True


def _rows(n: int) -> list[tuple]:
    return [(seq,) for seq in range(n)]


def _each_call_takes(h: _Recording, clock: SimpleNamespace, seconds: float) -> None:
    """Make every ``_flush`` call of ``h``, the first included, take ``seconds`` by ``clock``."""

    async def take(_seqs: list[int]) -> None:
        clock.t += seconds

    h.on_call = take


def _assert_todays_failure(reports, h: Handler, exc: BaseException, batch_size: int) -> None:
    """Today's report of a failed flush: the whole batch lost, one capture, one log line."""
    sent = {"batch_size": batch_size, "failures_not_sent": 0}
    assert reports.captured == [(exc, {"tags": _TAGS, "context": sent})]
    assert reports.messages == []  # the one capture is the only Sentry event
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
    assert reports.infos == []
    metrics = state.handler(h.name)
    assert metrics.lost_rows == batch_size
    assert metrics.write_attempted == batch_size
    assert metrics.write_count == 0


def _split_failure(
    reports, channel: str = _HANDLER, cooldown: bool = False
) -> tuple[BaseException, dict]:
    """The one capture and the one ``flush failed`` line of a split that lost rows.

    Both carry the same context, and the event also carries ``failures_not_sent`` (0
    here) and the line ``sent_to_sentry``; returns the captured exception and that
    context. ``channel`` is the handler's name: the test-local one unless a real handler
    ran. ``cooldown`` says the split started the cooldown: its context then also holds
    ``cooldown_s``, the cooldown's length, and no other split's context does.
    """
    assert len(reports.captured) == 1
    assert reports.messages == []  # the one capture is the only Sentry event
    exc, kwargs = reports.captured[0]
    assert kwargs["tags"] == {**_TAGS, "channel": channel}
    context = dict(kwargs["context"])
    assert context.pop("failures_not_sent") == 0
    keys = {"batch_size", "lost_rows", "split_calls", "stop_reason", "sample"}
    assert set(context) == keys | ({"cooldown_s"} if cooldown else set())
    if cooldown:
        assert context["cooldown_s"] == base_mod.SPLIT_COOLDOWN_S
    assert reports.errors == [
        ("flush failed", {"channel": channel, **context, "err": str(exc), "sent_to_sentry": True})
    ]
    assert reports.infos == []
    return exc, context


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


def test_the_owner_numbers():
    """Spec D3, open questions 2, 9 and 10: 64 extra calls, 30 s of them, then 60 s without
    splitting."""
    assert base_mod.SPLIT_CALL_BUDGET == 64
    assert base_mod.SPLIT_TIME_LIMIT_S == 30.0
    assert base_mod.SPLIT_COOLDOWN_S == 60.0
    assert Handler.isolate_bad_rows is False


async def test_one_bad_row_in_the_middle_of_500_loses_only_that_row(reports):
    h = _Rows()
    h.bad = {250}
    rows = [(seq, "x" * 600 if seq == 250 else "") for seq in range(500)]

    await h._safe_flush(rows)

    assert h.written == [seq for seq in range(500) if seq != 250]  # in arrival order
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (500, 499, 1)
    assert (metrics.flushes, metrics.flush_rows) == (1, 500)  # one record for the lot
    exc, context = _split_failure(reports)
    assert exc is h.raised_for([250])  # the dropped row's own error
    assert context["batch_size"] == 500
    assert context["lost_rows"] == 1
    assert context["stop_reason"] == "done"
    assert context["sample"] == str(rows[250])[:500]
    assert len(context["sample"]) == 500
    assert context["split_calls"] == len(h.calls) - 1
    assert context["split_calls"] <= 2 * math.ceil(math.log2(500))  # 18


async def test_two_bad_rows_in_5000_are_both_dropped_within_the_budget(reports):
    h = _Rows()
    h.bad = {1234, 3777}

    await h._safe_flush(_rows(5000))

    assert h.written == [seq for seq in range(5000) if seq not in h.bad]
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (4998, 2)
    exc, context = _split_failure(reports)
    assert exc is h.raised_for([1234])  # the first dropped row's error
    assert context["stop_reason"] == "done"
    assert context["lost_rows"] == 2
    assert context["sample"] == str((1234,))
    assert context["split_calls"] == len(h.calls) - 1
    assert context["split_calls"] <= base_mod.SPLIT_CALL_BUDGET


async def test_a_split_writes_the_halves_left_before_right_in_arrival_order(reports):
    h = _Rows()
    h.bad = {5}

    await h._safe_flush(_rows(8))

    assert h.calls == [
        [0, 1, 2, 3, 4, 5, 6, 7],  # the first call, not repeated by the split
        [0, 1, 2, 3],
        [4, 5, 6, 7],
        [4, 5],
        [4],
        [5],  # dropped
        [6, 7],
    ]
    assert h.written == [0, 1, 2, 3, 4, 6, 7]
    _, context = _split_failure(reports)
    assert context["split_calls"] == 6


async def test_every_row_bad_stops_at_the_budget_and_counts_the_rest_lost(reports):
    h = _Rows()
    h.bad = set(range(500))

    await h._safe_flush(_rows(500))

    assert len(h.calls) == 1 + base_mod.SPLIT_CALL_BUDGET  # 65, not 2N - 1
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (0, 500)
    exc, context = _split_failure(reports, cooldown=True)
    assert exc is h.raised[-1][1]  # the last error before the budget ran out
    assert context["stop_reason"] == "budget"
    assert context["split_calls"] == base_mod.SPLIT_CALL_BUDGET
    assert context["lost_rows"] == 500
    assert context["sample"] == str((0,))  # the first row dropped


@pytest.mark.parametrize("make_error", _NOT_ROW_DATA)
async def test_a_non_row_data_error_on_the_first_call_takes_todays_path(reports, make_error):
    h = _Rows()
    h.bad = {5}  # a bad row too: the error decides, not the rows
    error = make_error()

    async def fail(_seqs: list[int]) -> None:
        raise error

    h.on_call = fail

    await h._safe_flush(_rows(8))

    assert h.calls == [list(range(8))]  # no split
    _assert_todays_failure(reports, h, error, 8)


@pytest.mark.parametrize("make_error", _NOT_ROW_DATA)
async def test_a_non_row_data_error_during_the_split_stops_it(reports, make_error):
    h = _Rows()
    h.bad = {0}
    error = make_error()

    async def fail_the_right_half(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7]:
            raise error

    h.on_call = fail_the_right_half

    await h._safe_flush(_rows(8))

    assert h.calls[-1] == [4, 5, 6, 7]  # nothing after the error
    assert h.written == [1, 2, 3]
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (3, 5)  # row 0 dropped, 4-7 unresolved
    exc, context = _split_failure(reports)
    assert exc is error  # the stopping error, over the dropped row's
    assert context["stop_reason"] == "error"
    assert context["lost_rows"] == 5
    assert context["split_calls"] == 6
    assert context["sample"] == str((0,))


@pytest.mark.parametrize("as_error", [False, True], ids=["CancelledError", "InterfaceError"])
async def test_a_cancel_mid_split_is_reraised_and_counts_nothing(reports, as_error):
    """asyncpg can turn a cancel into InterfaceError mid-unwind; either way the split
    re-raises at once and counts nothing, though its left half was written."""
    h = _Rows()
    h.bad = {3}
    entered = asyncio.Event()

    async def block_the_right_half(seqs: list[int]) -> None:
        if seqs == [2, 3]:
            entered.set()
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                if as_error:
                    raise _exc.InterfaceError("connection is closed") from None
                raise

    h.on_call = block_the_right_half
    task = asyncio.create_task(h._safe_flush(_rows(4)))
    await _until(lambda: entered.is_set() or task.done())
    assert entered.is_set(), "the split never reached the right half"
    assert h.written == [0, 1]

    task.cancel()
    with pytest.raises(_exc.InterfaceError if as_error else asyncio.CancelledError):
        await task

    metrics = state.handler(h.name)
    assert metrics.write_attempted == 4  # bumped before the first call, as today
    assert (metrics.write_count, metrics.lost_rows, metrics.flushes) == (0, 0, 0)
    assert (reports.captured, reports.messages, reports.errors, reports.infos) == ([], [], [], [])


async def test_a_one_row_batch_takes_todays_path(reports):
    h = _Rows()
    h.bad = {0}

    await h._safe_flush(_rows(1))

    assert h.calls == [[0]]
    _assert_todays_failure(reports, h, h.raised_for([0]), 1)


async def test_a_handler_that_has_not_opted_in_takes_todays_path(reports):
    h = _Recording()  # the base default
    h.bad = {2}

    await h._safe_flush(_rows(4))

    assert h.calls == [[0, 1, 2, 3]]
    _assert_todays_failure(reports, h, h.raised_for([0, 1, 2, 3]), 4)


async def test_a_row_data_error_while_stopping_takes_todays_path(reports):
    h = _Rows()
    h.bad = {1}
    h._stopping = True  # shutdown has begun

    await h._safe_flush(_rows(4))

    assert h.calls == [[0, 1, 2, 3]]
    _assert_todays_failure(reports, h, h.raised_for([0, 1, 2, 3]), 4)


async def test_a_bad_row_in_a_drain_slice_loses_the_slice_without_a_split(reports):
    h = _Rows()
    h.bad = {2}
    single_attempt: list[bool] = []

    async def note_single_attempt(_seqs: list[int]) -> None:
        single_attempt.append(db._single_attempt.get())

    h.on_call = note_single_attempt
    h._batch = _rows(4)
    h._stopped.set()  # no consumer was started, so drain() must not wait for one

    assert await h.drain() == 4

    assert h.calls == [[0, 1, 2, 3]]
    assert single_attempt == [True]  # the drain's final slice
    _assert_todays_failure(reports, h, h.raised_for([0, 1, 2, 3]), 4)


async def test_a_shutdown_mid_split_stops_at_the_next_sub_call(reports):
    """Nothing dropped: the capture falls back to the first call's error, and the
    sample to the first row left unresolved. Rows 0 and 1 were written, so the batch's
    first row is not a lost one."""
    h = _Rows()
    h.bad = {3}

    async def sigterm_lands(seqs: list[int]) -> None:
        if seqs == [0, 1]:
            h._stopping = True

    h.on_call = sigterm_lands

    await h._safe_flush(_rows(4))

    assert h.calls == [[0, 1, 2, 3], [0, 1]]  # no call for [2, 3]
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (2, 2)
    exc, context = _split_failure(reports)
    assert exc is h.raised_for([0, 1, 2, 3])
    assert context["stop_reason"] == "shutdown"
    assert context["split_calls"] == 1
    assert context["lost_rows"] == 2
    assert context["sample"] == str((2,))  # the first lost row; rows 0 and 1 were written


async def test_an_error_stop_with_nothing_dropped_samples_the_first_unresolved_row(reports):
    """No bad row at all: the whole batch fails once, its left half is written, and the
    right half meets an error that is not row data. Nothing was dropped, so the sample is
    the first row of the right half, not the batch's first, written one."""
    h = _Rows()
    h.fail_from = 8  # only the whole batch fails
    error = TimeoutError("command_timeout")

    async def fail_the_right_half(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7]:
            raise error

    h.on_call = fail_the_right_half

    await h._safe_flush(_rows(8))

    assert h.written == [0, 1, 2, 3]
    exc, context = _split_failure(reports)
    assert exc is error
    assert context["stop_reason"] == "error"
    assert context["lost_rows"] == 4
    assert context["sample"] == str((4,))


async def test_a_budget_stop_with_nothing_dropped_samples_the_first_unresolved_row(reports):
    """Every sub-call of two rows or more fails but a single row writes, so the split
    works down the left edge and writes rows until the budget is spent: nothing is
    dropped, and the first lost row is where the writing stopped, not row 0."""
    h = _Rows()
    h.fail_from = 2

    await h._safe_flush(_rows(100))

    assert h.written == list(range(len(h.written)))  # a prefix, in arrival order
    assert 0 < len(h.written) < 100
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (len(h.written), 100 - len(h.written))
    _, context = _split_failure(reports, cooldown=True)
    assert context["stop_reason"] == "budget"
    assert context["sample"] == str((len(h.written),))  # the first row not written


async def test_a_slow_split_stops_on_the_time_limit_and_counts_the_rest_lost(reports, clock):
    """Rows 0 and 7 are bad and each call takes 5 s. The split's own clock starts when
    the helper does, after the first call: its sixth sub-call ends at 30 s, so the two
    halves of [4, 5, 6, 7] are never tried. Row 0 was dropped before the stop, and the
    last row-data error is the one of [4, 5, 6, 7], not the dropped row's."""
    h = _Rows()
    h.bad = {0, 7}
    _each_call_takes(h, clock, 5.0)

    await h._safe_flush(_rows(8))

    assert h.calls == [
        list(range(8)),  # the first call, before the split's clock starts
        [0, 1, 2, 3],
        [0, 1],
        [0],  # dropped
        [1],
        [2, 3],
        [4, 5, 6, 7],  # fails; 30 s are spent, so no call for [4, 5] or [6, 7]
    ]
    assert h.written == [1, 2, 3]
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (8, 3, 5)
    exc, context = _split_failure(reports, cooldown=True)
    assert exc is h.raised_for([4, 5, 6, 7])  # the last row-data error, not row 0's
    assert exc is not h.raised_for([0])
    assert context["stop_reason"] == "time"
    assert context["split_calls"] == 6
    assert context["lost_rows"] == 5  # row 0 dropped, rows 4 to 7 left unresolved
    assert context["sample"] == str((0,))  # the first row dropped


async def test_a_split_under_the_time_limit_goes_on(reports, clock):
    """The same rows and calls as the slow split above, at 2 s a call: ten sub-calls end
    at 20 s, so the split reaches every row and loses only the two bad ones."""
    h = _Rows()
    h.bad = {0, 7}
    _each_call_takes(h, clock, 2.0)

    await h._safe_flush(_rows(8))

    assert len(h.calls) == 11  # the first call and ten sub-calls
    assert h.written == [1, 2, 3, 4, 5, 6]
    exc, context = _split_failure(reports)  # no cooldown: not every row dropped, no stop
    assert exc is h.raised_for([0])  # the first dropped row's error
    assert context["stop_reason"] == "done"
    assert context["split_calls"] == 10
    assert context["lost_rows"] == 2
    assert context["sample"] == str((0,))


async def test_a_time_stop_with_nothing_dropped_samples_the_first_unresolved_row(reports, clock):
    """Every sub-call of two rows or more fails but a single row writes, and each call
    takes 1 s, so the split writes a prefix and stops on the time, long before the
    budget: nothing is dropped, and the first lost row is where the writing stopped, not
    row 0. The first call's 1 s does not count: the split's clock starts after it."""
    h = _Rows()
    h.fail_from = 2
    _each_call_takes(h, clock, 1.0)

    await h._safe_flush(_rows(100))

    assert h.written == list(range(len(h.written)))  # a prefix, in arrival order
    assert 0 < len(h.written) < 100
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (len(h.written), 100 - len(h.written))
    exc, context = _split_failure(reports, cooldown=True)
    assert exc is h.raised[-1][1]  # the last row-data error before the time ran out
    assert context["stop_reason"] == "time"
    assert context["split_calls"] == 30  # one a second, the limit's 30 s
    assert context["sample"] == str((len(h.written),))  # the first row not written


async def test_a_time_stop_before_any_sub_call_failed_reports_the_first_calls_error(reports, clock):
    """No bad row: only the whole batch fails, and its left half writes but takes the
    limit's 30 s. The split stops on the time with no row-data error of its own (its
    stop error is None), nothing dropped and rows 2 and 3 unresolved, so the capture
    falls back to the first call's error and the sample is the first unresolved row."""
    h = _Rows()
    h.fail_from = 4  # only the whole batch fails

    async def the_left_half_takes_30_seconds(seqs: list[int]) -> None:
        if seqs == [0, 1]:
            clock.t += base_mod.SPLIT_TIME_LIMIT_S

    h.on_call = the_left_half_takes_30_seconds

    await h._safe_flush(_rows(4))

    assert h.calls == [[0, 1, 2, 3], [0, 1]]  # no call for [2, 3]
    assert h.written == [0, 1]
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (4, 2, 2)
    exc, context = _split_failure(reports, cooldown=True)
    assert exc is h.raised_for([0, 1, 2, 3])  # the first call's error
    assert context["stop_reason"] == "time"
    assert context["split_calls"] == 1
    assert context["lost_rows"] == 2
    assert context["sample"] == str((2,))  # the first row left unresolved


async def test_a_split_that_writes_every_row_reports_recovered(reports):
    h = _Rows()
    h.fail_from = 8  # only the whole batch fails

    await h._safe_flush(_rows(8))

    assert h.calls == [list(range(8)), [0, 1, 2, 3], [4, 5, 6, 7]]
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (8, 8, 0)
    assert (reports.captured, reports.messages, reports.errors) == ([], [], [])
    assert reports.infos == [
        ("flush split recovered", {"channel": _HANDLER, "batch_size": 8, "split_calls": 2})
    ]


async def test_a_split_whose_sub_calls_return_zero_is_recovered_and_starts_no_cooldown(reports):
    """A DO NOTHING conflict returns 0 and still succeeds: recovered, no cooldown."""
    h = _Rows()
    h.fail_from = 4
    h.returns_zero = True

    await h._safe_flush(_rows(4))
    await h._safe_flush(_rows(4))  # at once: a cooldown would refuse this split

    assert len(h.calls) == 6  # two splits of three calls each
    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (0, 0)
    assert (reports.captured, reports.messages, reports.errors) == ([], [], [])
    recovered = ("flush split recovered", {"channel": _HANDLER, "batch_size": 4, "split_calls": 2})
    assert reports.infos == [recovered, recovered]


async def test_the_split_runs_outside_the_except_block(reports):
    """An error raised inside an ``except`` carries the handled error as
    ``__context__``, and Sentry walks it: no sub-call's error may carry the first,
    batch-wide one."""
    h = _Rows()
    h.bad = {2}

    await h._safe_flush(_rows(4))

    first = h.raised_for([0, 1, 2, 3])
    exc, _ = _split_failure(reports)
    assert exc is h.raised_for([2])
    assert [seqs for seqs, _ in h.raised] == [[0, 1, 2, 3], [2, 3], [2]]
    assert [e.__context__ for _, e in h.raised[1:]] == [None, None]
    assert exc.__context__ is not first


async def test_one_flush_record_covers_the_first_call_and_the_split(reports, clock):
    h = _Rows()
    h.bad = {5}

    async def one_second(_seqs: list[int]) -> None:
        clock.t += 1.0

    h.on_call = one_second

    await h._safe_flush(_rows(8))

    assert len(h.calls) == 7
    metrics = state.handler(h.name)
    assert (metrics.flushes, metrics.flush_rows, metrics.interval_batch_max) == (1, 8, 8)
    assert metrics.flush_seconds == pytest.approx(7.0)
    assert metrics.interval_flush_max_s == pytest.approx(7.0)


# ----------------------------------------------------------------------
# The cooldown (D3)
# ----------------------------------------------------------------------


async def _calls_for_one_flush(h: _Recording, n: int) -> int:
    before = len(h.calls)
    await h._safe_flush(_rows(n))
    return len(h.calls) - before


async def test_an_all_dropped_split_turns_splitting_off_for_60_seconds(reports, clock):
    h = _Rows()
    h.bad = {0, 1, 2, 3}

    assert await _calls_for_one_flush(h, 4) == 7  # every row dropped, nothing succeeded
    assert state.handler(h.name).lost_rows == 4
    _split_failure(reports, cooldown=True)  # its report says the cooldown has begun

    clock.t = 1_000.0 + 59.0
    reports.captured.clear()
    reports.errors.clear()
    assert await _calls_for_one_flush(h, 4) == 1  # no split: lost as today
    assert reports.captured == [
        (
            h.raised[-1][1],
            {"tags": _TAGS, "context": {"batch_size": 4, "failures_not_sent": 0}},
        )
    ]
    assert state.handler(h.name).lost_rows == 8

    clock.t = 1_000.0 + 60.0
    assert await _calls_for_one_flush(h, 4) == 7  # the cooldown is over


async def test_a_budget_stop_with_rows_written_turns_splitting_off_for_60_seconds(reports, clock):
    h = _Rows()
    h.bad = set(range(0, 500, 7))  # a burst: more bad rows than the budget can isolate

    await h._safe_flush(_rows(500))

    _, context = _split_failure(reports, cooldown=True)
    assert context["stop_reason"] == "budget"
    assert state.handler(h.name).write_count > 0  # it wrote rows, and still stops splitting

    clock.t = 1_000.0 + 59.0
    assert await _calls_for_one_flush(h, 500) == 1

    clock.t = 1_000.0 + 60.0
    assert await _calls_for_one_flush(h, 500) == 1 + base_mod.SPLIT_CALL_BUDGET


async def test_a_time_stop_with_rows_written_turns_splitting_off_for_60_seconds(reports, clock):
    h = _Rows()
    h.bad = {0, 7}
    _each_call_takes(h, clock, 5.0)  # the time limit stops it after six sub-calls

    await h._safe_flush(_rows(8))

    _, context = _split_failure(reports, cooldown=True)
    assert context["stop_reason"] == "time"
    assert state.handler(h.name).write_count > 0  # it wrote rows, and still stops splitting

    ended = clock.t  # the cooldown runs from the end of the split
    h.on_call = None
    clock.t = ended + 59.0
    assert await _calls_for_one_flush(h, 8) == 1  # no split: lost whole, as today

    clock.t = ended + 60.0
    assert await _calls_for_one_flush(h, 8) == 11  # the first call and ten sub-calls


@pytest.mark.parametrize("make_error", _NOT_ROW_DATA)
async def test_a_split_stopped_by_a_non_row_data_error_starts_no_cooldown(
    reports, clock, make_error
):
    h = _Rows()
    h.bad = {0}

    async def fail_the_right_half(seqs: list[int]) -> None:
        if seqs == [2, 3]:
            raise make_error()

    h.on_call = fail_the_right_half
    await h._safe_flush(_rows(4))  # [0, 1] splits, row 0 dropped, then [2, 3] fails
    _, context = _split_failure(reports)
    assert context["stop_reason"] == "error"

    h.on_call = None
    assert await _calls_for_one_flush(h, 4) == 5  # splits again at the same instant


async def test_a_split_stopped_by_shutdown_starts_no_cooldown(reports, clock):
    h = _Rows()
    h.bad = {0, 1, 2, 3}

    async def sigterm_lands(seqs: list[int]) -> None:
        if seqs == [0]:
            h._stopping = True

    h.on_call = sigterm_lands
    await h._safe_flush(_rows(4))
    _, context = _split_failure(reports)
    assert context["stop_reason"] == "shutdown"

    # Only to look: no shutdown ends in practice, and while one runs nothing splits.
    h._stopping = False
    h.on_call = None
    assert await _calls_for_one_flush(h, 4) == 7


@pytest.mark.parametrize(
    ("n", "stop"),
    [(4, "done"), (500, "budget"), (8, "time")],
    ids=["every-row-dropped", "budget-stop", "time-stop"],
)
async def test_a_split_that_starts_the_cooldown_carries_cooldown_s(reports, clock, n, stop):
    """An operator reading the event learns the next 60 s of failed batches are lost
    unsplit: those events carry only ``batch_size``, and this one is where it is said."""
    h = _Rows()
    h.bad = set(range(n))  # 4: all dropped, 500: the budget runs out first, 8: see below
    if stop == "time":
        _each_call_takes(h, clock, 10.0)  # three sub-calls: row 0 is dropped, the rest left

    await h._safe_flush(_rows(n))

    _, context = _split_failure(reports, cooldown=True)
    assert context["stop_reason"] == stop
    assert context["cooldown_s"] == base_mod.SPLIT_COOLDOWN_S == 60.0
    h.on_call = None
    assert await _calls_for_one_flush(h, n) == 1  # and the cooldown did start


@pytest.mark.parametrize("stop", ["done", "error", "shutdown"])
async def test_a_split_that_starts_no_cooldown_carries_no_cooldown_s(reports, clock, stop):
    h = _Rows()
    h.bad = {0}  # one bad row in four: dropped alone, so not every row is

    async def end_the_split_early(seqs: list[int]) -> None:
        if stop == "error" and seqs == [2, 3]:
            raise TimeoutError("command_timeout")
        if stop == "shutdown" and seqs == [0, 1]:
            h._stopping = True

    h.on_call = end_the_split_early

    await h._safe_flush(_rows(4))

    _, context = _split_failure(reports)
    assert context["stop_reason"] == stop
    assert "cooldown_s" not in context

    h._stopping = False  # only to look: no shutdown ends in practice
    h.on_call = None
    assert await _calls_for_one_flush(h, 4) > 1  # the next failed batch splits


# ----------------------------------------------------------------------
# The Sentry throttle: a failed flush and a failed split share one key per handler
# ----------------------------------------------------------------------


async def test_thirty_batches_each_with_one_bad_row_send_ten_events(reports, captured_exceptions):
    h = _Rows()
    h.bad = {0}  # one bad row in four: dropped alone, so no split starts the cooldown

    for _ in range(30):
        await h._safe_flush(_rows(4))

    assert h.written == [1, 2, 3] * 30  # every good row of every batch: none was lost whole
    assert state.handler(h.name).lost_rows == 30
    assert len(reports.captured) == 10
    for _, kwargs in reports.captured:
        assert kwargs["tags"] == _TAGS
        assert kwargs["context"]["lost_rows"] == 1
        assert "cooldown_s" not in kwargs["context"]
    assert captured_exceptions.failures_not_sent == [0] * 10
    assert reports.messages == []
    assert [msg for msg, _ in reports.errors] == ["flush failed"] * 30
    assert [extra["sent_to_sentry"] for _, extra in reports.errors] == [True] * 10 + [False] * 20

    captured_exceptions.advance(CAPTURE_THROTTLE_S)
    await h._safe_flush(_rows(4))

    assert captured_exceptions.failures_not_sent[-1] == 20


async def test_a_failed_flush_and_a_failed_split_share_the_key(reports):
    h = _Rows()
    h.bad = {0}

    async def fail_the_whole_batch(_seqs: list[int]) -> None:
        raise TimeoutError("command_timeout")

    for _ in range(10):
        h.on_call = fail_the_whole_batch
        await h._safe_flush(_rows(4))  # not row data: lost whole, one report
        h.on_call = None
        await h._safe_flush(_rows(4))  # row 0 is bad: split, one report

    assert len(reports.captured) == 10  # between them, not ten each
    contexts = [kwargs["context"] for _, kwargs in reports.captured]
    assert sum("split_calls" in context for context in contexts) == 5
    assert sum("split_calls" not in context for context in contexts) == 5
    assert [extra["sent_to_sentry"] for _, extra in reports.errors] == [True] * 10 + [False] * 10


async def test_a_cooldown_split_reports_cooldown_s_in_its_line_when_not_sent(reports):
    h = _Rows()

    async def fail_the_whole_batch(_seqs: list[int]) -> None:
        raise TimeoutError("command_timeout")

    h.on_call = fail_the_whole_batch
    for _ in range(10):
        await h._safe_flush(_rows(4))  # the key's ten sends
    h.on_call = None
    h.bad = {0, 1, 2, 3}

    await h._safe_flush(_rows(4))  # every row dropped: the cooldown starts, the report is held back

    assert len(reports.captured) == 10
    _, line = reports.errors[-1]
    assert line["cooldown_s"] == base_mod.SPLIT_COOLDOWN_S
    assert line["lost_rows"] == 4
    assert line["sent_to_sentry"] is False
    assert h._split_cooldown_active()  # and the cooldown did start


# ----------------------------------------------------------------------
# The helper on its own: Handler._isolate_bad_rows (D3)
# ----------------------------------------------------------------------


async def test_the_helper_drops_a_one_row_input_without_another_call(reports):
    h = _Rows()
    calls: list[list[tuple]] = []

    async def write(rows: list[tuple]) -> int:
        calls.append(rows)
        return len(rows)

    outcome = await h._isolate_bad_rows([(7,)], write)

    assert calls == []
    assert outcome.dropped == [(7,)]
    assert outcome.first_dropped_error is None  # it is the caller's first error
    assert (outcome.written, outcome.unresolved, outcome.calls) == (0, [], 0)
    assert (outcome.stop_reason, outcome.stop_error) == ("done", None)


async def test_the_helper_leaves_what_it_did_not_reach_unresolved_in_arrival_order(reports):
    """Stopped two levels down, the rows left sit in three ranges on the stack."""
    h = _Rows()
    outage = TimeoutError("command_timeout")

    async def write(rows: list[tuple]) -> int:
        if [row[0] for row in rows] == [0, 1]:
            raise outage
        raise _exc.DataError("invalid input")

    outcome = await h._isolate_bad_rows(_rows(8), write)

    assert (outcome.stop_reason, outcome.stop_error) == ("error", outage)
    assert outcome.unresolved == _rows(8)
    assert (outcome.written, outcome.dropped, outcome.calls) == (0, [], 2)


async def test_the_helper_stops_on_the_budget_with_the_last_error(reports):
    h = _Rows()
    raised: list[tuple[int, BaseException]] = []  # (rows in the call, its error)

    async def every_row_bad(rows: list[tuple]) -> int:
        raised.append((len(rows), _exc.DataError("invalid input")))
        raise raised[-1][1]

    rows = _rows(100)
    outcome = await h._isolate_bad_rows(rows, every_row_bad)

    assert outcome.stop_reason == "budget"
    assert outcome.calls == len(raised) == base_mod.SPLIT_CALL_BUDGET
    assert outcome.stop_error is raised[-1][1]
    assert outcome.first_dropped_error is next(exc for size, exc in raised if size == 1)
    assert outcome.dropped[0] == (0,)
    assert outcome.dropped + outcome.unresolved == rows  # nothing written, all in order
    assert outcome.written == 0


async def test_the_helper_stops_on_the_time_limit_with_the_last_error(reports, clock):
    h = _Rows()
    raised: list[BaseException] = []

    async def every_row_bad_and_slow(_part: list[tuple]) -> int:
        clock.t += 10.0
        raised.append(_exc.DataError("invalid input"))
        raise raised[-1]

    rows = _rows(100)
    outcome = await h._isolate_bad_rows(rows, every_row_bad_and_slow)

    assert outcome.stop_reason == "time"
    assert outcome.calls == len(raised) == 3  # 30 s, long before the budget's 64
    assert outcome.stop_error is raised[-1]
    assert outcome.dropped == []  # the left edge was still being halved
    assert outcome.first_dropped_error is None
    assert outcome.unresolved == rows  # nothing written, all in order
    assert outcome.written == 0


@pytest.mark.parametrize(
    ("first_call_s", "stop", "calls", "written"),
    [
        (base_mod.SPLIT_TIME_LIMIT_S - 0.001, "done", [[0, 1], [2, 3]], 4),
        (base_mod.SPLIT_TIME_LIMIT_S, "time", [[0, 1]], 2),
        (base_mod.SPLIT_TIME_LIMIT_S + 0.001, "time", [[0, 1]], 2),
    ],
    ids=["just-under-the-limit", "exactly-the-limit", "just-over-the-limit"],
)
async def test_the_helper_stops_once_the_time_limit_is_reached(
    reports, clock, first_call_s, stop, calls, written
):
    """The limit is spent when the clock reads it, not only past it, as the budget is
    when its count reaches it. The first sub-call takes ``first_call_s``, so that is the
    time elapsed at the check before the second."""
    h = _Rows()
    made: list[list[int]] = []

    async def write(rows: list[tuple]) -> int:
        made.append([row[0] for row in rows])
        if len(made) == 1:
            clock.t += first_call_s
        return len(rows)

    outcome = await h._isolate_bad_rows(_rows(4), write)

    assert made == calls
    assert (outcome.stop_reason, outcome.written) == (stop, written)
    assert outcome.unresolved == _rows(4)[written:]
    assert outcome.stop_error is None  # no row-data error came before it


async def test_the_helper_checks_shutdown_before_the_time_limit(reports, clock):
    h = _Rows()

    async def write(rows: list[tuple]) -> int:
        clock.t += base_mod.SPLIT_TIME_LIMIT_S  # the limit is reached...
        h._stopping = True  # ...as shutdown begins
        return len(rows)

    outcome = await h._isolate_bad_rows(_rows(4), write)

    assert outcome.stop_reason == "shutdown"
    assert outcome.unresolved == _rows(4)[2:]


async def test_the_helper_checks_the_budget_before_the_time_limit(reports, clock):
    h = _Rows()
    made = 0

    async def every_row_bad(_part: list[tuple]) -> int:
        nonlocal made
        made += 1
        if made == base_mod.SPLIT_CALL_BUDGET:
            clock.t += base_mod.SPLIT_TIME_LIMIT_S  # the limit is reached with the last call
        raise _exc.DataError("invalid input")

    outcome = await h._isolate_bad_rows(_rows(100), every_row_bad)

    assert (outcome.stop_reason, outcome.calls) == ("budget", base_mod.SPLIT_CALL_BUDGET)


async def test_the_helper_checks_for_shutdown_before_each_sub_call(reports):
    h = _Rows()
    h._stopping = True
    calls: list[list[tuple]] = []

    async def write(rows: list[tuple]) -> int:
        calls.append(rows)
        return len(rows)

    outcome = await h._isolate_bad_rows(_rows(4), write)

    assert calls == []
    assert (outcome.stop_reason, outcome.unresolved, outcome.calls) == ("shutdown", _rows(4), 0)


async def test_the_helper_does_no_accounting_and_starts_no_cooldown(reports):
    """Its caller counts and decides the cooldown; Interval B/A will reuse it (D6)."""
    h = _Rows()

    async def every_row_bad(_part: list[tuple]) -> int:
        raise _exc.DataError("invalid input")

    outcome = await h._isolate_bad_rows(_rows(4), every_row_bad)

    assert (outcome.dropped, outcome.stop_reason) == (_rows(4), "done")  # all dropped
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (0, 0, 0)
    assert metrics.flushes == 0
    assert (reports.captured, reports.messages, reports.errors, reports.infos) == ([], [], [], [])

    h.bad = {1}
    assert await _calls_for_one_flush(h, 4) > 1  # _safe_flush still splits


# ----------------------------------------------------------------------
# The write clock (``Handler.last_written_at``, moved by ``_mark_written``): the time a
# write last landed. ``_safe_flush`` moves it when ``_flush`` returns and ``_flush_split``
# moves it for the rows the split landed. Never the helper: Interval B/A's alert split and
# the night hold's held-write split share it, and neither is a ``_safe_flush`` write.
# ----------------------------------------------------------------------

_WRITTEN_AT = datetime(2026, 12, 24, 15, 0, 5, tzinfo=UTC)


@pytest.fixture
def wall(monkeypatch) -> SimpleNamespace:
    """``handlers.base``'s ``datetime``, whose ``now(tz)`` gives ``wall.at``.

    ``wall.zones`` records the zone each call asked for. A test moves the clock by
    reassigning ``wall.at``.
    """
    pinned = SimpleNamespace(at=_WRITTEN_AT, zones=[])

    def now(tz=None) -> datetime:
        pinned.zones.append(tz)
        return pinned.at

    monkeypatch.setattr(base_mod, "datetime", SimpleNamespace(now=now))
    return pinned


@pytest.mark.parametrize(
    "returns_zero", [False, True], ids=["rows-written", "every-row-hit-do-nothing"]
)
async def test_write_clock_moves_on_a_landed_flush(reports, wall, monkeypatch, returns_zero):
    h = _Recording()  # not opted in to the split or the hold: the plain path
    h.returns_zero = returns_zero  # DO NOTHING: the insert returns 0, the rows still landed
    calls = spy_mark_written(h, monkeypatch)
    rows = _rows(3)
    assert h.last_written_at is None

    await h._safe_flush(rows)

    assert h.last_written_at == _WRITTEN_AT
    assert wall.zones == [UTC]
    assert len(calls) == 1
    assert_the_same_rows(calls[0], rows)


async def test_write_clock_moves_on_a_later_landed_flush(reports, wall):
    h = _Recording()
    await h._safe_flush(_rows(2))
    wall.at = _WRITTEN_AT + timedelta(minutes=2)

    await h._safe_flush(_rows(2))

    assert h.last_written_at == wall.at


@pytest.mark.parametrize("earlier", [False, True], ids=["no-clock-yet", "a-clock-already"])
@pytest.mark.parametrize("make_error", _NOT_ROW_DATA)
async def test_write_clock_stays_on_a_failed_flush(reports, wall, make_error, earlier):
    h = _Recording()
    if earlier:
        await h._safe_flush(_rows(2))
    before = h.last_written_at
    assert (before is not None) is earlier
    wall.at = _WRITTEN_AT + timedelta(minutes=9)

    async def fail(_seqs: list[int]) -> None:
        raise make_error()

    h.on_call = fail

    await h._safe_flush(_rows(2))

    assert state.handler(h.name).lost_rows == 2  # the flush really was lost
    assert h.last_written_at == before


@pytest.mark.parametrize(
    ("bad", "returns_zero", "stop_the_right_half", "landed"),
    [
        pytest.param({5}, False, False, [0, 1, 2, 3, 4, 6, 7], id="one-bad-row-dropped"),
        # The landed rows all hit DO NOTHING (``SplitOutcome.written == 0``): they landed.
        pytest.param({5}, True, False, [0, 1, 2, 3, 4, 6, 7], id="landed-rows-all-do-nothing"),
        # Row 0 dropped, the right half unresolved: neither is a landed row.
        pytest.param({0}, False, True, [1, 2, 3], id="a-row-dropped-and-rows-unresolved"),
        pytest.param(set(), False, False, list(range(8)), id="whole-batch-by-halves"),
    ],
)
async def test_write_clock_moves_on_a_split_that_landed_rows(
    reports, wall, monkeypatch, bad, returns_zero, stop_the_right_half, landed
):
    h = _Rows()
    h.bad = bad
    h.returns_zero = returns_zero
    h.fail_from = None if bad else 8  # no bad row: only the whole batch fails
    calls = spy_mark_written(h, monkeypatch)
    rows = _rows(8)

    async def stop_on_the_right_half(seqs: list[int]) -> None:
        if seqs == [4, 5, 6, 7]:
            raise TimeoutError("command_timeout")  # not row data: the split stops here

    if stop_the_right_half:
        h.on_call = stop_on_the_right_half

    await h._safe_flush(rows)

    assert h.last_written_at == _WRITTEN_AT
    assert len(calls) == 1  # one mark for the split, none for the failed first call
    assert_the_same_rows(calls[0], [rows[seq] for seq in landed])


class _Columned(_Rows):
    """Opted in, and watching the value in place 1 of its row, as gex watches ``call_gamma_oi``."""

    watched_columns = (("call_gamma_oi", 1),)


@pytest.mark.parametrize(
    ("carrying", "moved"),
    [
        pytest.param({0, 1, 2, 3, 4, 6, 7}, True, id="the-rest-carry-a-value"),
        pytest.param({5}, False, id="only-the-dropped-row-carries-one"),
    ],
)
async def test_mark_written_moves_a_column_clock_from_a_split_s_landed_rows(
    reports, wall, carrying, moved
):
    """One bad row in 8: a column the dropped row alone carries a value in stays empty, and
    one the rest carry is filled. A split that left the column clocks alone would have
    ``column_empty`` name every watched column of a table whose good rows have values."""
    h = _Columned()
    h.bad = {5}
    rows = [(seq, 1 if seq in carrying else None) for seq in range(8)]

    await h._safe_flush(rows)

    assert h.written == [0, 1, 2, 3, 4, 6, 7]  # row 5 was dropped
    assert h.last_written_at == _WRITTEN_AT
    assert h.column_filled_at == {"call_gamma_oi": _WRITTEN_AT if moved else None}


@pytest.mark.parametrize("stop", ["all-dropped", "all-unresolved"])
async def test_write_clock_stays_on_a_split_that_landed_nothing(reports, wall, monkeypatch, stop):
    h = _Rows()
    if stop == "all-dropped":
        h.bad = set(range(4))
    else:
        h.fail_from = 4  # only the whole batch fails

        async def the_left_half_meets_a_timeout(seqs: list[int]) -> None:
            if seqs == [0, 1]:
                raise TimeoutError("command_timeout")  # the first sub-call: nothing written

        h.on_call = the_left_half_meets_a_timeout
    calls = spy_mark_written(h, monkeypatch)

    await h._safe_flush(_rows(4))

    metrics = state.handler(h.name)
    assert (metrics.write_count, metrics.lost_rows) == (0, 4)
    assert h.written == []
    assert calls == []
    assert h.last_written_at is None


@pytest.mark.parametrize("as_error", [False, True], ids=["CancelledError", "InterfaceError"])
@pytest.mark.parametrize(
    ("blocked_write", "landed_before_the_cancel"),
    [
        pytest.param([0, 1, 2, 3], [], id="the-first-write"),
        pytest.param([2, 3], [0, 1], id="mid-split-after-the-left-half-landed"),
    ],
)
async def test_write_clock_stays_on_a_cancelled_flush(
    reports, as_error, blocked_write, landed_before_the_cancel
):
    """A cancel passes up before anything is counted, as in
    ``test_a_cancel_mid_split_is_reraised_and_counts_nothing``, so it marks nothing: not even
    the left half a split had already landed."""
    h = _Rows()
    h.bad = {3}
    entered = asyncio.Event()

    async def block_the_write(seqs: list[int]) -> None:
        if seqs == blocked_write:
            entered.set()
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                if as_error:
                    raise _exc.InterfaceError("connection is closed") from None
                raise

    h.on_call = block_the_write
    task = asyncio.create_task(h._safe_flush(_rows(4)))
    await _until(lambda: entered.is_set() or task.done())
    assert entered.is_set(), "the flush never reached the write the test blocks"
    assert h.written == landed_before_the_cancel

    task.cancel()
    with pytest.raises(_exc.InterfaceError if as_error else asyncio.CancelledError):
        await task

    assert h.last_written_at is None


class _IterationCounted(list):
    """A list that counts how often it is iterated."""

    iterations = 0

    def __iter__(self):
        self.iterations += 1
        return super().__iter__()


async def test_write_clock_collects_the_dropped_and_unresolved_rows_once_each(reports, monkeypatch):
    """The landed rows are the batch less two lists, whose row ids ``_flush_split`` collects
    into a set once. A set built inside the filter would walk both lists again for each row
    of the batch: 2.3 s measured for a 5,000-row backlog batch. The split's outcome is
    stubbed, with lists that count their iterations, so the cost is read, not timed."""
    h = _Rows()
    batch = _rows(3000)
    dropped = _IterationCounted([batch[7]])
    unresolved = _IterationCounted(batch[2000:])
    outcome = SplitOutcome(
        written=1999,
        dropped=dropped,
        first_dropped_error=_exc.DataError("invalid input"),
        unresolved=unresolved,
        calls=12,
        stop_reason="error",
        stop_error=TimeoutError("command_timeout"),
    )

    async def the_stubbed_split(_part: list[tuple], _write) -> SplitOutcome:
        return outcome

    monkeypatch.setattr(h, "_isolate_bad_rows", the_stubbed_split)
    calls = spy_mark_written(h, monkeypatch)

    await h._flush_split(batch, _exc.DataError("invalid input"), base_mod.time.monotonic())

    assert (dropped.iterations, unresolved.iterations) == (1, 1)
    assert len(calls) == 1
    assert_the_same_rows(calls[0], [*batch[:7], *batch[8:2000]])


async def test_write_clock_is_left_alone_by_the_split_helper(reports, monkeypatch):
    """Its other callers, Interval B/A's alert write and the night hold's held write, are
    not ``_safe_flush`` flushes: a sub-call that lands must not move the clock."""
    h = _Rows()
    calls = spy_mark_written(h, monkeypatch)

    async def write(part: list[tuple]) -> int:
        if len(part) > 1:
            raise _exc.DataError("invalid input")
        return 1

    outcome = await h._isolate_bad_rows(_rows(4), write)

    assert (outcome.written, outcome.stop_reason) == (4, "done")  # four rows landed
    assert calls == []
    assert h.last_written_at is None


async def test_a_split_holds_one_writer_slot_while_the_other_slot_writes(monkeypatch, reports):
    class _TwoWriters(_Rows):
        flush_concurrency = 2

    h = _TwoWriters()
    h.bad = {1}
    gate = asyncio.Event()

    async def hold_the_split(seqs: list[int]) -> None:
        if seqs == [0]:  # the split's first sub-call
            await gate.wait()

    h.on_call = hold_the_split
    monkeypatch.setattr(h, "_batch_size", 2)
    monkeypatch.setattr(h, "_batch_interval", 60.0)
    run = asyncio.create_task(h.run())
    try:
        await h.enqueue({"seq": 0})
        await h.enqueue({"seq": 1})
        await _until(lambda: [0] in h.calls)  # batch (0, 1) failed; its split is waiting

        await h.enqueue({"seq": 2})
        await h.enqueue({"seq": 3})
        await _until(lambda: h.written == [2, 3])  # the other writer took batch (2, 3)
        assert state.handler(h.name).lost_rows == 0  # the split has not finished

        gate.set()
        await _until(lambda: state.handler(h.name).lost_rows == 1)
    finally:
        gate.set()
        await _cancel(run)

    assert h.calls == [[0, 1], [0], [2, 3], [1]]
    assert h.written == [2, 3, 0]
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (4, 3, 1)
    _, context = _split_failure(reports)
    assert (context["batch_size"], context["sample"]) == (2, str((1,)))


# ----------------------------------------------------------------------
# The per-handler opt-in (D2)
# ----------------------------------------------------------------------

# Every concrete handler in src/handlers/, by dotted name, with the value of its
# ``isolate_bad_rows`` and the reason for it. A split calls ``_flush`` again on a subset
# of the same rows, so a handler is True only when that is safe. A new handler has to
# choose: the test below fails until it has a row here.
_ISOLATE_TABLE: dict[str, tuple[bool, str]] = {
    "handlers.flow_alerts.FlowAlertsHandler": (
        True,
        "DO NOTHING insert on ws_alert_id, no side effects",
    ),
    "handlers.off_lit_trades.OffLitTradesHandler": (
        True,
        "DO NOTHING insert, no side effects",
    ),
    "handlers.option_trades.OptionTradesHandler": (
        True,
        "sorted DO NOTHING insert on ws_trade_id; the dedupe lives in enqueue",
    ),
    "handlers.net_flow.NetFlowHandler": (
        True,
        "insert with RETURNING, plus a read and a second insert on a clash, so a row a landed "
        "write stored comes back as a repeat; then flushed_through moves forward: halves in "
        "order act as two batches",
    ),
    "handlers.gex_strike_expiry.GexStrikeExpiryHandler": (
        True,
        "dedupes inside the call, then a last-write-wins upsert: halves in order",
    ),
    "handlers.futures_blocks.FuturesBlocksHandler": (
        True,
        "by day an upsert-if-newer; at night _hold keeps the rows and returns 0",
    ),
    "handlers.interval_ba.IntervalBAHandler": (
        True,
        "sorted DO NOTHING insert of the raw ticks; _flush detaches the alerts on every call, so "
        "the first sub-call that commits its ticks writes and pushes them once; the alert write "
        "splits its own row-data failures (D6) and never raises for one",
    ),
    "handlers.interval_ba.SPYIntervalBAHandler": (True, "as IntervalBAHandler"),
    "handlers.interval_ba.SPXWIntervalBAHandler": (True, "as IntervalBAHandler"),
    "handlers.interval_ba.QQQIntervalBAHandler": (True, "as IntervalBAHandler"),
    "handlers.futures_trades.FuturesTradesHandler": (
        False,
        "takes prints: _ingest and _collect_completed move _emitted_through forward before "
        "the INSERT, so a second call drops the same prints as late and returns 0",
    ),
    "handlers.periscope.PeriscopeHandler": (
        False,
        "folds frames into snapshot state, archives and alerts; _write_job already loses one "
        "snapshot at a time",
    ),
    "handlers.iv_term_structure.SPXIvTermStructureHandler": (
        True,
        "dedupes inside the call, then a last-write-wins upsert: halves in order",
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


def test_every_handler_has_a_row_in_the_isolate_bad_rows_table():
    assert_table_has_every_handler(_ISOLATE_TABLE.keys(), flag="isolate_bad_rows", ref="D2")


@pytest.mark.parametrize("name", sorted(_ISOLATE_TABLE))
def test_each_handler_has_the_isolate_bad_rows_value_its_row_says(name):
    expected, reason = _ISOLATE_TABLE[name]

    assert handler_classes()[name].isolate_bad_rows is expected, (
        f"{name} must have isolate_bad_rows = {expected}: {reason}"
    )


# A held write that fails on row data is split by calling ``_write_rows`` again on halves
# of the held rows, whatever ``isolate_bad_rows`` says (D5). So every NightHoldHandler
# user's ``_write_rows`` must be safe to call again on a subset of the same rows, in order.
# Each user here was checked against that, for the reason given.
_NIGHT_HOLD_USERS: dict[str, str] = {
    "handlers.futures_blocks.FuturesBlocksHandler": (
        "one bulk_upsert_if_newer on reported_at: halves in order keep the newest row"
    ),
    "handlers.futures_trades.FuturesTradesHandler": (
        "one DO NOTHING insert of completed bars; the prints were taken before the hold"
    ),
}


def test_the_night_hold_users_are_the_two_whose_write_rows_may_be_split():
    found = {name for name, cls in handler_classes().items() if issubclass(cls, NightHoldHandler)}

    assert found == _NIGHT_HOLD_USERS.keys(), (
        f"the NightHoldHandler users changed: {sorted(found ^ _NIGHT_HOLD_USERS.keys())}. "
        "A held write that fails on row data is split by calling _write_rows again on "
        "halves of the held rows (D5), so check a new user's _write_rows against that "
        "contract (safe to call again on a subset of the same rows, in order) before it "
        "joins _NIGHT_HOLD_USERS, with the reason."
    )


async def test_flow_alerts_loses_only_the_bad_alert_among_twenty_good_ones(reports, monkeypatch):
    """End to end through the real handler: only ``db`` is replaced.

    Twenty good alerts and one the table rejects, in the middle of the batch. The
    insert raises asyncpg's ``DataError`` whenever the rows it gets hold that alert,
    as a value the bind cannot encode would.
    """
    h = FlowAlertsHandler()
    sample = json.loads(
        (Path(__file__).parent / "fixtures" / "flow_alerts_sample.json").read_text()
    )
    ids = [UUID(int=n + 1) for n in range(21)]
    rows = [h._transform({**sample, "id": str(alert_id)}) for alert_id in ids]
    assert None not in rows
    bad_id = ids[13]
    id_at = _FLOW_ALERT_COLUMNS.index("ws_alert_id")
    calls: list[list[UUID]] = []  # the alert ids each insert call received
    written: list[UUID] = []
    raised: list[tuple[list[UUID], BaseException]] = []

    async def insert(*, table, columns, rows, conflict_cols):
        assert (table, columns, conflict_cols) == (
            "ws_flow_alerts",
            _FLOW_ALERT_COLUMNS,
            ["ws_alert_id"],
        )
        alert_ids = [row[id_at] for row in rows]
        calls.append(alert_ids)
        if bad_id in alert_ids:
            raised.append((alert_ids, _exc.DataError("invalid input for the bad alert")))
            raise raised[-1][1]
        written.extend(alert_ids)
        return len(rows)

    monkeypatch.setattr(db, "bulk_insert_ignore_conflict", insert)

    await h._safe_flush(rows)

    assert written == [alert_id for alert_id in ids if alert_id != bad_id]  # arrival order
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (21, 20, 1)
    exc, context = _split_failure(reports, channel="flow-alerts")
    (own_error,) = [error for alert_ids, error in raised if alert_ids == [bad_id]]
    assert exc is own_error  # the dropped alert's own error, not the batch-wide one
    assert (context["batch_size"], context["lost_rows"], context["stop_reason"]) == (21, 1, "done")
    assert context["sample"] == str(rows[13])[:500]
    assert context["split_calls"] == len(calls) - 1
    assert context["split_calls"] <= 2 * math.ceil(math.log2(21))  # 10


# Some handlers are safe to split on more than a DO NOTHING insert: GexStrikeExpiry and
# the IV handlers on a last-write-wins upsert after their own dedupe, NetFlow on how
# ``flushed_through`` moves. Each runs through the real handler with only ``db`` replaced,
# so a later change to its ``_flush`` trips a test here (one test for the IV handlers,
# which share theirs).

_GEX_DAY = date(2026, 12, 16)  # ``handlers.gex_strike_expiry._today_et``, pinned
_GEX_TS_MS = int(datetime(2026, 12, 11, 14, 31, 30, tzinfo=UTC).timestamp() * 1000)


async def test_gex_strike_expiry_split_leaves_the_last_good_write_per_key(reports, monkeypatch):
    """Ten writes over four keys, two of them bad: the stored value per key is its last
    good write.

    The bad writes sit in the middle of key 5200's writes, so a later good write must win,
    and last among key 5400's, so an earlier good write must survive: ``_flush`` dedupes
    inside the call, keeping the last row, so a half whose last row for a key is the bad
    one fails whole and is halved again. The fake upsert is Postgres's: it refuses two rows
    of one key in a call (``CardinalityViolationError``, as ``ON CONFLICT DO UPDATE``
    does) and keeps the last value written per key across calls. A NUL character in a
    row's payload is what the JSONB column rejects (22P05).
    """
    monkeypatch.setattr("handlers.gex_strike_expiry._today_et", lambda: _GEX_DAY)
    h = GexStrikeExpiryHandler()
    # (strike, call_gamma_oi, bad), in arrival order.
    writes = [
        ("5100", "1", False),
        ("5200", "1", False),
        ("5200", "2", True),  # bad, with later writes to its key
        ("5300", "1", False),
        ("5100", "2", False),
        ("5300", "2", False),
        ("5200", "3", False),  # key 5200's last good write
        ("5100", "3", False),
        ("5400", "1", False),  # key 5400's last good write
        ("5400", "2", True),  # bad, and the last write to its key
    ]
    rows = [
        h._transform(
            {
                "ticker": "SPX",
                "expiry": _GEX_DAY.isoformat(),
                "timestamp": _GEX_TS_MS,
                "strike": strike,
                "call_gamma_oi": value,
                "note": "a\x00b" if bad else "ab",
            }
        )
        for strike, value, bad in writes
    ]
    assert None not in rows
    key_at = [_GEX_COLUMNS.index(name) for name in ("ticker", "expiry", "strike", "ts_minute")]
    value_at = _GEX_COLUMNS.index("call_gamma_oi")
    payload_at = _GEX_COLUMNS.index("raw_payload")
    stored: dict[tuple, str] = {}  # key -> the last value written
    calls: list[int] = []  # rows each upsert call received

    async def upsert(*, table, columns, rows, conflict_cols):
        assert (table, columns, conflict_cols) == (
            "ws_gex_strike_expiry",
            _GEX_COLUMNS,
            ["ticker", "expiry", "strike", "ts_minute"],
        )
        keys = [tuple(row[at] for at in key_at) for row in rows]
        calls.append(len(rows))
        if len(set(keys)) != len(keys):
            raise _exc.CardinalityViolationError(
                "ON CONFLICT DO UPDATE command cannot affect row a second time"
            )
        if any("\x00" in row[payload_at]["note"] for row in rows):
            raise _exc.UntranslatableCharacterError("unsupported Unicode escape sequence")
        stored.update({key: str(row[value_at]) for key, row in zip(keys, rows, strict=True)})
        return len(rows)

    monkeypatch.setattr(db, "bulk_upsert_replace", upsert)

    await h._safe_flush(rows)

    by_strike = {str(key[2]): value for key, value in stored.items()}
    assert by_strike == {"5100": "3", "5200": "3", "5300": "2", "5400": "1"}
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.lost_rows) == (10, 2)  # only the two bad rows
    _, context = _split_failure(reports, channel="gex_strike_expiry")
    assert (context["batch_size"], context["lost_rows"], context["stop_reason"]) == (10, 2, "done")
    assert context["sample"] == str(rows[2])[:500]  # the first row dropped
    assert len(calls) > 1  # it did split


@pytest.mark.parametrize(
    ("bad", "mark"),
    [(7, 6), (3, 7)],
    ids=["newest-row-dropped", "middle-row-dropped"],
)
async def test_net_flow_split_moves_the_mark_to_the_newest_row_written(
    reports, monkeypatch, bad, mark
):
    """Eight ticks a second apart, one the insert refuses. ``flushed_through`` is the
    stamp of the newest tick actually written. When the dropped tick is the newest, it
    must not move the mark: the first call, which held it, failed and left the mark
    alone, and so does the sub-call that drops it."""
    h = NetFlowHandler()
    first = datetime(2026, 12, 11, 14, 30, 0, tzinfo=UTC)
    rows = [
        h._transform(
            {
                "ticker": "SPY",
                "net_call_prem": "1716.00",
                "net_call_vol": 6,
                "net_put_prem": "1990.00",
                "net_put_vol": 17,
                "time": int((first + timedelta(seconds=i)).timestamp() * 1000),
            }
        )
        for i in range(8)
    ]
    assert None not in rows
    ts_at = _NET_FLOW_COLUMNS.index("ts")
    vol_at = _NET_FLOW_COLUMNS.index("net_call_vol")
    # An integer column cannot hold this: asyncpg's bind refuses it (DataError).
    # `_transform` now bounds the volume, so the row is built by hand: it is what an
    # insert is handed when some other cause makes it refuse one row of a batch.
    rows[bad] = (*rows[bad][:vol_at], 10**12, *rows[bad][vol_at + 1 :])
    written: list[datetime] = []

    async def insert(*, table, columns, rows, conflict_cols):
        assert (table, columns, conflict_cols) == (
            "ws_net_flow_per_ticker",
            _NET_FLOW_COLUMNS,
            ["ticker", "ts"],
        )
        if any(row[vol_at] > 2**31 - 1 for row in rows):
            raise _exc.DataError("invalid input for query argument: value out of int32 range")
        written.extend(row[ts_at] for row in rows)
        ticker_at = _NET_FLOW_COLUMNS.index("ticker")
        return {(row[ticker_at], row[ts_at]) for row in rows}

    monkeypatch.setattr(db, "bulk_insert_returning_keys", insert)
    assert h.flushed_through is None

    await h._safe_flush(rows)

    assert written == [row[ts_at] for i, row in enumerate(rows) if i != bad]  # arrival order
    assert h.flushed_through == rows[mark][ts_at] == max(written)
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (8, 7, 1)
    _, context = _split_failure(reports, channel="net_flow")
    assert (context["batch_size"], context["lost_rows"], context["stop_reason"]) == (8, 1, "done")
    assert context["sample"] == str(rows[bad])[:500]


@pytest.mark.parametrize("bad_row_is", ["a lead", "a follower, after the leads landed"])
async def test_net_flow_split_separating_a_lead_and_its_follower_stores_both_once(
    reports, monkeypatch, bad_row_is
):
    """Review Focus 2: a split halves a batch so a lead and the follower of its millisecond
    land in different sub-calls, and each is stored once.

    The bad row is refused by the insert. Either it is a lead, so the first call stores
    nothing and the split's left half stores the lead; or it is a follower, so the first
    call's lead insert already stored both leads when its second insert failed, and the
    halves find them as repeats.
    """
    h = NetFlowHandler()
    first = int(datetime(2026, 12, 11, 14, 30, 0, tzinfo=UTC).timestamp() * 1000)

    def tick(offset_ms: int, ncv: int) -> tuple:
        row = h._transform(
            {
                "ticker": "SPY",
                "net_call_prem": "1716.00",
                "net_call_vol": ncv,
                "net_put_prem": "1990.00",
                "net_put_vol": 17,
                "time": first + offset_ms,
            }
        )
        assert row is not None
        return row

    lead, other, follower = tick(1000, 1), tick(0, 2), tick(1000, 3)
    # The bad row sits last, in the follower's half. An integer column cannot hold it, so
    # asyncpg's bind refuses it (DataError); `_transform` now bounds the volume, so it is
    # built by hand.
    bad = tick(2000 if bad_row_is == "a lead" else 0, 4)
    vol_at = _NET_FLOW_COLUMNS.index("net_call_vol")
    bad = (*bad[:vol_at], 10**12, *bad[vol_at + 1 :])
    store = FakeNetFlowDb()
    store.install(monkeypatch)

    def refuse_the_bad_row(_call: int, rows: list[tuple]) -> None:
        if any(row[vol_at] > 2**31 - 1 for row in rows):
            raise _exc.DataError("invalid input for query argument: value out of int32 range")

    store.before_insert = refuse_the_bad_row

    await h._safe_flush([lead, other, follower, bad])

    ts_at = _NET_FLOW_COLUMNS.index("ts")
    assert sorted((ts, row["net_call_vol"]) for (_, ts), row in store.stored.items()) == [
        (other[ts_at], 2),
        (lead[ts_at], 1),
        (lead[ts_at] + timedelta(microseconds=1), 3),
    ]
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.lost_rows) == (4, 1)
    assert (metrics.same_ms_kept, metrics.same_ms_lost) == (1, 0)
    # The leads that landed in the failed first call are repeats in the left half.
    assert metrics.same_ms_repeats == (0 if bad_row_is == "a lead" else 2)
    assert metrics.write_count == (3 if bad_row_is == "a lead" else 1)
    _, context = _split_failure(reports, channel="net_flow")
    assert (context["batch_size"], context["lost_rows"], context["stop_reason"]) == (4, 1, "done")
    assert context["sample"] == str(bad)[:500]


async def test_an_iv_handler_split_loses_only_the_bad_row(reports, monkeypatch):
    """Six rows of one minute over four expiries, one of them refused by the table.

    Two expiries are written twice. 01-15's writes are side by side, so one half holds both:
    ``_flush`` must dedupe inside the call (the fake upsert is Postgres's and refuses two
    rows of one key) and keep the later one. 02-19's writes fall in different halves, so the
    halves must be written in order. Only the bad row is lost.
    """
    h = SPXIvTermStructureHandler()
    received = datetime(2027, 1, 4, 16, 0, 30, tzinfo=UTC)  # 10:00:30 CT, made up
    # (expiry, volatility), in arrival order.
    writes = [
        ("2027-01-15", 0.15),
        ("2027-01-15", 0.16),
        ("2027-02-19", 0.17),
        ("2027-03-19", 0.99),  # the row the table refuses
        ("2027-04-16", 0.18),
        ("2027-02-19", 0.19),
    ]
    rows = [
        h._build_row(
            {"expiry": expiry, "volatility": vol, "implied_move": 40.5, "implied_move_perc": 0.007},
            received,
        )
        for expiry, vol in writes
    ]
    assert None not in rows
    expiry_at = h._COLUMNS.index("expiry")
    vol_at = h._COLUMNS.index("volatility")
    stored: dict[date, float] = {}

    async def upsert(*, table, columns, rows, conflict_cols):
        assert (table, columns, conflict_cols) == (
            "ws_iv_term_structure",
            h._COLUMNS,
            ["ticker", "ts_minute", "expiry"],
        )
        if len({row[expiry_at] for row in rows}) != len(rows):
            raise _exc.CardinalityViolationError(
                "ON CONFLICT DO UPDATE command cannot affect row a second time"
            )
        if any(row[vol_at] == 0.99 for row in rows):
            raise _exc.DataError("invalid input for the refused row")
        stored.update({row[expiry_at]: row[vol_at] for row in rows})
        return len(rows)

    monkeypatch.setattr(db, "bulk_upsert_replace", upsert)

    await h._safe_flush(rows)

    assert stored == {date(2027, 1, 15): 0.16, date(2027, 2, 19): 0.19, date(2027, 4, 16): 0.18}
    metrics = state.handler(h.name)
    assert (metrics.write_attempted, metrics.lost_rows) == (6, 1)
    _, context = _split_failure(reports, channel="iv_term_structure:SPX")
    assert (context["batch_size"], context["lost_rows"], context["stop_reason"]) == (6, 1, "done")
    assert context["sample"] == str(rows[3])[:500]
