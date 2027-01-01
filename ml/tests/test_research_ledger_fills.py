"""Fill checks: which sessions still have a fire whose outcome is not settled.

`fills._connect` is replaced by a fake that records the SQL and its parameters.
The tests of `_connect` itself replace `psycopg2.connect` and then hide pytest's
variable. No test reaches a database. Every date, row and URL is made up.
"""

from __future__ import annotations

import ast
import sqlite3
import traceback
from datetime import date
from pathlib import Path
from typing import Any

import psycopg2
import psycopg2.errors
import pytest

from research_ledger import envfiles, fills, plan
from research_ledger.store import LedgerError, LedgerUnavailable

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "enrich_lottery_outcomes.py"
D1, D2 = date(2027, 1, 4), date(2027, 1, 5)
PASSWORD = "made-up-password"
URL = f"postgresql://made-up-user:{PASSWORD}@db.invalid/made-up"
PRICE_CHECKS = (
    "lottery-trail30-10-settled",
    "lottery-hard30m-settled",
    "lottery-tier50-holdeod-settled",
    "lottery-eod-settled",
)
# The brief's query, with the marker column of the check left open.
QUERY = (
    "SELECT date, count(*) FROM lottery_finder_fires WHERE date = ANY(%s) "
    "AND NOT ({marker} IS NOT NULL AND {marker} >= %s) GROUP BY date"
)


class FakeCursor:
    def __init__(self, connection: FakeConnection) -> None:
        self.connection = connection

    def __enter__(self) -> FakeCursor:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def execute(self, query: str, params: Any = None) -> None:
        self.connection.executed.append((query, params))
        if self.connection.fails_with is not None:
            raise self.connection.fails_with

    def fetchall(self) -> list[tuple[date, int]]:
        return list(self.connection.rows)


class FakeConnection:
    def __init__(self, rows=(), fails_with: Exception | None = None) -> None:
        self.rows = rows
        self.fails_with = fails_with
        self.executed: list[tuple[str, Any]] = []
        self.readonly: bool | None = None
        self.closes = 0

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def set_session(self, *, readonly: bool) -> None:
        self.readonly = readonly

    def close(self) -> None:
        self.closes += 1


def replace_connect(monkeypatch, connection: FakeConnection) -> list[FakeConnection]:
    """Make `_connect` hand out `connection`; the list holds one entry per call."""
    opened: list[FakeConnection] = []

    def connect() -> FakeConnection:
        opened.append(connection)
        return connection

    monkeypatch.setattr(fills, "_connect", connect)
    return opened


# ── the names and the versions ──────────────────────────────────────────────


def test_fill_checks_and_plan_names_agree():
    assert set(fills._CHECKS) == set(plan.FILL_CHECKS)
    for name, check in fills._CHECKS.items():
        if check is not None:  # what the owner reads at lock names what runs
            column, marker, _ = check
            assert column in plan.FILL_CHECKS[name]
            assert marker in plan.FILL_CHECKS[name]


def test_the_version_copies_match_the_enrichment_script():
    script = ast.parse(SCRIPT.read_text(encoding="utf-8"))
    values = {
        target.id: ast.literal_eval(node.value)
        for node in script.body
        if isinstance(node, ast.Assign)
        for target in node.targets
        if isinstance(target, ast.Name) and target.id.endswith("_VERSION")
    }

    assert fills._OUTCOME_VERSION == values["OUTCOME_VERSION"]
    assert fills._INVERSION_VERSION == values["INVERSION_VERSION"]


# ── which sessions are pending ──────────────────────────────────────────────


def test_pending_sessions_returns_dates_with_unsettled_fires(monkeypatch):
    replace_connect(monkeypatch, FakeConnection(rows=[(D1, 2)]))

    assert fills.pending_sessions("lottery-eod-settled", [D1, D2]) == {D1}


def test_a_session_with_no_fires_is_not_pending(monkeypatch):
    replace_connect(monkeypatch, FakeConnection(rows=[]))

    assert fills.pending_sessions("lottery-eod-settled", [D1, D2]) == set()


def test_the_query_binds_dates_and_version_as_parameters(monkeypatch):
    connection = FakeConnection()
    replace_connect(monkeypatch, connection)

    # A tuple, as `forward.eligible_sessions` returns: psycopg2 would send it as a
    # record, which `= ANY` cannot take, so a list must reach the driver.
    fills.pending_sessions("lottery-eod-settled", (D1, D2))

    [(query, params)] = connection.executed
    assert query == QUERY.format(marker="outcome_tape_version")
    assert params == ([D1, D2], 1)


@pytest.mark.parametrize("name", PRICE_CHECKS)
def test_the_four_price_checks_run_the_same_query(monkeypatch, name):
    connection = FakeConnection()
    replace_connect(monkeypatch, connection)

    fills.pending_sessions(name, [D1])

    expected = (QUERY.format(marker="outcome_tape_version"), ([D1], 1))
    assert connection.executed == [expected]


def test_flow_inversion_reads_the_inversion_marker(monkeypatch):
    connection = FakeConnection()
    replace_connect(monkeypatch, connection)

    fills.pending_sessions("lottery-flow-inversion-settled", [D1])

    expected = (QUERY.format(marker="inversion_version"), ([D1], 2))
    assert connection.executed == [expected]


def test_a_fire_is_pending_until_its_marker_reaches_the_version(monkeypatch):
    """The real predicate, run by an in-memory SQLite table of made-up fires."""
    unstamped, older, current, newer, mixed, empty = (
        date(2027, 2, day) for day in range(1, 7)
    )
    table = sqlite3.connect(":memory:")
    table.execute("CREATE TABLE lottery_finder_fires (date, inversion_version)")
    table.executemany(
        "INSERT INTO lottery_finder_fires VALUES (?, ?)",
        [
            (day.isoformat(), version)
            for day, version in [
                (unstamped, None),
                (older, 1),
                (current, 2),
                (newer, 3),
                (mixed, 2),
                (mixed, None),
            ]
        ],
    )

    class SqliteCursor(FakeCursor):
        def execute(self, query: str, params: Any = None) -> None:
            days, version = params
            marks = ", ".join("?" * len(days))
            text = query.replace("date = ANY(%s)", f"date IN ({marks})")
            values = [*(day.isoformat() for day in days), version]
            self.rows = table.execute(text.replace("%s", "?"), values).fetchall()

        def fetchall(self) -> list[tuple[date, int]]:
            return [(date.fromisoformat(day), count) for day, count in self.rows]

    connection = FakeConnection()
    monkeypatch.setattr(connection, "cursor", lambda: SqliteCursor(connection))
    replace_connect(monkeypatch, connection)

    found = fills.pending_sessions(
        "lottery-flow-inversion-settled",
        [unstamped, older, current, newer, mixed, empty],
    )

    table.close()
    assert found == {unstamped, older, mixed}


# ── no connection when there is nothing to ask ──────────────────────────────


def test_final_at_close_opens_no_connection(monkeypatch):
    opened = replace_connect(monkeypatch, FakeConnection())

    assert fills.pending_sessions("final-at-close", [D1, D2]) == set()
    assert opened == []


def test_no_sessions_opens_no_connection(monkeypatch):
    opened = replace_connect(monkeypatch, FakeConnection())

    assert fills.pending_sessions("lottery-eod-settled", []) == set()
    assert opened == []


@pytest.mark.parametrize("sessions", [[D1], []])
def test_an_unknown_check_is_refused(monkeypatch, sessions):
    opened = replace_connect(monkeypatch, FakeConnection())

    with pytest.raises(LedgerError, match="lottery-fire-outcome-filled") as caught:
        fills.pending_sessions("lottery-fire-outcome-filled", sessions)

    assert type(caught.value) is LedgerError  # not an outage that a rerun settles
    assert opened == []


# ── failures ────────────────────────────────────────────────────────────────


def test_the_connection_is_closed_on_success_and_on_error(monkeypatch):
    works = FakeConnection()
    replace_connect(monkeypatch, works)
    fills.pending_sessions("lottery-eod-settled", [D1])
    assert works.closes == 1

    fails = FakeConnection(fails_with=psycopg2.errors.QueryCanceled(URL))
    replace_connect(monkeypatch, fails)
    with pytest.raises(fills.FillsUnavailable, match="QueryCanceled"):
        fills.pending_sessions("lottery-eod-settled", [D1])
    assert fails.closes == 1


def assert_holds_no_secret(error: BaseException) -> None:
    """Neither the message nor the printed traceback holds the URL's password."""
    printed = "".join(traceback.format_exception(error))
    assert PASSWORD not in str(error)
    assert PASSWORD not in printed


@pytest.mark.parametrize(
    "outage",
    [
        psycopg2.OperationalError,
        psycopg2.InterfaceError,
        psycopg2.errors.AdminShutdown,  # an OperationalError, as a timeout is
    ],
)
def test_a_connection_failure_raises_fills_unavailable_without_the_url(
    monkeypatch, outage
):
    connection = FakeConnection(fails_with=outage(f"lost the connection to {URL}"))
    replace_connect(monkeypatch, connection)

    with pytest.raises(fills.FillsUnavailable, match=outage.__name__) as caught:
        fills.pending_sessions("lottery-eod-settled", [D1])

    assert_holds_no_secret(caught.value)
    assert connection.closes == 1


@pytest.mark.parametrize(
    "fault",
    [
        psycopg2.errors.UndefinedColumn,  # a renamed marker column
        psycopg2.errors.InsufficientPrivilege,  # a revoked grant
        psycopg2.DatabaseError,
        psycopg2.InternalError,
        psycopg2.DataError,
        TypeError,
    ],
)
def test_a_fault_that_waiting_cannot_mend_propagates_unchanged(monkeypatch, fault):
    raised = fault("made up")
    connection = FakeConnection(fails_with=raised)
    replace_connect(monkeypatch, connection)

    with pytest.raises(fault) as caught:
        fills.pending_sessions("lottery-eod-settled", [D1])

    assert caught.value is raised  # not turned into an outage that a rerun settles
    assert connection.closes == 1


def test_a_cause_connect_has_named_is_passed_on(monkeypatch):
    def connect() -> None:
        raise fills.FillsUnavailable("DATABASE_URL is not set")

    monkeypatch.setattr(fills, "_connect", connect)

    with pytest.raises(fills.FillsUnavailable, match="DATABASE_URL is not set"):
        fills.pending_sessions("lottery-eod-settled", [D1])


# ── the connection itself ───────────────────────────────────────────────────


@pytest.fixture
def driver(monkeypatch) -> list[tuple[tuple, dict, FakeConnection]]:
    """Replace `psycopg2.connect`; the list holds each call and its connection."""
    calls: list[tuple[tuple, dict, FakeConnection]] = []

    def connect(*args: Any, **kwargs: Any) -> FakeConnection:
        calls.append((args, kwargs, FakeConnection()))
        return calls[-1][2]

    monkeypatch.setattr(psycopg2, "connect", connect)
    monkeypatch.setattr(envfiles, "read_env_files", lambda: [])
    return calls


def leave_the_test_run(monkeypatch) -> None:
    """Hide pytest's variable; call it in the test body, after `driver`."""
    monkeypatch.delenv("PYTEST_CURRENT_TEST")


def test_connect_refuses_under_pytest(monkeypatch, driver):
    monkeypatch.setenv("DATABASE_URL", URL)

    with pytest.raises(fills.FillsUnavailable, match="a test may not open"):
        fills._connect()

    assert driver == []


def test_connect_opens_a_read_only_session_with_a_statement_timeout(
    monkeypatch, driver
):
    monkeypatch.setenv("DATABASE_URL", URL)
    leave_the_test_run(monkeypatch)

    connection = fills._connect()

    [(args, kwargs, made)] = driver
    assert (args, kwargs) == ((URL,), {"connect_timeout": 10})
    assert connection is made
    assert connection.readonly is True
    assert connection.executed == [("SET statement_timeout = '60s'", None)]
    assert connection.closes == 0  # the caller closes it


@pytest.mark.parametrize(
    ("in_environment", "expected"),
    [(URL, URL), (None, "postgresql://from-the-second-file")],
    ids=["environment", "env-files"],
)
def test_connect_takes_the_environment_before_the_env_files(
    monkeypatch, driver, in_environment, expected
):
    if in_environment is not None:
        monkeypatch.setenv("DATABASE_URL", in_environment)
    pairs = [
        ("DATABASE_URL", "postgresql://from-the-first-file"),
        ("DATABASE_URL", "postgresql://from-the-second-file"),
    ]
    monkeypatch.setattr(envfiles, "read_env_files", lambda: pairs)
    leave_the_test_run(monkeypatch)

    fills._connect()

    [(args, _, _)] = driver
    assert args == (expected,)


def test_a_missing_url_raises_fills_unavailable(monkeypatch, driver):
    leave_the_test_run(monkeypatch)

    with pytest.raises(fills.FillsUnavailable, match="DATABASE_URL is not set"):
        fills._connect()

    assert driver == []


def test_an_unreadable_env_file_raises_fills_unavailable(monkeypatch, driver):
    def unreadable() -> None:
        raise LedgerUnavailable("line 3 of .env.local is not a binding")

    monkeypatch.setattr(envfiles, "read_env_files", unreadable)
    leave_the_test_run(monkeypatch)

    with pytest.raises(fills.FillsUnavailable, match="LedgerUnavailable"):
        fills._connect()

    assert driver == []


def test_a_driver_that_cannot_connect_names_only_the_type(monkeypatch, driver):
    def refuse(url: str, **kwargs: Any) -> None:
        raise psycopg2.OperationalError(f"could not connect to {url}")

    monkeypatch.setattr(psycopg2, "connect", refuse)
    monkeypatch.setenv("DATABASE_URL", URL)
    leave_the_test_run(monkeypatch)

    with pytest.raises(fills.FillsUnavailable, match="OperationalError") as caught:
        fills._connect()

    assert_holds_no_secret(caught.value)


def test_a_session_that_cannot_be_set_up_is_closed(monkeypatch, driver):
    connection = FakeConnection(fails_with=psycopg2.OperationalError(URL))
    monkeypatch.setattr(psycopg2, "connect", lambda url, **kwargs: connection)
    monkeypatch.setenv("DATABASE_URL", URL)
    leave_the_test_run(monkeypatch)

    with pytest.raises(fills.FillsUnavailable, match="OperationalError") as caught:
        fills._connect()

    assert connection.closes == 1
    assert_holds_no_secret(caught.value)
