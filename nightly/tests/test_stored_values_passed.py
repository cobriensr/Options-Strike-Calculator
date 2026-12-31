"""What a judgment of the stored-values check says it passed.

A finding closes only when its own rule ran again on its own series and found nothing, so a rule
that was hidden by an earlier one, skipped, or short of what it needs must not be in `passed`.
All data is made up.
"""

from __future__ import annotations

from collections.abc import Container
from dataclasses import replace
from datetime import date
from typing import get_args

import pytest

from calendar_nyse import trading_days
from stored_values_accepted import Accept, Exemptions
from stored_values_figures import ColumnFigures, GroupRows, PairDay, SessionFigures
from stored_values_judge import (
    WHOLE,
    Finding,
    Judged,
    Rule,
    TableHistory,
    bar_healthy,
    judge_pairs,
    judge_ratio,
    judge_session,
)
from stored_values_tables import Table
from tests._stored_values import (
    ADDED,
    FEED,
    FIRES,
    SIGNED,
    col,
    day,
    empty_col,
    marked,
    names,
    night,
    one_column,
    one_value_col,
    positive_col,
    rows,
    zero_col,
)

MUST = Table("made_up_must", "feed", ts="ts", group=("ticker",), must=("AAA",))
CME = Table("made_up_futures", "feed", cut="cme", ts="ts", group=("ticker",))
EVENTS = Table("made_up_events", "events", ts="ts", group=("ticker",))
SMALL = Table("made_up_one_row", "daily", day="date")

GROUP_RULES = {
    "no rows",
    "gone",
    "wrong day",
    "outside its window",
    "few rows",
    "started late",
    "stopped early",
}
COLUMN_RULES = {"empty", "zero", "frozen", "copied", "size", "dead column"}
ETF = "index is a multiple of its ETF"
PAIRS = "input without output"


def last(
    table: Table,
    nights: list[SessionFigures],
    exemptions: Exemptions | None = None,
    *,
    history: TableHistory | None = None,
    tape: bool = False,
) -> Judged:
    """The judgment of the last of `nights`, after the others."""
    history = TableHistory() if history is None else history
    exemptions = Exemptions() if exemptions is None else exemptions
    return [judge_session(table, found, history, exemptions, tape=tape) for found in nights][-1]


def passed_of(judged: Judged, group: str, column: str = "") -> set[str]:
    """The rules that passed on one series."""
    return {rule for _, g, c, rule in judged.passed if (g, c) == (group, column)}


def healthy(count: int = 20) -> list[SessionFigures]:
    return [night(i) for i in range(count)]


def then(figures: ColumnFigures, count: int = 20) -> list[SessionFigures]:
    """`count` healthy sessions, then one where the column is `figures`."""
    return [*healthy(count), night(count, columns={("AAA", "price"): figures})]


def accepting(table: Table, rule: str) -> Exemptions:
    return Exemptions(accepts=(Accept(table.name, None, None, rule, "made up", ADDED),))


# -- the column rules ------------------------------------------------------------------


def test_a_healthy_night_passes_every_rule_that_could_run():
    got = last(FEED, healthy(21))

    assert got.findings == []
    assert passed_of(got, "AAA", "price") == COLUMN_RULES
    assert passed_of(got, "AAA") == GROUP_RULES
    assert passed_of(got, WHOLE) == {"no rows"}
    assert {key[0] for key in got.passed} == {"made_up_feed"}


def test_a_comparing_rule_short_of_five_healthy_sessions_passes_nothing():
    got = last(FEED, healthy(14))  # four healthy

    assert passed_of(got, "AAA", "price") == {"dead column"}
    assert passed_of(got, "AAA") == {"no rows", "gone", "wrong day", "outside its window"}


@pytest.mark.parametrize(
    ("figures", "found", "passed"),
    [
        pytest.param(col(20, empty=200), "empty", set(), id="empty is first"),
        pytest.param(
            col(20, low=1.0, high=1.0, total=390.0), "frozen", {"empty", "zero"}, id="frozen"
        ),
        pytest.param(
            col(20, size=100.0),
            "size",
            {"empty", "zero", "frozen", "copied"},
            id="size leaves only the dead column untried",
        ),
    ],
)
def test_the_rules_after_the_ladders_first_finding_pass_nothing(figures, found, passed):
    got = last(FEED, then(figures))

    assert names(got.findings) == [("AAA", "price", found)]
    assert passed_of(got, "AAA", "price") == passed


def test_an_accepted_hit_is_in_neither_and_the_ladder_goes_on():
    frozen = col(20, low=1.0, high=1.0, total=390.0)

    got = last(FEED, then(frozen), accepting(FEED, "frozen"))

    assert got.findings == []
    assert passed_of(got, "AAA", "price") == COLUMN_RULES - {"frozen"}


def test_a_column_with_no_value_answers_no_rule_about_values():
    """`empty` is accepted, so the ladder goes on over a column with nothing to judge."""
    got = last(FEED, then(empty_col(20)), accepting(FEED, "empty"))

    assert got.findings == []
    assert passed_of(got, "AAA", "price") == {"dead column"}


@pytest.mark.parametrize(
    ("values", "answered"),
    [pytest.param(9, False, id="nine values"), pytest.param(10, True, id="ten values")],
)
def test_frozen_and_copied_pass_only_with_ten_values(values: int, answered: bool):
    figures = col(20, rows=values, moments=values, zero=0, zero_moments=0)

    got = last(FEED, then(figures))

    expected = COLUMN_RULES if answered else COLUMN_RULES - {"frozen", "copied"}
    assert passed_of(got, "AAA", "price") == expected


def test_copied_passes_only_with_the_day_before():
    got = last(FEED, [*healthy(20), night(21)])

    assert passed_of(got, "AAA", "price") == COLUMN_RULES - {"copied"}


@pytest.mark.parametrize(
    ("figures", "passes"),
    [
        pytest.param(col(20), True, id="a size"),
        pytest.param(col(20, size=None), False, id="no size"),
        pytest.param(col(20, size=0.0), False, id="all zero in size"),
    ],
)
def test_size_passes_only_a_night_that_has_a_size(figures: ColumnFigures, passes: bool):
    got = last(FEED, then(figures))

    assert ("size" in passed_of(got, "AAA", "price")) is passes


@pytest.mark.parametrize(
    ("size", "passes"),
    [
        pytest.param(100.0, False, id="past every healthy session"),
        pytest.param(1.25, True, id="the usual size"),
    ],
)
def test_too_few_values_pass_size_only_at_a_size_already_seen(size: float, passes: bool):
    few = col(21, size=size, rows=8, moments=8, zero=0, zero_moments=0, negative=1)
    nights = [*then(col(20, size=100.0)), night(21, columns={("AAA", "price"): few})]

    got = last(FEED, nights)

    assert got.findings == []
    assert ("size" in passed_of(got, "AAA", "price")) is passes


def test_a_small_column_does_not_pass_size_past_every_healthy_session():
    few = {"rows": 5, "moments": 5, "zero": 0, "zero_moments": 0, "negative": 1}
    nights = [night(i, columns={("AAA", "price"): col(i, **few)}) for i in range(20)]
    enough = few | {"rows": 12, "moments": 12}  # enough values, and the column is still small
    loud = night(20, columns={("AAA", "price"): col(20, size=100.0, **enough)})

    got = last(FEED, [*nights, loud])

    assert got.findings == []
    assert "size" not in passed_of(got, "AAA", "price")


def test_an_events_table_passes_no_rule_it_does_not_run():
    got = last(EVENTS, healthy(21))

    assert passed_of(got, "AAA", "price") == {"empty", "zero", "dead column"}


@pytest.mark.parametrize(
    ("count", "figures", "passes"),
    [
        pytest.param(9, col, False, id="nine sessions"),
        pytest.param(10, col, True, id="ten sessions"),
        pytest.param(10, zero_col, False, id="dead"),
    ],
)
def test_dead_column_passes_with_ten_sessions_and_no_dead_form(count, figures, passes):
    got = last(FEED, one_column(figures, count))

    assert ("dead column" in passed_of(got, "AAA", "price")) is passes


@pytest.mark.parametrize(
    ("sessions", "passes"),
    [
        pytest.param([{"negative": 1}] + [{}] * 4, True, id="a negative among the five"),
        pytest.param([{"negative": 1}] * 4, False, id="four sessions"),
        pytest.param([{"rows": 9}] * 5, False, id="too few values to say"),
        pytest.param([{}] * 5, False, id="found"),
    ],
)
def test_never_negative_passes_on_a_negative_value_in_five_sessions(sessions, passes):
    nights = [
        night(i, columns={("AAA", "price"): positive_col(i, **changes)})
        for i, changes in enumerate(sessions)
    ]

    got = last(SIGNED, nights)

    assert ("never negative" in passed_of(got, "AAA", "price")) is passes


def test_never_negative_passes_only_a_signed_column():
    got = last(FEED, healthy(21))

    assert "never negative" not in passed_of(got, "AAA", "price")


def one_row(i: int, columns: tuple[str, ...] = ("spx", "vix", "atr")) -> SessionFigures:
    """A one-row-a-day table: every column's value moves from day to day."""
    held = {}
    for n, name in enumerate(columns):
        value = 20.0 * (n + 1) + i % 7
        held["", name] = ColumnFigures(
            rows=1, empty=0, low=value, high=value, total=value, size=value
        )
    group = rows(i, rows=1, moments=0, first_min=None, last_min=None)
    return SessionFigures(day(i), {"": group}, held)


@pytest.mark.parametrize(
    ("columns", "judged", "passes"),
    [
        pytest.param(("spx", "vix", "atr"), range(26), True, id="three columns"),
        pytest.param(("spx", "vix"), range(26), False, id="two columns"),
        pytest.param(("spx", "vix", "atr"), [*range(25), 26], False, id="no day before"),
    ],
)
def test_the_groups_copied_passes_with_three_columns_to_compare(
    columns: tuple[str, ...], judged: Container[int], passes: bool
):
    got = last(SMALL, [one_row(i, columns) for i in judged])

    assert ("copied" in passed_of(got, "")) is passes
    assert "copied" not in passed_of(got, "", "spx")  # a small column has none of its own


# -- the group and table rules ---------------------------------------------------------


@pytest.mark.parametrize(
    ("table", "figures", "whole", "group"),
    [
        pytest.param(MUST, night(0), True, True, id="rows"),
        pytest.param(MUST, night(0, groups={}, columns={}), False, False, id="no rows"),
        pytest.param(
            MUST, night(0, groups={"BBB": rows(0)}, columns={}), True, False, id="must group gone"
        ),
        pytest.param(MUST, night(0, empty_windows=1), False, True, id="an empty sample window"),
        pytest.param(FEED, night(0), True, True, id="not a must group"),
    ],
)
def test_no_rows_passes_where_there_are_rows(table, figures, whole: bool, group: bool):
    got = last(table, [figures])

    assert ("no rows" in passed_of(got, WHOLE)) is whole
    assert ("no rows" in passed_of(got, "AAA")) is group


def test_gone_passes_a_group_that_has_rows_tonight():
    both = night(0, groups={"AAA": rows(0), "BBB": rows(0)}, columns={})

    got = last(FEED, [both, night(1)])

    assert "gone" in passed_of(got, "AAA")
    assert passed_of(got, "BBB") == set()


@pytest.mark.parametrize(
    ("changes", "lacks"),
    [
        pytest.param({"wrong_day": 1}, {"wrong day"}, id="wrong day"),
        pytest.param({"outside": 1}, {"outside its window"}, id="outside"),
        pytest.param({}, set(), id="neither"),
    ],
)
def test_wrong_day_and_outside_pass_a_group_with_no_such_row(changes: dict, lacks: set):
    got = last(FEED, [night(0, groups={"AAA": rows(0, **changes)})])

    both = {"wrong day", "outside its window"}
    assert passed_of(got, "AAA") & both == both - lacks


@pytest.mark.parametrize(
    ("table", "quiet", "passes"),
    [
        pytest.param(EVENTS, 0, True, id="rows tonight"),
        pytest.param(EVENTS, 2, True, id="rows three sessions ago"),
        pytest.param(EVENTS, 3, False, id="none in the last three"),
        pytest.param(replace(EVENTS, silent=False), 0, False, id="turned off"),
        pytest.param(FEED, 0, False, id="not an events table"),
    ],
)
def test_silent_passes_with_rows_in_one_of_the_last_three(table, quiet: int, passes: bool):
    nights = healthy(21) + [night(21 + i, groups={}, columns={}) for i in range(quiet)]

    got = last(table, nights)

    assert ("silent" in passed_of(got, WHOLE)) is passes


EARLY = date(2026, 11, 27)  # closed at 13:00 ET


def to_the_early_close() -> list[SessionFigures]:
    """The sessions from October to the early close, all healthy for their length."""
    days = trading_days(date(2026, 10, 1), EARLY)
    half = rows(len(days) - 1, rows=210, moments=210, last_min=779)
    column = col(len(days) - 1, rows=210, moments=210)
    made = [night(i) for i in range(len(days) - 1)]
    made.append(night(len(days) - 1, groups={"AAA": half}, columns={("AAA", "price"): column}))
    return [replace(found, session=session) for found, session in zip(made, days, strict=True)]


@pytest.mark.parametrize(
    ("table", "group_rules"),
    [
        # A shortened day is no proof of `few rows` or of when the rows stopped.
        pytest.param(FEED, GROUP_RULES - {"few rows", "stopped early"}, id="a cash feed"),
        pytest.param(CME, {"no rows", "gone", "wrong day", "outside its window"}, id="a cme table"),
    ],
)
def test_an_early_close_passes_only_what_still_runs(table: Table, group_rules: set):
    got = last(table, to_the_early_close())

    assert got.findings == []
    assert passed_of(got, "AAA") == group_rules
    assert passed_of(got, WHOLE) == {"no rows"}
    assert passed_of(got, "AAA", "price") == COLUMN_RULES - {"size"}


@pytest.mark.parametrize(
    ("nights", "whole"),
    [
        pytest.param(to_the_early_close, set(), id="early close"),
        pytest.param(healthy, {"no rows"}, id="full day"),
    ],
)
def test_a_sampled_table_passes_no_rows_only_on_a_full_day(nights, whole: set):
    # Its 13:00 CT window starts after an early close, so it was not looked at.
    got = last(replace(FEED, name="made_up_sampled", sampled=True), nights())

    assert got.findings == []
    assert passed_of(got, WHOLE) == whole


# -- a night that proves nothing -------------------------------------------------------


def ten_a_moment(i: int, **changes) -> ColumnFigures:
    """A healthy column with ten rows at each moment and no moment that is all zero."""
    return col(i, **{"rows": 3900, "zero_moments": 0} | changes)


def judged_against(usual: dict, tonight: dict) -> Judged:
    """Twenty nights of `ten_a_moment` changed by `usual`, then one changed by `tonight`."""
    nights = one_column(lambda i: ten_a_moment(i, **usual), 20)
    found = ten_a_moment(20, **(usual | tonight))
    return last(FEED, [*nights, night(20, columns={("AAA", "price"): found})])


@pytest.mark.parametrize(
    ("usual", "tonight", "passes"),
    [
        pytest.param(
            {},
            {"rows": 300, "moments": 39, "zero_moments": 1},
            False,
            id="one all-zero moment, under ten rows at each",
        ),
        pytest.param(
            {},
            {"rows": 300, "moments": 39},
            True,
            id="under ten rows at each, and no all-zero moment",
        ),
        pytest.param(
            {"rows": 1950},
            {"rows": 300, "moments": 39, "zero_moments": 1},
            True,
            id="a column that is always under ten rows",
        ),
        pytest.param(
            {"zero_moments": 1},
            {"rows": 39, "negative": 4, "moments": 39, "zero_moments": 20},
            False,
            id="half the moments all zero, one row at each",
        ),
        pytest.param(
            {"rows": 390, "zero_moments": 1},
            {"zero_moments": 200},
            True,
            id="a column that is always one row",
        ),
    ],
)
def test_a_moments_form_held_by_its_floor_does_not_pass_zero(usual, tonight, passes: bool):
    got = judged_against(usual, tonight)

    assert got.findings == []
    assert ("zero" in passed_of(got, "AAA", "price")) is passes


ONE_THIN = {"rows": 300, "moments": 39, "zero_moments": 1}  # one all-zero moment, and few rows


@pytest.mark.parametrize(
    ("usual", "tonight", "flagged"),
    [
        pytest.param({}, ONE_THIN, [20], id="held back by the rows at each moment"),
        pytest.param({}, ONE_THIN | {"zero_moments": 0}, [], id="as thin, no all-zero moment"),
        pytest.param({"rows": 1950}, ONE_THIN, [], id="a column that is always under ten rows"),
        pytest.param(
            {"rows": 6, "moments": 2, "negative": 1},
            {"rows": 3, "moments": 3, "zero": 1, "zero_moments": 1},
            [20],
            id="a small column",
        ),
    ],
)
def test_a_night_zero_was_held_back_on_never_becomes_healthy(usual, tonight, flagged: list):
    history = TableHistory()
    nights = one_column(lambda i: ten_a_moment(i, **usual), 20)
    found = ten_a_moment(20, **(usual | tonight))

    got = last(FEED, [*nights, night(20, columns={("AAA", "price"): found})], history=history)

    assert got.findings == []
    assert marked(history) == {("AAA", ""): [], (WHOLE, ""): [], ("AAA", "price"): flagged}


def test_a_night_held_back_on_an_accepted_zero_can_become_healthy():
    history = TableHistory()
    nights = one_column(ten_a_moment, 20)
    held = night(20, columns={("AAA", "price"): ten_a_moment(20, **ONE_THIN)})

    got = last(FEED, [*nights, held], accepting(FEED, "zero"), history=history)

    assert "zero" not in passed_of(got, "AAA", "price")
    assert marked(history)["AAA", "price"] == []


def test_a_night_zero_was_held_back_on_still_gets_the_rules_after_it():
    stuck = ten_a_moment(20, **ONE_THIN | {"low": 1.0, "high": 1.0})

    got = last(FEED, [*one_column(ten_a_moment, 20), night(20, columns={("AAA", "price"): stuck})])

    assert names(got.findings) == [("AAA", "price", "frozen")]


@pytest.mark.parametrize(
    ("latest", "passes"),
    [
        pytest.param([one_value_col], True, id="the first value back"),
        pytest.param([zero_col], False, id="only zeros back"),
        pytest.param([one_value_col, one_value_col], False, id="two nights of one value"),
        pytest.param([one_value_col, empty_col], False, id="the value was the night before"),
    ],
)
def test_the_first_value_after_an_empty_stretch_passes_dead_column(latest: list, passes: bool):
    figures = [empty_col] * (10 - len(latest)) + latest

    got = last(FEED, one_column(lambda i: figures[i](i), 10))

    assert got.findings == []
    assert ("dead column" in passed_of(got, "AAA", "price")) is passes


@pytest.mark.parametrize("rule", ["empty", "zero"])
@pytest.mark.parametrize(
    ("count", "passes"), [pytest.param(4, False, id="holds"), pytest.param(0, True, id="well")]
)
def test_a_small_column_passes_a_share_rule_only_on_a_night_where_it_does_not_hold(
    rule: str, count: int, passes: bool
):
    # A small column needs three such nights for a finding; one is still no proof it is well.
    few = {"rows": 8, "negative": 1, "moments": 8, "zero_moments": 0}
    nights = one_column(lambda i: col(i, zero=0, **few), 20)
    found = col(20, **{"zero": 0} | few | {rule: count})

    got = last(FEED, [*nights, night(20, columns={("AAA", "price"): found})])

    assert got.findings == []
    assert (rule in passed_of(got, "AAA", "price")) is passes


# -- what an open finding keeps off the healthy list -----------------------------------


def two_by_two(i: int) -> SessionFigures:
    groups = {label: rows(i) for label in ("AAA", "BBB")}
    columns = {(label, name): col(i) for label in groups for name in ("price", "volume")}
    return night(i, groups=groups, columns=columns)


def judged_nights(count: int = 21) -> TableHistory:
    """`count` healthy sessions: the last ten are recent, the ones before them healthy."""
    history = TableHistory()
    last(FEED, [two_by_two(i) for i in range(count)], history=history)
    return history


def barred(
    history: TableHistory,
    group: str = "AAA",
    column: str = "",
    rule: str = "few rows",
) -> set[tuple[str, str]]:
    """The series with a flagged entry once an open finding has barred what waits in them."""
    bar_healthy(history, Finding(FEED.name, group, column, rule, day(0), ""))
    return {key for key, flagged in marked(history).items() if flagged}


@pytest.mark.parametrize(
    ("group", "column", "rule", "covered"),
    [
        pytest.param("AAA", "price", "zero", {("AAA", "price")}, id="a column"),
        pytest.param(
            WHOLE, "price", "zero", {("AAA", "price"), ("BBB", "price")}, id="in every group"
        ),
        pytest.param(
            "AAA",
            "",
            "few rows",
            {("AAA", ""), ("AAA", "price"), ("AAA", "volume")},
            id="a group",
        ),
        pytest.param(
            WHOLE,
            "",
            "silent",
            {(group, name) for group in ("AAA", "BBB") for name in ("", "price", "volume")}
            | {(WHOLE, "")},
            id="the whole table",
        ),
    ],
)
def test_an_open_finding_bars_every_waiting_session_it_covers(group, column, rule, covered):
    history = judged_nights()

    assert barred(history, group, column, rule) == covered
    for key, flagged in marked(history).items():
        assert flagged == (list(range(11, 21)) if key in covered else [])


@pytest.mark.parametrize(
    ("column", "rule"),
    [("", "not checked"), ("", "unknown table"), ("price", ETF), ("", PAIRS)],
)
def test_a_finding_with_no_session_series_bars_nothing(column: str, rule: str):
    assert barred(judged_nights(), "AAA", column, rule) == set()


@pytest.mark.parametrize("rule", get_args(Rule))
def test_only_three_rules_on_a_series_can_do_without_the_bar(rule: str):
    without = {"not checked", "unknown table", ETF, PAIRS}
    without |= {"no rows", "wrong day", "outside its window"}

    assert bool(barred(judged_nights(), "AAA", "", rule)) is (rule not in without)


@pytest.mark.parametrize(
    ("count", "bars"),
    [pytest.param(14, False, id="four healthy"), pytest.param(15, True, id="five healthy")],
)
def test_a_series_short_of_healthy_nights_goes_on_taking_them(count: int, bars: bool):
    got = barred(judged_nights(count), "AAA", "price", "zero")

    assert bool(got) is bars


def test_size_counts_only_the_healthy_nights_that_have_a_size():
    history = judged_nights(15)
    history.columns["AAA", "price"].healthy[0].figures = zero_col(0)

    assert barred(history, "AAA", "price", "size") == set()
    assert barred(history, "AAA", "price", "zero") == {("AAA", "price")}


def test_a_group_counts_only_the_healthy_nights_with_rows():
    history = judged_nights(15)
    history.groups["AAA"].healthy[0].figures = GroupRows(rows=0)

    assert ("AAA", "") not in barred(history)


TICKERS = tuple(f"T{n:02d}" for n in range(12))


def twelve(i: int, big: Container[str] = (), few: Container[str] = ()) -> SessionFigures:
    groups = {t: rows(i, rows=100) if t in few else rows(i) for t in TICKERS}
    columns = {(t, "price"): col(i, size=100.0 if t in big else 1.25) for t in TICKERS}
    return night(i, groups=groups, columns=columns)


@pytest.mark.parametrize(
    ("moved", "passes"),
    [pytest.param({"T00"}, True, id="one of twelve"), pytest.param(set(TICKERS), False, id="all")],
)
def test_a_hit_that_does_not_stand_passes(moved: set, passes: bool):
    nights = [*(twelve(i) for i in range(20)), twelve(20, big=moved, few=moved)]

    got = last(FEED, nights)

    assert ("size" in passed_of(got, "T00", "price")) is passes
    assert ("few rows" in passed_of(got, "T00")) is passes


@pytest.mark.parametrize(
    ("rule", "changes"), [("few rows", {"rows": 20}), ("stopped early", {"last_min": 700})]
)
def test_a_hit_that_does_not_stand_passes_on_an_early_close_too(rule: str, changes: dict):
    days = [found.session for found in to_the_early_close()]
    short = {"rows": 210, "moments": 210, "last_min": 779}
    at = len(days) - 1
    groups = {t: rows(at, **short | (changes if t == "T00" else {})) for t in TICKERS}
    columns = {(t, "price"): col(at, rows=210, moments=210) for t in TICKERS}
    made = [*(twelve(i) for i in range(at)), night(at, groups=groups, columns=columns)]

    got = last(FEED, [replace(found, session=on) for found, on in zip(made, days, strict=True)])

    assert got.findings == []
    assert rule in passed_of(got, "T00")
    assert rule not in passed_of(got, "T01")  # found nothing on the shortened day


# -- the tape run ----------------------------------------------------------------------


def fire(i: int) -> SessionFigures:
    return night(i, columns={("AAA", "price"): col(i), ("AAA", "outcome"): col(i)})


@pytest.mark.parametrize(("tape", "column"), [(False, "price"), (True, "outcome")])
def test_each_run_of_a_fire_table_passes_its_own_columns_only(tape: bool, column: str):
    history = TableHistory()
    nights = [fire(i) for i in range(21)]
    last(FIRES, nights, history=history)
    last(FIRES, nights[:20], history=history, tape=True)

    got = judge_session(FIRES, fire(20 if tape else 21), history, Exemptions(), tape=tape)

    assert {key[2] for key in got.passed if key[2]} == {column}
    assert any(not key[2] for key in got.passed) is not tape  # a tape run judges no group


# -- the named rules -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("ratios", "passed", "found"),
    [
        pytest.param({"SPX": (390, 5)}, ["SPX"], [], id="passes"),
        pytest.param({"SPX": (30, 15)}, ["SPX"], [], id="30 minutes, half of them"),
        pytest.param({"SPX": (390, 388), "NDX": (390, 5)}, ["NDX"], ["SPX"], id="one of two"),
        pytest.param({"SPX": (29, 5)}, [], [], id="too few minutes"),
        pytest.param({}, [], [], id="no index at all"),
    ],
)
def test_an_index_passes_with_thirty_shared_minutes_and_no_hit(ratios, passed, found):
    got = judge_ratio(ratios, day(3))

    assert got.passed == {("index_candles_1m", index, "close", ETF) for index in passed}
    assert [finding.group for finding in got.findings] == found


def test_a_ticker_passes_a_fire_table_by_firing_however_few_days_are_held():
    both = frozenset({"AAA", "BBB"})
    days = [PairDay(day(0), both, frozenset({"AAA"}), frozenset({"CCC"}))]

    got = judge_pairs(days)

    assert got.findings == []
    assert got.passed == {
        ("lottery_finder_fires", "AAA", "", PAIRS),
        ("silent_boom_alerts", "CCC", "", PAIRS),  # it fired, though no trade was seen
    }


def test_a_ticker_that_did_not_fire_does_not_pass_by_not_trading():
    days = [PairDay(day(i), frozenset({"AAA"}), frozenset(), frozenset()) for i in range(19)]
    days.append(PairDay(day(19), frozenset(), frozenset(), frozenset()))

    got = judge_pairs(days)

    assert got.findings == []
    assert got.passed == set()
