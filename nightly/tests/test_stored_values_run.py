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
from stored_values_accepted import Accept, Exemptions, Restart
from stored_values_figures import (
    Column,
    ConnectionLost,
    GroupRows,
    OutOfTime,
    PairDay,
    SessionFigures,
    TableTooSlow,
)
from stored_values_tables import Table
from tests._stored_values import ADDED, SESSIONS, col, day, empty_col, rows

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
        self.group_labels = groups
        self.db: dict[str, tuple[Column, ...]] = {}
        for name, table in self.tables.items():
            self.set_columns(name, *columns, *table.tape_columns)
        self.edits: dict[str, list[tuple[Container[int], Edit]]] = {}
        self.queries: list[tuple] = []
        self.trimmed: set[tuple[str, int]] = set()
        self.fail: Callable[[str, int, object], BaseException | None] = lambda *_: None
        self.columns_error: BaseException | None = None
        self.ratios: dict[str, tuple[int, int]] = {}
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
        return (table.name, SESSIONS.index(session)) not in self.trimmed

    def session(self, table: Table, session: date, *, only=None) -> SessionFigures:
        i = SESSIONS.index(session)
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
        i = SESSIONS.index(session)
        self.queries.append(("ratio", i))
        if i in self.ratio_errors:
            raise self.ratio_errors[i]
        return dict(self.ratios)

    def pairs(self, session: date) -> PairDay:
        i = SESSIONS.index(session)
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
        return run.run_check(
            source,
            state,
            Exemptions(accepts=tuple(accepted), restarts=tuple(restarts)),
            last_session=day(last),
            tape_days={day(i) for i in tape},
            since=None if since is None else {name: day(i) for name, i in since.items()},
            refilled=None if refilled is None else (day(refilled[0]), day(refilled[1])),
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

    result = check(source, state, 44)

    assert [(e.first, e.last) for e in result.passed] == [(day(41), day(42))]
    assert [(e.first, e.last) for e in result.new] == [(day(44), day(44))]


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


def test_a_restart_of_a_table_never_judged_waits(check):
    source, state = Fake(A), run.State()
    named = [restart("made_up_a", "price", since=35)]

    first = check(source, state, 40, restarts=named)

    assert first.restarting == ("made_up_a · price since 2026-04-21: not judged yet",)
    assert state.restarting == {} and state.restarts_done == set()
    source.queries.clear()
    check(source, state, 41, restarts=named)
    assert source.reads() == [41, *range(35, 42)]
    assert sessions_of(state.tables["made_up_a"].columns["AAA", "price"]) == list(range(35, 42))


def test_a_restart_from_the_last_judged_session_reads_it_again(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.queries.clear()

    check(source, state, 41, restarts=[restart("made_up_a", "price", since=40)])

    assert source.reads() == [41, 40, 41]
    assert sessions_of(state.tables["made_up_a"].columns["AAA", "price"]) == [40, 41]


def test_a_restart_from_a_day_after_the_last_judged_one_is_done_at_once(check):
    source, state = Fake(A), run.State()
    check(source, state, 40)
    source.queries.clear()

    check(source, state, 41, restarts=[restart("made_up_a", "price", since=41)])

    assert source.reads() == [41]
    assert sessions_of(state.tables["made_up_a"].columns["AAA", "price"]) == [41]
    assert state.restarting == {} and len(state.restarts_done) == 1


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
    for series in (*history.groups.values(), *history.columns.values()):
        assert sessions_of(series) == list(range(11, 41))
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


def test_a_ratio_finding_closes_on_a_later_session_without_it(check):
    source, state = Fake(A, *NAMED), run.State()
    source.ratios = {"SPX": (390, 390)}
    check(source, state, 40)
    source.ratios = {}

    result = check(source, state, 41)

    assert keys(result.closed) == [RATIO]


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
