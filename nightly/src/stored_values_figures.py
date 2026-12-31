"""Reading one session for the nightly stored-values check.

For one table and one session, SQL reduces every column to a few figures: rows, empty
values, zeros, negatives, the range, the sum, the average size and the moments. A later
module judges them against the table's own past. `NeonSource` reads them over one
connection; `Source` is what the run layer reads from.

Table and column names reach SQL only from `TABLES` or `information_schema`, through
`_ident`. The only SQL text from outside this module is the fixed `group` and `where` of
`TABLES`. Everything else is a query parameter. A `%` in that text is doubled, because
psycopg2 reads `%` in a statement.

Nothing here logs, and no message of its own holds an exception's text or a stored value:
a psycopg2 message can carry the Neon host.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections import defaultdict
from collections.abc import Callable, Container, Iterable, Mapping, Sequence
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from time import monotonic
from typing import TYPE_CHECKING, Literal, NamedTuple, Protocol
from zoneinfo import ZoneInfo

from calendar_nyse import CASH_CLOSE_MIN_ET, CASH_OPEN_MIN_ET, EARLY_CLOSE_DATES, EASTERN
from stored_values_tables import TABLES, Table

if TYPE_CHECKING:
    from psycopg2.extensions import connection

STATEMENT_TIMEOUT_MS = 60_000
TABLE_LIMIT_SECONDS = 120  # one table's session
COLUMNS_PER_QUERY = 100  # training_features has 212, 207 read; Postgres allows 1,664 outputs

CENTRAL = ZoneInfo("America/Chicago")


@dataclass(frozen=True)
class Column:
    name: str
    kind: Literal["number", "boolean", "array", "other"]


@dataclass(frozen=True)
class GroupRows:
    """A group's rows. The minutes are wall-clock minutes after the session's start."""

    rows: int
    moments: int = 0  # distinct row times
    first_min: int | None = None
    last_min: int | None = None
    wrong_day: int = 0
    outside: int = 0  # rows outside the table's window


@dataclass(frozen=True)
class ColumnFigures:
    """One column in one group. An array column's rows are its items, and an empty or NULL
    array is one empty item."""

    rows: int
    empty: int  # NULL, NaN or infinite
    zero: int = 0
    negative: int = 0
    low: float | None = None
    high: float | None = None
    total: float | None = None
    size: float | None = None  # average of abs(x)
    moments: int = 0
    zero_moments: int = 0  # moments where every row is zero


@dataclass(frozen=True)
class SessionFigures:
    session: date
    groups: Mapping[str, GroupRows]  # label -> rows; "" when the table has no group
    columns: Mapping[tuple[str, str], ColumnFigures]  # (label, column)
    empty_windows: int = 0  # sampled tables only
    booleans: frozenset[str] = frozenset()  # the columns read that are true or false


@dataclass(frozen=True)
class PairDay:
    session: date
    traded: frozenset[str]
    lottery: frozenset[str]
    silent_boom: frozenset[str]


class OutOfTime(Exception):  # noqa: N818 - name fixed by the task interface
    """`stop_at` passed; the table is left for next time."""


class ConnectionLost(Exception):  # noqa: N818 - name fixed by the task interface
    """Neon dropped the connection twice; the table is left for next time."""


class TableTooSlow(Exception):  # noqa: N818 - name fixed by the task interface
    """`TABLE_LIMIT_SECONDS` passed; the table is not checked."""


# ---------------------------------------------------------------------------
# The column list
# ---------------------------------------------------------------------------

_COLUMNS_SQL = """SELECT c.table_name, c.column_name, c.data_type, c.udt_name
FROM information_schema.columns AS c
JOIN information_schema.tables AS t
  ON t.table_schema = c.table_schema AND t.table_name = c.table_name
WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
ORDER BY c.table_name, c.ordinal_position"""

_NUMBER_TYPES = frozenset({"smallint", "integer", "bigint", "numeric", "real", "double precision"})
_NUMBER_ARRAYS = frozenset({"_int2", "_int4", "_int8", "_float4", "_float8", "_numeric"})


def _kind(data_type: str, udt_name: str) -> Literal["number", "boolean", "array", "other"]:
    if data_type in _NUMBER_TYPES:
        return "number"
    if data_type == "boolean":
        return "boolean"
    if data_type == "ARRAY" and udt_name in _NUMBER_ARRAYS:
        return "array"
    return "other"


def load_columns(conn: connection) -> dict[str, tuple[Column, ...]]:
    """Every base table of the public schema (no views) and its columns, in table order."""
    columns: defaultdict[str, list[Column]] = defaultdict(list)
    for table, name, data_type, udt_name in _fetch(conn, _COLUMNS_SQL):
        columns[table].append(Column(name, _kind(data_type, udt_name)))
    return {table: tuple(found) for table, found in columns.items()}


# ---------------------------------------------------------------------------
# A session's bounds, its sample windows and how long it stays
# ---------------------------------------------------------------------------


def session_bounds(table: Table, session: date) -> tuple[datetime, datetime]:
    """The session's start (included) and end (excluded), by the table's cut: the ET day for
    `cash`, and 17:00 CT the day before to 16:00 CT for `cme`."""
    if table.cut == "cme":
        start = datetime.combine(session - timedelta(days=1), time(17), CENTRAL)
        return start, datetime.combine(session, time(16), CENTRAL)
    start = datetime.combine(session, time(), EASTERN)
    return start, datetime.combine(session + timedelta(days=1), time(), EASTERN)


def sample_windows(session: date) -> list[tuple[datetime, datetime]]:
    """One-minute windows 15 min, 2 h and 4 h 30 min after the open and 10 min before the
    close. One that starts at or after the close (an early close) is dropped."""
    early = EARLY_CLOSE_DATES.get(session.isoformat())
    close = CASH_CLOSE_MIN_ET if early is None else early * 60
    midnight = datetime.combine(session, time(), EASTERN)
    starts = (CASH_OPEN_MIN_ET + 15, CASH_OPEN_MIN_ET + 120, CASH_OPEN_MIN_ET + 270, close - 10)
    return [
        (midnight + timedelta(minutes=start), midnight + timedelta(minutes=start + 1))
        for start in starts
        if start < close
    ]


def readable(table: Table, session: date, now: datetime) -> bool:
    """Whether the session's rows are still there: false from the moment `keeps` names, the
    Nth calendar day or the Nth weekday (holidays included, as the cleanup crons run) after
    the session. `now` is aware."""
    if table.keeps is None:
        return True
    count, unit, clock = table.keeps
    gone = session
    if unit == "days":
        gone += timedelta(days=count)
    else:
        left = count
        while left:
            gone += timedelta(days=1)
            left -= gone.weekday() < 5
    hour, minute = (int(part) for part in clock.split(":"))
    return now < datetime(gone.year, gone.month, gone.day, hour, minute, tzinfo=UTC)


# ---------------------------------------------------------------------------
# The statements
# ---------------------------------------------------------------------------

_PLAIN_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _ident(name: str) -> str:
    """`name` quoted. Anything but a plain name is refused."""
    if _PLAIN_NAME.fullmatch(name) is None:
        raise ValueError("not a plain SQL identifier")
    return f'"{name}"'


def _literal(sql: str) -> str:
    """Fixed SQL text from `TABLES`, safe inside a statement that psycopg2 fills in."""
    return sql.replace("%", "%%")


def _where(table: Table, *conditions: str) -> str:
    """The WHERE clause for `conditions`, with the table's own `where` in every statement."""
    if table.where:
        conditions = (*conditions, f"({_literal(table.where)})")
    return f" WHERE {' AND '.join(conditions)}" if conditions else ""


def _value(column: Column) -> str:
    """The column as the figures read it: NULL when empty, NaN and the infinities included."""
    ref = "u.item" if column.kind == "array" else _ident(column.name)
    if column.kind == "other":
        return f"CASE WHEN {ref} IS NOT NULL THEN 1 END"
    if column.kind == "boolean":
        ref = f"{ref}::int"
    return f"NULLIF(NULLIF(NULLIF({ref}::float8, 'NaN'), 'Infinity'), '-Infinity')"


def _clock_minutes(clock: str) -> int:
    return int(clock[:2]) * 60 + int(clock[3:])


def _outside_condition(minute: str, window: tuple[str, str]) -> tuple[str, dict[str, int]]:
    """Whether the CT wall-clock minute `minute` is outside `window`, whose first and last
    minute are both inside. A window whose end is before its start crosses midnight."""
    first, last = (_clock_minutes(clock) for clock in window)
    joiner = "AND" if last < first else "OR"
    condition = f"{minute} < %(window_first)s {joiner} {minute} > %(window_last)s"
    return condition, {"window_first": first, "window_last": last}


def _walk_sql(table: Table) -> tuple[str, dict[str, object]]:
    """The `by_ticker` values, found through the index one short lookup each."""
    column, name = _ident(table.by_ticker), _ident(table.name)
    lookup = f"SELECT {column} FROM {name}"
    after = _where(table, f"{column} > k.v")
    sql = (
        "WITH RECURSIVE k(v) AS (\n"
        f"  ({lookup}{_where(table)} ORDER BY {column} LIMIT 1)\n"
        "  UNION ALL\n"
        f"  SELECT ({lookup}{after} ORDER BY {column} LIMIT 1) FROM k WHERE k.v IS NOT NULL)\n"
        "SELECT v FROM k WHERE v IS NOT NULL"
    )
    return sql, {}


def _figures_sql(
    table: Table,
    columns: Sequence[Column],
    session: date,
    *,
    window: tuple[datetime, datetime] | None = None,
    ticker: str | None = None,
) -> tuple[str, dict[str, object]]:
    """The figures of `columns` for one session, one row per group label.

    A row is the label, then the group's rows, moments, first and last time, wrong-day rows
    and outside rows, then each column's outputs in `_Part`'s order. Rows are grouped by label
    and time first, then by label, so no sort is needed; a table with no `ts` has no moments.
    An array column must be the only one: its items become the rows, and an empty or NULL
    array is one empty item.
    """
    params: dict[str, object] = {}
    by_day = table.day is not None and not (table.cut == "cme" and table.ts)
    if window is None and by_day:
        conditions = [f"{_ident(table.day)} = %(session)s"]
        params["session"] = session
    else:
        ts = _ident(table.ts)
        conditions = [f"{ts} >= %(start)s", f"{ts} < %(end)s"]
        params["start"], params["end"] = window or session_bounds(table, session)
    if ticker is not None:
        conditions.append(f"{_ident(table.by_ticker)} = %(ticker)s")
        params["ticker"] = ticker

    source = _ident(table.name)
    if columns and columns[0].kind == "array":
        source += f" LEFT JOIN LATERAL unnest({_ident(columns[0].name)}) AS u(item) ON true"

    at, wrong_day, outside = "NULL::timestamptz", "false", "false"
    if table.ts is not None:
        at = _ident(table.ts)
        if table.checks_day:
            wrong_day = f"{_ident(table.day)} <> ({at} AT TIME ZONE 'America/New_York')::date"
        if table.window is not None:
            local = f"({at} AT TIME ZONE 'America/Chicago')"
            minute = f"(EXTRACT(HOUR FROM {local})::int * 60 + EXTRACT(MINUTE FROM {local})::int)"
            outside, bounds = _outside_condition(minute, table.window)
            params |= bounds

    label = ", ".join(_literal(expression) for expression in table.group)
    inner = [
        f"concat_ws(' ', {label}) AS g" if label else "''::text AS g",
        f"{at} AS t",
        f"{wrong_day} AS wrong_day",
        f"{outside} AS outside",
        *(f"{_value(column)} AS v{index}" for index, column in enumerate(columns)),
    ]
    moment = [
        "g",
        "t",
        "count(*) AS n",
        "count(*) FILTER (WHERE wrong_day) AS wrong",
        "count(*) FILTER (WHERE outside) AS outside",
    ]
    total = [
        "g",
        "sum(n)::bigint",
        "count(t)::bigint",
        "min(t)",
        "max(t)",
        "sum(wrong)::bigint",
        "sum(outside)::bigint",
    ]
    for index, column in enumerate(columns):
        v = f"v{index}"
        moment.append(f"count({v}) AS {v}_n")
        total.append(f"sum({v}_n)::bigint")
        if column.kind == "other":
            continue
        moment += [
            f"count(*) FILTER (WHERE {v} = 0) AS {v}_z",
            f"count(*) FILTER (WHERE {v} < 0) AS {v}_neg",
            f"min({v}) AS {v}_lo",
            f"max({v}) AS {v}_hi",
            f"sum({v}) AS {v}_sum",
            f"sum(abs({v})) AS {v}_abs",
        ]
        total += [
            f"sum({v}_z)::bigint",
            f"sum({v}_neg)::bigint",
            f"min({v}_lo)",
            f"max({v}_hi)",
            f"sum({v}_sum)",
            f"sum({v}_abs)",
            f"count(*) FILTER (WHERE {v}_z = n AND t IS NOT NULL)::bigint",
        ]

    sql = (
        "WITH moment AS (\n"
        f"  SELECT {', '.join(moment)}\n"
        f"  FROM (SELECT {', '.join(inner)}\n"
        f"        FROM {source}{_where(table, *conditions)}) AS r\n"
        "  GROUP BY g, t)\n"
        f"SELECT {', '.join(total)}\n"
        "FROM moment GROUP BY g"
    )
    return sql, params


# ---------------------------------------------------------------------------
# The reads
# ---------------------------------------------------------------------------


class _Part(NamedTuple):
    """One column's outputs in one result row."""

    rows: int
    moments: int
    present: int  # values that are not empty
    zero: int = 0
    negative: int = 0
    low: float | None = None
    high: float | None = None
    total: float | None = None
    absolute: float | None = None  # sum of abs(x)
    zero_moments: int = 0


def _fetch(conn: connection, sql: str, params: dict[str, object] | None = None) -> list[tuple]:
    with conn.cursor() as cursor:
        cursor.execute(sql, params)
        return cursor.fetchall()


def _check(stop_at: float, table_deadline: float = math.inf) -> None:
    """Called before a query."""
    now = monotonic()
    if now >= stop_at:
        raise OutOfTime("past the run's stop time")
    if now >= table_deadline:
        raise TableTooSlow("past the table's time limit")


def _known(combine: Callable[[list], object], values: Iterable) -> object:
    """`combine` over the values that are not None, or None when there are none."""
    found = [value for value in values if value is not None]
    return combine(found) if found else None


def _rounded(value: float | None) -> float | None:
    """To 9 significant digits: the order Postgres adds floats in can change the last ones."""
    return None if value is None else float(f"{value:.9g}")


def _column_figures(parts: Sequence[_Part]) -> ColumnFigures:
    rows = sum(part.rows for part in parts)
    present = sum(part.present for part in parts)
    absolute = _known(sum, (part.absolute for part in parts))
    return ColumnFigures(
        rows=rows,
        empty=rows - present,
        zero=sum(part.zero for part in parts),
        negative=sum(part.negative for part in parts),
        low=_known(min, (part.low for part in parts)),
        high=_known(max, (part.high for part in parts)),
        total=_rounded(_known(sum, (part.total for part in parts))),
        size=_rounded(None if absolute is None else absolute / present),
        moments=sum(part.moments for part in parts),
        zero_moments=sum(part.zero_moments for part in parts),
    )


def _minutes(table: Table, session: date, moment: datetime) -> int:
    """Wall-clock minutes from the session's start to `moment`, on the session's own clock."""
    zone = CENTRAL if table.cut == "cme" else EASTERN
    start = session_bounds(table, session)[0]
    wall = moment.astimezone(zone).replace(tzinfo=None) - start.replace(tzinfo=None)
    return int(wall.total_seconds() // 60)


def _group_rows(table: Table, session: date, rows: Sequence[tuple]) -> GroupRows:
    counts, moments, firsts, lasts, wrong, outside = zip(*rows, strict=True)
    first, last = _known(min, firsts), _known(max, lasts)
    return GroupRows(
        rows=sum(counts),
        moments=sum(moments),
        first_min=None if first is None else _minutes(table, session, first),
        last_min=None if last is None else _minutes(table, session, last),
        wrong_day=sum(wrong),
        outside=sum(outside),
    )


def wanted_columns(
    table: Table, columns: Sequence[Column], only: Container[str] | None = None
) -> list[Column]:
    """The columns a read takes: not `id`, not ignored, and in `only` when that is given."""
    return [
        column
        for column in columns
        if column.name != "id"
        and column.name not in table.ignore
        and (only is None or column.name in only)
    ]


def _queries(wanted: Sequence[Column]) -> list[list[Column]]:
    """The column list of each statement of a session: the plain ones in chunks, each array
    alone."""
    plain = [column for column in wanted if column.kind != "array"]
    arrays = [column for column in wanted if column.kind == "array"]
    chunks = [
        plain[at : at + COLUMNS_PER_QUERY] for at in range(0, len(plain), COLUMNS_PER_QUERY)
    ] or [[]]
    return [*chunks, *([column] for column in arrays)]


def read_session(
    conn: connection,
    table: Table,
    columns: Sequence[Column],
    session: date,
    *,
    stop_at: float,
    only: Container[str] | None = None,
) -> SessionFigures:
    """One table's session as figures, `id` and the ignored columns left out.

    `only` limits the columns read; the groups are read either way. `stop_at` is a
    `time.monotonic()` value: no query starts past it, nor past `TABLE_LIMIT_SECONDS` after
    this call. A database error propagates unchanged.
    """
    deadline = monotonic() + TABLE_LIMIT_SECONDS

    def fetch(statement: tuple[str, dict[str, object]]) -> list[tuple]:
        _check(stop_at, deadline)
        return _fetch(conn, *statement)

    wanted = wanted_columns(table, columns, only)
    queries = _queries(wanted)
    windows = sample_windows(session) if table.sampled else [None]
    tickers = [None] if table.by_ticker is None else [row[0] for row in fetch(_walk_sql(table))]

    groups: defaultdict[str, list[tuple]] = defaultdict(list)
    parts: defaultdict[tuple[str, str], list[_Part]] = defaultdict(list)
    empty_windows = 0
    for window in windows:
        seen = False
        for ticker in tickers:
            for number, chunk in enumerate(queries):
                rows = fetch(_figures_sql(table, chunk, session, window=window, ticker=ticker))
                for row in rows:
                    at = 7
                    for column in chunk:
                        width = 1 if column.kind == "other" else 8
                        found = _Part(row[1], row[2], *row[at : at + width])
                        parts[row[0], column.name].append(found)
                        at += width
                if number == 0:  # every query has the same groups: count them once
                    seen = seen or bool(rows)
                    for row in rows:
                        groups[row[0]].append(row[1:7])
        empty_windows += table.sampled and not seen

    group_rows = {label: _group_rows(table, session, found) for label, found in groups.items()}
    figures = {key: _column_figures(found) for key, found in parts.items()}
    booleans = frozenset(column.name for column in wanted if column.kind == "boolean")
    return SessionFigures(session, group_rows, figures, empty_windows, booleans)


def _etf_ratio_sql(session: date) -> tuple[str, dict[str, object]]:
    index, etf = TABLES["index_candles_1m"], TABLES["etf_candles_1m"]
    symbol, close = _ident(index.by_ticker), _ident("close")
    sql = (
        "SELECT symbol, sum(c)::bigint, max(c)::bigint\n"
        "FROM (\n"
        f"  SELECT i.{symbol} AS symbol, round(i.{close} / NULLIF(e.{close}, 0), 4) AS ratio,"
        " count(*) AS c\n"
        f"  FROM {_ident(index.name)} AS i\n"
        f"  JOIN {_ident(etf.name)} AS e\n"
        f"    ON e.{_ident(etf.ts)} = i.{_ident(index.ts)}\n"
        f"   AND e.{_ident(etf.by_ticker)} = CASE i.{symbol}"
        " WHEN 'SPX' THEN 'SPY' WHEN 'NDX' THEN 'QQQ' END\n"
        f"  WHERE i.{_ident(index.day)} = %(session)s AND i.{symbol} IN ('SPX', 'NDX')\n"
        "  GROUP BY 1, 2) AS r\n"
        "WHERE ratio IS NOT NULL\n"
        "GROUP BY symbol"
    )
    return sql, {"session": session}


def read_etf_ratio(conn: connection, session: date) -> dict[str, tuple[int, int]]:
    """Per index: the minutes it shares with its ETF, and how many of them have the commonest
    ratio of the two closes, rounded to 4 decimals."""
    rows = _fetch(conn, *_etf_ratio_sql(session))
    return {name: (minutes, commonest) for name, minutes, commonest in rows}


def _pairs_sql(session: date) -> tuple[str, dict[str, object]]:
    trades = TABLES["ws_option_trades"]
    ts = _ident(trades.ts)
    params: dict[str, object] = {"session": session}
    windows = []
    for number, (start, end) in enumerate(sample_windows(session)):
        windows.append(f"({ts} >= %(start_{number})s AND {ts} < %(end_{number})s)")
        params[f"start_{number}"], params[f"end_{number}"] = start, end
    in_a_window = f"({' OR '.join(windows)})"
    selects = [
        f"SELECT DISTINCT 'traded', {_ident('ticker')} FROM {_ident(trades.name)}"
        f"{_where(trades, in_a_window)}"
    ]
    for source, name in (
        ("lottery", "lottery_finder_fires"),
        ("silent_boom", "silent_boom_alerts"),
    ):
        fires = TABLES[name]
        selects.append(
            f"SELECT DISTINCT '{source}', {_ident('underlying_symbol')} FROM {_ident(fires.name)}"
            f"{_where(fires, f'{_ident(fires.day)} = %(session)s')}"
        )
    return "\nUNION ALL\n".join(selects), params


def read_pairs(conn: connection, session: date) -> PairDay:
    """The tickers traded in the session's sample windows, and those with a fire that day."""
    found: dict[str, set[str]] = {"traded": set(), "lottery": set(), "silent_boom": set()}
    for source, ticker in _fetch(conn, *_pairs_sql(session)):
        if ticker is not None:
            found[source].add(ticker)
    return PairDay(session, **{source: frozenset(tickers) for source, tickers in found.items()})


# An ordinary session, so that the hash doesn't depend on the session that is read.
_HASHED_SESSION = date(2026, 6, 1)


def sql_hash(read: Table | Literal["etf_ratio", "pairs"], columns: Sequence[Column] = ()) -> str:
    """The hash of the SQL of one read, so that a saved read is made again once it changes: of
    a table's session with all of `columns`, or of a named rule. It covers every parameter that
    the session's date doesn't set.

    It covers the SQL only, not what Python then does with the rows: after a change in how they
    are combined, a saved read still counts, so a run needs a new `--out`."""
    if read == "etf_ratio":
        statements = [_etf_ratio_sql(_HASHED_SESSION)]
    elif read == "pairs":
        statements = [_pairs_sql(_HASHED_SESSION)]
    else:
        queries = _queries(wanted_columns(read, columns))
        windows = sample_windows(_HASHED_SESSION) if read.sampled else [None]
        ticker = None if read.by_ticker is None else ""
        statements = [
            _figures_sql(read, chunk, _HASHED_SESSION, window=window, ticker=ticker)
            for window in windows
            for chunk in queries
        ]
        if read.by_ticker is not None:
            statements.append(_walk_sql(read))
    text = json.dumps(statements, sort_keys=True, default=str)
    return hashlib.sha256(text.encode()).hexdigest()


# ---------------------------------------------------------------------------
# The source
# ---------------------------------------------------------------------------


class Source(Protocol):
    """What the run layer reads from: Neon, or figures saved by the CLI."""

    def columns(self) -> Mapping[str, tuple[Column, ...]]: ...
    def has(self, table: Table, session: date) -> bool: ...
    def session(
        self, table: Table, session: date, *, only: Container[str] | None = None
    ) -> SessionFigures: ...
    def etf_ratio(self, session: date) -> dict[str, tuple[int, int]]: ...
    def pairs(self, session: date) -> PairDay: ...


class NeonSource:
    """The reads above over one connection, opened at the first of them.

    A dropped connection is opened again once and the read repeated whole, so a session's
    `TABLE_LIMIT_SECONDS` starts again after a reconnect. A second drop, or a reconnect that
    fails, raises `ConnectionLost`. `stop_at` is a `time.monotonic()` value: no read starts
    past it, and it is checked again once a connection is open, because a connect with
    retries can take minutes. `close` closes the connection.
    """

    def __init__(
        self, connect: Callable[[], AbstractContextManager[connection]], *, stop_at: float
    ) -> None:
        self._connect = connect
        self._stop_at = stop_at
        self._held: AbstractContextManager[connection] | None = None
        self._conn: connection | None = None
        self._columns: Mapping[str, tuple[Column, ...]] | None = None
        self._dropped = False

    def columns(self) -> Mapping[str, tuple[Column, ...]]:
        if self._columns is None:
            self._columns = self._read(load_columns)
        return self._columns

    def has(self, table: Table, session: date) -> bool:
        return readable(table, session, datetime.now(UTC))

    def session(
        self, table: Table, session: date, *, only: Container[str] | None = None
    ) -> SessionFigures:
        columns = self.columns().get(table.name, ())
        return self._read(
            lambda conn: read_session(
                conn, table, columns, session, stop_at=self._stop_at, only=only
            )
        )

    def etf_ratio(self, session: date) -> dict[str, tuple[int, int]]:
        return self._read(lambda conn: read_etf_ratio(conn, session))

    def pairs(self, session: date) -> PairDay:
        return self._read(lambda conn: read_pairs(conn, session))

    def close(self) -> None:
        held, self._held, self._conn = self._held, None, None
        if held is not None:
            held.__exit__(None, None, None)

    def _read[T](self, read: Callable[[connection], T]) -> T:
        while True:
            _check(self._stop_at)
            conn = self._open()
            _check(self._stop_at)  # the connect itself may have used up the time
            try:
                return read(conn)
            except Exception:
                if not conn.closed:
                    raise
            self.close()
            if self._dropped:
                raise ConnectionLost("Neon dropped the connection twice")
            self._dropped = True

    def _open(self) -> connection:
        if self._conn is None:
            try:
                held = self._connect()
                self._conn = held.__enter__()
            except Exception:
                if self._dropped:
                    raise ConnectionLost("Neon could not be reached again") from None
                raise
            self._held = held
        return self._conn
