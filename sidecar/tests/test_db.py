"""Tests for sidecar/src/db.py, the /health database probe.

One probe opens a fresh connection with every timeout set, runs
SET LOCAL statement_timeout and SELECT 1 in one transaction, and closes the
connection. A wall-clock bound covers a server that stops answering. One probe
runs at a time, a result under 5 s old is reused, and a failure reaches Sentry
at most once per 10 minutes.

Mock strategy:
- conftest.py replaces psycopg2 with a stub whose connect() raises, so an
  unpatched call fails the run. Each test patches psycopg2.connect itself.
- Sentry runs through the `sentry_events` in-memory fixture.
- A fake clock stands in for `db.monotonic` where a test spans seconds. The
  wall-clock bound is shrunk for the tests that wait on it, never slept
  through, and a connect that blocks waits on an Event the test sets.
"""

from __future__ import annotations

import sys
import threading
import time
from collections.abc import Iterator
from typing import NamedTuple
from unittest.mock import MagicMock, call

import psycopg2
import pytest

import db

PROBE_THREAD = "db-probe"


class OperationalError(Exception):
    """Stand-in for psycopg2.OperationalError (the driver is mocked)."""


class GuardBlockError(BaseException):
    """Stands in for the no-database guard's block: not an Exception."""


class _Clock:
    """A clock the test moves by hand."""

    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _Blocked(NamedTuple):
    connect: MagicMock
    gate: threading.Event
    entered: threading.Event


def _probe_threads() -> list[threading.Thread]:
    return [t for t in threading.enumerate() if t.name == PROBE_THREAD]


@pytest.fixture(autouse=True)
def _fresh_probe_state(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every test starts with no probe in flight and no result."""
    monkeypatch.setattr(db, "_state", db._ProbeState())


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> _Clock:
    fake = _Clock()
    monkeypatch.setattr(db, "monotonic", fake)
    return fake


@pytest.fixture
def connect(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    """psycopg2.connect, patched to return a connection whose cursor answers."""
    mock = MagicMock(name="connect", return_value=MagicMock(name="connection"))
    monkeypatch.setattr(psycopg2, "connect", mock)
    return mock


def _cursor(connect: MagicMock) -> MagicMock:
    return connect.return_value.cursor.return_value.__enter__.return_value


def _fail_every_connect(connect: MagicMock) -> None:
    """Make each connect raise a NEW error.

    The SDK drops an exception object it is given twice in a row, so one shared
    instance would hide a second report from these tests.
    """

    def refuse(*_args: object, **_kwargs: object) -> MagicMock:
        raise OperationalError("could not connect to server")

    connect.side_effect = refuse


@pytest.fixture
def blocked_connect(monkeypatch: pytest.MonkeyPatch) -> Iterator[_Blocked]:
    """A connect that blocks until the test opens the gate.

    The wait has its own 10 s bound, and the teardown opens the gate and joins
    the probe thread, so a failed test leaves nothing running.
    """
    gate = threading.Event()
    entered = threading.Event()
    connection = MagicMock(name="connection")

    def block(*_args: object, **_kwargs: object) -> MagicMock:
        entered.set()
        gate.wait(timeout=10)
        return connection

    mock = MagicMock(name="connect", side_effect=block)
    monkeypatch.setattr(psycopg2, "connect", mock)
    yield _Blocked(mock, gate, entered)
    gate.set()
    for thread in _probe_threads():
        thread.join(timeout=5)


# ---------------------------------------------------------------------------
# The probe itself
# ---------------------------------------------------------------------------


class TestProbeQuery:
    def test_connects_with_every_timeout_and_without_the_query_string(
        self, monkeypatch: pytest.MonkeyPatch, connect: MagicMock
    ) -> None:
        """A fresh connection per probe. The DSN loses its query string (Neon's
        pooler rejects startup options), and the timeouts are keyword
        arguments: connect_timeout for the handshake, tcp_user_timeout for a
        peer that stops acknowledging, and keepalives for a silent drop."""
        fake_config = MagicMock()
        fake_config.settings.database_url = "postgresql://u:p@host/db?sslmode=require"
        monkeypatch.setitem(sys.modules, "config", fake_config)

        assert db.is_db_healthy() is True

        connect.assert_called_once_with(
            "postgresql://u:p@host/db",
            sslmode="require",
            connect_timeout=3,
            keepalives=1,
            keepalives_idle=30,
            keepalives_interval=10,
            keepalives_count=5,
            tcp_user_timeout=5000,
        )

    def test_sets_the_statement_timeout_before_select_one_in_one_transaction(
        self, connect: MagicMock
    ) -> None:
        assert db.is_db_healthy() is True

        connection = connect.return_value
        assert _cursor(connect).execute.call_args_list == [
            call("SET LOCAL statement_timeout = '2s'"),
            call("SELECT 1"),
        ]
        # One cursor on one connection, and no autocommit: SET LOCAL only
        # holds inside the transaction the SELECT runs in.
        connection.cursor.assert_called_once()
        assert connection.autocommit is not True

    def test_closes_the_connection_when_the_probe_passes(
        self, connect: MagicMock
    ) -> None:
        assert db.is_db_healthy() is True
        # The transaction ends on purpose, then the connection is closed.
        connect.return_value.commit.assert_called_once_with()
        connect.return_value.close.assert_called_once_with()

    def test_closes_the_connection_when_the_query_fails(
        self, connect: MagicMock
    ) -> None:
        _cursor(connect).execute.side_effect = OperationalError(
            "canceling statement due to statement timeout"
        )

        assert db.is_db_healthy() is False

        connect.return_value.commit.assert_not_called()
        connect.return_value.close.assert_called_once_with()

    def test_a_connect_that_fails_has_nothing_to_close(
        self, connect: MagicMock
    ) -> None:
        connect.side_effect = OperationalError("could not connect to server")

        assert db.is_db_healthy() is False

        connect.return_value.close.assert_not_called()

    @pytest.mark.parametrize(
        "name",
        [
            "get_conn",
            "get_pool",
            "_getconn_with_timeout",
            "PoolTimeoutError",
            "verify_connection",
            "drain_pool",
            "DEFAULT_GETCONN_TIMEOUT_S",
            "SLOW_GETCONN_WARNING_MS",
            "HEALTH_PROBE_TIMEOUT_S",
        ],
    )
    def test_the_pool_is_gone(self, name: str) -> None:
        assert not hasattr(db, name)


# ---------------------------------------------------------------------------
# Reusing a result
# ---------------------------------------------------------------------------


class TestResultReuse:
    def test_a_result_under_five_seconds_old_is_returned_without_probing(
        self, clock: _Clock, connect: MagicMock
    ) -> None:
        assert db.is_db_healthy() is True
        assert connect.call_count == 1

        clock.advance(4.999)
        assert db.is_db_healthy() is True
        assert connect.call_count == 1

        # Five seconds old is no longer reused.
        clock.advance(0.001)
        assert db.is_db_healthy() is True
        assert connect.call_count == 2

    def test_a_failed_result_is_reused_too(
        self, clock: _Clock, connect: MagicMock, sentry_events
    ) -> None:
        transport = sentry_events()
        connect.side_effect = OperationalError("could not connect to server")

        assert db.is_db_healthy() is False
        clock.advance(1)
        assert db.is_db_healthy() is False

        assert connect.call_count == 1
        assert len(transport.events()) == 1


# ---------------------------------------------------------------------------
# One probe at a time
# ---------------------------------------------------------------------------


class TestOneProbeAtATime:
    def test_ten_concurrent_calls_make_one_connect(
        self, monkeypatch: pytest.MonkeyPatch, blocked_connect: _Blocked
    ) -> None:
        """The connect blocks until every caller is inside is_db_healthy, so
        nine of them must find the first one's probe in flight and wait on it.

        Each caller reads the clock once under the probe lock, which is how
        the test knows it is inside; the worker thread's own reads don't count.
        """
        callers = 10
        inside: set[str] = set()
        all_inside = threading.Event()
        guard = threading.Lock()

        def clock() -> float:
            name = threading.current_thread().name
            if name.startswith("caller-"):
                with guard:
                    inside.add(name)
                    if len(inside) == callers:
                        all_inside.set()
            return 1000.0

        monkeypatch.setattr(db, "monotonic", clock)
        results: list[bool] = []
        threads = [
            threading.Thread(
                target=lambda: results.append(db.is_db_healthy()), name=f"caller-{i}"
            )
            for i in range(callers)
        ]
        for thread in threads:
            thread.start()

        assert all_inside.wait(timeout=5)
        assert blocked_connect.entered.wait(timeout=5)
        blocked_connect.gate.set()
        for thread in threads:
            thread.join(timeout=5)

        assert not any(thread.is_alive() for thread in threads)
        assert results == [True] * callers
        assert blocked_connect.connect.call_count == 1


# ---------------------------------------------------------------------------
# The wall-clock bound
# ---------------------------------------------------------------------------


class TestWallClockBound:
    def test_a_blocked_connect_answers_false_within_the_bound(
        self,
        monkeypatch: pytest.MonkeyPatch,
        blocked_connect: _Blocked,
        sentry_events,
    ) -> None:
        transport = sentry_events()
        monkeypatch.setattr(db, "PROBE_WALL_S", 0.2)

        started = time.perf_counter()
        assert db.is_db_healthy() is False
        elapsed = time.perf_counter() - started

        # The gate would hold the connect for 10 s: the answer came from the bound.
        assert elapsed < 5
        # The probe thread has, or soon will have, entered the blocked connect.
        assert blocked_connect.entered.wait(timeout=5)
        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "TimeoutError"

    def test_a_second_call_while_the_connect_is_blocked_makes_no_new_connect(
        self,
        monkeypatch: pytest.MonkeyPatch,
        blocked_connect: _Blocked,
        sentry_events,
    ) -> None:
        """With result reuse off, the second call has only the in-flight probe
        to look at, which has outlived the bound. It answers False at once,
        files nothing more, and starts no second connection. Once the stuck
        probe ends, the next call probes again."""
        transport = sentry_events()
        monkeypatch.setattr(db, "PROBE_WALL_S", 0.5)
        monkeypatch.setattr(db, "RESULT_TTL_S", 0)

        assert db.is_db_healthy() is False
        assert blocked_connect.entered.wait(timeout=5)
        started = time.perf_counter()
        assert db.is_db_healthy() is False
        # Not another full bound: the probe is already past it.
        assert time.perf_counter() - started < 0.4

        assert blocked_connect.connect.call_count == 1
        assert len(transport.events()) == 1

        blocked_connect.gate.set()
        for thread in _probe_threads():
            thread.join(timeout=5)
        assert not _probe_threads()

        assert db.is_db_healthy() is True
        assert blocked_connect.connect.call_count == 2

    def test_a_probe_that_ends_after_the_bound_is_still_a_failure(
        self, monkeypatch: pytest.MonkeyPatch, blocked_connect: _Blocked
    ) -> None:
        """The probe was already called a failure when the bound ran out. It
        finishing later, and well, does not turn that into a pass."""
        monkeypatch.setattr(db, "PROBE_WALL_S", 0.2)

        assert db.is_db_healthy() is False
        blocked_connect.gate.set()
        for thread in _probe_threads():
            thread.join(timeout=5)
        assert not _probe_threads()

        assert db.is_db_healthy() is False
        assert blocked_connect.connect.call_count == 1

    def test_a_probe_that_stays_stuck_is_reported_again_after_ten_minutes_and_not_before(
        self,
        monkeypatch: pytest.MonkeyPatch,
        clock: _Clock,
        blocked_connect: _Blocked,
        sentry_events,
    ) -> None:
        """A connect that fails fast files an event every 10 minutes. A probe
        that stays stuck must not go silent after its first TimeoutError, so
        a call that finds it still holding the slot reports it again, once the
        10 minutes since the last report have passed and not before."""
        transport = sentry_events()
        monkeypatch.setattr(db, "PROBE_WALL_S", 0.2)

        assert db.is_db_healthy() is False  # t = 1000: the bound runs out
        assert blocked_connect.entered.wait(timeout=5)
        assert len(transport.events()) == 1

        clock.now = 1599.9  # reuse window over, 10 minutes not yet
        assert db.is_db_healthy() is False
        assert len(transport.events()) == 1

        clock.now = 1600.0
        assert db.is_db_healthy() is False
        events = transport.events()
        assert len(events) == 2

        clock.now = 2199.9
        assert db.is_db_healthy() is False
        assert len(transport.events()) == 2

        clock.now = 2200.0
        assert db.is_db_healthy() is False
        events = transport.events()
        assert len(events) == 3

        # Each re-report has the same type and a fixed message, so Sentry
        # groups them into one issue (an exception that is built and never
        # raised has no stack to group on, and its text is part of the key).
        # How long the probe has been stuck rides in the event's extras.
        for event, stuck_for_s in ((events[1], 600), (events[2], 1200)):
            stuck = event["exception"]["values"][0]
            assert stuck["type"] == "TimeoutError"
            assert stuck["value"] == "database probe stuck"
            assert event["extra"]["stuck_for_s"] == stuck_for_s
            assert event["tags"] == {"component": "db", "check": "health_probe"}
        # Through all of it, the one stuck connection is the only one.
        assert blocked_connect.connect.call_count == 1


# ---------------------------------------------------------------------------
# Reporting
# ---------------------------------------------------------------------------


class TestFailureReporting:
    def test_a_connect_that_raises_answers_false_and_files_one_event(
        self, connect: MagicMock, sentry_events
    ) -> None:
        transport = sentry_events()
        connect.side_effect = OperationalError("could not connect to server")

        assert db.is_db_healthy() is False

        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "OperationalError"
        assert event["tags"] == {"component": "db", "check": "health_probe"}

    def test_a_probe_that_passes_files_nothing(
        self, connect: MagicMock, sentry_events
    ) -> None:
        transport = sentry_events()

        assert db.is_db_healthy() is True

        assert transport.events() == []

    def test_a_second_failure_inside_ten_minutes_files_none(
        self, clock: _Clock, connect: MagicMock, sentry_events
    ) -> None:
        transport = sentry_events()
        _fail_every_connect(connect)

        assert db.is_db_healthy() is False  # t = 1000: reported
        clock.now = 1000.0 + db.RESULT_TTL_S
        assert db.is_db_healthy() is False  # a fresh probe, not reported
        clock.now = 1599.9
        assert db.is_db_healthy() is False  # still inside the 10 minutes

        assert connect.call_count == 3
        assert len(transport.events()) == 1

    def test_a_failure_ten_minutes_after_the_last_report_is_reported_again(
        self, clock: _Clock, connect: MagicMock, sentry_events
    ) -> None:
        transport = sentry_events()
        _fail_every_connect(connect)

        assert db.is_db_healthy() is False  # t = 1000: reported
        clock.now = 1600.0
        assert db.is_db_healthy() is False

        assert len(transport.events()) == 2

    def test_a_failure_after_a_success_files_one_inside_the_window(
        self, clock: _Clock, connect: MagicMock, sentry_events
    ) -> None:
        """The first failure after a success is always reported, even a minute
        after the last report."""
        transport = sentry_events()
        connection = connect.return_value
        connect.side_effect = [
            OperationalError("first outage"),
            connection,
            OperationalError("second outage"),
        ]

        assert db.is_db_healthy() is False
        clock.advance(db.RESULT_TTL_S)
        assert db.is_db_healthy() is True
        clock.advance(db.RESULT_TTL_S)
        assert db.is_db_healthy() is False

        first, second = transport.events()
        assert first["exception"]["values"][0]["value"] == "first outage"
        assert second["exception"]["values"][0]["value"] == "second outage"

    def test_a_query_that_fails_is_reported_like_a_connect_that_fails(
        self, connect: MagicMock, sentry_events
    ) -> None:
        transport = sentry_events()
        _cursor(connect).execute.side_effect = OperationalError("statement timeout")

        assert db.is_db_healthy() is False

        (event,) = transport.events()
        assert event["exception"]["values"][0]["value"] == "statement timeout"


# ---------------------------------------------------------------------------
# What the probe must not swallow, or leave stuck
# ---------------------------------------------------------------------------


class TestBaseExceptionAndThreadStart:
    def test_a_base_exception_reaches_the_caller_and_is_not_kept(
        self, connect: MagicMock
    ) -> None:
        """The no-database guard raises a BaseException from connect(). The
        probe runs on another thread, so it hands the exception back to the
        caller rather than swallow it. Nothing is cached, and no probe is left
        in flight."""
        connect.side_effect = GuardBlockError("tests must not connect to a database")

        with pytest.raises(GuardBlockError):
            db.is_db_healthy()

        assert db._state.probe is None
        assert db._state.ok is None
        connect.side_effect = None
        assert db.is_db_healthy() is True

    def test_a_thread_that_cannot_start_is_a_failure_and_not_a_stuck_probe(
        self,
        monkeypatch: pytest.MonkeyPatch,
        clock: _Clock,
        connect: MagicMock,
        sentry_events,
    ) -> None:
        transport = sentry_events()

        class NoThreads:
            def __init__(self, *_args: object, **_kwargs: object) -> None:
                pass

            def start(self) -> None:
                raise RuntimeError("can't start new thread")

        with monkeypatch.context() as patched:
            patched.setattr(db, "Thread", NoThreads)
            assert db.is_db_healthy() is False

        connect.assert_not_called()
        assert db._state.probe is None
        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "RuntimeError"

        # Threads work again: the next call, past the reuse window, probes.
        clock.advance(db.RESULT_TTL_S)
        assert db.is_db_healthy() is True
        connect.assert_called_once()
