"""Fill checks: which sessions still have outcomes that are not settled.

A forward run must not count a session before the outcomes its study reads are
final. `pending_sessions` asks, with one read-only count on `lottery_finder_fires`,
which of the given sessions still hold a fire that the pass writing those outcomes
has not examined. `plan.FILL_CHECKS` names the checks a plan may take, and
`ml/plans/README.md` explains them.

A fire is settled by its marker column, never by a non-NULL outcome: a fire the
Full Tape cannot price keeps NULL for good, and a value written the same evening
is provisional.

The nightly image does not carry this module. Importing it reads no file, and
psycopg2 is imported only inside the functions that use it. `_connect`, the one
step that sees the database URL, lets no error's text out.
"""

from __future__ import annotations

import os
from collections.abc import Mapping, Sequence
from datetime import date
from types import MappingProxyType
from typing import Any

from . import envfiles
from .store import LedgerError


class FillsUnavailable(LedgerError):
    """The fill check could not run, so no session is known to be settled."""


# Copies of OUTCOME_VERSION and INVERSION_VERSION in
# scripts/enrich_lottery_outcomes.py; a test reads the script and holds them to it.
_OUTCOME_VERSION = 1
_INVERSION_VERSION = 2

# Each check: the outcome column the study reads (a label for the plan's author),
# the marker column the query tests, and the least marker that is settled. None
# asks nothing: the outcome is final at the close. The marker goes into the
# query's text, so it comes from here and from nowhere else.
_CHECKS: Mapping[str, tuple[str, str, int] | None] = MappingProxyType(
    {
        "lottery-trail30-10-settled": (
            "realized_trail30_10_pct",
            "outcome_tape_version",
            _OUTCOME_VERSION,
        ),
        "lottery-hard30m-settled": (
            "realized_hard30m_pct",
            "outcome_tape_version",
            _OUTCOME_VERSION,
        ),
        "lottery-tier50-holdeod-settled": (
            "realized_tier50_holdeod_pct",
            "outcome_tape_version",
            _OUTCOME_VERSION,
        ),
        "lottery-eod-settled": (
            "realized_eod_pct",
            "outcome_tape_version",
            _OUTCOME_VERSION,
        ),
        "lottery-flow-inversion-settled": (
            "realized_flow_inversion_pct",
            "inversion_version",
            _INVERSION_VERSION,
        ),
        "final-at-close": None,
    }
)


def pending_sessions(fill_check: str, sessions: Sequence[date]) -> frozenset[date]:
    """The `sessions` with at least one fire that is not settled for `fill_check`.

    A session with no fire is never pending. It runs at any hour, so it wakes a
    sleeping database, and it closes the connection before it returns so that the
    database can sleep again.

    Raises `LedgerError` for a name that is not a check, and `FillsUnavailable`
    when no connection can be made or the query meets a connection or timeout
    error (psycopg2's `OperationalError` or `InterfaceError`). Any other error of
    the query, such as a renamed column or a revoked grant, propagates unchanged:
    a rerun would not mend it.
    """
    if fill_check not in _CHECKS:
        raise LedgerError(f"unknown fill check: {fill_check!r:.80}")
    check = _CHECKS[fill_check]
    # A list: psycopg2 sends a list as an array, but a tuple as a record.
    days = list(sessions)
    if check is None or not days:
        return frozenset()
    _, marker, version = check
    query = (
        "SELECT date, count(*) FROM lottery_finder_fires WHERE date = ANY(%s) "
        f"AND NOT ({marker} IS NOT NULL AND {marker} >= %s) GROUP BY date"
    )
    connection = _connect()  # every failure here is already FillsUnavailable
    import psycopg2  # `_connect` has loaded it

    try:
        with connection.cursor() as cursor:
            cursor.execute(query, (days, version))
            rows = cursor.fetchall()
    except (psycopg2.OperationalError, psycopg2.InterfaceError) as error:
        raise _unavailable(error) from None
    finally:
        connection.close()
    return frozenset(day for day, _ in rows)


def _unavailable(error: Exception) -> FillsUnavailable:
    """The type's name only: a driver's own text can hold the URL and password."""
    return FillsUnavailable(f"the fill check could not run: {type(error).__name__}")


def _connect() -> Any:
    """A read-only connection to the database that `DATABASE_URL` names.

    The environment is read before the env files, as `store.open_store` reads the
    R2 names, and a test run is refused as `open_store` refuses one. Every failure
    raises `FillsUnavailable`, and a connection that was opened is closed first.
    """
    if "PYTEST_CURRENT_TEST" in os.environ:
        raise FillsUnavailable("a test may not open the real database")
    try:
        url = os.environ.get("DATABASE_URL") or dict(envfiles.read_env_files()).get(
            "DATABASE_URL"
        )
        if url:
            import psycopg2

            connection = psycopg2.connect(url, connect_timeout=10)
            try:
                connection.set_session(readonly=True)
                with connection.cursor() as cursor:
                    cursor.execute("SET statement_timeout = '60s'")
            except Exception:
                connection.close()
                raise
            return connection
    except Exception as error:
        raise _unavailable(error) from None
    raise FillsUnavailable("DATABASE_URL is not set")
