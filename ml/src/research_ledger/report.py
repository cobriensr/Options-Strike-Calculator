"""The study report: every run behind a study, from the ledger alone.

`study_report` lists the study's runs once, then reads, renders and drops one run
at a time, so memory holds one run's bodies plus the summary's counts. The summary
needs every run, so it is built last and printed above the sections. The caller
prints nothing until the whole report is built: a ledger that fails part-way gives
no half report.

This is the owner's check before a finding is traded: it shows every run behind a
study and how many candidates they tried. The text is markdown-shaped and is
pasted raw, so it must read the same whoever held the R2 key. Every string a
record holds is untrusted:

- Every character that can end a line or hide in one (a control character, a
  format character such as a bidi override, a line or paragraph separator) is
  printed as `\\xNN` (`\\uNNNN` past 0xFF, `\\UNNNNNNNN` past 0xFFFF); a note
  keeps its newlines.
- A field that stays on one line escapes the newline too.
- A multi-line text, a note or an error message, is printed with every line after
  `> `, so it cannot start a line that looks like a heading or a field.
- A fenced block is one backtick longer than the longest run of backticks in its
  body, so its body cannot close it (`_fenced`; the plan text of a later task).

A field the report cannot read (the record failed its integrity check, is not
JSON, or the field is not what the helper writes) is printed as `unreadable`, and
the run counts toward `problems`, as does every object the helper never writes. A
run with an unreadable record still gets its section.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

from . import ledger, records, store

_MODES = ("exploratory", "scheduled", "confirmatory")
_STATUSES = ("ok", "error", "interrupted", "running", "abandoned")
_NEEDS_A_NOTE = ("error", "interrupted", "abandoned")
_NO_FINISH = "no finish record"
_METRICS_LABEL = "metrics (display only: no verdict reads these)"
_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_HEX_RE = re.compile(r"[0-9a-f]{40,64}")
# What can end a line or hide in one: control characters, format characters (a
# bidi override, a zero-width space) and the Unicode line and paragraph separators.
_UNSAFE = frozenset({"Cc", "Cf", "Zl", "Zp"})


@dataclass(frozen=True)
class Report:
    text: str
    # Runs with an unreadable record or field, and objects the helper never writes.
    problems: int


# ── untrusted text ──────────────────────────────────────────────────────────


def _escaped(char: str) -> str:
    code = ord(char)
    if code <= 0xFF:
        return f"\\x{code:02x}"
    if code <= 0xFFFF:
        return f"\\u{code:04x}"
    return f"\\U{code:08x}"


def _clean(text: str, *, keep_newlines: bool) -> str:
    return "".join(
        _escaped(char)
        if unicodedata.category(char) in _UNSAFE
        and not (keep_newlines and char == "\n")
        else char
        for char in text
    )


def _inline(text: str) -> str:
    """`text` for a field that stays on one line: the newline is escaped too."""
    return _clean(text, keep_newlines=False)


def _ascii(text: str) -> str:
    """`_inline`, then every non-ASCII character as a backslash escape, as `list`
    prints a command name: a narrow console cannot fail on it."""
    return _inline(text).encode("ascii", "backslashreplace").decode("ascii")


def _cell(text: str) -> str:
    """`_inline`, with `|` escaped so a table cell cannot add a column."""
    return _inline(text).replace("|", "\\|")


def _block(text: str) -> list[str]:
    """`text` as a quote: every line after `> `."""
    return [f"> {line}" for line in _clean(text, keep_newlines=True).split("\n")]


def _fenced(text: str) -> list[str]:
    """`text` in a code fence one backtick longer than its longest run of them."""
    body = _clean(text, keep_newlines=True)
    longest = max((len(run) for run in re.findall(r"`+", body)), default=0)
    fence = "`" * max(3, longest + 1)
    return [fence, *body.split("\n"), fence]


# ── one run's fields: each is text, or None when it cannot be read ──────────


def _central_time(moment: datetime) -> str:
    return f"{moment.astimezone(ZoneInfo('America/Chicago')):%Y-%m-%d %H:%M} CT"


def _mode_of(start: dict[str, Any] | None) -> str | None:
    mode = records.word(start, "mode")
    return mode if mode in _MODES else None


def _argv_of(start: dict[str, Any] | None) -> str | None:
    argv = records.field_of(start, "argv")
    if not isinstance(argv, list) or not all(isinstance(item, str) for item in argv):
        return None
    return " ".join(_ascii(item) for item in argv) or "none"


def _count_of(value: Any) -> str | None:
    """How many paths a `git` list holds; `unknown` when git could not say."""
    if value == "unknown":
        return "unknown"
    return str(len(value)) if isinstance(value, list) else None


def _git_of(start: dict[str, Any] | None) -> str | None:
    git = records.field_of(start, "git")
    if not isinstance(git, dict):
        return None
    head = git.get("head")
    if head == "unknown":
        shown = "unknown"
    elif isinstance(head, str) and _HEX_RE.fullmatch(head):
        shown = head[:12]
    else:
        return None
    modified = _count_of(git.get("modified"))
    untracked = _count_of(git.get("untracked"))
    if modified is None or untracked is None:
        return None
    return f"head {shown}, modified {modified}, untracked {untracked}"


def _seeds_of(start: dict[str, Any] | None) -> str | None:
    if start is None:
        return None
    seeds = start.get("seeds")
    if seeds is None:
        return "none"
    if isinstance(seeds, list) and all(
        isinstance(seed, int) and not isinstance(seed, bool) for seed in seeds
    ):
        return ", ".join(str(seed) for seed in seeds) or "none"
    return None


def _day(value: Any) -> str | None:
    return value if isinstance(value, str) and _DATE_RE.fullmatch(value) else None


def _declared_window_of(start: dict[str, Any] | None) -> str | None:
    window = records.field_of(start, "declared_window")
    if not isinstance(window, dict):
        return None
    first, last = window.get("start"), window.get("end")
    if (first is not None and _day(first) is None) or (
        last is not None and _day(last) is None
    ):
        return None
    if first is None and last is None:
        return "none declared"
    return f"{first or 'open'} to {last or 'open'}"


def _observed_window_of(finish: dict[str, Any] | None) -> str | None:
    if finish is None:
        return None
    window = finish.get("observed_window")
    if window is None:
        return "all history up to the run's start"
    if not isinstance(window, dict):
        return None
    first, last = _day(window.get("start")), _day(window.get("end"))
    if first is None or last is None:
        return None
    return f"{first} to {last}"


def _params_key(params: dict[str, Any]) -> str | None:
    """A digest of a variant's params, equal for equal params whatever their key
    order. A digest and not the text, so the tally holds 32 bytes for each
    distinct set of params."""
    try:
        text = json.dumps(params, sort_keys=True)
    except (TypeError, ValueError, RecursionError):
        return None
    return hashlib.sha256(text.encode("ascii")).hexdigest()


def _variants_of(finish: dict[str, Any] | None) -> list[tuple[str, str]] | None:
    """(name, params digest) of each variant, or None when the list is not what
    the helper writes."""
    value = records.field_of(finish, "variants")
    if not isinstance(value, list):
        return None
    found: list[tuple[str, str]] = []
    for item in value:
        if not isinstance(item, dict):
            return None
        name, params = item.get("name"), item.get("params")
        if not isinstance(name, str) or not isinstance(params, dict):
            return None
        key = _params_key(params)
        if key is None:
            return None
        found.append((name, key))
    return found


def _metrics_of(finish: dict[str, Any] | None) -> list[str] | None:
    """One `  - key: value` line a metric, by key; None when `metrics` is not a
    mapping. A string prints as it is and any other value as JSON."""
    metrics = records.field_of(finish, "metrics")
    if not isinstance(metrics, dict):
        return None
    lines: list[str] = []
    for key in sorted(metrics, key=str):
        value = metrics[key]
        try:
            shown = (
                value if isinstance(value, str) else json.dumps(value, sort_keys=True)
            )
        except (TypeError, ValueError, RecursionError):
            return None
        lines.append(f"  - {_inline(str(key))}: {_inline(shown)}")
    return lines


def _attachments_of(finish: dict[str, Any] | None) -> list[str] | None:
    """`name (size bytes)` for each attachment; None when the list is not what
    the helper writes."""
    value = records.field_of(finish, "attachments")
    if not isinstance(value, list):
        return None
    shown: list[str] = []
    for item in value:
        if not isinstance(item, dict):
            return None
        name, size = item.get("name"), item.get("size")
        if not isinstance(name, str):
            return None
        if not isinstance(size, int) or isinstance(size, bool):
            return None
        shown.append(f"{_inline(name)} ({size} bytes)")
    return shown


def _error_of(
    finish: dict[str, Any] | None,
) -> tuple[str, str] | Literal["none"] | None:
    """(type, message) of the run's error, `none` for no error, None when it is
    not what the helper writes."""
    if finish is None:
        return None
    error = finish.get("error")
    if error is None:
        return "none"
    if not isinstance(error, dict):
        return None
    kind, message = error.get("type"), error.get("message")
    if not isinstance(kind, str) or not isinstance(message, str):
        return None
    return kind, message


# ── the tally ───────────────────────────────────────────────────────────────


@dataclass
class _Candidate:
    first: int  # the number of the first run that tried it
    last: int = 0
    runs: int = 0
    params: set[str] = field(default_factory=set)


@dataclass
class _Tally:
    """What the summary needs from every run, kept as counts."""

    modes: Counter[str] = field(default_factory=Counter)
    statuses: Counter[str] = field(default_factory=Counter)
    candidates: dict[str, _Candidate] = field(default_factory=dict)
    runs_with_variants: int = 0
    need_a_note: int = 0
    lock_failed: int = 0
    unreadable_runs: int = 0

    def add_variants(self, number: int, found: list[tuple[str, str]]) -> None:
        if not found:
            return
        self.runs_with_variants += 1
        for name, params in found:
            candidate = self.candidates.setdefault(name, _Candidate(first=number))
            if candidate.last != number:  # a name twice in one run counts once
                candidate.runs += 1
            candidate.params.add(params)
            candidate.last = number


# ── one run's section ───────────────────────────────────────────────────────


class _Section:
    """The lines of one run, and whether any field of it could not be read."""

    def __init__(self, heading: str) -> None:
        self.lines = [heading]
        self.unreadable = False

    def add(self, label: str, text: str | None) -> None:
        if text is None:
            self.unreadable = True
            text = records.UNREADABLE
        self.lines.append(f"- {label}: {text}")


def _render_run(
    ledger_store: store.LedgerStore,
    keys: records.RunKeys,
    started: datetime,
    number: int,
    total: int,
    now: datetime,
    tally: _Tally,
) -> list[str]:
    """Read one run, render its section and update the tally. The run's bodies
    are this function's locals: they are gone when it returns."""
    view = records.read_run(ledger_store, keys, read_notes=True)
    start, finish = view.start, view.finish
    section = _Section(f"### Run {number} of {total}: {view.run_id}")
    missing = view.finish_state == "missing"

    mode = _mode_of(start)
    status: str | None = records.run_status(view, now)
    if status not in _STATUSES:  # unreadable, or a word the helper never writes
        status = None
    lock = records.lock_state(start)
    section.add("mode", mode)
    section.add("status", status)
    section.add("started", _central_time(started))
    section.add("lock_verified", lock)
    section.add("argv", _argv_of(start))
    section.add("git", _git_of(start))
    section.add("declared window", _declared_window_of(start))
    section.add(
        "observed window", _NO_FINISH if missing else _observed_window_of(finish)
    )
    section.add("seeds", _seeds_of(start))

    found = None if missing else _variants_of(finish)
    if missing or found is None:
        section.add("variants", _NO_FINISH if missing else None)
    else:
        names = ", ".join(_inline(name) for name, _ in found)
        section.add(f"variants ({len(found)})", names or "none")
        tally.add_variants(number, found)

    metrics = None if missing else _metrics_of(finish)
    if missing or metrics is None:
        section.add(_METRICS_LABEL, _NO_FINISH if missing else None)
    elif not metrics:
        section.add(_METRICS_LABEL, "none")
    else:
        section.lines.append(f"- {_METRICS_LABEL}:")
        section.lines.extend(metrics)

    attachments = None if missing else _attachments_of(finish)
    if missing or attachments is None:
        section.add("attachments", _NO_FINISH if missing else None)
    else:
        section.add(
            f"attachments ({len(attachments)})", ", ".join(attachments) or "none"
        )

    error = None if missing else _error_of(finish)
    if missing:
        section.add("error", _NO_FINISH)
    elif error is None:
        section.add("error", None)
    elif error == "none":
        section.add("error", "none")
    else:
        section.add("error type", _inline(error[0]))
        section.lines.append("- error message:")
        section.lines.extend(_block(error[1]))

    if view.notes:
        section.add("notes", str(len(view.notes)))
    else:
        section.add("notes", "none")
    for index, note in enumerate(view.notes, start=1):
        label = f"note {index} of {len(view.notes)}"
        text = records.field_of(note.record, "text")
        kind = records.word(note.record, "author_kind")
        if not isinstance(text, str) or kind is None:
            section.add(label, None)
            continue
        when = _central_time(note.last_modified)
        section.lines.append(f"- {label} (author {kind}, {when}):")
        section.lines.extend(_block(text))

    tally.modes[mode or records.UNREADABLE] += 1
    tally.statuses[status or records.UNREADABLE] += 1
    if status in _NEEDS_A_NOTE and view.note_count == 0:
        tally.need_a_note += 1
    if lock == "no":
        tally.lock_failed += 1
    if section.unreadable:
        tally.unreadable_runs += 1
    return section.lines


# ── the report ──────────────────────────────────────────────────────────────


def _checkout() -> str:
    """The first 12 characters of this checkout's HEAD, or `unknown`."""
    head = ledger._git("rev-parse", "HEAD")
    text = "" if head is None else head.strip()
    return text[:12] if _HEX_RE.fullmatch(text) else "unknown"


def _summary(tally: _Tally, total: int, strays: int) -> list[str]:
    modes = ", ".join(f"{mode} {tally.modes[mode]}" for mode in _MODES)
    if tally.modes[records.UNREADABLE]:  # the three words must still add up
        modes += f", unreadable {tally.modes[records.UNREADABLE]}"
    statuses = ", ".join(
        f"{status} {tally.statuses[status]}"
        for status in (*_STATUSES, records.UNREADABLE)
    )
    return [
        f"- Runs: {total} ({modes}); {statuses}",
        f"- Candidates tried: {len(tally.candidates)} distinct variant names, across "
        f"the {tally.runs_with_variants} runs that recorded any",
        f"- Runs that need a note: {tally.need_a_note} "
        "(error, interrupted or abandoned, and no note)",
        f"- Runs whose lock check failed: {tally.lock_failed}",
        f"- Objects the helper never writes: {strays}",
    ]


def _candidates_table(tally: _Tally) -> list[str]:
    rows = [
        f"| {_cell(name)} | {candidate.runs} | {len(candidate.params)} "
        f"| {candidate.first} | {candidate.last} |"
        for name, candidate in sorted(tally.candidates.items())
    ]
    return [
        "| Variant | Runs that tried it | Distinct params | First run | Last run |",
        "| --- | --- | --- | --- | --- |",
        *rows,
    ]


def study_report(
    ledger_store: store.LedgerStore, study: str, *, now: datetime
) -> Report:
    """The report on `study`: one listing, then each run read, rendered and
    dropped in turn, oldest first. `LedgerUnavailable` propagates and nothing is
    returned, so a caller prints nothing."""
    listing = records.list_runs(ledger_store, study=study)
    runs = [
        (keys, keys.started) for keys in listing.runs if keys.started is not None
    ]  # a folder with no start is a stray, counted by the listing
    tally = _Tally()
    sections: list[list[str]] = [
        _render_run(ledger_store, keys, started, number, len(runs), now, tally)
        for number, (keys, started) in enumerate(runs, start=1)
    ]
    lines = [
        f"# Research ledger report: {study}",
        f"Built {_central_time(now)} from ledger objects only, by checkout "
        f"{_checkout()}.",
        "",
        "## Summary",
        *_summary(tally, len(runs), listing.strays),
        "",
        "## Candidates tried",
        *_candidates_table(tally),
        "",
        "## Runs",
    ]
    if not sections:
        lines.append("No run is recorded for this study.")
    for index, section in enumerate(sections):
        if index:
            lines.append("")
        lines.extend(section)
    return Report(
        text="\n".join(lines) + "\n",
        problems=tally.unreadable_runs + listing.strays,
    )
