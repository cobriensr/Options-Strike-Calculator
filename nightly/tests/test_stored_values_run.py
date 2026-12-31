"""The run layer over a made-up `Source`: which sessions are due, what is kept between nights
and what a run hands back. Sessions are named by their index in `SESSIONS`."""

from __future__ import annotations

import itertools
from collections.abc import Callable, Container
from dataclasses import replace
from datetime import date

import pytest
from psycopg2 import errors

import stored_values_run as run
import stored_values_text as text
from calendar_nyse import trading_days
from stored_values_accepted import Accept, Exemptions, Restart
from stored_values_figures import (
    Column,
    ColumnFigures,
    ConnectionLost,
    GroupRows,
    OutOfTime,
    PairDay,
    SessionFigures,
    TableTooSlow,
)
from stored_values_judge import Finding
from stored_values_tables import Table
from tests._stored_values import (
    ADDED,
    SESSIONS,
    col,
    day,
    empty_col,
    marked,
    rows,
    zero_col,
)

Edit = Callable[[int, SessionFigures], SessionFigures]


def made_up(name: str, kind: str = "feed", **options) -> Table:
    options.setdefault("must", ("AAA",))
    return Table(name, kind, ts="ts", group=("ticker",), **options)


A, B, C, D, E = (made_up(f"made_up_{letter}") for letter in "abcde")
FIRES = made_up("made_up_fires", "events", tape_columns=("outcome",))
NAMED = tuple(  # the tables the two named rules report on
    made_up(name, "events", must=())
    for name in ("index_candles_1m", "lottery_finder_fires", "silent_boom_alerts")
)


class Fake:
    """Healthy figures for every table, session and column, changed by `edits`."""

    def __init__(self, *tables: Table, columns=("price",), groups=("AAA",)):
        self.tables = {table.name: table for table in tables}
        self.days = SESSIONS  # the calendar a session's index is read from
        self.group_labels = groups
        self.db: dict[str, tuple[Column, ...]] = {}
        for name, table in self.tables.items():
            named = ("close",) if name == "index_candles_1m" else ()  # the ratio rule's column
            self.set_columns(name, *columns, *table.tape_columns, *named)
        self.edits: dict[str, list[tuple[Container[int], Edit]]] = {}
        self.queries: list[tuple] = []
        self.trimmed: set[tuple[str, int]] = set()
        self.fail: Callable[[str, int, object], BaseException | None] = lambda *_: None
        self.columns_error: BaseException | None = None
        self.ratios: dict[str, tuple[int, int]] = {}
        self.ratios_on: dict[int, dict[str, tuple[int, int]]] = {}  # per session, over `ratios`
        self.traded: Callable[[int], tuple[set[str], set[str], set[str]]] = lambda _: (
            set(),
            set(),
            set(),
        )
        self.ratio_errors: dict[int, BaseException] = {}
        self.pair_errors: dict[int, BaseException] = {}

    def set_columns(self, name: str, *columns: str) -> None:
        self.db[name] = tuple(Column(column, "number") for column in ("id", *columns))

    def break_(self, name: str, sessions: Container[int], edit: Edit) -> None:
        self.edits.setdefault(name, []).append((sessions, edit))

    # -- the Source --

    def columns(self):
        self.queries.append(("columns",))
        if self.columns_error:
            raise self.columns_error
        return dict(self.db)

    def has(self, table: Table, session: date) -> bool:
        return (table.name, self.days.index(session)) not in self.trimmed

    def session(self, table: Table, session: date, *, only=None) -> SessionFigures:
        i = self.days.index(session)
        self.queries.append(("session", table.name, i, only))
        error = self.fail(table.name, i, only)
        if error:
            raise error
        names = [column.name for column in self.db[table.name] if column.name != "id"]
        figures = SessionFigures(
            session,
            {label: rows(i) for label in self.group_labels},
            {(label, name): col(i) for label in self.group_labels for name in names},
        )
        for sessions, edit in self.edits.get(table.name, ()):
            if i in sessions:
                figures = edit(i, figures)
        if only is None:
            return figures
        kept = {key: found for key, found in figures.columns.items() if key[1] in only}
        return replace(figures, columns=kept)

    def etf_ratio(self, session: date):
        i = self.days.index(session)
        self.queries.append(("ratio", i))
        if i in self.ratio_errors:
            raise self.ratio_errors[i]
        return dict(self.ratios_on.get(i, self.ratios))

    def pairs(self, session: date) -> PairDay:
        i = self.days.index(session)
        self.queries.append(("pairs", i))
        if i in self.pair_errors:
            raise self.pair_errors[i]
        return PairDay(session, *(frozenset(tickers) for tickers in self.traded(i)))

    # -- what a test asks --

    def session_queries(self) -> list[tuple]:
        return [q for q in self.queries if q[0] == "session"]

    def reads(self, name: str | None = None) -> list[int]:
        """The sessions read, in order, of one table or of all."""
        return [q[2] for q in self.session_queries() if name in (None, q[1])]

    def asked(self, kind: str) -> list[int]:
        return [q[1] for q in self.queries if q[0] == kind]

    def order(self) -> list[str]:
        """The tables in the order they were first read."""
        return list(dict.fromkeys(q[1] for q in self.queries if q[0] == "session"))


@pytest.fixture(autouse=True)
def lists(monkeypatch):
    """The module's two lists, small. A test adds its tables with `check`."""
    skipped: dict[str, str] = {}
    monkeypatch.setattr(run, "SKIPPED", skipped)
    return skipped


@pytest.fixture
def check(monkeypatch):
    """One run over `source` with every one of its tables listed."""

    def _check(source, state, last, *, listed=None, only=None, tape=(), accepted=(), restarts=(),
               since=None, refilled=None):  # fmt: skip
        tables = listed or source.tables
        monkeypatch.setattr(run, "TABLES", tables)
        on = source.days
        return run.run_check(
            source,
            state,
            Exemptions(accepts=tuple(accepted), restarts=tuple(restarts)),
            last_session=on[last],
            tape_days={on[i] for i in tape},
            since=None if since is None else {name: on[i] for name, i in since.items()},
            refilled=None if refilled is None else (on[refilled[0]], on[refilled[1]]),
            tables=tables if only is None else only,
        )

    return _check


# -- edits ----------------------------------------------------------------------------


def wrong_day(label: str = "AAA") -> Edit:
    return lambda i, f: replace(f, groups={**f.groups, label: rows(i, wrong_day=3)})


def emptied(column: str = "price", label: str = "AAA") -> Edit:
    return lambda i, f: replace(f, columns={**f.columns, (label, column): empty_col(i)})


def resized(column: str = "price", label: str = "AAA") -> Edit:
    return lambda i, f: replace(f, columns={**f.columns, (label, column): col(i, size=100.0)})


def nulled(column: str = "price", label: str = "AAA") -> Edit:
    """`resized`, and most of the values gone."""
    return lambda i, f: replace(
        f, columns={**f.columns, (label, column): col(i, size=100.0, empty=200)}
    )


def stuck_at(column: str = "price", label: str = "AAA") -> Edit:
    """`resized`, and one value all day."""
    flat = {"low": 100.0, "high": 100.0, "total": 39000.0, "size": 100.0}
    flat |= {"zero": 0, "negative": 0, "zero_moments": 0}
    return lambda i, f: replace(f, columns={**f.columns, (label, column): col(i, **flat)})


def thinned(label: str = "AAA") -> Edit:
    return lambda i, f: replace(f, groups={**f.groups, label: rows(i, rows=100)})


def without_group(label: str) -> Edit:
    return lambda i, f: replace(
        f,
        groups={g: r for g, r in f.groups.items() if g != label},
        columns={k: c for k, c in f.columns.items() if k[0] != label},
    )


def only_session(i: int) -> range:
    return range(i, i + 1)


def from_(i: int) -> range:
    return range(i, len(SESSIONS))


def budget(reads: int) -> Callable[..., BaseException | None]:
    """`OutOfTime` on every session read after the first `reads`."""
    count = itertools.count()
    return lambda *_: OutOfTime() if next(count) >= reads else None


def keys(found) -> list[tuple[str, str, str, str]]:
    return [(entry.finding.key if hasattr(entry, "finding") else entry.key) for entry in found]


def sessions_of(series) -> list[int]:
    return [SESSIONS.index(entry.session) for entry in (*series.healthy, *series.recent)]


def restart(table: str, column=None, group=None, since: int = 0) -> Restart:
    return Restart(table, column, group, day(since), "a repair rewrote old rows", ADDED)


def accept(table: str, rule: str, column=None, group=None) -> Accept:
    return Accept(table, column, group, rule, "healthy", ADDED)


WRONG = ("made_up_a", "AAA", "", "wrong day")
EMPTY = ("made_up_a", "AAA", "price", "empty")
NOT_CHECKED = ("made_up_a", "", "", "not checked")


# -- due sessions ----------------------------------------------------------------------


def test_two_missed_nights_are_judged_in_order(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.queries.clear()

    result = check(source, state, 43)

    assert source.reads() == [41, 42, 43]
    assert result.judged == {"made_up_a": (day(41), day(42), day(43))}
    assert state.tables["made_up_a"].judged == day(43)


def test_a_second_run_on_the_same_session_issues_no_query_and_has_nothing_new(check):
    source, state = Fake(A, *NAMED), run.State()
    source.break_("made_up_a", from_(40), wrong_day())
    first = check(source, state, 40)
    assert keys(first.new) == [WRONG]
    state.open[WRONG].mailed = True  # what the step does after the email
    source.queries.clear()

    result = check(source, state, 40)

    assert source.queries == []
    assert result.new == ()
    assert keys(result.still_open) == [WRONG]


def test_a_new_table_is_seeded_with_thirty_sessions(check):
    source, state = Fake(A), run.State()

    check(source, state, 40)

    assert source.reads() == list(range(11, 41))
    assert state.tables["made_up_a"].seed_through == day(39)


def test_a_column_broken_only_early_in_the_seed_raises_nothing(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", only_session(15), wrong_day())  # session 5 of 30
    source.break_("made_up_a", only_session(15), emptied())

    result = check(source, state, 40)

    assert result.findings == ()
    assert state.open == {}
    # The same data raises it where nothing is silent.
    control = check(source, run.State(), 40, since={"made_up_a": 11})
    assert [f.session for f in control.findings] == [day(15)]


def test_a_column_broken_since_session_25_is_one_new_finding(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(35), emptied())

    result = check(source, state, 40)

    assert keys(result.new) == [EMPTY]
    assert result.new[0].first == day(40)
    assert [f.session for f in result.findings] == [day(40)]


def test_a_seed_that_takes_two_nights_stays_silent_up_to_seed_through(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", only_session(30), wrong_day())
    source.break_("made_up_a", only_session(40), wrong_day())
    source.fail = budget(12)
    check(source, state, 40)
    assert state.tables["made_up_a"].judged == day(22)
    source.fail = budget(100)

    result = check(source, state, 41)

    assert source.reads("made_up_a")[-19:] == list(range(23, 42))
    assert [f.session for f in result.findings] == [day(40)]  # 30 stays silent
    assert state.tables["made_up_a"].seed_through == day(39)


def test_since_sets_the_start_of_a_new_table_only_and_nothing_is_silent(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", only_session(30), wrong_day())

    result = check(source, state, 40, since={"made_up_a": 30})

    assert source.reads() == list(range(30, 41))
    assert [f.session for f in result.findings] == [day(30)]
    assert state.tables["made_up_a"].seed_through is None
    source.queries.clear()
    check(source, state, 41, since={"made_up_a": 20})  # a table with history ignores it
    assert source.reads() == [41]


def test_a_trimmed_session_is_never_read_and_raises_nothing(check):
    table = made_up("made_up_trimmed", keeps=(3, "days", "04:00"))
    source, state = Fake(table), run.State()
    source.trimmed = {("made_up_trimmed", i) for i in range(38)}

    result = check(source, state, 40)

    assert source.reads() == [38, 39, 40]
    assert result.findings == ()


def test_a_lag_table_judges_the_session_before(check):
    source, state = Fake(made_up("made_up_late", lag=1)), run.State()

    check(source, state, 40)
    assert source.reads()[-1] == 39
    source.queries.clear()
    check(source, state, 41)

    assert source.reads() == [40]


# -- tape columns ---------------------------------------------------------------------


def test_a_tape_column_waits_for_its_tape_and_is_passed_over_on_the_sixth_trading_day(check):
    source, state = Fake(FIRES), run.State()
    check(source, state, 40, tape=range(41))
    assert state.tables["made_up_fires"].tape_judged == day(40)

    check(source, state, 41)
    assert state.tables["made_up_fires"].tape_judged == day(40)
    # Five trading days after 41 its tape is still waited for, and so is every later one.
    check(source, state, 46, tape=range(42, 47))
    assert state.tables["made_up_fires"].tape_judged == day(40)
    source.queries.clear()

    check(source, state, 47, tape=range(42, 48))

    assert source.reads() == [42, 43, 44, 45, 46, 47]
    assert state.tables["made_up_fires"].tape_judged == day(47)
    assert sessions_of(state.tables["made_up_fires"].columns["AAA", "outcome"])[-7:] == [
        40,
        42,
        43,
        44,
        45,
        46,
        47,
    ]


def test_a_session_due_plain_and_tape_is_read_once_and_else_only_its_columns(check):
    source, state = Fake(FIRES), run.State()
    check(source, state, 40, tape=range(41))
    assert [q[3] for q in source.session_queries()] == [None] * 30
    source.queries.clear()

    check(source, state, 41, tape=range(41))  # no tape for 41 yet
    check(source, state, 42, tape=range(43))  # 41's tape has landed, and 42's

    assert source.session_queries() == [
        ("session", "made_up_fires", 41, frozenset({"id", "price"})),
        ("session", "made_up_fires", 41, frozenset({"outcome"})),
        ("session", "made_up_fires", 42, None),
    ]


def test_a_wrong_day_early_in_a_seed_keeps_its_tape_column_out_of_healthy(check):
    source, state = Fake(FIRES), run.State()
    source.break_("made_up_fires", only_session(15), wrong_day())

    check(source, state, 40, tape=range(41))

    healthy = state.tables["made_up_fires"].columns["AAA", "outcome"].healthy
    found = [SESSIONS.index(entry.session) for entry in healthy]
    assert 15 not in found
    assert {14, 16} <= set(found)


# -- what reaches the judge -----------------------------------------------------------


def test_a_group_or_column_with_no_rows_never_reaches_the_history(check):
    source, state = Fake(A), run.State()

    def nothing(i, figures):
        return replace(
            figures,
            groups={**figures.groups, "CCC": GroupRows(rows=0)},
            columns={**figures.columns, ("CCC", "price"): col(i, rows=0)},
        )

    source.break_("made_up_a", from_(0), nothing)

    check(source, state, 40)

    history = state.tables["made_up_a"]
    assert set(history.groups) == {"AAA", "*"}
    assert set(history.columns) == {("AAA", "price")}


# -- stopping and failing -------------------------------------------------------------


def five_tables(check):
    source, state = Fake(A, B, C, D, E), run.State()
    check(source, state, 40)
    source.queries.clear()
    return source, state


def test_the_clock_stops_after_table_three_of_five_and_the_two_left_go_first(check):
    source, state = five_tables(check)
    source.fail = budget(3)

    result = check(source, state, 41)

    assert result.stopped == "ran out of time"
    assert result.left == ("made_up_d", "made_up_e")
    assert result.failed == ()
    assert [state.tables[f"made_up_{x}"].judged for x in "abcde"] == [
        day(41),
        day(41),
        day(41),
        day(40),
        day(40),
    ]
    source.fail = budget(100)
    source.queries.clear()
    check(source, state, 42)
    assert source.order()[:2] == ["made_up_d", "made_up_e"]
    assert source.order()[2:] == ["made_up_a", "made_up_b", "made_up_c"]


def test_a_lost_database_stops_the_run_with_no_not_checked(check):
    source, state = five_tables(check)
    source.fail = lambda name, *_: ConnectionLost() if name == "made_up_d" else None

    result = check(source, state, 41)

    assert result.stopped == "lost the database"
    assert result.left == ("made_up_d", "made_up_e")
    assert result.findings == ()
    assert source.order() == ["made_up_a", "made_up_b", "made_up_c", "made_up_d"]


def test_a_table_too_slow_is_not_checked_and_the_rest_finish(check):
    source, state = five_tables(check)
    source.fail = lambda name, *_: TableTooSlow() if name == "made_up_b" else None

    result = check(source, state, 41)

    assert keys(result.new) == [("made_up_b", "", "", "not checked")]
    assert result.new[0].finding.note == "TableTooSlow"
    assert result.failed == ("made_up_b",)
    assert result.stopped == "" and result.left == ()
    assert sorted(result.judged) == ["made_up_a", "made_up_c", "made_up_d", "made_up_e"]
    assert state.tables["made_up_b"].judged == day(40)


def test_one_undefined_column_leaves_the_other_tables_judged(check):
    source, state = five_tables(check)
    source.fail = lambda name, *_: errors.UndefinedColumn() if name == "made_up_a" else None

    result = check(source, state, 41)

    assert keys(result.findings) == [NOT_CHECKED]
    assert result.findings[0].note == "UndefinedColumn"
    assert len(result.judged) == 4


def test_a_failed_read_ends_that_table_for_the_night(check):
    source, state = Fake(A, B), run.State()
    check(source, state, 40)
    source.queries.clear()
    source.fail = lambda name, i, _: RuntimeError() if (name, i) == ("made_up_a", 42) else None

    result = check(source, state, 43)

    assert source.reads("made_up_a") == [41, 42]
    assert source.reads("made_up_b") == [41, 42, 43]
    assert state.tables["made_up_a"].judged == day(41)
    assert result.failed == ("made_up_a",)
    assert [(f.key, f.session) for f in result.findings] == [(NOT_CHECKED, day(42))]


def test_not_checked_closes_on_the_next_good_read(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.fail = lambda *_: RuntimeError()
    check(source, state, 41)
    assert list(state.open) == [NOT_CHECKED]
    state.open[NOT_CHECKED].mailed = True
    source.fail = lambda *_: None

    result = check(source, state, 42)

    assert keys(result.closed) == [NOT_CHECKED]
    assert state.open == {}
    assert state.tables["made_up_a"].judged == day(42)


def test_an_exceptions_text_never_leaves_the_run(check):
    source, state = Fake(A, *NAMED), run.State()
    secret = "host=ep-secret.neon.tech password=hunter2"
    source.fail = lambda *_: RuntimeError(secret)
    source.ratio_errors = {i: RuntimeError(secret) for i in range(41)}
    source.pair_errors = {i: RuntimeError(secret) for i in range(41)}

    result = check(source, state, 40)

    assert result.findings
    assert {f.note for f in result.findings} == {"RuntimeError"}
    assert "hunter2" not in repr(result)


def test_a_failing_column_list_raises(check):
    source = Fake(A)
    source.columns_error = RuntimeError("no access")

    with pytest.raises(RuntimeError):
        check(source, run.State(), 40)


@pytest.mark.parametrize(
    ("error", "stopped"),
    [(OutOfTime(), "ran out of time"), (ConnectionLost(), "lost the database")],
)
def test_a_stop_at_the_column_list_leaves_every_due_table(check, error, stopped):
    source = Fake(A, B)
    source.columns_error = error

    result = check(source, run.State(), 40)

    assert result.stopped == stopped
    assert result.left == ("made_up_a", "made_up_b")
    assert source.queries == [("columns",)]


@pytest.mark.parametrize("rule", ["ratio_errors", "pair_errors"])
def test_a_stop_inside_a_named_rule_leaves_every_due_table(check, rule):
    source, state = Fake(A, *NAMED), run.State()
    getattr(source, rule)[11] = OutOfTime()

    result = check(source, state, 40)

    assert result.stopped == "ran out of time"
    assert result.left == tuple(source.tables)
    assert source.reads() == []


def test_nothing_due_asks_for_nothing(check):
    source, state = Fake(FIRES), run.State()
    check(source, state, 40, tape=range(40))  # 40's tape isn't there yet
    source.queries.clear()

    result = check(source, state, 40, tape=range(40))

    assert source.queries == []
    assert result.judged == {}


def test_a_listed_table_that_is_gone_is_skipped(check):
    source, state = Fake(A, B), run.State()
    del source.db["made_up_b"]

    result = check(source, state, 40)

    assert source.reads("made_up_b") == []
    assert result.left == () and result.failed == ()
    assert "made_up_b" not in state.tables
    assert keys(result.findings) == [("made_up_b", "", "", "unknown table")]


# -- open and closed ------------------------------------------------------------------


def test_new_then_still_open_then_closed(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", range(41, 43), wrong_day())

    first = check(source, state, 41)
    assert keys(first.new) == [WRONG]
    assert first.still_open == () and first.closed == ()
    assert not state.open[WRONG].mailed  # the run never sets it
    state.open[WRONG].mailed = True

    second = check(source, state, 42)
    assert keys(second.still_open) == [WRONG]
    assert second.new == ()
    assert (second.still_open[0].first, second.still_open[0].last) == (day(41), day(42))

    third = check(source, state, 43)
    assert keys(third.closed) == [WRONG]
    assert third.passed == () and state.open == {}


def test_a_finding_opened_and_closed_in_one_catch_up_run_is_passed(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", only_session(41), wrong_day())

    result = check(source, state, 42)

    assert keys(result.passed) == [WRONG]
    assert result.closed == () and result.new == ()
    assert keys(result.findings) == [WRONG]


def test_raised_again_while_open_keeps_first_and_after_closing_is_a_new_one(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", {41, 42, 44}, wrong_day())

    result = check(source, state, 43)

    assert [(e.first, e.last) for e in result.passed] == [(day(41), day(42))]

    again = check(source, state, 44)

    assert [(e.first, e.last) for e in again.new] == [(day(44), day(44))]


def test_a_dropped_columns_finding_closes_and_a_vanished_groups_stays_open(check):
    source, state = Fake(A, columns=("price", "volume"), groups=("AAA", "BBB")), run.State()
    check(source, state, 40)
    source.break_("made_up_a", only_session(41), wrong_day("BBB"))
    source.break_("made_up_a", only_session(41), emptied("volume"))
    source.break_("made_up_a", from_(42), without_group("BBB"))
    first = check(source, state, 41)
    volume = ("made_up_a", "AAA", "volume", "empty")
    vanished = ("made_up_a", "BBB", "", "wrong day")
    assert keys(first.new) == [volume, vanished]
    source.set_columns("made_up_a", "price")

    result = check(source, state, 42)

    assert keys(result.closed) == [volume]
    assert vanished in state.open
    assert ("made_up_a", "BBB", "", "gone") in state.open


def test_a_whole_table_finding_closes_once_any_group_has_rows(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)

    def silence(_, figures):
        return replace(figures, groups={}, columns={})

    source.break_("made_up_a", only_session(41), silence)
    check(source, state, 41)
    whole = ("made_up_a", "*", "", "no rows")
    assert whole in state.open

    result = check(source, state, 42)

    assert whole in keys(result.closed)


def test_a_series_finding_stays_open_while_its_column_has_no_rows(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", only_session(41), emptied())
    source.break_("made_up_a", only_session(42), lambda _, f: replace(f, columns={}))

    check(source, state, 41)
    result = check(source, state, 42)

    assert EMPTY in state.open
    assert result.closed == ()


def test_an_accept_closes_a_finding_silently(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(40), wrong_day())
    check(source, state, 40)

    result = check(source, state, 41, accepted=[accept("made_up_a", "wrong day")])

    assert result.closed == () and result.passed == () and result.new == ()
    assert result.findings == ()
    assert state.open == {}


def test_an_accept_closes_even_when_nothing_is_due(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(40), wrong_day())
    check(source, state, 40)
    source.queries.clear()

    check(source, state, 40, accepted=[accept("made_up_a", "wrong day")])

    assert state.open == {} and source.queries == []


def test_a_finding_of_a_table_no_longer_listed_closes(check):
    source, state = Fake(A, B), run.State()
    source.break_("made_up_b", from_(40), wrong_day())
    check(source, state, 40)

    result = check(source, state, 41, listed={"made_up_a": A})

    assert ("made_up_b", "AAA", "", "wrong day") in keys(result.closed)
    assert [key[3] for key in state.open] == ["unknown table"]


def test_a_tape_only_read_closes_no_group_finding(check):
    source, state = Fake(FIRES), run.State()
    check(source, state, 40, tape=range(40))
    source.break_("made_up_fires", only_session(41), wrong_day())
    check(source, state, 41, tape=range(40))  # no tape for 40 or 41 yet
    source.queries.clear()

    result = check(source, state, 41, tape=range(42))

    assert [q[3] for q in source.session_queries()] == [frozenset({"outcome"})] * 2
    assert result.closed == ()
    assert list(state.open) == [("made_up_fires", "AAA", "", "wrong day")]


def test_findings_of_a_listed_table_that_is_gone_stay_open(check):
    source, state = Fake(A, B), run.State()
    source.break_("made_up_b", from_(40), emptied())
    check(source, state, 40)
    del source.db["made_up_b"]

    result = check(source, state, 41)

    assert result.closed == ()
    assert ("made_up_b", "AAA", "price", "empty") in state.open


def test_a_not_checked_finding_outlives_a_good_read_of_an_older_session(check):
    source, state = Fake(FIRES), run.State()
    check(source, state, 40, tape=range(40))  # 40 has no tape yet
    source.fail = lambda _n, i, _o: RuntimeError() if i == 41 else None
    check(source, state, 41, tape=range(40))
    key = ("made_up_fires", "", "", "not checked")
    state.open[key].mailed = True
    source.queries.clear()

    result = check(source, state, 41, tape=range(41))  # 40's tape is read, then 41 fails again

    assert source.reads() == [40, 41]
    assert result.closed == () and result.new == ()
    assert keys(result.still_open) == [key]


def test_a_whole_table_finding_stays_open_while_the_table_has_no_rows(check):
    table = made_up("made_up_quiet", "events", must=())
    source, state = Fake(table), run.State()
    check(source, state, 40)
    source.break_("made_up_quiet", from_(41), lambda _, f: replace(f, groups={}, columns={}))
    check(source, state, 43)
    key = ("made_up_quiet", "*", "", "silent")
    assert list(state.open) == [key]

    # A restart drops the usual, so `silent` can't run: there is still nothing to pass it.
    result = check(source, state, 44, restarts=[restart("made_up_quiet", since=44)])

    assert result.findings == () and result.closed == ()
    assert list(state.open) == [key]


def test_a_finding_stays_open_and_its_series_unbuilt_while_its_column_restarts(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", from_(41), emptied())
    check(source, state, 41)
    source.fail = lambda _n, _i, only: RuntimeError() if only == {"price"} else None

    result = check(source, state, 42, restarts=[restart("made_up_a", "price", since=20)])

    assert result.closed == () and EMPTY in state.open
    assert ("AAA", "price") not in state.tables["made_up_a"].columns
    assert result.columns == {"made_up_a": 0}


def test_an_older_session_never_moves_a_findings_last_back(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", only_session(40), wrong_day())
    check(source, state, 40)
    source.break_("made_up_a", only_session(30), wrong_day())

    check(source, state, 40, refilled=(30, 30))

    entry = state.open[WRONG]
    assert (entry.last, entry.finding.session) == (day(40), day(40))


def test_an_unknown_table_is_the_same_finding_the_next_night(check):
    source, state = Fake(A), run.State()
    source.db["made_up_new"] = source.db["made_up_a"]
    check(source, state, 40)
    key = ("made_up_new", "", "", "unknown table")
    state.open[key].mailed = True

    result = check(source, state, 41)

    assert result.closed == () and result.new == ()
    assert keys(result.still_open) == [key]
    assert result.still_open[0].first == day(40)


# -- closing on proof -----------------------------------------------------------------

SIZE = ("made_up_a", "AAA", "price", "size")
FEW = ("made_up_a", "AAA", "", "few rows")
OCTOBER_ON = trading_days(date(2026, 10, 1), date(2026, 12, 4))
HALF_DAY = OCTOBER_ON.index(date(2026, 11, 27))


@pytest.mark.parametrize(
    ("second_night", "hides"),
    [
        pytest.param(stuck_at(), "frozen", id="also frozen"),
        pytest.param(nulled(), "empty", id="also mostly empty"),
    ],
)
def test_a_size_finding_stays_open_while_an_earlier_rule_hides_it(check, second_night, hides):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", only_session(41), resized())
    source.break_("made_up_a", only_session(42), second_night)
    assert keys(check(source, state, 41).new) == [SIZE]
    state.open[SIZE].mailed = True

    hidden = check(source, state, 42)

    assert hidden.closed == ()
    assert keys(hidden.still_open) == [SIZE]
    assert keys(hidden.new) == [(*SIZE[:3], hides)]  # and `size` is not mailed again
    assert keys(check(source, state, 43).closed) == sorted([SIZE, (*SIZE[:3], hides)])


def test_a_size_finding_stays_open_over_an_early_close(check):
    source, state = Fake(A), run.State()
    source.days = OCTOBER_ON
    check(source, state, HALF_DAY - 2)
    source.break_("made_up_a", only_session(HALF_DAY - 1), resized())
    assert keys(check(source, state, HALF_DAY - 1).new) == [SIZE]

    assert check(source, state, HALF_DAY).closed == ()
    assert SIZE in state.open

    assert keys(check(source, state, HALF_DAY + 1).closed) == [SIZE]


def test_few_rows_on_a_cme_table_stays_open_over_an_early_close(check):
    source, state = Fake(made_up("made_up_a", cut="cme")), run.State()
    source.days = OCTOBER_ON
    check(source, state, HALF_DAY - 2)
    source.break_("made_up_a", only_session(HALF_DAY - 1), thinned())
    assert keys(check(source, state, HALF_DAY - 1).new) == [FEW]

    assert check(source, state, HALF_DAY).closed == ()
    assert FEW in state.open

    assert keys(check(source, state, HALF_DAY + 1).closed) == [FEW]


def test_few_rows_stays_open_while_a_restart_of_the_whole_table_rebuilds(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", only_session(41), thinned())
    assert keys(check(source, state, 41).new) == [FEW]
    named = [restart("made_up_a", since=20)]

    assert check(source, state, 42, restarts=named).closed == ()
    assert FEW in state.open

    assert keys(check(source, state, 43, restarts=named).closed) == [FEW]


def test_a_seed_session_closes_nothing(check):
    source, state = Fake(A), run.State()
    source.fail = lambda _n, i, _o: RuntimeError() if i == 35 else None
    check(source, state, 40)  # the seed stops at 34, short of its end at 39
    source.fail = lambda *_: None
    source.break_("made_up_a", {30}, emptied())
    check(source, state, 34, refilled=(30, 30))  # a refilled session speaks, seed or not
    assert EMPTY in state.open

    result = check(source, state, 39)

    assert source.reads()[-5:] == [35, 36, 37, 38, 39]
    assert EMPTY not in keys(result.closed)
    assert EMPTY in state.open


def test_an_unknown_table_finding_outlasts_a_run_that_compares_no_tables(check):
    source, state = Fake(A), run.State()
    source.set_columns("made_up_unlisted")
    key = ("made_up_unlisted", "", "", "unknown table")
    check(source, state, 40)
    assert key in state.open

    result = check(source, state, 40)  # nothing due, so no column list is read

    assert result.closed == ()
    assert key in state.open


def test_a_waiting_restart_is_taken_by_its_own_tables_session(check):
    source, state = Fake(A, B), run.State()
    check(source, state, 40)

    check(source, state, 41, restarts=(restart("made_up_b", "price", since=41),))

    untouched = sessions_of(state.tables["made_up_a"].columns["AAA", "price"])
    assert len(untouched) > 2 and untouched[-2:] == [40, 41]
    assert sessions_of(state.tables["made_up_b"].columns["AAA", "price"]) == [41]


def test_a_read_of_an_older_session_leaves_a_later_failed_read_open(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.fail = lambda _n, i, _o: RuntimeError() if i == 41 else None
    check(source, state, 41)

    result = check(source, state, 40, refilled=(30, 30))  # only session 30 is read

    assert source.reads()[-1] == 30
    assert result.closed == () and result.passed == ()
    assert NOT_CHECKED in state.open


def test_a_finding_from_an_earlier_run_that_closes_twice_in_one_run_is_closed(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", {40, 42}, emptied())
    check(source, state, 40)

    result = check(source, state, 43)  # 41 passes, 42 raises it again, 43 passes

    assert keys(result.closed) == [EMPTY]
    assert result.passed == ()


def test_closed_and_raised_again_inside_one_run_is_one_finding(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", {41, 43}, emptied())

    result = check(source, state, 44)

    assert keys(result.passed) == [EMPTY]
    assert (result.passed[0].first, result.passed[0].last) == (day(41), day(43))
    assert result.new == () and result.closed == () and result.still_open == ()
    assert len(text.finding_lines(result.passed, result.columns)) == 1


def test_a_mailed_finding_closed_and_raised_again_in_one_run_stays_mailed(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.fail = lambda _n, i, _o: RuntimeError() if i == 41 else None
    check(source, state, 41)
    state.open[NOT_CHECKED].mailed = True
    source.fail = lambda _n, i, _o: RuntimeError() if i == 42 else None

    result = check(source, state, 42)  # 41 reads this time, and 42 does not

    assert result.closed == () and result.new == () and result.passed == ()
    assert keys(result.still_open) == [NOT_CHECKED]
    entry = result.still_open[0]
    assert (entry.first, entry.last, entry.mailed) == (day(41), day(42), True)


def test_no_finding_is_in_two_lists_after_a_long_catch_up(check):
    source = Fake(A, *NAMED, columns=("price", "volume"), groups=("AAA", "BBB"))
    state = run.State()
    check(source, state, 30)
    flapping = (
        (wrong_day("AAA"), 2),
        (wrong_day("BBB"), 3),
        (emptied("price"), 4),
        (emptied("volume", "BBB"), 5),
        (resized("volume"), 7),
        (thinned("BBB"), 3),
    )
    for edit, every in flapping:
        source.break_("made_up_a", {i for i in range(31, 61) if i % every == 0}, edit)
    # The first run stops at 43, at its failed read: this one is open then and passes in the next.
    source.break_("made_up_a", {43}, emptied("volume"))
    source.ratios_on = {i: {"SPX": (390, 390 if i % 3 else 5)} for i in range(31, 61)}
    source.traded = lambda i: ({"TSLA"}, {"TSLA"} if i % 25 == 0 else set(), set())
    source.fail = lambda _n, i, _o: RuntimeError() if i == 44 else None
    first = check(source, state, 45)
    for entry in state.open.values():
        entry.mailed = True
    source.fail = lambda _n, i, _o: RuntimeError() if i == 58 else None

    second = check(source, state, 60)

    for result in (first, second):
        lists = (result.new, result.passed, result.still_open, result.closed, result.on_trial)
        listed = [entry.finding.key for one in lists for entry in one]
        assert len(listed) == len(set(listed))
        assert len(result.findings) > 2 * len({finding.key for finding in result.findings})
    assert first.new and first.passed
    assert second.still_open and second.closed


def thin(size: float, column: str = "price", label: str = "AAA") -> Edit:
    """A column of eight values, too few for one night to raise its size."""
    few = {"rows": 8, "moments": 8, "zero": 0, "zero_moments": 0, "negative": 1}
    return lambda i, f: replace(f, columns={**f.columns, (label, column): col(i, size=size, **few)})


def sparse(values: int, size: float = 1.25) -> Edit:
    """A column of mostly empty rows, with `values` that are not."""
    few = {"empty": 390 - values, "zero": 0, "zero_moments": 0, "negative": 4}
    return lambda i, f: replace(
        f, columns={**f.columns, ("AAA", "price"): col(i, size=size, **few)}
    )


def test_a_size_finding_stays_open_over_a_night_too_thin_to_raise_it(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", {41, 43}, resized())
    source.break_("made_up_a", {42}, thin(100.0))
    check(source, state, 41)
    state.open[SIZE].mailed = True

    for night in (42, 43):
        result = check(source, state, night)
        assert result.new == result.closed == result.passed == ()
        assert keys(result.still_open) == [SIZE]


def test_a_sparse_columns_size_finding_stays_open_while_its_count_dips_under_ten(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", range(41), sparse(12))
    source.break_("made_up_a", {41, 43}, sparse(12, size=100.0))
    source.break_("made_up_a", {42}, sparse(9, size=100.0))
    check(source, state, 40)
    check(source, state, 41)
    state.open[SIZE].mailed = True

    for night in (42, 43):
        result = check(source, state, night)
        assert result.new == result.closed == result.passed == ()
        assert keys(result.still_open) == [SIZE]


def test_a_thin_night_at_the_usual_size_closes_a_size_finding(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", {41}, resized())
    source.break_("made_up_a", {42}, thin(1.25))
    check(source, state, 41)
    state.open[SIZE].mailed = True

    assert keys(check(source, state, 42).closed) == [SIZE]


def test_no_rows_closes_for_a_ticker_that_is_taken_off_must(check):
    source, state = Fake(A, groups=("AAA", "BBB")), run.State()
    source.break_("made_up_a", {40}, without_group("AAA"))
    check(source, state, 40)
    key = ("made_up_a", "AAA", "", "no rows")
    assert key in state.open

    result = check(source, state, 41, listed={"made_up_a": replace(A, must=())})

    assert keys(result.closed) == [key]


# -- what the run layer drops ----------------------------------------------------------


def test_a_column_its_table_now_ignores_closes_its_findings_silently(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(40), emptied())
    check(source, state, 40)
    assert EMPTY in state.open
    source.queries.clear()

    ignoring = {"made_up_a": replace(A, ignore={"price": "made up"})}
    result = check(source, state, 40, listed=ignoring)

    assert state.open == {} and source.queries == []
    assert result.closed == () and result.passed == ()


def test_a_tape_only_run_folds_no_table_by_the_columns_it_judged(check):
    source = Fake(FIRES, columns=("price", "volume"), groups=("AAA", "BBB"))
    state = run.State()
    source.break_("made_up_fires", only_session(40), emptied("price", "AAA"))
    source.break_("made_up_fires", only_session(40), emptied("volume", "BBB"))
    check(source, state, 40, tape=range(40))  # 40 waits for its tape
    assert len(state.open) == 2

    result = check(source, state, 40, tape=range(41))

    assert source.session_queries()[-1][3] == frozenset({"outcome"})
    assert result.columns == {}
    assert len(text.finding_lines(result.new, result.columns)) == 2


# -- on trial -------------------------------------------------------------------------


def trial_run(check):
    table = made_up("made_up_trial", must=("AAA", "BBB"), trial=True)
    source, state = Fake(table, groups=("AAA", "BBB")), run.State()
    check(source, state, 40)
    source.break_("made_up_trial", from_(41), resized())
    source.break_("made_up_trial", from_(41), without_group("BBB"))
    return source, state


def test_a_trial_table_keeps_size_on_trial_and_no_rows_in_new(check):
    source, state = trial_run(check)

    result = check(source, state, 41)

    assert keys(result.on_trial) == [("made_up_trial", "AAA", "price", "size")]
    assert keys(result.new) == [("made_up_trial", "BBB", "", "no rows")]
    assert result.still_open == () and result.passed == () and result.closed == ()
    assert sorted(keys(result.findings)) == keys(result.on_trial) + keys(result.new)


def test_clearing_trial_moves_the_open_finding_to_new(check):
    source, state = trial_run(check)
    check(source, state, 41)
    cleared = {"made_up_trial": replace(source.tables["made_up_trial"], trial=False)}

    result = check(source, state, 41, listed=cleared)

    assert result.on_trial == ()
    assert ("made_up_trial", "AAA", "price", "size") in keys(result.new)


def test_a_trial_finding_is_in_no_list_once_it_closes(check):
    source, state = trial_run(check)
    source.edits.clear()
    source.break_("made_up_trial", only_session(41), resized())

    passed = check(source, state, 42)

    assert passed.passed == () and passed.on_trial == () and passed.closed == ()
    assert keys(passed.findings) == [("made_up_trial", "AAA", "price", "size")]
    source.break_("made_up_trial", only_session(43), resized())
    check(source, state, 43)
    closed = check(source, state, 44)
    assert closed.closed == () and closed.on_trial == () and state.open == {}


# -- restarts -------------------------------------------------------------------------


def two_by_two(check, last: int = 40):
    source = Fake(A, columns=("price", "volume"), groups=("AAA", "BBB"))
    state = run.State()
    check(source, state, last)
    source.queries.clear()
    return source, state


def test_a_restart_empties_only_its_own_series_and_rereads_only_its_columns(check):
    source, state = two_by_two(check)

    result = check(source, state, 41, restarts=[restart("made_up_a", "price", "AAA", since=20)])

    reads = source.session_queries()
    assert reads[0] == ("session", "made_up_a", 41, None)
    assert reads[1:] == [("session", "made_up_a", i, frozenset({"price"})) for i in range(20, 42)]
    columns = state.tables["made_up_a"].columns
    assert sessions_of(columns["AAA", "price"]) == list(range(20, 42))
    untouched = list(range(12, 42))  # twenty healthy and ten recent
    assert sessions_of(columns["BBB", "price"]) == untouched
    assert sessions_of(columns["AAA", "volume"]) == untouched
    assert sessions_of(state.tables["made_up_a"].groups["AAA"]) == untouched
    assert len(state.restarts_done) == 1 and state.restarting == {}
    assert result.restarting == () and result.findings == ()


def test_a_finished_restart_is_not_run_again(check):
    source, state = two_by_two(check)
    named = [restart("made_up_a", "price", since=20)]
    check(source, state, 41, restarts=named)
    source.queries.clear()

    check(source, state, 42, restarts=named)

    assert source.reads() == [42]


def test_a_restart_with_no_column_drops_the_whole_total_only_when_it_names_no_group(check):
    for named, gone in (
        (restart("made_up_a", since=30), {"AAA", "BBB", "*"}),
        (restart("made_up_a", group="AAA", since=30), {"AAA"}),
        (restart("made_up_a", "price", since=30), set()),
    ):
        source, state = two_by_two(check)

        check(source, state, 41, restarts=[named])

        groups = state.tables["made_up_a"].groups
        assert {g for g, series in groups.items() if sessions_of(series)[0] == 30} == gone


def test_a_restart_stopped_after_twelve_sessions_carries_on_from_the_thirteenth(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.queries.clear()
    source.break_("made_up_a", from_(41), emptied())
    named = [restart("made_up_a", "price")]
    source.fail = budget(1 + 12)

    first = check(source, state, 41, restarts=named)

    assert source.reads() == [41, *range(12, 25)]
    (key,) = state.restarting
    assert state.restarting[key].judged == day(23)
    assert first.restarting == ("made_up_a · price since 2026-03-02: ran out of time",)
    assert first.stopped == "" and first.failed == () and first.left == ()
    assert first.findings == ()
    source.fail = budget(100)
    source.queries.clear()

    second = check(source, state, 42, restarts=named)

    assert source.reads() == [42, *range(24, 43)]
    assert second.findings == () and second.restarting == ()
    assert state.restarting == {} and state.restarts_done == {key}
    series = state.tables["made_up_a"].columns["AAA", "price"]
    assert sessions_of(series)[-2:] == [41, 42]


def test_while_restarting_a_group_still_raises_no_rows(check):
    source, state = two_by_two(check)
    source.break_("made_up_a", from_(41), without_group("AAA"))
    source.fail = lambda _n, _i, only: RuntimeError() if only == {"price"} else None

    result = check(source, state, 41, restarts=[restart("made_up_a", "price")])

    assert ("made_up_a", "AAA", "", "no rows") in keys(result.new)


def test_a_failed_restart_read_is_named_and_is_no_finding(check):
    source, state = two_by_two(check)
    source.fail = lambda _n, _i, only: RuntimeError("secret") if only == {"price"} else None

    result = check(
        source,
        state,
        41,
        restarts=[
            restart("made_up_a", "price", since=20),
            restart("made_up_a", "volume", since=20),
        ],
    )

    assert result.restarting == ("made_up_a · price since 2026-03-30: RuntimeError",)
    assert result.stuck == ("made_up_a · price since 2026-03-30",)
    assert result.failed == () and result.stopped == "" and result.findings == ()
    assert len(state.restarting) == 1 and len(state.restarts_done) == 1  # volume finished


@pytest.mark.parametrize(
    ("error", "reason"), [(OutOfTime, "ran out of time"), (ConnectionLost, "lost the database")]
)
def test_after_a_stop_in_a_restart_no_other_restart_starts(check, error, reason):
    source, state = two_by_two(check)
    source.fail = lambda _n, _i, only: error() if only == {"price"} else None

    result = check(
        source,
        state,
        41,
        restarts=[
            restart("made_up_a", "price", since=20),
            restart("made_up_a", "volume", since=20),
        ],
    )

    assert [q[3] for q in source.session_queries()] == [None, frozenset({"price"})]
    assert result.restarting == (
        f"made_up_a · price since 2026-03-30: {reason}",
        f"made_up_a · volume since 2026-03-30: {reason}",
    )
    assert result.stopped == ""


def test_a_run_stopped_in_its_tables_starts_no_restart(check):
    source, state = two_by_two(check)
    source.fail = lambda _n, i, _o: OutOfTime() if i == 41 else None

    result = check(source, state, 41, restarts=[restart("made_up_a", "price", since=20)])

    assert source.reads() == [41]
    assert result.restarting == ("made_up_a · price since 2026-03-30: ran out of time",)


def test_a_restart_rereads_tape_columns_up_to_tape_judged(check):
    source, state = Fake(FIRES), run.State()
    check(source, state, 40, tape=range(39))  # 39 and 40 have no tape yet
    source.queries.clear()

    check(
        source, state, 41, tape=range(39), restarts=[restart("made_up_fires", "outcome", since=36)]
    )

    assert source.session_queries()[1:] == [
        ("session", "made_up_fires", i, frozenset({"outcome"})) for i in range(36, 42)
    ]
    history = state.tables["made_up_fires"]
    assert sessions_of(history.columns["AAA", "outcome"]) == [36, 37, 38]
    assert history.tape_judged == day(38)


def test_a_restart_on_a_trimmed_table_only_drops(check):
    table = made_up("made_up_trimmed", keeps=(3, "days", "04:00"))
    source, state = Fake(table), run.State()
    check(source, state, 40)
    source.queries.clear()

    check(source, state, 41, restarts=[restart("made_up_trimmed", "price")])

    assert source.reads() == [41]
    assert state.restarting == {} and len(state.restarts_done) == 1
    assert sessions_of(state.tables["made_up_trimmed"].columns["AAA", "price"]) == [41]


def test_a_restart_of_a_table_never_judged_is_done_in_its_first_run(check):
    source, state = Fake(A), run.State()
    named = [restart("made_up_a", "price", since=35)]

    first = check(source, state, 40, restarts=named)

    assert first.restarting == () and len(state.restarts_done) == 1
    assert sessions_of(state.tables["made_up_a"].columns["AAA", "price"]) == list(range(35, 41))
    source.queries.clear()
    check(source, state, 41, restarts=named)
    assert source.reads() == [41]
    assert sessions_of(state.tables["made_up_a"].columns["AAA", "price"]) == list(range(35, 42))


def series_lists(state: run.State, table: str = "made_up_a") -> dict:
    """Per series, its healthy sessions, and its latest ones with their flags."""
    history = state.tables[table]
    every = {(group, ""): series for group, series in history.groups.items()} | history.columns
    return {
        key: (
            [SESSIONS.index(entry.session) for entry in series.healthy],
            [(SESSIONS.index(entry.session), entry.flagged) for entry in series.recent],
        )
        for key, series in every.items()
    }


def night_by_night(check, source: Fake, **kwargs) -> tuple[run.State, run.RunResult]:
    """A run for each night from 11 to 40, the sessions a first run on 40 seeds with. Each
    night's tape lands the night after, but for the first: a table with no tape judged would
    look `SEED_SESSIONS` sessions back for it, further than the seed."""
    state = run.State()
    since = dict.fromkeys([*source.tables, run.ETF_RATIO, run.TRADES_AND_FIRES], 11)
    for night in range(11, 41):
        tape = range(max(night, 12))
        result = check(source, state, night, since=since, tape=tape, **kwargs)
    return state, result


def in_a_new_unit(since: int) -> Fake:
    """`price` far larger from `since` on, and beside it a real fault: `volume` empty from 38."""
    source = Fake(A, columns=("price", "volume"))
    source.break_("made_up_a", from_(since), resized())
    source.break_("made_up_a", from_(38), emptied("volume"))
    return source


def test_a_first_run_judges_a_restarted_column_against_its_new_unit_only(check):
    source = Fake(A)
    source.break_("made_up_a", from_(25), resized())
    source.break_("made_up_a", from_(38), emptied())  # a real fault in the new unit
    named = [restart("made_up_a", "price", since=25)]

    result = check(source, run.State(), 40, since={"made_up_a": 11}, restarts=named)

    assert {found.rule for found in result.findings} == {"empty"}
    control = check(source, run.State(), 40, since={"made_up_a": 11})
    assert "size" in {found.rule for found in control.findings}


@pytest.mark.parametrize("seeded", [True, False], ids=["silent seed", "since given"])
@pytest.mark.parametrize("since", [5, 11, 25, 39, 40, 45])
def test_a_first_run_applies_a_restart_as_a_run_every_night_does(check, since, seeded):
    """`since` before the seeded sessions, on the first, among the silent ones, on the last
    silent one, on the last one and after it."""
    named = [restart("made_up_a", "price", since=since)]
    state = run.State()

    result = check(
        in_a_new_unit(since),
        state,
        40,
        restarts=named,
        since=None if seeded else {"made_up_a": 11},
    )
    nightly, last_night = night_by_night(check, in_a_new_unit(since), restarts=named)

    assert series_lists(state) == series_lists(nightly)
    assert sorted(state.open) == sorted(nightly.open)
    assert ("made_up_a", "AAA", "volume", "empty") in state.open
    assert "size" not in {found.rule for found in result.findings}
    assert state.restarts_done == nightly.restarts_done
    assert len(state.restarts_done) == (0 if since > 40 else 1)
    waits = (f"made_up_a · price since {day(45)}: waits for {day(45)}",)
    assert result.restarting == last_night.restarting == (waits if since > 40 else ())
    assert result.stuck == ()
    if not seeded:  # with nothing silent, the findings began on the same nights too
        assert [(e.first, e.last) for _, e in sorted(state.open.items())] == [
            (e.first, e.last) for _, e in sorted(nightly.open.items())
        ]


@pytest.mark.parametrize(
    "reads", [0, 10, 20], ids=["before any read", "before since", "after since"]
)
def test_a_first_run_out_of_time_still_applies_its_restart(check, reads):
    named = [restart("made_up_a", "price", since=25)]
    whole, state = run.State(), run.State()
    check(in_a_new_unit(25), whole, 40, restarts=named)
    source = in_a_new_unit(25)
    source.fail = budget(reads)  # sessions 11 on, one read each

    first = check(source, state, 40, restarts=named)

    assert first.stopped == "ran out of time"
    waits = (f"made_up_a · price since {day(25)}: waits for {day(25)}",)
    assert first.restarting == (() if reads == 20 else waits)
    assert first.stuck == ()
    source.fail = lambda *_: None
    second = check(source, state, 40, restarts=named)
    assert second.restarting == ()
    assert series_lists(state) == series_lists(whole)
    assert sorted(state.open) == sorted(whole.open)


@pytest.mark.parametrize("seeded", [True, False], ids=["silent seed", "since given"])
@pytest.mark.parametrize("column", ["outcome", "price", None])
def test_a_first_run_applies_a_restart_to_tape_columns_as_every_night_does(check, column, seeded):
    def source() -> Fake:
        made = Fake(FIRES)
        for name in ("price", "outcome") if column is None else (column,):
            made.break_("made_up_fires", from_(25), resized(name))
        return made

    named = [restart("made_up_fires", column, since=25)]
    state = run.State()

    result = check(
        source(),
        state,
        40,
        tape=range(40),
        restarts=named,
        since=None if seeded else {"made_up_fires": 11},
    )
    nightly, _ = night_by_night(check, source(), restarts=named)

    assert series_lists(state, "made_up_fires") == series_lists(nightly, "made_up_fires")
    assert state.open == nightly.open == {}
    assert result.findings == () and result.restarting == ()
    assert state.restarts_done == nightly.restarts_done != set()


def test_a_restart_from_the_last_judged_session_reads_it_again(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.queries.clear()

    check(source, state, 41, restarts=[restart("made_up_a", "price", since=40)])

    assert source.reads() == [41, 40, 41]
    assert sessions_of(state.tables["made_up_a"].columns["AAA", "price"]) == [40, 41]


def test_a_restart_from_the_session_about_to_be_judged_reads_nothing_again(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.queries.clear()

    check(source, state, 41, restarts=[restart("made_up_a", "price", since=41)])

    assert source.reads() == [41]
    assert sessions_of(state.tables["made_up_a"].columns["AAA", "price"]) == [41]
    assert state.restarting == {} and len(state.restarts_done) == 1


def test_a_restart_from_the_last_session_of_a_lagging_table_waits_a_night(check):
    table = made_up("made_up_late", lag=1)
    source, state = Fake(table), run.State()
    check(source, state, 40)  # judged up to 39
    named = [restart("made_up_late", "price", since=41)]
    source.queries.clear()

    waiting = check(source, state, 41, restarts=named)  # 40 is the last it can judge

    since = day(41).isoformat()
    assert waiting.restarting == (f"made_up_late · price since {since}: waits for {since}",)
    assert waiting.stuck == () and state.restarts_done == set()
    series = state.tables["made_up_late"].columns["AAA", "price"]
    assert sessions_of(series) == list(range(11, 41))

    started = check(source, state, 42, restarts=named)

    assert sessions_of(state.tables["made_up_late"].columns["AAA", "price"]) == [41]
    assert started.restarting == () and len(state.restarts_done) == 1
    assert source.reads() == [40, 41]  # nothing is read again


def test_a_restart_drops_its_series_right_before_the_first_session_from_since(check):
    source, state = two_by_two(check)
    source.break_("made_up_a", only_session(41), emptied())

    result = check(source, state, 44, restarts=[restart("made_up_a", "price", "AAA", since=42)])

    columns = state.tables["made_up_a"].columns
    assert sessions_of(columns["AAA", "price"]) == [42, 43, 44]
    assert sessions_of(columns["BBB", "price"]) == list(range(15, 45))
    assert source.reads() == [41, 42, 43, 44]
    assert result.restarting == () and len(state.restarts_done) == 1
    # 41 was judged against the old series, and the new one is too young to pass it.
    assert keys(result.new) == [EMPTY]


@pytest.mark.parametrize(
    "table",
    [
        pytest.param(A, id="a table that keeps its rows"),
        pytest.param(replace(A, keeps=(3, "days", "04:00")), id="a trimmed one"),
    ],
)
def test_a_restart_with_a_since_still_to_come_drops_nothing(check, table):
    source, state = Fake(table), run.State()
    check(source, state, 40)
    named = [restart("made_up_a", "price", since=50)]

    result = check(source, state, 41, restarts=named)

    since = day(50).isoformat()
    assert result.restarting == (f"made_up_a · price since {since}: waits for {since}",)
    assert result.stuck == ()
    assert sessions_of(state.tables["made_up_a"].columns["AAA", "price"]) == list(range(12, 42))
    assert state.restarting == {} and state.restarts_done == set()
    source.queries.clear()
    check(source, state, 41, restarts=named)
    assert source.queries == []  # a waiting restart has nothing to ask for


def test_a_restart_of_a_name_that_is_not_checked_is_named(check):
    result = check(Fake(A), run.State(), 40, restarts=[restart("made_up_nothing")])

    assert result.restarting == ("made_up_nothing since 2026-03-02: not a checked table",)


def test_an_unfinished_restart_asks_for_columns_when_nothing_else_is_due(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    named = [restart("made_up_a", "price")]
    source.fail = lambda _n, _i, only: RuntimeError() if only else None
    check(source, state, 40, restarts=named)
    source.queries.clear()
    source.fail = lambda *_: None

    check(source, state, 40, restarts=named)

    assert source.queries[0] == ("columns",)
    assert source.reads() == list(range(11, 41))
    assert state.restarting == {}


# -- sessions from before a restart's since --------------------------------------------

TAPED = made_up("made_up_taped", tape_columns=("outcome",))


def mostly_empty(column: str = "price") -> Edit:
    """Four rows in five with no value: far above healthy, and no dead column."""
    return lambda i, f: replace(f, columns={**f.columns, ("AAA", column): col(i, empty=312)})


def breaks_again_at_66(check, source, state, table: str, column: str, named, **kwargs) -> bool:
    """Whether a column that goes back to how it was, from session 66 on, is found so on 66."""
    source.break_(table, from_(66), mostly_empty(column))
    check(source, state, 65, restarts=named, **kwargs)
    result = check(source, state, 66, restarts=named, **kwargs)
    return (table, "AAA", column, "empty") in keys(result.findings)


def test_a_late_tape_from_before_since_stays_out_of_the_restarted_series(check):
    source, state = Fake(TAPED), run.State()
    source.break_("made_up_taped", range(41), mostly_empty("outcome"))  # how it was before
    named = [restart("made_up_taped", "outcome", since=41)]
    check(source, state, 40, tape=range(40))  # 40's tape is late
    check(source, state, 41, tape=range(40), restarts=named)  # 41 is judged, and it drops

    check(source, state, 42, tape=range(43), restarts=named)  # now 40's tape is read

    history = state.tables["made_up_taped"]
    assert source.reads()[-3:] == [40, 41, 42]
    assert sessions_of(history.columns["AAA", "outcome"]) == [41, 42]
    assert history.tape_judged == day(42)
    taped = {"tape": range(67)}
    assert breaks_again_at_66(check, source, state, "made_up_taped", "outcome", named, **taped)


@pytest.mark.parametrize("column", ["price", None])
def test_a_refill_from_before_since_stays_out_of_the_restarted_series(check, column):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", range(41), mostly_empty())  # how it was before
    named = [restart("made_up_a", column, since=41)]
    check(source, state, 40)
    check(source, state, 42, restarts=named)

    result = check(source, state, 42, restarts=named, refilled=(31, 40))

    history = state.tables["made_up_a"]
    assert source.reads()[-10:] == list(range(31, 41))
    assert result.findings == ()
    assert sessions_of(history.columns["AAA", "price"]) == [41, 42]
    for label in ("AAA", "*"):
        sessions = sessions_of(history.groups[label])
        if column is None:  # the restart names the groups too
            assert sessions == [41, 42]
        else:
            assert sessions == list(range(13, 43))
    assert history.judged == day(42)
    assert breaks_again_at_66(check, source, state, "made_up_a", "price", named)


def test_a_refilled_session_from_before_since_with_no_rows_is_still_reported(check):
    source, state = Fake(A), run.State()
    named = [restart("made_up_a", since=41)]
    check(source, state, 40)
    check(source, state, 42, restarts=named)
    source.break_("made_up_a", {35}, lambda i, f: replace(f, groups={}, columns={}))

    result = check(source, state, 42, restarts=named, refilled=(35, 35))

    assert ("made_up_a", "*", "", "no rows") in keys(result.new)


def test_a_refill_during_a_reread_leaves_nothing_behind(check):
    source, state = Fake(A, groups=("AAA", "BBB")), run.State()
    source.break_("made_up_a", from_(41), without_group("BBB"))  # gone for good
    named = [restart("made_up_a", since=41)]
    check(source, state, 45)
    source.fail = budget(1)  # night 46 is read, and the reread stops before its first
    check(source, state, 46, restarts=named)
    assert state.restarting
    source.fail = lambda *_: None

    check(source, state, 46, restarts=named, refilled=(31, 40))

    assert state.restarting == {}
    assert "BBB" not in state.tables["made_up_a"].groups
    assert ("BBB", "price") not in state.tables["made_up_a"].columns


def test_a_later_restarts_reread_keeps_out_what_an_earlier_one_dropped(check):
    source, state = Fake(A, columns=("price", "volume")), run.State()
    first = restart("made_up_a", "price", since=50)
    check(source, state, 52)
    check(source, state, 53, restarts=[first])

    check(source, state, 54, restarts=[first, restart("made_up_a", since=30)])

    columns = state.tables["made_up_a"].columns
    assert sessions_of(columns["AAA", "price"]) == list(range(50, 55))
    assert sessions_of(columns["AAA", "volume"]) == list(range(30, 55))


@pytest.mark.parametrize("since", [44, 47], ids=["read again at once", "waiting until 47"])
def test_a_restart_added_during_another_ones_reread_is_kept_out_of_it_too(check, since):
    source, state = Fake(A, columns=("price", "volume")), run.State()
    whole = restart("made_up_a", since=30)
    check(source, state, 45)
    source.fail = budget(1 + 12)  # night 46, then 30 to 41 of the re-read
    check(source, state, 46, restarts=[whole])
    source.fail = lambda *_: None
    both = [whole, restart("made_up_a", "price", since=since)]

    check(source, state, 47, restarts=both)

    columns = state.tables["made_up_a"].columns
    assert state.restarting == {}
    assert sessions_of(columns["AAA", "price"]) == list(range(since, 48))
    assert sessions_of(columns["AAA", "volume"]) == list(range(30, 48))


def test_a_restart_on_another_table_leaves_a_reread_where_it_was(check):
    source, state = Fake(A, B), run.State()
    first = restart("made_up_b", since=30)
    check(source, state, 45)
    source.fail = budget(2 + 12)  # night 46 of both tables, then 30 to 41 of the re-read
    check(source, state, 46, restarts=[first])
    (key,) = state.restarting
    source.fail = lambda _n, i, _o: OutOfTime() if i < 47 else None  # the re-read waits

    check(source, state, 47, restarts=[first, restart("made_up_a", since=47)])

    assert state.restarting[key].judged == day(41)


def test_a_restart_leaves_another_tables_refill_alone(check):
    source, state = Fake(A, B), run.State()
    named = [restart("made_up_b", since=41)]
    check(source, state, 40)
    check(source, state, 42, restarts=named)

    check(source, state, 42, restarts=named, refilled=(35, 35))

    assert 35 in sessions_of(state.tables["made_up_a"].columns["AAA", "price"])
    assert 35 not in sessions_of(state.tables["made_up_b"].columns["AAA", "price"])


# -- refilled -------------------------------------------------------------------------


def test_refilled_sessions_are_judged_last_and_against_the_rest(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", range(30, 33), emptied())

    result = check(source, state, 40, refilled=(30, 32))

    assert source.reads() == [*range(11, 30), *range(33, 41), 30, 31, 32]
    assert [(f.key, f.session) for f in result.findings] == [(EMPTY, day(i)) for i in (30, 31, 32)]
    assert state.tables["made_up_a"].judged == day(40)


def test_a_refilled_session_is_kept_once_and_every_series_stays_in_date_order(check):
    source, state = Fake(FIRES), run.State()
    source.break_("made_up_fires", range(25, 28), emptied())
    source.break_("made_up_fires", range(25, 28), emptied("outcome"))
    check(source, state, 40, tape=range(41))
    source.edits.clear()  # the backfill repaired them
    source.queries.clear()

    result = check(source, state, 40, tape=range(41), refilled=(25, 27))

    assert source.reads() == [25, 26, 27]
    assert [q[3] for q in source.session_queries()] == [None] * 3
    history = state.tables["made_up_fires"]
    for series in history.groups.values():
        assert sessions_of(series) == list(range(11, 41))
    for series in history.columns.values():  # the seed's finding on 25 cost the nights that waited
        assert sessions_of(series) == [*range(11, 16), *range(25, 41)]
    assert not any(e.flagged for s in history.columns.values() for e in (*s.healthy, *s.recent))
    assert (history.judged, history.tape_judged) == (day(40), day(40))
    assert result.findings == ()


def test_a_refill_closes_nothing_raised_later(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", only_session(40), wrong_day())
    check(source, state, 40)

    result = check(source, state, 40, refilled=(30, 32))

    assert result.closed == ()
    assert list(state.open) == [WRONG]


def test_a_refill_of_the_session_that_raised_it_closes_it(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", only_session(40), wrong_day())
    check(source, state, 40)
    source.edits.clear()

    result = check(source, state, 40, refilled=(40, 40))

    assert keys(result.closed) == [WRONG]


# -- unknown tables -------------------------------------------------------------------


def test_unknown_table_both_ways_and_each_closes(check, lists):
    gone = made_up("made_up_gone")
    source, state = Fake(A, gone), run.State()
    del source.db["made_up_gone"]
    source.db["made_up_new"] = source.db["made_up_a"]

    first = check(source, state, 40)

    new_key = ("made_up_new", "", "", "unknown table")
    gone_key = ("made_up_gone", "", "", "unknown table")
    assert keys(first.new) == [gone_key, new_key]
    assert [f.note for f in first.findings] == [
        "listed but not in the database",
        "in the database but in neither list",
    ]
    assert all(f.session == day(40) for f in first.findings)

    lists["made_up_new"] = "no writer yet"
    result = check(source, state, 41, listed={"made_up_a": A})

    assert keys(result.closed) == [gone_key, new_key]
    assert state.open == {}


def test_not_checked_and_unknown_table_are_never_silent(check):
    source, state = Fake(A), run.State()
    source.db["made_up_new"] = source.db["made_up_a"]
    source.fail = lambda _n, i, _o: RuntimeError() if i == 15 else None

    result = check(source, state, 40)

    assert [(f.rule, f.session) for f in result.findings] == [
        ("unknown table", day(40)),
        ("not checked", day(15)),
    ]


# -- the named rules ------------------------------------------------------------------

RATIO = ("index_candles_1m", "SPX", "close", "index is a multiple of its ETF")
RATIO_NOT_CHECKED = ("index_candles_1m", "ETF ratio", "", "not checked")
PAIRS_NOT_CHECKED = ("ws_option_trades", "trades and fires", "", "not checked")


def named_run(check, last: int = 40, **kwargs):
    source, state = Fake(A, *NAMED), run.State()
    return source, state, check(source, state, last, **kwargs)


def test_two_missed_nights_read_both_days_of_the_named_rules(check):
    source, state, _ = named_run(check)
    assert source.asked("ratio") == list(range(11, 41))
    assert source.asked("pairs") == list(range(11, 41))
    assert [q[0] for q in source.queries][:3] == ["columns", "ratio", "ratio"]
    source.queries.clear()

    check(source, state, 42)

    assert source.asked("ratio") == [41, 42]
    assert source.asked("pairs") == [41, 42]
    assert (state.ratio_judged, state.pairs_judged) == (day(42), day(42))


def test_a_trimmed_trades_day_is_passed_over(check):
    source, state, _ = named_run(check)
    source.queries.clear()
    source.trimmed = {("ws_option_trades", 41)}

    check(source, state, 42)

    assert source.asked("pairs") == [42]
    assert source.asked("ratio") == [41, 42]
    assert [p.session for p in state.pairs][-2:] == [day(40), day(42)]


def test_the_twenty_first_day_drops_the_first(check):
    source, state, _ = named_run(check)
    assert [p.session for p in state.pairs] == [day(i) for i in range(21, 41)]

    check(source, state, 41)

    assert [p.session for p in state.pairs] == [day(i) for i in range(22, 42)]


def test_a_second_run_on_the_same_session_adds_no_day(check):
    source, state, _ = named_run(check)
    before = list(state.pairs)
    source.queries.clear()

    check(source, state, 40)

    assert state.pairs == before and source.queries == []


def test_a_day_already_held_is_not_added_again(check):
    source, state, _ = named_run(check)
    state.pairs_judged = day(39)

    check(source, state, 40)

    assert [p.session for p in state.pairs] == [day(i) for i in range(21, 41)]


def test_a_failed_ratio_query_is_not_checked_and_the_pairs_and_tables_still_run(check):
    source, state, _ = named_run(check)
    source.queries.clear()
    source.ratio_errors[41] = errors.QueryCanceled()

    result = check(source, state, 42)

    assert [(f.key, f.note) for f in result.findings] == [(RATIO_NOT_CHECKED, "QueryCanceled")]
    assert state.ratio_judged == day(40)
    assert source.asked("ratio") == [41]
    assert source.asked("pairs") == [41, 42]
    assert result.judged["made_up_a"] == (day(41), day(42))
    assert result.failed == ()
    source.ratio_errors.clear()
    fixed = check(source, state, 43)
    assert keys(fixed.closed) == [RATIO_NOT_CHECKED]


def test_a_failed_pairs_query_is_not_checked_and_closes_on_the_next_good_read(check):
    source, state, _ = named_run(check)
    source.queries.clear()
    source.pair_errors[41] = RuntimeError()

    result = check(source, state, 42)

    assert [f.key for f in result.findings] == [PAIRS_NOT_CHECKED]
    assert state.pairs_judged == day(40)
    assert result.judged["made_up_a"] == (day(41), day(42))
    source.pair_errors.clear()
    assert keys(check(source, state, 43).closed) == [PAIRS_NOT_CHECKED]


def test_the_first_ratio_run_can_raise_only_for_the_last_session(check):
    source, state = Fake(A, *NAMED), run.State()
    source.ratios = {"SPX": (390, 390)}

    result = check(source, state, 40)

    assert [(f.key, f.session) for f in result.findings] == [(RATIO, day(40))]


def test_the_first_ratio_run_stays_silent_across_two_nights(check):
    source, state = Fake(A, *NAMED), run.State()
    source.ratios = {"SPX": (390, 390)}
    source.ratio_errors[20] = RuntimeError()
    check(source, state, 40)
    assert state.ratio_judged == day(19)
    source.ratio_errors.clear()

    result = check(source, state, 41)

    assert [(f.key, f.session) for f in result.findings] == [(RATIO, day(40)), (RATIO, day(41))]


def test_since_starts_the_named_rules_and_silences_nothing(check):
    source, state = Fake(A, *NAMED), run.State()
    source.ratios = {"SPX": (390, 390)}

    result = check(source, state, 40, since={"ETF ratio": 38, "trades and fires": 39})

    assert source.asked("ratio") == [38, 39, 40]
    assert source.asked("pairs") == [39, 40]
    assert [f.session for f in result.findings] == [day(38), day(39), day(40)]


@pytest.mark.parametrize(
    "says_nothing",
    [pytest.param({}, id="no ratios"), pytest.param({"SPX": (29, 29)}, id="too few minutes")],
)
def test_a_ratio_finding_closes_only_on_a_session_the_index_passes(check, says_nothing):
    source, state = Fake(A, *NAMED), run.State()
    source.ratios = {"SPX": (390, 390)}
    check(source, state, 40)
    source.ratios = says_nothing

    assert check(source, state, 41).closed == ()
    assert RATIO in state.open

    source.ratios = {"SPX": (390, 5)}

    assert keys(check(source, state, 42).closed) == [RATIO]


def test_a_ticker_with_no_fires_is_found_on_the_twentieth_day_and_closes_when_it_fires(check):
    source, state = Fake(A, *NAMED), run.State()
    source.traded = lambda i: ({"TSLA"}, {"TSLA"} if i == 31 else set(), set())
    since = {"trades and fires": 11}
    lottery = ("lottery_finder_fires", "TSLA", "", "input without output")
    boom = ("silent_boom_alerts", "TSLA", "", "input without output")

    assert check(source, state, 29, since=since).findings == ()  # nineteen days
    found = check(source, state, 30, since=since)
    assert keys(found.new) == [lottery, boom]
    assert found.new[0].first == day(30)

    fired = check(source, state, 31)

    assert keys(fired.closed) == [lottery]
    assert list(state.open) == [boom]


def test_pairs_judge_once_after_the_days_are_added(check):
    source, state = Fake(A, *NAMED), run.State()
    source.traded = lambda _: ({"TSLA"}, set(), set())

    result = check(source, state, 40)

    assert [(f.table, f.session) for f in result.findings] == [
        ("lottery_finder_fires", day(40)),
        ("silent_boom_alerts", day(40)),
    ]


def test_a_pairs_finding_stays_open_while_fewer_than_twenty_days_are_held(check):
    source, state = Fake(A, *NAMED), run.State()
    source.traded = lambda _: ({"TSLA"}, set(), set())
    check(source, state, 40)
    state.pairs = []  # a history file older than the open findings

    result = check(source, state, 41)

    assert result.closed == ()
    assert len(state.open) == 2


def test_a_pairs_finding_stays_open_over_a_day_without_trades(check):
    source, state = Fake(A, *NAMED), run.State()
    source.traded = lambda i: (
        set() if i == 41 else {"TSLA"},
        {"TSLA"} if i == 42 else set(),
        set(),
    )
    lottery = ("lottery_finder_fires", "TSLA", "", "input without output")
    boom = ("silent_boom_alerts", "TSLA", "", "input without output")
    assert keys(check(source, state, 40).new) == [lottery, boom]

    assert check(source, state, 41).closed == ()
    assert len(state.open) == 2

    fired = check(source, state, 42)

    assert keys(fired.closed) == [lottery]
    assert list(state.open) == [boom]


def test_a_run_over_some_tables_runs_neither_named_rule_nor_unknown_table(check):
    source, state = Fake(A, B), run.State()
    source.db["made_up_new"] = source.db["made_up_a"]

    result = check(source, state, 40, only={"made_up_a": A})

    assert source.asked("ratio") == [] and source.asked("pairs") == []
    assert result.findings == () and source.order() == ["made_up_a"]


# -- what a run hands back ------------------------------------------------------------


def test_findings_leave_out_accepted_ones(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(40), wrong_day())

    result = check(source, state, 40, accepted=[accept("made_up_a", "wrong day")])

    assert result.findings == () and state.open == {}


def test_judged_counts_tables_and_columns_counts_different_names(check):
    source, state = Fake(FIRES, columns=("price", "volume"), groups=("AAA", "BBB")), run.State()

    result = check(source, state, 40, tape=range(41))

    assert result.judged == {"made_up_fires": tuple(day(i) for i in range(11, 41))}
    assert result.columns == {"made_up_fires": 3}
    assert set(result.seconds) == {"made_up_fires"}


def test_columns_without_history_counts_those_no_group_has_five_healthy_sessions_of(check):
    source, state = Fake(A, columns=("price", "volume"), groups=("AAA", "BBB")), run.State()

    young = check(source, state, 40, since={"made_up_a": 28})  # 13 sessions: 3 healthy
    assert young.columns_without_history == 2

    source.group_labels = ("AAA", "BBB", "CCC")  # one group with history is enough
    grown = check(source, state, 45)

    assert grown.columns_without_history == 0


def test_seconds_per_table_include_its_restart(check, monkeypatch):
    source, state = two_by_two(check)
    ticks = itertools.count()
    monkeypatch.setattr(run, "monotonic", lambda: float(next(ticks)))

    result = check(source, state, 41, restarts=[restart("made_up_a", "price", since=20)])

    assert result.seconds == {"made_up_a": 2.0}


# -- a night that proves nothing -------------------------------------------------------

ZERO = ("made_up_a", "AAA", "price", "zero")
FROZEN = ("made_up_a", "AAA", "price", "frozen")
DEAD = ("made_up_a", "AAA", "price", "dead column")


def priced(figures: Callable[[int], ColumnFigures]) -> Edit:
    """AAA's price column as `figures` makes it."""
    return lambda i, f: replace(f, columns={**f.columns, ("AAA", "price"): figures(i)})


def ten_a_moment(i: int, **changes) -> ColumnFigures:
    """A healthy column with ten rows at each moment and no moment that is all zero."""
    return col(i, **{"rows": 3900, "zero_moments": 0} | changes)


def flat(i: int, **changes) -> ColumnFigures:
    """One value all day, its sum new each day."""
    stuck = {"zero": 0, "negative": 0, "zero_moments": 0, "low": 1.0, "high": 1.0}
    return col(i, **stuck | {"total": float(i)} | changes)


def stays_open(check, source, state, key, sessions, **kwargs) -> None:
    """A run for each of `sessions` leaves `key` open, and has nothing new to mail."""
    state.open[key].mailed = True
    for i in sessions:
        result = check(source, state, i, **kwargs)
        assert key in keys(result.still_open), i


def test_a_zero_finding_stays_open_though_a_thin_night_misses_it(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(0), priced(ten_a_moment))
    source.break_("made_up_a", from_(41), priced(lambda i: ten_a_moment(i, zero_moments=1)))
    thin = {"rows": 300, "moments": 39, "zero_moments": 1}
    source.break_("made_up_a", only_session(45), priced(lambda i: ten_a_moment(i, **thin)))
    check(source, state, 40)
    assert keys(check(source, state, 41).new) == [ZERO]

    stays_open(check, source, state, ZERO, range(42, 76))


@pytest.mark.parametrize(
    ("usual", "fault", "thin"),
    [
        pytest.param(
            {},
            {"zero_moments": 1},
            {"rows": 300, "moments": 39, "zero_moments": 1},
            id="one all-zero moment",
        ),
        pytest.param(
            {"zero_moments": 1},
            {"zero_moments": 200},
            {"rows": 39, "negative": 4, "moments": 39, "zero_moments": 20},
            id="the share of moments",
        ),
    ],
)
def test_a_thin_night_that_still_has_the_zero_moments_closes_nothing(check, usual, fault, thin):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(0), priced(lambda i: ten_a_moment(i, **usual)))
    source.break_("made_up_a", {41, 43}, priced(lambda i: ten_a_moment(i, **usual | fault)))
    source.break_("made_up_a", only_session(42), priced(lambda i: ten_a_moment(i, **usual | thin)))
    check(source, state, 40)
    assert keys(check(source, state, 41).new) == [ZERO]

    stays_open(check, source, state, ZERO, (42, 43))

    assert keys(check(source, state, 44).closed) == [ZERO]


def test_a_frozen_finding_stays_open_through_thin_stuck_nights(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(41), priced(flat))
    source.break_("made_up_a", {42, 43, 44}, priced(lambda i: flat(i, rows=8, moments=8)))
    check(source, state, 40)
    assert keys(check(source, state, 41).new) == [FROZEN]

    # Were those three healthy, `frozen` would switch itself off 10 sessions later.
    stays_open(check, source, state, FROZEN, range(42, 61))


def test_the_night_that_closes_a_finding_can_become_healthy(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", only_session(41), resized())
    check(source, state, 40)
    check(source, state, 41)
    assert keys(check(source, state, 42).closed) == [SIZE]

    check(source, state, 53)

    healthy = state.tables["made_up_a"].columns["AAA", "price"].healthy
    found = [SESSIONS.index(entry.session) for entry in healthy]
    assert 41 not in found and 42 in found


def test_only_the_findings_own_table_is_barred(check):
    source, state = Fake(A, B), run.State()
    check(source, state, 40)
    finding = Finding("made_up_a", "AAA", "", "silent", day(43), "")  # never passes on a feed
    state.open[finding.key] = run.OpenFinding(finding, day(43), day(43))

    check(source, state, 43)

    assert marked(state.tables["made_up_a"])["AAA", "price"] == list(range(34, 44))
    assert marked(state.tables["made_up_b"])["AAA", "price"] == []


def test_a_tape_run_keeps_its_sessions_off_the_healthy_list_too(check):
    source, state = Fake(FIRES), run.State()
    check(source, state, 40, tape=range(41))
    finding = Finding("made_up_fires", "AAA", "outcome", "never negative", day(40), "")
    state.open[finding.key] = run.OpenFinding(finding, day(40), day(40))  # unsigned: no pass

    check(source, state, 41, tape=range(42))

    got = marked(state.tables["made_up_fires"])
    assert got["AAA", "outcome"] == list(range(32, 42))
    assert got["AAA", "price"] == []


@pytest.mark.parametrize(
    "since", [pytest.param(41, id="re-read at once"), pytest.param(46, id="waits for its date")]
)
@pytest.mark.parametrize(
    ("edit", "key", "column"),
    [
        pytest.param(resized(), SIZE, "price", id="a column"),
        pytest.param(thinned(), FEW, None, id="the whole table"),
    ],
)
def test_a_finding_left_open_over_a_restart_can_still_close(check, edit, key, column, since):
    # The restarted series has no history, and the finding can only close once it has some.
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(41), edit)  # for good, which the restart then says
    check(source, state, 40)
    check(source, state, 44)
    assert key in state.open
    named = [restart("made_up_a", column, since=since)]

    for i in range(45, 71):
        check(source, state, i, restarts=named)

    assert key not in state.open


def test_the_nights_of_an_accepted_finding_become_healthy(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(41), resized())
    accepted = [accept("made_up_a", "size", "price")]
    check(source, state, 40, accepted=accepted)

    check(source, state, 55, accepted=accepted)

    healthy = state.tables["made_up_a"].columns["AAA", "price"].healthy
    assert [SESSIONS.index(entry.session) for entry in healthy][-5:] == [41, 42, 43, 44, 45]


@pytest.mark.parametrize(
    ("changes", "sessions", "key"),
    [
        pytest.param(
            {"last_min": 810},  # 13:30 ET
            range(HALF_DAY - 2, HALF_DAY + 2),
            ("made_up_a", "AAA", "", "stopped early"),
            id="rows stop at 13:30 ET every day",
        ),
        pytest.param(
            {"rows": 156}, range(HALF_DAY - 1, HALF_DAY + 2), FEW, id="two fifths of the rows"
        ),
    ],
)
def test_a_fault_that_a_shortened_day_hides_stays_open(check, changes, sessions, key):
    source, state = Fake(A), run.State()
    source.days = OCTOBER_ON

    def short(i, f):
        return replace(f, groups={"AAA": rows(i, **changes)})

    source.break_("made_up_a", sessions, short)
    check(source, state, sessions[0] - 1)
    assert keys(check(source, state, sessions[0]).new) == [key]

    stays_open(check, source, state, key, sessions[1:])


def test_an_empty_sample_window_stays_open_over_an_early_close(check):
    source, state = Fake(made_up("made_up_a", sampled=True)), run.State()
    source.days = OCTOBER_ON
    source.break_("made_up_a", {HALF_DAY - 1}, lambda i, f: replace(f, empty_windows=1))
    check(source, state, HALF_DAY - 2)
    key = ("made_up_a", "*", "", "no rows")
    assert keys(check(source, state, HALF_DAY - 1).new) == [key]

    assert check(source, state, HALF_DAY).closed == ()
    assert key in state.open

    assert keys(check(source, state, HALF_DAY + 1).closed) == [key]


def test_a_dead_column_stays_open_over_an_all_empty_night(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", range(41), priced(zero_col))
    source.break_("made_up_a", only_session(41), emptied())
    assert keys(check(source, state, 40).new) == [DEAD]

    stays_open(check, source, state, DEAD, (41,))

    def one_value_back(i):
        return replace(zero_col(i), zero=389, high=5.0, total=5.0)

    source.break_("made_up_a", only_session(42), priced(one_value_back))
    assert keys(check(source, state, 42).closed) == [DEAD]


def test_a_true_false_column_stuck_false_stays_open_over_thin_nights(check):
    source, state = Fake(A), run.State()

    def boolean(i, f):
        return replace(f, booleans=frozenset(("price",)))

    source.break_("made_up_a", from_(0), boolean)
    source.break_("made_up_a", range(47), priced(zero_col))

    def thin(i):
        return replace(zero_col(i), rows=8, zero=8, moments=8, zero_moments=8)

    source.break_("made_up_a", range(41, 47), priced(thin))
    assert keys(check(source, state, 40).new) == [DEAD]

    # Six nights of 8 rows: under `MIN_ROWS` at the median, where a rare flag is not judged.
    stays_open(check, source, state, DEAD, range(41, 47))

    assert keys(check(source, state, 47).closed) == [DEAD]


# -- a fault's own nights --------------------------------------------------------------

ONE_THIN = {"rows": 300, "moments": 39, "zero_moments": 1}  # one all-zero moment, and few rows


def zero_fault(sessions: Container[int], thin: Container[int] = (), **changes) -> Fake:
    """`zero`'s single-moment fault on `sessions`; on the `thin` ones it can't be raised."""
    source = Fake(A)
    source.break_("made_up_a", from_(0), priced(ten_a_moment))
    source.break_("made_up_a", sessions, priced(lambda i: ten_a_moment(i, zero_moments=1)))
    source.break_("made_up_a", thin, priced(lambda i: ten_a_moment(i, **ONE_THIN | changes)))
    return source


def half_empty(column: str = "price", label: str = "AAA") -> Edit:
    return lambda i, f: replace(f, columns={**f.columns, (label, column): col(i, empty=195)})


def starts_at(i: int, table: Table = A) -> Fake:
    """A source whose table has no rows to read before session `i`."""
    source = Fake(table)
    source.trimmed = {(table.name, before) for before in range(i)}
    return source


def healthy_of(state, column: str = "", label: str = "AAA") -> list[int]:
    history = state.tables["made_up_a"]
    series = history.columns[label, column] if column else history.groups[label]
    return [SESSIONS.index(entry.session) for entry in series.healthy]


def test_a_fault_whose_first_night_was_thin_stays_open(check):
    source, state = zero_fault(from_(41), {41}), run.State()
    check(source, state, 40)
    assert check(source, state, 41).findings == ()
    assert keys(check(source, state, 42).new) == [ZERO]

    stays_open(check, source, state, ZERO, from_(43))


def test_a_fault_whose_first_night_was_thin_closes_once_it_is_fixed(check):
    source, state = zero_fault(range(41, 44), {41}), run.State()
    check(source, state, 40)
    check(source, state, 41)
    assert keys(check(source, state, 42).new) == [ZERO]

    stays_open(check, source, state, ZERO, (43,))

    assert keys(check(source, state, 44).closed) == [ZERO]


@pytest.mark.parametrize("fault", [46, 50])
def test_a_fault_from_before_a_restarted_series_could_be_compared_stays_open(check, fault: int):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(fault), half_empty())
    check(source, state, 40)
    named = [restart("made_up_a", "price", since=41)]
    check(source, state, 54, restarts=named)
    assert state.open == {}
    assert keys(check(source, state, 55, restarts=named).new) == [EMPTY]

    stays_open(check, source, state, EMPTY, from_(56), restarts=named)

    assert healthy_of(state, "price") == list(range(41, 46))


def test_a_fault_in_a_newly_seeded_table_stays_open(check):
    source, state = starts_at(26), run.State()
    source.break_("made_up_a", from_(31), half_empty())
    assert keys(check(source, state, 40).new) == [EMPTY]  # five healthy nights at last

    stays_open(check, source, state, EMPTY, from_(41))


def test_a_fault_in_a_group_that_is_new_to_its_table_stays_open(check):
    source, state = Fake(A, groups=("AAA", "BBB")), run.State()
    source.break_("made_up_a", range(41), without_group("BBB"))
    source.break_("made_up_a", from_(46), half_empty(label="BBB"))
    check(source, state, 54)
    assert state.open == {}
    key = ("made_up_a", "BBB", "price", "empty")
    assert keys(check(source, state, 55).new) == [key]

    stays_open(check, source, state, key, from_(56))

    assert healthy_of(state, "price", "AAA")[-1] == 73  # the other group goes on


def test_a_group_findings_nights_stay_out_of_its_columns_too(check):
    source, state = starts_at(26), run.State()
    source.break_("made_up_a", from_(31), thinned())
    assert keys(check(source, state, 40).new) == [FEW]

    stays_open(check, source, state, FEW, from_(41))

    assert healthy_of(state) == healthy_of(state, "price") == list(range(26, 31))


def test_a_whole_table_findings_nights_stay_out_of_every_series(check):
    source, state = Fake(made_up("made_up_a", "events", must=())), run.State()
    source.break_("made_up_a", range(41, 44), lambda i, f: replace(f, groups={}, columns={}))
    check(source, state, 42)
    key = ("made_up_a", "*", "", "silent")
    assert keys(check(source, state, 43).new) == [key]
    assert keys(check(source, state, 44).closed) == [key]

    check(source, state, 60)

    # The good nights that still waited when it was raised are lost: the accepted cost.
    for series, last_before in (("*", 33), ("AAA", 33)):
        assert healthy_of(state, label=series)[-8:] == [last_before, *range(44, 51)]
    assert healthy_of(state, "price")[-8:] == [30, *range(44, 51)]  # no entry on 41 to 43


def outside(i: int, f: SessionFigures) -> SessionFigures:
    return replace(f, groups={**f.groups, "AAA": rows(i, outside=1)})


def nothing(i: int, f: SessionFigures) -> SessionFigures:
    return replace(f, groups={}, columns={})


@pytest.mark.parametrize(
    ("edit", "group", "rule", "learns"),
    [
        pytest.param(outside, "AAA", "outside its window", True, id="outside its window"),
        pytest.param(wrong_day(), "AAA", "wrong day", True, id="wrong day"),
        pytest.param(without_group("AAA"), "AAA", "no rows", True, id="a must group missing"),
        pytest.param(nothing, "*", "no rows", True, id="the whole table missing"),
        pytest.param(thinned(), "AAA", "few rows", False, id="a rule that compares"),
    ],
)
def test_a_finding_every_nine_sessions_stops_the_learning_only_where_a_rule_compares(
    check, edit: Edit, group: str, rule: str, learns: bool
):
    faults = {41, 50, 59, 68, 77}
    source, state = Fake(A, groups=("AAA", "BBB")), run.State()
    source.break_("made_up_a", faults, edit)
    check(source, state, 40)
    before = healthy_of(state), healthy_of(state, "price")

    found = [f for i in from_(41) for f in check(source, state, i).findings]

    key = ("made_up_a", group, "", rule)
    assert [(f.key, f.session) for f in found] == [(key, day(i)) for i in sorted(faults)]
    good = [i for i in range(len(SESSIONS)) if i not in faults]
    if learns:
        assert healthy_of(state) == [i for i in good if i < 74][-20:]
        # A column has no entry for a night its group had no rows, so its last ten reach back.
        waiting = good[-10:] if rule == "no rows" else good[good.index(74) :]
        assert healthy_of(state, "price") == [i for i in good if i < waiting[0]][-20:]
    else:  # one more joins with the first fault, before it is raised
        assert healthy_of(state) == healthy_of(state, "price") == [*before[0][-19:], 31]


def test_a_young_groups_second_absence_is_found_too(check):
    """`gone` can't run before five healthy nights, so an absence can start unseen. Were those
    nights healthy, the group would no longer be one that is usually there."""
    source, state = Fake(A, groups=("AAA", "BBB")), run.State()
    source.break_("made_up_a", {*range(41), *range(46, 61), 75}, without_group("BBB"))
    key = ("made_up_a", "BBB", "", "gone")
    check(source, state, 54)
    assert keys(check(source, state, 55).new) == [key]
    stays_open(check, source, state, key, range(56, 61))
    assert keys(check(source, state, 61).closed) == [key]
    check(source, state, 74)

    assert keys(check(source, state, 75).new) == [key]


def test_the_thin_nights_of_a_sign_that_is_lost_stay_out_of_normal(check):
    """`never negative` says nothing with few values, and those nights are the fault's too."""
    signed = {"made_up_a": replace(A, signed=(("*", "price"),))}
    plus = {"negative": 0, "zero": 0, "zero_moments": 0, "low": 0.5}
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(41), priced(lambda i: col(i, **plus)))
    few = plus | {"rows": 8, "moments": 8}
    source.break_("made_up_a", range(46, 61), priced(lambda i: col(i, **few)))
    check(source, state, 44, listed=signed)
    key = ("made_up_a", "AAA", "price", "never negative")
    assert keys(check(source, state, 45, listed=signed).new) == [key]

    stays_open(check, source, state, key, from_(46), listed=signed)

    assert max(healthy_of(state, "price")) == 35


def test_a_late_tape_from_an_open_group_findings_nights_never_becomes_healthy(check):
    source, state = Fake(TAPED), run.State()
    source.break_("made_up_taped", only_session(41), thinned())
    check(source, state, 41, tape=range(38))
    assert keys(check(source, state, 42, tape=range(38)).closed) == [("made_up_taped", *FEW[1:])]

    check(source, state, 43, tape=range(44))  # 38 to 42 come with it

    # The nights that waited in the group while it was open, and not the one that closed it.
    got = marked(state.tables["made_up_taped"])
    for column in ("", "price", "outcome"):
        assert got["AAA", column] == list(range(34, 42))


def frozen_in_a_young_table(check):
    """Stuck from 41 on, thinly on 41 itself. With few healthy nights, one stuck night among
    them switches `frozen` off."""
    source, state = starts_at(26), run.State()
    source.break_("made_up_a", from_(41), priced(flat))
    source.break_("made_up_a", {41}, priced(lambda i: flat(i, rows=8, moments=8)))
    check(source, state, 40)
    assert check(source, state, 41).findings == ()
    assert keys(check(source, state, 42).new) == [FROZEN]
    return source, state


def test_a_refill_of_a_faults_first_night_does_not_make_it_healthy(check):
    source, state = frozen_in_a_young_table(check)
    stays_open(check, source, state, FROZEN, range(43, 50))

    check(source, state, 50, refilled=(41, 41))  # it is next to leave `recent`

    stays_open(check, source, state, FROZEN, from_(51))


def test_a_refill_leaves_an_open_findings_healthy_nights_as_they_were(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(46), half_empty())
    check(source, state, 45)
    check(source, state, 60)
    series = state.tables["made_up_a"].columns["AAA", "price"]
    before = healthy_of(state, "price"), sessions_of(series)

    check(source, state, 60, refilled=(20, 45))  # another column's backfill, say

    assert (healthy_of(state, "price"), sessions_of(series)) == before
    stays_open(check, source, state, EMPTY, from_(61))
    assert healthy_of(state, "price") == before[0]


def test_a_refill_longer_than_the_wait_does_not_make_a_faults_nights_healthy(check):
    source, state = frozen_in_a_young_table(check)
    stays_open(check, source, state, FROZEN, range(43, 60))

    result = check(source, state, 60, refilled=(41, 60))

    assert result.closed == ()
    stays_open(check, source, state, FROZEN, from_(61))


def test_a_refill_of_a_young_table_goes_by_the_healthy_nights_it_had(check):
    """The refill takes all six out before it puts them back, and 30 is not one of them."""
    source, state = starts_at(26), run.State()
    source.break_("made_up_a", {30}, wrong_day())
    check(source, state, 41)
    source.edits.clear()  # repaired
    source.break_("made_up_a", from_(42), priced(flat))
    assert keys(check(source, state, 42).new) == [FROZEN]
    check(source, state, 50)
    held = healthy_of(state, "price")
    assert held == [26, 27, 28, 29, 31, 32]

    check(source, state, 50, refilled=(26, 50))

    assert healthy_of(state, "price") == held


def test_a_refill_that_finds_no_rows_drops_the_columns_old_entry(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.break_("made_up_a", {35}, lambda i, f: replace(f, columns={}))

    check(source, state, 40, refilled=(34, 35))

    series = state.tables["made_up_a"].columns["AAA", "price"]
    assert sessions_of(series) == [i for i in range(11, 41) if i != 35]


def test_a_finding_raised_after_a_refill_goes_by_todays_healthy_nights(check):
    source, state = starts_at(31), run.State()
    source.break_("made_up_a", from_(46), priced(flat))
    check(source, state, 40)
    check(source, state, 40, refilled=(40, 40))  # with none healthy yet
    check(source, state, 45)
    assert keys(check(source, state, 46).new) == [FROZEN]

    stays_open(check, source, state, FROZEN, from_(47))

    assert healthy_of(state, "price") == list(range(31, 37))


def test_a_finding_raised_late_in_a_refill_bars_the_nights_it_had_moved_out(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    check(source, state, 60)
    source.break_("made_up_a", {31, *from_(61)}, half_empty())
    check(source, state, 60, refilled=(30, 31))  # 51 and 52 had left `recent` by then
    assert EMPTY in state.open
    held = healthy_of(state, "price")
    assert held[-1] == 50 and 31 not in held

    stays_open(check, source, state, EMPTY, from_(61))

    assert healthy_of(state, "price") == held


@pytest.mark.parametrize("added", [50, 51, 55, 60])
def test_a_restart_while_a_finding_is_open_keeps_the_faults_nights_out(check, added: int):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(41), half_empty())
    check(source, state, 40)
    assert keys(check(source, state, 41).new) == [EMPTY]
    stays_open(check, source, state, EMPTY, range(42, added))

    # The re-read can compare from 50 on, with nine of the bad nights behind it by then.
    named = [restart("made_up_a", "price", since=36)]
    stays_open(check, source, state, EMPTY, from_(added), restarts=named)

    assert healthy_of(state, "price") == list(range(36, 41))


def test_the_tape_half_of_a_reread_keeps_the_faults_nights_out_too(check):
    source, state = Fake(TAPED), run.State()
    source.break_("made_up_taped", from_(41), half_empty("outcome"))
    taped = {"tape": range(len(SESSIONS))}
    check(source, state, 40, **taped)
    key = ("made_up_taped", "AAA", "outcome", "empty")
    assert keys(check(source, state, 41, **taped).new) == [key]
    stays_open(check, source, state, key, range(42, 55), **taped)

    named = [restart("made_up_taped", "outcome", since=36)]
    stays_open(check, source, state, key, from_(55), restarts=named, **taped)


def test_a_reread_bars_nothing_for_an_accepted_finding(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(41), half_empty())
    accepted = [accept("made_up_a", "empty", "price")]
    check(source, state, 59, accepted=accepted)

    named = [restart("made_up_a", "price", since=36)]
    check(source, state, 60, accepted=accepted, restarts=named)

    assert healthy_of(state, "price") == list(range(36, 51))


def test_a_reread_keeps_a_wrong_day_out_of_the_tape_columns_too(check):
    """`wrong day` bars nothing, so the tape half goes by what the plain half flagged."""
    source, state = Fake(TAPED), run.State()
    source.break_("made_up_taped", only_session(41), wrong_day())
    taped = {"tape": range(len(SESSIONS))}
    check(source, state, 59, **taped)

    check(source, state, 60, restarts=[restart("made_up_taped", since=36)], **taped)

    outcome = state.tables["made_up_taped"].columns["AAA", "outcome"]
    healthy = [SESSIONS.index(entry.session) for entry in outcome.healthy]
    assert healthy == [i for i in range(36, 51) if i != 41]


@pytest.mark.parametrize(
    ("added", "after", "at_the_end"),
    [
        pytest.param(45, [], range(54, 74), id="too soon to compare"),
        pytest.param(57, range(41, 48), [*range(44, 48), *range(58, 74)], id="seven healthy"),
        pytest.param(70, range(41, 61), [*range(44, 61), 71, 72, 73], id="twenty healthy"),
    ],
)
def test_a_restart_at_a_real_unit_change_takes_every_night_since(
    check, added: int, after: list, at_the_end: list
):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(41), resized())
    check(source, state, 40)
    check(source, state, added - 1)
    assert SIZE in state.open
    named = [restart("made_up_a", "price", since=41)]

    check(source, state, added, restarts=named)
    assert healthy_of(state, "price") == list(after)

    check(source, state, 83, restarts=named)
    assert healthy_of(state, "price") == list(at_the_end)
    assert SIZE not in state.open


def now_and_then(i: int) -> ColumnFigures:
    """One value on one night in four, and nothing on the others."""
    return empty_col(i) if i % 4 else flat(i, total=390.0, size=1.0)


def test_a_dead_column_closes_on_the_first_value_after_a_quiet_stretch(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(0), priced(now_and_then))
    source.break_("made_up_a", range(40, 54), emptied())
    check(source, state, 45)
    assert state.open == {}
    assert keys(check(source, state, 46).new) == [DEAD]

    stays_open(check, source, state, DEAD, range(47, 56))

    assert keys(check(source, state, 56).closed) == [DEAD]
    for i in from_(57):
        assert check(source, state, i).new == ()


def test_a_dead_column_stays_open_when_only_zeros_come_back(check):
    source, state = starts_at(31), run.State()
    source.break_("made_up_a", range(41), emptied())
    source.break_("made_up_a", from_(41), priced(zero_col))
    assert keys(check(source, state, 40).new) == [DEAD]

    stays_open(check, source, state, DEAD, from_(41))


def test_a_stuck_column_stays_open_over_an_empty_night_and_closes_after_nine(check):
    source, state = starts_at(31), run.State()
    source.break_("made_up_a", from_(0), priced(lambda i: flat(i, total=390.0, size=1.0)))
    source.break_("made_up_a", {41, *range(44, 53)}, emptied())
    assert keys(check(source, state, 40).new) == [DEAD]

    stays_open(check, source, state, DEAD, range(41, 53))

    # The accepted cost: the same value after nine empty nights closes it, for ten nights.
    assert keys(check(source, state, 53).closed) == [DEAD]
    assert check(source, state, 61).new == ()
    assert keys(check(source, state, 62).new) == [DEAD]


@pytest.mark.parametrize("fault", [31, 41])
@pytest.mark.parametrize("thin", [{30}, set()], ids=["held back on 30", "a good night on 30"])
def test_a_seeds_night_zero_was_held_back_on_hides_no_fault(check, fault: int, thin: set):
    source, state = zero_fault(from_(fault), thin), run.State()
    first = max(fault, 40)
    if first > 40:
        assert check(source, state, 40).findings == ()
    assert keys(check(source, state, first).new) == [ZERO]

    stays_open(check, source, state, ZERO, from_(first + 1))

    # A finding on 31 is silent and costs the nights that waited, a good 30 too.
    assert (30 in healthy_of(state, "price")) == (30 not in thin and fault > 40)


@pytest.mark.parametrize("fault", [16, 20, 24, 25, 30])
def test_a_fault_that_starts_inside_a_silent_seed_is_found_at_its_end(check, fault: int):
    """The seed is 11 to 40 and can compare from 25 on, so the first bad nights go unseen."""
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(fault), half_empty())

    assert keys(check(source, state, 40).new) == [EMPTY]

    stays_open(check, source, state, EMPTY, from_(41))
    assert max(healthy_of(state, "price")) < fault


def test_two_faults_inside_a_silent_seed_are_both_found_at_its_end(check):
    source, state = Fake(A, columns=("price", "volume")), run.State()
    source.break_("made_up_a", from_(16), half_empty())
    source.break_("made_up_a", from_(16), half_empty("volume"))

    found = keys(check(source, state, 40).new)

    assert sorted(found) == [EMPTY, ("made_up_a", "AAA", "volume", "empty")]


def test_a_seeds_night_between_two_silent_findings_stays_out_too(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(26), priced(flat))
    source.break_("made_up_a", {26, 28}, priced(lambda i: flat(i, rows=8, moments=8)))

    assert keys(check(source, state, 40).new) == [FROZEN]

    assert healthy_of(state, "price") == list(range(11, 18))


def test_a_silent_group_finding_keeps_its_nights_out_of_the_columns(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(16), thinned())

    assert keys(check(source, state, 40).new) == [FEW]

    assert healthy_of(state) == healthy_of(state, "price") == list(range(11, 16))


def test_an_accepted_finding_in_a_seed_bars_nothing(check):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", from_(25), half_empty())

    check(source, state, 40, accepted=[accept("made_up_a", "empty", "price")])

    assert healthy_of(state, "price") == list(range(11, 31))


@pytest.mark.parametrize(
    ("edit", "healthy"),
    [
        # The accepted cost: the nights that waited behind a blip are lost to the baseline.
        pytest.param(half_empty(), [*range(11, 16), *range(26, 31)], id="a rule that compares"),
        pytest.param(wrong_day(), [*range(11, 25), *range(26, 31)], id="wrong day"),
    ],
)
def test_a_blip_in_a_seed_costs_the_nights_before_it_only_where_a_rule_compares(
    check, edit: Edit, healthy: list
):
    source, state = Fake(A), run.State()
    source.break_("made_up_a", only_session(25), edit)

    assert check(source, state, 40).new == ()

    assert healthy_of(state, "price") == healthy


def test_a_thin_night_with_no_all_zero_moment_still_becomes_healthy(check):
    source, state = zero_fault((), {30}, zero_moments=0), run.State()

    check(source, state, 40)

    assert healthy_of(state, "price")[-1] == 30


def test_a_night_held_back_on_an_accepted_zero_still_becomes_healthy(check):
    source, state = zero_fault((), {30}), run.State()

    check(source, state, 40, accepted=[accept("made_up_a", "zero", "price")])

    assert healthy_of(state, "price")[-1] == 30
