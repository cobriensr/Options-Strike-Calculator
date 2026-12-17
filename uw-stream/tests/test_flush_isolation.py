"""Tests for isolating a bad row in a handler flush.

Spec: docs/superpowers/specs/2026-12-16-uw-stream-flush-bad-row-isolation.md.
This file holds the pieces in the order they land: ``db.is_row_data_error``, the
predicate that says an error belongs to the rows rather than to the statement or the
connection (D1); the split in ``Handler._safe_flush`` and the per-handler opt-in
follow.

No real database. Every error is a real asyncpg exception class, built as asyncpg
builds it, so ``sqlstate`` is set the way it is in production: as a class attribute
for an error asyncpg raises client-side (``asyncpg.exceptions.DataError``), and as an
instance attribute, copied from the server's ``C`` field, for an error read off the
wire (``PostgresError.new``).
"""

from __future__ import annotations

import asyncpg.exceptions
import asyncpg.exceptions._base
import pytest

from db import is_row_data_error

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
