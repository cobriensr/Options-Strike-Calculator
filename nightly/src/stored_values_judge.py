"""Judging one table's session for the nightly stored-values check.

A history holds one series of past figures for each group of a table and one for each column
of each group. A session's figures are pushed onto them, judged by the rules, and what a
finding counted is flagged. A session is healthy, and joins the list that normal is taken
from, once it is `RECENT_SESSIONS` old, unflagged and not an early close. The wait lets a
rule that needs several sessions flag the first bad ones before they count as normal.

Pure: nothing here reads or writes anything outside the history it is given. A note holds
counts, shares and dates, never a stored value.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import date
from statistics import median
from typing import Literal, NamedTuple

from calendar_nyse import EARLY_CLOSE_DATES
from stored_values_accepted import Exemptions
from stored_values_figures import ColumnFigures, GroupRows, SessionFigures
from stored_values_tables import Table

RECENT_SESSIONS = 10  # a session this old can join the healthy list; `dead column` counts these
HEALTHY_SESSIONS = 20
WHOLE = "*"  # the table total, as a group label

NEGATIVE_SESSIONS = 5
NEGATIVE_MIN_ROWS = 50  # values that are not empty, over those sessions
MIN_ROWS = 10  # under this median of rows, a group is small

Rule = Literal[
    "no rows",
    "unknown table",
    "not checked",
    "wrong day",
    "outside its window",
    "never negative",
    "dead column",
    "gone",
    "silent",
    "few rows",
    "started late",
    "stopped early",
    "empty",
    "zero",
    "frozen",
    "copied",
    "size",
    "index is a multiple of its ETF",
    "input without output",
]


@dataclass(frozen=True)
class Finding:
    table: str
    group: str
    column: str  # "" for a finding about a whole group
    rule: Rule
    session: date
    note: str

    @property
    def key(self) -> tuple[str, str, str, str]:
        return (self.table, self.group, self.column, self.rule)


@dataclass
class Entry[F]:
    session: date
    figures: F
    flagged: bool = False
    early_close: bool = False


@dataclass
class Series[F]:
    """One group's or column's past sessions. Both lists are oldest first."""

    recent: list[Entry[F]] = field(default_factory=list)
    healthy: list[Entry[F]] = field(default_factory=list)

    def push(self, entry: Entry[F]) -> None:
        self.recent.append(entry)
        if len(self.recent) > RECENT_SESSIONS:
            oldest = self.recent.pop(0)
            if not (oldest.flagged or oldest.early_close):
                self.healthy.append(oldest)
                del self.healthy[:-HEALTHY_SESSIONS]


@dataclass
class TableHistory:
    judged: date | None = None
    tape_judged: date | None = None
    seed_through: date | None = None  # the run layer's; `judge_session` leaves it alone
    groups: dict[str, Series[GroupRows]] = field(default_factory=dict)
    columns: dict[tuple[str, str], Series[ColumnFigures]] = field(default_factory=dict)


class _Hit(NamedTuple):
    """A rule that applies, and how many of the series' latest sessions it counted."""

    rule: Rule
    note: str
    sessions: int = 1


def _group_hits(table: Table, figures: SessionFigures) -> Iterator[tuple[str, _Hit]]:
    """What is wrong with tonight's rows, as (group label, hit)."""
    total = sum(found.rows for found in figures.groups.values())
    if (table.kind != "events" and not total) or figures.empty_windows:
        note = f"no rows in sample windows: {figures.empty_windows}" if total else "no rows"
        yield WHOLE, _Hit("no rows", note)
    else:
        for label in table.must:
            if label not in figures.groups:
                yield label, _Hit("no rows", "no rows")
    for label, found in figures.groups.items():
        if found.wrong_day:
            note = f"{found.wrong_day} of {found.rows} rows filed under the wrong day"
            yield label, _Hit("wrong day", note)
        if found.outside:
            note = f"{found.outside} of {found.rows} rows outside its window"
            yield label, _Hit("outside its window", note)


def _never_negative(
    table: Table, group: str, column: str, recent: Sequence[Entry[ColumnFigures]]
) -> Iterator[_Hit]:
    """A column that must go negative sometimes, and hasn't lately."""
    if (group, column) not in table.signed and (WHOLE, column) not in table.signed:
        return
    last = [entry.figures for entry in recent[-NEGATIVE_SESSIONS:]]
    if len(last) < NEGATIVE_SESSIONS or any(found.negative for found in last):
        return
    values = sum(found.rows - found.empty for found in last)
    if values >= NEGATIVE_MIN_ROWS:
        note = f"no negative value in {NEGATIVE_SESSIONS} sessions (values: {values})"
        yield _Hit("never negative", note, NEGATIVE_SESSIONS)


def _dead_form(last: Sequence[ColumnFigures], boolean: bool) -> str | None:
    """The dead form that holds in every one of `last`, if one does."""
    if all(found.empty == found.rows for found in last):
        return "all empty"
    if boolean and median(found.rows for found in last) < MIN_ROWS:
        return None  # a rare flag, such as `big_down`, is the same for weeks
    if all(found.zero == found.rows - found.empty > 0 for found in last):
        return "all zero"
    value = last[0].low
    if value is not None and value != 0 and all(f.low == value == f.high for f in last):
        return "one value"
    return None


def _ladder(recent: Sequence[Entry[ColumnFigures]], boolean: bool) -> Iterator[_Hit]:
    """The rules of which a column gets one finding a session, in the order they are tried."""
    if len(recent) == RECENT_SESSIONS:
        form = _dead_form([entry.figures for entry in recent], boolean)
        if form:
            note = f"{form} for {RECENT_SESSIONS} sessions"
            yield _Hit("dead column", note, RECENT_SESSIONS)


def judge_session(
    table: Table,
    figures: SessionFigures,
    history: TableHistory,
    exemptions: Exemptions,
    *,
    tape: bool = False,
) -> list[Finding]:
    """Push the session onto `history`, judge it, and flag what each finding counted.

    `history` changes in place. An accepted finding is dropped before anything is flagged.
    `tape` judges the table's `tape_columns` and nothing else; without it they are left out.
    """
    session = figures.session
    early_close = session.isoformat() in EARLY_CLOSE_DATES
    tonight: dict[tuple[str, str], Entry] = {}  # (group, column); a group's own has column ""

    def push[F](series: Series[F], group: str, column: str, found: F) -> None:
        broken = exemptions.is_broken(table.name, group, column, session)
        entry = Entry(session, found, flagged=broken, early_close=early_close)
        series.push(entry)
        tonight[group, column] = entry

    if not tape:
        groups = {label: GroupRows(rows=0) for label in history.groups}  # on file, none tonight
        groups |= figures.groups
        groups[WHOLE] = GroupRows(rows=sum(found.rows for found in figures.groups.values()))
        for label, rows in groups.items():
            push(history.groups.setdefault(label, Series()), label, "", rows)
    for (label, column), found in figures.columns.items():
        if (column in table.tape_columns) == tape:
            push(history.columns.setdefault((label, column), Series()), label, column, found)

    findings: list[Finding] = []

    def report(group: str, column: str, hits: Iterable[_Hit]) -> _Hit | None:
        """Add the first of `hits` that isn't accepted to the findings, and return it."""
        for hit in hits:
            finding = Finding(table.name, group, column, hit.rule, session, hit.note)
            if not exemptions.accepted(finding):
                findings.append(finding)
                return hit
        return None

    if not tape:
        for label, hit in _group_hits(table, figures):
            if report(label, "", [hit]):
                # A group takes its columns with it, and the whole table takes everything.
                for (group, _), entry in tonight.items():
                    if label in (group, WHOLE):
                        entry.flagged = True

    for group, column in [key for key in tonight if key[1]]:
        recent = history.columns[group, column].recent
        for hits in (
            _never_negative(table, group, column, recent),
            _ladder(recent, column in figures.booleans),
        ):
            hit = report(group, column, hits)
            if hit:
                for entry in recent[-hit.sessions :]:
                    entry.flagged = True

    if tape:
        history.tape_judged = session
    else:
        history.judged = session
    return findings
