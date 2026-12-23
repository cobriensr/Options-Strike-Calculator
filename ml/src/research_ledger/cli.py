"""The research ledger's command line: `init`, `verify-lock`, `note` and `list`.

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
integrity check failed, or it is not the JSON the helper writes), after it has
printed every line: the line shows `unreadable` where the field could not be
read, and one bad record hides no other run.

Every argument is checked before the store is opened, so a usage error (exit 2)
reads and writes nothing. `list` reads the clock only through `_now`, so a test
can set it. Times shown are America/Chicago; records store UTC.
"""

from __future__ import annotations

import argparse
import json
import ntpath
import os
import re
import socket
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any
from zoneinfo import ZoneInfo

from . import constants, ledger, redact, store

_AUTHOR_KINDS = ("owner", "claude", "other")
_UNREADABLE = "unreadable"
# A mode or a status is one lowercase word. A value of any other shape would let a
# record that was edited into the store break the line it is printed on.
_WORD_RE = re.compile(r"[a-z][a-z-]*")
_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _now() -> datetime:
    """The current time, tz-aware UTC. `list` reads the clock only here."""
    return datetime.now(UTC)


def _run_key(study: str, run_id: str, name: str) -> str:
    return f"{constants.RUNS_PREFIX}{study}/{run_id}/{name}"


# ── arguments: each is checked before the store is opened ───────────────────


def _study_slug(value: str) -> str:
    if constants.STUDY_SLUG_RE.fullmatch(value) is None:
        raise argparse.ArgumentTypeError(
            f"{value[:60]!r} is not a study slug "
            f"(it must match {constants.STUDY_SLUG_RE.pattern})"
        )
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
    if ledger_store.head(_run_key(args.study, args.run_id, "start.json")) is None:
        print(
            f"research-ledger: run {args.run_id} of {args.study} has no start.json "
            "in the ledger",
            file=sys.stderr,
        )
        return 1
    moment = _now()
    # The name has a run id's shape: UTC to the millisecond, then four random bytes.
    key = _run_key(args.study, args.run_id, f"notes/{ledger._mint_run_id(moment)}.json")
    record: dict[str, redact.JsonValue] = {
        "schema": constants.SCHEMA_VERSION,
        "study": args.study,
        "run_id": args.run_id,
        "text": args.text,
        "author_kind": args.author_kind,
        "claudecode": os.environ.get("CLAUDECODE"),
        "hostname": socket.gethostname(),
        "client_time_utc": ledger._utc_text(moment),
    }
    result = ledger.put_record(ledger_store, key, record, redact.secret_values())
    print(f"{key}: {result}")
    return 0


# ── list ────────────────────────────────────────────────────────────────────


@dataclass
class _Seen:
    """What a listing alone says about one run: no record has been read."""

    study: str
    run_id: str
    started: datetime | None = None  # the start.json object's LastModified
    finished: bool = False
    notes: int = 0


def _run_parts(key: str) -> tuple[str, str, str] | None:
    """(study, run id, name under the run) of `runs/{study}/{run_id}/{name}`.

    None for any other key: the canary beside the runs, a stray object, a folder
    whose parts are not a study slug and a run id.
    """
    parts = key.removeprefix(constants.RUNS_PREFIX).split("/", 2)
    if len(parts) != 3:
        return None
    study, run_id, name = parts
    if (
        constants.STUDY_SLUG_RE.fullmatch(study) is None
        or constants.RUN_ID_RE.fullmatch(run_id) is None
    ):
        return None
    return study, run_id, name


def _seen_runs(
    ledger_store: store.LedgerStore, study: str | None
) -> dict[tuple[str, str], _Seen]:
    """Every run in the listing, by (study, run id), a page at a time.

    A `study` narrows the listing itself to that study's folder. The state kept
    is a few fields a run, never a record's body.
    """
    prefix = (
        constants.RUNS_PREFIX if study is None else f"{constants.RUNS_PREFIX}{study}/"
    )
    found: dict[tuple[str, str], _Seen] = {}
    for info in ledger_store.list(prefix):
        parts = _run_parts(info.key)
        if parts is None:
            continue
        run_study, run_id, name = parts
        seen = found.setdefault((run_study, run_id), _Seen(run_study, run_id))
        if name == "start.json":
            seen.started = info.last_modified
        elif name == "finish.json":
            seen.finished = True
        elif name.startswith("notes/"):
            seen.notes += 1
    return found


def _read_record(
    ledger_store: store.LedgerStore, seen: _Seen, name: str
) -> dict[str, Any] | None:
    """A run's start or finish record, or None when it cannot be trusted.

    None when the store's integrity check refuses it, or when it is not a JSON
    object. A record that cannot be read at all (R2 failing) is not that: the
    error propagates and ends the command.
    """
    try:
        body = ledger_store.get(_run_key(seen.study, seen.run_id, name))
    except store.LedgerIntegrityError:
        return None
    try:
        record = json.loads(body)
    except (ValueError, RecursionError):  # not JSON, not UTF-8, or nested too deep
        return None
    return record if isinstance(record, dict) else None


def _field(record: dict[str, Any] | None, name: str) -> Any:
    return None if record is None else record.get(name)


def _word(record: dict[str, Any] | None, name: str) -> str:
    value = _field(record, name)
    if isinstance(value, str) and _WORD_RE.fullmatch(value):
        return value
    return _UNREADABLE


def _lock(start: dict[str, Any] | None) -> str:
    value = _field(start, "lock_verified")
    if isinstance(value, bool):
        return "yes" if value else "no"
    return _UNREADABLE


def _argv0(start: dict[str, Any] | None) -> str:
    """The basename of the command's first word, as a Windows or a POSIX path.

    `ntpath` splits on `/` and on `\\`, so a record written on one system reads
    the same on the other. A name with a control character in it is not shown.
    """
    argv = _field(start, "argv")
    if not isinstance(argv, list) or not argv or not isinstance(argv[0], str):
        return _UNREADABLE
    name = ntpath.basename(argv[0])
    if not name.isprintable():
        return _UNREADABLE
    return name or "-"


def _status(
    seen: _Seen, started: datetime, finish: dict[str, Any] | None, now: datetime
) -> str:
    """The finish record's status; with no finish, `running`, then `abandoned`.

    A run is abandoned once its start is `ABANDONED_AFTER` old, exactly at the
    mark included.
    """
    if seen.finished:
        return _word(finish, "status")
    if now - started >= constants.ABANDONED_AFTER:
        return "abandoned"
    return "running"


def _list(args: argparse.Namespace) -> int:
    """One line per run, newest first, from the listing and then each record.

    The order and the `--since` filter come from the listing alone (the start
    object's time). The start and finish records are read one run at a time, as
    their lines are printed, so no body waits in memory.
    """
    ledger_store = store.open_store()
    now = _now()
    central = ZoneInfo("America/Chicago")
    shown: list[tuple[datetime, _Seen]] = []
    for seen in _seen_runs(ledger_store, args.study).values():
        if seen.started is None:
            continue
        if (
            args.since is not None
            and seen.started.astimezone(central).date() < args.since
        ):
            continue
        shown.append((seen.started, seen))
    shown.sort(key=lambda item: (item[0], item[1].run_id), reverse=True)

    unreadable = 0
    for started, seen in shown:
        start = _read_record(ledger_store, seen, "start.json")
        finish = (
            _read_record(ledger_store, seen, "finish.json") if seen.finished else None
        )
        mode = _word(start, "mode")
        status = _status(seen, started, finish, now)
        lock = _lock(start)
        argv0 = _argv0(start)
        print(
            "  ".join(
                (
                    seen.run_id,
                    seen.study,
                    mode,
                    status,
                    f"lock={lock}",
                    f"{started.astimezone(central):%Y-%m-%d %H:%M} CT",
                    f"notes={seen.notes}",
                    argv0,
                )
            )
        )
        unreadable += _UNREADABLE in (mode, status, lock, argv0)
    if unreadable:
        print(
            f"research-ledger: {unreadable} run(s) have a record that could not be "
            f"read (shown as {_UNREADABLE})",
            file=sys.stderr,
        )
    return 1 if unreadable else 0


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
