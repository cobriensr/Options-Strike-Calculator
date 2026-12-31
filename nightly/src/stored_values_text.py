"""What the nightly stored-values check writes: the email and the report.

The email follows the design's example. A table where half or more of its columns fail one
rule is one line, a group where two or more do is one line, and at most `EMAIL_MAX_LINES`
lines are shown; the report lists every finding. Lines hold names, counts, shares, ratios and
dates, and the notes of the judge, never a stored value.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from datetime import date
from typing import NamedTuple

from stored_values_judge import WHOLE, Finding
from stored_values_run import OpenFinding, RunResult

EMAIL_MAX_LINES = 20
NAMED_COLUMNS = 3  # column names a group's line shows before it only counts the rest


class _Line(NamedTuple):
    table: str
    group: str
    text: str


def _what(finding: Finding) -> str:
    """The judge's note. That of `not checked` is only an error's class name."""
    return f"not checked ({finding.note})" if finding.rule == "not checked" else finding.note


def _place(*parts: str) -> str:
    return " · ".join(part for part in parts if part and part != WHOLE)


def _since(entries: Sequence[OpenFinding]) -> str:
    """For findings mailed before: the earliest session of any of them."""
    if not entries[0].mailed:
        return ""
    return f", since {min(entry.first for entry in entries):%m-%d}"


def _listed(names: list[str]) -> str:
    shown = ", ".join(names[:NAMED_COLUMNS])
    more = len(names) - NAMED_COLUMNS
    return f"{shown} and {more} more" if more > 0 else shown


def _lines(findings: Sequence[OpenFinding], columns: Mapping[str, int]) -> list[_Line]:
    """The findings as lines, folded, in the order of their keys."""
    ordered = sorted(findings, key=lambda entry: entry.finding.key)
    found: list[tuple[int, _Line]] = []  # by the place of the line's first finding

    by_table: defaultdict[tuple[str, str], list[int]] = defaultdict(list)
    for at, entry in enumerate(ordered):
        if entry.finding.column:
            by_table[entry.finding.table, entry.finding.rule].append(at)
    folded: set[int] = set()

    def fold(places: list[int], group: str, text: str) -> None:
        entries = [ordered[at] for at in places]
        table = entries[0].finding.table
        found.append((places[0], _Line(table, group, f"{text}{_since(entries)}")))
        folded.update(places)

    for (table, rule), places in by_table.items():
        names = {ordered[at].finding.column for at in places}
        judged = columns.get(table, 0)
        if judged and len(names) > 1 and 2 * len(names) >= judged:
            of = f" of {judged}" if len(names) <= judged else ""
            fold(places, "", f"{table}: {rule} in {len(names)}{of} columns")

    by_group: defaultdict[tuple[str, str, str], list[int]] = defaultdict(list)
    for (table, rule), places in by_table.items():
        for at in places:
            if at not in folded:
                by_group[table, ordered[at].finding.group, rule].append(at)
    for (table, group, rule), places in by_group.items():
        if len(places) > 1:
            names = sorted(ordered[at].finding.column for at in places)
            text = f"{_place(table, group)}: {rule} in {len(names)} columns ({_listed(names)})"
            fold(places, group, text)

    for at, entry in enumerate(ordered):
        if at not in folded:
            finding = entry.finding
            place = _place(finding.table, finding.group, finding.column)
            fold([at], finding.group, f"{place}: {_what(finding)}")
    return [line for _, line in sorted(found)]


def finding_lines(findings: Sequence[OpenFinding], columns: Mapping[str, int]) -> list[str]:
    """One line per finding or per fold. A finding mailed before says since when. `columns`
    counts the column names judged per table; a table it lacks is not folded as a whole."""
    return [line.text for line in _lines(findings, columns)]


def _title(lines: Sequence[_Line]) -> str:
    first = lines[0]
    name = " ".join(part for part in (first.table, first.group) if part and part != WHOLE)
    more = f" +{len(lines) - 1} more" if len(lines) > 1 else ""
    return f"Stored values look wrong: {name}{more}"


def email(result: RunResult, *, weekly: bool) -> tuple[str, str]:
    """The email's title and body, both "" when there is nothing to send: something new (or
    opened and passed in this run), or in the `weekly` one anything still open. An email that
    goes out ends by naming the restarts that are stuck, which never send one themselves."""
    new = _lines(result.new, result.columns)
    new += [
        line._replace(text=f"{line.text}, passed since")
        for line in _lines(result.passed, result.columns)
    ]
    still = _lines(result.still_open, result.columns)
    trial = len(result.on_trial)
    if not new and not (weekly and (still or trial)):
        return "", ""

    total = len(new) + len(still)
    room = total if total <= EMAIL_MAX_LINES else EMAIL_MAX_LINES - 1
    body: list[str] = []
    if new:
        body += ["NEW", *(f"  {line.text}" for line in new[:room])]
    if still:
        shown = still[: max(room - len(new), 0)]
        body += [f"STILL OPEN ({len(result.still_open)})", *(f"  {line.text}" for line in shown)]
    if total > room:
        body.append(f"  … and {total - room} more in the report")
    if trial:
        body.append(f"On trial, in the report only: {trial}")
    if result.stuck:
        body.append(f"Restarts not finished: {', '.join(result.stuck)}")

    leading = new or still
    title = _title(leading) if leading else f"Stored values: {trial} findings on trial"
    return title, "\n".join(body)


def _every(entries: Iterable[OpenFinding], *, since: bool = False) -> list[str]:
    """One line per finding, nothing folded and nothing cut."""
    return [
        f"{_place(f.table, f.group, f.column)}: {_what(f)}"
        + (f", since {entry.first:%m-%d}" if since else "")
        for entry in entries
        for f in (entry.finding,)
    ]


def _section(heading: str, lines: Sequence[str]) -> str:
    body = "\n".join(f"- {line}" for line in lines) if lines else "none"
    return f"## {heading}\n\n{body}\n"


def report_markdown(result: RunResult, last_session: date) -> str:
    """Everything the run found, one line each, and what it did not get to."""
    sections = [f"# Stored values, {last_session.isoformat()}\n"]
    if result.stopped:
        sections.append(_section("Stopped", [result.stopped]))
    seconds = [
        f"{name}: {spent:.1f} s, {len(result.judged.get(name, ()))} sessions judged"
        for name, spent in result.seconds.items()
    ]
    sections += [
        _section("New", _every(result.new)),
        _section("Still open", _every(result.still_open, since=True)),
        _section("Opened and passed in this run", _every(result.passed)),
        _section("Closed", _every(result.closed)),
        _section("On trial", _every(result.on_trial)),
        _section("Tables left for next time", result.left),
        _section("Tables that failed", result.failed),
        _section("Restarts not finished", result.restarting),
        _section("Seconds per table", seconds),
        f"## Columns without history\n\n{result.columns_without_history}\n",
    ]
    return "\n".join(sections)
