"""Judging the figures of the nightly stored-values check.

A history holds one series of past figures for each group of a table and one for each column
of each group. A session's figures are pushed onto them, judged by the rules, and what a
finding counted is flagged. A session is healthy, and joins the list that normal is taken
from, once it is `RECENT_SESSIONS` old, unflagged and not an early close. The wait lets a
rule that needs several sessions flag the first bad ones before they count as normal. Two
more things are flagged: a night that only a floor kept `zero` from being raised on
(`_Check.held`), and every session still waiting in a series that a finding covers, while it
is open or when a silent run finds it (`bar_healthy`), so that a fault's own nights do not
become normal. The rules in `_NO_BAR_RULES` are the exception: `bar_healthy` leaves their
findings alone. A rule that compares with normal runs once the list holds `MIN_HEALTHY`
sessions it can use, and "usual" is their median.

A judgment also says which rules it passed: each rule that ran on a series, had what it needs
to give an answer and found nothing. A rule that was skipped, short of history or values, or
hidden by an earlier one of its ladder is neither a finding nor passed, so it closes nothing.
Nor is one that found nothing only because of a floor or a shortened day (`_Check.proves`),
or `size` by a value past every healthy session that it could not raise.

`judge_ratio` and `judge_pairs` judge the two named rules, from their own reads.

Pure: nothing here reads or writes anything outside the history it is given. A note holds
counts, shares, ratios and dates, never a stored value.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from collections.abc import Callable, Container, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, timedelta
from functools import partial
from itertools import pairwise
from statistics import median
from typing import Literal, NamedTuple

from calendar_nyse import (
    CASH_CLOSE_MIN_ET,
    CASH_OPEN_MIN_ET,
    EARLY_CLOSE_DATES,
    previous_trading_day,
)
from stored_values_accepted import Exemptions
from stored_values_figures import ColumnFigures, GroupRows, PairDay, SessionFigures
from stored_values_tables import Table

RECENT_SESSIONS = 10  # a session this old can join the healthy list; `dead column` counts these
HEALTHY_SESSIONS = 20
WHOLE = "*"  # the table total, as a group label

MIN_HEALTHY = 5  # healthy sessions a comparing rule needs
USUALLY_THERE = 0.8  # share of healthy sessions with rows, for `gone` and `silent`
NORMALLY = 0.9  # share of healthy sessions a column moves in (`frozen`) or changes in (`copied`)
FEW_ROWS_SHARE = 0.5
TIME_DRIFT_MINUTES = 30
SHARE_JUMP = 0.20
MIN_ROWS = 10  # the fewest rows a one-night rule takes; a group with a lower median is small
SMALL_GROUP_RUN = 3  # sessions running, for `empty` and `zero` in a small column
COPIED_COLUMNS = 3  # the fewest columns that repeat for `copied` in a small group
SIZE_FACTOR = 3.0
SHIFT_SESSIONS = 5
SILENT_SESSIONS = 3
MANY_GROUPS = 10
NEGATIVE_SESSIONS = 5
NEGATIVE_MIN_ROWS = 50  # values that are not empty, over those sessions
PAIR_SESSIONS = 20
MIN_SHARED_MINUTES = 30  # of an index and its ETF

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

SLOW_RULES: frozenset[Rule] = frozenset(  # the rules that need several sessions
    (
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
    )
)

_NO_BAR_RULES: frozenset[Rule] = frozenset(  # `bar_healthy` leaves their findings alone
    (
        # Their group and column name no session series.
        "not checked",
        "unknown table",
        "index is a multiple of its ETF",
        "input without output",
        # Tonight's rows alone raise and pass them, so no night of the fault goes unflagged.
        "no rows",
        "wrong day",
        "outside its window",
    )
)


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


class Judged(NamedTuple):
    """What one judgment found, and the key of every rule that ran and found nothing."""

    findings: list[Finding]
    passed: set[tuple[str, str, str, str]]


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
    # The run layer's, never saved: both lists as they were before the refilled sessions it is
    # judging, which pass through `recent` whatever their dates.
    before: Series[F] | None = None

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


class _Check(NamedTuple):
    """A rule that could run on a series, and what it found there. A rule that could not run
    has no `_Check`."""

    hit: _Hit | None
    way: str = ""  # which way a `size` moved: "up" or "down"
    proves: bool = True  # False: it found nothing, but that is no sign the series is healthy
    held: bool = False  # True: a floor kept the rule from raising it, so tonight isn't healthy


_CheckKey = tuple[str, str, Rule]  # (group, column, rule); the column is "" but for `size`


def _usual(values: Iterable[float]) -> float | None:
    """The median of what the healthy list holds, or None with under `MIN_HEALTHY` of them."""
    found = list(values)
    return median(found) if len(found) >= MIN_HEALTHY else None


def _closed_early(session: date) -> int:
    """How many minutes before the usual close the cash session ends; 0 on a normal day."""
    hour = EARLY_CLOSE_DATES.get(session.isoformat())
    return 0 if hour is None else CASH_CLOSE_MIN_ET - hour * 60


# ---------------------------------------------------------------------------
# The rules on a group or a whole table
# ---------------------------------------------------------------------------


def _no_rows(series: Series[GroupRows] | None) -> _Hit:
    """`no rows`, saying the usual when the healthy list has one."""
    healthy = series.healthy if series else []
    usual = _usual(entry.figures.rows for entry in healthy if entry.figures.rows)
    return _Hit("no rows", "no rows" if usual is None else f"no rows (usually {usual:,.0f})")


def _usual_if_there(series: Series[GroupRows]) -> float | None:
    """The usual rows of a series that has rows in `USUALLY_THERE` of its healthy sessions."""
    healthy = [entry.figures.rows for entry in series.healthy]
    present = [count for count in healthy if count]
    if len(healthy) < MIN_HEALTHY or len(present) / len(healthy) < USUALLY_THERE:
        return None
    return median(present)


def _table_hit(table: Table, figures: SessionFigures, history: TableHistory) -> _Hit | None:
    """`no rows` for the whole table: a feed or daily table with none, or an empty sample
    window."""
    total = sum(found.rows for found in figures.groups.values())
    if (table.kind != "events" and not total) or figures.empty_windows:
        if total:
            return _Hit("no rows", f"no rows in sample windows: {figures.empty_windows}")
        return _no_rows(history.groups.get(WHOLE))
    return None


def _group_hits(
    must: Iterable[str], figures: SessionFigures, history: TableHistory
) -> Iterator[tuple[str, _Hit]]:
    """What is wrong with tonight's groups, as (group label, hit): one of `must` with no rows,
    and rows on the wrong day or outside the window."""
    for label in must:
        if label not in figures.groups:
            yield label, _no_rows(history.groups.get(label))
    for label, found in figures.groups.items():
        if found.wrong_day:
            note = f"{found.wrong_day} of {found.rows} rows filed under the wrong day"
            yield label, _Hit("wrong day", note)
        if found.outside:
            note = f"{found.outside} of {found.rows} rows outside its window"
            yield label, _Hit("outside its window", note)


def _gone_hits(table: Table, history: TableHistory) -> Iterator[tuple[str, _Hit]]:
    """A group that is usually there and has no rows tonight, though nobody listed it."""
    if table.kind == "events" or table.sampled:
        return
    for label, series in history.groups.items():
        if label in (WHOLE, "", *table.must) or series.recent[-1].figures.rows:
            continue
        usual = _usual_if_there(series)
        if usual is not None:
            yield label, _Hit("gone", f"no rows (usually {usual:,.0f})")


def _plain_passes(
    table: Table, figures: SessionFigures, history: TableHistory
) -> Iterator[tuple[str, Rule]]:
    """(group label, rule) for each rule on a group or the whole table that tonight's rows
    answer by themselves and that found nothing. A sampled table does not pass `no rows` as a
    whole on an early close: a window after the close was not looked at."""
    total = sum(found.rows for found in figures.groups.values())
    looked = not (table.sampled and _closed_early(figures.session))
    if total and not figures.empty_windows and looked:
        yield WHOLE, "no rows"
    for label, found in figures.groups.items():
        yield label, "no rows"  # off `must` too: a finding from when it was on has to close
        yield label, "gone"
        if not found.wrong_day:
            yield label, "wrong day"
        if not found.outside:
            yield label, "outside its window"
    if (
        table.kind == "events"
        and table.silent
        and any(entry.figures.rows for entry in history.groups[WHOLE].recent[-SILENT_SESSIONS:])
    ):
        yield WHOLE, "silent"


def _silent_hits(table: Table, history: TableHistory) -> Iterator[tuple[str, _Hit]]:
    """An `events` table that usually has rows and has had none for `SILENT_SESSIONS`."""
    if table.kind != "events" or not table.silent:
        return
    series = history.groups[WHOLE]
    if any(entry.figures.rows for entry in series.recent[-SILENT_SESSIONS:]):
        return
    usual = _usual_if_there(series)
    if usual is not None:
        note = f"no rows for {SILENT_SESSIONS} sessions (usually {usual:,.0f})"
        yield WHOLE, _Hit("silent", note, SILENT_SESSIONS)


def _group_checks(
    table: Table, series: Series[GroupRows], session: date
) -> Iterator[tuple[Rule, _Check]]:
    """`few rows`, `started late` and `stopped early` for a group with rows tonight. On an
    early close the usual rows and last minute shrink with the cash session, so finding
    nothing then is no proof for `few rows` or `stopped early`, and `cme` tables are left
    alone. A time note rounds its minutes up, so it never names the minutes that are still
    allowed."""
    closed = _closed_early(session)
    if table.kind == "events" or table.sampled or (table.cut == "cme" and closed):
        return
    tonight = series.recent[-1].figures
    healthy = [entry.figures for entry in series.healthy if entry.figures.rows]

    usual = _usual(found.rows for found in healthy)
    if usual is not None:
        length = CASH_CLOSE_MIN_ET - CASH_OPEN_MIN_ET
        few = tonight.rows < usual * (length - closed) / length * FEW_ROWS_SHARE
        note = f"{tonight.rows:,} rows (usually {usual:,.0f})"
        yield "few rows", _Check(_Hit("few rows", note) if few else None, proves=few or not closed)
    if table.kind != "feed":
        return

    first = _usual(found.first_min for found in healthy if found.first_min is not None)
    if first is not None and tonight.first_min is not None:
        late = tonight.first_min - first
        note = f"first row {math.ceil(late)} min later than usual"
        hit = _Hit("started late", note) if late > TIME_DRIFT_MINUTES else None
        yield "started late", _Check(hit)
    last = _usual(found.last_min for found in healthy if found.last_min is not None)
    if last is not None and tonight.last_min is not None:
        early = last - closed - tonight.last_min
        note = f"last row {math.ceil(early)} min earlier than usual"
        stopped = early > TIME_DRIFT_MINUTES
        hit = _Hit("stopped early", note) if stopped else None
        yield "stopped early", _Check(hit, proves=stopped or not closed)


# ---------------------------------------------------------------------------
# The rules on a column
# ---------------------------------------------------------------------------


def _never_negative(
    table: Table, group: str, column: str, recent: Sequence[Entry[ColumnFigures]]
) -> Iterator[tuple[Rule, _Check]]:
    """A column that must go negative sometimes, and hasn't lately."""
    if (group, column) not in table.signed and (WHOLE, column) not in table.signed:
        return
    last = [entry.figures for entry in recent[-NEGATIVE_SESSIONS:]]
    if len(last) < NEGATIVE_SESSIONS:
        return
    if any(found.negative for found in last):
        yield "never negative", _Check(None)
        return
    values = sum(found.rows - found.empty for found in last)
    if values >= NEGATIVE_MIN_ROWS:  # fewer can't say either way
        note = f"no negative value in {NEGATIVE_SESSIONS} sessions (values: {values})"
        yield "never negative", _Check(_Hit("never negative", note, NEGATIVE_SESSIONS))


def _small(series: Series[ColumnFigures]) -> bool:
    """Whether the column's group is small: under `MIN_ROWS` rows at the healthy median."""
    usual = _usual(entry.figures.rows for entry in series.healthy)
    return usual is not None and usual < MIN_ROWS


def _jumped(share: float, healthy: Sequence[float]) -> bool:
    """Up `SHARE_JUMP` on the usual share, and above every healthy session."""
    return round(share - median(healthy), 9) >= SHARE_JUMP and share > max(healthy)


def _share_note(share: float, usual: float, what: str) -> str:
    amount = "all" if share == 1 else f"{share:.0%}"
    return f"{amount} {what} (usually {usual:.0%} {what})"


def _empty_note(found: ColumnFigures, healthy: Sequence[ColumnFigures]) -> str | None:
    shares = [past.empty / past.rows for past in healthy]
    share = found.empty / found.rows
    return _share_note(share, median(shares), "empty") if _jumped(share, shares) else None


def _moment_forms(
    found: ColumnFigures, healthy: Sequence[ColumnFigures], small: bool
) -> Iterator[Callable[[float], bool]]:
    """`zero`'s forms on all-zero moments that hold for `found` but for their floor on rows per
    moment, each as that floor: the share of all-zero moments, and a single all-zero moment
    where none was before."""
    timed = [past for past in healthy if past.moments]
    if not found.moments or len(timed) < MIN_HEALTHY:
        return
    of_moments = [past.zero_moments / past.moments for past in timed]
    if _jumped(found.zero_moments / found.moments, of_moments):
        yield lambda per_moment: per_moment > 1
    if not small and found.zero_moments and not any(of_moments):
        yield lambda per_moment: per_moment >= MIN_ROWS


def _zero_note(found: ColumnFigures, healthy: Sequence[ColumnFigures], small: bool) -> str | None:
    """The first of `zero`'s forms that holds for `found`: the share of rows, then those on
    all-zero moments."""
    shares = [past.zero / past.rows for past in healthy]
    share = found.zero / found.rows
    if _jumped(share, shares):
        return _share_note(share, median(shares), "zero")
    if any(floor(found.rows / found.moments) for floor in _moment_forms(found, healthy, small)):
        return f"zero on every row at {found.zero_moments} of {found.moments} moments"
    return None


def _zero_held_back(found: ColumnFigures, healthy: Sequence[ColumnFigures], small: bool) -> bool:
    """Whether only its rows per moment keep a form on all-zero moments off `found`, in a
    column that usually has enough of them. One that never has can still pass `zero`."""
    usual = _usual(past.rows / past.moments for past in healthy if past.moments)
    return any(
        floor(usual) and not floor(found.rows / found.moments)
        for floor in _moment_forms(found, healthy, small)
    )


def _share_check(
    rule: Rule,
    recent: Sequence[Entry[ColumnFigures]],
    note_of: Callable[[ColumnFigures], str | None],
    small: bool,
) -> _Check:
    """`empty` or `zero`: tonight's session, or `SMALL_GROUP_RUN` running in a small column.
    A night that holds, short of the whole run, proves nothing."""
    run = SMALL_GROUP_RUN if small else 1
    notes = [note_of(entry.figures) for entry in recent[-run:]]
    if not all(notes):
        return _Check(None, proves=notes[-1] is None)
    suffix = f" for {run} sessions" if small else ""
    return _Check(_Hit(rule, notes[-1] + suffix, run))


def _frozen(tonight: ColumnFigures, healthy: Sequence[ColumnFigures]) -> bool | None:
    """One value all day in a column that moves in `NORMALLY` of the healthy sessions. None
    with too few values tonight to say."""
    if tonight.rows - tonight.empty < MIN_ROWS:
        return None
    if tonight.low != tonight.high:
        return False
    moved = sum(past.low != past.high for past in healthy)  # a column with no `low` didn't
    return moved / len(healthy) >= NORMALLY


def _same_values(one: ColumnFigures, other: ColumnFigures) -> bool:
    """Whether two sessions of a column hold the same lowest, highest and sum. A sum of floats
    can differ in its last digits when Postgres adds the same rows in another order."""
    if (one.low, one.high) != (other.low, other.high):
        return False
    if one.total is None or other.total is None:
        return one.total == other.total
    return math.isclose(one.total, other.total, rel_tol=1e-9)


def _normally_changes(healthy: Sequence[ColumnFigures]) -> bool:
    """Whether `NORMALLY` of the healthy list's neighbours differ."""
    pairs = list(pairwise(healthy))
    return sum(not _same_values(*pair) for pair in pairs) / len(pairs) >= NORMALLY


def _day_before(series: Series[ColumnFigures], session: date) -> ColumnFigures | None:
    """The column's entry before tonight's, when it is the trading day before's."""
    before = series.recent[-2]
    if before.session != previous_trading_day(session - timedelta(days=1)):
        return None
    return before.figures


def _copied(
    series: Series[ColumnFigures], session: date, healthy: Sequence[ColumnFigures]
) -> bool | None:
    """The trading day before, stored again, in a column that normally changes. None with too
    few values tonight, or no entry for that day, to say."""
    tonight = series.recent[-1].figures
    before = _day_before(series, session)
    if before is None or tonight.rows - tonight.empty < MIN_ROWS:
        return None
    return _same_values(tonight, before) and _normally_changes(healthy)


def _copied_checks(
    table: Table, history: TableHistory, columns: Sequence[tuple[str, str]], session: date
) -> Iterator[tuple[str, _Check]]:
    """`copied` in a small group, one check for the group: its columns that normally change,
    `COPIED_COLUMNS` or more, all hold what they held the trading day before. A column with
    no value in either session is left out. A group with fewer columns to compare has none."""
    if table.kind == "events":
        return
    repeats: defaultdict[str, list[bool]] = defaultdict(list)
    compared: Counter[str] = Counter()  # those with an entry for the day before
    for group, column in columns:
        series = history.columns[group, column]
        healthy = [entry.figures for entry in series.healthy]
        if not (_small(series) and _normally_changes(healthy)):
            continue
        tonight = series.recent[-1].figures
        before = _day_before(series, session)
        if tonight.low is None and (before is None or before.low is None):
            continue
        repeats[group].append(before is not None and _same_values(tonight, before))
        compared[group] += before is not None
    for group, same in repeats.items():
        if len(same) >= COPIED_COLUMNS and all(same):
            note = f"same as the session before ({len(same)} columns)"
            yield group, _Check(_Hit("copied", note))
        elif compared[group] >= COPIED_COLUMNS:
            yield group, _Check(None)


def _has_size(found: ColumnFigures) -> bool:
    """False for a session that is all zero or all empty, which says nothing about size."""
    return found.size is not None and found.size > 0


def _size_moved(ratio: float, over: str, sessions: int) -> _Check:
    text = f"{ratio:.1f}".removesuffix(".0")
    if text == "0":
        text = "under 0.1"  # a 100x drop in units must not read like an all-zero column
    hit = _Hit("size", f"{text}x its usual size{over}", sessions)
    return _Check(hit, "up" if ratio > 1 else "down")


def _size_check(series: Series[ColumnFigures]) -> _Check | None:
    """`size` for one column on a full session: None when it can't run on it. Tonight alone,
    past every healthy session, or else the median of the last `SHIFT_SESSIONS`. A tonight
    past every healthy session that neither raises, in a small group or with too few values,
    proves nothing."""
    healthy = [entry.figures.size for entry in series.healthy if _has_size(entry.figures)]
    usual = _usual(healthy)
    if usual is None:
        return None
    tonight = series.recent[-1].figures
    if not _has_size(tonight):
        return _Check(None)
    past_every = tonight.size > SIZE_FACTOR * max(healthy) or tonight.size * SIZE_FACTOR < min(
        healthy
    )
    if past_every and not _small(series) and tonight.rows - tonight.empty >= MIN_ROWS:
        return _size_moved(tonight.size / usual, "", 1)
    usable = [
        at
        for at, entry in enumerate(series.recent)
        if not entry.early_close and _has_size(entry.figures)
    ]
    if len(usable) >= SHIFT_SESSIONS:
        last = usable[-SHIFT_SESSIONS:]
        shifted = median(series.recent[at].figures.size for at in last)
        if shifted > SIZE_FACTOR * usual or shifted * SIZE_FACTOR < usual:
            over = f" over {SHIFT_SESSIONS} sessions"
            return _size_moved(shifted / usual, over, len(series.recent) - last[0])
    return _Check(None, proves=not past_every)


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


def _answer(rule: Rule, holds: bool | None, note: str) -> Iterator[tuple[Rule, _Check]]:
    """The check of a rule that either holds or doesn't; none when it could not say."""
    if holds is not None:
        yield rule, _Check(_Hit(rule, note) if holds else None)


def _ladder(
    table: Table,
    series: Series[ColumnFigures],
    session: date,
    boolean: bool,
    size: _Check | None,
) -> Iterator[tuple[Rule, _Check]]:
    """The rules of which a column gets one finding a session, in the order they are tried,
    each only when it has what it needs to answer. `size` is worked out ahead, because most
    of a table's groups may have to move with it. `zero` is not passed while only its floor on
    rows per moment holds it back, and that night can't become healthy. `dead column` is not
    passed while the nights that hold values still hold a dead form, a rare flag or not, except
    on the first night with a value after empty ones, when it is not zero: a column that has a
    value now and then may always have the same one."""
    recent = series.recent
    tonight = recent[-1].figures
    healthy = [entry.figures for entry in series.healthy]
    if len(healthy) >= MIN_HEALTHY:
        small = _small(series)
        yield "empty", _share_check("empty", recent, partial(_empty_note, healthy=healthy), small)
        zero_note = partial(_zero_note, healthy=healthy, small=small)
        zero = _share_check("zero", recent, zero_note, small)
        if not zero.hit and _zero_held_back(tonight, healthy, small):
            zero = _Check(None, proves=False, held=True)
        if zero.hit or tonight.rows > tonight.empty:  # no value, no share of zeros
            yield "zero", zero
        if table.kind != "events":
            yield from _answer("frozen", _frozen(tonight, healthy), "one value all day")
            if not small:
                copied = _copied(series, session, healthy)
                yield from _answer("copied", copied, "same as the session before")
    if size and (size.hit or _has_size(tonight)):
        yield "size", size
    if len(recent) == RECENT_SESSIONS:
        window = [entry.figures for entry in recent]
        form = _dead_form(window, boolean)
        note = f"{form} for {RECENT_SESSIONS} sessions"
        hit = _Hit("dead column", note, RECENT_SESSIONS) if form else None
        valued = [found for found in window if found.rows > found.empty]
        still = _dead_form(valued, False)
        back = still == "one value" and len(valued) == 1 and valued[0] is tonight
        yield "dead column", _Check(hit, proves=still is None or back)


# ---------------------------------------------------------------------------
# A session
# ---------------------------------------------------------------------------


def _standing(
    must: Container[str], checks: Mapping[_CheckKey, _Check], present: int
) -> dict[_CheckKey, _Hit]:
    """The hits of `checks` that stand. With `MANY_GROUPS` or more groups `present` tonight, a
    group outside `must` needs half of those the rule could run on to move the same way."""
    could: Counter[tuple[str, Rule]] = Counter()
    moved: Counter[tuple[str, Rule, str]] = Counter()
    for (group, column, rule), check in checks.items():
        if group not in must:
            could[column, rule] += 1
            moved[column, rule, check.way] += check.hit is not None
    return {
        (group, column, rule): check.hit
        for (group, column, rule), check in checks.items()
        if check.hit
        and (
            present < MANY_GROUPS
            or group in must
            or 2 * moved[column, rule, check.way] >= could[column, rule]
        )
    }


def _shared_checks(
    table: Table,
    history: TableHistory,
    present: Sequence[str],
    columns: Sequence[tuple[str, str]],
    session: date,
) -> dict[_CheckKey, _Check]:
    """Tonight's `few rows`, `started late`, `stopped early` and `size`, which are all worked
    out before any is reported, so no group's result depends on the order of the groups. A hit
    that too few of the groups share does not stand: that series passed the rule."""
    checks: dict[_CheckKey, _Check] = {
        (label, "", rule): check
        for label in present
        for rule, check in _group_checks(table, history.groups[label], session)
    }
    if table.kind != "events" and not _closed_early(session):
        for group, column in columns:
            check = _size_check(history.columns[group, column])
            if check is not None:
                checks[group, column, "size"] = check
    standing = _standing(table.must, checks, len(present))
    return {key: _Check(standing.get(key), proves=check.proves) for key, check in checks.items()}


def _covered(history: TableHistory, group: str, column: str = "") -> list[Series]:
    """The series a finding covers: a column's own, or with no column the group's and those of
    its columns. `WHOLE` as the group means every group."""
    if column:
        return [
            series
            for (label, name), series in history.columns.items()
            if name == column and group in (label, WHOLE)
        ]
    return [
        *(series for label, series in history.groups.items() if group in (label, WHOLE)),
        *(series for (label, _), series in history.columns.items() if group in (label, WHOLE)),
    ]


def _flag(series: Series, dates: Container[date]) -> None:
    for entry in series.recent:
        if entry.session in dates:
            entry.flagged = True


def _flag_covered(history: TableHistory, label: str, dates: Container[date]) -> None:
    """Flag the entries of `dates` in every series a finding on the group `label` covers. By
    date, not by count: a column has no entry for a session its group had no rows in."""
    for series in _covered(history, label):
        _flag(series, dates)


def _comparable(rule: Rule, found: GroupRows | ColumnFigures) -> bool:
    """Whether `rule` can take a usual from a healthy entry: `size` needs a size, and a
    group's own entry needs rows."""
    if isinstance(found, GroupRows):
        return found.rows > 0
    return rule != "size" or _has_size(found)


def bar_healthy(history: TableHistory, finding: Finding) -> None:
    """Flag every session that waits in `recent` in every series the `finding` covers, so that
    its healthy list stays as it is and what is wrong never becomes usual and hides it. The run
    layer calls it on every night a finding is open, and in a silent run for each one found.
    All of the sessions, because a fault can start on a night that could not show it. That
    costs the good nights that were waiting when the fault began, so the rules that show on
    every night of their fault are left out: see `_NO_BAR_RULES`.

    A series with fewer than `MIN_HEALTHY` healthy entries the rule can compare with goes on
    taking them: a restart can leave a series like that, and then its finding could never
    close. While refilled sessions are judged, one that was healthy before them stays so."""
    if finding.rule in _NO_BAR_RULES:
        return
    for series in _covered(history, finding.group, finding.column):
        healthy = (series.before or series).healthy
        usable = sum(_comparable(finding.rule, entry.figures) for entry in healthy)
        if usable >= MIN_HEALTHY:
            waiting = {entry.session for entry in series.recent}
            _flag(series, waiting - {entry.session for entry in healthy})


def _session_flagged(history: TableHistory, label: str, session: date) -> bool:
    """Whether the group, or the whole table, holds a flagged entry for the session."""
    return any(
        entry.flagged and entry.session == session
        for series in (history.groups.get(label), history.groups.get(WHOLE))
        if series is not None
        for entry in series.recent
    )


def judge_session(
    table: Table,
    figures: SessionFigures,
    history: TableHistory,
    exemptions: Exemptions,
    *,
    tape: bool = False,
) -> Judged:
    """Push the session onto `history`, judge it, and flag what each finding counted.

    `history` changes in place. An accepted finding is dropped before anything is flagged, and
    its rule is not passed either. `tape` judges the table's `tape_columns` and nothing else;
    without it they are left out. A tape column's session starts flagged when it is flagged for
    the column's group or for the table, by a finding or by `bar_healthy`, only while that
    session is still in `recent`: the tape run has to come before `RECENT_SESSIONS` later
    sessions are judged.
    """
    session = figures.session
    early_close = session.isoformat() in EARLY_CLOSE_DATES
    columns: list[tuple[str, str]] = []  # the (group, column) series pushed tonight

    def push[F](series: Series[F], group: str, column: str, found: F) -> None:
        flagged = exemptions.is_broken(table.name, group, column, session) or (
            tape and _session_flagged(history, group, session)
        )
        series.push(Entry(session, found, flagged=flagged, early_close=early_close))

    if not tape:
        groups = {label: GroupRows(rows=0) for label in history.groups}  # on file, none tonight
        groups |= figures.groups
        groups[WHOLE] = GroupRows(rows=sum(found.rows for found in figures.groups.values()))
        for label, rows in groups.items():
            push(history.groups.setdefault(label, Series()), label, "", rows)
    for (label, column), found in figures.columns.items():
        if (column in table.tape_columns) == tape:
            push(history.columns.setdefault((label, column), Series()), label, column, found)
            columns.append((label, column))

    present = [] if tape else list(figures.groups)  # a group is in the figures when it has rows
    shared = _shared_checks(table, history, present, columns, session)
    findings: list[Finding] = []
    passed: set[tuple[str, str, str, str]] = set()

    def report(group: str, column: str, checks: Iterable[tuple[Rule, _Check]]) -> _Hit | None:
        """Try the rules in order: note each that found nothing, and add the first hit that
        isn't accepted to the findings and return it. The rules after it are not tried. A night
        that a rule was held back on is flagged, unless the finding would have been accepted."""
        for rule, check in checks:
            note = check.hit.note if check.hit else ""
            finding = Finding(table.name, group, column, rule, session, note)
            if check.hit is None:
                if check.proves:
                    passed.add(finding.key)
                if check.held and not exemptions.accepted(finding):
                    _flag(history.columns[group, column], (session,))
                continue
            if not exemptions.accepted(finding):
                findings.append(finding)
                return check.hit
        return None

    def report_group(label: str, hit: _Hit) -> bool:
        """Report a finding on a group or the whole table, and flag the sessions it counted."""
        if not report(label, "", [(hit.rule, _Check(hit))]):
            return False
        own = history.groups.get(label)  # a `must` group never seen has no series
        if own is not None:
            _flag_covered(history, label, {entry.session for entry in own.recent[-hit.sessions :]})
        return True

    if not tape:
        whole = _table_hit(table, figures, history)
        # A table reported as a whole: naming its groups adds nothing.
        named = whole is not None and report_group(WHOLE, whole)
        hits = [
            *_group_hits(() if named else table.must, figures, history),
            *(() if named else _gone_hits(table, history)),
            *_silent_hits(table, history),
        ]
        for label, hit in hits:
            report_group(label, hit)
        checks = [
            *(
                (label, rule, check)
                for (label, column, rule), check in shared.items()
                if not column
            ),
            *(
                (label, "copied", check)
                for label, check in _copied_checks(table, history, columns, session)
            ),
        ]
        for label, rule, check in checks:
            if check.hit:
                report_group(label, check.hit)
            elif check.proves:
                passed.add((table.name, label, "", rule))
        passed.update(
            (table.name, label, "", rule) for label, rule in _plain_passes(table, figures, history)
        )

    for group, column in columns:
        series = history.columns[group, column]
        size = shared.get((group, column, "size"))
        for ladder in (
            _never_negative(table, group, column, series.recent),
            _ladder(table, series, session, column in figures.booleans, size),
        ):
            hit = report(group, column, ladder)
            if hit:
                for entry in series.recent[-hit.sessions :]:
                    entry.flagged = True

    if tape:
        history.tape_judged = session
    else:
        history.judged = session
    return Judged(findings, passed)


# ---------------------------------------------------------------------------
# The two named rules
# ---------------------------------------------------------------------------


def judge_ratio(ratios: Mapping[str, tuple[int, int]], session: date) -> Judged:
    """An index stored as a multiple of its ETF: one ratio in more than half of the minutes
    the two share. `ratios` is what `read_etf_ratio` returns. An index with fewer than
    `MIN_SHARED_MINUTES` shared minutes, or none, is neither found nor passed."""
    findings: list[Finding] = []
    passed: set[tuple[str, str, str, str]] = set()
    for index, (minutes, commonest) in sorted(ratios.items()):
        if minutes < MIN_SHARED_MINUTES:
            continue
        note = f"same ratio to its ETF in {commonest} of {minutes} minutes"
        finding = Finding(
            "index_candles_1m", index, "close", "index is a multiple of its ETF", session, note
        )
        if 2 * commonest > minutes:
            findings.append(finding)
        else:
            passed.add(finding.key)
    return Judged(findings, passed)


def judge_pairs(days: Sequence[PairDay]) -> Judged:
    """A ticker that traded on every one of the last `PAIR_SESSIONS` days and set off no fire
    on any, for each fire table on its own. A ticker that set one off on any held day passes,
    however few days are held; one that only missed a day of trades does not. `days` is oldest
    first."""
    fires = (
        ("lottery_finder_fires", frozenset().union(*(day.lottery for day in days))),
        ("silent_boom_alerts", frozenset().union(*(day.silent_boom for day in days))),
    )
    passed = {
        (table, ticker, "", "input without output") for table, fired in fires for ticker in fired
    }
    if len(days) != PAIR_SESSIONS:
        return Judged([], passed)
    traded = frozenset.intersection(*(day.traded for day in days))
    note = f"trades on all {PAIR_SESSIONS} days and no fire"
    findings = [
        Finding(table, ticker, "", "input without output", days[-1].session, note)
        for table, fired in fires
        for ticker in sorted(traded - fired)
    ]
    return Judged(findings, passed)
