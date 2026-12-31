"""The run of the nightly stored-values check.

`run_check` works out which sessions are due, reads them from a `Source`, has them judged and
keeps in a `State` what the next run needs: the histories, the days of the two named rules,
the restarts and the open findings. The hand-run command and the nightly step both call it.
`stored_values_files` saves the state and `stored_values_text` writes the result.

It reads nothing but through the `Source`, writes nothing and logs nothing. A finding made
from an exception holds its class name only: a psycopg2 message can carry the Neon host.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

import json
from collections import defaultdict
from collections.abc import Container, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from datetime import date, timedelta
from time import monotonic
from typing import Literal, NamedTuple

from calendar_nyse import recent_sessions, trading_days
from constants import UNAVAILABLE_AGE_TRADING_DAYS
from stored_values_accepted import Exemptions, Restart
from stored_values_figures import ConnectionLost, OutOfTime, PairDay, SessionFigures, Source
from stored_values_judge import (
    HEALTHY_SESSIONS,
    MIN_HEALTHY,
    PAIR_SESSIONS,
    RECENT_SESSIONS,
    SLOW_RULES,
    Entry,
    Finding,
    Series,
    TableHistory,
    bar_healthy,
    judge_pairs,
    judge_ratio,
    judge_session,
)
from stored_values_tables import SKIPPED, TABLES, Table

SEED_SESSIONS = 30  # how far back a table with no history starts
FAILED_SHARE = 0.25  # over this share of the due tables failing, the nightly step has failed

ETF_RATIO = "ETF ratio"  # the two named rules, in `since` and as the group of `not checked`
TRADES_AND_FIRES = "trades and fires"

# The two named rules read these whatever tables a run is given.
_INDEX = TABLES["index_candles_1m"]
_TRADES = TABLES["ws_option_trades"]

_OUT_OF_TIME = "ran out of time"
_LOST = "lost the database"

Key = tuple[str, str, str, str]  # table, group, column, rule
Stopped = Literal["", "ran out of time", "lost the database"]


@dataclass
class OpenFinding:
    finding: Finding  # as it was last raised
    first: date
    last: date
    mailed: bool = False  # set by whoever sends the email, never by a run


@dataclass
class State:
    """What one run leaves for the next. A run changes it in place."""

    tables: dict[str, TableHistory] = field(default_factory=dict)
    pairs: list[PairDay] = field(default_factory=list)  # the last `PAIR_SESSIONS`, oldest first
    ratio_judged: date | None = None
    ratio_seed_through: date | None = None
    pairs_judged: date | None = None
    restarting: dict[str, TableHistory] = field(default_factory=dict)  # histories being rebuilt
    restarts_done: set[str] = field(default_factory=set)
    open: dict[Key, OpenFinding] = field(default_factory=dict)


@dataclass(frozen=True)
class RunResult:
    findings: tuple[Finding, ...]  # every one raised, any session that isn't silent
    new: tuple[OpenFinding, ...]  # open, not mailed yet
    passed: tuple[OpenFinding, ...]  # opened and closed inside this run
    still_open: tuple[OpenFinding, ...]  # open, mailed before
    closed: tuple[OpenFinding, ...]
    on_trial: tuple[OpenFinding, ...]  # open, and kept out of the four above
    judged: Mapping[str, tuple[date, ...]]  # per table, the sessions judged in this run
    # Per table that a plain run judged, the different column names judged in this run.
    columns: Mapping[str, int]
    stopped: Stopped
    failed: tuple[str, ...]  # tables with a read that failed
    left: tuple[str, ...]  # due tables left for next time
    seconds: Mapping[str, float]
    columns_without_history: int
    restarting: tuple[str, ...]  # restarts that are not finished, each with the reason
    stuck: tuple[str, ...] = ()  # those of them that aren't waiting for their `since`, by name


class _Session(NamedTuple):
    """One session due for one table, and which of its two judgments."""

    session: date
    plain: bool
    tape: bool
    refilled: bool = False


class _Due(NamedTuple):
    sessions: list[_Session]
    seed_through: date | None  # for a table that starts its history with these


# ---------------------------------------------------------------------------
# What is due
# ---------------------------------------------------------------------------


def _after(judged: date | None, since: date | None, target: date) -> date:
    """The day the due sessions start: after the last judged one, or else `since`, or else
    `SEED_SESSIONS` sessions back."""
    if judged is not None:
        return judged + timedelta(days=1)
    return since or recent_sessions(target, SEED_SESSIONS)[0]


def _silent_until(sessions: list[date], judged: date | None, since: date | None) -> date | None:
    """When something with no history starts, every session up to the last but one is silent,
    so only what is still wrong at the end is reported. Nothing is silent with `since`."""
    if judged is None and since is None and len(sessions) > 1:
        return sessions[-2]
    return None


def _waits_for_tape(session: date, last_session: date) -> bool:
    """Whether a session without a tape is still young enough to get one."""
    age = len(trading_days(session + timedelta(days=1), last_session))
    return age <= UNAVAILABLE_AGE_TRADING_DAYS


def _due(
    source: Source,
    table: Table,
    history: TableHistory,
    *,
    last_session: date,
    tape_days: Container[date],
    since: date | None,
    refilled: tuple[date, date] | None,
) -> _Due:
    """The sessions to read for one table, in the order to read them. No query is made.

    Tape runs go oldest first and stop at the first session whose tape may still come. The
    refilled sessions come last, so they are judged against the ones outside the range.
    """
    target = recent_sessions(last_session, table.lag + 1)[0]
    judged = history.judged
    start = _after(judged, since, target)
    plain = [day for day in trading_days(start, target) if source.has(table, day)]
    seed_through = _silent_until(plain, judged, since)

    again: list[date] = []
    if refilled is not None:
        first, last = refilled
        again = [day for day in trading_days(first, min(last, target)) if source.has(table, day)]

    queue: list[date] = []
    tape_again: list[date] = []
    if table.tape_columns:
        if history.tape_judged is not None:
            tape_start = history.tape_judged + timedelta(days=1)
        elif judged is None:
            tape_start = start
        else:
            tape_start = recent_sessions(target, SEED_SESSIONS)[0]
        for day in trading_days(tape_start, target):
            if not source.has(table, day):
                continue
            if day in tape_days:
                queue.append(day)
            elif _waits_for_tape(day, last_session):
                break
        tape_again = [
            day for day in again if day in tape_days and (day in queue or day < tape_start)
        ]

    first_time = set(plain) - set(again)
    taped = set(queue) - set(again)
    sessions = [
        _Session(day, day in first_time, day in taped) for day in sorted(first_time | taped)
    ]
    sessions += [_Session(day, True, day in tape_again, refilled=True) for day in again]
    return _Due(sessions, seed_through)


def _columns_to_read(
    table: Table, names: frozenset[str], plain: bool, tape: bool
) -> frozenset[str] | None:
    """`only` for one read: None when every column is needed."""
    if plain and tape:
        return None
    if tape:
        return frozenset(table.tape_columns)
    return names - set(table.tape_columns) if table.tape_columns else None


# ---------------------------------------------------------------------------
# Restarts
# ---------------------------------------------------------------------------


def _restart_key(restart: Restart) -> str:
    return json.dumps([restart.table, restart.group, restart.column, restart.since.isoformat()])


def _restart_name(restart: Restart) -> str:
    parts = (restart.table, restart.group, restart.column)
    return f"{' · '.join(part for part in parts if part)} since {restart.since.isoformat()}"


def _names(restart: Restart, group: str, column: str) -> bool:
    """Whether the restart names the series. A group's own has column "", and a restart that
    names a column leaves every group's own."""
    if column:
        return restart.column in (None, column) and restart.group in (None, group)
    return restart.column is None and restart.group in (None, group)


def _drop(restart: Restart, history: TableHistory) -> None:
    history.groups = {
        group: series for group, series in history.groups.items() if not _names(restart, group, "")
    }
    history.columns = {
        key: series for key, series in history.columns.items() if not _names(restart, *key)
    }


@contextmanager
def _set_aside(history: TableHistory, restarts: list[Restart]) -> Iterator[None]:
    """Judge a session with the series these restarts name out of the history: it finds none
    of them, so nothing compares it with one, and what it puts in them is thrown away."""
    groups, columns = history.groups, history.columns
    for restart in restarts:
        _drop(restart, history)
    try:
        yield
    finally:
        for restart in restarts:
            _drop(restart, history)  # what the session put in
        history.groups |= {
            group: series
            for group, series in groups.items()
            if any(_names(restart, group, "") for restart in restarts)
        }
        history.columns |= {
            key: series
            for key, series in columns.items()
            if any(_names(restart, *key) for restart in restarts)
        }


def _take_over(restart: Restart, rebuilt: TableHistory, history: TableHistory) -> None:
    """The series the restart names, from the rebuilt history into the live one."""
    for group, series in rebuilt.groups.items():
        if _names(restart, group, ""):
            history.groups[group] = series
    for key, series in rebuilt.columns.items():
        if _names(restart, *key):
            history.columns[key] = series


# ---------------------------------------------------------------------------
# Figures and series
# ---------------------------------------------------------------------------


def _for_judge(figures: SessionFigures, restarting: list[Restart]) -> SessionFigures:
    """The figures without groups and columns of no rows, and without the columns a restart
    that isn't finished names."""
    groups = {label: found for label, found in figures.groups.items() if found.rows}
    columns = {
        key: found
        for key, found in figures.columns.items()
        if found.rows and not any(_names(restart, *key) for restart in restarting)
    }
    return replace(figures, groups=groups, columns=columns)


def _every_series(history: TableHistory) -> list[Series]:
    return [*history.groups.values(), *history.columns.values()]


def _remember(history: TableHistory) -> None:
    """Keep each series' lists as they are before the first refilled session is judged."""
    for series in _every_series(history):
        series.before = Series([*series.recent], [*series.healthy])


def _forget(history: TableHistory, session: date) -> None:
    """Drop a session that is judged again. `before.healthy` alone still says it was there."""

    def without(entries: list[Entry]) -> list[Entry]:
        return [entry for entry in entries if entry.session != session]

    for series in _every_series(history):
        series.recent, series.healthy = without(series.recent), without(series.healthy)
        if series.before is not None:
            series.before.recent = without(series.before.recent)


def _in_date_order(series: Series) -> None:
    """After refilled sessions: split the entries by date again into the latest and the healthy
    ones before them. A flagged entry that those sessions pushed out of `recent` is put back,
    or a healthy one would take its place there and an open finding would then flag it."""
    entries = [*series.healthy, *series.recent]
    if series.before is not None:
        held = {entry.session for entry in entries}
        entries += [entry for entry in series.before.recent if entry.session not in held]
        series.before = None
    entries.sort(key=lambda entry: entry.session)
    series.recent = entries[-RECENT_SESSIONS:]
    older = entries[:-RECENT_SESSIONS]
    healthy = [entry for entry in older if not (entry.flagged or entry.early_close)]
    series.healthy = healthy[-HEALTHY_SESSIONS:]


def _later(one: date | None, other: date | None) -> date | None:
    return max((day for day in (one, other) if day is not None), default=None)


# ---------------------------------------------------------------------------
# A run
# ---------------------------------------------------------------------------


class _Run:
    def __init__(
        self,
        source: Source,
        state: State,
        exemptions: Exemptions,
        *,
        last_session: date,
        tape_days: Container[date],
        since: Mapping[str, date],
        refilled: tuple[date, date] | None,
        tables: Mapping[str, Table],
    ) -> None:
        self.source = source
        self.state = state
        self.exemptions = exemptions
        self.last_session = last_session
        self.tape_days = tape_days
        self.since = since
        self.refilled = refilled
        self.tables = tables
        self.whole = set(TABLES) <= set(tables)

        self.findings: list[Finding] = []
        self.born: set[Key] = set()  # findings this run opened, closed since or not
        self.shut: dict[Key, OpenFinding] = {}  # closed in this run
        self.judged: defaultdict[str, set[date]] = defaultdict(set)
        self.columns: defaultdict[str, set[str]] = defaultdict(set)
        self.plain: set[str] = set()  # tables a run without tape judged
        self.seconds: defaultdict[str, float] = defaultdict(float)
        self.failed: list[str] = []
        self.left: list[str] = []
        self.stopped: Stopped = ""
        # Restarts not finished, by key, and why.
        self.unfinished: dict[str, tuple[Restart, str]] = {}
        self.waiting: dict[str, Restart] = {}  # those whose `since` has not been judged

    def _listed(self, name: str) -> Table | None:
        return self.tables.get(name) or TABLES.get(name)

    # -- open findings --------------------------------------------------------

    def _raise(self, finding: Finding) -> None:
        """Open the finding, or move an open one on. One that this run closed is opened again
        as it was, so a run holds each finding once."""
        if self.exemptions.accepted(finding):
            return
        self.findings.append(finding)
        key = finding.key
        entry = self.state.open.get(key)
        if entry is None:
            entry = self.shut.pop(key, None)
            if entry is None:
                entry = OpenFinding(finding, finding.session, finding.session)
                self.born.add(key)
            self.state.open[key] = entry
        if finding.session >= entry.last:
            entry.finding, entry.last = finding, finding.session

    def _close(self, key: Key) -> None:
        self.shut[key] = self.state.open.pop(key)

    def _close_not_checked(self, table: str, group: str, session: date) -> None:
        """A read worked. One of an older session says nothing about a later failure."""
        key = (table, group, "", "not checked")
        entry = self.state.open.get(key)
        if entry is not None and entry.last <= session:
            self._close(key)

    def _close_passed(self, passed: set[Key], session: date) -> None:
        """Close the findings whose own rule ran for `session` and passed. One raised for a
        later session stays open."""
        for key, entry in list(self.state.open.items()):
            if key in passed and entry.last <= session:
                self._close(key)

    def _close_answered(self) -> None:
        """What needs no query: an `Accept` covers it or its table ignores the column, both
        silent, or its table is no longer listed."""
        for key, entry in list(self.state.open.items()):
            finding = entry.finding
            table = self._listed(finding.table)
            ignored = table is not None and finding.column in table.ignore
            if ignored or self.exemptions.accepted(finding):
                del self.state.open[key]
            elif finding.rule != "unknown table" and finding.table not in TABLES:
                self._close(key)

    def _compare_tables(self, found: Mapping[str, object]) -> None:
        """`unknown table`: a name in the database and in neither list, or the other way."""
        listed = set(TABLES) | set(SKIPPED)
        unknown = dict.fromkeys(set(found) - listed, "in the database but in neither list")
        unknown |= dict.fromkeys(listed - set(found), "listed but not in the database")
        for name in sorted(unknown):
            note = unknown[name]
            self._raise(Finding(name, "", "", "unknown table", self.last_session, note))
        for key, entry in list(self.state.open.items()):
            if entry.finding.rule == "unknown table" and entry.finding.table not in unknown:
                self._close(key)

    # -- the named rules ------------------------------------------------------

    def _rule_sessions(self, judged: date | None, name: str, table: Table) -> list[date]:
        start = _after(judged, self.since.get(name), self.last_session)
        return [
            day for day in trading_days(start, self.last_session) if self.source.has(table, day)
        ]

    def _ratio(self, sessions: list[date]) -> None:
        seed_through = _silent_until(sessions, self.state.ratio_judged, self.since.get(ETF_RATIO))
        for session in sessions:
            try:
                ratios = self.source.etf_ratio(session)
            except (OutOfTime, ConnectionLost):
                raise
            except Exception as error:
                self._raise_not_checked(_INDEX.name, ETF_RATIO, session, error)
                return
            self._close_not_checked(_INDEX.name, ETF_RATIO, session)
            if self.state.ratio_judged is None:
                self.state.ratio_seed_through = seed_through
            self.state.ratio_judged = session
            silent = self.state.ratio_seed_through
            if silent is not None and session <= silent:
                continue
            outcome = judge_ratio(ratios, session)
            for finding in outcome.findings:
                self._raise(finding)
            self._close_passed(outcome.passed, session)

    def _pairs(self, sessions: list[date]) -> None:
        added = False
        for session in sessions:
            try:
                day = self.source.pairs(session)
            except (OutOfTime, ConnectionLost):
                raise
            except Exception as error:
                self._raise_not_checked(_TRADES.name, TRADES_AND_FIRES, session, error)
                break
            self._close_not_checked(_TRADES.name, TRADES_AND_FIRES, session)
            if all(held.session != day.session for held in self.state.pairs):
                days = sorted([*self.state.pairs, day], key=lambda held: held.session)
                self.state.pairs = days[-PAIR_SESSIONS:]
            self.state.pairs_judged = session
            added = True
        if not added:
            return
        outcome = judge_pairs(self.state.pairs)
        for finding in outcome.findings:
            self._raise(finding)
        self._close_passed(outcome.passed, self.state.pairs[-1].session)

    def _raise_not_checked(self, table: str, group: str, session: date, error: Exception) -> None:
        self._raise(Finding(table, group, "", "not checked", session, type(error).__name__))

    # -- a table --------------------------------------------------------------

    def _table(self, table: Table, due: _Due, names: frozenset[str]) -> None:
        """Read and judge a table's due sessions, in order. A failed read ends the table."""
        name = table.name
        restarting = [
            restart
            for key, (restart, _) in self.unfinished.items()
            if key in self.state.restarting and restart.table == name
        ]
        refilled = False
        try:
            for item in due.sessions:
                only = _columns_to_read(table, names, item.plain, item.tape)
                try:
                    figures = self.source.session(table, item.session, only=only)
                except (OutOfTime, ConnectionLost):
                    raise
                except Exception as error:
                    self._raise_not_checked(name, "", item.session, error)
                    self.failed.append(name)
                    return
                self._close_not_checked(name, "", item.session)
                history = self.state.tables.setdefault(name, TableHistory())
                if history.judged is None:
                    history.seed_through = due.seed_through
                self._drop_waiting(name, item.session, history)
                if item.refilled:
                    if not refilled:
                        refilled = True
                        _remember(history)
                    _forget(history, item.session)
                figures = _for_judge(figures, restarting)
                if item.plain:
                    self._judge(table, history, figures, item, tape=False)
                if item.tape:
                    self._judge(table, history, figures, item, tape=True)
        finally:
            if refilled:  # they were pushed last, whatever their dates
                for series in _every_series(self.state.tables[name]):
                    _in_date_order(series)
                self._bar(name)  # one can have left `recent` before a refilled session raised it

    def _judge(
        self,
        table: Table,
        history: TableHistory,
        figures: SessionFigures,
        item: _Session,
        *,
        tape: bool,
    ) -> None:
        judged, tape_judged = history.judged, history.tape_judged
        with _set_aside(history, self._restarted_after(table.name, item.session)):
            outcome = judge_session(table, figures, history, self.exemptions, tape=tape)
        history.judged = _later(judged, history.judged)  # a refilled session can be older
        history.tape_judged = _later(tape_judged, history.tape_judged)

        self.judged[table.name].add(item.session)
        self.columns[table.name] |= {
            column for _, column in figures.columns if (column in table.tape_columns) == tape
        }
        if not tape:
            self.plain.add(table.name)
        silent = history.seed_through is not None and item.session <= history.seed_through
        if not silent or item.refilled:
            for finding in outcome.findings:
                self._raise(finding)
            self._close_passed(outcome.passed, item.session)
        else:
            for finding in outcome.findings:  # nothing opens, so each finding bars by itself
                bar_healthy(history, finding)
        self._bar(table.name)  # after the closing, so the night that closes one can be healthy

    def _bar(self, table: str) -> None:
        """Keep the healthy lists as they are under each open finding of the table. A session
        from before a finding's `first`, refilled or with a late tape, is no exception."""
        for entry in self.state.open.values():
            if entry.finding.table == table:
                bar_healthy(self.state.tables[table], entry.finding)

    # -- restarts -------------------------------------------------------------

    def _start_restarts(self) -> None:
        """Drop what each new restart names, before anything is judged. One whose `since` is
        after the last judged session waits: see `_drop_waiting`."""
        for restart in self.exemptions.restarts:
            key = _restart_key(restart)
            if key in self.state.restarts_done:
                continue
            if restart.table not in TABLES:
                if self.whole:
                    self.unfinished[key] = (restart, "not a checked table")
                continue
            table = self.tables.get(restart.table)
            if table is None:
                continue
            if key not in self.state.restarting:
                history = self.state.tables.get(restart.table)
                if history is None or history.judged is None:
                    self.unfinished[key] = (restart, "not judged yet")
                    continue
                if restart.since > history.judged:
                    self.waiting[key] = restart
                    self.unfinished[key] = (restart, f"waits for {restart.since.isoformat()}")
                    continue
                self._drop_for(restart, history)
                if table.keeps is not None:  # nothing to read again: the rows are trimmed
                    self.state.restarts_done.add(key)
                    continue
                self.state.restarting[key] = TableHistory()
            self.unfinished[key] = (restart, "")

    def _drop_waiting(self, table: str, session: date, history: TableHistory) -> None:
        """Right before the first session from its `since` is judged, a waiting restart drops
        its series and is done: there is nothing older to read again."""
        for key, restart in list(self.waiting.items()):
            if restart.table == table and session >= restart.since:
                self._drop_for(restart, history)
                self.state.restarts_done.add(key)
                del self.waiting[key], self.unfinished[key]

    def _drop_for(self, restart: Restart, history: TableHistory) -> None:
        """Drop the series a restart names. A re-read of the same table that is under way may
        have read sessions from before this `since` into them, so it starts over."""
        _drop(restart, history)
        for other in self.exemptions.restarts:
            key = _restart_key(other)
            if other.table == restart.table and key in self.state.restarting:
                self.state.restarting[key] = TableHistory()

    def _restarted_after(self, table: str, session: date) -> list[Restart]:
        """The table's restarts that have dropped their series, now or in an earlier run, and
        whose `since` is after the session."""
        dropped = self.state.restarts_done.union(self.state.restarting)
        return [
            restart
            for restart in self.exemptions.restarts
            if restart.table == table
            and session < restart.since
            and _restart_key(restart) in dropped
        ]

    def _rereads(self) -> list[tuple[str, Restart]]:
        """The restarts that have sessions to read again."""
        return [
            (key, restart)
            for key, (restart, _) in self.unfinished.items()
            if key in self.state.restarting
        ]

    def _restart(self, columns: Mapping[str, tuple]) -> None:
        """Rebuild the histories of the unfinished restarts, one after another, until the run
        is out of time or has lost the database."""
        halted = self.stopped
        for key, restart in self._rereads():
            if halted:
                self.unfinished[key] = (restart, halted)
                continue
            if restart.table not in columns:
                self.unfinished[key] = (restart, "not in the database")
                continue
            table = self.tables[restart.table]
            names = frozenset(column.name for column in columns[restart.table])
            began = monotonic()
            try:
                self._reread(key, restart, table, names)
            except OutOfTime:
                halted = _OUT_OF_TIME
                self.unfinished[key] = (restart, halted)
            except ConnectionLost:
                halted = _LOST
                self.unfinished[key] = (restart, halted)
            except Exception as error:
                self.unfinished[key] = (restart, type(error).__name__)
            self.seconds[table.name] += monotonic() - began

    def _reread(self, key: str, restart: Restart, table: Table, names: frozenset[str]) -> None:
        """Judge the latest `SEED_SESSIONS` sessions since the restart into its own history,
        silently, from where it stopped. Once there, its series replace the live ones. Nothing
        a re-read finds is reported: a problem that lasts is raised by a later night, by a
        comparing rule only once the rebuilt series holds `MIN_HEALTHY` healthy sessions. What
        it finds does bar the nights that wait, or the fault would be normal by then."""
        history, rebuilt = self.state.tables[table.name], self.state.restarting[key]
        window = [
            day
            for day in recent_sessions(history.judged, SEED_SESSIONS)
            if day >= restart.since and self.source.has(table, day)
        ]
        plain = {day for day in window if rebuilt.judged is None or day > rebuilt.judged}
        tape: set[date] = set()
        named = table.tape_columns and restart.column in (None, *table.tape_columns)
        if named and history.tape_judged is not None:
            tape = {
                day
                for day in window
                if day in self.tape_days
                and day <= history.tape_judged
                and (rebuilt.tape_judged is None or day > rebuilt.tape_judged)
            }
        for session in sorted(plain | tape):
            if restart.column is None:
                only = _columns_to_read(table, names, session in plain, session in tape)
            else:
                only = frozenset((restart.column,))
            figures = _for_judge(self.source.session(table, session, only=only), [])
            with _set_aside(rebuilt, self._restarted_after(table.name, session)):
                for is_tape, days in ((False, plain), (True, tape)):
                    if session in days:
                        outcome = judge_session(
                            table, figures, rebuilt, self.exemptions, tape=is_tape
                        )
                        for finding in outcome.findings:
                            bar_healthy(rebuilt, finding)
        _take_over(restart, rebuilt, history)
        self._bar(table.name)  # a finding may be open since before the restart
        del self.state.restarting[key], self.unfinished[key]
        self.state.restarts_done.add(key)

    # -- the whole run --------------------------------------------------------

    def run(self) -> RunResult:
        self._close_answered()
        self._start_restarts()

        due: dict[str, _Due] = {}
        for name, table in self.tables.items():
            found = _due(
                self.source,
                table,
                self.state.tables.get(name) or TableHistory(),
                last_session=self.last_session,
                tape_days=self.tape_days,
                since=self.since.get(name),
                refilled=self.refilled,
            )
            if found.sessions:
                due[name] = found
        ratio: list[date] = []
        pairs: list[date] = []
        if self.whole:
            ratio = self._rule_sessions(self.state.ratio_judged, ETF_RATIO, _INDEX)
            pairs = self._rule_sessions(self.state.pairs_judged, TRADES_AND_FIRES, _TRADES)

        if due or ratio or pairs or self._rereads():
            self._read(due, ratio, pairs)
        return self._result()

    def _oldest_first(self, due: Mapping[str, _Due]) -> list[str]:
        """The table judged longest ago first, then the list's order."""

        def judged(name: str) -> date:
            history = self.state.tables.get(name)
            return date.min if history is None or history.judged is None else history.judged

        return sorted(due, key=judged)

    def _stop(self, stop: Exception, left: list[str]) -> None:
        self.stopped = _LOST if isinstance(stop, ConnectionLost) else _OUT_OF_TIME
        self.left = left

    def _read(self, due: dict[str, _Due], ratio: list[date], pairs: list[date]) -> None:
        """The column list, the two named rules, the tables and then the restarts."""
        try:
            columns = self.source.columns()
        except (OutOfTime, ConnectionLost) as stop:
            self._stop(stop, self._oldest_first(due))
            for key, restart in self._rereads():
                self.unfinished[key] = (restart, self.stopped)
            return
        for key, entry in list(self.state.open.items()):
            found = columns.get(entry.finding.table)
            column = entry.finding.column
            if column and found is not None and column not in {one.name for one in found}:
                self._close(key)  # the column is gone
        if self.whole and (due or ratio or pairs):
            self._compare_tables(columns)

        queue = [name for name in self._oldest_first(due) if name in columns]
        try:
            if ratio:
                self._ratio(ratio)
            if pairs:
                self._pairs(pairs)
            for at, name in enumerate(queue):
                began = monotonic()
                try:
                    names = frozenset(column.name for column in columns[name])
                    self._table(self.tables[name], due[name], names)
                except (OutOfTime, ConnectionLost):
                    queue = queue[at:]
                    raise
                finally:
                    self.seconds[name] += monotonic() - began
        except (OutOfTime, ConnectionLost) as stop:
            self._stop(stop, queue)
        self._restart(columns)

    # -- what it hands back ---------------------------------------------------

    def _on_trial(self, finding: Finding) -> bool:
        table = self._listed(finding.table)
        return table is not None and table.trial and finding.rule in SLOW_RULES

    def _without_history(self) -> int:
        """The column names judged in this run of which no group has `MIN_HEALTHY` healthy
        sessions."""
        count = 0
        for table, judged in self.columns.items():
            have = {
                column
                for (_, column), series in self.state.tables[table].columns.items()
                if len(series.healthy) >= MIN_HEALTHY
            }
            count += len(judged - have)
        return count

    def _result(self) -> RunResult:
        def shown(entries: list[OpenFinding]) -> tuple[OpenFinding, ...]:
            kept = (entry for entry in entries if not self._on_trial(entry.finding))
            return tuple(sorted(kept, key=lambda entry: entry.finding.key))

        opened = [self.state.open[key] for key in sorted(self.state.open)]
        return RunResult(
            findings=tuple(self.findings),
            new=shown([entry for entry in opened if not entry.mailed]),
            passed=shown([entry for key, entry in self.shut.items() if key in self.born]),
            still_open=shown([entry for entry in opened if entry.mailed]),
            closed=shown([entry for key, entry in self.shut.items() if key not in self.born]),
            on_trial=tuple(entry for entry in opened if self._on_trial(entry.finding)),
            judged={name: tuple(sorted(days)) for name, days in self.judged.items()},
            columns={
                name: len(found) for name, found in self.columns.items() if name in self.plain
            },
            stopped=self.stopped,
            failed=tuple(self.failed),
            left=tuple(self.left),
            seconds=dict(self.seconds),
            columns_without_history=self._without_history(),
            restarting=tuple(
                f"{_restart_name(restart)}: {reason}"
                for restart, reason in self.unfinished.values()
            ),
            stuck=tuple(
                _restart_name(restart)
                for key, (restart, _) in self.unfinished.items()
                if key not in self.waiting
            ),
        )


def run_check(
    source: Source,
    state: State,
    exemptions: Exemptions,
    *,
    last_session: date,
    tape_days: Container[date],
    since: Mapping[str, date] | None = None,
    refilled: tuple[date, date] | None = None,
    tables: Mapping[str, Table] = TABLES,
) -> RunResult:
    """Judge what is due up to `last_session` and change `state` in place.

    `tape_days` are the days whose tape has landed. `since` names the first session of a table
    with no history, or of the named rules `ETF_RATIO` and `TRADES_AND_FIRES`. The sessions of
    `refilled`, first and last included, are judged again. The named rules and `unknown table`
    run only when `tables` has every name in `TABLES`.

    A run out of time or without its database returns what it judged, with `stopped` set. A
    failed read is a `not checked` finding. Only a failed column list raises.
    """
    return _Run(
        source,
        state,
        exemptions,
        last_session=last_session,
        tape_days=tape_days,
        since=since or {},
        refilled=refilled,
        tables=tables,
    ).run()
