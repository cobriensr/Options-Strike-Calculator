"""One reader of the ledger's run records and plan objects, for `list` and
`report`.

Reading runs is two steps, so a caller never holds every body at once:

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
writes is for the transcript audit (Phase 6a) to find.

`scan_plans` reads every plan object under `plans/`, whole: there is one a locked
plan. The signature is checked first (plan decision P6), over the study and id of
the key, and only a verified body is parsed. Whoever holds the R2 key can write an
object there, so only a verified, readable plan counts (`PlanScan.counted`).

The package's image files never import this module (`nightly/Dockerfile`).
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal, cast

from . import constants, plan, signing, store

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
    finished: (
        datetime | None
    )  # the finish.json object's LastModified (UTC); None = no finish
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
    finished: datetime | None = None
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
            folder.finished = info.last_modified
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
                has_finish=folder.finished is not None,
                finished=folder.finished,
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
    finished: datetime | None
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


def read_finish(
    ledger_store: store.LedgerStore, study: str, run_id: str
) -> dict[str, Any] | None:
    """The finish record of a run that has one; None when it cannot be trusted."""
    return _read_record(ledger_store, run_key(study, run_id, "finish.json"))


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
        finish = read_finish(ledger_store, keys.study, keys.run_id)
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
        finished=keys.finished,
        start=start,
        start_state=start_state,
        finish=finish,
        finish_state=finish_state,
        notes=notes,
        note_count=len(keys.note_keys),
    )


# ── plan objects ────────────────────────────────────────────────────────────

Signature = Literal["verified", "FAILED", "not checked"]


@dataclass(frozen=True)
class PlanView:
    """One plan object, read from plans/{study}/{plan_id}.json."""

    study: str  # from the key, as plan_id is
    plan_id: str
    last_modified: datetime  # R2's: the plan's lock time
    signature: Signature  # only "verified" counts
    locked: plan.LockedPlan | None  # set only for a verified, readable plan
    # Why the body, or a verified plan in it, cannot be read; None otherwise.
    unreadable_reason: str | None
    raw_text: str | None  # the plan's YAML as stored, whatever the signature says
    signature_reason: str | None  # what failed; None when verified


@dataclass(frozen=True)
class PlanScan:
    plans: tuple[PlanView, ...]  # oldest first by LastModified
    strays: int  # keys under plans/ that are no plan's

    def counted(self) -> list[tuple[PlanView, plan.LockedPlan]]:
        """The plans that count in m and link families: verified and readable.
        `locked` is set for no other (see `scan_plans`)."""
        return [(view, view.locked) for view in self.plans if view.locked is not None]

    def uncounted(self) -> list[PlanView]:
        """Every plan object that does not count: its signature is not verified, or
        this code cannot read it. Which family it would have joined cannot be known,
        so every report lists them all and warns that m may be understated, that a
        holdout shown `unseen` may have been seen and that a historical `pass` may
        really be a `capped-pass` (Rulings R20 and R21). `lock` lists them too,
        with the same warning."""
        return [view for view in self.plans if view.locked is None]


def plan_key(study: str, plan_id: str) -> str:
    return f"{constants.PLANS_PREFIX}{study}/{plan_id}.json"


def _plan_parts(key: str) -> tuple[str, str] | None:
    """(study, plan id) of `plans/{study}/{plan_id}.json`; None for any other key."""
    study, _, name = key.removeprefix(constants.PLANS_PREFIX).partition("/")
    plan_id = name.removesuffix(".json")
    if (
        plan_id == name
        or constants.STUDY_SLUG_RE.fullmatch(study) is None
        or constants.PLAN_ID_RE.fullmatch(plan_id) is None
    ):
        return None
    return study, plan_id


def _stored_signer(ledger_store: store.LedgerStore) -> tuple[bytes | None, str | None]:
    """(the stored signer line, None), or (None, why it cannot be read); both None
    when no signer is stored. An R2 failure propagates."""
    if ledger_store.head(constants.SIGNER_KEY) is None:
        return None, None
    try:
        return ledger_store.get(constants.SIGNER_KEY), None
    except store.LedgerIntegrityError as error:
        return None, str(error)


def _plan_body(
    ledger_store: store.LedgerStore, key: str
) -> tuple[dict[str, Any] | None, str | None]:
    """(the object, None), or (None, why it cannot be read). An R2 failure
    propagates."""
    try:
        body = ledger_store.get(key)
    except store.LedgerIntegrityError as error:
        return None, str(error)
    try:
        record = json.loads(body)
    except (ValueError, RecursionError) as error:
        return None, f"not JSON ({type(error).__name__})"
    if not isinstance(record, dict):
        return None, "not a JSON object"
    return record, None


def _signature_of(
    record: dict[str, Any] | None,
    unreadable: str | None,
    study: str,
    plan_id: str,
    signer: bytes | None,
    signer_unreadable: str | None,
) -> tuple[Signature, str | None]:
    """The signature state and, unless verified, what failed.

    `SigningError` is caught around `lock_message` only, where it means a stored
    field cannot have been signed. From `verify` it means ssh-keygen is missing or
    hung, and it ends the command: a plan marked FAILED for that would drop out of
    its family's m and loosen every other plan's bar.
    """
    if signer_unreadable is not None:
        return "FAILED", f"stored signer unreadable: {signer_unreadable}"
    if signer is None:
        return "not checked", "no signer stored"
    if record is None:
        return "FAILED", f"body unreadable: {unreadable}"
    try:
        # `lock_message` refuses whatever is not a string of its field's shape.
        message = signing.lock_message(
            study,
            plan_id,
            cast("str", record.get("plan_sha256")),
            cast("str", record.get("locked_sha")),
        )
    except signing.SigningError as error:
        return "FAILED", str(error)
    signature = record.get("signature")
    if not isinstance(signature, str):
        return "FAILED", "signature is not text"
    if not signing.verify(message, signature, signer):
        return "FAILED", "the stored signer rejected it"
    return "verified", None


def scan_plans(ledger_store: store.LedgerStore) -> PlanScan:
    """Every plan object under `plans/`, oldest first, and the count of other keys
    there (the lock canary is not listed). The signer is read only when there is a
    plan to check."""
    found: list[tuple[datetime, str, str]] = []
    strays = 0
    for info in ledger_store.list(constants.PLANS_PREFIX):
        parts = _plan_parts(info.key)
        if parts is None:
            strays += 1
        else:
            found.append((info.last_modified, *parts))
    if not found:
        return PlanScan((), strays)
    signer, signer_unreadable = _stored_signer(ledger_store)
    views = []
    for moment, study, plan_id in sorted(found):
        record, unreadable = _plan_body(ledger_store, plan_key(study, plan_id))
        signature, reason = _signature_of(
            record, unreadable, study, plan_id, signer, signer_unreadable
        )
        locked = None
        if signature == "verified" and record is not None:
            try:
                locked = plan.parse_plan_object(record, study=study, plan_id=plan_id)
            except plan.PlanInvalid as error:
                unreadable = str(error)
        raw_text = None if record is None else record.get("raw_text")
        views.append(
            PlanView(
                study=study,
                plan_id=plan_id,
                last_modified=moment,
                signature=signature,
                locked=locked,
                unreadable_reason=unreadable,
                raw_text=raw_text if isinstance(raw_text, str) else None,
                signature_reason=reason,
            )
        )
    return PlanScan(tuple(views), strays)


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


def params_key(params: dict[str, Any]) -> str | None:
    """A digest of a variant's params, equal for equal params whatever their key
    order. A digest and not the text, so the tally holds 32 bytes for each
    distinct set of params."""
    try:
        text = json.dumps(params, sort_keys=True)
    except (TypeError, ValueError, RecursionError):
        return None
    return hashlib.sha256(text.encode("ascii")).hexdigest()


def variants_of(finish: dict[str, Any] | None) -> list[tuple[str, str]] | None:
    """(name, params digest) of each variant, or None when the list is not what
    the helper writes."""
    value = field_of(finish, "variants")
    if not isinstance(value, list):
        return None
    found: list[tuple[str, str]] = []
    for item in value:
        if not isinstance(item, dict):
            return None
        name, params = item.get("name"), item.get("params")
        if not isinstance(name, str) or not isinstance(params, dict):
            return None
        key = params_key(params)
        if key is None:
            return None
        found.append((name, key))
    return found


def variant_names(found: list[tuple[str, str]] | None) -> tuple[str, ...] | None:
    """The names in what `variants_of` returned; None when it returned None."""
    return None if found is None else tuple(name for name, _ in found)


def variant_params_of(finish: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    """The params the finish records for each variant, by name. A name it records
    twice with different params has none, and a list `variants_of` cannot read
    gives none at all."""
    found = variants_of(finish)
    if found is None:
        return {}
    digests: dict[str, set[str]] = {}
    for name, digest in found:
        digests.setdefault(name, set()).add(digest)
    return {
        item["name"]: item["params"]
        for item in field_of(finish, "variants")
        if len(digests[item["name"]]) == 1
    }


def daily_sha256_of(finish: dict[str, Any] | None) -> str | None:
    """The sha256 the finish lists for the daily file; None when it lists none."""
    value = field_of(finish, "attachments")
    for item in value if isinstance(value, list) else []:
        if isinstance(item, dict) and item.get("name") == constants.DAILY_NAME:
            digest = item.get("sha256")
            return digest if isinstance(digest, str) else None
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
