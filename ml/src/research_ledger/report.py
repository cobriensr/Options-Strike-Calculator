"""The study report and the family report: every run behind a study and every plan
locked for it, from the ledger alone.

`study_report` lists the study's runs once, then reads, renders and drops one run
at a time, so memory holds one run's bodies plus the summary's counts and the few
facts that families and verdicts need of each run. The summary needs every run, so
it is built last and printed above the sections. `family_report` does the same for
every study in the study's families. The caller prints nothing until the whole
report is built: a ledger that fails part-way gives no half report.

Only a verified, readable plan (`records.PlanScan.counted`) counts in a family's m,
links families and can have a historical verdict. Every other plan object, of any
study (`records.PlanScan.uncounted`), is listed with its text and is a problem, and
while there is one, every Summary and every m warns that m may be understated, and
with it the holdout and the verdict. A counted plan shows its text, lock time,
locked SHA and signature, its family's plans, m and the forward threshold, the
holdout register and the historical verdict. That verdict is computed from the
daily file of the plan's counted run (`family.counted_run`: the first accountable
run to finish `ok` with `code_check` passed, which no later finish replaces), and
its start cuts the holdout (rulings R11 and R12). A confirmatory run the report
cannot account for is listed with why, is never the verdict's run, and is a
problem.

A counted plan also has a Forward part: the candidates and the confirmatory run
they came from (`family.forward_candidates`), every forward run that names the
plan, and the forward verdict. The verdict's run is the first accountable forward
run to finish `ok` with `code_check` passed. Each candidate's set is recomputed
from the plan's lock time, the calendar and that run's daily file, and judged at
the family's threshold (`verdict.forward_verdict`). An `ok` forward run that
finished later is flagged when its rows under the verdict differ. A forward run the
report cannot account for is a problem. So is one whose start names another run
than the counted confirmatory one as the source of its candidates, or none. So is
one that records a variant that is no candidate or
rival, or a candidate or rival with params other than the counted confirmatory
run's, and an `ok` or `incomplete` one that does not record them all: a run that
died part-way declared only what it had got to. Where the run that counts is one of
these, there is no verdict: it could stand on a rule nobody picked.

Nor is there one unless the recomputed sets are the ones the run judged: each
candidate's state, counts and last session as its finish recorded them, and no
session of a set among those it recorded as pending (`_set_faults`). The calendar
that recomputes them is not the one the run read. That is a problem too.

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
  body, so its body cannot close it (`_fenced`, for plan text).

A field the report cannot read (the record failed its integrity check, is not
JSON, or the field is not what the helper writes) is printed as `unreadable`, and
the run counts toward `problems`, as do every object the helper never writes, every
plan object that does not count, every confirmatory or forward run the report cannot
account for, every forward run with the wrong variants, params or sets (above),
candidates it cannot pick, every later forward run whose rows it cannot compare and
every historical or forward verdict it cannot compute. A run with an unreadable
record still gets its section.
"""

from __future__ import annotations

import json
import re
import unicodedata
from collections import Counter
from collections.abc import Collection, Mapping, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

from . import constants, family, forward, ledger, records, sessions, store, verdict
from . import plan as plan_module

_MODES = ("exploratory", "scheduled", "confirmatory", "forward")
_STATUSES = ("ok", "error", "interrupted", "running", "abandoned", "incomplete")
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
    # Runs with an unreadable record or field, objects the helper never writes,
    # plan objects that do not count, confirmatory and forward runs the report
    # cannot account for, forward runs with the wrong variants or params,
    # candidates it could not pick, later runs whose rows it could not compare and
    # historical and forward verdicts it could not compute.
    problems: int


# ── untrusted text ──────────────────────────────────────────────────────────


def _escaped(char: str) -> str:
    code = ord(char)
    if code <= 0xFF:
        return f"\\x{code:02x}"
    if code <= 0xFFFF:
        return f"\\u{code:04x}"
    return f"\\U{code:08x}"


def clean(text: str, *, keep_newlines: bool) -> str:
    """`text` with every character that can end a line or hide in one as a
    backslash escape. The command line prints its errors through this too."""
    return "".join(
        _escaped(char)
        if unicodedata.category(char) in _UNSAFE
        and not (keep_newlines and char == "\n")
        else char
        for char in text
    )


def inline(text: str) -> str:
    """`text` for a field that stays on one line: the newline is escaped too."""
    return clean(text, keep_newlines=False)


def ascii_inline(text: str) -> str:
    """`inline`, then every non-ASCII character as a backslash escape, as `list`
    prints a command name: a narrow console cannot fail on it."""
    return inline(text).encode("ascii", "backslashreplace").decode("ascii")


def _cell(text: str) -> str:
    """`inline`, with `|` escaped so a table cell cannot add a column."""
    return inline(text).replace("|", "\\|")


def _block(text: str) -> list[str]:
    """`text` as a quote: every line after `> `."""
    return [f"> {line}" for line in clean(text, keep_newlines=True).split("\n")]


def _fenced(text: str) -> list[str]:
    """`text` in a code fence one backtick longer than its longest run of them."""
    body = clean(text, keep_newlines=True)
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
    return " ".join(ascii_inline(item) for item in argv) or "none"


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
        lines.append(f"  - {inline(str(key))}: {inline(shown)}")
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
        shown.append(f"{inline(name)} ({size} bytes)")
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


def _joined(texts: Sequence[str]) -> str:
    return ", ".join(inline(text) for text in texts) or "none"


def _texts_of(value: Any) -> list[str] | None:
    if isinstance(value, list) and all(isinstance(item, str) for item in value):
        return value
    return None


def _forward_block_of(block: Any) -> list[str] | None:
    """The lines of a finish record's `forward` block: each candidate's state and
    counts, then the pending and stuck sessions and the fill error; None when it
    is not what the helper writes."""
    if not isinstance(block, dict) or "fill_error" not in block:
        return None
    candidates, failed = block.get("candidates"), block["fill_error"]
    pending = _texts_of(block.get("pending"))
    stuck = _texts_of(block.get("stuck"))
    if (
        not isinstance(candidates, list)
        or pending is None
        or stuck is None
        or not (failed is None or isinstance(failed, str))
    ):
        return None
    lines: list[str] = []
    for one in candidates:
        if not isinstance(one, dict):
            return None
        name, state = one.get("name"), one.get("state")
        with_trades, trades = one.get("with_trades"), one.get("trades")
        if not (isinstance(name, str) and isinstance(state, str)):
            return None
        if type(with_trades) is not int or type(trades) is not int:  # not a bool
            return None
        lines.append(
            f"  - candidate {inline(name)}: {inline(state)}, "
            f"{with_trades} sessions with trades, {trades} trades"
        )
    return [
        *lines,
        f"  - pending sessions: {_joined(pending)}",
        f"  - stuck sessions: {_joined(stuck)}",
        f"  - fill error: {'none' if failed is None else inline(failed)}",
    ]


# ── what the runs add up to ─────────────────────────────────────────────────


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


@dataclass(frozen=True)
class _Recorded:
    """What a forward run's finish record says of its sets."""

    # Candidate to (state, sessions with trades, trades, last session).
    sets: Mapping[str, tuple[str, int, int, str | None]]
    pending: frozenset[str]  # the sessions its fill check left pending


def _recorded_of(block: Any) -> _Recorded | None:
    """The sets in a finish record's `forward` block; None when it is not what the
    helper writes."""
    if _forward_block_of(block) is None:
        return None
    sets: dict[str, tuple[str, int, int, str | None]] = {}
    for one in block["candidates"]:
        name, last = one["name"], one.get("last_session")
        if name in sets or not (last is None or isinstance(last, str)):
            return None
        sets[name] = (one["state"], one["with_trades"], one["trades"], last)
    return _Recorded(sets, frozenset(block["pending"]))


@dataclass(frozen=True)
class _PlanRun:
    """A confirmatory or forward run as its own section read it: what a plan's
    section needs of it, and no record body."""

    facts: family.RunFacts
    variants: tuple[str, ...] | None  # the finish's variant names; None = none read
    daily_sha256: str | None  # of the finish's daily file entry; None = no entry
    params_digests: tuple[tuple[str, str], ...]  # (name, digest); empty if none read
    recorded: _Recorded | None  # of a forward run's sets; None = none read
    # The run a forward run's start says its candidates came from; None = none.
    took_from: str | None


@dataclass
class _Runs:
    """One study's runs: their sections, oldest first, and what they add up to."""

    strays: int
    tally: _Tally = field(default_factory=_Tally)
    sections: list[list[str]] = field(default_factory=list)
    facts: list[family.RunFacts] = field(default_factory=list)
    confirmatory: list[_PlanRun] = field(default_factory=list)  # oldest first
    forward: list[_PlanRun] = field(default_factory=list)  # oldest first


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


def _took_from(start: dict[str, Any] | None) -> str | None:
    """The run a forward run's start says its candidates came from; None when it
    names none."""
    block = records.field_of(start, "forward")
    value = block.get("counted_run_id") if isinstance(block, dict) else None
    return value if isinstance(value, str) else None


def _render_run(
    ledger_store: store.LedgerStore,
    keys: records.RunKeys,
    started: datetime,
    number: int,
    total: int,
    now: datetime,
    runs: _Runs,
) -> list[str]:
    """Read one run, render its section and add it to the tally and the facts.
    The run's bodies are this function's locals: they are gone when it returns."""
    view = records.read_run(ledger_store, keys, read_notes=True)
    start, finish = view.start, view.finish
    tally = runs.tally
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

    found = None if missing else records.variants_of(finish)
    if missing or found is None:
        section.add("variants", _NO_FINISH if missing else None)
    else:
        names = ", ".join(inline(name) for name, _ in found)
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
        section.add("error type", inline(error[0]))
        section.lines.append("- error message:")
        section.lines.extend(_block(error[1]))

    if finish is not None and "forward" in finish:
        shown = _forward_block_of(finish["forward"])
        if shown is None:
            section.add("forward", None)
        else:
            section.lines.append("- forward:")
            section.lines.extend(shown)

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

    facts = family.run_facts(view, now=now)
    if facts is not None:  # the listing showed a start, so there are facts
        runs.facts.append(facts)
        if facts.mode in ("confirmatory", "forward"):
            names = records.variant_names(found)
            digest = records.daily_sha256_of(finish)
            kept = runs.confirmatory if facts.mode == "confirmatory" else runs.forward
            recorded = _recorded_of(records.field_of(finish, "forward"))
            kept.append(
                _PlanRun(
                    facts,
                    names,
                    digest,
                    tuple(found or ()),
                    recorded=recorded,
                    took_from=_took_from(start),
                )
            )
    return section.lines


def _read_runs(
    ledger_store: store.LedgerStore, listing: records.RunListing, now: datetime
) -> _Runs:
    """Each run of `listing` read, rendered and dropped in turn, oldest first."""
    runs = _Runs(strays=listing.strays)
    started = [
        (keys, keys.started) for keys in listing.runs if keys.started is not None
    ]  # a folder with no start is a stray, counted by the listing
    for number, (keys, moment) in enumerate(started, start=1):
        runs.sections.append(
            _render_run(ledger_store, keys, moment, number, len(started), now, runs)
        )
    return runs


# ── plans ───────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class _Book:
    """What every study's plan sections share."""

    scan: records.PlanScan
    facts: list[family.RunFacts]  # of every run that can bear on a plan
    families: list[family.Family]
    head: str | None  # this checkout's HEAD; None when git cannot say


def _signature_text(view: records.PlanView) -> str:
    if view.signature == "verified":
        return view.signature
    return f"{view.signature} ({inline(f'{view.signature_reason}')})"


def _plan_text(view: records.PlanView) -> list[str]:
    """The plan's YAML as stored, whole, in a fence. A CRLF is a line end; a lone
    carriage return is escaped as any control character is."""
    if view.raw_text is None:
        return ["- plan text: none"]
    text = view.raw_text.replace("\r\n", "\n").removesuffix("\n")
    return ["- plan text:", "", *_fenced(text), ""]


def understated_lines(scan: records.PlanScan) -> list[str]:
    """The warning, under a Summary, under each m and in what `lock` shows, while
    some plan object does not count (`PlanScan.uncounted`); nothing otherwise.

    It names the holdout and the verdict too (ruling R21). A plan that does not
    count links no family, so a related study's runs drop out of the holdout
    register, and a verdict that would be capped prints as a plain pass."""
    count = len(scan.uncounted())
    if not count:
        return []
    return [
        "- m may be understated, a holdout shown `unseen` may have been seen, and a "
        f"historical `pass` may really be a `capped-pass`: {count} plan object(s) "
        'that do not count could belong to a family here (see "Plan objects that do '
        'not count")'
    ]


def _family_lines(one: family.Family, book: _Book, tally: tuple[int, int]) -> list[str]:
    """The family's plans in lock order, how many of the study's forward
    candidates passed (`tally`: passed, of how many), then m and the forward
    threshold."""
    views = {(view.study, view.plan_id): view for view in book.scan.plans}
    rows = [
        f"| {_cell(plan.study)} | {_cell(plan.plan_id)} | {_central_time(locked_at)} "
        f"| {plan.forward_candidates} "
        f"| {_signature_text(views[plan.study, plan.plan_id])} |"
        for plan, locked_at in one.plans
    ]
    m, bar = family.threshold(one)
    passed, tried = tally
    return [
        "- family plans, in lock order:",
        "",
        "| Study | Plan | Locked | Forward candidates | Signature |",
        "| --- | --- | --- | --- | --- |",
        *rows,
        "",
        f"- {passed} of {tried} of this study's forward candidates passed",
        f"- m = {m}, forward p ≤ {bar:.6g}",
        *understated_lines(book.scan),
    ]


def _run_label(run: family.RunFacts) -> str:
    return (
        f"run `{run.run_id}`, started {_central_time(run.started)}, status {run.status}"
    )


def _unaccounted_lines(
    found: list[tuple[family.RunFacts, str]], kind: str = "confirmatory"
) -> list[str]:
    if not found:
        return []
    return [
        f"- {kind} runs this report cannot account for:",
        *(f"  - {_run_label(run)}: {why}" for run, why in found),
    ]


def _later_lines(first: _PlanRun, later: list[_PlanRun]) -> list[str]:
    """The accountable runs that did not finish before the verdict's run, each
    flagged when its daily file is not the same."""
    if not later:
        return []
    lines = ["- later confirmatory runs:"]
    for run in later:
        if first.daily_sha256 is None or run.daily_sha256 is None:
            same = "no daily.parquet to compare"
        elif run.daily_sha256 == first.daily_sha256:
            same = "same daily.parquet as the counted run's"
        else:
            same = "daily.parquet differs from the counted run's"
        lines.append(f"  - {_run_label(run.facts)}: {same}")
    return lines


def _correction_text(correction: verdict.Correction) -> str:
    if correction.method != "bh":
        return f"correction {correction.method}"
    q = verdict.BH_DEFAULT_Q if correction.q is None else correction.q
    return f"correction bh, q = {q}"


def _result_lines(result: verdict.HistoricalVerdict) -> list[str]:
    """Every number behind the verdict. Who survived is `result.survivors`, never
    a comparison of a printed p: `min(1, p * m)` can print just above a bar it
    meets."""
    survived = ", ".join(inline(name) for name in sorted(result.survivors))
    lines = [
        f"- candidates corrected over: {result.m} "
        f"({_correction_text(result.correction)}); holdout sessions: "
        f"{result.n_sessions}; survivors: {survived or 'none'}"
    ]
    for one in result.results:
        lines.append(
            f"- candidate {inline(one.variant)}: {one.rule}, n = {one.n}, "
            f"enough n: {'yes' if one.enough_n else 'no'}, p = {one.p_value}, "
            f"adjusted p = {result.adjusted[one.variant]}, "
            f"survives: {'yes' if one.variant in result.survivors else 'no'}"
        )
        lines.extend(
            f"  - {inline(key)} = {inline(json.dumps(value))}"
            for key, value in sorted(one.numbers.items())
        )
    return lines


def _computed_by(head: str | None, locked_sha: str) -> str:
    """Which verdict.py computed a verdict, beside the commit the plan locked."""
    computed = (
        f"- computed by this checkout's verdict.py at `{head or 'unknown'}`; "
        f"the plan locked `{locked_sha}`"
    )
    if head != locked_sha:
        computed += "; the gate recomputes at the locked commit"
    return computed


def _verdict_lines(
    ledger_store: store.LedgerStore,
    locked: plan_module.LockedPlan,
    first: _PlanRun | None,
    later: list[_PlanRun],
    *,
    seen: bool,
    head: str | None,
) -> tuple[list[str], int]:
    """The historical verdict and the later runs; 1 problem when the verdict could
    not be computed."""
    holdout = locked.plan.holdout
    after = [] if first is None else _later_lines(first, later)
    if holdout is None:
        return ["- historical verdict: n/a (the plan has no holdout)", *after], 0
    if first is None:
        return ["- historical verdict: no confirmatory run yet"], 0
    run_id = first.facts.run_id
    try:
        result = family.historical_verdict_of(
            ledger_store,
            locked.plan,
            study=first.facts.study,
            run_id=run_id,
            daily_sha256=first.daily_sha256,
            variants=first.variants,
            seen=seen,
        )
    except store.LedgerUnavailable:
        raise
    except store.LedgerError as error:
        failed = (
            f"- historical verdict: not computed from run `{run_id}`: "
            f"{inline(str(error))}"
        )
        return [failed, *after], 1
    lines = [
        f"- historical verdict: {result.label}",
        f"- verdict from run `{run_id}`, started {_central_time(first.facts.started)}",
        _computed_by(head, locked.locked_sha),
        *_result_lines(result),
        *after,
    ]
    return lines, 0


# ── a plan's forward test ───────────────────────────────────────────────────


@dataclass(frozen=True)
class _Judged:
    """The forward verdicts from one run, and the rows they stand on."""

    # Each candidate's verdict, with how many sessions of its set had a trade.
    verdicts: tuple[tuple[verdict.ForwardVerdict, int], ...]
    # The candidates' and rivals' rows on each candidate's set, by (variant, day).
    rows: dict[tuple[str, date], verdict.Day]
    through: date  # the last eligible session

    @property
    def passed(self) -> int:
        return sum(one.label == "pass" for one, _ in self.verdicts)


@dataclass(frozen=True)
class _Forward:
    """A counted plan's Forward part."""

    lines: list[str]
    problems: int
    passed: int  # candidates that passed on the verdict's run


def _daily_of(
    ledger_store: store.LedgerStore, run: _PlanRun
) -> dict[str, tuple[verdict.Day, ...]]:
    body = family.daily_file_of(
        ledger_store,
        study=run.facts.study,
        run_id=run.facts.run_id,
        daily_sha256=run.daily_sha256,
    )
    return verdict.read_daily(body)


def _rows_at(
    days: Mapping[str, Sequence[verdict.Day]], keys: Collection[tuple[str, date]]
) -> dict[tuple[str, date], verdict.Day]:
    """The rows of `days` at `keys`, (variant, session), as far as they are there."""
    return {
        (name, day.date): day
        for name, own in days.items()
        for day in own
        if (name, day.date) in keys
    }


def _set_faults(
    recorded: _Recorded | None, computed: Mapping[str, forward.ForwardSet]
) -> list[str]:
    """What keeps `computed`, this report's set for each candidate, from being the
    one the run judged, as `recorded` in its finish. One clause each, to follow the
    run's name; none when the two agree and no set holds a pending session."""
    if recorded is None:
        return ["has no readable forward block"]
    mine = {
        name: (
            chosen.state,
            chosen.with_trades,
            chosen.trades,
            chosen.sessions[-1].isoformat() if chosen.sessions else None,
        )
        for name, chosen in computed.items()
    }
    differ = sorted(
        name
        for name in mine.keys() | recorded.sets.keys()
        if mine.get(name) != recorded.sets.get(name)
    )
    held = sorted(
        name
        for name, chosen in computed.items()
        if any(day.isoformat() in recorded.pending for day in chosen.sessions)
    )
    faults: list[str] = []
    if differ:
        faults.append(
            f"recorded another set for {_joined(differ)} than this report computes"
        )
    if held:
        faults.append(
            "recorded as pending a session of the set this report computes for "
            f"{_joined(held)}"
        )
    return faults


def _judge_forward(
    ledger_store: store.LedgerStore,
    plan: plan_module.Plan,
    locked_at: datetime,
    run: _PlanRun,
    candidates: Sequence[str],
    alpha: float,
) -> _Judged | list[str]:
    """Each candidate's forward verdict from `run`, over the sessions that opened
    after the lock (`locked_at`, R2's time) up to the end the run declared. The set
    and its rows are recomputed from the daily file. When the sets are not the ones
    the run recorded, no rule runs and `_set_faults` says why. What else stops it is
    a `LedgerError`."""
    end = run.facts.declared_end
    assert end is not None  # an accountable forward run declared one
    if run.variants is None:
        raise store.LedgerError("the variants of its finish record cannot be read")
    # From the lock's day, not the tune start: the holiday table is short.
    after_lock = sessions.trading_days(forward.lock_day(locked_at), end)
    eligible = forward.eligible_sessions(locked_at, after_lock)
    if not eligible:
        raise store.LedgerError("no session after the lock by its declared end")
    days = _daily_of(ledger_store, run)
    computed = {
        name: forward.select_set(
            [(d.date, d.n_trades) for d in days.get(name, ()) if d.date in eligible],
            n_sessions=plan.n_sessions,
            min_trades=plan.min_trades,
        )
        for name in candidates
    }
    faults = _set_faults(run.recorded, computed)
    if faults:
        return faults
    rivals = [name for name, _ in plan.rivals]
    verdicts: list[tuple[verdict.ForwardVerdict, int]] = []
    under: set[tuple[str, date]] = set()
    for name in candidates:
        result = verdict.forward_verdict(
            days,
            rule=plan.rule,
            thresholds=plan.thresholds,
            hit_threshold_pct=plan_module.hit_threshold_pct(plan),
            candidate=name,
            rivals=rivals,
            eligible=eligible,
            n_sessions=plan.n_sessions,
            min_trades=plan.min_trades,
            alpha=alpha,
            seed=plan.seeds[0] if plan.seeds else 0,
        )
        # A starved verdict says nothing of the sessions with trades: the set does.
        verdicts.append((result, computed[name].with_trades))
        under |= {(who, on) for who in (name, *rivals) for on in result.sessions}
    return _Judged(tuple(verdicts), _rows_at(days, under), eligible[-1])


def _forward_result_line(result: verdict.ForwardVerdict, with_trades: int) -> str:
    first, last = result.sessions[0], result.sessions[-1]
    line = (
        f"- candidate {inline(result.variant)}: {result.label}, set {first} to {last} "
        f"({len(result.sessions)} sessions, {with_trades} with trades)"
    )
    one = result.result
    if one is None:
        return f"{line}, {result.state}: no rule run"
    return (
        f"{line}, n = {one.n}, enough n: {'yes' if one.enough_n else 'no'}, "
        f"p = {one.p_value}"
    )


def _judged_lines(
    judged: _Judged, run: _PlanRun, head: str | None, locked_sha: str, alpha: float
) -> list[str]:
    return [
        f"- forward verdict from run `{run.facts.run_id}`, eligible sessions through "
        f"{judged.through}",
        _computed_by(head, locked_sha),
        *(_forward_result_line(one, count) for one, count in judged.verdicts),
        f"- {judged.passed} of {len(judged.verdicts)} forward candidates passed at "
        f"p ≤ {alpha:.6g}",
    ]


def _compared(
    ledger_store: store.LedgerStore, run: _PlanRun, judged: _Judged
) -> tuple[str, bool]:
    """What to say of a later `ok` run's rows under the verdict, and whether they
    could not be read, which is a problem. A later run declares a later end, so its
    whole file differs: only the rows the verdict stands on are compared."""
    try:
        days = _daily_of(ledger_store, run)
    except store.LedgerUnavailable:
        raise
    except store.LedgerError as error:
        return f"rows not compared: {inline(str(error))}", True
    if _rows_at(days, judged.rows) == judged.rows:
        return "same rows under the verdict", False
    return "rows under the verdict differ from the verdict's run", False


def _source_faults(run: _PlanRun, confirmed: _PlanRun | None) -> list[str]:
    """What is wrong with the run that the start of `run` says its candidates came
    from, beside `confirmed`, the plan's counted confirmatory run: one clause, to
    follow the run's name; none when they agree, or the plan has none."""
    if confirmed is None or run.took_from == confirmed.facts.run_id:
        return []
    said = (
        "does not say which run its candidates came from"
        if run.took_from is None
        else f"took its candidates from run {inline(run.took_from)}"
    )
    return [f"{said}, not the counted run `{confirmed.facts.run_id}`"]


def _variant_faults(run: _PlanRun, wanted: Mapping[str, str | None]) -> list[str]:
    """What is wrong with the variants `run` records, beside `wanted`: each
    candidate and rival with the digest of the params the counted confirmatory run
    recorded for it. One clause each, to follow the run's name; none when nothing
    is wrong, or when the run gives no list to judge."""
    if run.variants is None:
        return []
    faults: list[str] = []
    extra = set(run.variants) - set(wanted)
    if extra:
        faults.append(
            "records variants that are not candidates or rivals: "
            f"{_joined(sorted(extra))}"
        )
    # A run that died part-way declared only what it had got to.
    if run.facts.status in ("ok", "incomplete"):
        lacking = set(wanted) - set(run.variants)
        if lacking:
            faults.append(
                "does not record these candidates or rivals: "
                f"{_joined(sorted(lacking))}"
            )
    other = {
        name
        for name, digest in run.params_digests
        if name in wanted and digest != wanted[name]
    }
    if other:
        faults.append(f"records other params for {_joined(sorted(other))}")
    return faults


def _no_verdict(run: _PlanRun, faults: Sequence[str]) -> str:
    """The line that stands where the verdict would, and says what is wrong with
    the run it would have come from."""
    return (
        f"- forward verdict: not computed: run `{run.facts.run_id}` {'; '.join(faults)}"
    )


def _forward_part(
    ledger_store: store.LedgerStore,
    view: records.PlanView,
    locked: plan_module.LockedPlan,
    runs: list[_PlanRun],
    confirmed: _PlanRun | None,
    *,
    alpha: float,
    head: str | None,
    history_failed: bool,
) -> _Forward:
    """The forward test of a plan that counts: its candidates, every forward run
    that names it (`runs`, oldest first) and the verdicts from the first that
    counts. `confirmed` is the plan's counted confirmatory run. With
    `history_failed`, its historical verdict could not be computed: the candidates
    then fail for the same cause, which is one problem, not two."""
    locked_at = view.last_modified
    lines = ["#### Forward"]
    problems = 0
    found: family.Candidates | None = None
    if confirmed is None:
        lines.append(
            "- forward candidates: none yet: the plan has no counted confirmatory run"
        )
    else:
        try:
            found = family.forward_candidates(
                ledger_store, locked, locked_at, counted=confirmed.facts
            )
        except store.LedgerUnavailable:
            raise
        except store.LedgerError as error:
            lines.append(
                "- forward candidates: not known from confirmatory run "
                f"`{confirmed.facts.run_id}`: {inline(str(error))}"
            )
            problems += not history_failed
        else:
            lines.append(
                f"- forward candidates, from confirmatory run `{found.run.run_id}`: "
                f"{_joined(found.names)}"
            )
    if not runs:
        return _Forward([*lines, "- no forward run yet"], problems, 0)

    after = None if confirmed is None else confirmed.facts.finished
    named = (view.study, view.plan_id, locked, locked_at)
    counted = family.counted_run(
        [run.facts for run in runs], *named, mode="forward", after=after
    )
    first = next((run for run in runs if run.facts is counted), None)
    faults = {run.facts.run_id: _source_faults(run, confirmed) for run in runs}
    if found is not None:
        wanted = {name: records.params_key(one) for name, one in found.params.items()}
        for run in runs:
            faults[run.facts.run_id] += _variant_faults(run, wanted)
    judged: _Judged | None = None
    if first is None:
        outcome = ["- forward verdict: none yet: no forward run counts"]
    elif found is None:
        outcome = ["- forward verdict: not computed: the candidates are not known"]
    elif faults[first.facts.run_id]:
        # It could stand on a rule nobody picked. The run's line counts the problem.
        outcome = [_no_verdict(first, faults[first.facts.run_id])]
    else:
        try:
            result = _judge_forward(
                ledger_store, locked.plan, locked_at, first, found.names, alpha
            )
        except store.LedgerUnavailable:
            raise
        except store.LedgerError as error:
            outcome = [
                f"- forward verdict: not computed from run `{first.facts.run_id}`: "
                f"{inline(str(error))}"
            ]
            problems += 1
        else:
            if isinstance(result, _Judged):
                judged = result
                outcome = _judged_lines(judged, first, head, locked.locked_sha, alpha)
            else:
                # Not the sets the run judged. As above, its line counts the problem.
                faults[first.facts.run_id] = result
                outcome = [_no_verdict(first, result)]

    lines.append("- forward runs:")
    for run in runs:
        why = family.unaccountable_reasons(
            run.facts, *named, mode="forward", after=after
        )
        notes = [f"cannot be accounted for: {'; '.join(why)}"] if why else []
        if run.facts.status == "ok" and run.facts.code_check != "passed":
            notes.append("code check not passed")
        own = faults[run.facts.run_id]
        notes.extend(f"it {fault}" for fault in own)
        problems += bool(why or own)
        if run is first:
            notes.append("the verdict's run")
        elif (
            judged
            and counted is not None
            and not why
            and run.facts.status == "ok"
            and family.finished_after(run.facts, counted)
        ):
            note, failed = _compared(ledger_store, run, judged)
            notes.append(note)
            problems += failed
        label = f"  - {_run_label(run.facts)}"
        lines.append(f"{label}: {'; '.join(notes)}" if notes else label)
    passed = 0 if judged is None else judged.passed
    return _Forward([*lines, *outcome], problems, passed)


@dataclass(frozen=True)
class _CountedPlan:
    """What one counted plan's runs add up to, worked out before any plan is
    printed: the family line counts the study's passes across its plans."""

    view: records.PlanView
    locked: plan_module.LockedPlan
    mine: family.Family
    holdout: family.HoldoutStatus
    history: list[str]  # the historical verdict and the later confirmatory runs
    odd: list[tuple[family.RunFacts, str]]  # confirmatory runs not accounted for
    forward: _Forward
    problems: int


def _counted_plan(
    ledger_store: store.LedgerStore,
    view: records.PlanView,
    locked: plan_module.LockedPlan,
    runs: list[_PlanRun],
    forward_runs: list[_PlanRun],
    book: _Book,
) -> _CountedPlan:
    """One plan that counts. `runs` and `forward_runs` are the study's runs that
    name it, oldest first."""
    locked_at = view.last_modified
    [mine] = [
        one
        for one in book.families
        if any(
            (plan.study, plan.plan_id) == (view.study, view.plan_id)
            for plan, _ in one.plans
        )
    ]
    holdout = family.holdout_status(
        locked.plan,
        locked,
        locked_at,
        mine,
        book.facts,
        epoch=constants.LEDGER_EPOCH,
    )
    accounted: list[_PlanRun] = []
    odd: list[tuple[family.RunFacts, str]] = []
    for run in runs:
        why = family.unaccountable_reasons(
            run.facts, view.study, view.plan_id, locked, locked_at
        )
        if why:
            odd.append((run.facts, "; ".join(why)))
        else:
            accounted.append(run)
    counted = family.counted_run(
        [run.facts for run in accounted], view.study, view.plan_id, locked, locked_at
    )
    first = next((run for run in accounted if run.facts is counted), None)
    later = (
        []
        if counted is None
        else [
            run
            for run in accounted
            if run is not first and family.finished_after(run.facts, counted)
        ]
    )
    history, failed = _verdict_lines(
        ledger_store,
        locked,
        first,
        later,
        seen=holdout.state == "seen",
        head=book.head,
    )
    _, alpha = family.threshold(mine)
    ahead = _forward_part(
        ledger_store,
        view,
        locked,
        forward_runs,
        first,
        alpha=alpha,
        head=book.head,
        history_failed=failed > 0,
    )
    problems = failed + len(odd) + ahead.problems
    return _CountedPlan(view, locked, mine, holdout, history, odd, ahead, problems)


def _counted_section(
    one: _CountedPlan, book: _Book, tally: tuple[int, int]
) -> list[str]:
    """One counted plan's section. `tally` is as in `_family_lines`."""
    view, locked, holdout = one.view, one.locked, one.holdout
    return [
        f"### Plan {view.study} / {view.plan_id}",
        f"- locked: {_central_time(view.last_modified)}",
        f"- locked SHA: {locked.locked_sha}",
        f"- signature: {_signature_text(view)}",
        *_plan_text(view),
        *_family_lines(one.mine, book, tally),
        f"- holdout: {holdout.state}",
        *(f"  - {inline(reason)}" for reason in holdout.reasons),
        *one.history,
        *_unaccounted_lines(one.odd),
        *one.forward.lines,
    ]


def _uncounted_section(
    view: records.PlanView, runs: list[_PlanRun], forward_runs: list[_PlanRun]
) -> tuple[list[str], int]:
    """One plan object that does not count: its key, state and text. It is one
    problem, whatever is wrong with it, and each confirmatory or forward run of it
    another."""
    lines = [
        f"#### {records.plan_key(view.study, view.plan_id)}",
        f"- signature: {_signature_text(view)}",
    ]
    if view.unreadable_reason is not None:
        lines.append(f"- unreadable: {inline(view.unreadable_reason)}")
    why = "its plan object does not count"
    odd = [(run.facts, why) for run in runs]
    ahead = [(run.facts, why) for run in forward_runs]
    lines += [
        *_plan_text(view),
        *_unaccounted_lines(odd),
        *_unaccounted_lines(ahead, "forward"),
    ]
    return lines, 1 + len(odd) + len(ahead)


def _naming(runs: list[_PlanRun], plan_id: str) -> list[_PlanRun]:
    return [run for run in runs if run.facts.plan_id == plan_id]


def _plan_lines(
    ledger_store: store.LedgerStore,
    study: str,
    runs: _Runs,
    book: _Book,
    elsewhere: list[records.PlanView],
) -> tuple[list[str], int]:
    """The study's "Plans" section, then its confirmatory and forward runs that
    name no plan object, and the problems both add. `elsewhere` are other studies'
    plan objects this report must also list."""
    views = [view for view in book.scan.plans if view.study == study]
    counted = {(view.study, view.plan_id): one for view, one in book.scan.counted()}
    judged: dict[str, _CountedPlan] = {}
    for view in views:
        locked = counted.get((view.study, view.plan_id))
        if locked is not None:
            judged[view.plan_id] = _counted_plan(
                ledger_store,
                view,
                locked,
                _naming(runs.confirmatory, view.plan_id),
                _naming(runs.forward, view.plan_id),
                book,
            )
    # One study's plans are all in one family, so these share its m.
    passed = sum(one.forward.passed for one in judged.values())
    tried = sum(one.locked.plan.forward_candidates for one in judged.values())
    sections: list[str] = []
    uncounted: list[str] = []
    problems = 0
    for view in views:
        one = judged.get(view.plan_id)
        if one is None:
            section, found = _uncounted_section(
                view,
                _naming(runs.confirmatory, view.plan_id),
                _naming(runs.forward, view.plan_id),
            )
            uncounted += ["", *section]
            problems += found
        else:
            sections += ["", *_counted_section(one, book, (passed, tried))]
            problems += one.problems
    for view in elsewhere:  # its runs are its own study's to report
        section, found = _uncounted_section(view, [], [])
        uncounted += ["", *section]
        problems += found
    lines = ["", "## Plans", *sections] if views or elsewhere else []
    if uncounted:
        lines += ["", "### Plan objects that do not count", *uncounted]
    named = {view.plan_id for view in views}
    for mode, kept in (("Confirmatory", runs.confirmatory), ("Forward", runs.forward)):
        orphans = [run.facts for run in kept if run.facts.plan_id not in named]
        if orphans:
            lines += ["", f"## {mode} runs with no plan", ""]
            lines += [
                f"- {_run_label(run)}, plan_id {inline(run.plan_id or 'none')}: "
                "no plan object"
                for run in orphans
            ]
        problems += len(orphans)
    return lines, problems


def facts_of(
    ledger_store: store.LedgerStore,
    scan: records.PlanScan,
    now: datetime,
    *,
    skip: AbstractSet[str] = frozenset(),
    joining: AbstractSet[str] = frozenset(),
) -> list[family.RunFacts]:
    """The facts of every run in the ledger but those of the `skip` studies, which
    are already read, one run read and dropped at a time. A set, never one slug as
    a string: `in` would then skip every study whose name sits inside it. A study
    in `joining` has a plan about to be locked, so it counts as planned: `lock`
    reads the runs a later report will."""
    planned = {view.study for view, _ in scan.counted()} | joining
    facts = []
    for keys in records.list_runs(ledger_store).runs:
        if keys.started is None or keys.study in skip:
            continue
        one = family.read_facts(ledger_store, keys, planned_studies=planned, now=now)
        if one is not None:
            facts.append(one)
    return facts


def _families(
    scan: records.PlanScan, facts: list[family.RunFacts]
) -> list[family.Family]:
    plans = [(locked.plan, view.last_modified) for view, locked in scan.counted()]
    return family.families(plans, facts)


# ── the reports ─────────────────────────────────────────────────────────────


def _head() -> str | None:
    """This checkout's HEAD, or None when git cannot say."""
    head = ledger._git("rev-parse", "HEAD")
    text = "" if head is None else head.strip()
    return text if _HEX_RE.fullmatch(text) else None


def _built(now: datetime, head: str | None) -> str:
    checkout = "unknown" if head is None else head[:12]
    return (
        f"Built {_central_time(now)} from ledger objects only, by checkout {checkout}."
    )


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


def _study_body(
    ledger_store: store.LedgerStore,
    study: str,
    runs: _Runs,
    book: _Book,
    *,
    plan_strays: int,
    elsewhere: list[records.PlanView],
) -> tuple[list[str], int]:
    """One study's report under its title, and the problems it shows. `plan_strays`
    is for the summary only: the caller counts it once. `elsewhere` is as in
    `_plan_lines`."""
    plans, found = _plan_lines(ledger_store, study, runs, book, elsewhere)
    summary = _summary(runs.tally, len(runs.sections), runs.strays)
    if plan_strays:
        summary.append(f"- Objects under plans/ the helper never writes: {plan_strays}")
    lines = [
        "## Summary",
        *summary,
        *understated_lines(book.scan),
        *plans,
        "",
        "## Candidates tried",
        *_candidates_table(runs.tally),
        "",
        "## Runs",
    ]
    if not runs.sections:
        lines.append("No run is recorded for this study.")
    for index, section in enumerate(runs.sections):
        if index:
            lines.append("")
        lines.extend(section)
    return lines, runs.tally.unreadable_runs + runs.strays + found


def study_report(
    ledger_store: store.LedgerStore, study: str, *, now: datetime
) -> Report:
    """The report on `study`: its runs, read and dropped one at a time, oldest
    first, and its plans. `LedgerUnavailable` propagates and nothing is returned,
    so a caller prints nothing."""
    listing = records.list_runs(ledger_store, study=study)
    scan = records.scan_plans(ledger_store)
    runs = _read_runs(ledger_store, listing, now)
    facts, families = runs.facts, []
    if any(view.study == study for view, _ in scan.counted()):
        # A family, and a look at a holdout, can come from any study's run.
        facts = [*facts, *facts_of(ledger_store, scan, now, skip={study})]
        families = _families(scan, facts)
    head = _head()
    book = _Book(scan, facts, families, head)
    elsewhere = [view for view in scan.uncounted() if view.study != study]
    body, problems = _study_body(
        ledger_store,
        study,
        runs,
        book,
        plan_strays=scan.strays,
        elsewhere=elsewhere,
    )
    lines = [f"# Research ledger report: {study}", _built(now, head), "", *body]
    return Report(text="\n".join(lines) + "\n", problems=problems + scan.strays)


def family_report(
    ledger_store: store.LedgerStore, study: str, *, now: datetime
) -> Report:
    """The report on every study in `study`'s families, `study` first. A family's
    studies are those with a plan in it and those its plans name as related; a
    study in none is reported alone. `LedgerUnavailable` propagates and nothing is
    returned.

    Each run is read once, and its facts come from the read that renders it, so a
    run written meanwhile cannot show under Runs and be missing from the holdout
    register. Only a run of a planned study can add code to a plan
    (`family.families`), so those studies' runs settle which studies are reported.
    """

    def read_study(slug: str) -> _Runs:
        listing = records.list_runs(ledger_store, study=slug)
        return _read_runs(ledger_store, listing, now)

    scan = records.scan_plans(ledger_store)
    planned = {view.study for view, _ in scan.counted()}
    read = {slug: read_study(slug) for slug in sorted(planned | {study})}
    families = _families(scan, [one for runs in read.values() for one in runs.facts])
    mine = [one for one in families if study in one.studies | one.related]
    linked = {slug for one in mine for slug in one.studies | one.related}
    studies = [
        study,
        *sorted(
            slug for slug in linked - {study} if constants.STUDY_SLUG_RE.fullmatch(slug)
        ),
    ]
    for slug in studies:
        if slug not in read:
            read[slug] = read_study(slug)
    facts = [one for runs in read.values() for one in runs.facts]
    facts += facts_of(ledger_store, scan, now, skip=read.keys())
    facts.sort(key=lambda run: (run.started, run.run_id))  # as a listing orders them
    head = _head()
    book = _Book(scan, facts, families, head)
    lines = [
        f"# Research ledger family report: {study}",
        _built(now, head),
        "",
        f"- families that hold {study}: {len(mine)}",
        f"- studies reported: {', '.join(studies)}",
    ]
    if scan.strays:
        lines.append(f"- Objects under plans/ the helper never writes: {scan.strays}")
    problems = scan.strays
    # A reported study's own section lists its plan objects: these are the rest.
    elsewhere = [view for view in scan.uncounted() if view.study not in studies]
    if elsewhere:
        lines += ["", "## Plan objects that do not count"]
        for view in elsewhere:
            section, found = _uncounted_section(view, [], [])
            lines += ["", *section]
            problems += found
    for one in studies:
        body, found = _study_body(
            ledger_store, one, read[one], book, plan_strays=0, elsewhere=[]
        )
        lines += ["", f"# Study {one}", *body]
        problems += found
    return Report(text="\n".join(lines) + "\n", problems=problems)
