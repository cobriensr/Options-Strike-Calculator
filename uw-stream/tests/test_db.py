"""Unit tests for src/db.py: pool sizing, the boot check and the pool close.

The pool is ``min_size=0, max_size=10``. The ceiling matches the daemon's
handler concurrency: 5 channels (flow_alerts, option_trades,
gex_strike_expiry, off_lit_trades, net_flow) each potentially flushing in
parallel, plus headroom for the health-check connection and any manual ad-hoc
query. The floor is 0 so Neon can suspend its compute when nothing writes:
asyncpg 0.32's floor maintenance reconnects on every suspend, and a floor
connection is exempt from the 300 s inactive close (spec:
docs/superpowers/specs/2026-11-16-uw-stream-pool-floor.md).

With no floor, ``create_pool`` opens no connection, so ``init_pool`` runs
``SELECT 1`` to keep a bad DATABASE_URL failing at boot and to wait out a Neon
outage: one attempt per try, a pause between tries, and a return of None once
the stop event is set.
"""

from __future__ import annotations

import asyncio
import errno
import gc
import itertools
import logging
import socket
import ssl
from collections.abc import Sequence
from contextlib import asynccontextmanager, suppress
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, create_autospec, patch

import asyncpg
import pytest

import db


@pytest.fixture(autouse=True)
def _reset_pool_singleton():
    """Each test starts with a fresh _pool=None so init_pool() runs."""
    saved = db._pool
    db._pool = None
    yield
    db._pool = saved


def _fake_pool() -> MagicMock:
    """A pool double for tests that patch ``db.fetch``: ``init_pool`` itself only
    calls ``terminate`` (sync) on a failed check, never ``close``. ``close`` is an
    ``AsyncMock`` so a test can assert it was not awaited.
    """
    pool = MagicMock()
    pool.close = AsyncMock()
    return pool


def _pool_with_conn(conn: MagicMock) -> MagicMock:
    """A pool double for tests that run the real ``fetch``: ``acquire()`` is an
    async context manager yielding ``conn``, as asyncpg's is.
    """

    @asynccontextmanager
    async def _acquire():
        yield conn

    pool = MagicMock()
    pool.acquire = MagicMock(side_effect=_acquire)
    pool.close = AsyncMock()
    return pool


def _conn(*fetch_results) -> MagicMock:
    """A connection double whose ``fetch`` yields ``fetch_results`` in order
    (an exception instance is raised).
    """
    conn = MagicMock()
    conn.fetch = AsyncMock(side_effect=list(fetch_results))
    return conn


@pytest.mark.asyncio
async def test_pool_size_supports_handler_count():
    """``init_pool`` must request min=0/max=10: the ceiling keeps 5 handlers +
    health check + manual queries from starving the pool, and the zero floor
    lets Neon suspend.
    """
    fake_pool = _fake_pool()
    create_pool_mock = AsyncMock(return_value=fake_pool)

    with patch("db.asyncpg.create_pool", create_pool_mock), patch("db.fetch", AsyncMock()):
        result = await db.init_pool(stop=asyncio.Event())

    assert result is fake_pool
    create_pool_mock.assert_awaited_once()
    kwargs = create_pool_mock.await_args.kwargs
    assert kwargs["min_size"] == 0
    assert kwargs["max_size"] == 10


@pytest.mark.asyncio
async def test_pool_is_created_with_a_no_op_reset():
    """asyncpg's default reset costs one round trip to Neon on every release (about
    20 ms, a fifth of a one-chunk flush's five). The pool is made with ``reset=`` the no-op
    ``db._no_reset``: asyncpg still rolls back an open transaction before it calls the
    reset, and ``tests/test_no_session_state.py`` pins that nothing in ``src/`` leaves
    session state for a reset to clear (spec: docs/superpowers/specs/
    2026-12-21-uw-stream-tier2-design.md, P4 step 2).
    """
    create_pool_mock = AsyncMock(return_value=_fake_pool())

    with patch("db.asyncpg.create_pool", create_pool_mock), patch("db.fetch", AsyncMock()):
        await db.init_pool(stop=asyncio.Event())

    assert create_pool_mock.await_args.kwargs["reset"] is db._no_reset


@pytest.mark.asyncio
async def test_pool_is_created_with_the_size_limit_the_flush_gate_reads():
    """``_insert_chunks_with_retry`` runs a single INSERT statement without a transaction
    only when asyncpg will name and cache it, which is when its text is at most
    ``max_cacheable_statement_size`` characters. The pool is told that size from the
    one constant the gate reads, so the two cannot drift apart."""
    create_pool_mock = AsyncMock(return_value=_fake_pool())

    with patch("db.asyncpg.create_pool", create_pool_mock), patch("db.fetch", AsyncMock()):
        await db.init_pool(stop=asyncio.Event())

    kwargs = create_pool_mock.await_args.kwargs
    assert kwargs["max_cacheable_statement_size"] == db.MAX_CACHEABLE_STATEMENT_SIZE


def test_the_cacheable_size_is_asyncpgs_own_default_and_never_zero():
    """15 KiB is asyncpg 0.32.0's default. Zero would mean "every statement is cached"
    to asyncpg, which the gate's plain ``<=`` does not mirror."""
    assert db.MAX_CACHEABLE_STATEMENT_SIZE == 15 * 1024


@pytest.mark.asyncio
async def test_the_no_op_reset_sends_nothing_to_the_connection():
    conn = AsyncMock()  # a call on it is awaitable, so a statement sent is recorded, not raised

    assert await db._no_reset(conn) is None

    assert conn.mock_calls == []


@pytest.mark.asyncio
async def test_init_pool_is_idempotent():
    """Subsequent calls return the same pool without recreating it."""
    fake_pool = _fake_pool()
    create_pool_mock = AsyncMock(return_value=fake_pool)

    with patch("db.asyncpg.create_pool", create_pool_mock), patch("db.fetch", AsyncMock()):
        first = await db.init_pool(stop=asyncio.Event())
        second = await db.init_pool(stop=asyncio.Event())

    assert first is second
    # Only the first call hit asyncpg.create_pool.
    assert create_pool_mock.await_count == 1


@pytest.mark.asyncio
async def test_boot_check_runs_once_on_success():
    """A zero floor opens no connection at create time, so ``init_pool`` runs
    ``SELECT 1`` through ``fetch`` (the transient-retry path) exactly once.
    """
    fake_pool = _fake_pool()
    fetch_mock = AsyncMock()

    with (
        patch("db.asyncpg.create_pool", AsyncMock(return_value=fake_pool)),
        patch("db.fetch", fetch_mock),
    ):
        result = await db.init_pool(stop=asyncio.Event())

    assert result is fake_pool
    assert db._pool is fake_pool
    fetch_mock.assert_awaited_once_with("boot_check", "SELECT 1")
    fake_pool.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_second_init_pool_does_not_rerun_the_boot_check():
    fetch_mock = AsyncMock()

    with (
        patch("db.asyncpg.create_pool", AsyncMock(return_value=_fake_pool())),
        patch("db.fetch", fetch_mock),
    ):
        await db.init_pool(stop=asyncio.Event())
        await db.init_pool(stop=asyncio.Event())

    assert fetch_mock.await_count == 1


@pytest.mark.asyncio
async def test_failed_boot_check_terminates_the_pool_and_propagates(boot_wait):
    """A bad DATABASE_URL must still fail the boot: the check's error reaches the
    caller, the pool is terminated (nothing to drain, so no wait on ``close``),
    and ``_pool`` is back to None so nothing holds a half-made pool.
    """
    boot_wait.stop_on_pause = 1  # were the error waited out, the test would fail, not loop
    fake_pool = _fake_pool()
    failure = asyncpg.InvalidPasswordError("password authentication failed")
    fetch_mock = AsyncMock(side_effect=failure)

    with (
        patch("db.asyncpg.create_pool", AsyncMock(return_value=fake_pool)),
        patch("db.fetch", fetch_mock),
        pytest.raises(asyncpg.InvalidPasswordError) as caught,
    ):
        await db.init_pool(stop=asyncio.Event())

    assert caught.value is failure
    fake_pool.terminate.assert_called_once_with()
    fake_pool.close.assert_not_awaited()
    assert db._pool is None
    with pytest.raises(RuntimeError, match="Pool not initialized"):
        db.get_pool()


@pytest.mark.asyncio
async def test_a_failing_terminate_does_not_replace_the_boot_check_error(
    boot_wait, service_log_records
):
    """If the cleanup itself raises, the caller still sees the check's error (a bad
    DATABASE_URL must not surface as a terminate error), ``_pool`` is None, and the
    cleanup failure is logged.
    """
    boot_wait.stop_on_pause = 1  # were the error waited out, the test would fail, not loop
    fake_pool = _fake_pool()
    fake_pool.terminate.side_effect = RuntimeError("terminate blew up")
    failure = asyncpg.InvalidPasswordError("password authentication failed")

    with (
        patch("db.asyncpg.create_pool", AsyncMock(return_value=fake_pool)),
        patch("db.fetch", AsyncMock(side_effect=failure)),
        pytest.raises(asyncpg.InvalidPasswordError) as caught,
    ):
        await db.init_pool(stop=asyncio.Event())

    assert caught.value is failure
    fake_pool.terminate.assert_called_once_with()
    assert db._pool is None
    warnings = [r for r in service_log_records if "terminate failed" in r.getMessage()]
    assert len(warnings) == 1
    assert warnings[0].err == "terminate blew up"


@pytest.fixture
def boot_wait(monkeypatch):
    """Run the boot wait on a fake clock, without waiting.

    ``db.pause_or_stop`` becomes a recorder: it notes the pause, advances the fake
    clock by it and, like the real one, returns ``stop.is_set()``. Setting
    ``stop_on_pause`` to a 1-based pause count sets ``stop`` inside that pause, as a
    SIGTERM would. ``db.time`` reads the fake clock, and ``db.capture_message`` collects
    the Sentry events with the clock reading each came at.
    """
    clock = SimpleNamespace(t=1000.0)
    wait = SimpleNamespace(pauses=[], messages=[], message_times=[], stop_on_pause=None)

    async def _pause(stop: asyncio.Event, seconds: float) -> bool:
        wait.pauses.append(seconds)
        clock.t += seconds
        if len(wait.pauses) == wait.stop_on_pause:
            stop.set()
        return stop.is_set()

    def _capture(message: str, **kwargs) -> None:
        wait.messages.append((message, kwargs))
        wait.message_times.append(clock.t)

    monkeypatch.setattr(db, "pause_or_stop", _pause)
    monkeypatch.setattr(db, "time", SimpleNamespace(monotonic=lambda: clock.t))
    # Autospec'd: a keyword typo or a drifted signature in init_pool's call fails here,
    # not at boot.
    monkeypatch.setattr(
        db, "capture_message", create_autospec(db.capture_message, side_effect=_capture)
    )
    return wait


async def _init_pool_through(outcomes, stop=None):
    """Run ``init_pool`` with a fresh pool for every try and ``db.fetch`` answering
    ``outcomes`` in order (an exception instance is raised). Returns the result and
    the pools, in the order they were made.
    """
    pools = [_fake_pool() for _ in outcomes]
    with (
        patch("db.asyncpg.create_pool", AsyncMock(side_effect=pools)),
        patch("db.fetch", AsyncMock(side_effect=list(outcomes))),
    ):
        result = await db.init_pool(stop=stop or asyncio.Event())
    return result, pools


@pytest.mark.asyncio
async def test_init_pool_waits_out_a_failed_boot_check_with_a_fresh_pool(boot_wait):
    """A failed boot check leaves no singleton behind: the same call terminates the
    pool, builds a new one and runs the check again.
    """
    first_pool, second_pool = _fake_pool(), _fake_pool()
    create_pool_mock = AsyncMock(side_effect=[first_pool, second_pool])
    fetch_mock = AsyncMock(side_effect=[OSError("network unreachable"), None])

    with patch("db.asyncpg.create_pool", create_pool_mock), patch("db.fetch", fetch_mock):
        result = await db.init_pool(stop=asyncio.Event())

    assert result is second_pool
    assert db._pool is second_pool
    assert create_pool_mock.await_count == 2
    assert fetch_mock.await_count == 2
    first_pool.terminate.assert_called_once_with()
    second_pool.terminate.assert_not_called()


@pytest.mark.asyncio
async def test_pool_ready_is_logged_only_after_the_boot_check_passes(
    boot_wait, service_log_records
):
    ready_when_checked: list[bool] = []

    async def _fetch(*_args):
        ready_when_checked.append(any("pool ready" in r.getMessage() for r in service_log_records))
        if len(ready_when_checked) == 1:
            raise OSError("network unreachable")

    with (
        patch("db.asyncpg.create_pool", AsyncMock(side_effect=[_fake_pool(), _fake_pool()])),
        patch("db.fetch", _fetch),
    ):
        await db.init_pool(stop=asyncio.Event())

    assert ready_when_checked == [False, False]
    ready = [r.getMessage() for r in service_log_records if "pool ready" in r.getMessage()]
    assert ready == ["asyncpg pool ready (min=0 max=10)"]


@pytest.mark.parametrize(
    "outage",
    [
        asyncpg.CannotConnectNowError("57P03"),
        socket.gaierror("dns"),
        TimeoutError("command_timeout"),
        OSError(errno.ENETUNREACH, "unreachable"),
        OSError("Multiple exceptions: [Errno 111] ..., [Errno 111] ..."),
        asyncpg.exceptions.InternalServerError("XX000"),
    ],
    ids=["57P03", "dns", "timeout", "enetunreach", "multiple-exceptions", "XX000"],
)
@pytest.mark.asyncio
async def test_an_outage_at_boot_is_waited_out(outage, boot_wait):
    result, pools = await _init_pool_through([outage, outage, outage, None])

    assert result is pools[3]
    assert db._pool is pools[3]
    assert boot_wait.pauses == [0.5, 1.0, 2.0]
    assert [p.terminate.call_count for p in pools[:3]] == [1, 1, 1]
    pools[3].terminate.assert_not_called()
    assert len(boot_wait.messages) == 1  # sent at the 3rd failure
    _msg, kw = boot_wait.messages[0]
    assert kw["level"] == "error"
    assert kw["tags"] == {"component": "db", "reason": "boot_db_unreachable"}
    assert kw["context"] == {"err_type": type(outage).__name__, "err": str(outage), "failures": 3}


@pytest.mark.parametrize("failures", [1, 2])
@pytest.mark.asyncio
async def test_one_or_two_failures_report_nothing(failures, boot_wait):
    result, pools = await _init_pool_through([OSError("network unreachable")] * failures + [None])

    assert result is pools[-1]
    assert len(boot_wait.pauses) == failures
    assert boot_wait.messages == []


@pytest.mark.asyncio
async def test_the_pause_grows_to_five_seconds(boot_wait):
    await _init_pool_through([OSError("network unreachable")] * 7 + [None])

    assert boot_wait.pauses == [0.5, 1, 2, 4, 5, 5, 5]


@pytest.mark.asyncio
async def test_a_long_outage_reports_again_every_ten_minutes(boot_wait):
    # 300 failures, the fake clock advanced by every pause: 1,487.5 s in all.
    await _init_pool_through([OSError("network unreachable")] * 300 + [None])

    assert len(boot_wait.messages) == 3
    assert boot_wait.messages[0][1]["context"]["failures"] == 3
    times = boot_wait.message_times
    assert all(later - earlier >= 600.0 for earlier, later in itertools.pairwise(times))


@pytest.mark.asyncio
async def test_every_failed_try_goes_through_the_rate_limited_logger(boot_wait, monkeypatch):
    # Autospec'd: the call keeps the logger's keyword-only signature (scope, kind, message).
    limiter = create_autospec(db.rate_limited_log)
    monkeypatch.setattr(db, "rate_limited_log", limiter)

    await _init_pool_through([OSError("net down"), asyncpg.CannotConnectNowError("57P03"), None])

    calls = [call.kwargs for call in limiter.warning.call_args_list]
    assert [(c["scope"], c["kind"]) for c in calls] == [("db", "boot_check_failed")] * 2
    assert [c["extra"]["failures"] for c in calls] == [1, 2]
    assert [c["extra"]["err_type"] for c in calls] == ["OSError", "CannotConnectNowError"]
    assert [c["extra"]["err"] for c in calls] == ["net down", "57P03"]


@pytest.mark.asyncio
async def test_success_after_failures_is_logged_once(boot_wait, service_log_records):
    await _init_pool_through([OSError("network unreachable")] * 2 + [None])

    (answered,) = [
        r
        for r in service_log_records
        if r.getMessage() == "database answered after boot check failures"
    ]
    assert answered.failures == 2
    assert answered.waited_s == 1.5  # the fake clock moved by the two pauses, 0.5 + 1.0


@pytest.mark.asyncio
async def test_a_clean_boot_logs_no_wait_line(boot_wait, service_log_records):
    await _init_pool_through([None])

    assert not any("after boot check failures" in r.getMessage() for r in service_log_records)
    assert boot_wait.pauses == []


def _boot_tracebacks(records) -> list:
    """The records that carry a traceback, from the boot check's own warning."""
    return [r for r in records if r.exc_info and "boot database check error" in r.getMessage()]


@pytest.mark.asyncio
async def test_a_boot_error_type_logs_its_traceback_once_per_call(boot_wait, service_log_records):
    """Every non-config error now waits, so a bug in the boot path (an AttributeError say)
    would otherwise leave no stack anywhere: the throttled warning and the Sentry event carry
    only the type and the text. The first failure of each type logs its traceback, once."""
    first, second, other = OSError("net down"), OSError("still down"), AttributeError("bug")

    await _init_pool_through([first, second, other, first, None])

    records = _boot_tracebacks(service_log_records)
    assert [(r.err_type, r.exc_info[1]) for r in records] == [
        ("OSError", first),
        ("AttributeError", other),
    ]
    assert all(r.exc_info[2] is not None for r in records)  # a real traceback, not just a type
    assert all(r.levelname == "WARNING" for r in records)


@pytest.mark.asyncio
async def test_each_init_pool_call_logs_a_type_s_traceback_again(boot_wait, service_log_records):
    """The set of seen types lives in the call, so it is bounded by the types that one wait
    meets and never grows across calls."""
    await _init_pool_through([OSError("a"), None])
    db._pool = None  # init_pool is idempotent: the first call's pool would end the second
    await _init_pool_through([OSError("b"), None])

    assert [r.err_type for r in _boot_tracebacks(service_log_records)] == ["OSError", "OSError"]


@pytest.mark.parametrize(
    "config",
    [
        asyncpg.InvalidPasswordError("28P01"),
        asyncpg.InvalidAuthorizationSpecificationError("28000"),
        asyncpg.InvalidCatalogNameError("3D000"),
        asyncpg.exceptions.ClientConfigurationError("bad dsn"),
        TypeError("t"),
        # Also an OSError, the shape that otherwise waits: it fails at once only because it
        # is a ValueError too (spec Part 1.7 names the failed TLS certificate check).
        ssl.SSLCertVerificationError(1, "certificate verify failed"),
    ],
    ids=["28P01", "28000", "3D000", "bad-dsn", "TypeError", "tls-certificate"],
)
@pytest.mark.asyncio
async def test_a_configuration_error_still_fails_the_boot_at_once(config, boot_wait):
    boot_wait.stop_on_pause = 1  # were the error waited out, the test would fail, not loop
    pool = _fake_pool()
    create_pool_mock = AsyncMock(return_value=pool)

    with (
        patch("db.asyncpg.create_pool", create_pool_mock),
        patch("db.fetch", AsyncMock(side_effect=config)),
        pytest.raises(type(config)) as caught,
    ):
        await db.init_pool(stop=asyncio.Event())

    assert caught.value is config
    assert create_pool_mock.await_count == 1
    pool.terminate.assert_called_once_with()
    assert db._pool is None
    assert boot_wait.pauses == []
    assert boot_wait.messages == []


@pytest.mark.asyncio
async def test_a_check_that_dies_with_a_base_exception_is_not_waited_out(boot_wait):
    """Only an ``Exception`` waits. The no-database guard raises a ``BaseException``, and
    the wait must not swallow it (or the suite hangs where it should fail)."""

    class _Blocked(BaseException):
        pass

    boot_wait.stop_on_pause = 1  # were the error waited out, the test would fail, not loop
    blocked = _Blocked("no database in tests")
    pool = _fake_pool()

    with (
        patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)),
        patch("db.fetch", AsyncMock(side_effect=blocked)),
        pytest.raises(_Blocked) as caught,
    ):
        await db.init_pool(stop=asyncio.Event())

    assert caught.value is blocked
    pool.terminate.assert_called_once_with()
    assert db._pool is None
    assert boot_wait.pauses == []


@pytest.mark.asyncio
async def test_init_pool_returns_none_when_stop_is_set_during_the_wait(boot_wait):
    boot_wait.stop_on_pause = 2

    result, pools = await _init_pool_through([OSError("network unreachable")] * 5)

    assert result is None
    assert db._pool is None
    assert boot_wait.pauses == [0.5, 1.0]
    assert [p.terminate.call_count for p in pools] == [1, 1, 0, 0, 0]  # a pool is made per try


@pytest.mark.asyncio
async def test_init_pool_returns_none_when_stop_is_already_set(boot_wait):
    stop = asyncio.Event()
    stop.set()
    create_pool_mock = AsyncMock(return_value=_fake_pool())

    with patch("db.asyncpg.create_pool", create_pool_mock), patch("db.fetch", AsyncMock()) as fetch:
        result = await db.init_pool(stop=stop)

    assert result is None
    assert db._pool is None
    create_pool_mock.assert_not_awaited()
    fetch.assert_not_awaited()


def _hanging_conn(started: asyncio.Event, cancelled: list[str]) -> MagicMock:
    """A connection whose ``fetch`` never answers and notes the cancel that ends it."""

    async def _hang(*_args):
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.append("check")
            raise

    conn = MagicMock()
    conn.fetch = AsyncMock(side_effect=_hang)
    return conn


@pytest.mark.asyncio
async def test_a_hanging_check_ends_when_stop_is_set():
    cancelled: list[str] = []
    pool = _pool_with_conn(_hanging_conn(asyncio.Event(), cancelled))
    stop = asyncio.Event()
    asyncio.get_running_loop().call_later(0.01, stop.set)
    tasks_before = asyncio.all_tasks()

    with patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)):
        result = await asyncio.wait_for(db.init_pool(stop=stop), timeout=1.0)
    await asyncio.sleep(0)  # a cancelled task finishes unwinding on the next loop turn

    assert result is None
    assert cancelled == ["check"]
    pool.terminate.assert_called_once_with()
    assert db._pool is None
    assert asyncio.all_tasks() == tasks_before


@pytest.mark.asyncio
async def test_a_check_that_ignores_the_cancel_is_abandoned_after_one_second():
    """``stop`` cancels the check and waits at most 1 s for it to unwind (asyncpg can sit in
    a connect that ignores a cancel). ``init_pool`` then discards the pool and returns
    without waiting for that connect, which finishes on its own."""
    release = asyncio.Event()

    async def _stubborn(*_args):
        while not release.is_set():
            # a connect that ignores the cancel
            with suppress(asyncio.CancelledError):
                await release.wait()

    conn = MagicMock()
    conn.fetch = AsyncMock(side_effect=_stubborn)
    pool = _pool_with_conn(conn)
    stop = asyncio.Event()
    asyncio.get_running_loop().call_later(0.01, stop.set)
    loop = asyncio.get_running_loop()
    started = loop.time()

    with patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)):
        result = await db.init_pool(stop=stop)
    elapsed = loop.time() - started
    release.set()  # let the stuck check finish so the test leaves no task behind
    await asyncio.sleep(0)

    assert result is None
    assert 0.9 <= elapsed < 3.0
    pool.terminate.assert_called_once_with()
    assert db._pool is None


@pytest.mark.asyncio
async def test_a_check_that_fails_answering_the_cancel_is_not_left_unretrieved():
    """The check lost the race to ``stop`` and then died with an error of its own. Nobody
    awaits it, so without a read of its error the loop logs it as never retrieved."""

    async def _fails_on_cancel(*_args):
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            raise RuntimeError("connection closed under the cancel") from None

    conn = MagicMock()
    conn.fetch = AsyncMock(side_effect=_fails_on_cancel)
    pool = _pool_with_conn(conn)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    loop.call_later(0.01, stop.set)
    unretrieved: list[str] = []
    loop.set_exception_handler(lambda _loop, context: unretrieved.append(context["message"]))

    with patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)):
        result = await db.init_pool(stop=stop)
    await asyncio.sleep(0)
    gc.collect()  # a task that nobody read is reported when it is collected

    assert result is None
    assert unretrieved == []


@pytest.mark.asyncio
async def test_a_cancel_of_init_pool_leaves_no_task_or_pool():
    started = asyncio.Event()
    cancelled: list[str] = []
    pool = _pool_with_conn(_hanging_conn(started, cancelled))
    tasks_before = asyncio.all_tasks()

    with patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)):
        boot = asyncio.ensure_future(db.init_pool(stop=asyncio.Event()))
        await started.wait()
        boot.cancel()
        with pytest.raises(asyncio.CancelledError):
            await boot
    await asyncio.sleep(0)  # a cancelled task finishes unwinding on the next loop turn

    assert cancelled == ["check"]
    pool.terminate.assert_called_once_with()
    assert db._pool is None
    assert asyncio.all_tasks() == tasks_before


@pytest.mark.asyncio
async def test_a_check_that_ends_cancelled_on_its_own_discards_the_pool_and_raises():
    """A bare ``CancelledError`` from inside ``fetch``, with no cancel of ``init_pool``,
    ends the check task as cancelled. Reading its result raises, and the unchecked pool
    must not stay set."""
    pool = _fake_pool()

    with (
        patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)),
        patch("db.fetch", AsyncMock(side_effect=asyncio.CancelledError())),
        pytest.raises(asyncio.CancelledError),
    ):
        await db.init_pool(stop=asyncio.Event())

    assert db._pool is None
    pool.terminate.assert_called_once_with()


@pytest.mark.asyncio
async def test_the_checks_outcome_wins_a_tie_with_stop():
    """``stop`` is set inside a check that then passes, so both finish in one loop turn.
    The check's outcome wins: ``init_pool`` returns the pool and keeps it set, so ``_run``
    carries on and its normal shutdown closes the pool. Task 5 relies on this tie rule."""
    stop = asyncio.Event()
    pool = _fake_pool()

    async def _fetch(*_args):
        stop.set()

    with patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)), patch("db.fetch", _fetch):
        result = await db.init_pool(stop=stop)

    assert result is pool
    assert db._pool is pool
    pool.terminate.assert_not_called()


@pytest.mark.asyncio
async def test_the_boot_check_makes_one_attempt_per_try(boot_wait):
    """The loop sets the pace, so a try must not retry inside ``fetch``. The check runs in
    a task, which reads ``single_attempt()`` only if it was created inside the block."""
    attempts: list[bool] = []

    async def _fetch(*_args):
        attempts.append(db._single_attempt.get())
        if len(attempts) == 1:
            raise OSError("network unreachable")

    with (
        patch("db.asyncpg.create_pool", AsyncMock(side_effect=[_fake_pool(), _fake_pool()])),
        patch("db.fetch", _fetch),
    ):
        await db.init_pool(stop=asyncio.Event())

    assert attempts == [True, True]


# The tests below leave ``db.fetch`` unpatched, so the boot check runs the real
# path: fetch -> get_pool() -> pool.acquire() -> conn.fetch, inside _with_db_retry.
# That is what needs ``_pool`` set before the check runs.


@pytest.fixture
def instant_retries(monkeypatch):
    """No backoff sleep between retry attempts."""
    monkeypatch.setattr(db, "_DB_RETRY_BACKOFF_S", (0, 0))


@pytest.mark.asyncio
async def test_boot_check_goes_through_the_pool_when_fetch_is_not_patched():
    conn = _conn([])
    pool = _pool_with_conn(conn)

    with patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)):
        result = await db.init_pool(stop=asyncio.Event())

    assert result is pool
    assert db._pool is pool
    conn.fetch.assert_awaited_once_with("SELECT 1")
    pool.acquire.assert_called_once_with()
    pool.terminate.assert_not_called()


@pytest.mark.asyncio
async def test_boot_check_waits_out_two_dropped_connections(boot_wait):
    """Two ``InterfaceError`` (a connection torn down under the pool) then a success:
    each is one try, the pool is terminated after each, and the boot goes on."""
    conn = _conn(
        asyncpg.InterfaceError("connection is closed"),
        asyncpg.InterfaceError("connection is closed"),
        [],
    )
    pool = _pool_with_conn(conn)

    with patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)):
        result = await db.init_pool(stop=asyncio.Event())

    assert result is pool
    assert db._pool is pool
    assert conn.fetch.await_count == 3
    assert pool.terminate.call_count == 2
    assert boot_wait.pauses == [0.5, 1.0]
    assert boot_wait.messages == []  # two failures stay quiet


@pytest.mark.asyncio
async def test_a_persisting_dropped_connection_is_waited_out_until_stop(boot_wait):
    """The wait has no limit of its own: it ends when ``stop`` is set, with no exception."""
    boot_wait.stop_on_pause = 3
    conn = _conn(*[asyncpg.InterfaceError(f"connection is closed {n}") for n in range(3)])
    pool = _pool_with_conn(conn)

    with patch("db.asyncpg.create_pool", AsyncMock(return_value=pool)):
        result = await db.init_pool(stop=asyncio.Event())

    assert result is None
    assert conn.fetch.await_count == 3
    assert db._pool is None


# ``close_pool`` runs at shutdown inside main's bounded step, which cancels it on a
# timeout. Whatever ``close`` does, the module must not keep the closed or
# half-closed pool.


@pytest.mark.asyncio
async def test_close_pool_closes_logs_and_clears_the_pool(service_log_records):
    pool = _fake_pool()
    db._pool = pool

    await db.close_pool()

    pool.close.assert_awaited_once_with()
    assert db._pool is None
    closed = [r.getMessage() for r in service_log_records if "pool closed" in r.getMessage()]
    assert closed == ["asyncpg pool closed"]


@pytest.mark.asyncio
async def test_close_pool_on_no_pool_is_a_noop(service_log_records):
    assert db._pool is None

    await db.close_pool()

    assert db._pool is None
    assert not any("pool closed" in r.getMessage() for r in service_log_records)


@pytest.mark.asyncio
async def test_a_failing_close_clears_the_pool_and_re_raises(service_log_records):
    """If ``close`` raises, the same error reaches the caller, ``_pool`` is None
    (the pool is half closed and must not be handed out again) and the "closed" line
    is not logged.
    """
    pool = _fake_pool()
    failure = RuntimeError("close blew up")
    pool.close.side_effect = failure
    db._pool = pool

    with pytest.raises(RuntimeError) as caught:
        await db.close_pool()

    assert caught.value is failure
    pool.close.assert_awaited_once_with()
    assert db._pool is None
    with pytest.raises(RuntimeError, match="Pool not initialized"):
        db.get_pool()
    assert not any("pool closed" in r.getMessage() for r in service_log_records)


@pytest.mark.asyncio
async def test_a_cancelled_close_clears_the_pool_and_propagates_the_cancellation(
    service_log_records,
):
    """The shutdown step's bound cancels ``close_pool`` mid-``close``: the
    cancellation propagates (the bound relies on it) and ``_pool`` is still None.
    """
    pool = _fake_pool()
    pool.close.side_effect = asyncio.CancelledError()
    db._pool = pool

    with pytest.raises(asyncio.CancelledError):
        await db.close_pool()

    pool.close.assert_awaited_once_with()
    assert db._pool is None
    assert not any("pool closed" in r.getMessage() for r in service_log_records)


# ``execute_in_transaction`` runs several statements as one unit, for the trade-volume
# rollup: one session's 17 inserts commit together or not at all. The pool double
# below keeps a log of what asyncpg would be asked, in order, with a transaction that
# commits or rolls back the way asyncpg's does.


class _TxnPool:
    """``acquire()`` and ``conn.transaction()`` as ``execute_in_transaction`` uses them.

    ``log`` holds, in order, ``("acquire",)``, ``("begin",)``, ``("execute", sql, params)``,
    and ``("commit",)`` or ``("rollback",)``. ``failures`` is consumed one per ``execute``
    call, across attempts: an exception instance is raised, None lets the call through.
    A call that goes through answers ``"INSERT 0 n"`` with n its place in the whole log of
    executes (1 for the first, across attempts), so a status shows which call produced it.
    ``execute_kwargs`` holds the keyword arguments of each ``execute`` call, in order, so a
    test can tell ``timeout=None`` (the pool's default) from no ``timeout`` passed at all.

    A ``set_config`` call is an ``execute`` like any other: it uses up a queued failure and
    a place in the ``INSERT 0 n`` numbering (its own answer is ``SELECT 1``). With ``clock``
    (the fake ``db.time``, see ``txn_clock``) and ``seconds``, each ``execute`` call, one
    that raises included, moves the clock on by the next of ``seconds``: how long the
    statement took, as ``execute_in_transaction`` times it.
    """

    def __init__(
        self,
        *failures: BaseException | None,
        clock: SimpleNamespace | None = None,
        seconds: Sequence[float] = (),
    ) -> None:
        self.log: list[tuple] = []
        self.execute_kwargs: list[dict[str, object]] = []
        self._failures = list(failures)
        self._clock = clock
        self._seconds = list(seconds)

    @asynccontextmanager
    async def acquire(self):
        self.log.append(("acquire",))
        conn = MagicMock()
        conn.execute = self._execute
        conn.transaction = self._transaction
        yield conn

    @asynccontextmanager
    async def _transaction(self):
        self.log.append(("begin",))
        try:
            yield
        except BaseException:
            self.log.append(("rollback",))
            raise
        self.log.append(("commit",))

    async def _execute(self, sql: str, *params, **kwargs: object) -> str:
        self.log.append(("execute", sql, params))
        self.execute_kwargs.append(kwargs)
        if self._clock is not None and self._seconds:
            self._clock.t += self._seconds.pop(0)
        failure = self._failures.pop(0) if self._failures else None
        if failure is not None:
            raise failure
        if sql == _SET_CONFIG:
            return "SELECT 1"
        return f"INSERT 0 {len(self.executed())}"

    def executed(self) -> list[tuple]:
        return [entry for entry in self.log if entry[0] == "execute"]


_THREE = [("INSERT a", ("x", 1)), ("INSERT b", ("y",)), ("INSERT c", ())]

# The one statement that sends a planner setting, as the spec gives it: the name and the
# value travel as parameters, and ``true`` (is_local) keeps the setting to the transaction.
_SET_CONFIG = "SELECT set_config($1, $2, true)"
_SETTINGS = {"enable_indexscan": "off", "enable_seqscan": "off"}
_STATEMENT_FAILED = "db transaction statement failed"


@pytest.fixture
def txn_clock(monkeypatch) -> SimpleNamespace:
    """``db.time`` reads a clock that only the test moves: ``_TxnPool(clock=..., seconds=...)``."""
    clock = SimpleNamespace(t=500.0)
    monkeypatch.setattr(db, "time", SimpleNamespace(monotonic=lambda: clock.t))
    return clock


def _failed_statements(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.getMessage() == _STATEMENT_FAILED]


@pytest.mark.asyncio
async def test_execute_in_transaction_runs_every_statement_in_one_transaction():
    pool = _TxnPool()
    db._pool = pool

    results = await db.execute_in_transaction("label", _THREE)

    # Each statement's command tag, in statement order: the caller reads its row counts.
    assert [tag for tag, _seconds in results] == ["INSERT 0 1", "INSERT 0 2", "INSERT 0 3"]
    assert pool.log == [
        ("acquire",),
        ("begin",),
        ("execute", "INSERT a", ("x", 1)),
        ("execute", "INSERT b", ("y",)),
        ("execute", "INSERT c", ()),
        ("commit",),
    ]


@pytest.mark.asyncio
async def test_execute_in_transaction_rolls_back_on_error():
    """A statement that fails leaves the transaction rolled back, never committed, and
    the later statements are not run. A genuine error (not a connection one) is not
    retried: the error reaches the caller after one attempt.
    """
    failure = RuntimeError("syntax error at or near")
    pool = _TxnPool(None, failure)
    db._pool = pool

    with pytest.raises(RuntimeError) as caught:
        await db.execute_in_transaction("label", _THREE)

    assert caught.value is failure
    assert pool.log == [
        ("acquire",),
        ("begin",),
        ("execute", "INSERT a", ("x", 1)),
        ("execute", "INSERT b", ("y",)),
        ("rollback",),
    ]


@pytest.mark.asyncio
async def test_execute_in_transaction_retries_the_whole_transaction(instant_retries):
    """A connection torn down between the statements rolls the transaction back, and the
    retry starts over on a fresh connection from the first statement, not from the one
    that failed: the statements before it were rolled back with it. The tags are the
    committed attempt's alone (executes 3 to 5), not the rolled-back one's (execute 1).
    """
    pool = _TxnPool(None, asyncpg.InterfaceError("connection is closed"))
    db._pool = pool

    results = await db.execute_in_transaction("label", _THREE)

    assert [tag for tag, _seconds in results] == ["INSERT 0 3", "INSERT 0 4", "INSERT 0 5"]
    assert pool.log == [
        ("acquire",),
        ("begin",),
        ("execute", "INSERT a", ("x", 1)),
        ("execute", "INSERT b", ("y",)),
        ("rollback",),
        ("acquire",),
        ("begin",),
        ("execute", "INSERT a", ("x", 1)),
        ("execute", "INSERT b", ("y",)),
        ("execute", "INSERT c", ()),
        ("commit",),
    ]


@pytest.mark.asyncio
async def test_execute_in_transaction_surfaces_the_last_error_when_retries_run_out(
    instant_retries,
):
    errors = [asyncpg.InterfaceError(f"connection is closed {n}") for n in range(3)]
    pool = _TxnPool(*errors)
    db._pool = pool

    with pytest.raises(asyncpg.InterfaceError) as caught:
        await db.execute_in_transaction("label", _THREE)

    assert caught.value is errors[-1]
    assert [entry for entry in pool.log if entry[0] == "acquire"] == [("acquire",)] * 3
    assert [entry for entry in pool.log if entry[0] == "commit"] == []
    assert len(pool.executed()) == 3  # one first statement per attempt, each failing at once


# A caller may give the transaction's statements their own limit: asyncpg's
# ``execute(..., timeout=n)`` replaces the pool's ``command_timeout`` (30 s) for that
# call, and ``timeout=None`` falls back to it. The trade-volume rollup's biggest
# statement sits at the 30 s edge, so it asks for more.


@pytest.mark.asyncio
async def test_execute_in_transaction_gives_every_statement_the_given_timeout():
    pool = _TxnPool()
    db._pool = pool

    await db.execute_in_transaction("label", _THREE, timeout=120)

    assert pool.execute_kwargs == [{"timeout": 120}] * 3


@pytest.mark.asyncio
async def test_execute_in_transaction_without_a_timeout_keeps_the_pool_default():
    """No timeout asked for passes ``timeout=None``, which asyncpg reads as the pool's
    ``command_timeout``: a caller that gives none is unchanged.
    """
    pool = _TxnPool()
    db._pool = pool

    await db.execute_in_transaction("label", _THREE)

    assert pool.execute_kwargs == [{"timeout": None}] * 3


@pytest.mark.asyncio
async def test_execute_in_transaction_retry_keeps_the_timeout(instant_retries):
    """The retried attempt runs the statements again with the same limit: the first
    attempt's two executes, then the second attempt's three.
    """
    pool = _TxnPool(None, asyncpg.InterfaceError("connection is closed"))
    db._pool = pool

    await db.execute_in_transaction("label", _THREE, timeout=120)

    assert pool.execute_kwargs == [{"timeout": 120}] * 5


@pytest.mark.asyncio
async def test_execute_in_transaction_raises_a_statement_timeout_after_the_retries(
    instant_retries,
):
    """A statement that outruns its limit raises ``TimeoutError``, a transient error: the
    whole transaction is rolled back and tried again, and the third timeout reaches the
    caller, so ``trade_volume_failed`` has an error to name.
    """
    timeouts = [TimeoutError() for _ in range(3)]
    pool = _TxnPool(*timeouts)
    db._pool = pool

    with pytest.raises(TimeoutError) as caught:
        await db.execute_in_transaction("label", _THREE, timeout=120)

    assert caught.value is timeouts[-1]
    assert [entry for entry in pool.log if entry[0] == "rollback"] == [("rollback",)] * 3
    assert [entry for entry in pool.log if entry[0] == "commit"] == []
    assert pool.execute_kwargs == [{"timeout": 120}] * 3


# ``settings`` are planner settings for the transaction (the trade-volume rollup turns off
# plain index scans and sequential scans, so each insert reads its own ticker's rows
# through the ticker index). Each pair goes out as ``set_config(name, value, true)`` on
# the transaction's connection, after BEGIN and before the first statement.


@pytest.mark.asyncio
async def test_execute_in_transaction_sets_each_setting_inside_the_transaction_first():
    pool = _TxnPool()
    db._pool = pool

    await db.execute_in_transaction("label", _THREE, settings=_SETTINGS)

    assert pool.log == [
        ("acquire",),
        ("begin",),
        ("execute", _SET_CONFIG, ("enable_indexscan", "off")),
        ("execute", _SET_CONFIG, ("enable_seqscan", "off")),
        ("execute", "INSERT a", ("x", 1)),
        ("execute", "INSERT b", ("y",)),
        ("execute", "INSERT c", ()),
        ("commit",),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("settings", [None, {}], ids=["none", "empty"])
async def test_execute_in_transaction_without_settings_sends_no_set_config(settings):
    pool = _TxnPool()
    db._pool = pool

    await db.execute_in_transaction("label", _THREE, settings=settings)

    assert [entry for entry in pool.executed() if entry[1] == _SET_CONFIG] == []
    assert len(pool.executed()) == 3


@pytest.mark.asyncio
async def test_execute_in_transaction_gives_each_setting_the_given_timeout_too():
    pool = _TxnPool()
    db._pool = pool

    await db.execute_in_transaction("label", _THREE, timeout=120, settings=_SETTINGS)

    assert pool.execute_kwargs == [{"timeout": 120}] * 5


@pytest.mark.asyncio
async def test_execute_in_transaction_returns_each_statements_tag_and_seconds(txn_clock):
    """One (tag, seconds) per statement, in statement order, timed around its own execute.
    The two settings take 9 s each and are no entry: the 3 results are the statements'.
    """
    pool = _TxnPool(clock=txn_clock, seconds=[9.0, 9.0, 0.5, 1.5, 2.5])
    db._pool = pool

    results = await db.execute_in_transaction("label", _THREE, settings=_SETTINGS)

    # The tags are numbered by the whole log of executes: the settings are the first two.
    assert results == [("INSERT 0 3", 0.5), ("INSERT 0 4", 1.5), ("INSERT 0 5", 2.5)]


@pytest.mark.asyncio
async def test_execute_in_transaction_retry_sends_the_settings_again_and_times_the_commit_only(
    instant_retries, txn_clock
):
    """The connection is torn down at the second statement of the first attempt. The retry
    opens a new connection, so its transaction sets the planner settings again, and the
    results are the committed attempt's: 3 of them, at its own timings, with nothing
    from the first attempt's 2 s and 8 s.
    """
    pool = _TxnPool(
        None,
        None,
        None,
        asyncpg.InterfaceError("connection is closed"),
        clock=txn_clock,
        seconds=[1.0, 1.0, 2.0, 8.0, 1.0, 1.0, 0.5, 1.5, 2.5],
    )
    db._pool = pool

    results = await db.execute_in_transaction("label", _THREE, settings=_SETTINGS)

    set_both = [
        ("execute", _SET_CONFIG, ("enable_indexscan", "off")),
        ("execute", _SET_CONFIG, ("enable_seqscan", "off")),
    ]
    assert pool.log == [
        ("acquire",),
        ("begin",),
        *set_both,
        ("execute", "INSERT a", ("x", 1)),
        ("execute", "INSERT b", ("y",)),
        ("rollback",),
        ("acquire",),
        ("begin",),
        *set_both,
        ("execute", "INSERT a", ("x", 1)),
        ("execute", "INSERT b", ("y",)),
        ("execute", "INSERT c", ()),
        ("commit",),
    ]
    assert results == [("INSERT 0 7", 0.5), ("INSERT 0 8", 1.5), ("INSERT 0 9", 2.5)]


# A statement that raises is logged before the error leaves the attempt: the committed
# attempt's timings cannot say which statement hit the limit on an attempt that failed.


@pytest.mark.asyncio
async def test_a_statement_that_times_out_logs_its_index_error_and_seconds(
    instant_retries, txn_clock, service_log_records
):
    pool = _TxnPool(None, TimeoutError(), clock=txn_clock, seconds=[0.5, 120.5])
    db._pool = pool

    results = await db.execute_in_transaction("rollups:trade_volume_insert", _THREE, timeout=120)

    # The attempt failed as it always did: rolled back, then retried and committed.
    assert [tag for tag, _seconds in results] == ["INSERT 0 3", "INSERT 0 4", "INSERT 0 5"]
    assert [entry for entry in pool.log if entry[0] == "rollback"] == [("rollback",)]
    (failed,) = _failed_statements(service_log_records)
    assert failed.levelno == logging.WARNING
    assert failed.label == "rollups:trade_volume_insert"
    assert failed.statement == 1  # the second statement, counting from 0
    assert failed.elapsed_s == 120.5
    assert failed.err_type == "TimeoutError"
    # The warning comes first; the retry layer's own line follows it.
    messages = [r.getMessage() for r in service_log_records]
    assert messages.index(_STATEMENT_FAILED) < messages.index("db transient error; retrying")


@pytest.mark.asyncio
async def test_every_failed_attempt_logs_its_own_statement_failure(
    instant_retries, service_log_records
):
    pool = _TxnPool(*[TimeoutError() for _ in range(3)])
    db._pool = pool

    with pytest.raises(TimeoutError):
        await db.execute_in_transaction("label", _THREE, timeout=120)

    assert [(r.statement, r.err_type) for r in _failed_statements(service_log_records)] == [
        (0, "TimeoutError")
    ] * 3


@pytest.mark.asyncio
async def test_a_setting_that_raises_rolls_back_before_any_statement_and_is_named_settings(
    txn_clock, service_log_records
):
    failure = asyncpg.exceptions.InsufficientPrivilegeError(
        'permission denied to set parameter "enable_seqscan"'
    )
    pool = _TxnPool(None, failure, clock=txn_clock, seconds=[0.5, 1.5])
    db._pool = pool

    with pytest.raises(asyncpg.exceptions.InsufficientPrivilegeError) as caught:
        await db.execute_in_transaction("label", _THREE, settings=_SETTINGS)

    # Not transient, so one attempt; no insert ran, and nothing was committed.
    assert caught.value is failure
    assert pool.log == [
        ("acquire",),
        ("begin",),
        ("execute", _SET_CONFIG, ("enable_indexscan", "off")),
        ("execute", _SET_CONFIG, ("enable_seqscan", "off")),
        ("rollback",),
    ]
    (failed,) = _failed_statements(service_log_records)
    assert failed.label == "label"
    assert failed.statement == "settings"
    assert failed.elapsed_s == 1.5
    assert failed.err_type == "InsufficientPrivilegeError"


@pytest.mark.asyncio
async def test_a_cancelled_statement_is_not_logged_as_a_failed_one(service_log_records):
    """A cancel unwinding through the attempt is the drain deadline, not a statement that
    failed: the warning is for ``Exception``s.
    """
    pool = _TxnPool(None, asyncio.CancelledError())
    db._pool = pool

    with pytest.raises(asyncio.CancelledError):
        await db.execute_in_transaction("label", _THREE)

    assert _failed_statements(service_log_records) == []
    assert [entry for entry in pool.log if entry[0] == "rollback"] == [("rollback",)]
