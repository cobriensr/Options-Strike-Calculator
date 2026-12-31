"""asyncpg connection pool and bulk-insert helpers.

A single pool serves every channel handler. Pool size is small (0 to 10
connections) because handlers batch writes — high concurrency is not the
bottleneck; batch size is. The floor is 0 so Neon can suspend when nothing
writes; see ``init_pool``.

The bulk helpers write a batch as one fixed-text ``INSERT … SELECT … FROM
unnest(…)`` per table, or as multi-row ``VALUES`` statements where a table
cannot take that; see ``_insert_chunks_with_retry``.
"""

from __future__ import annotations

import asyncio
import re
import socket
import time
from collections.abc import (
    Awaitable,
    Callable,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
    Sized,
)
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Final

import aiohttp
import asyncpg
import asyncpg.exceptions
import orjson

from bounded import pause_or_stop
from config import settings
from logger_setup import log, rate_limited_log
from sentry_setup import capture_message

# SQL identifiers are interpolated into the INSERT template as a literal
# (parameterized SQL doesn't accept table or column names as bind values).
# Today every caller passes module-level constants, so this regex is
# defense-in-depth: it stops a future handler from accidentally wiring a
# user-derived value (UW root symbol, request param, etc.) through these
# helpers and turning the bulk-insert path into a SQL injection sink.
# `re.ASCII` forces \w to match [A-Za-z0-9_] only — without the flag,
# \w matches Unicode word characters too, which would let an attacker
# sneak homoglyph-style identifiers past the gate.
_IDENTIFIER_RE = re.compile(r"^[A-Za-z_]\w*$", re.ASCII)


def _validate_identifier(name: str, *, kind: str) -> None:
    """Reject any string that isn't a safe unquoted Postgres identifier.

    Raises ValueError with a descriptive message so the failure surfaces
    loudly at the call site rather than as a Postgres syntax error miles
    away in the stack.
    """
    if not isinstance(name, str) or not _IDENTIFIER_RE.match(name):
        raise ValueError(
            f"Invalid SQL identifier ({kind}): {name!r}. "
            r"Must match ^[A-Za-z_]\w*$ (ASCII)"
        )


_pool: asyncpg.Pool | None = None

# Exception classes that signal a transient connection-class failure where
# the same call is safe to retry against a fresh pool connection. asyncpg
# raises ``TimeoutError`` (stdlib) when ``command_timeout`` fires; the
# ``PostgresConnectionError`` family covers Neon scale-down / restart
# fault paths; ``InterfaceError`` is raised when the underlying socket is
# already closed before we issue the next query.
#
# A Neon restart does not arrive as a connection-class error. The server
# sends SQLSTATE 57P01 (``AdminShutdownError``) to the live connections, 57P02
# (``CrashShutdownError``) after a crash, 57P03 (``CannotConnectNowError``)
# while it starts back up, and 53300 (``TooManyConnectionsError``) at the
# connection limit. None of them subclasses an entry above. A pool acquire that
# reconnects meanwhile can raise the stdlib ``ConnectionError`` family
# (refused, reset, aborted, broken pipe) or ``socket.gaierror`` (DNS).
#
# asyncpg itself raises a bare ``ConnectionError`` in ``connect_utils.py``
# (0.32.0 line numbers): at 959 for an error response before the TLS exchange
# and at 1015 for a close during the TLS handshake. Both are how a Neon that
# is starting up looks. At 965 ("rejected SSL upgrade") it is a config fault a
# retry cannot fix; only a pool reconnect can reach it (the boot connect is not
# retried), and the cost is two short backoffs before it surfaces.
#
# Deliberately left out:
# - ``QueryCanceledError`` (57014): a statement timeout or cancel would most
#   likely recur, and a retry doubles the load on a DB that is struggling.
# - bare ``OSError``: it also covers ``FileNotFoundError`` and
#   ``PermissionError``, which a retry cannot fix.
_TRANSIENT_DB_EXC: tuple[type[BaseException], ...] = (
    TimeoutError,
    asyncpg.exceptions.PostgresConnectionError,
    asyncpg.exceptions.ConnectionDoesNotExistError,
    asyncpg.exceptions.ConnectionFailureError,
    asyncpg.exceptions.InterfaceError,
    asyncpg.exceptions.AdminShutdownError,
    asyncpg.exceptions.CrashShutdownError,
    asyncpg.exceptions.CannotConnectNowError,
    asyncpg.exceptions.TooManyConnectionsError,
    ConnectionError,
    socket.gaierror,
)

# Conservative defaults: 3 total attempts (initial + 2 retries) with a
# small per-retry backoff. Caps total added latency at ~2s so a flush
# that triggered a Neon restart still completes inside the handler's
# batch interval budget on the happy retry path.
_DB_RETRY_MAX_ATTEMPTS = 3
_DB_RETRY_BACKOFF_S: tuple[float, ...] = (0.5, 1.5)

# True inside ``single_attempt()``. A ContextVar, so it scopes to the task
# that set it: the shutdown drain's final flush stops retrying while the other
# handlers' steady-state flushes, in their own tasks, keep the retry policy.
_single_attempt: ContextVar[bool] = ContextVar("db_single_attempt", default=False)


@contextmanager
def single_attempt() -> Iterator[None]:
    """Run every DB call inside the block once, with no transient retry.

    Two callers. The shutdown drain: Railway SIGKILLs at a fixed deadline, and a retry
    (backoff plus another ``command_timeout``) can only push the flush past it. The
    boot check in ``init_pool``: each try is one attempt, so the loop there sets the pace.
    ``connection_retry_only()`` takes precedence in either nesting order,
    because ``_with_db_retry`` reads its flag first. ``single_attempt()`` in turn
    takes precedence over ``refusal_retry()``, also in either order, so the drain
    stays at one attempt for a write that is otherwise given the longer retry.
    """
    token = _single_attempt.set(True)
    try:
        yield
    finally:
        _single_attempt.reset(token)


# Total seconds ``connection_retry_only()`` may sleep between attempts, and the
# delays it sleeps (the last repeats). 0.5 + 1 + 2 + 4 x 4 = 19.5 s over 7
# retries; an eighth 4 s sleep would make 23.5 s, past the budget, so the 8th
# attempt is the last. A Neon compute that was suspended takes a few seconds to
# accept connections, and the drain's 30 s deadline has room for the write itself
# after 19.5 s of waiting, when the drain starts the write at once. If the drain
# first waited on a consumer that was mid-``refusal_retry()`` (up to about 19.5 s),
# the write may get only about 10 s, the deadline can cut it, and a deadline hit
# reports the held rows through the drain-deadline event.
CONNECTION_RETRY_BUDGET_S: Final = 20.0
_CONNECTION_RETRY_BACKOFF_S: Final[tuple[float, ...]] = (0.5, 1.0, 2.0, 4.0)

# What ``connection_retry_only()`` raises at once even though
# ``is_transient_db_error`` calls it transient. ``TimeoutError``: asyncpg's
# ``command_timeout`` (30 s) fired, and a second one overruns the drain deadline.
# ``ValueError`` and ``TypeError``: a bad value, which no retry fixes. A
# ``ValueError`` that is also an ``InterfaceError`` (``asyncpg.exceptions._base.DataError``
# and ``ClientConfigurationError``) is transient by class. asyncpg 0.32's bind-encode
# failure is not one of them: it raises ``asyncpg.exceptions.DataError``, a
# ``PostgresError`` (SQLSTATE 22000, the encoder's exception as ``__cause__``) that is
# not in ``_TRANSIENT_DB_EXC``, so it is not transient and is raised at once anyway.
# ``TypeError`` is a bug in the caller's row, never a connection fault. No class in
# ``_TRANSIENT_DB_EXC`` is a ``TypeError`` today, so that entry guards against a future
# widening of it.
_NEVER_RETRIED_CONNECTION_ONLY: Final[tuple[type[BaseException], ...]] = (
    TimeoutError,
    ValueError,
    TypeError,
)

# True inside ``connection_retry_only()``; a ContextVar for the same reason as
# ``_single_attempt``.
_connection_retry_only: ContextVar[bool] = ContextVar("db_connection_retry_only", default=False)


@contextmanager
def connection_retry_only() -> Iterator[None]:
    """Retry connection errors for up to ``CONNECTION_RETRY_BUDGET_S``, nothing else.

    For the shutdown write of rows held overnight, which may land on a Neon
    compute that is still waking from suspend. Three rules:

    - Inside the block, a transient error other than ``TimeoutError`` is retried,
      sleeping 0.5, 1, 2, then 4 s between attempts for as long as the total slept
      stays within ``CONNECTION_RETRY_BUDGET_S``: 7 retries, 19.5 s. That is long
      enough for a suspended Neon compute to finish waking, and the drain's 30 s
      deadline has room, when the drain starts this write at once. A drain that
      first waited on a consumer mid-``refusal_retry()`` leaves it about 10 s,
      so the deadline can cut it, and a deadline hit reports the held rows
      through the drain-deadline event.
    - A ``TimeoutError`` is raised at once, because a second 30 s
      ``command_timeout`` would only overrun the drain deadline. So is a
      ``ValueError`` or ``TypeError``: a bad value, which retrying cannot fix.
      asyncpg 0.32's bind-encode failure is ``asyncpg.exceptions.DataError`` (a
      ``PostgresError``, SQLSTATE 22000, the encoder's exception as ``__cause__``).
      It is not transient, because it is not in ``_TRANSIENT_DB_EXC``, so it is
      raised at once as well.
    - It takes precedence over ``single_attempt()``: a block nested in both retries.
      It takes precedence over ``refusal_retry()`` too, so a block nested in both
      keeps these rules exactly: a ``TimeoutError`` is still raised at once.
    """
    token = _connection_retry_only.set(True)
    try:
        yield
    finally:
        _connection_retry_only.reset(token)


def _connection_retry_delays() -> tuple[float, ...]:
    """The sleeps ``connection_retry_only()`` makes: the backoff, cut where the
    next one would take the total past ``CONNECTION_RETRY_BUDGET_S``."""
    delays: list[float] = []
    total = 0.0
    while True:
        delay = _CONNECTION_RETRY_BACKOFF_S[min(len(delays), len(_CONNECTION_RETRY_BACKOFF_S) - 1)]
        if total + delay > CONNECTION_RETRY_BUDGET_S:
            return tuple(delays)
        delays.append(delay)
        total += delay


# What ``refusal_retry()`` raises at once even though ``is_transient_db_error`` calls
# it transient: ``ValueError`` and ``TypeError``, a bad value, which no retry fixes (see
# ``_NEVER_RETRIED_CONNECTION_ONLY``). Not ``TimeoutError``: that keeps the default
# policy's three attempts.
_NEVER_RETRIED_REFUSAL_RETRY: Final[tuple[type[BaseException], ...]] = (ValueError, TypeError)

# True inside ``refusal_retry()``; a ContextVar for the same reason as
# ``_single_attempt``.
_refusal_retry: ContextVar[bool] = ContextVar("db_refusal_retry", default=False)


@contextmanager
def refusal_retry() -> Iterator[None]:
    """Retry a refusal for up to ``CONNECTION_RETRY_BUDGET_S``; a timeout keeps 3 attempts.

    Meant for the three writes that cannot hold a batch through an outage: the
    Periscope snapshot upsert in ``PeriscopeHandler._write_job`` and the bodies of
    ``FuturesTradesHandler._write_rows`` and ``FuturesBlocksHandler._write_rows``. A
    Neon restart or a compute waking from suspend refuses connections for longer than
    the default policy's ~2 s of retry covers, and those writes have nowhere to wait.
    Inside the block, ``_with_db_retry`` keeps two counts and gives up at whichever
    limit a call reaches first, raising the error in hand:

    - A refusal is a transient error that is not a ``TimeoutError``, ``ValueError`` or
      ``TypeError`` (``CannotConnectNowError``, ``ConnectionRefusedError``, an
      ``InterfaceError`` from a connection a restart tore down, and the like). It is
      retried on the ``connection_retry_only()`` schedule: sleeps of 0.5, 1, 2, then
      4 s, for as long as the total slept stays within ``CONNECTION_RETRY_BUDGET_S``.
      That is 7 retries, 19.5 s, and the eighth refusal is raised.
    - A ``TimeoutError`` keeps the default policy: three attempts that ended in a
      timeout, sleeping ``_DB_RETRY_BACKOFF_S`` (0.5 then 1.5 s) between them. A timed
      out attempt has already cost a full ``command_timeout`` (30 s), so a longer
      retry would stall the handler's task for minutes.
    - A ``ValueError`` or ``TypeError`` is raised at once, as in
      ``connection_retry_only()``: a bad value, which a retry cannot fix.

    Where it is not used, and why (the spec is
    ``docs/superpowers/specs/2026-12-20-uw-stream-lease-acquire-and-flush-hold-design.md``,
    Parts 2 to 4). The handlers whose flush can safely run again keep the default
    policy: the spec's Part 3 is meant to give them a hold, and a longer retry would
    only delay it. The front-month lookups keep the default policy because of
    their 8 s box. The rollups wait for their next run. The shutdown drain keeps
    ``single_attempt()`` and the night hold's shutdown write keeps
    ``connection_retry_only()``; both take precedence over this block in either
    nesting order.
    """
    token = _refusal_retry.set(True)
    try:
        yield
    finally:
        _refusal_retry.reset(token)


def is_transient_db_error(exc: BaseException) -> bool:
    """Return True iff ``exc`` is a connection-class failure worth retrying.

    Exported (not underscored) so ``sentry_setup.before_send`` can fingerprint
    the same set of exceptions that the retry wrapper considers transient —
    keeps the "collapse 7 channel stacks into one Sentry group" guarantee
    aligned with the actual retry policy.

    An ``aiohttp.ClientError`` is never one, even when it also subclasses a class
    in the tuple (``ClientConnectionResetError`` is a ``ConnectionResetError``,
    ``ConnectionTimeoutError`` a ``TimeoutError``). It comes from the notify push
    to Vercel, not from Postgres, and the Sentry fingerprint would file it as a
    database outage.
    """
    if isinstance(exc, aiohttp.ClientError):
        return False
    return isinstance(exc, _TRANSIENT_DB_EXC)


# SQLSTATEs that start a flush hold besides the transient classes: 53200 (``out_of_memory``)
# and 53300 (``too_many_connections``). Not the whole 53 class, see ``is_outage_db_error``.
_OUTAGE_SQLSTATES: Final = ("53200", "53300")


def is_outage_db_error(exc: BaseException) -> bool:
    """Return True iff ``exc`` means Neon is down or out of connections or memory.

    A write that fails so waits and runs again. This decides which failed flushes ``Handler``
    holds (a handler with ``hold_on_outage``; spec
    ``2026-12-20-uw-stream-lease-acquire-and-flush-hold-design``, Part 3.2). True when either
    of these holds:

    - ``is_transient_db_error(exc)`` and ``exc`` is not a ``ValueError`` or ``TypeError``,
      as in ``_NEVER_RETRIED_CONNECTION_ONLY``. asyncpg's ``_base.DataError`` is an
      ``InterfaceError`` (transient by class) and a ``ValueError`` (a bad value), and a bad
      value held would wait for ever. A ``TimeoutError`` is held: asyncpg's
      ``command_timeout`` fires first on a Neon that does not answer.
    - ``exc`` is a ``PostgresError`` whose SQLSTATE is in ``_OUTAGE_SQLSTATES``. It reads
      the instance's ``sqlstate``, which ``PostgresError.new`` sets from the wire, so a
      code asyncpg has no class for is judged by its text.

    Never starts a hold, because waiting does not help:

    - 53100 (``disk_full``): it clears only when the owner acts, since the review traced it
      to Neon's size quota. 53400 (``configuration_limit_exceeded``) never clears.
    - 57014 (``query_canceled``): no server-side ``statement_timeout`` is known to be set
      for uw-stream's role (unverified), and a statement that is merely too slow raises
      the ``TimeoutError`` above, which is held.
    - Row data (``is_row_data_error``): the split takes those, and a bad row held would
      block every row behind it.

    The boot check in ``init_pool`` uses a wider rule of its own (spec Part 1, step 7).
    """
    if is_transient_db_error(exc) and not isinstance(exc, (ValueError, TypeError)):
        return True
    return isinstance(exc, asyncpg.exceptions.PostgresError) and exc.sqlstate in _OUTAGE_SQLSTATES


def is_row_data_error(exc: BaseException) -> bool:
    """Return True iff ``exc`` says the rows of a write are bad, not the statement.

    Only a Postgres error whose SQLSTATE is in class 22 (data exception: a value out
    of range, an untranslatable character, asyncpg's client-side ``DataError`` 22000),
    class 23 (integrity constraint violation: not-null, check, unique) or is exactly
    54000 (program limit exceeded, which covers an index row that is too large). A
    batch that fails this way may hold good rows beside the bad one. The subclasses of
    54000 (54001, 54011, 54023) are statement-wide and stay out, as does everything
    that fails every row alike: resources (53xxx), a statement timeout (57014), a
    read-only transaction (25006), an undefined table or column (42xxx) and a deadlock
    (40P01). A timeout, a ``ValueError`` or a ``TypeError`` is not a Postgres error.

    It reads the SQLSTATE text, never a list of classes: asyncpg maps a code it has no
    class for to ``UnknownPostgresError``, which carries the real code on the instance
    and ``None`` on the class.
    """
    if not isinstance(exc, asyncpg.exceptions.PostgresError):
        return False
    sqlstate = exc.sqlstate
    if not isinstance(sqlstate, str):
        return False
    return sqlstate.startswith(("22", "23")) or sqlstate == "54000"


async def _with_db_retry[T](
    label: str,
    func: Callable[[], Awaitable[T]],
) -> T:
    """Run ``func`` with exponential-ish backoff on transient DB errors.

    On a transient failure (`is_transient_db_error`), sleeps per
    ``_DB_RETRY_BACKOFF_S`` and re-invokes ``func``. The caller passes a
    fresh-acquire-and-transact closure so each attempt picks a new pool
    connection — required to recover from a connection the pool still
    thinks is alive but the wire underneath has been torn down by a Neon
    restart. Non-transient errors propagate immediately; the final
    transient error is re-raised after ``_DB_RETRY_MAX_ATTEMPTS``, or after
    the first attempt inside ``single_attempt()``. Inside
    ``connection_retry_only()`` (which wins over ``single_attempt()``) it is
    re-raised once the backoff would pass ``CONNECTION_RETRY_BUDGET_S``, and a
    ``TimeoutError``, ``ValueError`` or ``TypeError`` is re-raised at once.
    Inside ``refusal_retry()`` a refusal gets the ``connection_retry_only()``
    schedule and a ``TimeoutError`` keeps ``_DB_RETRY_MAX_ATTEMPTS`` attempts, each
    counted apart, and a ``ValueError`` or ``TypeError`` is re-raised at once.
    The precedence, first match wins: ``connection_retry_only()``, then
    ``single_attempt()``, then ``refusal_retry()``, then the default.
    Whatever ``func`` raises in a task that is being cancelled propagates at
    once, transient or not.
    """
    # First match wins, so at most one of the two flags is set.
    connection_only = refusal_mode = False
    refusals = timeouts = 0
    if _connection_retry_only.get():
        connection_only = True
        backoff = _connection_retry_delays()
        max_attempts = len(backoff) + 1
    elif _single_attempt.get():
        backoff = _DB_RETRY_BACKOFF_S
        max_attempts = 1
    elif _refusal_retry.get():
        refusal_mode = True
        # ``backoff`` is the refusals' schedule; a timeout reads ``_DB_RETRY_BACKOFF_S``.
        # ``max_attempts`` only bounds the loop, and is the most a call can make: every
        # refusal retry, every timeout retry, then the attempt that reaches a limit. The
        # except block below gives up as soon as either count does, so a call that fails
        # one way only stops earlier.
        backoff = _connection_retry_delays()
        max_attempts = len(backoff) + _DB_RETRY_MAX_ATTEMPTS
    else:
        backoff = _DB_RETRY_BACKOFF_S
        max_attempts = _DB_RETRY_MAX_ATTEMPTS
    last_exc: BaseException | None = None
    for attempt in range(max_attempts):
        try:
            return await func()
        except BaseException as exc:
            # A task with a cancel pending is being stopped: what ``func`` raised
            # is the cancel unwinding. asyncpg turns a cancelled query into
            # InterfaceError ("connection is closed"), which is transient below,
            # and a retry would write the rows on a fresh connection after the
            # drain deadline cancelled the flush and reported them lost. Same
            # rule as Handler._safe_flush.
            if (task := asyncio.current_task()) is not None and task.cancelling():
                raise
            if not is_transient_db_error(exc):
                raise
            if connection_only and isinstance(exc, _NEVER_RETRIED_CONNECTION_ONLY):
                raise
            if refusal_mode and isinstance(exc, _NEVER_RETRIED_REFUSAL_RETRY):
                raise
            last_exc = exc
            # ``kind_attempt`` of ``kind_limit`` is the attempt this error ends and the
            # limit it counts against: the log line shows them, and the call gives up
            # when the first reaches the second.
            if refusal_mode:
                # Two counts, kept apart: the call gives up at whichever limit it
                # reaches first, and raises the error in hand.
                if isinstance(exc, TimeoutError):
                    timeouts += 1
                    kind_attempt, kind_limit = timeouts, _DB_RETRY_MAX_ATTEMPTS
                    delay = _DB_RETRY_BACKOFF_S[min(timeouts - 1, len(_DB_RETRY_BACKOFF_S) - 1)]
                else:
                    refusals += 1
                    kind_attempt, kind_limit = refusals, len(backoff) + 1
                    delay = backoff[min(refusals - 1, len(backoff) - 1)]
            else:
                kind_attempt, kind_limit = attempt + 1, max_attempts
                delay = backoff[min(attempt, len(backoff) - 1)]
            if kind_attempt >= kind_limit:
                break
            log.warning(
                "db transient error; retrying",
                extra={
                    "label": label,
                    "attempt": kind_attempt,
                    "max_attempts": kind_limit,
                    "delay_s": delay,
                    "err_type": type(exc).__name__,
                    "err": str(exc),
                },
            )
            await asyncio.sleep(delay)
    # All retries exhausted — surface the original failure so Sentry's
    # ``before_send`` fingerprint can collapse cross-handler instances.
    assert last_exc is not None
    raise last_exc


# Postgres' wire-protocol parameter limit per statement is 32767 (signed
# int16). We cap a single multi-row INSERT at 30000 params to leave
# headroom against off-by-ones and any future reserved slots. Anything
# bigger gets sliced into multiple round-trips by `_chunked_rows`. An
# unnest statement has one param per column, so no batch is too big for it.
MAX_INSERT_PARAMS = 30000

# The longest statement text, in characters, that asyncpg prepares as a NAMED, cached
# statement; a longer one is prepared unnamed. This is asyncpg 0.32.0's own default,
# passed to the pool explicitly in `init_pool` so the pool and
# `_run_batch_with_retry`'s gate read one number. Never 0: asyncpg reads 0 as "no
# limit", which the gate's plain `<=` does not mirror.
MAX_CACHEABLE_STATEMENT_SIZE = 15 * 1024


def _build_multi_row_insert(
    table: str,
    cols: Sequence[str],
    rows: Sequence[tuple],
    *,
    suffix: str = "",
) -> tuple[str, list]:
    """Build (sql, flat_params) for a single multi-row INSERT.

    Produces ``INSERT INTO t (cols) VALUES ($1,$2,...), ($N+1,...), ...``
    with all rows' params flattened into one list, so a single
    ``conn.execute(sql, *flat_params)`` round-trip writes the entire
    batch — replacing asyncpg's ``executemany`` (which is N separate
    prepared-statement runs in one transaction, not pipelined).

    Caller is responsible for chunking — this builder rejects row sets
    whose total parameter count exceeds ``MAX_INSERT_PARAMS`` so a typo
    can't silently blow the Postgres wire-protocol limit at runtime.

    `suffix` is appended verbatim, e.g. ``"ON CONFLICT (...) DO NOTHING"``
    or ``"ON CONFLICT (...) DO UPDATE SET col = EXCLUDED.col"``.
    """
    _validate_identifier(table, kind="table")
    for col in cols:
        _validate_identifier(col, kind="column")
    params_per_row = len(cols)
    if not rows:
        return "", []
    total_params = len(rows) * params_per_row
    if total_params > MAX_INSERT_PARAMS:
        raise ValueError(
            f"_build_multi_row_insert: {len(rows)} rows x {params_per_row} cols = "
            f"{total_params} params exceeds MAX_INSERT_PARAMS={MAX_INSERT_PARAMS}"
        )
    col_list = ", ".join(cols)
    value_groups: list[str] = []
    flat: list = []
    for i, row in enumerate(rows):
        if len(row) != params_per_row:
            raise ValueError(
                f"_build_multi_row_insert: row {i} has {len(row)} values, expected {params_per_row}"
            )
        start = i * params_per_row + 1
        placeholders = ", ".join(f"${start + j}" for j in range(params_per_row))
        value_groups.append(f"({placeholders})")
        flat.extend(row)
    sql = f"INSERT INTO {table} ({col_list}) VALUES {', '.join(value_groups)}"
    if suffix:
        sql += f" {suffix}"
    return sql, flat


def _chunked_rows(
    rows: Sequence[tuple],
    params_per_row: int,
) -> Iterator[Sequence[tuple]]:
    """Yield slices of ``rows`` capped so each chunk fits MAX_INSERT_PARAMS.

    A no-op pass-through when ``rows`` already fits in one statement; for
    huge batches it splits into multiple round-trips automatically so
    callers never have to reason about the wire-protocol limit.
    """
    if not rows:
        return
    if params_per_row <= 0:
        raise ValueError("params_per_row must be positive")
    max_per_chunk = MAX_INSERT_PARAMS // params_per_row
    if max_per_chunk == 0:
        # A single row already exceeds the limit — surface immediately
        # rather than yielding an unflushable chunk.
        raise ValueError(
            f"_chunked_rows: params_per_row={params_per_row} exceeds "
            f"MAX_INSERT_PARAMS={MAX_INSERT_PARAMS} for a single row"
        )
    for start in range(0, len(rows), max_per_chunk):
        yield rows[start : start + max_per_chunk]


# A table's live columns, one row each. ``cast_type`` is ``format_type(…, -1)``:
# with NULL for the typmod, or through ``::regtype``, Postgres prints
# ``character`` for ``bpchar``, and a cast to ``character`` is ``character(1)``,
# which cuts a longer value short without an error. The two flags are booleans so
# that no ``"char"`` column has to be decoded.
_TABLE_SHAPE_SQL: Final = """
SELECT a.attname,
       format_type(a.atttypid, -1) AS cast_type,
       t.typcategory = 'A' AS is_array,
       (t.typtype = 'b' AND n.nspname = 'pg_catalog') AS builtin_base
FROM pg_attribute a
JOIN pg_type t ON t.oid = a.atttypid
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
"""

# The column ``WITH ORDINALITY`` adds to the unnest. The statement orders by it, so
# the rows go in, and take their row locks, in the order the caller gave them.
_UNNEST_ORDINAL: Final = "uw_unnest_ord"

# A column of one of these types travels as ``text[]``, each value dumped as the
# connection's codec would dump it, and is cast back in the SELECT, so asyncpg's
# ``jsonb[]`` encoding never matters.
_JSON_CAST_TYPES: Final = ("json", "jsonb")

# No other column may hold a sized iterable, apart from these four. asyncpg reads one
# inside an array parameter as a sub-array and ``unnest`` flattens it, so ``[x]``
# would be written as ``x`` (``_is_sub_array_iterable`` in its ``array.pyx``). It
# takes a tuple and a mapping as single values, but they are refused too. A ``VALUES``
# parameter of a text column refuses all of these.
# The guard also refuses a geometric value, though it belongs in its column: asyncpg's
# ``Point``, ``Box``, ``Line``, ``LineSegment`` and ``Circle`` are tuple subclasses
# (``Path`` and ``Polygon`` are sized iterables). None of the tables the bulk helpers
# write has a geometric column. A table that gains one would have every row with a
# value in it refused, so it must be kept on ``VALUES``.
_SINGLE_VALUE_ITERABLES: Final = (str, bytes, bytearray, memoryview)


@dataclass(frozen=True, slots=True)
class _TableShape:
    """What the catalog says about a table, as ``_unnest_cast_types`` reads it."""

    found: bool
    columns: frozenset[str]
    # Column to its cast type, for the built-in scalar columns only.
    cast_types: Mapping[str, str]
    has_array_column: bool


# One entry a table, so both are bounded by the fixed set of tables the handlers
# write. ``_TABLE_SHAPES`` holds what the catalog said until a write to the table
# fails with a Postgres error that is not transient (``_run_batch_with_retry``);
# ``_LOGGED_PATHS`` the path last logged.
_TABLE_SHAPES: dict[str, _TableShape] = {}
_LOGGED_PATHS: dict[str, str] = {}


async def _read_table_shape(conn: asyncpg.Connection, table: str) -> _TableShape:
    """Read ``table``'s shape from ``pg_catalog``. No such table gives no rows."""
    records = await conn.fetch(_TABLE_SHAPE_SQL, table)
    return _TableShape(
        found=bool(records),
        columns=frozenset(record["attname"] for record in records),
        cast_types={
            record["attname"]: record["cast_type"]
            for record in records
            if record["builtin_base"] and not record["is_array"]
        },
        has_array_column=any(record["is_array"] for record in records),
    )


def _unnest_cast_types(shape: _TableShape, columns: Sequence[str]) -> tuple[list[str] | None, str]:
    """Each column's cast type for the unnest statement, with ``"ok"``; or None, for
    ``VALUES``, with the first reason that applies.

    An array column keeps its table on ``VALUES`` whether or not it is written:
    ``unnest`` of a 2-D array flattens every element, so even one row of lists
    would break.
    """
    if not shape.found:
        return None, "table_not_found"
    if shape.has_array_column:
        return None, "array_column"
    if any(column not in shape.columns for column in columns):
        return None, "column_not_in_catalog"
    if any(column not in shape.cast_types for column in columns):
        return None, "type_not_builtin"
    return [shape.cast_types[column] for column in columns], "ok"


def _build_unnest_insert(
    table: str,
    columns: Sequence[str],
    cast_types: Sequence[str],
    rows: Sequence[tuple],
    *,
    suffix: str = "",
) -> tuple[str, list[list[Any]]]:
    """Build (sql, one list per column) for an INSERT that unnests an array per column.

    Produces ``INSERT INTO t (a, b) SELECT u.a, u.b FROM unnest($1::ta[], $2::tb[])
    WITH ORDINALITY AS u(a, b, uw_unnest_ord) ORDER BY u.uw_unnest_ord``. The text
    does not depend on the number of rows, and there is one parameter per column, so
    a batch of any size is one statement. ``cast_types`` comes from
    ``_unnest_cast_types``; ``suffix`` is appended as in ``_build_multi_row_insert``.

    Raises ``ValueError`` for a row of the wrong width. A value the arrays cannot
    carry (a json value orjson cannot dump, or in any other column a sized iterable
    that is not text or bytes) raises ``asyncpg.exceptions.DataError``, as asyncpg's
    encoder does for a bad ``VALUES`` parameter, so it counts as row data
    (``is_row_data_error``).
    """
    _validate_identifier(table, kind="table")
    for column in columns:
        _validate_identifier(column, kind="column")
        if column == _UNNEST_ORDINAL:
            raise ValueError(f"_build_unnest_insert: a column may not be named {_UNNEST_ORDINAL}")
    # Before the rows are turned into columns, which would drop a long row's extra
    # values without a word.
    for i, row in enumerate(rows):
        if len(row) != len(columns):
            raise ValueError(
                f"_build_unnest_insert: row {i} has {len(row)} values, expected {len(columns)}"
            )

    arrays: list[list[Any]] = []
    selected: list[str] = []
    params: list[str] = []
    for position, (column, cast_type) in enumerate(zip(columns, cast_types, strict=True), 1):
        values = [row[position - 1] for row in rows]
        if cast_type in _JSON_CAST_TYPES:
            arrays.append(_json_texts(column, values))
            selected.append(f"u.{column}::{cast_type}")
            params.append(f"${position}::text[]")
            continue
        for i, value in enumerate(values):
            if (
                isinstance(value, Iterable)
                and isinstance(value, Sized)
                and not isinstance(value, _SINGLE_VALUE_ITERABLES)
            ):
                raise asyncpg.exceptions.DataError(
                    f"row {i}, column {column}: a {type(value).__name__} in a scalar column"
                )
        arrays.append(values)
        selected.append(f"u.{column}")
        params.append(f"${position}::{cast_type}[]")

    col_list = ", ".join(columns)
    sql = (
        f"INSERT INTO {table} ({col_list}) SELECT {', '.join(selected)} "
        f"FROM unnest({', '.join(params)}) "
        f"WITH ORDINALITY AS u({col_list}, {_UNNEST_ORDINAL}) "
        f"ORDER BY u.{_UNNEST_ORDINAL}"
    )
    if suffix:
        sql += f" {suffix}"
    return sql, arrays


def _json_texts(column: str, values: Sequence[Any]) -> list[str | None]:
    """One json column's values as the text the unnest statement casts; None stays NULL."""
    texts: list[str | None] = []
    for i, value in enumerate(values):
        try:
            texts.append(None if value is None else _orjson_dumps_str(value))
        except TypeError as exc:  # orjson.JSONEncodeError is a TypeError
            raise asyncpg.exceptions.DataError(f"row {i}, column {column}: {exc}") from exc
    return texts


async def _insert_statements(
    conn: asyncpg.Connection,
    table: str,
    columns: Sequence[str],
    rows: Sequence[tuple],
    suffix: str,
) -> list[tuple[str, list]]:
    """The ``(sql, params)`` statements that write ``rows``: one unnest statement, or
    the chunked ``VALUES`` ones where the table cannot take it.

    ``conn`` reads the table's shape when no earlier write has.
    """
    shape = _TABLE_SHAPES.get(table)
    if shape is None:
        shape = _TABLE_SHAPES[table] = await _read_table_shape(conn, table)
    cast_types, reason = _unnest_cast_types(shape, columns)
    path = "values" if cast_types is None else "unnest"
    if _LOGGED_PATHS.get(table) != path:
        _LOGGED_PATHS[table] = path
        log.info("db insert path", extra={"table": table, "path": path, "reason": reason})
    if cast_types is None:
        return [
            _build_multi_row_insert(table, columns, chunk, suffix=suffix)
            for chunk in _chunked_rows(rows, len(columns))
        ]
    return [_build_unnest_insert(table, columns, cast_types, rows, suffix=suffix)]


def parse_insert_status(status: str | None) -> int:
    """Pull the row count out of asyncpg's ``"INSERT 0 N"`` status string.

    asyncpg returns the SQL command-tag as a str like ``"INSERT 0 247"``
    where the trailing integer is the rows actually written. Returns 0
    on an unparseable / missing status so callers don't have to special-
    case mocks.
    """
    if not status:
        return 0
    parts = status.split()
    if len(parts) < 3 or parts[0] != "INSERT":
        return 0
    try:
        return int(parts[-1])
    except ValueError:
        return 0


def _orjson_dumps_str(v: Any) -> str:
    """orjson returns bytes; the asyncpg text codec wants str."""
    return orjson.dumps(v).decode("utf-8")


async def _init_connection(conn: asyncpg.Connection) -> None:
    """Per-connection setup. Register codecs that map Python dict/list
    directly to JSONB / JSON columns via orjson — avoids manual
    ``json.dumps`` at every call site.
    """
    await conn.set_type_codec(
        "jsonb",
        encoder=_orjson_dumps_str,
        decoder=orjson.loads,
        schema="pg_catalog",
    )
    await conn.set_type_codec(
        "json",
        encoder=_orjson_dumps_str,
        decoder=orjson.loads,
        schema="pg_catalog",
    )


async def _no_reset(conn: asyncpg.Connection) -> None:
    """The pool's ``reset=``: leave the connection as it is when it goes back.

    asyncpg's default reset sends ``pg_advisory_unlock_all(); CLOSE ALL; UNLISTEN *;
    RESET ALL;`` on every release, one more round trip to Neon (about 20 ms) per
    flush. Before it calls a custom reset, ``PoolConnectionHolder.release`` still
    runs ``Connection._reset()``, which drops the listeners and rolls back an open
    transaction (asyncpg 0.32.0, ``pool.py`` and ``connection.py``); only the
    server-side session reset is skipped.

    Safe because nothing in ``src/`` keeps session state on a connection: an advisory
    lock, a ``LISTEN``, a cursor, a ``SET``. ``tests/test_no_session_state.py`` fails
    when something does. Spec: docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md,
    P4 step 2.
    """


# The boot check waits out a database outage instead of exiting: every Railway
# restart spends part of a fixed budget, and an exit during a Neon outage spent
# one per cycle. The pause between tries doubles from the first value to the
# cap. The third failure in a row is where the three attempts of the old boot gave
# up, so it is the first one reported; one still-failing check then reports again
# each ``_BOOT_CHECK_REPORT_S``.
_BOOT_CHECK_RETRY_INITIAL_S: Final = 0.5
_BOOT_CHECK_RETRY_MAX_S: Final = 5.0
_BOOT_CHECK_REPORT_S: Final = 600.0

# What fails the boot at once, because only a redeploy fixes it. Class 28 of SQLSTATE
# (``InvalidAuthorizationSpecificationError``) includes ``InvalidPasswordError``; 3D000 is
# an unknown database. ``ValueError`` includes asyncpg's ``ClientConfigurationError``
# (a bad DSN) and ``ssl.SSLCertVerificationError``. Every other ``Exception`` waits,
# not only ``_TRANSIENT_DB_EXC``: at boot that set misses a plain network ``OSError``
# (``ENETUNREACH``, ``EHOSTUNREACH``), asyncio's ``OSError('Multiple exceptions: ...')``
# when every address refuses, and a ``XX000`` from a compute that failed to start.
_BOOT_CONFIG_ERRORS: Final[tuple[type[BaseException], ...]] = (
    asyncpg.InvalidAuthorizationSpecificationError,
    asyncpg.InvalidCatalogNameError,
    ValueError,
    TypeError,
)


def _discard_pool(pool: asyncpg.Pool) -> None:
    """Forget ``pool`` and terminate it: a pool whose boot check did not pass is not kept."""
    global _pool
    _pool = None
    # terminate(), not close(): a failed check leaves nothing to drain, and
    # close() waits for every connection to be released. terminate() closes the
    # connections that are established. A connect still in flight is not ended by it
    # (asyncpg's PoolConnectionHolder.terminate acts only on an open connection): that
    # connect finishes on its own, bounded by the connect timeout, and then fails
    # because the pool is closing. A cleanup failure is logged and must not replace
    # the check's error (a bad DATABASE_URL has to surface as itself).
    try:
        pool.terminate()
    except Exception as cleanup_exc:
        log.warning(
            "asyncpg pool terminate failed after a failed boot check",
            extra={"err_type": type(cleanup_exc).__name__, "err": str(cleanup_exc)},
        )


def _mark_retrieved(task: asyncio.Future) -> None:
    """Read a finished boot check's error, so one that nobody awaits (the check lost the
    race to ``stop``, or died answering the cancel) is not logged as never retrieved."""
    if not task.cancelled():
        task.exception()


async def _race_boot_check(stop: asyncio.Event) -> asyncio.Future | None:
    """Run one boot check and wait for it or for ``stop``, whichever comes first.

    Returns the finished check, or None when ``stop`` came first, after cancelling the
    check and giving it up to a second to unwind. ``asyncio.wait`` cancels neither task,
    so the ``finally`` does, on every path including a cancel of the caller.

    A tie goes to the check: when it finishes in the same wake as ``stop``, it is
    returned, and the caller returns its pool with ``stop`` left set
    (``test_the_checks_outcome_wins_a_tie_with_stop``). ``WsLease.acquire``'s
    ``stop.is_set()`` test before its first poll, and the
    ``not acquired and stop.is_set()`` return in ``_run`` that follows it, depend on
    that: ``acquire`` gets a set ``stop``, returns False without polling, and ``_run``
    exits cleanly.
    """
    # Created inside the block: a task reads ``_single_attempt`` from the context it
    # was created in, so the check is one attempt and this loop sets the pace.
    with single_attempt():
        check = asyncio.ensure_future(fetch("boot_check", "SELECT 1"))
    check.add_done_callback(_mark_retrieved)
    stop_wait = asyncio.ensure_future(stop.wait())
    try:
        await asyncio.wait({check, stop_wait}, return_when=asyncio.FIRST_COMPLETED)
        if check.done():
            return check
        check.cancel()
        # asyncpg can sit in a connect that ignores a cancel for a while, so the wait is
        # bounded. init_pool does not wait for that connect beyond this second: it
        # finishes on its own, bounded by the connect timeout, and fails on the pool
        # that init_pool then terminates (_mark_retrieved reads its error).
        await asyncio.wait({check}, timeout=1.0)
        return None
    finally:
        stop_wait.cancel()
        if not check.done():
            check.cancel()


async def init_pool(*, stop: asyncio.Event) -> asyncpg.Pool | None:
    """Create the global pool and prove the database answers, waiting out an outage.

    Idempotent. The pool opens no connection at creation (``min_size=0``), so a boot
    check runs ``SELECT 1`` through ``fetch``, one attempt per try, raced against ``stop``.

    - The check passes: the pool is returned.
    - It fails with a configuration error (``_BOOT_CONFIG_ERRORS``: a bad
      ``DATABASE_URL``, role or database): the pool is terminated, ``_pool`` is left
      None and the error is raised, because only a redeploy fixes it. So is any
      ``BaseException`` that is not an ``Exception``; the test suite's no-database guard
      is one, and waiting on it would hang.
    - It fails with anything else: the pool is terminated and, after a pause that
      doubles from 0.5 s to 5 s, a fresh pool is built and the check run again. The
      wait has no limit; it is reported to Sentry from the third failure in a row and
      every ``_BOOT_CHECK_REPORT_S`` after.
    - ``stop`` is set, before a try or during a pause or a check: the pool is
      terminated, ``_pool`` is left None and None is returned.
    - The check passes in the same wake as ``stop``: the check wins, and the pool is
      returned with ``stop`` still set. ``WsLease.acquire`` tests ``stop`` before its
      first poll, and ``_run`` returns on ``not acquired and stop.is_set()``, because
      of this.
    - ``init_pool`` is cancelled, or the check ends cancelled by itself: the same
      cleanup, then the ``CancelledError`` goes on.

    The first failure of each exception type in one call also logs its traceback, so a
    bug in the boot path is not hidden by the wait.
    """
    global _pool
    if _pool is not None:
        return _pool
    started = time.monotonic()
    delay = _BOOT_CHECK_RETRY_INITIAL_S
    failures = 0
    last_report: float | None = None
    # The exception types that have logged a traceback in this call: bounded by the
    # number of distinct types one wait can meet, and gone when the call returns.
    seen_types: set[type[BaseException]] = set()
    while not stop.is_set():
        # max_size: 5 handlers x 2 + headroom for health check + manual queries.
        #
        # min_size is 0 so Neon can suspend its compute when nothing writes
        # (weekends, the CME 16:00-17:00 CT break). In asyncpg 0.32 a floor above 0
        # reconnects the moment Neon closes the idle connections (Pool.
        # _schedule_min_size_maintenance runs whenever get_size() < min_size), and
        # floor connections are exempt from the 300 s max_inactive_connection_lifetime
        # close, so the pool woke the compute on every suspend. With 0 both stop:
        # idle connections close after 300 s and the next write opens one (the
        # reconnect is covered by _with_db_retry). Spec:
        # docs/superpowers/specs/2026-11-16-uw-stream-pool-floor.md.
        #
        # reset is a no-op, so a release costs no round trip: see _no_reset.
        #
        # max_cacheable_statement_size is asyncpg's own default, passed so that
        # _run_batch_with_retry reads the same number when it decides whether a
        # statement is one asyncpg will name (a statement over it is prepared unnamed).
        pool = await asyncpg.create_pool(
            dsn=settings.database_url,
            min_size=0,
            max_size=10,
            command_timeout=30,
            init=_init_connection,
            reset=_no_reset,
            max_cacheable_statement_size=MAX_CACHEABLE_STATEMENT_SIZE,
        )
        # fetch() reads the pool through get_pool(), so _pool is set before the check.
        _pool = pool
        try:
            check = await _race_boot_check(stop)
            # Read inside the guard: a check that ended cancelled with no cancel of
            # init_pool (a bare CancelledError from inside fetch) raises here.
            exc = None if check is None else check.exception()
        except BaseException:
            # init_pool itself was cancelled, or the check was: no unchecked pool may
            # stay set.
            _discard_pool(pool)
            raise
        if check is None:
            _discard_pool(pool)
            return None
        if exc is None:
            log.info("asyncpg pool ready (min=0 max=10)")
            if failures:
                log.info(
                    "database answered after boot check failures",
                    extra={
                        "failures": failures,
                        "waited_s": round(time.monotonic() - started, 1),
                    },
                )
            return pool
        _discard_pool(pool)
        if not isinstance(exc, Exception) or isinstance(exc, _BOOT_CONFIG_ERRORS):
            raise exc
        failures += 1
        # Every error but a config one waits, so a real bug in the boot path (an
        # AttributeError, say) would leave no stack: the throttled line and the Sentry
        # event carry only the type and text. Log the traceback once per type; Railway's
        # logs keep it.
        if type(exc) not in seen_types:
            seen_types.add(type(exc))
            log.warning(
                "boot database check error: traceback of the first failure of this type",
                extra={"err_type": type(exc).__name__, "err": str(exc)[:300]},
                exc_info=exc,
            )
        rate_limited_log.warning(
            scope="db",
            kind="boot_check_failed",
            message="boot database check failed; waiting to try again",
            extra={
                "err_type": type(exc).__name__,
                "err": str(exc)[:300],
                "failures": failures,
                "retry_in_s": delay,
            },
        )
        now = time.monotonic()
        if failures >= _DB_RETRY_MAX_ATTEMPTS and (
            last_report is None or now - last_report >= _BOOT_CHECK_REPORT_S
        ):
            capture_message(
                "uw-stream boot check: database unreachable; waiting",
                level="error",
                tags={"component": "db", "reason": "boot_db_unreachable"},
                context={
                    "err_type": type(exc).__name__,
                    "err": str(exc)[:300],
                    "failures": failures,
                },
            )
            last_report = now
        # A ``stop`` that ends the pause ends the loop at its condition.
        await pause_or_stop(stop, delay)
        delay = min(delay * 2, _BOOT_CHECK_RETRY_MAX_S)
    return None


def get_pool() -> asyncpg.Pool:
    """Return the live pool. Raises if init_pool was not called."""
    if _pool is None:
        raise RuntimeError("Pool not initialized. Call init_pool() first.")
    return _pool


async def close_pool() -> None:
    """Drain and close the pool. Safe to call on shutdown.

    ``_pool`` is None afterwards whatever ``close`` does. If it raises, or the
    shutdown step's bound cancels it, asyncpg has terminated the pool, which
    must not be handed out again; the exception still propagates.
    """
    global _pool
    pool = _pool
    if pool is None:
        return
    try:
        await pool.close()
    finally:
        _pool = None
    log.info("asyncpg pool closed")


async def fetch(label: str, sql: str, *args: Any) -> list[asyncpg.Record]:
    """Run one read statement with bound ``$n`` args and return its rows.

    Goes through ``_with_db_retry`` like the bulk writers, so a transient
    Neon failure retries on a fresh pool connection. ``sql`` is a constant of
    the caller's; values only ever travel as ``args``.
    """

    async def _attempt() -> list[asyncpg.Record]:
        async with get_pool().acquire() as conn:
            return await conn.fetch(sql, *args)

    return await _with_db_retry(label, _attempt)


async def execute(label: str, sql: str, *args: Any) -> str:
    """Run one write statement with bound ``$n`` args; return its command tag.

    Retried on a transient failure like ``fetch``, so the statement must
    converge when replayed: an ``ON CONFLICT DO NOTHING`` insert, or an upsert
    that only raises a value.
    """

    async def _attempt() -> str:
        async with get_pool().acquire() as conn:
            return await conn.execute(sql, *args)

    return await _with_db_retry(label, _attempt)


# One planner setting of ``execute_in_transaction``: the name and the value are
# parameters, and the literal ``true`` (``is_local``) ends the setting with the
# transaction, at commit and at rollback alike, so nothing is left on the pooled
# connection (the pool's reset is a no-op; ``tests/test_no_session_state.py`` holds
# the line: this call is the one ``set_config`` form it lets through).
_SET_LOCAL_SQL = "SELECT set_config($1, $2, true)"


async def _run_timed(
    conn: asyncpg.Connection,
    label: str,
    position: int | str,
    sql: str,
    params: Sequence[object],
    timeout: float | None,
) -> tuple[str, float]:
    """Run one statement of ``execute_in_transaction``; return its tag and seconds.

    A statement that raises is logged once, before the error leaves the attempt: the
    retry layer, and the caller after it, name the error, but not the statement that
    raised it or how long it ran, which a committed attempt's timings cannot say
    about an attempt that failed. A cancel unwinding through the call is not a
    statement that failed, and is not logged.
    """
    started = time.monotonic()
    try:
        tag = await conn.execute(sql, *params, timeout=timeout)
    except Exception as exc:
        log.warning(
            "db transaction statement failed",
            extra={
                "label": label,
                "statement": position,
                "elapsed_s": round(time.monotonic() - started, 1),
                "err_type": type(exc).__name__,
            },
        )
        raise
    return tag, time.monotonic() - started


async def execute_in_transaction(
    label: str,
    statements: Sequence[tuple[str, Sequence[object]]],
    *,
    timeout: float | None = None,
    settings: Mapping[str, str] | None = None,
) -> list[tuple[str, float]]:
    """Run every ``(sql, params)`` pair on one connection, in one transaction.

    Returns one ``(command tag, elapsed seconds)`` per statement, in statement order
    (the tag is ``"INSERT 0 n"`` for an insert), from the attempt that committed: a
    caller that must know a statement wrote nothing reads its row count there, and
    one that wants to know which statement was slow reads its seconds, timed around
    its own ``conn.execute``. A retried transaction returns the retry's, never the
    rolled-back attempt's.

    ``settings`` are Postgres settings (a planner switch, say) for the transaction
    alone. Each pair is sent as ``set_config(name, value, true)`` after ``BEGIN`` and
    before the first statement, inside the attempt, so a retry on a new connection
    sets them again, and they end at commit or rollback whichever it is. They are no
    entry in the result. Name and value travel as parameters.

    The statements commit together or not at all: the first one that raises rolls
    back the ones before it, and the rest do not run. A transient failure retries
    the whole transaction on a fresh connection (acquire, ``BEGIN``, every
    statement), never one statement alone: the statements before the failure were
    rolled back with it, so a retry that resumed at the failed one would commit a
    partial set. The statements must therefore converge when replayed (an
    ``ON CONFLICT DO NOTHING`` insert is that), because an attempt that committed
    before its reply was lost is run again.

    Each statement gets its own limit, so a long transaction is bounded per
    statement, not as a whole: ``timeout`` seconds when given, which replaces the
    pool's ``command_timeout`` (30 s) for these statements, else the pool's, which
    is what asyncpg's ``timeout=None`` means. The settings get the same limit. A
    statement that outruns it raises ``TimeoutError``, a transient error: the
    transaction rolls back and is retried whole, like any other. ``sql`` is a
    constant of the caller's; values only ever travel as ``params``.

    A statement that raises logs ``db transaction statement failed`` with the
    ``label``, its 0-based ``statement`` index (``"settings"`` for a setting),
    ``elapsed_s`` and ``err_type``, once for each attempt it fails, and the error
    then takes the path above.
    """

    async def _attempt() -> list[tuple[str, float]]:
        async with get_pool().acquire() as conn, conn.transaction():
            for name, value in (settings or {}).items():
                await _run_timed(conn, label, "settings", _SET_LOCAL_SQL, (name, value), timeout)
            return [
                await _run_timed(conn, label, index, sql, params, timeout)
                for index, (sql, params) in enumerate(statements)
            ]

    return await _with_db_retry(label, _attempt)


async def bulk_insert_ignore_conflict(
    table: str,
    columns: list[str],
    rows: list[tuple[Any, ...]],
    conflict_cols: list[str],
) -> int:
    """Insert many rows with `ON CONFLICT (...) DO NOTHING`.

    Writes the batch as one unnest statement, or as one multi-row INSERT per
    chunk (chunked at ``MAX_INSERT_PARAMS`` so a 30k+ row batch still
    completes) where the table keeps ``VALUES``; see
    ``_insert_chunks_with_retry``. Either way it is far fewer network
    round-trips than one per row. asyncpg's ``executemany`` is NOT
    pipelined — it issues N separate prepared-statement runs in one
    transaction, so a 500-row batch x ~10ms RTT to Neon was ~5s per flush,
    exceeding the default 2s ``WS_BATCH_INTERVAL_MS`` ceiling.

    Returns the actual rows inserted, parsed from asyncpg's
    ``"INSERT 0 N"`` status string. With ON CONFLICT DO NOTHING the
    returned count can be < ``len(rows)`` when duplicates were skipped
    — handler call sites use this to compute a dedup rate alongside
    ``write_attempted``.
    """
    if not rows:
        return 0

    for cc in conflict_cols:
        _validate_identifier(cc, kind="conflict_col")
    conflict_clause = ", ".join(conflict_cols)
    suffix = f"ON CONFLICT ({conflict_clause}) DO NOTHING"

    # ON CONFLICT DO NOTHING makes a retried batch idempotent.
    return await _insert_chunks_with_retry(
        f"bulk_insert_ignore_conflict:{table}", table, columns, rows, suffix
    )


async def bulk_insert_returning_keys(
    table: str,
    columns: list[str],
    rows: list[tuple[Any, ...]],
    conflict_cols: list[str],
) -> set[tuple[Any, ...]]:
    """``bulk_insert_ignore_conflict`` that says which rows it inserted.

    Returns the ``conflict_cols`` values, as tuples in that order, of the rows this
    call wrote. A row that conflicted is not in the set.

    ``ON CONFLICT DO NOTHING`` makes a replayed batch converge: the replay writes
    nothing twice. But the replay returns only what it inserted itself, so a row that
    a first attempt stored before its reply was lost is missing from the set. The
    caller must treat a missing key as "maybe stored", not as "not stored"
    (``NetFlowHandler`` reads it back, except after its last placement round, where a
    lost reply makes a stored row count as lost).
    """
    if not rows:
        return set()

    for cc in conflict_cols:
        _validate_identifier(cc, kind="conflict_col")
    keys = ", ".join(conflict_cols)
    suffix = f"ON CONFLICT ({keys}) DO NOTHING RETURNING {keys}"

    async def _fetch(conn: asyncpg.Connection, sql: str, params: list) -> list[asyncpg.Record]:
        return await conn.fetch(sql, *params)

    returned = await _run_batch_with_retry(
        f"bulk_insert_returning_keys:{table}", table, columns, rows, suffix, _fetch
    )
    return {tuple(record[c] for c in conflict_cols) for records in returned for record in records}


async def _insert_chunks_with_retry(
    label: str,
    table: str,
    columns: Sequence[str],
    rows: Sequence[tuple[Any, ...]],
    suffix: str,
) -> int:
    """Write ``rows`` with one statement or several, all of them or none.

    A table with no array column, whose inserted columns are all built-in scalar
    types, takes one ``INSERT … SELECT … FROM unnest(…)``
    (``_build_unnest_insert``): its text is the same for every batch size, so
    asyncpg names and caches it, and it holds any batch. Every other table keeps
    multi-row ``VALUES`` statements (``_build_multi_row_insert``), chunked at
    ``MAX_INSERT_PARAMS``, whose text changes with the row count. Which one
    applies is read from the catalog on the table's first write and kept for the
    process. A write that fails with a Postgres error that is not transient
    forgets it, so the next write reads the catalog again and picks up a column
    widened or a table created since boot. During a split that is at most one
    extra catalog round trip per failed sub-call.

    A batch that is one statement asyncpg will name and cache, its text at most
    ``MAX_CACHEABLE_STATEMENT_SIZE`` characters, runs on the acquired connection
    with no explicit transaction. A single statement is atomic by itself, and
    skipping ``BEGIN`` and ``COMMIT`` saves two round trips to Neon (about 20 ms
    each). Every other batch runs in one explicit transaction: a batch of several
    chunks, so a chunk-mid failure rolls the whole batch back (keeping semantics
    tight if a malformed payload sneaks past a handler's ``_transform``
    validator), and a single statement over the limit, for the reason below. No
    rows make no ``VALUES`` chunks and take the transaction path, as they always
    did; the public helpers return before that.

    Why only a named statement runs bare: ``DATABASE_URL`` is Neon's pooler
    (PgBouncer, ``pool_mode=transaction``), which hands the client a server
    connection only while a transaction is open or a statement is running, and
    may pick another one at each Sync that leaves the client idle. asyncpg
    prepares a statement over the limit unnamed, as Parse + Describe + Flush
    with no Sync. Between that Parse and its Bind it can send a Close + Sync
    (``_cleanup_stmts``, for cached statements that expired after 300 s) or an
    introspection Sync. Outside a transaction the pooler may then route the
    Bind to a different server connection, where the unnamed statement does not
    exist: error 26000, not transient, and the batch is lost. Inside
    ``conn.transaction()`` the server connection stays the same until the
    ``COMMIT``. A named statement is one the pooler tracks
    (``max_prepared_statements``) and prepares again wherever it is sent. Owner
    decision 2026-12-23; spec:
    docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md, P4 step 2.

    Wrapped in ``_with_db_retry`` so a transient Neon-side connection
    tear-down (scale-down, restart, admin terminate) absorbs into a
    silent retry. Every caller's ``suffix`` must make a replayed batch
    converge to the same state; each public helper says why its suffix does.

    The statements, the attempt, its retry and the shape reset are all in
    ``_run_batch_with_retry``, which ``bulk_insert_returning_keys`` shares, so these
    rules are its rules too.

    Returns the summed row counts from asyncpg's ``"INSERT 0 N"`` status.
    """

    async def _execute(conn: asyncpg.Connection, sql: str, params: list) -> int:
        return parse_insert_status(await conn.execute(sql, *params))

    return sum(await _run_batch_with_retry(label, table, columns, rows, suffix, _execute))


async def _run_batch_with_retry[T](
    label: str,
    table: str,
    columns: Sequence[str],
    rows: Sequence[tuple[Any, ...]],
    suffix: str,
    run: Callable[[asyncpg.Connection, str, list], Awaitable[T]],
) -> list[T]:
    """Write ``rows`` under the rules of ``_insert_chunks_with_retry``, running each
    statement with ``run``.

    Returns what ``run`` returned for each statement, from the attempt that succeeded
    only: what a failed attempt returned is dropped with it. Its writes are not always
    undone (a reply lost after the commit), which is why each suffix must converge.
    """

    async def _attempt() -> list[T]:
        pool = get_pool()
        async with pool.acquire() as conn:
            # Built on the attempt's connection, which reads the table's shape if no
            # earlier write has. A retry builds them again.
            statements = await _insert_statements(conn, table, columns, rows, suffix)
            # The test asyncpg 0.32.0 applies in Connection._get_statement
            # (connection.py, `use_cache`): a statement is named and cached when the
            # statement cache is on (statement_cache_size, left at its default of
            # 100) and `len(query) <= max_cacheable_statement_size`, the length of
            # the str in characters. init_pool passes that size from the same
            # constant.
            if len(statements) == 1 and len(statements[0][0]) <= MAX_CACHEABLE_STATEMENT_SIZE:
                return [await run(conn, *statements[0])]
            results: list[T] = []
            async with conn.transaction():
                for sql, params in statements:
                    results.append(await run(conn, sql, params))
            return results

    try:
        return await _with_db_retry(label, _attempt)
    except asyncpg.exceptions.PostgresError as exc:
        # The statement may have been built from a shape the table no longer has.
        # A transient error says nothing about the table.
        if not is_transient_db_error(exc):
            _TABLE_SHAPES.pop(table, None)
        raise


async def bulk_upsert_replace(
    table: str,
    columns: list[str],
    rows: list[tuple[Any, ...]],
    conflict_cols: list[str],
) -> int:
    """Insert many rows with ``ON CONFLICT (...) DO UPDATE`` — every
    non-conflict column is overwritten with the EXCLUDED value.

    Use this for tables where the upstream value at a unique key can
    legitimately change after the fact (UW restates aggregated GEX
    intraday — same root cause as the vega_flow_etf restatement we hit
    on 2026-05-01). Last write wins per (conflict_cols) tuple.

    Writes through ``_insert_chunks_with_retry``. Postgres takes the row
    locks in the order the rows go in, which is the caller's order:
    ``ORDER BY u.uw_unnest_ord`` keeps it in an unnest statement, the tuple
    list in a ``VALUES`` one. So the caller's sort is the lock-order contract
    for any other multi-row writer of the table. The REST cron that once raced
    the GexStrikeExpiry handler (AB-BA deadlocks) is retired.

    Returns the count parsed from asyncpg's ``"INSERT 0 N"`` status
    string. For ON CONFLICT DO UPDATE, Postgres reports N as the rows
    inserted OR updated — i.e. every input row touches the table, so
    in steady state this equals ``len(rows)``.
    """
    if not rows:
        return 0

    for cc in conflict_cols:
        _validate_identifier(cc, kind="conflict_col")
    update_cols = [c for c in columns if c not in conflict_cols]
    if not update_cols:
        # Pathological: every column is a conflict key. Falling back to
        # DO NOTHING preserves intent (no value to overwrite anyway).
        return await bulk_insert_ignore_conflict(table, columns, rows, conflict_cols)

    conflict_clause = ", ".join(conflict_cols)
    update_clause = ", ".join(f"{c} = EXCLUDED.{c}" for c in update_cols)
    suffix = f"ON CONFLICT ({conflict_clause}) DO UPDATE SET {update_clause}"

    # ON CONFLICT DO UPDATE is last-write-wins, so retrying a
    # partially-applied batch converges to the same final state.
    return await _insert_chunks_with_retry(
        f"bulk_upsert_replace:{table}", table, columns, rows, suffix
    )


async def bulk_upsert_if_newer(
    table: str,
    columns: list[str],
    rows: list[tuple[Any, ...]],
    conflict_cols: list[str],
    version_col: str,
    *,
    touch_col: str | None = None,
) -> int:
    """Upsert where the row with the newest ``version_col`` wins.

    For upstream feeds that re-send a record under the same key with a
    newer version stamp, where the newest message replaces earlier ones
    (UW ``futures_blocks``: ``reported_at`` per ``(trade_id, exchange,
    trade_date)``). Every non-key column is replaced, but only when the
    incoming version is at least the stored one::

        ON CONFLICT (keys) DO UPDATE SET c = EXCLUDED.c, ...
        WHERE (EXCLUDED.v >= t.v OR t.v IS NULL)

    So an older message arriving late never overwrites a newer one, a
    NULL incoming version never replaces a stored one, and a stored NULL
    is always replaced. ``>=`` lets a same-version replay (a retried
    batch) apply again, which makes the retry idempotent.

    ``touch_col``, when given, is set to ``now()`` on every applied
    update. It must not be one of ``columns``; the table's column
    default covers the insert.

    Postgres rejects one ``INSERT ... ON CONFLICT DO UPDATE`` that hits
    the same key twice, so the batch is first collapsed to one row per
    key, keeping the row the SQL guard would keep (``_collapse_to_newest``).

    Returns the count from asyncpg's ``"INSERT 0 N"`` status: rows
    inserted plus rows updated. Rows the guard skipped are not counted.
    """
    _validate_identifier(table, kind="table")
    for col in columns:
        _validate_identifier(col, kind="column")
    for cc in conflict_cols:
        _validate_identifier(cc, kind="conflict_col")
    _validate_identifier(version_col, kind="version_col")
    if touch_col is not None:
        _validate_identifier(touch_col, kind="touch_col")

    missing = [cc for cc in conflict_cols if cc not in columns]
    if not conflict_cols or missing:
        raise ValueError(
            f"bulk_upsert_if_newer: conflict_cols {conflict_cols!r} must be "
            f"non-empty and all in columns; missing {missing!r}"
        )
    if version_col not in columns or version_col in conflict_cols:
        raise ValueError(
            f"bulk_upsert_if_newer: version_col {version_col!r} must be a non-key column"
        )
    if touch_col is not None and touch_col in columns:
        raise ValueError(
            f"bulk_upsert_if_newer: touch_col {touch_col!r} must not be a bound "
            "column; it is set to now() server-side"
        )

    if not rows:
        return 0

    key_idx = [columns.index(cc) for cc in conflict_cols]
    collapsed = _collapse_to_newest(rows, key_idx, columns.index(version_col))

    sets = [f"{c} = EXCLUDED.{c}" for c in columns if c not in conflict_cols]
    if touch_col is not None:
        sets.append(f"{touch_col} = now()")
    stored = f"{table}.{version_col}"
    suffix = (
        f"ON CONFLICT ({', '.join(conflict_cols)}) DO UPDATE SET {', '.join(sets)} "
        f"WHERE (EXCLUDED.{version_col} >= {stored} OR {stored} IS NULL)"
    )

    return await _insert_chunks_with_retry(
        f"bulk_upsert_if_newer:{table}", table, columns, collapsed, suffix
    )


def _collapse_to_newest(
    rows: Sequence[tuple[Any, ...]],
    key_idx: Sequence[int],
    version_idx: int,
) -> list[tuple[Any, ...]]:
    """Keep one row per key: the one ``bulk_upsert_if_newer``'s guard keeps.

    Walking the rows in arrival order, a row replaces the kept one when
    the SQL guard would let it: the kept version is NULL, or the new
    version is not NULL and ``>=`` the kept one. So the newest version
    wins, a tie goes to the later row, and a NULL version loses to any
    dated one.
    """
    newest: dict[tuple[Any, ...], tuple[Any, ...]] = {}
    for row in rows:
        key = tuple(row[i] for i in key_idx)
        kept = newest.get(key)
        if kept is None or kept[version_idx] is None:
            newest[key] = row
            continue
        version = row[version_idx]
        if version is not None and version >= kept[version_idx]:
            newest[key] = row
    return list(newest.values())


# ----------------------------------------------------------------------
# UW Periscope capture (migration #217; spec
# docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md)
# ----------------------------------------------------------------------

# Column order is the bound-parameter order of the header and expiry tuples a
# caller passes to ``upsert_periscope_snapshot``, and equals the DDL of
# migration #217 (a test pins both against api/_lib/db-migrations.ts). ``ticker``
# and ``snapshot_ts`` come first in both: they are the snapshot's key.
PERISCOPE_HEADER_COLUMNS: tuple[str, ...] = (
    "ticker",
    "snapshot_ts",
    "total_rows",
    "received_rows",
    "invalid_rows",
    "repeated_rows",
    "nonzero_rows",
    "stored_rows",
    "expiries_total",
    "frames",
    "complete",
    "finalize_reason",
    "first_frame_at",
    "received_at",
)
PERISCOPE_EXPIRY_COLUMNS: tuple[str, ...] = (
    "ticker",
    "snapshot_ts",
    "expiry",
    "strikes",
    "gamma",
    "charm",
    "vanna",
)

_PERISCOPE_HEADER_TABLE = "ws_periscope_snapshots"
_PERISCOPE_EXPIRY_TABLE = "ws_periscope_expiries"
_PERISCOPE_KEY_COLUMNS = ("ticker", "snapshot_ts")

# Replaces the stored header only when the new version is better: a complete one
# beats an incomplete one, and at equal completeness only strictly more received
# rows wins. ``RETURNING 1`` yields a row exactly when the insert or the update
# happened, so the caller learns whether the guard let this version through.
_PERISCOPE_HEADER_SUFFIX = (
    f"ON CONFLICT ({', '.join(_PERISCOPE_KEY_COLUMNS)}) DO UPDATE SET "
    + ", ".join(
        f"{c} = EXCLUDED.{c}" for c in PERISCOPE_HEADER_COLUMNS if c not in _PERISCOPE_KEY_COLUMNS
    )
    + f" WHERE (EXCLUDED.complete AND NOT {_PERISCOPE_HEADER_TABLE}.complete)"
    f" OR (EXCLUDED.complete = {_PERISCOPE_HEADER_TABLE}.complete"
    f" AND EXCLUDED.received_rows > {_PERISCOPE_HEADER_TABLE}.received_rows)"
    " RETURNING 1"
)
_PERISCOPE_EXPIRY_DELETE = (
    f"DELETE FROM {_PERISCOPE_EXPIRY_TABLE} WHERE ticker = $1 AND snapshot_ts = $2"
)


async def upsert_periscope_snapshot(
    header: tuple[Any, ...],
    expiry_rows: Sequence[tuple[Any, ...]],
) -> bool:
    """Write one Periscope snapshot: its header, then its expiry arrays.

    ``header`` is a tuple in ``PERISCOPE_HEADER_COLUMNS`` order and
    ``expiry_rows`` tuples in ``PERISCOPE_EXPIRY_COLUMNS`` order (at most two
    per snapshot; ``strikes``, ``gamma``, ``charm`` and ``vanna`` are Python
    lists of floats, which asyncpg encodes as ``REAL[]``).

    ``snapshot_ts``, ``first_frame_at`` and ``received_at`` must be
    timezone-aware datetimes: asyncpg reads a naive one as process-local time.
    ``expiry`` must be a ``datetime.date``. NaN and Inf in the arrays are not
    rejected here; the caller filters them.

    One retried transaction: the header upsert, and only when it wrote the
    header row (``RETURNING`` gave a row), a DELETE of the snapshot's expiry
    rows and one multi-row INSERT of ``expiry_rows`` (skipped when empty: a
    better version with no non-zero rows still replaces the old arrays).
    Returns ``True`` when the snapshot was written, ``False`` when the guard
    kept the stored version, and then nothing else is touched.

    Idempotent on a source-derived key (UW's ``snapshot_ts``). A replay of
    the same version, including a retry of an attempt that committed before
    its reply was lost, matches the guard's strict ``>`` and writes nothing
    (``False``). The header row, locked by the upsert for the rest of the
    transaction, serialises a concurrent writer of the same snapshot, so the
    expiry rows always belong to the version in the header.
    """
    header_sql, header_params = _build_multi_row_insert(
        _PERISCOPE_HEADER_TABLE,
        PERISCOPE_HEADER_COLUMNS,
        [header],
        suffix=_PERISCOPE_HEADER_SUFFIX,
    )
    ticker, snapshot_ts = header[0], header[1]

    async def _attempt() -> bool:
        async with get_pool().acquire() as conn, conn.transaction():
            if await conn.fetchval(header_sql, *header_params) is None:
                return False
            await conn.execute(_PERISCOPE_EXPIRY_DELETE, ticker, snapshot_ts)
            for chunk in _chunked_rows(expiry_rows, len(PERISCOPE_EXPIRY_COLUMNS)):
                sql, params = _build_multi_row_insert(
                    _PERISCOPE_EXPIRY_TABLE, PERISCOPE_EXPIRY_COLUMNS, chunk
                )
                await conn.execute(sql, *params)
            return True

    return await _with_db_retry("periscope_snapshot", _attempt)
