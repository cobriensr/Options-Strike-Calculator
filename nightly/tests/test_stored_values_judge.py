"""Tests for the judge of the nightly stored-values check.

The judge is pure: figures and a history go in, findings come out. All data is made up.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import replace
from datetime import date

import pytest

import stored_values_judge as judge
from calendar_nyse import trading_days
from stored_values_accepted import Accept, Broken, Exemptions
from stored_values_figures import ColumnFigures, GroupRows, SessionFigures
from stored_values_judge import (
    WHOLE,
    Entry,
    Finding,
    Series,
    TableHistory,
    judge_session,
)
from stored_values_tables import TABLES, Table

SESSIONS = trading_days(date(2026, 3, 2), date(2026, 6, 30))  # no early close in these months
ADDED = date(2026, 7, 1)

FEED = Table("made_up_feed", "feed", ts="ts", group=("ticker",))
SIGNED = Table("made_up_signed", "feed", ts="ts", group=("ticker",), signed=(("*", "price"),))
FIRES = Table(
    "made_up_fires", "events", ts="ts", group=("ticker",), must=("AAA",), tape_columns=("outcome",)
)


def day(i: int) -> date:
    return SESSIONS[i]


def col(i: int, **changes) -> ColumnFigures:
    """A healthy column of 390 rows in session `i`; its total moves a little each day."""
    healthy = ColumnFigures(
        rows=390,
        empty=0,
        zero=3,
        negative=40,
        low=-2.5,
        high=4.5,
        total=500.0 + i,
        size=1.25,
        moments=390,
        zero_moments=3,
    )
    return replace(healthy, **changes)


def rows(i: int, **changes) -> GroupRows:
    """A healthy group of 390 rows in session `i`; its times move a little each day."""
    healthy = GroupRows(rows=390, moments=390, first_min=570 + i % 2, last_min=959 - i % 3)
    return replace(healthy, **changes)


def empty_col(i: int) -> ColumnFigures:
    return col(i, empty=390, zero=0, negative=0, low=None, high=None, total=None, size=None)


def zero_col(i: int) -> ColumnFigures:
    return col(i, zero=390, negative=0, low=0.0, high=0.0, total=0.0, size=0.0)


def one_value_col(i: int, value: float = 6123.45) -> ColumnFigures:
    return col(i, zero=0, negative=0, low=value, high=value, total=value * 390, size=value)


def positive_col(i: int, **changes) -> ColumnFigures:
    """A healthy column with no negative value."""
    return col(i, **{"negative": 0, "zero": 0, "zero_moments": 0, "low": 0.5} | changes)


def night(
    i: int,
    *,
    groups: Mapping[str, GroupRows] | None = None,
    columns: Mapping[tuple[str, str], ColumnFigures] | None = None,
    booleans: frozenset[str] = frozenset(),
    empty_windows: int = 0,
) -> SessionFigures:
    """Session `i`: one healthy group with one healthy column, unless told otherwise."""
    groups = {"AAA": rows(i)} if groups is None else groups
    columns = {("AAA", "price"): col(i)} if columns is None else columns
    return SessionFigures(day(i), groups, columns, empty_windows, booleans)


def one_column(
    figures: Callable[[int], ColumnFigures], count: int, **kwargs
) -> list[SessionFigures]:
    """`count` sessions of the one column, each as `figures` makes it."""
    return [night(i, columns={("AAA", "price"): figures(i)}, **kwargs) for i in range(count)]


def judge_all(
    table: Table,
    nights: list[SessionFigures],
    history: TableHistory | None = None,
    exemptions: Exemptions | None = None,
    *,
    tape: bool = False,
) -> list[list[Finding]]:
    """Each night's findings, judged in order into one history."""
    history = TableHistory() if history is None else history
    exemptions = Exemptions() if exemptions is None else exemptions
    return [judge_session(table, found, history, exemptions, tape=tape) for found in nights]


def names(findings: list[Finding]) -> list[tuple[str, str, str]]:
    return [(finding.group, finding.column, finding.rule) for finding in findings]


def flagged(history: TableHistory) -> set[tuple[str, str]]:
    """The series whose latest entry is flagged, as (group, column); a group's own is ""."""
    groups = {(group, "") for group, series in history.groups.items() if series.recent[-1].flagged}
    columns = {key for key, series in history.columns.items() if series.recent[-1].flagged}
    return groups | columns


def flags(series: Series) -> list[bool]:
    return [entry.flagged for entry in series.recent]


def accepting(rule: str, column: str | None = None, group: str | None = None) -> Exemptions:
    return Exemptions(accepts=(Accept("made_up_signed", column, group, rule, "made up", ADDED),))


def breaking(first: int, last: int) -> Exemptions:
    return Exemptions(
        broken=(Broken("made_up_feed", None, None, day(first), day(last), "made up"),)
    )


# ---------------------------------------------------------------------------
# The history
# ---------------------------------------------------------------------------


def test_a_session_joins_the_healthy_list_when_it_is_ten_old() -> None:
    series: Series[ColumnFigures] = Series()
    for i in range(10):
        series.push(Entry(day(i), col(i)))

    assert series.healthy == []

    series.push(Entry(day(10), col(10)))

    assert [entry.session for entry in series.healthy] == [day(0)]
    assert [entry.session for entry in series.recent] == [day(i) for i in range(1, 11)]


def test_flagged_and_early_close_sessions_never_join() -> None:
    sessions = [date(2026, 11, 27), *trading_days(date(2026, 11, 30), date(2026, 12, 18))][:13]
    nights = [replace(night(i), session=session) for i, session in enumerate(sessions)]
    nights[1] = replace(nights[1], groups={"AAA": rows(1, wrong_day=1)})
    history = TableHistory()

    judge_all(FEED, nights, history)

    for series in (history.groups["AAA"], history.columns["AAA", "price"]):
        assert [entry.session for entry in series.healthy] == [sessions[2]]
    assert [entry.session for entry in history.groups[WHOLE].healthy] == sessions[1:3]


@pytest.mark.parametrize(("offered", "kept", "oldest"), [(29, 19, 0), (30, 20, 0), (31, 20, 1)])
def test_the_healthy_list_keeps_its_last_twenty(offered: int, kept: int, oldest: int) -> None:
    series: Series[ColumnFigures] = Series()

    for i in range(offered):
        series.push(Entry(day(i), col(i)))

    assert len(series.healthy) == kept
    assert series.healthy[0].session == day(oldest)
    assert series.healthy[-1].session == day(offered - 11)


def test_broken_sessions_never_join() -> None:
    history = TableHistory()

    judge_all(FEED, [night(i) for i in range(15)], history, breaking(1, 3))

    for series in (history.groups["AAA"], history.groups[WHOLE], history.columns["AAA", "price"]):
        assert [entry.session for entry in series.healthy] == [day(0), day(4)]


def test_a_broken_column_keeps_only_its_own_series_out() -> None:
    keys = [(group, column) for group in ("AAA", "BBB") for column in ("price", "volume")]
    groups = {"AAA": rows(0), "BBB": rows(0)}
    nights = [night(i, groups=groups, columns={key: col(i) for key in keys}) for i in range(11)]
    one = Broken("made_up_feed", "price", "AAA", day(0), day(0), "made up")
    history = TableHistory()

    judge_all(FEED, nights, history, Exemptions(broken=(one,)))

    healthy = {key: len(series.healthy) for key, series in history.columns.items()}
    assert healthy == {key: 0 if key == ("AAA", "price") else 1 for key in keys}
    assert [len(series.healthy) for series in history.groups.values()] == [1, 1, 1]


def test_healthy_sessions_raise_nothing() -> None:
    assert judge_all(SIGNED, [night(i) for i in range(40)]) == [[]] * 40


def test_the_table_total_is_the_rows_of_every_group() -> None:
    history = TableHistory()
    groups = {"AAA": rows(0), "BBB": rows(0, rows=10)}

    judge_session(FEED, night(0, groups=groups), history, Exemptions())

    assert history.groups[WHOLE].recent[-1].figures.rows == 400


def test_a_table_with_no_group_has_its_own_series_and_the_total() -> None:
    table = Table("made_up_plain", "daily", day="date")
    history = TableHistory()

    judge_session(
        table,
        night(0, groups={"": rows(0, rows=1)}, columns={("", "price"): col(0)}),
        history,
        Exemptions(),
    )

    assert WHOLE == "*"
    assert set(history.groups) == {"", "*"}
    assert set(history.columns) == {("", "price")}


def test_a_group_on_file_with_no_rows_gets_a_zero_row_entry_and_its_columns_none() -> None:
    history = TableHistory()
    both = night(0, groups={"AAA": rows(0), "BBB": rows(0)}, columns={("BBB", "price"): col(0)})

    judge_all(FEED, [both, night(1)], history)

    assert history.groups["BBB"].recent[-1] == Entry(day(1), GroupRows(rows=0))
    assert [entry.session for entry in history.columns["BBB", "price"].recent] == [day(0)]


def test_the_session_is_noted_as_judged_and_the_seed_date_left_alone() -> None:
    history = TableHistory(seed_through=date(2026, 6, 30))

    got = judge_session(FEED, night(0, groups={}, columns={}), history, Exemptions())

    assert names(got) == [("*", "", "no rows")]  # a later seed date silences nothing here
    assert (history.judged, history.tape_judged) == (day(0), None)
    assert history.seed_through == date(2026, 6, 30)


def test_a_finding_carries_its_table_session_and_key() -> None:
    [finding] = judge_session(
        FEED, night(3, groups={"AAA": rows(3, wrong_day=2)}), TableHistory(), Exemptions()
    )

    assert (finding.table, finding.session) == ("made_up_feed", day(3))
    assert finding.key == ("made_up_feed", "AAA", "", "wrong day")


# ---------------------------------------------------------------------------
# no rows
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("kind", "present", "empty_windows", "raised"),
    [
        pytest.param("feed", (), 0, ["*"], id="a feed with no rows"),
        pytest.param("daily", (), 0, ["*"], id="a daily table with no rows"),
        pytest.param("feed", ("AAA",), 0, ["SPX"], id="a must group that is absent"),
        pytest.param("events", ("AAA",), 0, ["SPX"], id="a must group of an events table"),
        pytest.param("events", (), 0, ["SPX"], id="a must group of an empty events table"),
        pytest.param("feed", ("AAA", "SPX"), 1, ["*"], id="one empty sample window"),
        pytest.param("feed", (), 4, ["*"], id="no rows and empty windows are one finding"),
        pytest.param("feed", ("SPX",), 0, [], id="the must group is there"),
    ],
)
def test_no_rows(kind: str, present: tuple[str, ...], empty_windows: int, raised: list) -> None:
    table = Table("made_up_must", kind, ts="ts", group=("ticker",), must=("SPX",))
    figures = night(
        0, groups={group: rows(0) for group in present}, columns={}, empty_windows=empty_windows
    )

    got = judge_session(table, figures, TableHistory(), Exemptions())

    assert names(got) == [(group, "", "no rows") for group in raised]


def test_an_events_table_with_no_rows_is_not_a_finding() -> None:
    table = Table("made_up_events", "events", ts="ts")

    got = judge_session(table, night(0, groups={}, columns={}), TableHistory(), Exemptions())

    assert got == []


def test_a_must_group_is_not_named_when_the_whole_table_has_no_rows() -> None:
    table = Table("made_up_must", "feed", ts="ts", group=("ticker",), must=("SPX", "SPY"))

    got = judge_session(table, night(0, groups={}, columns={}), TableHistory(), Exemptions())

    assert names(got) == [("*", "", "no rows")]


@pytest.mark.parametrize(
    ("exemptions", "raised"),
    [
        pytest.param(Exemptions(), ["*"], id="reported, one finding"),
        pytest.param(
            Exemptions(
                accepts=(Accept("ws_option_trades", None, "*", "no rows", "made up", ADDED),)
            ),
            ["SPXW"],
            id="accepted, the must group is named",
        ),
    ],
)
def test_an_accepted_no_rows_of_the_table_does_not_hide_a_must_group(
    exemptions: Exemptions, raised: list[str]
) -> None:
    table = TABLES["ws_option_trades"]
    groups = {"SPY": rows(0), "QQQ": rows(0)}
    figures = night(0, groups=groups, columns={}, empty_windows=1)

    got = judge_session(table, figures, TableHistory(), exemptions)

    assert names(got) == [(group, "", "no rows") for group in raised]


def test_a_must_group_never_seen_is_named_and_gets_no_entry() -> None:
    table = Table("made_up_must", "feed", ts="ts", group=("ticker",), must=("SPX",))
    history = TableHistory()

    got = judge_session(table, night(0), history, Exemptions())

    assert names(got) == [("SPX", "", "no rows")]
    assert set(history.groups) == {"AAA", "*"}


@pytest.mark.parametrize(
    ("empty_windows", "groups", "note"),
    [(0, {}, "no rows"), (2, {"AAA": rows(0)}, "no rows in sample windows: 2")],
)
def test_the_note_of_no_rows(empty_windows: int, groups: dict, note: str) -> None:
    figures = night(0, groups=groups, columns={}, empty_windows=empty_windows)

    [finding] = judge_session(FEED, figures, TableHistory(), Exemptions())

    assert finding.note == note


# ---------------------------------------------------------------------------
# wrong day, outside its window
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("changes", "raised"),
    [
        pytest.param({"wrong_day": 1}, ["wrong day"], id="wrong day 1"),
        pytest.param({"wrong_day": 0}, [], id="wrong day 0"),
        pytest.param({"outside": 1}, ["outside its window"], id="outside 1"),
        pytest.param({"outside": 0}, [], id="outside 0"),
    ],
)
def test_rows_on_the_wrong_day_or_outside_the_window(changes: dict, raised: list) -> None:
    groups = {"AAA": rows(0), "BBB": rows(0, **changes)}

    got = judge_session(FEED, night(0, groups=groups), TableHistory(), Exemptions())

    assert names(got) == [("BBB", "", rule) for rule in raised]


def test_wrong_day_and_outside_are_judged_on_tonights_rows_alone() -> None:
    bad = night(0, groups={"AAA": rows(0, wrong_day=3, outside=2)})

    first, second = judge_all(FEED, [bad, night(1)])

    assert [(finding.rule, finding.note) for finding in first] == [
        ("wrong day", "3 of 390 rows filed under the wrong day"),
        ("outside its window", "2 of 390 rows outside its window"),
    ]
    assert second == []


# ---------------------------------------------------------------------------
# never negative
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("per_session", "raised"),
    [
        pytest.param([{}] * 5, True, id="five sessions"),
        pytest.param([{}] * 4, False, id="four sessions"),
        pytest.param([{}, {}, {"negative": 1}, {}, {}], False, id="one negative among the five"),
        pytest.param([{"negative": 1}] + [{}] * 5, True, id="a negative older than the five"),
        pytest.param([{"rows": 10}] * 5, True, id="50 values"),
        pytest.param([{"rows": 10}] * 4 + [{"rows": 9}], False, id="49 values"),
        pytest.param([{"rows": 20, "empty": 10}] * 5, True, id="50 values beside empty ones"),
        pytest.param(
            [{"rows": 20, "empty": 10}] * 4 + [{"rows": 20, "empty": 11}],
            False,
            id="49 values beside empty ones",
        ),
    ],
)
def test_never_negative(per_session: list[dict], raised: bool) -> None:
    nights = [
        night(i, columns={("AAA", "price"): positive_col(i, **changes)})
        for i, changes in enumerate(per_session)
    ]

    got = judge_all(SIGNED, nights)

    assert names(got[-1]) == ([("AAA", "price", "never negative")] if raised else [])
    assert got[:-1] == [[]] * (len(nights) - 1)


@pytest.mark.parametrize(
    ("signed", "groups"),
    [
        pytest.param((("*", "price"),), ["AAA", "BBB"], id="every group"),
        pytest.param((("BBB", "price"),), ["BBB"], id="its own group"),
        pytest.param((("*", "volume"),), [], id="a pair not in signed"),
        pytest.param((("CCC", "price"),), [], id="another group's pair"),
    ],
)
def test_never_negative_judges_the_signed_pairs_alone(signed: tuple, groups: list[str]) -> None:
    table = replace(SIGNED, signed=signed)
    nights = [
        night(
            i,
            groups={"AAA": rows(i), "BBB": rows(i)},
            columns={(group, "price"): positive_col(i) for group in ("AAA", "BBB")},
        )
        for i in range(5)
    ]

    got = judge_all(table, nights)[-1]

    assert names(got) == [(group, "price", "never negative") for group in groups]


def test_the_note_of_never_negative_counts_sessions_and_values() -> None:
    [finding] = judge_all(SIGNED, one_column(positive_col, 5))[-1]

    assert finding.note == "no negative value in 5 sessions (values: 1950)"


# ---------------------------------------------------------------------------
# dead column
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("figures", "form"),
    [
        pytest.param(empty_col, "all empty", id="all empty"),
        pytest.param(zero_col, "all zero", id="all zero"),
        pytest.param(one_value_col, "one value", id="one value"),
    ],
)
@pytest.mark.parametrize("sessions", [9, 10])
def test_dead_column_needs_ten_sessions(
    figures: Callable[[int], ColumnFigures], form: str, sessions: int
) -> None:
    got = judge_all(FEED, one_column(figures, sessions))

    assert got[:9] == [[]] * 9
    assert [(finding.rule, finding.note) for found in got[9:] for finding in found] == (
        [("dead column", f"{form} for 10 sessions")] if sessions == 10 else []
    )


@pytest.mark.parametrize(
    ("figures", "dead"),
    [
        pytest.param(
            lambda i: one_value_col(i, 5.0 if i < 5 else 6.0), False, id="two values over ten"
        ),
        pytest.param(col, False, id="a column that moves all day"),
        pytest.param(
            lambda i: empty_col(i) if i < 5 else zero_col(i), False, id="empty, then zero"
        ),
        pytest.param(lambda i: replace(zero_col(i), zero=389), False, id="one row not zero"),
        pytest.param(
            lambda i: replace(zero_col(i), empty=200, zero=190), True, id="zero where not empty"
        ),
        pytest.param(
            lambda i: replace(one_value_col(i), empty=200), True, id="one value where not empty"
        ),
        pytest.param(
            lambda i: ColumnFigures(rows=390, empty=390), True, id="another kind, all empty"
        ),
        pytest.param(
            lambda i: ColumnFigures(rows=390, empty=0), False, id="another kind, all filled"
        ),
    ],
)
def test_dead_column_takes_one_form_in_every_session(
    figures: Callable[[int], ColumnFigures], dead: bool
) -> None:
    got = judge_all(FEED, one_column(figures, 10))[-1]

    assert names(got) == ([("AAA", "price", "dead column")] if dead else [])


def flag_col(i: int, flag: bool, row_count: int) -> ColumnFigures:
    """A boolean column whose `row_count` rows are all `flag`."""
    value = float(flag)
    return ColumnFigures(
        rows=row_count,
        empty=0,
        zero=0 if flag else row_count,
        low=value,
        high=value,
        total=value * row_count,
        size=value,
    )


@pytest.mark.parametrize(
    ("flag", "row_counts", "form"),
    [
        pytest.param(False, [390] * 10, "all zero", id="all false in a group of 390"),
        pytest.param(True, [390] * 10, "one value", id="all true in a group of 390"),
        pytest.param(False, [9] * 10, None, id="a rare flag, all false"),
        pytest.param(True, [9] * 10, None, id="a rare flag, all true"),
        pytest.param(False, [10] * 10, "all zero", id="a median of 10 rows"),
        pytest.param(False, [9] * 5 + [10] * 5, None, id="a median of 9.5 rows"),
        pytest.param(False, [1] * 4 + [390] * 6, "all zero", id="the median, not the least"),
        pytest.param(False, [1] * 6 + [390] * 4, None, id="the median, not the mean"),
    ],
)
def test_dead_column_leaves_a_rare_flag_alone(
    flag: bool, row_counts: list[int], form: str | None
) -> None:
    nights = [
        night(i, columns={("AAA", "big"): flag_col(i, flag, count)}, booleans=frozenset({"big"}))
        for i, count in enumerate(row_counts)
    ]

    got = judge_all(FEED, nights)[-1]

    assert [finding.note for finding in got] == (
        [] if form is None else [f"{form} for 10 sessions"]
    )


def test_an_all_empty_flag_is_dead_however_small_its_group() -> None:
    empty = ColumnFigures(rows=1, empty=1)
    nights = [
        night(i, columns={("AAA", "big"): empty}, booleans=frozenset({"big"})) for i in range(10)
    ]

    assert names(judge_all(FEED, nights)[-1]) == [("AAA", "big", "dead column")]


def test_a_number_in_a_small_group_is_dead_when_always_zero() -> None:
    nights = one_column(lambda i: ColumnFigures(rows=1, empty=0, zero=1, low=0.0, high=0.0), 10)

    assert names(judge_all(FEED, nights)[-1]) == [("AAA", "price", "dead column")]


def test_a_note_holds_no_stored_value() -> None:
    """The one value is 6123.45 in every session."""
    [finding] = judge_all(FEED, one_column(one_value_col, 10))[-1]

    assert "6123" not in finding.note


# ---------------------------------------------------------------------------
# One finding per column, and accepted findings
# ---------------------------------------------------------------------------


def test_never_negative_is_reported_beside_the_ladder() -> None:
    got = judge_all(SIGNED, one_column(zero_col, 10))[-1]

    assert names(got) == [
        ("AAA", "price", "never negative"),
        ("AAA", "price", "dead column"),
    ]


@pytest.mark.parametrize(
    ("accepted", "left"),
    [("never negative", "dead column"), ("dead column", "never negative")],
)
def test_accepting_one_of_the_two_leaves_the_other(accepted: str, left: str) -> None:
    got = judge_all(SIGNED, one_column(zero_col, 10), exemptions=accepting(accepted, "price"))[-1]

    assert names(got) == [("AAA", "price", left)]


@pytest.mark.parametrize(
    ("exemptions", "raised"),
    [
        pytest.param(Exemptions(), "size", id="the first that applies"),
        pytest.param(accepting("size"), "dead column", id="an accepted rule is passed over"),
    ],
)
def test_the_ladder_gives_one_finding_the_first_not_accepted(
    monkeypatch: pytest.MonkeyPatch, exemptions: Exemptions, raised: str
) -> None:
    """The ladder holds one rule so far, so a made-up one is put ahead of it."""
    real = judge._ladder

    def two_rules(recent: list, boolean: bool):
        yield judge._Hit("size", "made up")
        yield from real(recent, boolean)

    monkeypatch.setattr(judge, "_ladder", two_rules)
    table = replace(SIGNED, signed=())

    got = judge_all(table, one_column(zero_col, 10), exemptions=exemptions)[-1]

    assert names(got) == [("AAA", "price", raised)]


@pytest.mark.parametrize(
    ("rule", "nights"),
    [
        pytest.param("no rows", [night(0, groups={}, columns={})], id="no rows"),
        pytest.param("wrong day", [night(0, groups={"AAA": rows(0, wrong_day=1)})], id="wrong day"),
        pytest.param("never negative", one_column(positive_col, 6), id="never negative"),
        pytest.param("dead column", one_column(empty_col, 11), id="dead column"),
    ],
)
def test_an_accepted_finding_flags_nothing(rule: str, nights: list[SessionFigures]) -> None:
    history = TableHistory()

    got = judge_all(SIGNED, nights, history, accepting(rule))

    assert got == [[]] * len(nights)
    assert not any(any(flags(series)) for series in history.groups.values())
    assert not any(any(flags(series)) for series in history.columns.values())


def test_a_known_broken_session_is_still_judged() -> None:
    history = TableHistory()
    nights = one_column(empty_col, 10)
    nights[-1] = replace(nights[-1], groups={"AAA": rows(9, wrong_day=1)})

    got = judge_all(FEED, nights, history, breaking(0, 9))[-1]

    assert names(got) == [("AAA", "", "wrong day"), ("AAA", "price", "dead column")]


# ---------------------------------------------------------------------------
# What a finding flags
# ---------------------------------------------------------------------------


def two_by_two(i: int, **changes) -> SessionFigures:
    """Two groups, each with two columns."""
    keys = [(group, column) for group in ("AAA", "BBB") for column in ("price", "volume")]
    groups = changes.pop("groups", {"AAA": rows(i), "BBB": rows(i)})
    return night(i, groups=groups, columns={key: col(i) for key in keys}, **changes)


def test_a_finding_on_a_group_flags_it_and_its_columns() -> None:
    history = TableHistory()
    figures = two_by_two(0, groups={"AAA": rows(0, wrong_day=1), "BBB": rows(0)})

    judge_session(FEED, figures, history, Exemptions())

    assert flagged(history) == {("AAA", ""), ("AAA", "price"), ("AAA", "volume")}


def test_a_finding_on_the_whole_table_flags_everything_that_night() -> None:
    history = TableHistory()

    judge_session(FEED, two_by_two(0, empty_windows=1), history, Exemptions())

    assert flagged(history) == set(history.columns) | {("AAA", ""), ("BBB", ""), ("*", "")}


def test_a_night_with_no_table_flags_the_zero_row_entries() -> None:
    history = TableHistory()

    judge_all(FEED, [two_by_two(0), night(1, groups={}, columns={})], history)

    assert flagged(history) == {("AAA", ""), ("BBB", ""), ("*", "")}
    assert not any(any(flags(series)) for series in history.columns.values())


def test_a_missing_must_group_leaves_its_columns_older_entries_alone() -> None:
    table = replace(FEED, must=("AAA",))
    history = TableHistory()

    judge_all(table, [night(0), night(1, groups={"BBB": rows(1)}, columns={})], history)

    assert flags(history.groups["AAA"]) == [False, True]
    assert flags(history.columns["AAA", "price"]) == [False]


def series_of(sessions: list[int]) -> Series:
    series = Series()
    for i in sessions:
        series.push(Entry(day(i), col(i)))
    return series


def marked(history: TableHistory) -> dict[tuple[str, str], list[int]]:
    """Per series, the sessions of its flagged entries, as indexes into `SESSIONS`."""
    every = {(group, ""): series for group, series in history.groups.items()} | history.columns
    return {
        key: [SESSIONS.index(entry.session) for entry in series.recent if entry.flagged]
        for key, series in every.items()
    }


@pytest.mark.parametrize(
    ("label", "covered"),
    [
        pytest.param("AAA", [("AAA", ""), ("AAA", "price")], id="a group"),
        pytest.param(
            WHOLE,
            [("AAA", ""), ("BBB", ""), ("*", ""), ("AAA", "price"), ("BBB", "price")],
            id="the whole table",
        ),
    ],
)
def test_a_finding_over_several_sessions_flags_them_by_date(label: str, covered: list) -> None:
    """The columns were silent in sessions 2 and 4: counting three entries back would reach 0."""
    history = TableHistory(
        groups={group: series_of([0, 1, 2, 3, 4]) for group in ("AAA", "BBB", WHOLE)},
        columns={(group, "price"): series_of([0, 1, 3]) for group in ("AAA", "BBB")},
    )

    judge._flag_covered(history, label, {day(2), day(3), day(4)})

    assert marked(history) == {
        key: ([2, 3, 4] if key[1] == "" else [3]) if key in covered else []
        for key in marked(history)
    }


@pytest.mark.parametrize(
    ("label", "flagged_sessions"),
    [
        pytest.param(
            "AAA",
            {("AAA", ""): [1, 2, 3], ("AAA", "price"): [1], ("BBB", ""): [], ("*", ""): []},
            id="a group",
        ),
        pytest.param(
            WHOLE,
            {
                ("AAA", ""): [1, 2, 3],
                ("AAA", "price"): [1],
                ("BBB", ""): [2, 3],
                ("*", ""): [1, 2, 3],
            },
            id="the whole table",
        ),
    ],
)
def test_a_group_hit_counts_back_over_its_own_series(
    monkeypatch: pytest.MonkeyPatch, label: str, flagged_sessions: dict
) -> None:
    """No rule on a group counts more than tonight yet, so a made-up one counts three."""

    def over_three(must: tuple, figures: SessionFigures):
        if figures.session == day(3):
            yield label, judge._Hit("silent", "made up", 3)

    monkeypatch.setattr(judge, "_group_hits", over_three)
    without = {"BBB": rows(0)}  # AAA has no rows on the last two nights
    quiet = [night(i, groups=without, columns={}) for i in (2, 3)]
    history = TableHistory()

    judge_all(FEED, [night(0), night(1), *quiet], history)

    assert marked(history) == flagged_sessions


@pytest.mark.parametrize(
    ("bad", "sessions", "counted"),
    [
        pytest.param(empty_col, 12, 10, id="dead column counts ten"),
        pytest.param(positive_col, 7, 5, id="never negative counts five"),
    ],
)
def test_a_finding_flags_every_session_it_counted_in_its_own_column(
    bad: Callable[[int], ColumnFigures], sessions: int, counted: int
) -> None:
    """The first two sessions are healthy, so the finding comes on the last and counts back."""
    history = TableHistory()
    nights = [
        night(
            i,
            columns={("AAA", "price"): col(i) if i < 2 else bad(i), ("AAA", "volume"): col(i)},
        )
        for i in range(sessions)
    ]

    got = judge_all(SIGNED, nights, history)

    assert [len(found) for found in got] == [0] * (sessions - 1) + [1]
    marked = flags(history.columns["AAA", "price"])
    assert marked == [False] * (len(marked) - counted) + [True] * counted
    assert not any(flags(history.columns["AAA", "volume"]))
    assert not any(flags(history.groups["AAA"]))


# ---------------------------------------------------------------------------
# The tape columns
# ---------------------------------------------------------------------------


def fire(i: int, **changes) -> SessionFigures:
    """A night of a fire table: a column the writer fills and one only the tape fills."""
    columns = {("AAA", "price"): empty_col(i), ("AAA", "outcome"): empty_col(i)}
    return night(i, columns=columns, **changes)


@pytest.mark.parametrize(("tape", "column"), [(False, "price"), (True, "outcome")])
def test_the_tape_columns_are_judged_apart(tape: bool, column: str) -> None:
    history = TableHistory()

    got = judge_all(FIRES, [fire(i) for i in range(10)], history, tape=tape)[-1]

    assert names(got) == [("AAA", column, "dead column")]
    assert set(history.columns) == {("AAA", column)}


def test_the_tape_run_leaves_the_groups_alone() -> None:
    history = TableHistory()
    judge_session(FIRES, fire(0), history, Exemptions())
    bad = night(1, groups={"BBB": rows(1, wrong_day=1, outside=1)}, columns={}, empty_windows=1)

    got = judge_session(FIRES, bad, history, Exemptions(), tape=True)

    assert got == []
    assert set(history.groups) == {"AAA", "*"}
    assert [len(series.recent) for series in history.groups.values()] == [1, 1]
    assert (history.judged, history.tape_judged) == (day(0), day(1))


def test_a_run_without_tape_takes_no_flag_from_an_earlier_run_of_the_session() -> None:
    """A refilled session is judged again: rows that are clean now make a healthy entry."""
    history = TableHistory()

    judge_all(FEED, [night(0, groups={"AAA": rows(0, wrong_day=1)}), night(0)], history)

    assert flags(history.columns["AAA", "price"]) == [True, False]


INVERSION = ("other", "realized_flow_inversion_pct")  # a tape column of the lottery fires


def lottery(i: int, groups: Mapping[str, GroupRows] | None = None) -> SessionFigures:
    """Session `i` of the lottery fires: a column the writer fills and one the tape fills."""
    columns = {("other", "trigger_delta"): col(i), INVERSION: col(i)}
    return night(i, groups={"other": rows(i)} if groups is None else groups, columns=columns)


def test_a_tape_column_is_flagged_when_its_group_was_that_session() -> None:
    table = TABLES["lottery_finder_fires"]
    bad = lottery(0, {"other": rows(0, wrong_day=5)})
    history = TableHistory()
    plain = judge_session(table, bad, history, Exemptions())

    judge_session(table, bad, history, Exemptions(), tape=True)

    assert names(plain) == [("other", "", "wrong day")]
    assert flagged(history) == {("other", ""), ("other", "trigger_delta"), INVERSION}


@pytest.mark.parametrize(
    "plain",
    [
        pytest.param(
            night(0, groups={"AAA": rows(0)}, columns={}, empty_windows=1),
            id="an empty sample window",
        ),
        pytest.param(night(0, groups={}, columns={}), id="no rows, then late ones"),
    ],
)
def test_a_tape_column_is_flagged_when_the_whole_table_was_that_session(
    plain: SessionFigures,
) -> None:
    table = Table("made_up_late", "feed", ts="ts", group=("ticker",), tape_columns=("outcome",))
    history = TableHistory()
    judge_session(table, plain, history, Exemptions())
    late = night(0, columns={("AAA", "outcome"): col(0)})

    judge_session(table, late, history, Exemptions(), tape=True)

    assert flags(history.columns["AAA", "outcome"]) == [True]


@pytest.mark.parametrize(
    ("first", "taped", "marked_tonight"),
    [
        pytest.param({"other": rows(0, wrong_day=5)}, 0, True, id="the flagged session"),
        pytest.param({"other": rows(0, wrong_day=5)}, 1, False, id="another session"),
        pytest.param(
            {"other": rows(0), "SPXW": rows(0, wrong_day=5)}, 0, False, id="another group"
        ),
    ],
)
def test_a_tape_column_takes_only_its_own_sessions_and_groups_flag(
    first: dict, taped: int, marked_tonight: bool
) -> None:
    """A later, healthy session is judged before the tape run, as the tape lands late."""
    table = TABLES["lottery_finder_fires"]
    history = TableHistory()
    judge_all(table, [lottery(0, first), lottery(1)], history)

    judge_session(table, lottery(taped), history, Exemptions(), tape=True)

    assert flags(history.columns[INVERSION]) == [marked_tonight]
