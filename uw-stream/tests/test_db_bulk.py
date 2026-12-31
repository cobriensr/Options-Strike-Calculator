"""Unit tests for the bulk insert paths in src/db.py.

Phase 2 of the uw-stream-hardening spec replaced asyncpg's
``executemany`` (N separate prepared-statement runs in one transaction)
with a single multi-row INSERT per chunk built by
``_build_multi_row_insert``. These tests cover the builder, the
chunker, and the two public ``bulk_insert_*`` helpers that wrap them —
verifying we issue one ``conn.execute`` per chunk instead of one per
row. A table that can take it is now written with one unnest statement
instead; ``TestUnnestInsert`` covers that path.
"""

from __future__ import annotations

import asyncio
import re
import socket
from collections import deque
from contextlib import nullcontext
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from ipaddress import ip_network
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import aiohttp
import asyncpg.exceptions
import pytest

import db
from db import (
    MAX_INSERT_PARAMS,
    _build_multi_row_insert,
    _chunked_rows,
    bulk_insert_ignore_conflict,
    bulk_upsert_if_newer,
    bulk_upsert_replace,
    is_transient_db_error,
    parse_insert_status,
)
from handlers.futures_blocks import _COLUMNS as _BLOCK_COLUMNS
from handlers.futures_blocks import _CONFLICT_COLS as _BLOCK_KEYS
from handlers.net_flow import _COLUMNS as _NET_FLOW_COLUMNS
from handlers.net_flow import _CONFLICT_COLS as _NET_FLOW_KEYS

# ----------------------------------------------------------------------
# _build_multi_row_insert
# ----------------------------------------------------------------------


class TestBuildMultiRowInsert:
    def test_single_row_one_value_group(self):
        sql, params = _build_multi_row_insert("t", ("a", "b", "c"), [(1, 2, 3)])
        assert sql == "INSERT INTO t (a, b, c) VALUES ($1, $2, $3)"
        assert params == [1, 2, 3]

    def test_500_rows_each_get_their_own_value_group(self):
        cols = ("a", "b", "c", "d")
        rows = [(i, i + 1, i + 2, i + 3) for i in range(500)]
        sql, params = _build_multi_row_insert("t", cols, rows)
        # 500 grouped placeholder sets in the SQL.
        assert sql.count("VALUES (") == 1
        # Comma-separated value groups: count opening parens after VALUES.
        # The 500 groups all look like `($k, $k+1, ...)`.
        groups = sql.split("VALUES ", 1)[1]
        assert groups.count("(") == 500
        # Flat params length = rows x cols.
        assert len(params) == 500 * 4

    def test_500_rows_placeholders_are_sequentially_numbered(self):
        cols = ("a", "b")
        rows = [(i, i + 1) for i in range(500)]
        sql, _params = _build_multi_row_insert("t", cols, rows)
        # First and last placeholders are $1 and $1000 with no gaps.
        assert "($1, $2)" in sql
        assert "($999, $1000)" in sql
        # Every $N from $1 to $1000 appears exactly once in the SQL.
        for n in range(1, 1001):
            assert f"${n}" in sql, f"placeholder $n={n} missing"

    def test_empty_rows_returns_empty(self):
        sql, params = _build_multi_row_insert("t", ("a", "b"), [])
        assert sql == ""
        assert params == []

    def test_wrong_column_count_raises_with_row_index(self):
        with pytest.raises(ValueError) as exc:
            _build_multi_row_insert(
                "t",
                ("a", "b", "c"),
                [(1, 2, 3), (4, 5)],  # row 1 short
            )
        msg = str(exc.value)
        assert "row 1" in msg
        assert "2 values" in msg
        assert "expected 3" in msg

    def test_total_params_exceeds_limit_raises(self):
        # 7501 rows x 4 cols = 30004 params > MAX_INSERT_PARAMS=30000.
        cols = ("a", "b", "c", "d")
        rows = [(i, i, i, i) for i in range(7501)]
        with pytest.raises(ValueError) as exc:
            _build_multi_row_insert("t", cols, rows)
        msg = str(exc.value)
        assert "30004" in msg  # total params reported
        assert str(MAX_INSERT_PARAMS) in msg

    def test_suffix_is_appended_verbatim(self):
        suffix = "ON CONFLICT (a) DO NOTHING"
        sql, _params = _build_multi_row_insert("t", ("a", "b"), [(1, 2)], suffix=suffix)
        assert sql.endswith(f" {suffix}")

    def test_no_suffix_no_trailing_space(self):
        sql, _params = _build_multi_row_insert("t", ("a",), [(1,)])
        assert not sql.endswith(" ")


# ----------------------------------------------------------------------
# _chunked_rows
# ----------------------------------------------------------------------


class TestChunkedRows:
    def test_smaller_than_chunk_yields_one_chunk(self):
        rows = [(i,) for i in range(10)]
        chunks = list(_chunked_rows(rows, params_per_row=1))
        assert len(chunks) == 1
        assert list(chunks[0]) == rows

    def test_exactly_chunk_size_yields_one_chunk(self):
        # MAX_INSERT_PARAMS / 1 = 30000 rows fits in one chunk.
        rows = [(i,) for i in range(MAX_INSERT_PARAMS)]
        chunks = list(_chunked_rows(rows, params_per_row=1))
        assert len(chunks) == 1
        assert len(chunks[0]) == MAX_INSERT_PARAMS

    def test_double_chunk_size_yields_two_equal_chunks(self):
        # params_per_row=2 → max_per_chunk = 15000.
        rows = [(i, i) for i in range(30000)]
        chunks = list(_chunked_rows(rows, params_per_row=2))
        assert len(chunks) == 2
        assert len(chunks[0]) == 15000
        assert len(chunks[1]) == 15000

    def test_zero_rows_yields_nothing(self):
        chunks = list(_chunked_rows([], params_per_row=4))
        assert chunks == []

    def test_invalid_params_per_row_raises(self):
        with pytest.raises(ValueError):
            list(_chunked_rows([(1,)], params_per_row=0))

    def test_single_row_too_wide_raises(self):
        # A single row with > MAX_INSERT_PARAMS params can't be flushed.
        with pytest.raises(ValueError):
            list(_chunked_rows([(1,)], params_per_row=MAX_INSERT_PARAMS + 1))


# ----------------------------------------------------------------------
# parse_insert_status
# ----------------------------------------------------------------------


class TestParseInsertStatus:
    def test_normal_status(self):
        assert parse_insert_status("INSERT 0 247") == 247

    def test_zero_status(self):
        assert parse_insert_status("INSERT 0 0") == 0

    def test_none_returns_zero(self):
        assert parse_insert_status(None) == 0

    def test_empty_returns_zero(self):
        assert parse_insert_status("") == 0

    def test_unrelated_command_returns_zero(self):
        assert parse_insert_status("UPDATE 5") == 0

    def test_malformed_returns_zero(self):
        assert parse_insert_status("INSERT 0 not_a_number") == 0


# ----------------------------------------------------------------------
# bulk_insert_ignore_conflict — single round-trip per chunk
# ----------------------------------------------------------------------


def _mock_pool_with_conn(conn: MagicMock) -> MagicMock:
    """Build a mock asyncpg pool whose acquire() returns a context manager
    yielding the given connection, and whose conn.transaction() is also
    an async context manager. asyncpg's ``async with pool.acquire() as
    conn, conn.transaction():`` requires both halves to be async CMs.

    Unless the test set its own ``fetch``, the catalog read finds no table, so
    a bulk helper writes its ``VALUES`` statements.
    """
    if not isinstance(conn.fetch, AsyncMock):
        conn.fetch = AsyncMock(return_value=[])

    pool = MagicMock()

    acquire_cm = MagicMock()
    acquire_cm.__aenter__ = AsyncMock(return_value=conn)
    acquire_cm.__aexit__ = AsyncMock(return_value=False)
    pool.acquire = MagicMock(return_value=acquire_cm)

    txn_cm = MagicMock()
    txn_cm.__aenter__ = AsyncMock(return_value=None)
    txn_cm.__aexit__ = AsyncMock(return_value=False)
    conn.transaction = MagicMock(return_value=txn_cm)

    return pool


def _pool_acquiring(conn: MagicMock, *outcomes: BaseException | str) -> MagicMock:
    """A pool whose ``acquire()`` follows ``outcomes`` in turn.

    An exception is raised; ``"ok"`` hands out ``conn``.
    """
    pool = _mock_pool_with_conn(conn)
    working = pool.acquire.return_value
    pool.acquire = MagicMock(side_effect=[working if step == "ok" else step for step in outcomes])
    return pool


async def _insert() -> int:
    """One single-row ``bulk_insert_ignore_conflict``, the write the retry tests run."""
    return await bulk_insert_ignore_conflict(
        table="t", columns=["a", "b"], rows=[(1, 2)], conflict_cols=["a"]
    )


class TestBulkInsertIgnoreConflict:
    @pytest.mark.asyncio
    async def test_single_row_calls_execute_once_not_executemany(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        conn.executemany = AsyncMock()  # presence trap — should NOT be called
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool):
            result = await bulk_insert_ignore_conflict(
                table="t",
                columns=["a", "b", "c"],
                rows=[(1, 2, 3)],
                conflict_cols=["a"],
            )

        # Exactly one round-trip, NOT N.
        assert conn.execute.await_count == 1
        conn.executemany.assert_not_awaited()

        sql, *args = conn.execute.await_args.args
        assert sql.startswith("INSERT INTO t (a, b, c) VALUES")
        assert "ON CONFLICT (a) DO NOTHING" in sql
        assert list(args) == [1, 2, 3]
        # Phase 3 / M2: returns the parsed insert count from the
        # ``"INSERT 0 N"`` status string, not the input batch size.
        assert result == 1

    @pytest.mark.asyncio
    async def test_500_rows_one_execute_call_with_500_value_groups(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 500")
        pool = _mock_pool_with_conn(conn)

        cols = ["a", "b", "c", "d"]
        rows = [(i, i, i, i) for i in range(500)]

        with patch("db.get_pool", return_value=pool):
            await bulk_insert_ignore_conflict(
                table="t",
                columns=cols,
                rows=rows,
                conflict_cols=["a"],
            )

        assert conn.execute.await_count == 1
        sql, *args = conn.execute.await_args.args
        # 500 value groups, 500 x 4 = 2000 params.
        groups = sql.split("VALUES ", 1)[1]
        # Strip suffix before counting groups.
        body = groups.split(" ON CONFLICT ", 1)[0]
        assert body.count("(") == 500
        assert len(args) == 500 * 4

    @pytest.mark.asyncio
    async def test_30001_rows_with_4_cols_splits_into_multiple_chunks(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 7500")
        pool = _mock_pool_with_conn(conn)

        cols = ["a", "b", "c", "d"]
        # MAX_INSERT_PARAMS=30000 / 4 cols = 7500 rows/chunk.
        # 30001 rows → ceil(30001/7500) = 5 chunks.
        rows = [(i, i, i, i) for i in range(30001)]

        with patch("db.get_pool", return_value=pool):
            await bulk_insert_ignore_conflict(
                table="t",
                columns=cols,
                rows=rows,
                conflict_cols=["a"],
            )

        assert conn.execute.await_count == 5

        # Every chunk's flat-param count must be ≤ MAX_INSERT_PARAMS.
        for call in conn.execute.await_args_list:
            _sql, *params = call.args
            assert len(params) <= MAX_INSERT_PARAMS

        # Sum of all chunk param counts = 30001 x 4 = 120004.
        total_params = sum(
            len(call.args) - 1  # subtract the SQL string positional
            for call in conn.execute.await_args_list
        )
        assert total_params == 30001 * 4


# ----------------------------------------------------------------------
# bulk_upsert_replace — same single-round-trip-per-chunk behavior
# ----------------------------------------------------------------------


class TestBulkUpsertReplace:
    @pytest.mark.asyncio
    async def test_single_row_uses_one_execute_with_do_update_clause(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        conn.executemany = AsyncMock()  # presence trap
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool):
            result = await bulk_upsert_replace(
                table="t",
                columns=["a", "b", "c"],
                rows=[(1, 2, 3)],
                conflict_cols=["a"],
            )

        assert conn.execute.await_count == 1
        conn.executemany.assert_not_awaited()
        sql = conn.execute.await_args.args[0]
        assert "ON CONFLICT (a) DO UPDATE SET" in sql
        assert "b = EXCLUDED.b" in sql
        assert "c = EXCLUDED.c" in sql
        # Conflict key MUST NOT appear in SET clause — Postgres rejects
        # `"a" specified more than once` when a conflict key is also
        # listed in DO UPDATE SET.
        assert "a = EXCLUDED.a" not in sql
        assert result == 1

    @pytest.mark.asyncio
    async def test_empty_rows_short_circuits_without_pool_access(self):
        # With no rows, we don't even reach get_pool — covers the
        # early-return guard rail.
        with patch("db.get_pool") as mock_pool:
            result = await bulk_upsert_replace(
                table="t",
                columns=["a", "b"],
                rows=[],
                conflict_cols=["a"],
            )
        assert result == 0
        mock_pool.assert_not_called()

    @pytest.mark.asyncio
    async def test_all_columns_are_conflict_keys_falls_back_to_do_nothing(self):
        # Pathological case: every column is a conflict key, so there's
        # nothing to UPDATE. Spec falls back to bulk_insert_ignore_conflict.
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool):
            await bulk_upsert_replace(
                table="t",
                columns=["a", "b"],
                rows=[(1, 2)],
                conflict_cols=["a", "b"],
            )

        sql = conn.execute.await_args.args[0]
        assert "DO NOTHING" in sql
        assert "DO UPDATE" not in sql


# ----------------------------------------------------------------------
# Phase 3 / M2 — honest insert-count reporting from asyncpg's status string
# ----------------------------------------------------------------------


class TestBulkInsertReturnsParsedCount:
    @pytest.mark.asyncio
    async def test_bulk_insert_returns_inserted_count_from_status_string(self):
        """``conn.execute`` returns ``"INSERT 0 N"``; the helper must
        return N (the rows actually written) rather than ``len(rows)``.

        This is what makes ``write_count`` trustworthy as a dedup-rate
        signal — under ON CONFLICT DO NOTHING, repeated rows are silently
        skipped and only the parsed N reflects reality.
        """
        conn = MagicMock()
        # Input batch is 1000 rows but only 247 actually inserted
        # (the rest were ON CONFLICT DO NOTHING duplicates).
        conn.execute = AsyncMock(return_value="INSERT 0 247")
        pool = _mock_pool_with_conn(conn)

        cols = ["a", "b"]
        rows = [(i, i) for i in range(1000)]

        with patch("db.get_pool", return_value=pool):
            result = await bulk_insert_ignore_conflict(
                table="t",
                columns=cols,
                rows=rows,
                conflict_cols=["a"],
            )

        assert result == 247

    @pytest.mark.asyncio
    async def test_bulk_insert_aggregates_inserted_count_across_chunks(self):
        """30001 rows in a 4-col table splits into 5 chunks (7500 each
        + 1 trailing). The helper must SUM the per-chunk parsed counts
        — a single chunk's status would lose the others.
        """
        conn = MagicMock()
        # First 4 chunks are 7500 rows, last is 1 row. Mock returns
        # status strings that say all rows landed.
        conn.execute = AsyncMock(
            side_effect=[
                "INSERT 0 7500",
                "INSERT 0 7500",
                "INSERT 0 7500",
                "INSERT 0 7500",
                "INSERT 0 1",
            ],
        )
        pool = _mock_pool_with_conn(conn)

        cols = ["a", "b", "c", "d"]
        rows = [(i, i, i, i) for i in range(30001)]

        with patch("db.get_pool", return_value=pool):
            result = await bulk_insert_ignore_conflict(
                table="t",
                columns=cols,
                rows=rows,
                conflict_cols=["a"],
            )

        # All chunks reported full inserts → sum is 30001.
        assert result == 30001
        assert conn.execute.await_count == 5

    @pytest.mark.asyncio
    async def test_bulk_insert_returns_zero_when_status_is_unparseable(self):
        """Defensive: a mock or future asyncpg version that returns ``""``
        (or something other than ``INSERT 0 N``) shouldn't blow up the
        flush — the helper just records 0 inserted and moves on.
        """
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="")
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool):
            result = await bulk_insert_ignore_conflict(
                table="t",
                columns=["a"],
                rows=[(1,), (2,), (3,)],
                conflict_cols=["a"],
            )

        assert result == 0

    @pytest.mark.asyncio
    async def test_bulk_upsert_replace_returns_parsed_count(self):
        """ON CONFLICT DO UPDATE: Postgres reports N as inserted+updated;
        the helper still parses + returns it the same way.
        """
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 5")
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool):
            result = await bulk_upsert_replace(
                table="t",
                columns=["a", "b"],
                rows=[(i, i + 1) for i in range(5)],
                conflict_cols=["a"],
            )

        assert result == 5


# ----------------------------------------------------------------------
# A small one-chunk statement runs on its own; every other batch keeps its transaction
# (spec: docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md, P4 step 2)
# ----------------------------------------------------------------------

_FLUSH_COLS = ["a", "b"]  # 2 columns: MAX_INSERT_PARAMS // 2 = 15000 rows to a chunk
_ROWS_PER_CHUNK = MAX_INSERT_PARAMS // len(_FLUSH_COLS)


def _flush_rows(count: int) -> list[tuple[int, int]]:
    return [(i, i) for i in range(count)]


def _statements(steps: list[tuple]) -> list[str]:
    return [step[0] for step in steps]


def _executed_sql(steps: list[tuple]) -> list[str]:
    """The text of each statement a double ran, in order."""
    return [step[1] for step in steps if step[0] == "execute"]


def _suffix_for_sql_of(length: int, rows: list[tuple[int, int]]) -> str:
    """The suffix that makes the one INSERT of ``rows`` into ``t`` exactly ``length``
    characters long. The builder joins a suffix with one space."""
    bare_sql, _ = _build_multi_row_insert("t", _FLUSH_COLS, rows)
    suffix = "x" * (length - len(bare_sql) - 1)
    sql, _ = _build_multi_row_insert("t", _FLUSH_COLS, rows, suffix=suffix)
    assert len(sql) == length
    return suffix


class TestFlushTransaction:
    """A batch that is one chunk and whose INSERT asyncpg will name and cache (at most
    ``db.MAX_CACHEABLE_STATEMENT_SIZE`` characters) runs bare. Every other batch, one
    chunk or several, runs in one transaction, so it commits whole or not at all.

    A single statement is atomic by itself, and the bare path saves the ``BEGIN`` and
    ``COMMIT`` round trips (about 20 ms each to Neon). A longer statement is prepared
    unnamed, and under Neon's transaction-mode pooler an unnamed statement's Bind can
    reach a different server connection than its Parse unless a transaction holds the
    connection. ``_periscope_conn``'s double logs a transaction's ``("begin",)`` and
    ``("end", exc_type)`` and each statement in order: ``("end", None)`` is a COMMIT, and
    an exit with an error is a ROLLBACK, as asyncpg's ``Transaction.__aexit__`` does. Its
    header script is unused here.

    These tests run the ``VALUES`` path, because the double finds no table.
    """

    @pytest.mark.asyncio
    async def test_a_small_one_chunk_batch_runs_without_a_transaction(self):
        conn, pool, steps = _periscope_conn(execute=["INSERT 0 20"])

        with patch("db.get_pool", return_value=pool):
            result = await bulk_insert_ignore_conflict(
                table="t", columns=_FLUSH_COLS, rows=_flush_rows(20), conflict_cols=["a"]
            )

        assert result == 20
        assert _statements(steps) == ["execute"]
        assert len(_executed_sql(steps)[0]) <= db.MAX_CACHEABLE_STATEMENT_SIZE
        conn.transaction.assert_not_called()
        assert pool.acquire.call_count == 1

    @pytest.mark.asyncio
    async def test_a_one_chunk_statement_at_the_cacheable_limit_runs_without_a_transaction(self):
        rows = _flush_rows(3)
        suffix = _suffix_for_sql_of(db.MAX_CACHEABLE_STATEMENT_SIZE, rows)
        conn, pool, steps = _periscope_conn(execute=["INSERT 0 3"])

        with patch("db.get_pool", return_value=pool):
            result = await db._insert_chunks_with_retry("label", "t", _FLUSH_COLS, rows, suffix)

        assert result == 3
        assert len(_executed_sql(steps)[0]) == db.MAX_CACHEABLE_STATEMENT_SIZE
        assert _statements(steps) == ["execute"]
        conn.transaction.assert_not_called()

    @pytest.mark.asyncio
    async def test_a_one_chunk_statement_one_character_over_the_limit_runs_in_a_transaction(self):
        rows = _flush_rows(3)
        suffix = _suffix_for_sql_of(db.MAX_CACHEABLE_STATEMENT_SIZE + 1, rows)
        conn, pool, steps = _periscope_conn(execute=["INSERT 0 3"])

        with patch("db.get_pool", return_value=pool):
            result = await db._insert_chunks_with_retry("label", "t", _FLUSH_COLS, rows, suffix)

        assert result == 3
        assert len(_executed_sql(steps)[0]) == db.MAX_CACHEABLE_STATEMENT_SIZE + 1
        assert _statements(steps) == ["begin", "execute", "end"]
        assert steps[-1] == ("end", None)
        assert conn.transaction.call_count == 1
        assert pool.acquire.call_count == 1

    @pytest.mark.asyncio
    async def test_a_values_flush_over_the_cacheable_size_keeps_its_transaction(self):
        """500 rows x 10 columns is one chunk (5,000 parameters) but a 30 KB-plus INSERT."""
        columns = [f"c{i}" for i in range(10)]
        rows = [tuple(range(i, i + 10)) for i in range(500)]
        conn, pool, steps = _periscope_conn(execute=["INSERT 0 500"])

        with patch("db.get_pool", return_value=pool):
            result = await bulk_insert_ignore_conflict(
                table="t", columns=columns, rows=rows, conflict_cols=["c0"]
            )

        assert result == 500
        assert len(_executed_sql(steps)[0]) > 2 * db.MAX_CACHEABLE_STATEMENT_SIZE
        assert _statements(steps) == ["begin", "execute", "end"]
        assert steps[-1] == ("end", None)
        assert conn.transaction.call_count == 1

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("count", "statuses", "expected_steps"),
        [
            pytest.param(2, ["INSERT 0 2"], ["execute"], id="exactly-one-chunk-is-bare"),
            pytest.param(
                3,
                ["INSERT 0 2", "INSERT 0 1"],
                ["begin", "execute", "execute", "end"],
                id="one-row-more-is-two-chunks-in-a-transaction",
            ),
        ],
    )
    async def test_the_edge_between_one_chunk_and_two(self, count, statuses, expected_steps):
        """With the chunk size cut to 2 rows x 2 columns, every statement here is tiny, so
        only the chunk count decides: one chunk bare, two chunks in a transaction even
        though each statement alone would be small enough to run bare."""
        _conn, pool, steps = _periscope_conn(execute=statuses)

        with patch("db.get_pool", return_value=pool), patch("db.MAX_INSERT_PARAMS", 4):
            result = await bulk_insert_ignore_conflict(
                table="t", columns=_FLUSH_COLS, rows=_flush_rows(count), conflict_cols=["a"]
            )

        assert result == count
        assert all(len(sql) <= db.MAX_CACHEABLE_STATEMENT_SIZE for sql in _executed_sql(steps))
        assert _statements(steps) == expected_steps

    @pytest.mark.asyncio
    async def test_several_chunk_batch_runs_in_one_transaction(self):
        """30001 rows x 4 columns is 5 chunks: one transaction opens first, holds all
        five statements and ends with no error (a COMMIT), on one connection."""
        statuses = ["INSERT 0 7500"] * 4 + ["INSERT 0 1"]
        conn, pool, steps = _periscope_conn(execute=statuses)
        rows = [(i, i, i, i) for i in range(30001)]

        with patch("db.get_pool", return_value=pool):
            result = await bulk_insert_ignore_conflict(
                table="t", columns=["a", "b", "c", "d"], rows=rows, conflict_cols=["a"]
            )

        assert result == 30001
        assert _statements(steps) == ["begin", *["execute"] * 5, "end"]
        assert steps[-1] == ("end", None)
        assert conn.transaction.call_count == 1
        assert pool.acquire.call_count == 1

    @pytest.mark.asyncio
    async def test_a_failing_second_chunk_raises_with_nothing_committed(self):
        """The first chunk's INSERT ran and the second raised: the one transaction ends
        with that error (asyncpg rolls it back), no transaction ends cleanly, and the
        error reaches the caller. A non-transient error is not retried."""
        error = asyncpg.exceptions.NumericValueOutOfRangeError("value out of range")
        conn, pool, steps = _periscope_conn(execute=["INSERT 0 15000", error])

        with (
            patch("db.get_pool", return_value=pool),
            patch("asyncio.sleep", new=AsyncMock()) as sleep_mock,
            pytest.raises(asyncpg.exceptions.NumericValueOutOfRangeError) as raised,
        ):
            await bulk_insert_ignore_conflict(
                table="t",
                columns=_FLUSH_COLS,
                rows=_flush_rows(_ROWS_PER_CHUNK + 1),
                conflict_cols=["a"],
            )

        assert raised.value is error
        assert _statements(steps) == ["begin", "execute", "execute", "end"]
        assert steps[-1] == ("end", asyncpg.exceptions.NumericValueOutOfRangeError)
        assert ("end", None) not in steps  # no COMMIT
        assert conn.transaction.call_count == 1
        assert pool.acquire.call_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_a_failing_one_chunk_batch_raises_the_same_error_with_no_transaction(self):
        error = asyncpg.exceptions.NumericValueOutOfRangeError("value out of range")
        conn, pool, steps = _periscope_conn(execute=[error])

        with (
            patch("db.get_pool", return_value=pool),
            pytest.raises(asyncpg.exceptions.NumericValueOutOfRangeError) as raised,
        ):
            await bulk_insert_ignore_conflict(
                table="t", columns=_FLUSH_COLS, rows=_flush_rows(3), conflict_cols=["a"]
            )

        assert raised.value is error
        assert _statements(steps) == ["execute"]
        conn.transaction.assert_not_called()

    @pytest.mark.asyncio
    async def test_a_transient_error_retries_a_one_chunk_batch_on_a_fresh_connection(self):
        """The retry wrapper is unchanged around the bare path: each attempt acquires
        again and runs the one statement, still with no transaction."""
        conn, pool, steps = _periscope_conn(execute=[TimeoutError("command_timeout"), "INSERT 0 3"])

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            result = await bulk_insert_ignore_conflict(
                table="t", columns=_FLUSH_COLS, rows=_flush_rows(3), conflict_cols=["a"]
            )

        assert result == 3
        assert _statements(steps) == ["execute", "execute"]
        assert pool.acquire.call_count == 2
        conn.transaction.assert_not_called()

    @pytest.mark.asyncio
    async def test_a_transient_error_in_a_later_chunk_retries_the_whole_transaction(self):
        """The first attempt's second chunk times out and the transaction ends with the
        error; the retry opens a new transaction and writes both chunks again."""
        _conn, pool, steps = _periscope_conn(
            execute=[
                "INSERT 0 15000",
                TimeoutError("command_timeout"),
                "INSERT 0 15000",
                "INSERT 0 1",
            ]
        )

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            result = await bulk_insert_ignore_conflict(
                table="t",
                columns=_FLUSH_COLS,
                rows=_flush_rows(_ROWS_PER_CHUNK + 1),
                conflict_cols=["a"],
            )

        assert result == 15001
        assert _statements(steps) == [
            *["begin", "execute", "execute", "end"],
            *["begin", "execute", "execute", "end"],
        ]
        assert [step for step in steps if step[0] == "end"] == [
            ("end", TimeoutError),
            ("end", None),
        ]
        assert pool.acquire.call_count == 2

    @pytest.mark.asyncio
    async def test_no_rows_keeps_the_transaction_it_always_opened(self):
        """``bulk_insert_ignore_conflict`` and the other two helpers return 0 for an
        empty batch before this point, so it is reached only by a direct call. It still
        acquires a connection and opens an empty transaction, as it did before the
        one-chunk path: that path is for exactly one chunk."""
        conn, pool, steps = _periscope_conn()

        with patch("db.get_pool", return_value=pool):
            result = await db._insert_chunks_with_retry("label", "t", _FLUSH_COLS, [], "")

        assert result == 0
        assert _statements(steps) == ["begin", "end"]
        assert steps[-1] == ("end", None)
        conn.execute.assert_not_awaited()


# ----------------------------------------------------------------------
# Transient-error retry behavior — added 2026-05-14 after a Neon scale-down
# produced 7+ Sentry groups from one event because flush sites raised
# without any reconnect / retry path. See sentry_setup._before_send for
# the matching fingerprint collapse.
# ----------------------------------------------------------------------


class TestIsTransientDbError:
    def test_stdlib_timeout_is_transient(self):
        assert is_transient_db_error(TimeoutError("command_timeout"))

    def test_asyncpg_interface_error_is_transient(self):
        assert is_transient_db_error(asyncpg.exceptions.InterfaceError("connection closed"))

    def test_asyncpg_connection_does_not_exist_is_transient(self):
        assert is_transient_db_error(asyncpg.exceptions.ConnectionDoesNotExistError("57P01"))

    # Neon restart, scale-down and connection-limit paths. Each case is its own
    # entry in ``_TRANSIENT_DB_EXC`` (none of them is a subclass of another entry),
    # so a case per class is what keeps a dropped entry from going unnoticed.
    @pytest.mark.parametrize(
        "exc",
        [
            asyncpg.exceptions.AdminShutdownError("terminating connection (57P01)"),
            asyncpg.exceptions.CrashShutdownError("terminating connection (57P02)"),
            asyncpg.exceptions.CannotConnectNowError("the database system is starting up"),
            asyncpg.exceptions.TooManyConnectionsError("too many connections for role"),
            ConnectionError("connection lost"),
            ConnectionRefusedError("refused"),
            ConnectionResetError("reset by peer"),
            BrokenPipeError("broken pipe"),
            socket.gaierror(socket.EAI_NONAME, "name or service not known"),
        ],
        ids=[
            "admin_shutdown",
            "crash_shutdown",
            "cannot_connect_now",
            "too_many_connections",
            "connection_error",
            "connection_refused",
            "connection_reset",
            "broken_pipe",
            "gaierror",
        ],
    )
    def test_neon_restart_family_is_transient(self, exc):
        assert is_transient_db_error(exc)

    # A retry cannot fix a missing or unreadable file, and a cancelled or
    # timed-out statement most likely recurs: retrying it only doubles the load
    # on a DB that is already struggling.
    @pytest.mark.parametrize(
        "exc",
        [
            asyncpg.exceptions.QueryCanceledError("canceling statement due to statement timeout"),
            FileNotFoundError("no such file"),
            PermissionError("denied"),
        ],
        ids=["query_canceled", "file_not_found", "permission_error"],
    )
    def test_retry_cannot_fix_these_so_they_are_not_transient(self, exc):
        assert not is_transient_db_error(exc)

    # aiohttp's connection errors also inherit the stdlib classes in the tuple:
    # ClientConnectionResetError is a ConnectionResetError, ConnectionTimeoutError
    # a TimeoutError. They come from the notify push to Vercel, never from
    # Postgres, so the predicate must not call them transient: the retry would
    # not reach them, and the Sentry fingerprint would file them as a DB outage.
    @pytest.mark.parametrize(
        "exc",
        [
            aiohttp.ClientConnectionResetError("Cannot write to closing transport"),
            aiohttp.ConnectionTimeoutError("connect timeout"),
        ],
        ids=["client_connection_reset", "connection_timeout"],
    )
    def test_aiohttp_client_errors_are_not_transient_db_errors(self, exc):
        assert not is_transient_db_error(exc)

    def test_value_error_is_not_transient(self):
        assert not is_transient_db_error(ValueError("bad row"))

    def test_runtime_error_is_not_transient(self):
        assert not is_transient_db_error(RuntimeError("logic bug"))


_exc = asyncpg.exceptions


class _TransientTypeError(asyncpg.exceptions.InterfaceError, TypeError):
    """A ``TypeError`` that ``is_transient_db_error`` calls transient (it is an
    ``InterfaceError``). No class in ``_TRANSIENT_DB_EXC`` is a ``TypeError`` today, so
    this stands in for a future widening of that tuple: it is the only way to reach the
    ``TypeError`` rule of ``is_outage_db_error`` (``TestIsOutageDbError``) and of
    ``refusal_retry()`` (``TestRefusalRetry``). The one class serves both, so the guard
    that it stays transient checks the instance those cases use."""


_OUTAGE_ERRORS = [
    pytest.param(TimeoutError("t"), id="TimeoutError"),
    pytest.param(ConnectionRefusedError("r"), id="ConnectionRefusedError"),
    pytest.param(socket.gaierror("dns"), id="gaierror"),
    pytest.param(_exc.CannotConnectNowError("57P03"), id="CannotConnectNow-57P03"),
    pytest.param(_exc.AdminShutdownError("57P01"), id="AdminShutdown-57P01"),
    pytest.param(_exc.TooManyConnectionsError("53300"), id="TooManyConnections-53300"),
    pytest.param(_exc.OutOfMemoryError("53200"), id="OutOfMemory-53200"),
    pytest.param(_exc.InterfaceError("connection is closed"), id="InterfaceError"),
]
_NOT_OUTAGE_ERRORS = [
    pytest.param(_exc.DiskFullError("53100"), id="DiskFull-53100"),
    pytest.param(_exc.ConfigurationLimitExceededError("53400"), id="ConfigLimit-53400"),
    pytest.param(_exc.QueryCanceledError("57014"), id="QueryCanceled-57014"),
    pytest.param(_exc.UniqueViolationError("23505"), id="UniqueViolation-23505"),
    pytest.param(_exc.DataError("22000"), id="DataError-22000"),
    # An InterfaceError by class (transient) and a ValueError (a bad value): never held.
    pytest.param(asyncpg.exceptions._base.DataError("bad value"), id="base-DataError"),
    pytest.param(ValueError("v"), id="ValueError"),
    pytest.param(TypeError("t"), id="TypeError"),
    pytest.param(_TransientTypeError("bad value"), id="transient-TypeError"),
    pytest.param(aiohttp.ClientConnectionResetError("not postgres"), id="aiohttp-reset"),
]


class TestIsOutageDbError:
    """Which errors start a flush hold (spec Part 3.2): a Neon outage, nothing the owner or
    the row data decides. Every case is a real asyncpg class."""

    @pytest.mark.parametrize("exc", _OUTAGE_ERRORS)
    def test_outage_errors_start_a_hold(self, exc):
        assert db.is_outage_db_error(exc) is True

    @pytest.mark.parametrize("exc", _NOT_OUTAGE_ERRORS)
    def test_other_errors_do_not(self, exc):
        assert db.is_outage_db_error(exc) is False

    def test_the_transient_type_error_stand_in_is_transient_by_class(self):
        """The ``transient-TypeError`` case above only means something if the predicate it
        narrows says True. Reads the very instance that case uses."""
        (stand_in,) = [p.values[0] for p in _NOT_OUTAGE_ERRORS if p.id == "transient-TypeError"]

        assert isinstance(stand_in, TypeError)
        assert is_transient_db_error(stand_in)

    def test_the_sqlstates_are_exactly_out_of_memory_and_too_many_connections(self):
        assert db._OUTAGE_SQLSTATES == ("53200", "53300")

    @pytest.mark.parametrize(
        ("sqlstate", "expected"),
        [("53200", True), ("53300", True), ("53100", False), ("53400", False)],
    )
    def test_an_unlisted_sqlstate_read_off_the_wire_is_judged_by_its_text(self, sqlstate, expected):
        """``PostgresError.new`` sets ``sqlstate`` on the instance from the server's ``C``
        field, as it does for a code asyncpg has no class for."""
        exc = _exc.PostgresError.new({"C": sqlstate, "M": "from the wire"})

        assert db.is_outage_db_error(exc) is expected

    def test_a_postgres_error_with_no_sqlstate_is_not_an_outage(self):
        exc = _exc.UnknownPostgresError("no code")
        assert exc.sqlstate is None

        assert db.is_outage_db_error(exc) is False


class TestBulkInsertRetry:
    @pytest.mark.asyncio
    async def test_retries_after_transient_timeout_then_succeeds(self):
        """One stdlib TimeoutError on the first attempt — second attempt
        succeeds. ``conn.execute`` is called twice; the function returns
        the second attempt's parsed count.
        """
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=[TimeoutError("command_timeout"), "INSERT 0 1"])
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            result = await bulk_insert_ignore_conflict(
                table="t",
                columns=["a", "b"],
                rows=[(1, 2)],
                conflict_cols=["a"],
            )

        assert result == 1
        assert conn.execute.await_count == 2

    @pytest.mark.asyncio
    async def test_retries_after_neon_restart_then_succeeds_and_warns(self):
        """A Neon restart sends 57P01 (AdminShutdownError), which used to
        escape the retry. The first attempt raises it, the second lands the
        write, and the retry is logged at warning level (not error) with the
        exception class so one restart reads as one event.
        """
        conn = MagicMock()
        conn.execute = AsyncMock(
            side_effect=[
                asyncpg.exceptions.AdminShutdownError("terminating connection"),
                "INSERT 0 1",
            ]
        )
        pool = _mock_pool_with_conn(conn)

        with (
            patch("db.get_pool", return_value=pool),
            patch("asyncio.sleep", new=AsyncMock()),
            patch("db.log") as log_mock,
        ):
            result = await bulk_insert_ignore_conflict(
                table="t",
                columns=["a", "b"],
                rows=[(1, 2)],
                conflict_cols=["a"],
            )

        assert result == 1
        assert conn.execute.await_count == 2
        log_mock.warning.assert_called_once()
        assert log_mock.warning.call_args.args == ("db transient error; retrying",)
        extra = log_mock.warning.call_args.kwargs["extra"]
        assert extra["err_type"] == "AdminShutdownError"
        assert extra["attempt"] == 1
        log_mock.error.assert_not_called()

    @pytest.mark.asyncio
    async def test_retries_acquires_fresh_connection_each_attempt(self):
        """The retry must hit ``pool.acquire`` again — recovering from a
        stale pool connection is the whole point. Counts acquire() calls.
        """
        conn = MagicMock()
        conn.execute = AsyncMock(
            side_effect=[
                asyncpg.exceptions.ConnectionDoesNotExistError("57P01"),
                "INSERT 0 1",
            ]
        )
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            await bulk_insert_ignore_conflict(
                table="t",
                columns=["a", "b"],
                rows=[(1, 2)],
                conflict_cols=["a"],
            )

        # Attempt 1 acquires, fails on execute. Attempt 2 acquires again.
        assert pool.acquire.call_count == 2

    @pytest.mark.asyncio
    async def test_gives_up_after_max_attempts_and_reraises(self):
        """Sustained transient failure: helper re-raises the last
        TimeoutError after ``_DB_RETRY_MAX_ATTEMPTS`` attempts.
        """
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=TimeoutError("persistent"))
        pool = _mock_pool_with_conn(conn)

        with (
            patch("db.get_pool", return_value=pool),
            patch("asyncio.sleep", new=AsyncMock()),
            pytest.raises(TimeoutError),
        ):
            await bulk_insert_ignore_conflict(
                table="t",
                columns=["a", "b"],
                rows=[(1, 2)],
                conflict_cols=["a"],
            )

        # 3 attempts total = 3 execute calls.
        assert conn.execute.await_count == 3

    @pytest.mark.asyncio
    async def test_non_transient_error_does_not_retry(self):
        """A plain ValueError (e.g. row-shape mismatch) must NOT trigger
        retry — retrying a logic bug just amplifies cost.
        """
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=ValueError("bad row"))
        pool = _mock_pool_with_conn(conn)

        with (
            patch("db.get_pool", return_value=pool),
            patch("asyncio.sleep", new=AsyncMock()) as sleep_mock,
            pytest.raises(ValueError),
        ):
            await bulk_insert_ignore_conflict(
                table="t",
                columns=["a", "b"],
                rows=[(1, 2)],
                conflict_cols=["a"],
            )

        # Exactly one attempt, no backoff sleep.
        assert conn.execute.await_count == 1
        sleep_mock.assert_not_awaited()


class TestRetryDoesNotOutliveACancel:
    """A cancel that asyncpg turns into a transient error is not retried.

    Cancelling a query that is stalled in a DB call makes asyncpg raise
    InterfaceError ("connection is closed") while it unwinds, and InterfaceError
    is in the transient set. Retried, the helper slept 0.5 s and wrote the rows
    on a fresh connection after the drain deadline had cancelled the flush and
    reported them lost. A task with a cancel pending re-raises whatever it holds
    (the rule ``Handler._safe_flush`` applies); a transient error on a task
    that is not being cancelled is still retried (TestBulkInsertRetry).
    """

    @pytest.mark.asyncio
    async def test_the_retry_helper_re_raises_a_transient_error_raised_by_a_cancel(self):
        started = asyncio.Event()
        attempts = 0

        async def _attempt() -> int:
            nonlocal attempts
            attempts += 1
            if attempts > 1:
                return 7  # the unwanted retry's write
            started.set()
            try:
                await asyncio.Event().wait()  # a query stalled on Neon
            except asyncio.CancelledError:
                raise asyncpg.exceptions.InterfaceError("connection is closed") from None
            return 1

        with patch("asyncio.sleep", new=AsyncMock()) as sleep_mock:
            task = asyncio.create_task(db._with_db_retry("label", _attempt))
            await started.wait()
            task.cancel()
            with pytest.raises(asyncpg.exceptions.InterfaceError):
                await task

        assert attempts == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_a_cancelled_bulk_insert_writes_its_rows_once_at_most(self):
        """Through the real helper chain: bulk_insert_ignore_conflict ->
        _insert_chunks_with_retry -> _run_batch_with_retry -> _with_db_retry, with the
        cancel turned into InterfaceError at ``conn.execute``.
        """
        started = asyncio.Event()
        executes = 0

        async def _execute(*_args) -> str:
            nonlocal executes
            executes += 1
            if executes > 1:
                return "INSERT 0 1"  # the unwanted retry's write
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                raise asyncpg.exceptions.InterfaceError("connection is closed") from None
            return "INSERT 0 1"

        conn = MagicMock()
        conn.execute = _execute
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            task = asyncio.create_task(
                bulk_insert_ignore_conflict(
                    table="t", columns=["a", "b"], rows=[(1, 2)], conflict_cols=["a"]
                )
            )
            await started.wait()
            task.cancel()
            with pytest.raises(asyncpg.exceptions.InterfaceError):
                await task

        assert executes == 1
        assert pool.acquire.call_count == 1  # no second connection was taken


class TestConnectionRetryOnly:
    """``db.connection_retry_only()``: the retry the shutdown write of held rows uses.

    Neon may still be waking from suspend when that write runs, so a connection
    error is retried for up to ``CONNECTION_RETRY_BUDGET_S``. A ``TimeoutError``
    (a second 30 s ``command_timeout`` would overrun the drain deadline) and an
    encode error (it cannot succeed on a retry) are raised at once.
    """

    @pytest.mark.asyncio
    async def test_connection_retry_only_retries_a_connection_error(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        pool = _pool_acquiring(conn, ConnectionResetError("reset by peer"), "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.connection_retry_only(),
        ):
            result = await _insert()

        assert result == 1
        assert pool.acquire.call_count == 2
        sleep_mock.assert_awaited_once_with(0.5)

    @pytest.mark.asyncio
    async def test_connection_retry_only_does_not_retry_a_timeout(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        pool = _pool_acquiring(conn, TimeoutError("command_timeout"), "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.connection_retry_only(),
            pytest.raises(TimeoutError),
        ):
            await _insert()

        assert pool.acquire.call_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_connection_retry_only_overrides_single_attempt(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        pool = _pool_acquiring(conn, ConnectionResetError("reset by peer"), "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()),
            db.single_attempt(),
            db.connection_retry_only(),
        ):
            result = await _insert()

        assert result == 1
        assert pool.acquire.call_count == 2

    @pytest.mark.asyncio
    async def test_single_attempt_alone_still_stops_the_retry(self):
        """Control for the override above: without ``connection_retry_only`` the
        same connection error is raised after one attempt."""
        conn = MagicMock()
        pool = _pool_acquiring(conn, ConnectionResetError("reset by peer"), "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.single_attempt(),
            pytest.raises(ConnectionResetError),
        ):
            await _insert()

        assert pool.acquire.call_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_non_transient_error_is_not_retried_under_connection_retry_only(self):
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=ValueError("bad row"))
        pool = _pool_acquiring(conn, "ok", "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.connection_retry_only(),
            pytest.raises(ValueError, match="bad row"),
        ):
            await _insert()

        assert conn.execute.await_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_connection_retry_only_does_not_retry_an_asyncpg_data_error(self):
        """asyncpg's bind-encode failure is ``asyncpg.exceptions.DataError``, a
        ``PostgresError`` (SQLSTATE 22000) that is neither an ``InterfaceError`` nor a
        ``ValueError``. It is not in ``_TRANSIENT_DB_EXC``, so it is not transient and
        the bad bound value is raised at once, as a retry cannot fix it."""
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=asyncpg.exceptions.DataError("bad value"))
        pool = _pool_acquiring(conn, "ok", "ok")

        assert not is_transient_db_error(asyncpg.exceptions.DataError("bad value"))
        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.connection_retry_only(),
            pytest.raises(asyncpg.exceptions.DataError),
        ):
            await _insert()

        assert conn.execute.await_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_a_base_data_error_is_still_transient_but_not_retried_under_connection_retry_only(
        self,
    ):
        """``asyncpg.exceptions._base.DataError`` is an ``InterfaceError`` and a
        ``ValueError``. asyncpg 0.32 never raises it, but it is still handled as
        before: ``is_transient_db_error`` calls it transient (it is an
        ``InterfaceError``), and ``connection_retry_only`` raises it at once (it is a
        ``ValueError``). It is one of two classes (with ``ClientConfigurationError``,
        also an ``InterfaceError`` and a ``ValueError``) that reach the ``ValueError``
        entry of ``_NEVER_RETRIED_CONNECTION_ONLY``."""
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=asyncpg.exceptions._base.DataError("bad value"))
        pool = _pool_acquiring(conn, "ok", "ok")

        assert is_transient_db_error(asyncpg.exceptions._base.DataError("bad value"))
        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.connection_retry_only(),
            pytest.raises(asyncpg.exceptions._base.DataError),
        ):
            await _insert()

        assert conn.execute.await_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_connection_retry_only_does_not_retry_a_type_error(self):
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=TypeError("bad bind"))
        pool = _pool_acquiring(conn, "ok", "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.connection_retry_only(),
            pytest.raises(TypeError),
        ):
            await _insert()

        assert conn.execute.await_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_connection_retry_only_stops_at_the_budget(self):
        conn = MagicMock()
        pool = _mock_pool_with_conn(conn)
        pool.acquire = MagicMock(side_effect=ConnectionResetError("reset by peer"))

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.connection_retry_only(),
            pytest.raises(ConnectionResetError),
        ):
            await _insert()

        assert pool.acquire.call_count == 8
        slept = [call.args[0] for call in sleep_mock.await_args_list]
        assert slept == [0.5, 1.0, 2.0, 4.0, 4.0, 4.0, 4.0]
        assert sum(slept) <= db.CONNECTION_RETRY_BUDGET_S

    @pytest.mark.asyncio
    async def test_connection_retry_only_does_not_outlive_a_cancel(self):
        """The cancel rule holds in this mode too: a transient error a cancel
        turns up is raised, not retried on a fresh connection."""
        started = asyncio.Event()
        attempts = 0

        async def _attempt() -> int:
            nonlocal attempts
            attempts += 1
            if attempts > 1:
                return 7  # the unwanted retry's write
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                raise asyncpg.exceptions.InterfaceError("connection is closed") from None
            return 1

        with patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock, db.connection_retry_only():
            task = asyncio.create_task(db._with_db_retry("label", _attempt))
            await started.wait()
            task.cancel()
            with pytest.raises(asyncpg.exceptions.InterfaceError):
                await task

        assert attempts == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_the_mode_ends_with_the_block(self):
        """A write after the block gets the default policy again: three attempts."""
        conn = MagicMock()
        pool = _mock_pool_with_conn(conn)
        pool.acquire = MagicMock(side_effect=ConnectionResetError("reset by peer"))

        with db.connection_retry_only():
            assert db._connection_retry_only.get() is True
        assert db._connection_retry_only.get() is False

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            pytest.raises(ConnectionResetError),
        ):
            await _insert()

        assert pool.acquire.call_count == 3
        assert [call.args[0] for call in sleep_mock.await_args_list] == [0.5, 1.5]


class TestRefusalRetry:
    """``db.refusal_retry()``: the retry for writes that cannot hold a batch.

    A refusal (a transient error that is not a ``TimeoutError``, ``ValueError`` or
    ``TypeError``) is retried on the ``connection_retry_only()`` schedule: 0.5, 1, 2,
    4, 4, 4, 4 s, then the next one raises. A ``TimeoutError`` keeps the default rule:
    three attempts, sleeping 0.5 then 1.5 s. The two are counted apart, and the call
    gives up at whichever limit it reaches first. ``single_attempt()`` and
    ``connection_retry_only()`` win over it.
    """

    @pytest.mark.asyncio
    async def test_refusals_retry_on_the_connection_schedule_until_the_budget(self):
        conn = MagicMock()
        refusals = [asyncpg.exceptions.CannotConnectNowError(f"starting {i}") for i in range(8)]
        pool = _pool_acquiring(conn, *refusals)

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.refusal_retry(),
            pytest.raises(asyncpg.exceptions.CannotConnectNowError) as raised,
        ):
            await _insert()

        assert raised.value is refusals[-1]  # the eighth, not the first
        assert pool.acquire.call_count == 8
        slept = [call.args[0] for call in sleep_mock.await_args_list]
        assert slept == [0.5, 1.0, 2.0, 4.0, 4.0, 4.0, 4.0]
        assert sum(slept) <= db.CONNECTION_RETRY_BUDGET_S

    @pytest.mark.asyncio
    async def test_refusals_then_success_returns(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        refusal = ConnectionRefusedError("refused")
        pool = _pool_acquiring(conn, refusal, refusal, refusal, "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.refusal_retry(),
        ):
            result = await _insert()

        assert result == 1
        assert pool.acquire.call_count == 4
        assert [call.args[0] for call in sleep_mock.await_args_list] == [0.5, 1.0, 2.0]

    @pytest.mark.asyncio
    async def test_a_timeout_keeps_three_attempts(self):
        conn = MagicMock()
        timeouts = [TimeoutError(f"command_timeout {i}") for i in range(3)]
        pool = _pool_acquiring(conn, *timeouts, "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.refusal_retry(),
            pytest.raises(TimeoutError) as raised,
        ):
            await _insert()

        assert raised.value is timeouts[-1]
        assert pool.acquire.call_count == 3
        assert [call.args[0] for call in sleep_mock.await_args_list] == [0.5, 1.5]

    @pytest.mark.asyncio
    async def test_a_base_data_error_is_raised_at_once(self):
        """``_base.DataError`` is an ``InterfaceError`` (transient by class) and a
        ``ValueError`` (a bad value), so no retry can fix it."""
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=asyncpg.exceptions._base.DataError("bad value"))
        pool = _pool_acquiring(conn, "ok", "ok")

        assert is_transient_db_error(asyncpg.exceptions._base.DataError("bad value"))
        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.refusal_retry(),
            pytest.raises(asyncpg.exceptions._base.DataError),
        ):
            await _insert()

        assert conn.execute.await_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "error",
        [
            pytest.param(TypeError("bad bind"), id="plain"),
            pytest.param(_TransientTypeError("bad bind"), id="transient-by-class"),
        ],
    )
    async def test_a_type_error_is_raised_at_once(self, error: BaseException):
        """The plain ``TypeError`` is not transient, so the general rule raises it. The
        transient-by-class one reaches the ``TypeError`` rule of this mode."""
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=error)
        pool = _pool_acquiring(conn, "ok", "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.refusal_retry(),
            pytest.raises(TypeError) as raised,
        ):
            await _insert()

        assert raised.value is error
        assert conn.execute.await_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "error",
        [
            pytest.param(asyncpg.exceptions._base.DataError("bad value"), id="value-error"),
            pytest.param(_TransientTypeError("bad bind"), id="type-error"),
        ],
    )
    async def test_the_raise_at_once_rule_stays_inside_the_block(self, error: BaseException):
        """Outside ``refusal_retry()`` the default policy still retries these two, which
        are transient by class."""
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=[error, "INSERT 0 1"])
        pool = _pool_acquiring(conn, "ok", "ok")

        assert is_transient_db_error(error)
        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
        ):
            result = await _insert()

        assert result == 1
        assert conn.execute.await_count == 2
        sleep_mock.assert_awaited_once_with(0.5)

    @pytest.mark.asyncio
    async def test_mixed_errors_stop_at_the_first_limit_reached(self):
        """The timeout count reaches three before the refusal count reaches eight."""
        conn = MagicMock()
        refusal = ConnectionResetError("reset by peer")
        timeouts = [TimeoutError(f"command_timeout {i}") for i in range(3)]
        pool = _pool_acquiring(conn, refusal, timeouts[0], refusal, timeouts[1], timeouts[2], "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.refusal_retry(),
            pytest.raises(TimeoutError) as raised,
        ):
            await _insert()

        assert raised.value is timeouts[-1]
        assert pool.acquire.call_count == 5
        # refusal 1, timeout 1, refusal 2, timeout 2, then timeout 3 is raised.
        assert [call.args[0] for call in sleep_mock.await_args_list] == [0.5, 0.5, 1.0, 1.5]

    @pytest.mark.asyncio
    async def test_the_retry_log_counts_each_error_kind_against_its_own_limit(self):
        """A timeout logs "attempt n of 3" and a refusal "attempt n of 8". Not the loop's
        index and its bound of 10, which would read "attempt 2 of 10" for a call that
        gives up at the next timeout."""
        conn = MagicMock()
        refusal = ConnectionResetError("reset by peer")
        pool = _pool_acquiring(
            conn, refusal, TimeoutError("one"), refusal, TimeoutError("two"), TimeoutError("three")
        )

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()),
            patch("db.log") as log_mock,
            db.refusal_retry(),
            pytest.raises(TimeoutError),
        ):
            await _insert()

        logged = [
            (extra["err_type"], extra["attempt"], extra["max_attempts"], extra["delay_s"])
            for extra in (call.kwargs["extra"] for call in log_mock.warning.call_args_list)
        ]
        assert logged == [
            ("ConnectionResetError", 1, 8, 0.5),
            ("TimeoutError", 1, 3, 0.5),
            ("ConnectionResetError", 2, 8, 1.0),
            ("TimeoutError", 2, 3, 1.5),
        ]

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("block", "failures", "expected"),
        [
            pytest.param(nullcontext, 2, [(1, 3), (2, 3)], id="default"),
            pytest.param(
                db.connection_retry_only, 3, [(1, 8), (2, 8), (3, 8)], id="connection-retry-only"
            ),
        ],
    )
    async def test_the_other_modes_log_the_attempt_and_the_loop_limit(
        self, block, failures: int, expected: list[tuple[int, int]]
    ):
        """Control for the log test above: outside ``refusal_retry()`` the line still reads
        the loop's attempt and bound, as before."""
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        pool = _pool_acquiring(conn, *[ConnectionResetError("reset")] * failures, "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()),
            patch("db.log") as log_mock,
            block(),
        ):
            await _insert()

        logged = [
            (call.kwargs["extra"]["attempt"], call.kwargs["extra"]["max_attempts"])
            for call in log_mock.warning.call_args_list
        ]
        assert logged == expected

    @pytest.mark.asyncio
    async def test_the_refusal_limit_can_come_second(self):
        """Two timeouts do not use up the refusals' seven retries: eight refusals
        after them still run, and the eighth is raised on the tenth attempt."""
        conn = MagicMock()
        refusals = [ConnectionRefusedError(f"refused {i}") for i in range(8)]
        pool = _pool_acquiring(conn, TimeoutError("one"), TimeoutError("two"), *refusals, "ok")

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            db.refusal_retry(),
            pytest.raises(ConnectionRefusedError) as raised,
        ):
            await _insert()

        assert raised.value is refusals[-1]
        assert pool.acquire.call_count == 10
        assert [call.args[0] for call in sleep_mock.await_args_list] == [
            0.5,
            1.5,
            0.5,
            1.0,
            2.0,
            4.0,
            4.0,
            4.0,
            4.0,
        ]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("single_attempt_outside", [True, False])
    async def test_single_attempt_wins_over_refusal_retry(self, single_attempt_outside: bool):
        """The drain stays at one attempt whichever block is entered first."""
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        pool = _pool_acquiring(conn, ConnectionResetError("reset by peer"), "ok")
        outer, inner = (
            (db.single_attempt, db.refusal_retry)
            if single_attempt_outside
            else (db.refusal_retry, db.single_attempt)
        )

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            outer(),
            inner(),
            pytest.raises(ConnectionResetError),
        ):
            await _insert()

        assert pool.acquire.call_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("connection_retry_only_outside", [True, False])
    async def test_connection_retry_only_wins_over_refusal_retry(
        self, connection_retry_only_outside: bool
    ):
        """``connection_retry_only()`` keeps its rule whichever block is entered first:
        a ``TimeoutError`` is raised at once, where ``refusal_retry()`` alone would
        make three attempts."""
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        pool = _pool_acquiring(conn, TimeoutError("command_timeout"), "ok")
        outer, inner = (
            (db.connection_retry_only, db.refusal_retry)
            if connection_retry_only_outside
            else (db.refusal_retry, db.connection_retry_only)
        )

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            outer(),
            inner(),
            pytest.raises(TimeoutError),
        ):
            await _insert()

        assert pool.acquire.call_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_refusal_retry_does_not_outlive_a_cancel(self):
        """The cancel rule holds in this mode too: a transient error a cancel turns
        up is raised, not retried on a fresh connection."""
        started = asyncio.Event()
        attempts = 0

        async def _attempt() -> int:
            nonlocal attempts
            attempts += 1
            if attempts > 1:
                return 7  # the unwanted retry's write
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                raise asyncpg.exceptions.InterfaceError("connection is closed") from None
            return 1

        with patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock, db.refusal_retry():
            task = asyncio.create_task(db._with_db_retry("label", _attempt))
            await started.wait()
            task.cancel()
            with pytest.raises(asyncpg.exceptions.InterfaceError):
                await task

        assert attempts == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_the_mode_ends_with_the_block(self):
        """A write after the block gets the default policy again: three attempts."""
        conn = MagicMock()
        pool = _mock_pool_with_conn(conn)
        pool.acquire = MagicMock(side_effect=ConnectionResetError("reset by peer"))

        with db.refusal_retry():
            assert db._refusal_retry.get() is True
        assert db._refusal_retry.get() is False

        with (
            patch("db.get_pool", return_value=pool),
            patch("db.asyncio.sleep", new=AsyncMock()) as sleep_mock,
            pytest.raises(ConnectionResetError),
        ):
            await _insert()

        assert pool.acquire.call_count == 3
        assert [call.args[0] for call in sleep_mock.await_args_list] == [0.5, 1.5]


class TestBulkUpsertRetry:
    @pytest.mark.asyncio
    async def test_upsert_retries_on_transient_and_returns_final_count(self):
        """``bulk_upsert_replace`` shares the same retry wrapper.
        First attempt blows up with an InterfaceError (socket already
        closed); second attempt returns INSERT 0 3.
        """
        conn = MagicMock()
        conn.execute = AsyncMock(
            side_effect=[
                asyncpg.exceptions.InterfaceError("connection is closed"),
                "INSERT 0 3",
            ]
        )
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            result = await bulk_upsert_replace(
                table="t",
                columns=["a", "b"],
                rows=[(i, i + 1) for i in range(3)],
                conflict_cols=["a"],
            )

        assert result == 3
        assert conn.execute.await_count == 2


# ----------------------------------------------------------------------
# bulk_upsert_if_newer — newest-version-wins upsert (futures_blocks)
# ----------------------------------------------------------------------

# Shape used below: key (k1, k2), payload b, version v. Versions are
# ints here; the helper only needs them to be mutually comparable.
_COLS = ["k1", "k2", "b", "v"]
_KEYS = ["k1", "k2"]


async def _upsert(conn: MagicMock, rows: list[tuple], **kwargs) -> int:
    pool = _mock_pool_with_conn(conn)
    with patch("db.get_pool", return_value=pool):
        return await bulk_upsert_if_newer(
            table=kwargs.pop("table", "t"),
            columns=kwargs.pop("columns", _COLS),
            rows=rows,
            conflict_cols=kwargs.pop("conflict_cols", _KEYS),
            version_col=kwargs.pop("version_col", "v"),
            **kwargs,
        )


def _sent_rows(conn: MagicMock, width: int = len(_COLS)) -> list[tuple]:
    """Re-group the flat params of every execute call into row tuples."""
    rows: list[tuple] = []
    for call in conn.execute.await_args_list:
        flat = call.args[1:]
        rows.extend(tuple(flat[i : i + width]) for i in range(0, len(flat), width))
    return rows


class TestBulkUpsertIfNewer:
    @pytest.mark.asyncio
    async def test_guarded_do_update_clause(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        conn.executemany = AsyncMock()  # presence trap

        result = await _upsert(conn, [(1, "x", "b1", 10)])

        assert conn.execute.await_count == 1
        conn.executemany.assert_not_awaited()
        sql = conn.execute.await_args.args[0]
        assert sql.startswith("INSERT INTO t (k1, k2, b, v) VALUES ($1, $2, $3, $4)")
        assert sql.endswith(
            "ON CONFLICT (k1, k2) DO UPDATE SET b = EXCLUDED.b, v = EXCLUDED.v"
            " WHERE (EXCLUDED.v >= t.v OR t.v IS NULL)"
        )
        # Conflict keys never appear in SET (Postgres rejects that).
        assert "k1 = EXCLUDED" not in sql
        assert "k2 = EXCLUDED" not in sql
        assert result == 1

    @pytest.mark.asyncio
    async def test_touch_col_is_set_to_now_on_update(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")

        await _upsert(conn, [(1, "x", "b1", 10)], touch_col="updated_at")

        sql = conn.execute.await_args.args[0]
        assert "SET b = EXCLUDED.b, v = EXCLUDED.v, updated_at = now() WHERE" in sql
        # touch_col is server-side only: never a bound column.
        assert "updated_at" not in sql.split(" VALUES ", 1)[0]

    @pytest.mark.asyncio
    async def test_returns_parsed_count_not_input_length(self):
        """Rows the WHERE guard skips are not counted by Postgres."""
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 2")

        result = await _upsert(conn, [(i, "x", "b", 1) for i in range(5)])

        assert result == 2

    @pytest.mark.asyncio
    async def test_empty_rows_short_circuits_without_pool_access(self):
        with patch("db.get_pool") as mock_pool:
            result = await bulk_upsert_if_newer(
                table="t", columns=_COLS, rows=[], conflict_cols=_KEYS, version_col="v"
            )
        assert result == 0
        mock_pool.assert_not_called()


class TestBulkUpsertIfNewerCollapse:
    """Postgres rejects one INSERT ... ON CONFLICT DO UPDATE that touches
    the same key twice ("command cannot affect row a second time"), so the
    helper collapses a batch to one row per key first, keeping the row the
    SQL guard would have kept had the rows arrived in separate statements."""

    @pytest.mark.asyncio
    async def test_duplicate_key_keeps_the_newest_version(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 2")

        await _upsert(
            conn,
            [
                (1, "x", "newest", 30),
                (1, "x", "older", 20),
                (2, "x", "other-key", 5),
                (1, "x", "oldest", 10),
            ],
        )

        assert sorted(_sent_rows(conn)) == [(1, "x", "newest", 30), (2, "x", "other-key", 5)]

    @pytest.mark.asyncio
    async def test_equal_versions_keep_the_later_row(self):
        """Matches the SQL guard's ``>=``: a same-version replay applies."""
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")

        await _upsert(conn, [(1, "x", "first", 10), (1, "x", "second", 10)])

        assert _sent_rows(conn) == [(1, "x", "second", 10)]

    @pytest.mark.asyncio
    async def test_a_dated_version_beats_a_null_one_in_either_order(self):
        """In SQL a NULL incoming version never passes ``EXCLUDED.v >= t.v``,
        and a NULL stored version is always replaced."""
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 2")

        await _upsert(
            conn,
            [
                (1, "x", "null-first", None),
                (1, "x", "dated", 10),
                (2, "x", "dated", 10),
                (2, "x", "null-after", None),
            ],
        )

        assert sorted(_sent_rows(conn)) == [(1, "x", "dated", 10), (2, "x", "dated", 10)]

    @pytest.mark.asyncio
    async def test_two_null_versions_keep_the_later_row(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")

        await _upsert(conn, [(1, "x", "first", None), (1, "x", "second", None)])

        assert _sent_rows(conn) == [(1, "x", "second", None)]

    @pytest.mark.asyncio
    async def test_keys_differing_in_any_conflict_col_are_distinct(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 2")

        await _upsert(conn, [(1, "x", "a", 10), (1, "y", "b", 10)])

        assert len(_sent_rows(conn)) == 2

    @pytest.mark.asyncio
    async def test_collapse_runs_before_chunking(self):
        """A key repeated across what would be two chunks still lands once.
        4 cols → 7500 rows per chunk; 7501 distinct keys + 1 repeat of key 0
        at the end is 7502 input rows and 7501 output rows: two chunks, and
        key 0 only in the first, carrying the newer payload."""
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=["INSERT 0 7500", "INSERT 0 1"])
        rows = [(i, "x", "old", 1) for i in range(7501)] + [(0, "x", "new", 2)]

        result = await _upsert(conn, rows)

        assert conn.execute.await_count == 2
        sent = _sent_rows(conn)
        assert len(sent) == 7501
        assert [r for r in sent if r[0] == 0] == [(0, "x", "new", 2)]
        assert result == 7501
        for call in conn.execute.await_args_list:
            assert len(call.args) - 1 <= MAX_INSERT_PARAMS


class TestBulkUpsertIfNewerGuards:
    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("kwargs", "match"),
        [
            ({"version_col": "missing"}, "version_col"),
            ({"version_col": "k1"}, "version_col"),
            ({"conflict_cols": ["k1", "nope"]}, "conflict"),
            ({"version_col": "v; DROP TABLE t"}, "Invalid SQL identifier"),
            ({"touch_col": "updated_at; --"}, "Invalid SQL identifier"),
            ({"touch_col": "b"}, "touch_col"),
            ({"table": "t; DROP TABLE t"}, "Invalid SQL identifier"),
        ],
    )
    async def test_rejects_bad_arguments_before_touching_the_pool(self, kwargs, match):
        with patch("db.get_pool") as mock_pool, pytest.raises(ValueError, match=match):
            await bulk_upsert_if_newer(
                table=kwargs.pop("table", "t"),
                columns=_COLS,
                rows=[(1, "x", "b", 1)],
                conflict_cols=kwargs.pop("conflict_cols", _KEYS),
                version_col=kwargs.pop("version_col", "v"),
                **kwargs,
            )
        mock_pool.assert_not_called()

    @pytest.mark.asyncio
    async def test_retries_a_transient_error_then_succeeds(self):
        conn = MagicMock()
        conn.execute = AsyncMock(
            side_effect=[asyncpg.exceptions.InterfaceError("connection is closed"), "INSERT 0 1"]
        )

        with patch("asyncio.sleep", new=AsyncMock()):
            result = await _upsert(conn, [(1, "x", "b", 1)])

        assert result == 1
        assert conn.execute.await_count == 2

    @pytest.mark.asyncio
    async def test_non_transient_error_propagates_without_retry(self):
        """A constraint or overflow error must reach the handler's
        ``_safe_flush`` (which reports it), not be retried or swallowed."""
        conn = MagicMock()
        conn.execute = AsyncMock(side_effect=asyncpg.exceptions.NumericValueOutOfRangeError("x"))

        with (
            patch("asyncio.sleep", new=AsyncMock()) as sleep_mock,
            pytest.raises(asyncpg.exceptions.NumericValueOutOfRangeError),
        ):
            await _upsert(conn, [(1, "x", "b", 1)])

        assert conn.execute.await_count == 1
        sleep_mock.assert_not_awaited()


# ----------------------------------------------------------------------
# fetch / execute — one statement through the retry wrapper
# ----------------------------------------------------------------------


class TestFetchAndExecute:
    @pytest.mark.asyncio
    async def test_fetch_runs_one_statement_with_bound_args_and_returns_the_rows(self):
        conn = MagicMock()
        conn.fetch = AsyncMock(return_value=[{"contract": "ESZ6"}])
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool):
            rows = await db.fetch("label", "SELECT contract FROM t WHERE p = $1", "ES")

        assert rows == [{"contract": "ESZ6"}]
        conn.fetch.assert_awaited_once_with("SELECT contract FROM t WHERE p = $1", "ES")

    @pytest.mark.asyncio
    async def test_execute_returns_the_command_status(self):
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool):
            status = await db.execute("label", "INSERT INTO t VALUES ($1)", 5)

        assert status == "INSERT 0 1"
        conn.execute.assert_awaited_once_with("INSERT INTO t VALUES ($1)", 5)

    @pytest.mark.asyncio
    @pytest.mark.parametrize("helper", ["fetch", "execute"])
    async def test_a_transient_error_is_retried_on_a_fresh_connection(self, helper):
        conn = MagicMock()
        setattr(conn, helper, AsyncMock(side_effect=[TimeoutError("command_timeout"), "ok"]))
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            assert await getattr(db, helper)("label", "SELECT 1") == "ok"

        assert getattr(conn, helper).await_count == 2
        assert pool.acquire.call_count == 2

    @pytest.mark.asyncio
    @pytest.mark.parametrize("helper", ["fetch", "execute"])
    async def test_a_persistent_transient_error_is_raised_after_the_last_attempt(self, helper):
        conn = MagicMock()
        setattr(conn, helper, AsyncMock(side_effect=TimeoutError("persistent")))
        pool = _mock_pool_with_conn(conn)

        with (
            patch("db.get_pool", return_value=pool),
            patch("asyncio.sleep", new=AsyncMock()),
            pytest.raises(TimeoutError),
        ):
            await getattr(db, helper)("label", "SELECT 1")

        assert getattr(conn, helper).await_count == 3

    @pytest.mark.asyncio
    @pytest.mark.parametrize("helper", ["fetch", "execute"])
    async def test_a_genuine_error_is_not_retried(self, helper):
        conn = MagicMock()
        setattr(conn, helper, AsyncMock(side_effect=asyncpg.exceptions.UndefinedTableError("x")))
        pool = _mock_pool_with_conn(conn)

        with (
            patch("db.get_pool", return_value=pool),
            patch("asyncio.sleep", new=AsyncMock()) as sleep_mock,
            pytest.raises(asyncpg.exceptions.UndefinedTableError),
        ):
            await getattr(db, helper)("label", "SELECT 1")

        assert getattr(conn, helper).await_count == 1
        sleep_mock.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("helper", ["fetch", "execute"])
    async def test_single_attempt_stops_the_retry_for_the_shutdown_drain(self, helper):
        conn = MagicMock()
        setattr(conn, helper, AsyncMock(side_effect=TimeoutError("slow")))
        pool = _mock_pool_with_conn(conn)

        with (
            patch("db.get_pool", return_value=pool),
            patch("asyncio.sleep", new=AsyncMock()),
            db.single_attempt(),
            pytest.raises(TimeoutError),
        ):
            await getattr(db, helper)("label", "SELECT 1")

        assert getattr(conn, helper).await_count == 1


# ----------------------------------------------------------------------
# upsert_periscope_snapshot: guarded header upsert, then the expiry rows
# ----------------------------------------------------------------------

_PERISCOPE_TS = datetime(2026, 12, 8, 15, 0, tzinfo=UTC)
_PERISCOPE_HEADER = (
    "SPX",
    _PERISCOPE_TS,
    1200,  # total_rows
    1200,  # received_rows
    0,  # invalid_rows
    0,  # repeated_rows
    800,  # nonzero_rows
    800,  # stored_rows
    2,  # expiries_total
    4,  # frames
    True,  # complete
    "closed",  # finalize_reason
    _PERISCOPE_TS + timedelta(seconds=3),  # first_frame_at
    _PERISCOPE_TS + timedelta(seconds=9),  # received_at
)
_PERISCOPE_EXPIRIES = [
    (
        "SPX",
        _PERISCOPE_TS,
        date(2026, 12, 8),
        [5990.0, 6000.0],
        [1.5, -2.0],
        [0.25, 0.5],
        [3.0, 4.0],
    ),
    ("SPX", _PERISCOPE_TS, date(2026, 12, 9), [6000.0], [0.5], [0.0], [-1.0]),
]
_PERISCOPE_DELETE_SQL = "DELETE FROM ws_periscope_expiries WHERE ticker = $1 AND snapshot_ts = $2"
_DB_ERROR = asyncpg.exceptions.NumericValueOutOfRangeError("value out of range")


def _next_outcome(outcomes: list, default):
    """Pop the next scripted outcome: raise it when it is an exception."""
    if not outcomes:
        return default
    outcome = outcomes.pop(0)
    if isinstance(outcome, BaseException):
        raise outcome
    return outcome


def _periscope_conn(
    *,
    header: list | None = None,
    execute: list | None = None,
    commit: list | None = None,
) -> tuple[MagicMock, MagicMock, list[tuple]]:
    """A pool and connection that log every step of one snapshot write in order.

    ``header`` scripts the header upsert's ``fetchval`` results (default: one
    row came back) and ``execute`` scripts the DELETE and INSERT outcomes
    (default: both succeed); an exception in either list is raised. ``commit``
    scripts each transaction end that carries no exception (the COMMIT): an
    exception there is raised after the end is logged, as a connection lost
    after the COMMIT went out but before its reply came back. ``steps`` gets
    ``("begin",)`` and ``("end", exc_type)`` for the transaction, plus
    ``("fetchval" | "execute", sql, args)`` for each statement.
    """
    header_outcomes = [1] if header is None else list(header)
    execute_outcomes = [] if execute is None else list(execute)
    commit_outcomes = [] if commit is None else list(commit)
    steps: list[tuple] = []
    conn = MagicMock()

    async def fetchval(sql, *args):
        steps.append(("fetchval", sql, args))
        return _next_outcome(header_outcomes, 1)

    async def run(sql, *args):
        steps.append(("execute", sql, args))
        return _next_outcome(execute_outcomes, "OK")

    async def begin():
        steps.append(("begin",))

    async def end(exc_type, _exc, _tb):
        steps.append(("end", exc_type))
        if exc_type is None:
            _next_outcome(commit_outcomes, None)  # a scripted exception is the lost ack
        return False  # never swallow: a rollback re-raises

    conn.fetchval = AsyncMock(side_effect=fetchval)
    conn.execute = AsyncMock(side_effect=run)
    pool = _mock_pool_with_conn(conn)
    txn_cm = conn.transaction.return_value
    txn_cm.__aenter__ = AsyncMock(side_effect=begin)
    txn_cm.__aexit__ = AsyncMock(side_effect=end)
    return conn, pool, steps


def _flat(rows) -> list:
    return [value for row in rows for value in row]


class TestUpsertPeriscopeSnapshot:
    @pytest.mark.asyncio
    async def test_periscope_upsert_writes_header_then_children(self):
        conn, pool, steps = _periscope_conn()

        with patch("db.get_pool", return_value=pool):
            written = await db.upsert_periscope_snapshot(_PERISCOPE_HEADER, _PERISCOPE_EXPIRIES)

        assert written is True
        # One transaction, one connection: header upsert, then DELETE, then INSERT.
        assert [s[0] for s in steps] == ["begin", "fetchval", "execute", "execute", "end"]
        assert steps[-1] == ("end", None)
        assert pool.acquire.call_count == 1
        assert conn.transaction.call_count == 1

        _, header_sql, header_args = steps[1]
        assert header_sql.startswith(
            "INSERT INTO ws_periscope_snapshots (ticker, snapshot_ts, total_rows, received_rows, "
            "invalid_rows, repeated_rows, nonzero_rows, stored_rows, expiries_total, frames, "
            "complete, finalize_reason, first_frame_at, received_at) VALUES ($1, $2, $3, $4, "
            "$5, $6, $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT (ticker, snapshot_ts)"
        )
        assert header_args == _PERISCOPE_HEADER

        _, delete_sql, delete_args = steps[2]
        assert delete_sql == _PERISCOPE_DELETE_SQL
        assert delete_args == ("SPX", _PERISCOPE_TS)

        _, insert_sql, insert_args = steps[3]
        assert insert_sql == (
            "INSERT INTO ws_periscope_expiries (ticker, snapshot_ts, expiry, strikes, gamma, "
            "charm, vanna) VALUES ($1, $2, $3, $4, $5, $6, $7), ($8, $9, $10, $11, $12, $13, $14)"
        )
        # One multi-row INSERT for both expiries, arrays as lists of floats.
        assert list(insert_args) == _flat(_PERISCOPE_EXPIRIES)
        assert all(isinstance(insert_args[i], list) for i in (3, 4, 5, 6, 10, 11, 12, 13))
        conn.executemany.assert_not_called()

    @pytest.mark.asyncio
    async def test_periscope_upsert_guard_rejects_equal_or_smaller(self):
        conn, pool, steps = _periscope_conn(header=[None])

        with patch("db.get_pool", return_value=pool):
            written = await db.upsert_periscope_snapshot(_PERISCOPE_HEADER, _PERISCOPE_EXPIRIES)

        # The guard kept the stored version: stored rows are untouched.
        assert written is False
        assert [s[0] for s in steps] == ["begin", "fetchval", "end"]
        conn.execute.assert_not_awaited()

        sql = " ".join(steps[1][1].split())
        # A complete version beats an incomplete one; at equal completeness only
        # strictly more received rows wins (an equal replay writes nothing).
        assert (
            "WHERE (EXCLUDED.complete AND NOT ws_periscope_snapshots.complete) "
            "OR (EXCLUDED.complete = ws_periscope_snapshots.complete "
            "AND EXCLUDED.received_rows > ws_periscope_snapshots.received_rows) RETURNING 1"
        ) in sql
        assert ">=" not in sql

    @pytest.mark.asyncio
    async def test_periscope_header_update_replaces_every_non_key_column(self):
        _, pool, steps = _periscope_conn()

        with patch("db.get_pool", return_value=pool):
            await db.upsert_periscope_snapshot(_PERISCOPE_HEADER, _PERISCOPE_EXPIRIES)

        sql = " ".join(steps[1][1].split())
        set_clause = sql.split("DO UPDATE SET ", 1)[1].split(" WHERE ", 1)[0]
        non_key = [c for c in db.PERISCOPE_HEADER_COLUMNS if c not in ("ticker", "snapshot_ts")]
        assert set_clause == ", ".join(f"{c} = EXCLUDED.{c}" for c in non_key)
        assert len(non_key) == 12

    @pytest.mark.asyncio
    async def test_periscope_upsert_header_only_when_no_expiry_rows(self):
        conn, pool, steps = _periscope_conn()

        with patch("db.get_pool", return_value=pool):
            written = await db.upsert_periscope_snapshot(_PERISCOPE_HEADER, [])

        # The DELETE still runs (a better version may have no non-zero rows), the
        # INSERT does not.
        assert written is True
        assert [s[0] for s in steps] == ["begin", "fetchval", "execute", "end"]
        assert steps[2][1] == _PERISCOPE_DELETE_SQL
        assert conn.execute.await_count == 1

    @pytest.mark.asyncio
    async def test_periscope_upsert_retries_transient_error(self):
        # Attempt 1 loses its connection on the child INSERT; attempt 2 reruns the
        # whole transaction on a fresh connection and succeeds.
        conn, pool, steps = _periscope_conn(
            header=[1, 1], execute=["OK", TimeoutError("command_timeout"), "OK", "OK"]
        )

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            written = await db.upsert_periscope_snapshot(_PERISCOPE_HEADER, _PERISCOPE_EXPIRIES)

        assert written is True
        assert conn.fetchval.await_count == 2
        assert conn.execute.await_count == 4
        assert pool.acquire.call_count == 2
        assert conn.transaction.call_count == 2
        # The failed attempt left its transaction with the error (a rollback).
        assert [s for s in steps if s[0] == "end"] == [("end", TimeoutError), ("end", None)]

    @pytest.mark.asyncio
    async def test_periscope_upsert_lost_commit_ack_retry_writes_nothing(self):
        # Attempt 1 commits, then the connection drops before the reply arrives,
        # so the writer sees a transient error for a write that landed. Attempt 2
        # meets the version it just wrote: the guard's strict ``>`` returns no row.
        conn, pool, steps = _periscope_conn(
            header=[1, None],
            commit=[
                asyncpg.exceptions.ConnectionDoesNotExistError(
                    "connection was closed in the middle of operation"
                )
            ],
        )

        with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
            written = await db.upsert_periscope_snapshot(_PERISCOPE_HEADER, _PERISCOPE_EXPIRIES)

        # The guard kept the stored version, so the retry reports no write.
        assert written is False
        assert pool.acquire.call_count == 2
        assert conn.fetchval.await_count == 2
        # Attempt 1 ended with no error (the COMMIT went out); attempt 2 touched
        # only the header and left without a DELETE or an INSERT.
        assert [s[0] for s in steps] == [
            "begin",
            "fetchval",
            "execute",
            "execute",
            "end",
            "begin",
            "fetchval",
            "end",
        ]
        assert steps[4] == ("end", None)
        assert steps[7] == ("end", None)
        assert conn.execute.await_count == 2  # attempt 1's DELETE and INSERT only

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "scripts",
        [
            pytest.param({"header": [_DB_ERROR]}, id="header-upsert"),
            pytest.param({"execute": [_DB_ERROR]}, id="delete"),
            pytest.param({"execute": ["OK", _DB_ERROR]}, id="insert"),
        ],
    )
    async def test_periscope_upsert_non_transient_error_propagates(self, scripts):
        conn, pool, steps = _periscope_conn(**scripts)

        with (
            patch("db.get_pool", return_value=pool),
            patch("asyncio.sleep", new=AsyncMock()) as sleep_mock,
            pytest.raises(asyncpg.exceptions.NumericValueOutOfRangeError),
        ):
            await db.upsert_periscope_snapshot(_PERISCOPE_HEADER, _PERISCOPE_EXPIRIES)

        # No retry, no backoff, and the transaction ended with the error so
        # Postgres rolls the header back with the rest.
        assert conn.fetchval.await_count == 1
        assert pool.acquire.call_count == 1
        sleep_mock.assert_not_awaited()
        assert steps[-1] == ("end", asyncpg.exceptions.NumericValueOutOfRangeError)

    def test_periscope_column_tuples_match_migration_217(self):
        """Drift guard: the column tuples equal migration #217's tables, names and
        order. Skipped where api/ is absent (the uw-stream Docker build context
        excludes it)."""
        ts_path = Path(__file__).resolve().parents[2] / "api" / "_lib" / "db-migrations.ts"
        if not ts_path.is_file():
            pytest.skip(f"{ts_path} not present (partial checkout)")
        text = ts_path.read_text(encoding="utf-8")
        assert "id: 217," in text, "migration 217 not found in api/_lib/db-migrations.ts"
        migration = text.split("id: 217,", 1)[1]

        def table_columns(table: str) -> tuple[str, ...]:
            ddl = re.search(
                rf"CREATE TABLE IF NOT EXISTS {table} \((.*?)PRIMARY KEY", migration, re.DOTALL
            )
            assert ddl, f"CREATE TABLE {table} not found in migration 217"
            return tuple(re.findall(r"^\s*([a-z_]+)\s+[A-Z]", ddl.group(1), re.MULTILINE))

        assert table_columns("ws_periscope_snapshots") == db.PERISCOPE_HEADER_COLUMNS
        assert table_columns("ws_periscope_expiries") == db.PERISCOPE_EXPIRY_COLUMNS
        assert len(db.PERISCOPE_HEADER_COLUMNS) == 14
        assert len(db.PERISCOPE_EXPIRY_COLUMNS) == 7


# ----------------------------------------------------------------------
# One fixed unnest statement per table
# (spec: docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md, P4 step 3)
# ----------------------------------------------------------------------


def _column(
    name: str, cast_type: str, *, is_array: bool = False, builtin_base: bool = True
) -> dict:
    """One row of the catalog read."""
    return {
        "attname": name,
        "cast_type": cast_type,
        "is_array": is_array,
        "builtin_base": builtin_base,
    }


_SCALAR_AB = (_column("a", "bigint"), _column("b", "text"))


def _catalog_conn(*columns: dict) -> MagicMock:
    """A connection whose catalog read answers ``columns`` and whose writes succeed."""
    conn = MagicMock()
    conn.fetch = AsyncMock(return_value=list(columns))
    conn.execute = AsyncMock(return_value="INSERT 0 1")
    return conn


async def _write(
    conn: MagicMock,
    rows: list[tuple] | None = None,
    *,
    table: str = "t",
    columns: tuple[str, ...] | list[str] = ("a", "b"),
) -> int:
    """One ``bulk_insert_ignore_conflict`` through a pool that hands out ``conn``."""
    pool = _mock_pool_with_conn(conn)
    with patch("db.get_pool", return_value=pool):
        return await bulk_insert_ignore_conflict(
            table=table,
            columns=list(columns),
            rows=[(1, "x")] if rows is None else rows,
            conflict_cols=[columns[0]],
        )


def _logged_paths(records: list) -> list[tuple[str, str, str]]:
    return [(r.table, r.path, r.reason) for r in records if r.getMessage() == "db insert path"]


class TestUnnestInsert:
    """A table whose inserted columns are all built-in scalars, and that has no array
    column, is written with one statement over one array per column. Its text is the
    same whatever the row count, so asyncpg can name and cache it. Every other table
    keeps the chunked ``VALUES`` statements.
    """

    def test_builds_one_fixed_statement(self):
        sql, arrays = db._build_unnest_insert(
            "t",
            ["a", "b"],
            ["bigint", "text"],
            [(1, "x"), (3, None)],
            suffix="ON CONFLICT (a) DO NOTHING",
        )

        assert arrays == [[1, 3], ["x", None]]
        assert sql == (
            "INSERT INTO t (a, b) SELECT u.a, u.b FROM unnest($1::bigint[], $2::text[]) "
            "WITH ORDINALITY AS u(a, b, uw_unnest_ord) ORDER BY u.uw_unnest_ord "
            "ON CONFLICT (a) DO NOTHING"
        )

    def test_statement_text_does_not_depend_on_row_count(self):
        columns, casts = ["a", "b"], ["bigint", "text"]

        one, _ = db._build_unnest_insert("t", columns, casts, [(1, "x")])
        many, _ = db._build_unnest_insert("t", columns, casts, [(i, "x") for i in range(30_000)])

        assert one == many
        assert one.endswith("ORDER BY u.uw_unnest_ord")

    def test_json_columns_travel_as_orjson_text(self):
        """The json codecs do not apply to a ``text[]`` parameter, so each value is
        dumped before the call and the SELECT casts it back."""
        values = [{"k": 1}, [1, 2], "s", None]
        rows = [(i, value, value) for i, value in enumerate(values)]

        sql, arrays = db._build_unnest_insert(
            "t", ["a", "j", "k"], ["bigint", "jsonb", "json"], rows
        )

        dumped = ['{"k":1}', "[1,2]", '"s"', None]
        assert arrays == [[0, 1, 2, 3], dumped, dumped]
        assert "SELECT u.a, u.j::jsonb, u.k::json FROM" in sql
        assert "unnest($1::bigint[], $2::text[], $3::text[])" in sql

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "value",
        [pytest.param({"price": Decimal("1.5")}, id="decimal"), pytest.param({1}, id="set")],
    )
    async def test_undumpable_json_value_is_row_data(self, value):
        """As when the codec fails inside asyncpg, so the caller's split isolates the row."""
        conn = _catalog_conn(_column("a", "bigint"), _column("payload", "jsonb"))

        with pytest.raises(asyncpg.exceptions.DataError) as raised:
            await _write(conn, [(1, {"ok": 1}), (2, value)], columns=("a", "payload"))

        assert "row 1, column payload" in str(raised.value)
        assert db.is_row_data_error(raised.value)
        conn.execute.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("row", "message"),
        [
            pytest.param((2,), "row 1 has 1 values, expected 2", id="short"),
            pytest.param((2, "y", "z"), "row 1 has 3 values, expected 2", id="long"),
        ],
    )
    async def test_wrong_width_row_names_the_row(self, row, message):
        conn = _catalog_conn(*_SCALAR_AB)

        with pytest.raises(ValueError, match=message):
            await _write(conn, [(1, "x"), row])

        conn.execute.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "value",
        [[1], (1,), {"k": 1}, {1}, frozenset({1}), range(1), deque([1]), {"k": 1}.values()],
        ids=["list", "tuple", "dict", "set", "frozenset", "range", "deque", "dict_values"],
    )
    async def test_a_list_in_a_scalar_column_is_row_data(self, value):
        """asyncpg reads any sized iterable but text, bytes and a mapping inside an array
        parameter as a sub-array (a tuple it takes for a record) and ``unnest`` flattens
        it, so ``[x]`` would be written as ``x``."""
        conn = _catalog_conn(*_SCALAR_AB)

        with pytest.raises(asyncpg.exceptions.DataError) as raised:
            await _write(conn, [(1, "x"), (2, value)])

        assert "row 1, column b" in str(raised.value)
        assert db.is_row_data_error(raised.value)
        conn.execute.assert_not_awaited()

    def test_single_values_pass_through(self):
        """asyncpg reads each of these as one value: text and bytes, though sized and
        iterable, a network, which is only iterable, and a bit string, only sized."""
        values = [
            "ab",
            b"ab",
            bytearray(b"ab"),
            memoryview(b"ab"),
            ip_network("10.0.0.0/30"),
            asyncpg.BitString("101"),
        ]

        _, arrays = db._build_unnest_insert("t", ["a"], ["text"], [(value,) for value in values])

        assert arrays == [values]

    def test_a_column_named_like_the_ordinal_is_refused(self):
        with pytest.raises(ValueError, match="uw_unnest_ord"):
            db._build_unnest_insert("t", ["a", "uw_unnest_ord"], ["bigint", "bigint"], [(1, 2)])

    @pytest.mark.parametrize(
        ("table", "column"),
        [("t; DROP TABLE x", "a"), ("t", "a; DROP TABLE x")],
        ids=["table", "column"],
    )
    def test_unsafe_identifiers_are_refused(self, table, column):
        with pytest.raises(ValueError, match="Invalid SQL identifier"):
            db._build_unnest_insert(table, [column], ["bigint"], [(1,)])

    def test_rows_keep_their_order(self):
        _, arrays = db._build_unnest_insert(
            "t", ["a", "b"], ["bigint", "text"], [(3, "c"), (1, "a"), (2, "b")]
        )

        assert arrays == [[3, 1, 2], ["c", "a", "b"]]

    def test_the_first_reason_that_applies_wins(self):
        not_found = db._TableShape(False, frozenset(), {}, False)
        with_array = db._TableShape(True, frozenset({"a"}), {}, True)
        without = db._TableShape(True, frozenset({"a"}), {}, False)
        scalars = db._TableShape(True, frozenset({"a", "b"}), {"a": "bigint", "b": "text"}, False)

        assert db._unnest_cast_types(not_found, ["a"]) == (None, "table_not_found")
        assert db._unnest_cast_types(with_array, ["a", "z"]) == (None, "array_column")
        assert db._unnest_cast_types(without, ["a", "z"]) == (None, "column_not_in_catalog")
        assert db._unnest_cast_types(without, ["a"]) == (None, "type_not_builtin")
        # The cast types follow the insert's columns, not the table's.
        assert db._unnest_cast_types(scalars, ["b", "a"]) == (["text", "bigint"], "ok")

    @pytest.mark.asyncio
    async def test_the_shape_holds_cast_types_for_builtin_scalar_columns_only(self):
        conn = _catalog_conn(
            _column("a", "bigint"),
            _column("tags", "text[]", is_array=True),
            _column("mood", "public.mood", builtin_base=False),
        )

        assert await db._read_table_shape(conn, "t") == db._TableShape(
            True, frozenset({"a", "tags", "mood"}), {"a": "bigint"}, True
        )
        assert await db._read_table_shape(_catalog_conn(), "t") == db._TableShape(
            False, frozenset(), {}, False
        )

    @pytest.mark.asyncio
    async def test_unnest_when_every_column_is_a_builtin_scalar(self):
        conn = _catalog_conn(*_SCALAR_AB)

        written = await _write(conn, [(1, "x"), (2, "y")])

        sql, *params = conn.execute.await_args.args
        assert sql.startswith("INSERT INTO t (a, b) SELECT")
        assert sql.endswith("ON CONFLICT (a) DO NOTHING")
        assert params == [[1, 2], ["x", "y"]]
        assert written == 1

    @pytest.mark.asyncio
    async def test_values_kept_for_a_table_with_an_array_column(self):
        """Even an array column the write does not touch: the rule is the table's."""
        conn = _catalog_conn(*_SCALAR_AB, _column("tags", "text[]", is_array=True))

        await _write(conn)

        assert "VALUES (" in conn.execute.await_args.args[0]

    @pytest.mark.asyncio
    async def test_values_kept_for_a_type_outside_pg_catalog(self):
        conn = _catalog_conn(
            _column("a", "bigint"), _column("b", "public.mood", builtin_base=False)
        )

        await _write(conn)

        assert "VALUES (" in conn.execute.await_args.args[0]

    @pytest.mark.asyncio
    async def test_values_kept_when_a_column_is_not_in_the_catalog(self):
        conn = _catalog_conn(_column("a", "bigint"))

        await _write(conn)

        assert "VALUES (" in conn.execute.await_args.args[0]

    @pytest.mark.asyncio
    async def test_values_kept_when_the_table_is_not_found(self):
        conn = _catalog_conn()

        await _write(conn)

        assert "VALUES (" in conn.execute.await_args.args[0]

    @pytest.mark.asyncio
    async def test_catalog_query_keeps_the_column_typmod_out_of_the_cast(self):
        """``format_type(…, NULL)`` and ``::regtype`` print ``character`` for
        ``bpchar``, and a cast to ``character`` is ``character(1)``: it cuts a
        longer value short without an error."""
        conn = _catalog_conn(*_SCALAR_AB)

        await _write(conn)

        sql, table = conn.fetch.await_args.args
        assert "format_type(a.atttypid, -1)" in sql
        assert table == "t"

    @pytest.mark.asyncio
    async def test_catalog_read_once_per_table(self):
        conn = _catalog_conn(*_SCALAR_AB)

        await _write(conn)
        await _write(conn)
        assert conn.fetch.await_count == 1

        await _write(conn, table="t2")
        assert conn.fetch.await_count == 2

    @pytest.mark.asyncio
    async def test_shape_forgotten_after_a_non_transient_postgres_error(self):
        conn = _catalog_conn(*_SCALAR_AB)
        conn.execute = AsyncMock(
            side_effect=[asyncpg.exceptions.UniqueViolationError("duplicate"), "INSERT 0 1"]
        )

        with pytest.raises(asyncpg.exceptions.UniqueViolationError):
            await _write(conn)
        await _write(conn)

        assert conn.fetch.await_count == 2

    @pytest.mark.asyncio
    async def test_a_table_created_after_boot_is_picked_up(self, service_log_records):
        conn = _catalog_conn()
        conn.fetch = AsyncMock(side_effect=[[], list(_SCALAR_AB)])
        conn.execute = AsyncMock(
            side_effect=[asyncpg.exceptions.UndefinedTableError("no such table"), "INSERT 0 1"]
        )

        with pytest.raises(asyncpg.exceptions.UndefinedTableError):
            await _write(conn)
        await _write(conn)

        assert conn.execute.await_args.args[0].startswith("INSERT INTO t (a, b) SELECT")
        assert _logged_paths(service_log_records) == [
            ("t", "values", "table_not_found"),
            ("t", "unnest", "ok"),
        ]

    @pytest.mark.asyncio
    async def test_shape_kept_through_a_transient_retry(self):
        conn = _catalog_conn(*_SCALAR_AB)
        conn.execute = AsyncMock(
            side_effect=[asyncpg.exceptions.ConnectionDoesNotExistError("gone"), "INSERT 0 1"]
        )

        with patch("db.asyncio.sleep", new=AsyncMock()):
            await _write(conn)

        assert conn.fetch.await_count == 1

    @pytest.mark.asyncio
    async def test_shape_kept_when_a_transient_error_outlasts_the_retries(self):
        """``ConnectionDoesNotExistError`` is a ``PostgresError`` too, but it says
        nothing about the table."""
        conn = _catalog_conn(*_SCALAR_AB)
        conn.execute = AsyncMock(side_effect=asyncpg.exceptions.ConnectionDoesNotExistError("gone"))

        with (
            patch("db.asyncio.sleep", new=AsyncMock()),
            pytest.raises(asyncpg.exceptions.ConnectionDoesNotExistError),
        ):
            await _write(conn)
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        await _write(conn)

        assert conn.fetch.await_count == 1

    @pytest.mark.asyncio
    async def test_catalog_read_failure_propagates(self):
        conn = _catalog_conn()
        conn.fetch = AsyncMock(side_effect=asyncpg.exceptions.InsufficientPrivilegeError("denied"))

        with pytest.raises(asyncpg.exceptions.InsufficientPrivilegeError):
            await _write(conn)

        conn.execute.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_a_dropped_connection_in_the_catalog_read_is_retried(self):
        """The failed read is not cached: the retry reads the catalog again, so the
        table does not stay on ``VALUES`` for the life of the process."""
        conn = _catalog_conn()
        conn.fetch = AsyncMock(
            side_effect=[asyncpg.exceptions.ConnectionDoesNotExistError("gone"), list(_SCALAR_AB)]
        )

        with patch("db.asyncio.sleep", new=AsyncMock()):
            await _write(conn)

        assert conn.fetch.await_count == 2
        assert conn.execute.await_count == 1
        assert " FROM unnest(" in conn.execute.await_args.args[0]

    @pytest.mark.asyncio
    async def test_huge_batch_is_one_bare_statement(self):
        columns = [f"c{i}" for i in range(16)]
        conn = _catalog_conn(*(_column(c, "bigint") for c in columns))
        rows = [tuple(range(i, i + 16)) for i in range(30_000)]

        await _write(conn, rows, columns=columns)

        assert conn.execute.await_count == 1
        conn.transaction.assert_not_called()
        _sql, *params = conn.execute.await_args.args
        assert [len(values) for values in params] == [30_000] * 16

    @pytest.mark.asyncio
    async def test_statement_over_the_cacheable_size_keeps_its_transaction(self):
        """A made-up table wide enough that even the unnest text is over the limit, so
        asyncpg would prepare it unnamed."""
        columns = [f"column_with_a_long_name_{i:03d}" for i in range(200)]
        conn, pool, steps = _periscope_conn(execute=["INSERT 0 1"])
        conn.fetch = AsyncMock(return_value=[_column(c, "bigint") for c in columns])

        with patch("db.get_pool", return_value=pool):
            await bulk_insert_ignore_conflict(
                table="t", columns=columns, rows=[tuple(range(200))], conflict_cols=[columns[0]]
            )

        sql = _executed_sql(steps)[0]
        assert " FROM unnest(" in sql
        assert len(sql) > db.MAX_CACHEABLE_STATEMENT_SIZE
        assert _statements(steps) == ["begin", "execute", "end"]

    @pytest.mark.asyncio
    async def test_upsert_if_newer_on_unnest(self):
        json_columns = ("legs", "raw_payload")
        conn = _catalog_conn(
            *(_column(c, "jsonb" if c in json_columns else "text") for c in _BLOCK_COLUMNS)
        )
        pool = _mock_pool_with_conn(conn)
        row = tuple({"trade_id": 1, "exchange": "XCME"}.get(c) for c in _BLOCK_COLUMNS)

        with patch("db.get_pool", return_value=pool):
            await bulk_upsert_if_newer(
                "futures_blocks",
                _BLOCK_COLUMNS,
                [row],
                _BLOCK_KEYS,
                "reported_at",
                touch_col="updated_at",
            )

        sql = conn.execute.await_args.args[0]
        assert sql.startswith("INSERT INTO futures_blocks (trade_id, exchange, trade_date, ")
        assert " SELECT u.trade_id, u.exchange, u.trade_date, " in sql
        assert (
            "ORDER BY u.uw_unnest_ord ON CONFLICT (trade_id, exchange, trade_date) DO UPDATE SET "
            in sql
        )
        assert sql.endswith(
            "updated_at = now() "
            "WHERE (EXCLUDED.reported_at >= futures_blocks.reported_at "
            "OR futures_blocks.reported_at IS NULL)"
        )

    @pytest.mark.asyncio
    async def test_upsert_replace_on_unnest(self):
        conn = _catalog_conn(*_SCALAR_AB)
        pool = _mock_pool_with_conn(conn)

        with patch("db.get_pool", return_value=pool):
            await bulk_upsert_replace("t", ["a", "b"], [(1, "x")], ["a"])

        assert conn.execute.await_args.args[0] == (
            "INSERT INTO t (a, b) SELECT u.a, u.b FROM unnest($1::bigint[], $2::text[]) "
            "WITH ORDINALITY AS u(a, b, uw_unnest_ord) ORDER BY u.uw_unnest_ord "
            "ON CONFLICT (a) DO UPDATE SET b = EXCLUDED.b"
        )

    @pytest.mark.asyncio
    async def test_path_logged_once_per_table(self, service_log_records):
        catalogs = {
            "t": _SCALAR_AB,
            "with_array": (*_SCALAR_AB, _column("tags", "text[]", is_array=True)),
            "with_enum": (
                _column("a", "bigint"),
                _column("b", "public.mood", builtin_base=False),
            ),
            "short_one": (_column("a", "bigint"),),
            "absent": (),
        }
        conn = MagicMock()
        conn.execute = AsyncMock(return_value="INSERT 0 1")
        conn.fetch = AsyncMock(side_effect=lambda _sql, table: list(catalogs[table]))

        for table in ["t", "t", "with_array", "with_enum", "short_one", "absent", "absent"]:
            await _write(conn, table=table)

        assert _logged_paths(service_log_records) == [
            ("t", "unnest", "ok"),
            ("with_array", "values", "array_column"),
            ("with_enum", "values", "type_not_builtin"),
            ("short_one", "values", "column_not_in_catalog"),
            ("absent", "values", "table_not_found"),
        ]


# ----------------------------------------------------------------------
# bulk_insert_returning_keys: the insert that says which rows it wrote
# (spec: docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md)
# ----------------------------------------------------------------------

_T1 = datetime(2026, 1, 5, 15, 0, 0, 3000, tzinfo=UTC)
_T2 = _T1 + timedelta(milliseconds=1)
_T3 = _T1 + timedelta(milliseconds=2)

# ws_net_flow_per_ticker as the catalog reports it: built-in scalars, one of them jsonb.
_NET_FLOW_CATALOG = [
    _column("id", "bigint"),
    _column("ticker", "text"),
    _column("ts", "timestamp with time zone"),
    _column("net_call_prem", "numeric"),
    _column("net_call_vol", "integer"),
    _column("net_put_prem", "numeric"),
    _column("net_put_vol", "integer"),
    _column("received_at", "timestamp with time zone"),
    _column("raw_payload", "jsonb"),
]

# Rows of a table with only the key columns, three of them: two VALUES chunks when
# MAX_INSERT_PARAMS is cut to 4.
_KEY_ROWS = [("SPX", _T1), ("SPX", _T2), ("SPX", _T3)]


def _tick(ts: datetime) -> tuple:
    """One made-up row in ``net_flow``'s column order."""
    return ("SPX", ts, Decimal("100.00"), 1, Decimal("-50.00"), -1, {"n": 1})


def _key(ts: datetime) -> dict:
    """One ``RETURNING ticker, ts`` record."""
    return {"ticker": "SPX", "ts": ts}


def _returning_conn(*outcomes: list | BaseException) -> MagicMock:
    """A connection whose ``fetch`` follows ``outcomes`` in turn: records, or an
    exception to raise. A table's first write reads the catalog through ``fetch``
    too, so that answer comes first."""
    conn = MagicMock()
    conn.fetch = AsyncMock(side_effect=list(outcomes))
    conn.execute = AsyncMock()
    return conn


async def _insert_returning(
    pool: MagicMock,
    rows: list[tuple],
    *,
    table: str = "ws_net_flow_per_ticker",
    columns: list[str] = _NET_FLOW_COLUMNS,
    conflict_cols: list[str] = _NET_FLOW_KEYS,
) -> set[tuple]:
    """One ``bulk_insert_returning_keys`` through ``pool``, with no retry wait."""
    with patch("db.get_pool", return_value=pool), patch("asyncio.sleep", new=AsyncMock()):
        return await db.bulk_insert_returning_keys(
            table=table, columns=columns, rows=rows, conflict_cols=conflict_cols
        )


class TestBulkInsertReturningKeys:
    """``bulk_insert_ignore_conflict``'s statements with ``RETURNING`` on the conflict
    columns, through the same bare-or-transaction gate and retry, run with
    ``conn.fetch``.
    """

    @pytest.mark.asyncio
    async def test_unnest_path_appends_returning_after_the_ordinal_order_and_runs_bare(self):
        conn = _returning_conn(_NET_FLOW_CATALOG, [_key(_T1)])
        pool = _mock_pool_with_conn(conn)

        keys = await _insert_returning(pool, [_tick(_T1)])

        _catalog_read, insert = conn.fetch.await_args_list
        sql, *params = insert.args
        assert sql.startswith("INSERT INTO ws_net_flow_per_ticker (ticker, ts, ")
        assert sql.endswith(
            "ORDER BY u.uw_unnest_ord ON CONFLICT (ticker, ts) DO NOTHING RETURNING ticker, ts"
        )
        assert params[:2] == [["SPX"], [_T1]]
        assert keys == {("SPX", _T1)}
        conn.transaction.assert_not_called()
        conn.execute.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_returns_only_the_keys_the_statement_returned(self):
        """The second row conflicted: ``RETURNING`` left it out, and so does the set."""
        conn = _returning_conn(_NET_FLOW_CATALOG, [_key(_T1)])

        keys = await _insert_returning(_mock_pool_with_conn(conn), [_tick(_T1), _tick(_T2)])

        assert keys == {("SPX", _T1)}

    @pytest.mark.asyncio
    async def test_a_key_is_in_the_order_of_conflict_cols(self):
        conn = _returning_conn(_NET_FLOW_CATALOG, [_key(_T1)])

        keys = await _insert_returning(
            _mock_pool_with_conn(conn), [_tick(_T1)], conflict_cols=["ts", "ticker"]
        )

        assert keys == {(_T1, "SPX")}
        assert conn.fetch.await_args.args[0].endswith(
            "ON CONFLICT (ts, ticker) DO NOTHING RETURNING ts, ticker"
        )

    @pytest.mark.asyncio
    async def test_no_rows_make_no_call(self):
        pool = _mock_pool_with_conn(MagicMock())

        assert await _insert_returning(pool, []) == set()

        pool.acquire.assert_not_called()

    @pytest.mark.asyncio
    async def test_a_transient_error_at_acquire_retries_and_returns_the_replays_keys(self):
        conn = _returning_conn(_NET_FLOW_CATALOG, [_key(_T2)])
        pool = _pool_acquiring(conn, TimeoutError("command_timeout"), "ok")

        keys = await _insert_returning(pool, [_tick(_T1), _tick(_T2)])

        assert keys == {("SPX", _T2)}
        assert pool.acquire.call_count == 2

    @pytest.mark.asyncio
    async def test_a_lost_reply_on_the_bare_path_returns_only_what_the_replay_inserted(self):
        """The statement went out and its reply was lost. No transaction held it, so its
        row may be stored, and the replay then conflicts on it: a key missing from the
        set means "maybe stored", not "not stored"."""
        conn = _returning_conn(_NET_FLOW_CATALOG, TimeoutError("command_timeout"), [])
        pool = _mock_pool_with_conn(conn)

        keys = await _insert_returning(pool, [_tick(_T1)])

        assert keys == set()
        assert pool.acquire.call_count == 2
        assert conn.fetch.await_count == 3  # the catalog, then the insert in each attempt
        conn.transaction.assert_not_called()

    @pytest.mark.asyncio
    async def test_a_transient_error_mid_transaction_returns_only_the_retrys_keys(self):
        """The first attempt's first chunk returned a key, then its second chunk failed
        and the transaction rolled back. That row is not stored, so its key must not
        come back: the caller would treat an unwritten row as stored."""
        conn = _returning_conn([], [_key(_T1)], TimeoutError("command_timeout"), [], [])
        pool = _mock_pool_with_conn(conn)

        with patch("db.MAX_INSERT_PARAMS", 4):
            keys = await _insert_returning(pool, _KEY_ROWS, table="t", columns=_NET_FLOW_KEYS)

        assert keys == set()
        assert conn.transaction.call_count == 2
        assert conn.fetch.await_count == 5  # the catalog, then two chunks in each attempt

    @pytest.mark.asyncio
    async def test_values_path_chunks_union_their_keys_in_one_transaction(self):
        conn = _returning_conn([], [_key(_T1), _key(_T2)], [_key(_T3)])
        pool = _mock_pool_with_conn(conn)

        with patch("db.MAX_INSERT_PARAMS", 4):
            keys = await _insert_returning(pool, _KEY_ROWS, table="t", columns=_NET_FLOW_KEYS)

        assert keys == {("SPX", _T1), ("SPX", _T2), ("SPX", _T3)}
        conn.transaction.assert_called_once_with()
        statements = [call.args[0] for call in conn.fetch.await_args_list[1:]]
        assert len(statements) == 2
        for sql in statements:
            assert sql.startswith("INSERT INTO t (ticker, ts) VALUES (")
            assert sql.endswith(" ON CONFLICT (ticker, ts) DO NOTHING RETURNING ticker, ts")
        conn.execute.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_a_rejected_insert_raises_by_name_and_forgets_the_table_shape(self):
        """Not transient: one attempt, the error reaches the caller, and the next write
        reads the catalog again."""
        error = asyncpg.exceptions.NumericValueOutOfRangeError("value out of range")
        conn = _returning_conn(_NET_FLOW_CATALOG, error)
        pool = _mock_pool_with_conn(conn)

        with pytest.raises(asyncpg.exceptions.NumericValueOutOfRangeError) as raised:
            await _insert_returning(pool, [_tick(_T1)])

        assert raised.value is error
        assert pool.acquire.call_count == 1
        assert "ws_net_flow_per_ticker" not in db._TABLE_SHAPES

    @pytest.mark.asyncio
    async def test_a_bad_conflict_identifier_raises_before_any_call(self):
        pool = _mock_pool_with_conn(MagicMock())

        with pytest.raises(ValueError, match="Invalid SQL identifier"):
            await _insert_returning(pool, [_tick(_T1)], conflict_cols=["ts; drop"])

        pool.acquire.assert_not_called()
