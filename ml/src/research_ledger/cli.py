"""The research ledger's command line: `init`, `verify-lock`, `note`, `list` and
`report`.

Run it from `ml/src`: `../.venv/Scripts/python -m research_ledger <command>`
(`../.venv/bin/python` off Windows).

Exit codes: 0 ok, 1 a check failed, 2 the ledger was unavailable or the usage
was wrong. Lines about the ledger go to stdout, one per check; the reason a
command failed goes to stderr, prefixed `research-ledger:`. A message names a
key, a variable or an error code, never a value: the store sees to that.

`init` writes the three lock canaries once, after the bucket's lock rule on
`research-ledger/` exists. `verify-lock` asks the bucket whether the rule holds,
and writes no run record. Its probes are real writes, though: without the lock
rule the overwrite probe may rewrite a canary (same body and checksum) and the
delete probe deletes it, so the run may then need `init` again.

`note` adds an explanation to a run that exists, as a record of its own: a run's
records are never edited, so a mistake is corrected by a note. `list` prints one
line per run, newest first. It exits 1 when a record it read was unreadable (its
integrity check failed, or it is not the JSON the helper writes), or when the
listing holds an object that belongs to no run (a run folder with no start.json,
or a key the helper never writes: tampering or a bug). It prints every run line
first. A field it could not read shows as `unreadable`, and one bad record hides
no other run. The message about stray objects gives their count and never a key,
since a forged key could hold anything. Only the three lock canaries are left out
of the listing, so a forged key, even one that looks like a canary, is counted.

What the helper writes inside `runs/{study}/{run_id}/` is `start.json`,
`finish.json`, `files/{name}` (a name `attach` takes, or `daily.parquet`) and
`notes/{run id shaped}.json`; any other key there is counted, a run folder with a
start.json included. That is a check of key names only. A forgery that fits a
name the helper writes (a `files/` name finish.json does not list, a note the
CLI did not write) is not flagged: the spec leaves it to Plan 3's audit, which
detects it and does not prevent it. `list` does not look outside `runs/`;
`report` counts the strays under `plans/`.

`report <study>` prints the study report (`report.study_report`) to stdout as
UTF-8 bytes: every run behind the study, how many candidates they tried, and its
locked plans. `report --family <study>` prints the family report
(`report.family_report`): the same for every study in the study's families. Both
read one run at a time, build the whole text, and only then print it, so a ledger
that fails part-way (exit 2) prints nothing. They exit 1, after printing, when a
record or field could not be read, an object is one the helper never writes, a
plan object does not count, a confirmatory run cannot be accounted for or a
historical verdict could not be computed; and, before printing, when `ssh-keygen`
fails. The study must be in the registry.

`list` and `report` read the ledger through `records`: listing passes that read no
body, then each run's records as that run is shown.

Every argument is checked before the store is opened, so a usage error (exit 2)
reads and writes nothing. `list` and `report` read the clock only through `_now`,
so a test can set it. Times shown are America/Chicago; records store UTC. The one
record text `list` prints that is not ASCII already is a command name, which it
escapes: a narrow stdout (a cp1252 pipe) would otherwise fail in the middle of a
listing. `report` writes UTF-8 bytes whatever the console's encoding, and escapes
only a character UTF-8 cannot encode (a lone surrogate).
"""

from __future__ import annotations

import argparse
import ntpath
import os
import re
import socket
import sys
from collections.abc import Sequence
from datetime import UTC, date, datetime
from typing import Any
from zoneinfo import ZoneInfo

from . import constants, ledger, records, redact, registry, report, store

_AUTHOR_KINDS = ("owner", "claude", "other")
_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _now() -> datetime:
    """The current time, tz-aware UTC. `list` and `report` read the clock only here."""
    return datetime.now(UTC)


# ── arguments: each is checked before the store is opened ───────────────────


def _study_slug(value: str) -> str:
    if constants.STUDY_SLUG_RE.fullmatch(value) is None:
        raise argparse.ArgumentTypeError(
            f"{value[:60]!r} is not a study slug "
            f"(it must match {constants.STUDY_SLUG_RE.pattern})"
        )
    return value


def _registered_study(value: str) -> str:
    """A study slug that is in the registry: `report` shows a study the helper has
    run, and an unknown one is a usage error that reads nothing."""
    _study_slug(value)
    try:
        registry.require_registered(value)
    except store.LedgerError as error:
        raise argparse.ArgumentTypeError(str(error)) from None
    return value


def _run_id(value: str) -> str:
    if constants.RUN_ID_RE.fullmatch(value) is None:
        raise argparse.ArgumentTypeError(
            f"{value[:60]!r} is not a run id "
            f"(it must match {constants.RUN_ID_RE.pattern})"
        )
    return value


def _since(value: str) -> date:
    # `fromisoformat` alone also takes `20261201` and week dates; the shape is
    # checked first so only `YYYY-MM-DD` is a date here.
    if _DATE_RE.fullmatch(value) is not None:
        try:
            return date.fromisoformat(value)
        except ValueError:  # 2026-02-30
            pass
    raise argparse.ArgumentTypeError(
        f"{value[:30]!r} is not a date: write it as YYYY-MM-DD"
    )


def _note_text(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("a note needs some text")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        # Raw bytes the shell could not decode: the record cannot hold them.
        raise argparse.ArgumentTypeError("the note text is not valid text") from None
    return value


# ── init and verify-lock ────────────────────────────────────────────────────


def _init(args: argparse.Namespace) -> int:
    """Write each canary with `If-None-Match: *`; a repeat reads `already`."""
    ledger_store = store.open_store()
    for key in constants.CANARY_KEYS:
        result = ledger_store.put_new(
            key, store.canary_body(key), content_type="application/json"
        )
        print(f"{key}: {result}")
    return 0


def _report(key: str, check: str, result: str) -> str:
    """Print one check's line and return its result."""
    print(f"{key}: {check}: {result}")
    return result


def _verify_lock(args: argparse.Namespace) -> int:
    """Check each canary is there and refuses an overwrite and a delete.

    The probes are real writes. Without the bucket's lock rule the overwrite
    probe may rewrite the canary (same body and checksum as `init` wrote) and the
    delete probe deletes it, so the run may then need `init` again; the failure
    message says so. A refused overwrite probe (412) rewrote nothing, which is
    why it only says "may".

    A canary that `head` does not find is not probed: a probe over a key that is
    not there would create it, and a lock rule would then keep it.
    """
    ledger_store = store.open_store()
    missing = unlocked = False
    for key in constants.CANARY_KEYS:
        if ledger_store.head(key) is None:
            _report(key, "head", "missing: run init")
            missing = True
            continue
        _report(key, "head", "present")
        probes = [
            _report(
                key,
                "overwrite",
                ledger_store.probe_overwrite(key, store.canary_body(key)),
            ),
            _report(key, "delete", ledger_store.probe_delete(key)),
        ]
        unlocked = unlocked or probes != ["locked", "locked"]
    if missing or unlocked:
        print("research-ledger: verify-lock failed", file=sys.stderr)
    if unlocked:
        print(
            "research-ledger: a probe is a real write: without the lock rule it "
            "may have rewritten or deleted a canary, so run init again",
            file=sys.stderr,
        )
    return 1 if missing or unlocked else 0


# ── note ────────────────────────────────────────────────────────────────────


def _note(args: argparse.Namespace) -> int:
    """Write one note under a run that exists.

    A Claude Code session (`CLAUDECODE=1`) must say `--author-kind claude`. The
    kind is self-declared, so the record also carries `CLAUDECODE`, for whoever
    reads the note. The run is looked up with `head`: a run that is not there is
    a normal answer, exit 1. The note goes through `ledger.put_record`, the one
    record writer, so its text is redacted and scanned like any other record.
    """
    if os.environ.get("CLAUDECODE") == "1" and args.author_kind != "claude":
        print(
            "research-ledger: a Claude Code session (CLAUDECODE=1) must pass "
            "--author-kind claude",
            file=sys.stderr,
        )
        return 2
    ledger_store = store.open_store()
    if (
        ledger_store.head(records.run_key(args.study, args.run_id, "start.json"))
        is None
    ):
        print(
            f"research-ledger: run {args.run_id} of {args.study} has no start.json "
            "in the ledger",
            file=sys.stderr,
        )
        return 1
    moment = _now()
    # The name has a run id's shape: UTC to the millisecond, then four random bytes.
    key = records.run_key(
        args.study, args.run_id, f"notes/{ledger.mint_run_id(moment)}.json"
    )
    record: dict[str, redact.JsonValue] = {
        "schema": constants.SCHEMA_VERSION,
        "study": args.study,
        "run_id": args.run_id,
        "text": args.text,
        "author_kind": args.author_kind,
        "claudecode": os.environ.get("CLAUDECODE"),
        "hostname": socket.gethostname(),
        "client_time_utc": ledger.utc_text(moment),
    }
    result = ledger.put_record(ledger_store, key, record, redact.secret_values())
    print(f"{key}: {result}")
    return 0


# ── list ────────────────────────────────────────────────────────────────────


def _argv0(start: dict[str, Any] | None) -> str | None:
    """The basename of the command's first word, as a Windows or a POSIX path.

    `ntpath` splits on `/` and on `\\`, so a record written on one system reads
    the same on the other. None (unreadable) for a name with a control character
    in it. Any other non-ASCII character is escaped (`caf\\xe9.py`), because a
    record's text is the one thing `list` prints that may not be ASCII, and a
    narrow stdout would raise in the middle of the listing.
    """
    argv = records.field_of(start, "argv")
    if not isinstance(argv, list) or not argv or not isinstance(argv[0], str):
        return None
    name = ntpath.basename(argv[0])
    if not name.isprintable():
        return None
    return (name or "-").encode("ascii", "backslashreplace").decode("ascii")


def _list(args: argparse.Namespace) -> int:
    """One line per run, newest first, from the listing and then each record.

    The order and the `--since` filter come from the listing alone (the start
    object's time). The start and finish records are read one run at a time, as
    their lines are printed (`records.read_run`), so no body waits in memory: an
    unfiltered `list` reads up to two records per run, and `--study` and `--since`
    bound the reads.

    An object that belongs to no run (a loose key, a folder that is not a study
    and a run id, a run folder with no start.json, or a name in a run folder that
    the helper never writes: `records.list_runs`) is counted, in the listed prefix
    only; `--since` never hides one. After every line, one stderr line gives the
    count, and the exit is 1.
    """
    ledger_store = store.open_store()
    now = _now()
    central = ZoneInfo("America/Chicago")
    prefix = records.runs_prefix(args.study)
    listing = records.list_runs(ledger_store, study=args.study)
    shown: list[tuple[datetime, records.RunKeys]] = []
    for keys in listing.runs:
        if keys.started is None:
            continue
        if (
            args.since is not None
            and keys.started.astimezone(central).date() < args.since
        ):
            continue
        shown.append((keys.started, keys))
    # Newest first; runs that tie keep the listing's order.
    shown.sort(key=lambda item: (item[0], item[1].run_id), reverse=True)

    unreadable = 0
    for started, keys in shown:
        view = records.read_run(ledger_store, keys)
        mode = records.word(view.start, "mode")
        status = records.run_status(view, now)
        lock = records.lock_state(view.start)
        argv0 = _argv0(view.start)
        print(
            "  ".join(
                (
                    keys.run_id,
                    keys.study,
                    mode or records.UNREADABLE,
                    status,
                    f"lock={lock or records.UNREADABLE}",
                    f"{started.astimezone(central):%Y-%m-%d %H:%M} CT",
                    f"notes={view.note_count}",
                    argv0 or records.UNREADABLE,
                )
            )
        )
        # A field is unreadable where `word`, `lock_state` or `_argv0` says None,
        # or `run_status` says so; the text a field prints is a different thing (a
        # script can be named `unreadable`).
        unreadable += None in (mode, lock, argv0) or status == records.UNREADABLE
    if unreadable:
        print(
            f"research-ledger: {unreadable} run(s) have a record that could not be "
            f"read (shown as {records.UNREADABLE})",
            file=sys.stderr,
        )
    if listing.strays:
        print(
            f"research-ledger: {listing.strays} object(s) under {prefix} belong to "
            "no run: a run folder with no start.json, or a key the helper never "
            "writes. That is tampering or a bug; look in the bucket (the keys are "
            "not shown). list checks key names only: a forgery under a name the "
            "helper does write is for the later audit. It checks only keys under "
            "runs/: report counts the strays under plans/",
            file=sys.stderr,
        )
    return 1 if unreadable or listing.strays else 0


# ── report ──────────────────────────────────────────────────────────────────


def _study_report(args: argparse.Namespace) -> int:
    """Print the study report, or with `--family` the family report, as UTF-8
    bytes, then exit 1 if it found a problem.

    The whole text is built before a byte is written, so a ledger that fails part-way
    (`LedgerUnavailable`, exit 2), or an ssh-keygen that cannot check a plan's
    signature (`SigningError`, exit 1), prints nothing. The bytes go to
    `stdout.buffer` and are not encoded by the console: a console in cp1252 would
    fail in the middle of the text. Only a character UTF-8 cannot encode (a lone
    surrogate in a record) is written as a backslash escape.
    """
    ledger_store = store.open_store()
    build = report.family_report if args.family else report.study_report
    result = build(ledger_store, args.study, now=_now())
    sys.stdout.flush()
    sys.stdout.buffer.write(result.text.encode("utf-8", errors="backslashreplace"))
    sys.stdout.buffer.flush()
    if result.problems:
        print(
            f"research-ledger: the report found {result.problems} problem(s): runs "
            "with a record or field that could not be read (shown as "
            f"{records.UNREADABLE}), objects the helper never writes (counted, their "
            "keys not shown), plan objects that do not count, confirmatory runs the "
            "report cannot account for and historical verdicts it could not compute",
            file=sys.stderr,
        )
    return 1 if result.problems else 0


# ── the parser and main ─────────────────────────────────────────────────────


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m research_ledger",
        description="The research ledger's write-once run log.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser(
        "init",
        help="write the three lock canaries, once, after the lock rule exists",
    ).set_defaults(run=_init)
    commands.add_parser(
        "verify-lock",
        help=(
            "check each canary is present and refuses an overwrite and a delete. "
            "The probes are real writes: without the lock rule they may rewrite "
            "and delete the canaries, so run init again"
        ),
    ).set_defaults(run=_verify_lock)

    note = commands.add_parser(
        "note",
        help="add a note to a run that exists (records are never edited)",
        description=(
            "Add a note to a run. A note explains a run, such as an abandoned or "
            "errored one; it never changes a record."
        ),
    )
    note.add_argument("study", type=_study_slug, help="the run's study slug")
    note.add_argument("run_id", type=_run_id, help="the run's id")
    note.add_argument(
        "--text",
        required=True,
        type=_note_text,
        help="what to say (secret values are redacted)",
    )
    note.add_argument(
        "--author-kind",
        required=True,
        choices=_AUTHOR_KINDS,
        help="who is writing; a Claude Code session must say claude",
    )
    note.set_defaults(run=_note)

    runs = commands.add_parser(
        "list",
        help="one line per run, newest first",
        description=(
            "One line per run, newest first: run id, study, mode, status, "
            "lock=yes|no, start time (Chicago), note count, command."
        ),
    )
    runs.add_argument("--study", type=_study_slug, help="only this study's runs")
    runs.add_argument(
        "--since",
        type=_since,
        metavar="YYYY-MM-DD",
        help="only runs that started on this Chicago date or later",
    )
    runs.set_defaults(run=_list)

    study_report = commands.add_parser(
        "report",
        help="every run and plan behind a study, from the ledger alone",
        description=(
            "Print the study report: every run behind a study, its candidates, "
            "notes and metrics, how many variants the runs tried in all, and each "
            "plan locked for it with its family, holdout and historical verdict. It "
            "reads the ledger only, one run at a time. Exit 1 when a record could "
            "not be read, an object belongs to no run, a plan object does not "
            "count, a confirmatory run cannot be accounted for or a verdict cannot "
            "be computed."
        ),
    )
    study_report.add_argument(
        "study", type=_registered_study, help="a study slug in the registry"
    )
    study_report.add_argument(
        "--family",
        action="store_true",
        help="report every study in the study's families of locked plans",
    )
    study_report.set_defaults(run=_study_report)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    """Run one command and return its exit code."""
    try:
        args = _parser().parse_args(argv)
    except SystemExit as stop:  # --help (0) or a usage error (2)
        return int(stop.code or 0)
    try:
        return args.run(args)
    except store.LedgerConflict as error:
        print(f"research-ledger: {error}", file=sys.stderr)
        return 1
    except store.LedgerUnavailable as error:
        print(f"research-ledger: {error}", file=sys.stderr)
        return 2
    except store.LedgerError as error:  # a record the writer refused
        print(f"research-ledger: {error}", file=sys.stderr)
        return 1
