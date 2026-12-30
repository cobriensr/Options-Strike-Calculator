"""Tests for the reader of the nightly stored-values check.

The connection is a MagicMock whose cursor answers each statement through a function of the
test's, as `test_outcome_check.py` does, so nothing reaches a database. Rows are what psycopg2
returns: plain ints and floats, and aware datetimes. All data is made up.

The SQL itself runs on PGlite in `api/__tests__/stored-values-sql-pglite.test.ts`, from the
fixture that the last test here keeps current.
"""

from __future__ import annotations

import json
import os
import re
import traceback
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, time
from math import inf
from pathlib import Path
from unittest.mock import MagicMock

import psycopg2
import psycopg2.errors
import pytest

import stored_values_figures as figures
from calendar_nyse import EASTERN
from stored_values_figures import (
    Column,
    ColumnFigures,
    ConnectionLost,
    GroupRows,
    NeonSource,
    OutOfTime,
    PairDay,
    TableTooSlow,
    load_columns,
    read_etf_ratio,
    read_pairs,
    read_session,
    readable,
    sample_windows,
    session_bounds,
)
from stored_values_tables import TABLES, Table

SESSION = date(2026, 12, 28)  # a Monday
FIXTURE = Path(__file__).parent / "fixtures" / "stored_values_sql.json"

DAILY = Table("made_up_daily", "daily", day="date")
FEED = Table(
    "made_up_feed",
    "feed",
    day="date",
    ts="ts",
    group=("symbol",),
    ignore={"noise": "made up"},
)
TRADES = Table("made_up_trades", "feed", ts="executed_at", group=("ticker",), sampled=True)

Answer = Callable[[str, "dict | None"], list]


def fake_conn(answer: Answer) -> MagicMock:
    """A psycopg2 connection whose cursor fetches `answer(sql, params)` for each statement."""
    conn = MagicMock()
    conn.closed = 0
    cursor = conn.cursor.return_value.__enter__.return_value

    def execute(sql: str, params: dict | None = None) -> None:
        cursor.fetchall.return_value = answer(sql, params)

    cursor.execute.side_effect = execute
    return conn


def executed(conn: MagicMock) -> list[tuple[str, dict | None]]:
    cursor = conn.cursor.return_value.__enter__.return_value
    return [
        (sent.args[0], sent.args[1] if len(sent.args) > 1 else None)
        for sent in cursor.execute.call_args_list
    ]


def number(
    present: int,
    zero: int = 0,
    negative: int = 0,
    low: float | None = None,
    high: float | None = None,
    total: float | None = None,
    absolute: float | None = None,
    zero_moments: int = 0,
) -> tuple:
    """The eight outputs of a number, boolean or array column."""
    return (present, zero, negative, low, high, total, absolute, zero_moments)


def group_row(
    label: str,
    rows: int,
    *columns: tuple,
    moments: int = 0,
    first: datetime | None = None,
    last: datetime | None = None,
    wrong: int = 0,
    outside: int = 0,
) -> tuple:
    """One result row: the label, the group's own figures, then each column's outputs."""
    values = [value for column in columns for value in column]
    return (label, rows, moments, first, last, wrong, outside, *values)


def value_columns(count: int) -> tuple[Column, ...]:
    return tuple(Column(f"c{index}", "number") for index in range(count))


# ---------------------------------------------------------------------------
# Pure parts
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("day", [date(2026, 12, 28), date(2026, 11, 2)])
def test_cash_session_bounds(day: date) -> None:
    """2026-11-02 is the Monday after the clocks go back: both days start at 05:00Z."""
    start, end = session_bounds(DAILY, day)

    assert start == datetime.combine(day, time(5), tzinfo=UTC)
    assert end == datetime(day.year, day.month, day.day + 1, 5, tzinfo=UTC)


@pytest.mark.parametrize(
    ("day", "start", "end"),
    [
        (date(2026, 11, 2), datetime(2026, 11, 1, 23), datetime(2026, 11, 2, 22)),
        (date(2026, 12, 28), datetime(2026, 12, 27, 23), datetime(2026, 12, 28, 22)),
        (date(2026, 12, 29), datetime(2026, 12, 28, 23), datetime(2026, 12, 29, 22)),
    ],
)
def test_cme_session_bounds(day: date, start: datetime, end: datetime) -> None:
    table = Table("made_up_futures", "feed", cut="cme", ts="ts")

    assert session_bounds(table, day) == (start.replace(tzinfo=UTC), end.replace(tzinfo=UTC))


@pytest.mark.parametrize(
    ("day", "cut", "moment", "minutes"),
    [
        (date(2026, 12, 28), "cash", datetime(2026, 12, 28, 14, 30), 570),
        (date(2026, 7, 6), "cash", datetime(2026, 7, 6, 13, 30), 570),
        # The clocks skip 02:00 to 03:00: 14:00Z is 10:00 on the wall, 9 elapsed hours in.
        (date(2026, 3, 8), "cash", datetime(2026, 3, 8, 14, 0), 600),
        # A futures session starts at 17:00 CT the day before.
        (date(2026, 12, 28), "cme", datetime(2026, 12, 27, 23, 5), 5),
    ],
)
def test_minutes_use_the_wall_clock(day: date, cut: str, moment: datetime, minutes: int) -> None:
    table = Table("made_up_minutes", "feed", cut=cut, ts="ts")
    at = moment.replace(tzinfo=UTC)
    conn = fake_conn(lambda *_: [group_row("", 1, moments=1, first=at, last=at)])

    got = read_session(conn, table, (), day, stop_at=inf)

    assert got.groups[""] == GroupRows(rows=1, moments=1, first_min=minutes, last_min=minutes)


@pytest.mark.parametrize(
    ("day", "starts"),
    [
        (date(2026, 12, 28), ["09:45", "11:30", "14:00", "15:50"]),
        # Christmas Eve closes at 13:00 ET: the third window starts after it and is dropped.
        (date(2026, 12, 24), ["09:45", "11:30", "12:50"]),
    ],
)
def test_sample_windows_drop_the_third_on_an_early_close(day: date, starts: list[str]) -> None:
    windows = sample_windows(day)

    assert [start.astimezone(EASTERN).strftime("%H:%M") for start, _ in windows] == starts
    assert [(end - start).total_seconds() for start, end in windows] == [60] * len(starts)
    assert {start.astimezone(EASTERN).date() for start, _ in windows} == {day}


def test_readable_follows_keeps() -> None:
    """`ws_option_trades` keeps three calendar days, gone at 04:00Z."""
    table = TABLES["ws_option_trades"]
    now = datetime(2026, 12, 29, 7, 15, tzinfo=UTC)

    assert readable(table, date(2026, 12, 28), now)
    assert not readable(table, date(2026, 12, 24), now)


def test_readable_ends_at_the_cleanup() -> None:
    table = TABLES["ws_gex_strike_expiry"]  # one weekday, gone at 12:00Z

    assert readable(table, SESSION, datetime(2026, 12, 29, 11, 59, tzinfo=UTC))
    assert not readable(table, SESSION, datetime(2026, 12, 29, 12, 0, tzinfo=UTC))


def test_readable_counts_weekdays() -> None:
    table = TABLES["gexbot_snapshots"]  # two weekdays, gone at 12:15Z
    friday = date(2026, 12, 18)

    assert readable(table, friday, datetime(2026, 12, 21, 12, 15, tzinfo=UTC))
    assert not readable(table, friday, datetime(2026, 12, 22, 12, 15, tzinfo=UTC))


def test_a_table_that_keeps_everything_is_always_readable() -> None:
    assert readable(DAILY, date(2000, 1, 3), datetime(2026, 12, 29, tzinfo=UTC))


@pytest.mark.parametrize(
    ("window", "rows", "outside"),
    [
        (("17:00", "15:59"), ["17:00", "23:30", "15:59", "16:30"], [False, False, False, True]),
        (("08:30", "15:00"), ["08:29", "08:30", "15:00", "15:01"], [True, False, False, True]),
    ],
)
def test_a_window_can_cross_midnight(
    window: tuple[str, str], rows: list[str], outside: list[bool]
) -> None:
    """The condition the SQL holds, run on each row's CT wall-clock minute."""
    condition, params = figures._outside_condition("m", window)
    python = (condition % params).replace(" AND ", " and ").replace(" OR ", " or ")

    minutes = [int(clock[:2]) * 60 + int(clock[3:]) for clock in rows]

    assert [eval(python, {"m": minute}) for minute in minutes] == outside


def test_column_kinds() -> None:
    types = [
        ("numeric", "numeric"),
        ("boolean", "bool"),
        ("ARRAY", "_float4"),
        ("text", "text"),
        ("ARRAY", "_text"),
        ("USER-DEFINED", "vector"),
        ("smallint", "int2"),
        ("integer", "int4"),
        ("bigint", "int8"),
        ("real", "float4"),
        ("double precision", "float8"),
        ("ARRAY", "_int4"),
        ("ARRAY", "_numeric"),
        ("timestamp with time zone", "timestamptz"),
    ]
    rows = [("made_up", f"c{index}", *kind) for index, kind in enumerate(types)]
    conn = fake_conn(lambda *_: [*rows, ("made_up_two", "c", "text", "text")])

    got = load_columns(conn)

    assert [column.kind for column in got["made_up"]] == [
        "number",
        "boolean",
        "array",
        "other",
        "other",
        "other",
        "number",
        "number",
        "number",
        "number",
        "number",
        "array",
        "array",
        "other",
    ]
    assert got["made_up_two"] == (Column("c", "other"),)


@pytest.mark.parametrize("name", ['x"; DROP', "Ünïcode", "", "a b", "1a", "a%b"])
def test_ident_refuses_anything_but_a_plain_name(name: str) -> None:
    with pytest.raises(ValueError, match="plain"):
        figures._ident(name)


def test_a_column_name_that_is_not_plain_is_never_sent() -> None:
    conn = fake_conn(lambda *_: [])

    with pytest.raises(ValueError, match="plain"):
        read_session(conn, DAILY, (Column('x"; DROP', "number"),), SESSION, stop_at=inf)

    assert executed(conn) == []


@pytest.mark.parametrize(
    ("table", "condition"),
    [
        (Table("t", "daily", day="date"), '"date" = %(session)s'),
        (Table("t", "daily", day="date", ts="ts"), '"date" = %(session)s'),
        (Table("t", "daily", cut="cme", day="trade_date"), '"trade_date" = %(session)s'),
        (Table("t", "daily", cut="cme", day="trade_date", ts="ts"), '"ts" >= %(start)s'),
        (Table("t", "daily", ts="ts"), '"ts" >= %(start)s'),
    ],
)
def test_the_session_is_cut_by_day_or_by_time(table: Table, condition: str) -> None:
    conn = fake_conn(lambda *_: [])

    read_session(conn, table, (), SESSION, stop_at=inf)

    [(sql, _)] = executed(conn)
    assert condition in sql


# ---------------------------------------------------------------------------
# The reader
# ---------------------------------------------------------------------------


def test_187_columns_make_two_queries_with_the_same_groups() -> None:
    def answer(sql: str, params: dict | None) -> list:
        width = len(re.findall(r" AS v\d+\b", sql))
        columns = [number(3)] * width
        return [group_row("A", 3, *columns), group_row("B", 3, *columns)]

    conn = fake_conn(answer)

    got = read_session(conn, DAILY, value_columns(187), SESSION, stop_at=inf)

    assert len(executed(conn)) == 2
    assert list(got.groups) == ["A", "B"]
    assert got.groups["A"].rows == 3  # not counted once per query
    assert len(got.columns) == 2 * 187
    assert got.columns["B", "c186"] == ColumnFigures(rows=3, empty=0)


def test_an_empty_session_returns_empty_mappings() -> None:
    conn = fake_conn(lambda *_: [])

    got = read_session(conn, DAILY, value_columns(2), SESSION, stop_at=inf)

    assert got.session == SESSION
    assert dict(got.groups) == {}
    assert dict(got.columns) == {}
    assert got.empty_windows == 0


def test_a_wholly_nan_column_comes_back_empty() -> None:
    conn = fake_conn(lambda *_: [group_row("", 390, number(0))])

    got = read_session(conn, DAILY, value_columns(1), SESSION, stop_at=inf)

    assert got.columns["", "c0"] == ColumnFigures(rows=390, empty=390, low=None)


def test_only_limits_the_columns() -> None:
    conn = fake_conn(lambda *_: [group_row("", 5, number(5))])

    got = read_session(conn, DAILY, value_columns(3), SESSION, stop_at=inf, only={"c1"})

    assert list(got.columns) == [("", "c1")]
    [(sql, _)] = executed(conn)
    assert '"c1"' in sql
    assert '"c0"' not in sql and '"c2"' not in sql


def test_only_that_names_no_column_still_reads_the_groups() -> None:
    conn = fake_conn(lambda *_: [group_row("", 5)])

    got = read_session(conn, DAILY, value_columns(2), SESSION, stop_at=inf, only=set())

    assert got.groups[""].rows == 5
    assert dict(got.columns) == {}


def test_id_and_ignored_columns_are_left_out() -> None:
    columns = (Column("id", "number"), Column("noise", "number"), Column("symbol", "other"))
    conn = fake_conn(lambda *_: [group_row("ES", 4, (3,))])

    got = read_session(conn, FEED, columns, SESSION, stop_at=inf)

    [(sql, _)] = executed(conn)
    assert '"id"' not in sql and '"noise"' not in sql
    # A column that is neither a number, a boolean nor an array gets `empty` alone.
    assert dict(got.columns) == {("ES", "symbol"): ColumnFigures(rows=4, empty=1)}


def test_the_boolean_columns_the_read_covered_are_named() -> None:
    """The judge treats a boolean apart, and the figures alone don't say which columns are."""
    table = Table("made_up_flags", "daily", day="date", ignore={"retired": "made up"})
    columns = (
        Column("flag", "boolean"),
        Column("left_out", "boolean"),
        Column("retired", "boolean"),
        Column("value", "number"),
    )
    conn = fake_conn(lambda *_: [])

    got = read_session(
        conn, table, columns, SESSION, stop_at=inf, only={"flag", "retired", "value"}
    )

    assert got.booleans == frozenset({"flag"})


def test_the_figures_of_a_column_are_read_and_the_sums_rounded() -> None:
    row = group_row(
        "",
        10,
        number(8, 2, 3, -4.5, 6.0, 1234.56789012345, 2469.13578024, 1),
        moments=4,
        wrong=1,
        outside=2,
    )
    conn = fake_conn(lambda *_: [row])

    got = read_session(conn, DAILY, value_columns(1), SESSION, stop_at=inf)

    assert got.groups[""] == GroupRows(rows=10, moments=4, wrong_day=1, outside=2)
    assert got.columns["", "c0"] == ColumnFigures(
        rows=10,
        empty=2,
        zero=2,
        negative=3,
        low=-4.5,
        high=6.0,
        total=1234.56789,
        size=308.641973,  # 2469.13578024 / 8, to 9 significant digits
        moments=4,
        zero_moments=1,
    )


def test_the_sample_windows_are_added_up() -> None:
    windows = sample_windows(SESSION)
    noon = datetime(2026, 12, 28, 16, 30, 20, tzinfo=UTC)  # 11:30 ET
    morning = datetime(2026, 12, 28, 14, 45, 10, tzinfo=UTC)  # 09:45 ET
    rows = {
        windows[0][0]: [
            group_row(
                "SPY",
                2,
                number(2, 1, 1, -0.25, 0.5, 0.1, 0.1),
                moments=2,
                first=morning,
                last=morning,
            )
        ],
        windows[1][0]: [
            group_row(
                "SPY", 1, number(1, 0, 0, 0.1, 0.1, 0.2, 0.2), moments=1, first=noon, last=noon
            )
        ],
        windows[2][0]: [],
        windows[3][0]: [group_row("QQQ", 1, number(0), moments=1)],
    }
    conn = fake_conn(lambda sql, params: rows[params["start"]])

    got = read_session(conn, TRADES, (Column("delta", "number"),), SESSION, stop_at=inf)

    assert [params["end"] for _, params in executed(conn)] == [end for _, end in windows]
    assert got.empty_windows == 1
    assert got.groups["SPY"] == GroupRows(rows=3, moments=3, first_min=585, last_min=690)
    assert got.columns["SPY", "delta"] == ColumnFigures(
        rows=3,
        empty=0,
        zero=1,
        negative=1,
        low=-0.25,
        high=0.5,
        total=0.3,  # 0.1 + 0.2 is 0.30000000000000004 before the rounding
        size=0.1,
        moments=3,
    )
    assert got.columns["QQQ", "delta"] == ColumnFigures(rows=1, empty=1, moments=1)


def test_the_ticker_walk_is_followed_by_one_query_per_ticker() -> None:
    table = Table("made_up_ticker", "feed", ts="ts", group=("ticker",), by_ticker="ticker")

    def answer(sql: str, params: dict | None) -> list:
        if sql.startswith("WITH RECURSIVE"):
            return [("$TICK",), ("BRK.B",)]
        return [group_row(params["ticker"], 1, number(1))]

    conn = fake_conn(answer)

    got = read_session(conn, table, value_columns(1), SESSION, stop_at=inf)

    assert [params.get("ticker") for _, params in executed(conn)] == [None, "$TICK", "BRK.B"]
    assert list(got.groups) == ["$TICK", "BRK.B"]


def test_both_lookups_of_the_walk_apply_the_tables_where() -> None:
    table = Table("made_up_ticker", "feed", ts="ts", by_ticker="ticker", where="ticker <> 'AAA'")
    conn = fake_conn(lambda *_: [])

    read_session(conn, table, (), SESSION, stop_at=inf)

    [(walk, _)] = executed(conn)
    assert walk.count("(ticker <> 'AAA')") == 2


def test_a_sampled_table_is_read_by_its_windows_though_it_has_a_day() -> None:
    table = Table("made_up_trades", "feed", day="date", ts="executed_at", sampled=True)
    conn = fake_conn(lambda *_: [])

    read_session(conn, table, (), SESSION, stop_at=inf)

    statements = executed(conn)
    assert [params.get("start") for _, params in statements] == [
        start for start, _ in sample_windows(SESSION)
    ]
    assert not any('"date" =' in sql for sql, _ in statements)


def test_an_array_column_gets_its_own_query() -> None:
    table = Table("made_up_array", "feed", ts="snapshot_ts", group=("ticker",))
    columns = (Column("ticker", "other"), Column("gamma", "array"))

    def answer(sql: str, params: dict | None) -> list:
        if "unnest" in sql:
            return [
                group_row("SPX", 7, number(5, 4, 0, 0.0, 1.0, 1.0, 1.0, 1), moments=3),
                # Only empty and NULL arrays: each one comes back as one empty item.
                group_row("QQQ", 2, number(0), moments=1),
            ]
        return [group_row("SPX", 4, (4,), moments=3), group_row("QQQ", 2, (2,), moments=1)]

    conn = fake_conn(answer)

    got = read_session(conn, table, columns, SESSION, stop_at=inf)

    main, array = [sql for sql, _ in executed(conn)]
    assert "unnest" not in main and '"gamma"' not in main
    # A plain join would drop an empty or NULL array, and it would be counted nowhere.
    assert 'LEFT JOIN LATERAL unnest("gamma") AS u(item) ON true' in array
    assert got.columns["SPX", "gamma"] == ColumnFigures(
        rows=7,
        empty=2,
        zero=4,
        low=0.0,
        high=1.0,
        total=1.0,
        size=0.2,
        moments=3,
        zero_moments=1,
    )
    assert got.columns["QQQ", "gamma"] == ColumnFigures(rows=2, empty=2, moments=1)
    assert got.columns["QQQ", "ticker"] == ColumnFigures(rows=2, empty=0, moments=1)


def test_the_clock_past_stop_at_raises_before_the_next_execute(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [0.0]
    monkeypatch.setattr(figures, "monotonic", lambda: now[0])

    def answer(sql: str, params: dict | None) -> list:
        now[0] = 100.0
        return []

    conn = fake_conn(answer)

    with pytest.raises(OutOfTime):
        read_session(conn, DAILY, value_columns(150), SESSION, stop_at=100.0)

    assert len(executed(conn)) == 1  # the second chunk was never sent


def test_no_ticker_walk_starts_past_stop_at(monkeypatch: pytest.MonkeyPatch) -> None:
    table = Table("made_up_ticker", "feed", ts="ts", by_ticker="ticker")
    monkeypatch.setattr(figures, "monotonic", lambda: 500.0)
    conn = fake_conn(lambda *_: [])

    with pytest.raises(OutOfTime):
        read_session(conn, table, (), SESSION, stop_at=500.0)

    assert executed(conn) == []


def test_a_ticker_walk_that_passes_the_table_limit_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    table = Table("made_up_ticker", "feed", ts="ts", group=("ticker",), by_ticker="ticker")
    now = [1000.0]  # the limit is measured from the start of the read
    monkeypatch.setattr(figures, "monotonic", lambda: now[0])

    def answer(sql: str, params: dict | None) -> list:
        now[0] += figures.TABLE_LIMIT_SECONDS / 2
        if sql.startswith("WITH RECURSIVE"):
            return [("A",), ("B",), ("C",)]
        return []

    conn = fake_conn(answer)

    with pytest.raises(TableTooSlow):
        read_session(conn, table, (), SESSION, stop_at=inf)

    assert len(executed(conn)) == 2  # the walk and one ticker: the limit is reached then


def test_a_database_error_on_an_open_connection_propagates_unchanged() -> None:
    failure = psycopg2.errors.UndefinedColumn("made up")

    def answer(sql: str, params: dict | None) -> list:
        raise failure

    with pytest.raises(psycopg2.errors.UndefinedColumn) as raised:
        read_session(fake_conn(answer), DAILY, value_columns(1), SESSION, stop_at=inf)

    assert raised.value is failure


def test_the_etf_ratio_is_read_per_index() -> None:
    conn = fake_conn(lambda *_: [("NDX", 380, 41), ("SPX", 390, 200)])

    assert read_etf_ratio(conn, SESSION) == {"NDX": (380, 41), "SPX": (390, 200)}

    [(_, params)] = executed(conn)
    assert params == {"session": SESSION}


def test_the_pairs_are_read_into_three_sets() -> None:
    rows = [
        ("traded", "SPY"),
        ("traded", "QQQ"),
        ("lottery", "SPY"),
        ("silent_boom", "QQQ"),
        ("traded", None),
    ]
    conn = fake_conn(lambda *_: rows)

    assert read_pairs(conn, SESSION) == PairDay(
        session=SESSION,
        traded=frozenset({"SPY", "QQQ"}),
        lottery=frozenset({"SPY"}),
        silent_boom=frozenset({"QQQ"}),
    )

    [(_, params)] = executed(conn)
    assert params["session"] == SESSION
    assert [params[f"start_{i}"] for i in range(4)] == [s for s, _ in sample_windows(SESSION)]
    assert [params[f"end_{i}"] for i in range(4)] == [e for _, e in sample_windows(SESSION)]


# ---------------------------------------------------------------------------
# NeonSource
# ---------------------------------------------------------------------------


class FakeNeon:
    """A `connect` that hands out the given connections in turn and notes each close."""

    def __init__(self, *connections: MagicMock) -> None:
        self.waiting = list(connections)
        self.opened: list[MagicMock] = []
        self.closed: list[MagicMock] = []

    @contextmanager
    def connect(self) -> Iterator[MagicMock]:
        conn = self.waiting.pop(0)
        self.opened.append(conn)
        try:
            yield conn
        finally:
            self.closed.append(conn)


def small_tables(count: int) -> list[Table]:
    return [Table(f"made_up_t{i}", "daily", day="date") for i in range(1, count + 1)]


def droppable_conn(drop_on: str | None = None) -> MagicMock:
    """Answers the column list and each made-up table; drops when a statement names `drop_on`."""
    conn = fake_conn(lambda *_: [])

    def answer(sql: str, params: dict | None) -> list:
        if "information_schema" in sql:
            return [(t.name, "value", "numeric", "numeric") for t in small_tables(4)]
        if drop_on is not None and f'"{drop_on}"' in sql:
            conn.closed = 2
            raise psycopg2.OperationalError('could not translate host name "secret.neon.tech"')
        return [group_row("", 1, number(1, low=1.0, high=1.0, total=1.0, absolute=1.0))]

    cursor = conn.cursor.return_value.__enter__.return_value

    def execute(sql: str, params: dict | None = None) -> None:
        cursor.fetchall.return_value = answer(sql, params)

    cursor.execute.side_effect = execute
    return conn


def test_a_dropped_connection_is_opened_again_once_and_the_session_read_again() -> None:
    first, second = droppable_conn(drop_on="made_up_t3"), droppable_conn()
    neon = FakeNeon(first, second)
    source = NeonSource(neon.connect, stop_at=inf)

    read = [source.session(table, SESSION) for table in small_tables(3)]

    assert neon.opened == [first, second]
    assert neon.closed == [first]
    assert read[2].groups[""].rows == 1
    assert read[2].columns["", "value"].total == 1.0
    assert any("made_up_t3" in sql for sql, _ in executed(second))


def test_a_second_drop_raises_connection_lost() -> None:
    first = droppable_conn(drop_on="made_up_t3")
    second = droppable_conn(drop_on="made_up_t4")
    third = droppable_conn()  # it would answer: nothing may ask for it
    neon = FakeNeon(first, second, third)
    source = NeonSource(neon.connect, stop_at=inf)
    tables = small_tables(4)
    for table in tables[:3]:
        source.session(table, SESSION)

    with pytest.raises(ConnectionLost) as raised:
        source.session(tables[3], SESSION)

    assert neon.opened == [first, second]
    assert neon.closed == [first, second]
    assert "neon.tech" not in "".join(traceback.format_exception(raised.value))


def test_a_reconnect_that_fails_raises_connection_lost() -> None:
    first = droppable_conn(drop_on="made_up_t1")
    neon = FakeNeon(first)
    attempts = []

    def connect():
        attempts.append(1)
        if len(attempts) > 1:
            raise psycopg2.OperationalError('could not translate host name "secret.neon.tech"')
        return neon.connect()

    source = NeonSource(connect, stop_at=inf)

    with pytest.raises(ConnectionLost) as raised:
        source.session(small_tables(1)[0], SESSION)

    assert len(attempts) == 2
    assert "neon.tech" not in "".join(traceback.format_exception(raised.value))


def test_a_first_connect_that_fails_propagates_unchanged() -> None:
    failure = psycopg2.OperationalError("made up")

    def connect():
        raise failure

    with pytest.raises(psycopg2.OperationalError) as raised:
        NeonSource(connect, stop_at=inf).columns()

    assert raised.value is failure


@pytest.mark.parametrize("failed", [psycopg2.errors.UndefinedTable, psycopg2.errors.QueryCanceled])
def test_an_error_on_an_open_connection_is_not_a_drop(failed: type[Exception]) -> None:
    """A statement timeout is an `OperationalError`, as a drop is, but the connection stays
    open."""
    failure = failed("made up")

    def answer(sql: str, params: dict | None) -> list:
        raise failure

    neon = FakeNeon(fake_conn(answer))
    source = NeonSource(neon.connect, stop_at=inf)

    with pytest.raises(failed) as raised:
        source.etf_ratio(SESSION)

    assert raised.value is failure
    assert len(neon.opened) == 1


def test_neon_source_reads_over_one_connection_and_keeps_the_column_list() -> None:
    def answer(sql: str, params: dict | None) -> list:
        if "information_schema" in sql:
            return [("made_up_daily", "value", "numeric", "numeric")]
        if "underlying_symbol" in sql:
            return [("lottery", "SPY")]
        if "round(" in sql:
            return [("SPX", 390, 1)]
        return [group_row("", 2, number(2))]

    conn = fake_conn(answer)
    neon = FakeNeon(conn)
    source = NeonSource(neon.connect, stop_at=inf)

    assert source.columns() == {"made_up_daily": (Column("value", "number"),)}
    assert source.session(DAILY, SESSION).columns["", "value"].rows == 2
    assert source.session(DAILY, SESSION, only=set()).columns == {}
    assert source.etf_ratio(SESSION) == {"SPX": (390, 1)}
    assert source.pairs(SESSION).lottery == frozenset({"SPY"})

    assert neon.opened == [conn]
    assert sum("information_schema" in sql for sql, _ in executed(conn)) == 1
    assert neon.closed == []
    source.close()
    source.close()  # a second close is nothing
    assert neon.closed == [conn]


def test_has_is_readable_at_the_moment_it_is_asked() -> None:
    source = NeonSource(FakeNeon().connect, stop_at=inf)

    assert not source.has(TABLES["ws_option_trades"], date(2000, 1, 3))
    assert source.has(TABLES["ws_option_trades"], datetime.now(UTC).date())


READS: dict[str, Callable[[NeonSource], object]] = {
    "columns": lambda source: source.columns(),
    "session": lambda source: source.session(DAILY, SESSION),
    "etf_ratio": lambda source: source.etf_ratio(SESSION),
    "pairs": lambda source: source.pairs(SESSION),
}


@pytest.mark.parametrize("read", READS.values(), ids=list(READS))
def test_no_read_starts_past_stop_at(
    monkeypatch: pytest.MonkeyPatch, read: Callable[[NeonSource], object]
) -> None:
    monkeypatch.setattr(figures, "monotonic", lambda: 500.0)
    neon = FakeNeon(fake_conn(lambda *_: []))
    source = NeonSource(neon.connect, stop_at=500.0)

    with pytest.raises(OutOfTime):
        read(source)

    assert neon.opened == []


@pytest.mark.parametrize("read", READS.values(), ids=list(READS))
def test_a_connect_that_runs_past_stop_at_sends_nothing(
    monkeypatch: pytest.MonkeyPatch, read: Callable[[NeonSource], object]
) -> None:
    now = [0.0]
    monkeypatch.setattr(figures, "monotonic", lambda: now[0])
    conn = fake_conn(lambda *_: [])
    neon = FakeNeon(conn)

    def connect():
        now[0] = 600.0  # a connect with retries can take about two minutes
        return neon.connect()

    source = NeonSource(connect, stop_at=500.0)

    with pytest.raises(OutOfTime):
        read(source)

    assert neon.opened == [conn]
    assert executed(conn) == []


# ---------------------------------------------------------------------------
# The SQL fixture
# ---------------------------------------------------------------------------

# One made-up table for each shape of statement. The pglite test creates tables with these
# names and columns, and checks hand-worked figures against them.
NIGHT = Table(
    "made_up_night",
    "feed",
    cut="cme",
    day="trade_date",
    ts="ts",
    checks_day=True,
    group=("symbol",),
    window=("18:00", "15:30"),  # crosses midnight
    where="symbol NOT LIKE 'Z%'",
    ignore={"noise": "made up"},
)
PLAIN = Table("made_up_plain", "daily", day="date")  # no group, no ts
TICKER = Table(
    "made_up_ticker",
    "feed",
    ts="ts",
    group=("ticker",),
    by_ticker="ticker",
    where="ticker NOT IN ('!SKIP', 'AAA')",
)
ARRAY = Table("made_up_array", "feed", ts="snapshot_ts", group=("ticker",))
# The same table walked, so the array statement is also run with a `where` and a ticker.
WALKED_ARRAY = Table(
    "made_up_array",
    "feed",
    ts="snapshot_ts",
    group=("ticker",),
    by_ticker="ticker",
    where="ticker <> 'QQQ'",
)


def columns_of(**kinds: str) -> tuple[Column, ...]:
    return tuple(Column(name, kind) for name, kind in kinds.items())


CASES = (
    (
        "night",
        NIGHT,
        columns_of(
            id="number",
            symbol="other",
            trade_date="other",
            ts="other",
            price="number",
            noise="number",
        ),
        date(2026, 12, 29),
    ),
    (
        "plain",
        PLAIN,
        columns_of(id="number", date="other", value="number", flag="boolean", zeros="number"),
        SESSION,
    ),
    ("ticker", TICKER, columns_of(ticker="other", ts="other", value="number"), SESSION),
    ("sampled", TRADES, columns_of(ticker="other", executed_at="other", delta="number"), SESSION),
    ("array", ARRAY, columns_of(ticker="other", snapshot_ts="other", gamma="array"), SESSION),
    (
        "array_walked",
        WALKED_ARRAY,
        columns_of(ticker="other", snapshot_ts="other", gamma="array"),
        SESSION,
    ),
)


def as_json(statements: list[tuple[str, dict | None]]) -> list[dict]:
    """Statements as the fixture holds them: dates and timestamps as ISO text."""
    return [
        {
            "sql": sql,
            "params": None
            if params is None
            else {
                name: value.isoformat() if isinstance(value, date) else value
                for name, value in params.items()
            },
        }
        for sql, params in statements
    ]


def built_statements() -> dict[str, list[dict]]:
    """Every statement the reader sends for the made-up cases, taken from the reader itself."""

    def answer(sql: str, params: dict | None) -> list:
        if not sql.startswith("WITH RECURSIVE"):
            return []
        # The tickers each walked made-up table holds.
        walked = ("SPX", "SPY") if '"made_up_array"' in sql else ("$TICK", "BRK.B")
        return [(ticker,) for ticker in walked]

    built = {}
    for name, table, columns, session in CASES:
        conn = fake_conn(answer)
        read_session(conn, table, columns, session, stop_at=inf)
        built[name] = as_json(executed(conn))
    for name, read in (
        ("columns", load_columns),
        ("etf_ratio", lambda conn: read_etf_ratio(conn, SESSION)),
        ("pairs", lambda conn: read_pairs(conn, SESSION)),
    ):
        conn = fake_conn(answer)
        read(conn)
        built[name] = as_json(executed(conn))
    return built


def test_the_sql_fixture_is_current() -> None:
    """A changed statement fails here until the fixture is rewritten and the pglite test run:
    UPDATE_SQL_FIXTURE=1 rewrites it."""
    built = built_statements()

    if os.environ.get("UPDATE_SQL_FIXTURE") == "1":
        FIXTURE.parent.mkdir(exist_ok=True)
        FIXTURE.write_text(json.dumps(built, indent=2) + "\n", encoding="utf-8", newline="\n")

    assert json.loads(FIXTURE.read_text(encoding="utf-8")) == built
