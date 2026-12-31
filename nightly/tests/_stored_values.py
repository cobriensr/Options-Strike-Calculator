"""Made-up figures for the two test files of the stored-values judge.

`col` and `rows` are a healthy column and group of 390 rows, and `night` puts them into one
session. Sessions are named by their index in `SESSIONS`.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import replace
from datetime import date

from calendar_nyse import trading_days
from stored_values_accepted import Exemptions
from stored_values_figures import ColumnFigures, GroupRows, SessionFigures
from stored_values_judge import Finding, TableHistory, judge_session
from stored_values_tables import Table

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
    return [findings_of(table, found, history, exemptions, tape=tape) for found in nights]


def findings_of(
    table: Table,
    figures: SessionFigures,
    history: TableHistory,
    exemptions: Exemptions,
    *,
    tape: bool = False,
) -> list[Finding]:
    """One night's findings."""
    return judge_session(table, figures, history, exemptions, tape=tape).findings


def names(findings: list[Finding]) -> list[tuple[str, str, str]]:
    return [(finding.group, finding.column, finding.rule) for finding in findings]


def marked(history: TableHistory) -> dict[tuple[str, str], list[int]]:
    """Per series, the sessions of its flagged entries, as indexes into `SESSIONS`."""
    every = {(group, ""): series for group, series in history.groups.items()} | history.columns
    return {
        key: [SESSIONS.index(entry.session) for entry in series.recent if entry.flagged]
        for key, series in every.items()
    }
