"""One reader of the ledger's run records, for `list` and `report`.

Reading is two steps, so a caller never holds every body at once:

1. `list_runs` pages the listing once and classifies every key. It makes `list`
   calls only and reads no body: the result is a few fields a run (`RunKeys`).
2. `read_run` reads one run's `start.json` and `finish.json` (and its notes, when
   asked) through `LedgerStore.get`, which checks each body's sha256. A caller
   reads one run, uses it and drops it before it reads the next.

A record is `unreadable` when the store's integrity check refuses it, when the
store refuses its key, or when it is not a JSON object. A record that cannot be
read at all (R2 failing) is none of these: `LedgerUnavailable` propagates and ends
the command.

What a listing alone can say about the keys under `runs/` is the key grammar the
helper writes (`_helpers_own`): `start.json`, `finish.json`, `files/{name}` and
`notes/{run id shaped}.json`. A key that does not fit is a stray, counted and
never shown. That is a check of names only: a forgery that fits a name the helper
writes is for Plan 3's audit to find.

The package's image files never import this module (`nightly/Dockerfile`).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal

from . import constants, store

UNREADABLE = "unreadable"
# A mode, a status or an author kind is one lowercase word. A value of any other
# shape would let a record that was edited into the store break the line it is
# printed on.
_WORD_RE = re.compile(r"[a-z][a-z-]*")
# Sorts a folder with no start before every run that has one.
_BEFORE_ALL = datetime.min.replace(tzinfo=UTC)


def run_key(study: str, run_id: str, name: str) -> str:
    return f"{constants.RUNS_PREFIX}{study}/{run_id}/{name}"


def runs_prefix(study: str | None) -> str:
    """The listing prefix: every run, or one study's."""
    return (
        constants.RUNS_PREFIX if study is None else f"{constants.RUNS_PREFIX}{study}/"
    )


# ── the listing ─────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class RunKeys:
    """What a listing alone says about one run: no record has been read."""

    study: str
    run_id: str
    started: (
        datetime | None
    )  # the start.json object's LastModified (UTC); None = no start
    has_start: bool
    has_finish: bool
    note_keys: tuple[tuple[str, datetime], ...]  # (key, LastModified), oldest first


@dataclass(frozen=True)
class RunListing:
    runs: tuple[RunKeys, ...]  # oldest first by `started`; a folder with no start first
    strays: int  # objects that belong to no run, whatever hides them


def _helpers_own(name: str) -> bool:
    """Whether `name`, under `runs/{study}/{run_id}/`, is one the helper writes.

    `start.json`, `finish.json`, `files/{name}` with a name `attach` takes (or
    the daily file's) and `notes/{id}.json` with an id of a run id's shape. It is
    the key's grammar only: a forgery that fits it (a `files/` name finish.json
    does not list, a note the CLI did not write) passes here, and is for the
    later audit to find.
    """
    if name in ("start.json", "finish.json"):
        return True
    folder, _, leaf = name.partition("/")
    if folder == "files":
        return (
            leaf == constants.DAILY_NAME
            or constants.ATTACHMENT_NAME_RE.fullmatch(leaf) is not None
        )
    if folder == "notes":
        return (
            leaf.endswith(".json")
            and constants.RUN_ID_RE.fullmatch(leaf.removesuffix(".json")) is not None
        )
    return False


def _run_parts(key: str) -> tuple[str, str, str] | None:
    """(study, run id, name under the run) of `runs/{study}/{run_id}/{name}`.

    None for any other key: a loose object, or a folder whose parts are not a
    study slug and a run id, so a key with a `_` segment (`runs/_x/finish.json`)
    is one of these. (The canary beside the runs never gets here: the store does
    not list the three canary keys, and lists everything else.)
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


@dataclass
class _Folder:
    """One run folder while the listing is paged: counts, never a body."""

    study: str
    run_id: str
    started: datetime | None = None
    finished: bool = False
    notes: list[tuple[str, datetime]] = field(default_factory=list)
    objects: int = 0  # every object of the folder, whatever its name
    strays: int = 0  # the objects whose name the helper never writes


def list_runs(
    ledger_store: store.LedgerStore, *, study: str | None = None
) -> RunListing:
    """Every run under `runs/` (or under one study), oldest first, from `list`
    calls alone: no body is read.

    An object that belongs to no run (a loose key, a folder that is not a study
    and a run id, a run folder with no start.json, or a name in a run folder that
    the helper never writes) is counted in `strays`, in the listed prefix only. A
    folder with no start counts every object it holds; one with a start counts
    only the names the helper never writes, so nothing is counted twice. Such a
    folder still comes back as a `RunKeys` with no start, for a caller that wants
    to see it; a caller that lists runs skips it.
    """
    found: dict[tuple[str, str], _Folder] = {}
    loose = 0
    for info in ledger_store.list(runs_prefix(study)):
        parts = _run_parts(info.key)
        if parts is None:
            loose += 1
            continue
        run_study, run_id, name = parts
        folder = found.setdefault((run_study, run_id), _Folder(run_study, run_id))
        folder.objects += 1
        if not _helpers_own(name):
            folder.strays += 1  # not a note, whatever its folder says
        elif name == "start.json":
            folder.started = info.last_modified
        elif name == "finish.json":
            folder.finished = True
        elif name.startswith("notes/"):
            folder.notes.append((info.key, info.last_modified))
    strays = loose + sum(
        folder.objects if folder.started is None else folder.strays
        for folder in found.values()
    )
    runs = sorted(
        (
            RunKeys(
                study=folder.study,
                run_id=folder.run_id,
                started=folder.started,
                has_start=folder.started is not None,
                has_finish=folder.finished,
                note_keys=tuple(
                    sorted(folder.notes, key=lambda note: (note[1], note[0]))
                ),
            )
            for folder in found.values()
        ),
        key=lambda keys: (keys.started or _BEFORE_ALL, keys.run_id),
    )
    return RunListing(runs=tuple(runs), strays=strays)


# ── one run's records ───────────────────────────────────────────────────────


@dataclass(frozen=True)
class NoteView:
    key: str
    last_modified: datetime
    record: dict[str, Any] | None  # None = unreadable


@dataclass(frozen=True)
class RunView:
    study: str
    run_id: str
    started: datetime | None
    start: dict[str, Any] | None
    start_state: Literal["present", "missing", "unreadable", "unread"]
    finish: dict[str, Any] | None
    finish_state: Literal["present", "missing", "unreadable"]
    notes: tuple[NoteView, ...]
    note_count: int


def _read_record(ledger_store: store.LedgerStore, key: str) -> dict[str, Any] | None:
    """A record, or None when it cannot be trusted.

    None when the store's integrity check refuses it, when the store refuses the
    key (a second guard: the patterns a key passes should keep that from
    happening), or when it is not a JSON object. A record that cannot be read at
    all (R2 failing) is none of these: the error propagates.
    """
    try:
        body = ledger_store.get(key)
    except (store.LedgerIntegrityError, store.LedgerKeyError):
        return None
    try:
        record = json.loads(body)
    except (ValueError, RecursionError):  # not JSON, not UTF-8, or nested too deep
        return None
    return record if isinstance(record, dict) else None


def read_run(
    ledger_store: store.LedgerStore,
    keys: RunKeys,
    *,
    read_notes: bool = False,
    read_start: bool = True,
) -> RunView:
    """One run's `start.json`, then its `finish.json`, then (with `read_notes`)
    each note, oldest first. A record the listing did not show is `missing` and
    costs no read. With `read_start=False` the start is not read at all: its state
    is `unread` and `start` is None. `missing` wins over `unread`: with no
    `start.json` in the listing there is nothing to skip, and `unread` means a
    start that is there and was not read.

    The view holds this run's bodies and nothing else. A caller reads a run, uses
    it and drops it before it reads the next one.
    """
    start: dict[str, Any] | None = None
    start_state: Literal["present", "missing", "unreadable", "unread"]
    if not keys.has_start:
        start_state = "missing"
    elif not read_start:
        start_state = "unread"
    else:
        start = _read_record(
            ledger_store, run_key(keys.study, keys.run_id, "start.json")
        )
        start_state = "present" if start is not None else "unreadable"
    finish: dict[str, Any] | None = None
    finish_state: Literal["present", "missing", "unreadable"] = "missing"
    if keys.has_finish:
        finish = _read_record(
            ledger_store, run_key(keys.study, keys.run_id, "finish.json")
        )
        finish_state = "present" if finish is not None else "unreadable"
    notes: tuple[NoteView, ...] = ()
    if read_notes:
        notes = tuple(
            NoteView(key, moment, _read_record(ledger_store, key))
            for key, moment in keys.note_keys
        )
    return RunView(
        study=keys.study,
        run_id=keys.run_id,
        started=keys.started,
        start=start,
        start_state=start_state,
        finish=finish,
        finish_state=finish_state,
        notes=notes,
        note_count=len(keys.note_keys),
    )


# ── fields ──────────────────────────────────────────────────────────────────


def field_of(record: dict[str, Any] | None, name: str) -> Any:
    return None if record is None else record.get(name)


def word(record: dict[str, Any] | None, name: str) -> str | None:
    """A mode, a status or an author kind; None (unreadable) unless it is one
    lowercase word."""
    value = field_of(record, name)
    if isinstance(value, str) and _WORD_RE.fullmatch(value):
        return value
    return None


def lock_state(start: dict[str, Any] | None) -> str | None:
    """`yes` or `no` from the start's `lock_verified`; None (unreadable) for any
    other value."""
    value = field_of(start, "lock_verified")
    if isinstance(value, bool):
        return "yes" if value else "no"
    return None


def run_status(view: RunView, now: datetime) -> str:
    """The finish record's status word; with no finish, `running`, then
    `abandoned`; `unreadable` when the field cannot be read.

    A run is abandoned once its start is `ABANDONED_AFTER` old, exactly at the
    mark included. A finish that cannot be read, or whose status is not one
    lowercase word, gives `unreadable`.
    """
    if view.finish_state == "unreadable":
        return UNREADABLE
    if view.finish_state == "present":
        return word(view.finish, "status") or UNREADABLE
    if view.started is None:  # no start either: there is no age to go by
        return UNREADABLE
    if now - view.started >= constants.ABANDONED_AFTER:
        return "abandoned"
    return "running"
