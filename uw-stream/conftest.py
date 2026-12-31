"""pytest setup.

Lives at the project root (not inside tests/) so it runs before any
test module — including before pytest collection imports `src.config`,
which would otherwise fail on missing required env vars.

It also keeps every test off a real database and the network (owner rule,
2026-11-04; spec: docs/superpowers/specs/tests-no-db-2026-11-04.md):

- DATABASE_URL, KV_REST_API_URL and KV_REST_API_TOKEN are forced to fakes
  (config validates them at import), and the other database and
  writable-store env names are removed, before collection and before every
  test.
- asyncpg's connect and create_pool are replaced for the whole session with
  stubs that record the attempt and raise a BaseException, which an
  `except Exception` in the code under test does not swallow. The only
  connection in uw-stream is `asyncpg.create_pool` in src/db.py. Tests that
  need a pool patch it themselves (`patch("db.asyncpg.create_pool", ...)`),
  which replaces the stub for that test.
- A connect to a non-loopback address is recorded and raises too, in the
  manner of nightly/conftest.py, so a path that bypasses those names
  (asyncpg's connect_utils, a websocket, aiohttp) fails as well. Two gaps:
  the guard wraps only socket.connect and socket.connect_ex, which is what
  the selector event loop on Linux (CI, Railway) calls, but on Windows the
  asyncio loop is the Proactor and IocpProactor.connect calls ConnectEx, so
  it bypasses the guard there; and loopback is allowed, so a bypass of the
  four asyncpg stubs that reaches a Postgres on localhost:5432 is not blocked.
- A session-end fixture fails the run if any attempt was recorded, which
  catches a caller that swallowed the raise (`except BaseException`, a bare
  `except:`).

Twin of the guard in sidecar/conftest.py, ml/conftest.py and
scripts/conftest.py. tests/test_no_database_guard.py proves each block.

It also holds the integer bounds (``INT32_MAX`` and the rest) and the list of values
an INTEGER column cannot hold (``NOT_AN_INT32_COLUMN_VALUE``) that the handler tests
for ``utils.numbers.to_int`` share, and the same for NUMERIC columns
(``NOT_ANY_NUMERIC_COLUMN_VALUE`` and two helpers that build a column's edge values)
for ``utils.numbers.to_decimal``. ``retry_policy()`` reads which retry contexts a db call
runs in, for the Periscope and futures handler tests.

Also holds `sentry_alerts`, which gives the handler tests a real throttled logger on a
fake clock and records the Sentry events it sends for a value no column can hold,
`captured_exceptions`, which records the exceptions `sentry_setup.capture_exception` is
asked to send, on a fake clock for the per-handler throttle in front of it,
`service_log_records`, the fixture that captures what the service
logger emits, shared by the connector and Sentry-setup tests, and seven autouse
fixtures: one gives every test an empty `memory_stats` gauge registry (every
handler constructor registers gauges there), one empties `db`'s table shapes and
logged insert paths, one empties the per-handler capture
throttle (`sentry_setup.throttled_capture`), one resets the Interval B/A
live-settings flags so every test starts as a freshly booted process, one pins
`handlers.interval_ba._now` to 2000-01-01 so a tick stamped at any later instant
counts as after the handler began watching, one removes the three Interval B/A
channels from `state.channels` before and after each test so one test's join ack
cannot decide whether the next test's ticks are pre-start, and one pins
`night_window.now` to 10:00 CDT so every test runs in day mode unless it sets the
clock itself.
"""

from __future__ import annotations

import ipaddress
import logging
import os
import socket
import sys
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path

import asyncpg
import asyncpg.connection
import asyncpg.pool
import pytest

# Make `src/` importable as top-level packages so production imports
# (`from config import settings`, `from handlers.flow_alerts import …`)
# work in tests without a wrapper. Mirrors the pyproject.toml
# `pythonpath = ["src"]` setting; we duplicate it here so editor
# configurations and pytest CLI calls without our pyproject also work.
_REPO_ROOT = Path(__file__).resolve().parent
_SRC = _REPO_ROOT / "src"
if str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))

# ---------------------------------------------------------------------------
# No-database guard
# ---------------------------------------------------------------------------

# Throwaway test fixtures, never credentials.
FAKE_ENV = {
    "DATABASE_URL": "postgresql://test:" + "fakefixture" + "@localhost/test",
    # WS_LEASE_ENABLED defaults True and then requires both KV vars (see
    # config.Settings._validate_ws_lease), so the module-level
    # `settings = Settings()` singleton would fail collection without these.
    "KV_REST_API_URL": "https://test.upstash.io",
    "KV_REST_API_TOKEN": "test-token",
}

# Every other name a database client or a writable remote store reads. Tests
# that need a value set their own fake with monkeypatch.setenv.
BLOCKED_ENV_NAMES = (
    "DATABASE_URL_UNPOOLED",
    "POSTGRES_URL",
    "POSTGRES_URL_NON_POOLING",
    "POSTGRES_PRISMA_URL",
    "NEON_DATABASE_URL",
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
    "BLOB_READ_WRITE_TOKEN",
    "R2_ACCOUNT_ID",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_ENDPOINT_URL",
    "R2_BUCKET_FULLTAPE",
)

_BLOCK_MESSAGE = "tests must not connect to a database"
_NETWORK_MESSAGE = "tests must not open a network connection"

# Forced, not setdefault: a real exported credential must never reach a test.
os.environ.update(FAKE_ENV)
for _name in BLOCKED_ENV_NAMES:
    os.environ.pop(_name, None)

# Env defaults used by every test that imports `config`. Overriding via
# `os.environ.setdefault` means real env wins (developer can point
# tests at a local .env if they want), but missing vars don't blow up
# collection. None of these names reaches a database or a writable store.
os.environ.setdefault("UW_API_KEY", "test-key")
os.environ.setdefault("LOG_LEVEL", "WARNING")

# The instant ``night_window.now`` is pinned to in every test: 10:00 CDT, day mode.
_DAY_MODE_NOW = datetime(2026, 9, 10, 15, 0, tzinfo=UTC)

# The instant ``handlers.interval_ba._now`` is pinned to in every test, and the three
# channels whose ``state.channels`` entries are cleared around each one.
_INTERVAL_BA_NOW = datetime(2000, 1, 1, tzinfo=UTC)
_INTERVAL_BA_CHANNELS = ("option_trades:SPY", "option_trades:SPXW", "option_trades:QQQ")

# Postgres INTEGER (int4) and BIGINT (int8) bounds, and the values an INTEGER
# column cannot hold, shared by the tests of every handler that bounds an integer
# column through ``utils.numbers.to_int`` (imported with ``from conftest import``).
INT32_MAX = 2**31 - 1
INT32_MIN = -(2**31)
INT64_MAX = 2**63 - 1
INT64_MIN = -(2**63)
# The two infinities (a string, since orjson rejects a bare one; the old helper
# raised OverflowError on them), a float infinity, one past each edge of int32,
# and a string far past it.
NOT_AN_INT32_COLUMN_VALUE = [
    "Infinity",
    "-Infinity",
    float("inf"),
    INT32_MAX + 1,
    str(INT32_MAX + 1),
    INT32_MIN - 1,
    "1e10",
    "1e400",
]

# Values no NUMERIC column is given, whatever its precision, for the handler tests of
# ``utils.numbers.to_decimal``: a NaN, quiet and signalling (a string, since orjson
# rejects a bare one; Postgres would store it, and the owner decided on 2026-12-18 that
# it is not stored), the two infinities (a string likewise; the old helper stored them
# and Postgres rejected them at flush), a float infinity, a value far past any column,
# two with an exponent past the decimal context's (the old helper raised Overflow on
# ``1e1000000`` at ``price * size``), and one below asyncpg's exponent floor (Postgres
# would round it to 0; asyncpg's encoder refuses it).
NOT_ANY_NUMERIC_COLUMN_VALUE = [
    "NaN",
    "sNaN",
    "Infinity",
    "-Infinity",
    float("inf"),
    "1e400",
    "-1e400",
    "1e1000000",
    "1e999999999",
    "1E-20000",
]


def largest_in_numeric_column(precision: int, scale: int) -> str:
    """The largest value NUMERIC(precision, scale) holds, as a string: all nines."""
    return "9" * (precision - scale) + "." + "9" * scale


def past_the_numeric_column(precision: int, scale: int) -> list[str]:
    """Two values NUMERIC(precision, scale) cannot hold, each past it a different way.

    The first is the smallest whole number with one integer digit too many. The
    second is the largest value with a 5 appended one place past the scale, which
    Postgres rounds up to that same number (half away from zero), so it is out
    only after rounding.
    """
    return [str(10 ** (precision - scale)), largest_in_numeric_column(precision, scale) + "5"]


def retry_policy() -> tuple[bool, bool, bool]:
    """The retry contexts a db call runs in: ``(refusal, connection_only, single)``.

    Reads ``db.refusal_retry()``, ``db.connection_retry_only()`` and ``db.single_attempt()``
    as set for the current task, for the handler tests that check which of them a write
    runs inside (imported with ``from conftest import``). ``db`` is imported here, not at
    the top, so that this module sets up its fake environment before ``config`` is read.
    """
    import db

    return (db._refusal_retry.get(), db._connection_retry_only.get(), db._single_attempt.get())


# Every attempt the stubs saw, in order. Module state is fine here: the list
# lives for one test process and never grows past the attempts of one run.
_attempts: list[str] = []


class DatabaseAccessBlocked(BaseException):
    """A test reached for a real database or a non-loopback address.

    A BaseException on purpose: the code under test wraps its connects in
    `except Exception`, which a plain Exception subclass would let swallow
    the block and report a green run.
    """


def _blocked(kind: str):
    def stub(*args, **kwargs):
        # The DSN is not recorded or echoed: it may be a real secret.
        _attempts.append(kind)
        raise DatabaseAccessBlocked(f"{kind}: {_BLOCK_MESSAGE}")

    return stub


# (module, attribute, label in the attempt log)
_CONNECT_POINTS = (
    (asyncpg, "connect", "asyncpg.connect"),
    (asyncpg, "create_pool", "asyncpg.create_pool"),
    (asyncpg.connection, "connect", "asyncpg.connection.connect"),
    (asyncpg.pool, "create_pool", "asyncpg.pool.create_pool"),
)


def _install_db_block() -> None:
    """Replace each asyncpg connect call with the blocking stub.

    Safe to call again: it only reassigns.
    """
    for module, attribute, kind in _CONNECT_POINTS:
        setattr(module, attribute, _blocked(kind))


_install_db_block()


def _is_loopback(address: object) -> bool:
    if not isinstance(address, tuple) or not address:
        return True  # AF_UNIX paths and the like
    host = address[0]
    if host in ("localhost", ""):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


@pytest.fixture(autouse=True)
def _tests_have_no_database_env_or_network(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test with the fake env, no writable-store token and a
    socket layer that refuses non-loopback connects.

    The refusal covers socket.connect and connect_ex only. The selector event
    loop (Linux) calls those; the Windows Proactor loop does not (it uses
    ConnectEx), so the socket guard does not bind there. Loopback is allowed.
    """
    for name, value in FAKE_ENV.items():
        monkeypatch.setenv(name, value)
    for name in BLOCKED_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)

    real_connect = socket.socket.connect
    real_connect_ex = socket.socket.connect_ex

    def _guard(real):
        def wrapper(self, address):
            if not _is_loopback(address):
                _attempts.append(f"socket.connect {address[0]}")
                raise DatabaseAccessBlocked(f"socket.connect {address[0]}: {_NETWORK_MESSAGE}")
            return real(self, address)

        return wrapper

    monkeypatch.setattr(socket.socket, "connect", _guard(real_connect))
    monkeypatch.setattr(socket.socket, "connect_ex", _guard(real_connect_ex))


@pytest.fixture(autouse=True)
def _empty_gauge_registry(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test with no memory gauges registered.

    Every handler constructor registers its size gauges in ``memory_stats``'s
    module-level registry, and the minute line and ``/metrics`` read all of it. A
    registry shared across tests would show one test's handlers in another's
    exact-shape assertions as soon as test order mattered. monkeypatch puts the
    original dict back afterwards.

    It looks the module up in ``sys.modules`` instead of importing it: a test
    module that touches the registry (or a handler) has imported it by the time
    any test runs, and a run that never imported it has no registry to reset.
    The self-tests in test_no_database_guard.py run a probe suite under a copy
    of this file in an empty directory, where ``src/`` is not on the path and an
    import here would fail every probe test at setup.
    """
    module = sys.modules.get("memory_stats")
    if module is not None:
        monkeypatch.setattr(module, "_gauges", {})


@pytest.fixture(autouse=True)
def _empty_table_shapes(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test with no table shape read and no insert path logged.

    ``db`` reads each table's shape once and keeps it for the process, and logs a
    table's insert path once. Without a reset, the first test to write a table
    would decide the statement every later test gets for that table name.

    Looked up in ``sys.modules`` for the same reason as ``_empty_gauge_registry``
    above.
    """
    module = sys.modules.get("db")
    if module is not None:
        monkeypatch.setattr(module, "_TABLE_SHAPES", {})
        monkeypatch.setattr(module, "_LOGGED_PATHS", {})


@pytest.fixture(autouse=True)
def _empty_capture_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test with no sends or held-back failures on any throttled report.

    ``sentry_setup.throttled_capture`` is one instance for the whole process, keyed by
    ``(site, handler)``, and each key sends at most 10 exceptions a minute. Without a
    reset, the tests that fail a handler named alike (or a test that fails the same
    handler 12 times) would use up another test's sends, by test order. The instance's
    slot dict is replaced through monkeypatch, so a handler or router that imported
    ``throttled_capture`` by name, or through the module, sees the same empty dict, and
    the original is put back afterwards.

    It looks the module up in ``sys.modules`` for the same reason as
    ``_empty_gauge_registry`` above: the probe suites in test_no_database_guard.py run
    under a copy of this file where ``src/`` is not on the path.
    """
    module = sys.modules.get("sentry_setup")
    if module is not None:
        monkeypatch.setattr(module.throttled_capture, "_slots", {})


@pytest.fixture(autouse=True)
def _fresh_interval_ba_process(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test as a freshly booted process for the live-settings record.

    ``_settings_recorded`` and ``_settings_failure_reported`` in
    ``handlers.interval_ba`` last for the life of the process, shared by the three
    Interval B/A handlers. Without a reset, the first test in the session to flush
    one of them would take the settings write and every later test would not, so a
    test that counts a fake database's inserts would pass or fail by test order.

    Looked up in ``sys.modules`` for the same reason as ``_empty_gauge_registry``
    above: a test module that touches a handler has imported it by the time any
    test runs, and the probe suites in test_no_database_guard.py run under a copy
    of this file where ``src/`` is not on the path.
    """
    module = sys.modules.get("handlers.interval_ba")
    if module is not None:
        monkeypatch.setattr(module, "_settings_recorded", False)
        monkeypatch.setattr(module, "_settings_failure_reported", False)


@pytest.fixture(autouse=True)
def _pin_the_interval_ba_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test with ``handlers.interval_ba._now`` at 2000-01-01 00:00 UTC.

    An Interval B/A handler with no join ack on record starts watching at the wall
    clock of its first tick, and judges no bucket that began before it. The tests feed
    ticks stamped at a fixed past instant (2026-05-12 in ``test_interval_ba.py`` and
    ``test_option_trades_dedupe.py``), which the real clock would make all pre-start.
    Not ``utils.timestamps._now_ms``: that clock also drives ``parse_timestamp``'s
    future-skew check. A test of the fallback sets ``_now`` itself.

    Looked up in ``sys.modules`` for the same reason as ``_fresh_interval_ba_process``
    above.
    """
    module = sys.modules.get("handlers.interval_ba")
    if module is not None:
        monkeypatch.setattr(module, "_now", lambda: _INTERVAL_BA_NOW)


@pytest.fixture(autouse=True)
def _no_interval_ba_ack_carries_over() -> Iterator[None]:
    """Remove the three Interval B/A channels from ``state.channels``, before and after each test.

    ``state`` is a module-level singleton. The router now stamps ``subscribed_at`` on every
    join ack at the real time, and an Interval B/A handler reads it at its first tick as
    the time it began watching, so an ack left by one test would make the next test's
    ticks (stamped in the past) pre-start skips, by test order.

    Looked up in ``sys.modules`` for the same reason as ``_fresh_interval_ba_process``
    above.
    """

    def drop() -> None:
        module = sys.modules.get("state")
        if module is not None:
            for name in _INTERVAL_BA_CHANNELS:
                module.state.channels.pop(name, None)

    drop()
    yield
    drop()


@pytest.fixture(autouse=True)
def _pin_the_clock_to_day_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test in day mode: ``night_window.now`` reads 10:00 CDT.

    A handler built on ``NightHoldHandler`` holds its rows between 18:00 and 05:00 CT
    and writes them on the hourly slot. Without this pin, whether its tests write
    straight away or hold would depend on when the suite runs. A test of the night
    behaviour overrides ``night_window.now`` itself.

    It imports the module (stdlib only) instead of looking it up in ``sys.modules``
    like the two fixtures above: a handler module imported inside a test would
    otherwise bring in an unpinned clock. The probe suites in test_no_database_guard.py
    run under a copy of this file where ``src/`` is not on the path, so a module
    that is not there is skipped.
    """
    try:
        import night_window
    except ModuleNotFoundError as exc:
        if exc.name != "night_window":
            raise
        return
    monkeypatch.setattr(night_window, "now", lambda: _DAY_MODE_NOW)


class SentryAlerts:
    """The Sentry events ``rate_limited_log.error`` sends, on a clock the test sets.

    ``events`` holds each ``sentry_setup.capture_message`` call as ``(message,
    kwargs)``; ``kwargs`` has ``level``, ``tags`` and ``context``. ``advance`` moves
    the throttle's clock, so a test can step past its 60 s window.
    """

    def __init__(self) -> None:
        self.events: list[tuple[str, dict]] = []
        self._now = 1000.0

    def clock(self) -> float:
        return self._now

    def advance(self, seconds: float) -> None:
        self._now += seconds

    @property
    def kinds(self) -> list[str]:
        """The ``kind`` tag of each event, in order."""
        return [kwargs["tags"]["kind"] for _, kwargs in self.events]


@pytest.fixture
def sentry_alerts(monkeypatch: pytest.MonkeyPatch) -> SentryAlerts:
    """A real throttled logger on a fake clock in every module that sends an alert for
    a value no column can hold, with ``sentry_setup.capture_message`` recorded.

    The handlers and ``utils.unusable`` import ``rate_limited_log`` by name, so each
    module's own reference is replaced (one limiter for all, as the module-level one
    is in production). The throttle is the real ``RateLimitedLogger``: a test that
    counts events counts what the window lets through. ``capture_message`` is patched
    at ``sentry_setup``, the boundary the throttle sends through.
    """
    import importlib

    import sentry_setup
    from logger_setup import RateLimitedLogger

    alerts = SentryAlerts()
    limiter = RateLimitedLogger(clock=alerts.clock)
    monkeypatch.setattr(
        sentry_setup, "capture_message", lambda msg, **kw: alerts.events.append((msg, kw))
    )
    for name in (
        "handlers.option_trades",
        "handlers.flow_alerts",
        "handlers.off_lit_trades",
        "handlers.net_flow",
        "handlers.gex_strike_expiry",
        "handlers.iv_feed",
        "utils.unusable",
    ):
        monkeypatch.setattr(importlib.import_module(name), "rate_limited_log", limiter)
    return alerts


class CapturedExceptions:
    """The exceptions ``sentry_setup.capture_exception`` was asked to send, on a clock the test sets.

    ``events`` holds each call as ``(exc, kwargs)``; ``kwargs`` has ``tags`` and
    ``context``, which carries ``failures_not_sent``. ``advance`` moves the monotonic
    clock ``ThrottledCapture`` reads, so a test can step past its 60 s window. The
    object stands in for ``sentry_setup.time``: the throttle reads only ``monotonic``.
    """

    def __init__(self) -> None:
        self.events: list[tuple[BaseException, dict]] = []
        self._now = 1000.0

    def monotonic(self) -> float:
        return self._now

    def advance(self, seconds: float) -> None:
        self._now += seconds

    @property
    def failures_not_sent(self) -> list[int]:
        """The ``failures_not_sent`` of each event sent, in order."""
        return [kwargs["context"]["failures_not_sent"] for _, kwargs in self.events]


@pytest.fixture
def captured_exceptions(monkeypatch: pytest.MonkeyPatch) -> CapturedExceptions:
    """Record every exception sent through ``sentry_setup.capture_exception``, on a fake clock.

    The throttled reports (``ThrottledCapture``) call ``capture_exception`` through
    ``sentry_setup``'s module global, so patching it there sees every send whatever
    module the report came from. The throttle's clock is ``sentry_setup.time``,
    replaced here; a test that counts sends counts what the window lets through.
    """
    import sentry_setup

    captures = CapturedExceptions()
    monkeypatch.setattr(
        sentry_setup, "capture_exception", lambda exc, **kw: captures.events.append((exc, kw))
    )
    monkeypatch.setattr(sentry_setup, "time", captures)
    return captures


class _AttemptsSinceTestStart:
    """The attempts one test made, for a self-test that provokes them.

    Entries logged before the test started belong to some other test that
    swallowed the block. They stay in the log, so the session-end check still
    names that offender; wiping the whole log would hide it.
    """

    def __init__(self) -> None:
        self._start = len(_attempts)

    @property
    def new(self) -> list[str]:
        return _attempts[self._start :]

    def discard(self) -> None:
        """Drop the entries this test added, and nothing earlier."""
        del _attempts[self._start :]


@pytest.fixture
def db_block_attempts() -> _AttemptsSinceTestStart:
    """The attempts this test makes. A self-test that provokes one discards it."""
    return _AttemptsSinceTestStart()


@pytest.fixture(scope="session", autouse=True)
def _tests_never_reach_a_database():
    """Fail the session if any test attempted a database or network connect.

    The stub raises in the test that tried, but a caller may swallow that;
    the log still has it.
    """
    yield
    if _attempts:
        listed = "\n".join(f"  {kind}" for kind in _attempts)
        pytest.fail(
            f"{_BLOCK_MESSAGE}; this run tried {len(_attempts)} time(s):\n"
            f"{listed}\n"
            "Mock the connection at the module boundary (patch "
            "db.asyncpg.create_pool, or the handler that calls it). A "
            "self-test that provokes an attempt on purpose calls "
            "db_block_attempts.discard() itself.",
            pytrace=False,
        )


# ---------------------------------------------------------------------------
# Log capture
# ---------------------------------------------------------------------------


class _LogRecordCollector(logging.Handler):
    """Keeps every LogRecord handed to it, with each ``extra`` field as an attribute."""

    def __init__(self) -> None:
        super().__init__(level=logging.DEBUG)
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


@pytest.fixture
def service_log_records() -> Iterator[list[logging.LogRecord]]:
    """The records the service logger emits, at every level.

    The project logger (``logger_setup.log``, the one ``connector`` and
    ``sentry_setup`` import) sets ``propagate=False``, so ``caplog`` never sees its
    records. A handler attached to the logger itself does.
    """
    from logger_setup import log

    collector = _LogRecordCollector()
    previous_level = log.level
    log.addHandler(collector)
    log.setLevel(logging.DEBUG)
    try:
        yield collector.records
    finally:
        log.removeHandler(collector)
        log.setLevel(previous_level)
