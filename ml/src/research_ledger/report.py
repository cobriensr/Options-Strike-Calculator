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
daily file of the plan's first accountable run (`family.accountable`) that ended
`ok` with `code_check` passed, the run that also cuts the holdout (rulings R11 and
R12). A confirmatory run the report cannot account for is listed with why, is never
the verdict's run, and is a problem.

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
plan object that does not count, every confirmatory run the report cannot account
for and every historical verdict it cannot compute. A run with an unreadable record
still gets its section.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections import Counter
from collections.abc import Set as AbstractSet
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

from . import constants, family, ledger, records, sessions, store, verdict
from . import plan as plan_module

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
    # Runs with an unreadable record or field, objects the helper never writes,
    # plan objects that do not count, confirmatory runs the report cannot account
    # for and historical verdicts it could not compute.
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


def _daily_sha_of(finish: dict[str, Any] | None) -> str | None:
    """The sha256 the finish lists for the daily file; None when it lists none."""
    value = records.field_of(finish, "attachments")
    for item in value if isinstance(value, list) else []:
        if isinstance(item, dict) and item.get("name") == constants.DAILY_NAME:
            digest = item.get("sha256")
            return digest if isinstance(digest, str) else None
    return None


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
class _Confirmatory:
    """A confirmatory run as its own section read it: what a plan's section needs
    of it, and no record body."""

    facts: family.RunFacts
    variants: tuple[str, ...] | None  # the finish's variant names; None = unreadable
    daily_sha256: str | None  # of the finish's daily file entry; None = no entry


@dataclass
class _Runs:
    """One study's runs: their sections, oldest first, and what they add up to."""

    strays: int
    tally: _Tally = field(default_factory=_Tally)
    sections: list[list[str]] = field(default_factory=list)
    facts: list[family.RunFacts] = field(default_factory=list)
    confirmatory: list[_Confirmatory] = field(default_factory=list)  # oldest first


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

    found = None if missing else _variants_of(finish)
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
        if facts.mode == "confirmatory":
            names = None if found is None else tuple(name for name, _ in found)
            runs.confirmatory.append(_Confirmatory(facts, names, _daily_sha_of(finish)))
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


def _family_lines(one: family.Family, book: _Book) -> list[str]:
    """The family's plans in lock order, then m and the forward threshold."""
    views = {(view.study, view.plan_id): view for view in book.scan.plans}
    rows = [
        f"| {_cell(plan.study)} | {_cell(plan.plan_id)} | {_central_time(locked_at)} "
        f"| {plan.forward_candidates} "
        f"| {_signature_text(views[plan.study, plan.plan_id])} |"
        for plan, locked_at in one.plans
    ]
    m, bar = family.threshold(one)
    return [
        "- family plans, in lock order:",
        "",
        "| Study | Plan | Locked | Forward candidates | Signature |",
        "| --- | --- | --- | --- | --- |",
        *rows,
        "",
        f"- m = {m}, forward p ≤ {bar:.6g}",
        *understated_lines(book.scan),
    ]


def _run_label(run: family.RunFacts) -> str:
    return (
        f"run `{run.run_id}`, started {_central_time(run.started)}, status {run.status}"
    )


def _unaccounted_lines(found: list[tuple[family.RunFacts, str]]) -> list[str]:
    if not found:
        return []
    return [
        "- confirmatory runs this report cannot account for:",
        *(f"  - {_run_label(run)}: {why}" for run, why in found),
    ]


def _later_lines(first: _Confirmatory, later: list[_Confirmatory]) -> list[str]:
    """The accountable runs after the verdict's run, each flagged when its daily
    file is not the same."""
    if not later:
        return []
    lines = ["- later confirmatory runs:"]
    for run in later:
        if first.daily_sha256 is None or run.daily_sha256 is None:
            same = "no daily.parquet to compare"
        elif run.daily_sha256 == first.daily_sha256:
            same = "same daily.parquet as the first run's"
        else:
            same = "daily.parquet differs from the first run's"
        lines.append(f"  - {_run_label(run.facts)}: {same}")
    return lines


def _historical_verdict(
    ledger_store: store.LedgerStore,
    plan: plan_module.Plan,
    holdout: plan_module.Window,
    run: _Confirmatory,
    *,
    seen: bool,
) -> verdict.HistoricalVerdict:
    """The verdict on the plan's holdout from `run`'s daily file. What stops it is
    a `LedgerError`; `LedgerUnavailable` means R2 failed.

    `head` goes first, because `get` answers a missing key as it answers an outage.
    """
    key = records.run_key(
        run.facts.study, run.facts.run_id, f"files/{constants.DAILY_NAME}"
    )
    if ledger_store.head(key) is None:
        raise store.LedgerError("daily file missing")
    body = ledger_store.get(key)
    if run.daily_sha256 is None:
        raise store.LedgerError("its finish record lists no daily.parquet")
    if hashlib.sha256(body).hexdigest() != run.daily_sha256:
        raise store.LedgerError("daily.parquet is not the file its finish record lists")
    if run.variants is None:
        raise store.LedgerError("the variants of its finish record cannot be read")
    rule = verdict.RULES.get(plan.rule)  # an unknown rule is the verdict's to name
    if rule is not None and rule.bootstrap and not plan.seeds:
        raise store.LedgerError("the rule bootstraps and the plan gives no seed")
    return verdict.historical_verdict(
        verdict.read_daily(body),
        rule=plan.rule,
        thresholds=plan.thresholds,
        hit_threshold_pct=plan_module.hit_threshold_pct(plan),
        correction=plan.correction,
        candidates=plan_module.candidates(plan, run.variants),
        rivals=[name for name, _ in plan.rivals],
        holdout_sessions=sessions.trading_days(holdout.start, holdout.end),
        # A bootstrap rule draws from the plan's first seed, and one with none was
        # refused above. A rule that draws no bootstrap reads no seed, so a plan
        # of one may give none and 0 stands in.
        seed=plan.seeds[0] if plan.seeds else 0,
        seen=seen,
    )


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


def _verdict_lines(
    ledger_store: store.LedgerStore,
    locked: plan_module.LockedPlan,
    first: _Confirmatory | None,
    later: list[_Confirmatory],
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
        result = _historical_verdict(
            ledger_store, locked.plan, holdout, first, seen=seen
        )
    except store.LedgerUnavailable:
        raise
    except store.LedgerError as error:
        failed = (
            f"- historical verdict: not computed from run `{run_id}`: "
            f"{inline(str(error))}"
        )
        return [failed, *after], 1
    computed = (
        f"- computed by this checkout's verdict.py at `{head or 'unknown'}`; "
        f"the plan locked `{locked.locked_sha}`"
    )
    if head != locked.locked_sha:
        computed += "; the gate recomputes at the locked commit"
    lines = [
        f"- historical verdict: {result.label}",
        f"- verdict from run `{run_id}`, started {_central_time(first.facts.started)}",
        computed,
        *_result_lines(result),
        *after,
    ]
    return lines, 0


def _counted_section(
    ledger_store: store.LedgerStore,
    view: records.PlanView,
    locked: plan_module.LockedPlan,
    runs: list[_Confirmatory],
    book: _Book,
) -> tuple[list[str], int]:
    """One plan that counts, and the problems it adds. `runs` are the study's
    confirmatory runs that name it, oldest first."""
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
    accounted: list[_Confirmatory] = []
    odd: list[tuple[family.RunFacts, str]] = []
    for run in runs:
        why = family.unaccountable_reasons(
            run.facts, view.study, view.plan_id, locked, locked_at
        )
        if why:
            odd.append((run.facts, "; ".join(why)))
        else:
            accounted.append(run)
    # The run that cuts the holdout: `accounted` is in start order.
    first = next(
        (
            run
            for run in accounted
            if run.facts.status == "ok" and run.facts.code_check == "passed"
        ),
        None,
    )
    later = [] if first is None else accounted[accounted.index(first) + 1 :]
    judged, failed = _verdict_lines(
        ledger_store,
        locked,
        first,
        later,
        seen=holdout.state == "seen",
        head=book.head,
    )
    lines = [
        f"### Plan {view.study} / {view.plan_id}",
        f"- locked: {_central_time(locked_at)}",
        f"- locked SHA: {locked.locked_sha}",
        f"- signature: {_signature_text(view)}",
        *_plan_text(view),
        *_family_lines(mine, book),
        f"- holdout: {holdout.state}",
        *(f"  - {inline(reason)}" for reason in holdout.reasons),
        *judged,
        *_unaccounted_lines(odd),
    ]
    return lines, failed + len(odd)


def _uncounted_section(
    view: records.PlanView, runs: list[_Confirmatory]
) -> tuple[list[str], int]:
    """One plan object that does not count: its key, state and text. It is one
    problem, whatever is wrong with it, and each confirmatory run of it another."""
    lines = [
        f"#### {records.plan_key(view.study, view.plan_id)}",
        f"- signature: {_signature_text(view)}",
    ]
    if view.unreadable_reason is not None:
        lines.append(f"- unreadable: {inline(view.unreadable_reason)}")
    odd = [(run.facts, "its plan object does not count") for run in runs]
    lines += [*_plan_text(view), *_unaccounted_lines(odd)]
    return lines, 1 + len(odd)


def _plan_lines(
    ledger_store: store.LedgerStore,
    study: str,
    runs: _Runs,
    book: _Book,
    elsewhere: list[records.PlanView],
) -> tuple[list[str], int]:
    """The study's "Plans" section, then its confirmatory runs that name no plan
    object, and the problems both add. `elsewhere` are other studies' plan objects
    this report must also list."""
    views = [view for view in book.scan.plans if view.study == study]
    counted = {(view.study, view.plan_id): one for view, one in book.scan.counted()}
    sections: list[str] = []
    uncounted: list[str] = []
    problems = 0
    for view in views:
        of_it = [run for run in runs.confirmatory if run.facts.plan_id == view.plan_id]
        locked = counted.get((view.study, view.plan_id))
        if locked is None:
            section, found = _uncounted_section(view, of_it)
            uncounted += ["", *section]
        else:
            section, found = _counted_section(ledger_store, view, locked, of_it, book)
            sections += ["", *section]
        problems += found
    for view in elsewhere:  # its confirmatory runs are its own study's to report
        section, found = _uncounted_section(view, [])
        uncounted += ["", *section]
        problems += found
    lines = ["", "## Plans", *sections] if views or elsewhere else []
    if uncounted:
        lines += ["", "### Plan objects that do not count", *uncounted]
    named = {view.plan_id for view in views}
    orphans = [run.facts for run in runs.confirmatory if run.facts.plan_id not in named]
    if orphans:
        lines += ["", "## Confirmatory runs with no plan", ""]
        lines += [
            f"- {_run_label(run)}, plan_id {inline(run.plan_id or 'none')}: "
            "no plan object"
            for run in orphans
        ]
    return lines, problems + len(orphans)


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
            section, found = _uncounted_section(view, [])
            lines += ["", *section]
            problems += found
    for one in studies:
        body, found = _study_body(
            ledger_store, one, read[one], book, plan_strays=0, elsewhere=[]
        )
        lines += ["", f"# Study {one}", *body]
        problems += found
    return Report(text="\n".join(lines) + "\n", problems=problems)
