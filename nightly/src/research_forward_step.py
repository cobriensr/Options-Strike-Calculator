"""The `research-forward-check` step: it tells the owner when a locked research plan's
forward test is due or overdue. It reads the research ledger and writes nothing.

A plan is `research-ledger/plans/{study}/{plan_id}.json`, locked at that object's
LastModified. Its eligible sessions are counted with `research_ledger.forward`, the rule
the ledger's own forward runs and report use.

- A plan that another plan of its study supersedes gets no notice.
- `due` goes once, on the run after the plan's `n_sessions`th eligible session.
- `overdue` goes on Tuesday's run, for as long as `forward.notice_for` says so, unless a
  forward run of the plan has covered one of the last sessions.
- A forward run of the plan that ended `ok` ends both. Only a run started after the lock
  counts, and no signature is read here: the report verifies them.

A new unreadable plan object, or run record of a live study (one with a plan that no other
plan supersedes), makes the step `partial` on the first run after it appears: the run whose
07:15 is the first at or after the write. After that it is only counted, a run record only
when a notice's read meets it again. So each live study's new run records are read every
night, notice or not. An R2 failure propagates, so the step is `failed`.

Of `research_ledger`, the image carries what this imports and no more: never import its
`records`, `plan`, `family` or `cli` here.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, date, datetime, time, timedelta
from typing import Any, Literal

from research_ledger import constants as ledger_constants
from research_ledger import forward, store

import calendar_nyse
import monitoring
from steps import StepContext, StepResult

log = logging.getLogger(__name__)

# The run's cron, `15 7 * * 2-6` UTC (`main.MONITOR_CONFIG`): 07:15, Tuesday to Saturday.
_RUN_AT = time(7, 15, tzinfo=UTC)
_RUN_WEEKDAYS = frozenset(range(1, 6))
_OVERDUE_WEEKDAY = 1  # Tuesday in New York, so an `overdue` plan mails once a week
# A fixed phrase: it is part of the `nightly step partial` fingerprint.
_UNREADABLE_DETAIL = "a new ledger record is unreadable"
# What one stored object that cannot be read raises. An R2 failure is none of these.
_UNREADABLE = (store.LedgerIntegrityError, forward.ForwardTermsInvalid, ValueError, RecursionError)
_COUNT_NAMES = ("plans", "due", "overdue", "quiet", "done", "superseded", "unreadable")

Found = Literal["due", "overdue", "quiet", "done"]
# A study's run folders, from one listing: run id -> file name -> the listed object.
Folders = dict[str, dict[str, store.ObjectInfo]]


def run(ctx: StepContext) -> StepResult:
    ledger = store.open_store()
    unreadable: dict[str, datetime] = {}  # key -> LastModified, one entry an object
    keys, plans = _read_plans(ledger, unreadable)
    superseded = {(terms.study, terms.supersedes) for terms, _ in plans}
    after, through = _new_window(ctx.now_utc)
    # A study is live while one of its plans, an unreadable one included, is not superseded.
    live = sorted({study for study, plan_id in keys if (study, plan_id) not in superseded})
    runs = {study: _list_runs(ledger, study) for study in live}
    counts = dict.fromkeys(_COUNT_NAMES, 0)
    counts["plans"] = len(keys)
    for terms, locked_at in plans:
        if (terms.study, terms.plan_id) in superseded:
            counts["superseded"] += 1
        elif found := _check_plan(ctx, ledger, terms, locked_at, runs[terms.study], unreadable):
            counts[found] += 1
    # After the notices: an R2 failure here must not hold one back, and a `due` goes once.
    for folders in runs.values():
        _read_new_records(ledger, folders, after, through, unreadable)
    counts["unreadable"] = len(unreadable)
    if any(after < written <= through for written in unreadable.values()):
        return StepResult("partial", counts, _UNREADABLE_DETAIL)
    return StepResult("ok", counts)


def _new_window(now_utc: datetime) -> tuple[datetime, datetime]:
    """The cron slots of the run before this one and of this one, the last two at or before
    `now_utc`. An object written between them is new to this run and to no other: one written
    while this run is going belongs to the next."""
    today = now_utc.astimezone(UTC).date()
    slots = (datetime.combine(today - timedelta(days=back), _RUN_AT) for back in range(8))
    passed = [slot for slot in slots if slot.weekday() in _RUN_WEEKDAYS and slot <= now_utc]
    return passed[1], passed[0]


def _read_plans(
    ledger: store.LedgerStore, unreadable: dict[str, datetime]
) -> tuple[list[tuple[str, str]], list[tuple[forward.ForwardTerms, datetime]]]:
    """(study, plan id) of every plan object, and each readable one's terms and lock time."""
    keys = []
    plans = []
    for info in ledger.list(ledger_constants.PLANS_PREFIX):
        parts = _plan_parts(info.key)
        if parts is None:
            continue
        keys.append(parts)
        study, plan_id = parts
        try:
            record = _record(ledger, info.key)
            terms = forward.forward_terms(record, study=study, plan_id=plan_id)
        except _UNREADABLE as error:
            _note(unreadable, info, error)
        else:
            plans.append((terms, info.last_modified))
    return keys, plans


def _plan_parts(key: str) -> tuple[str, str] | None:
    """(study, plan id) of `plans/{study}/{plan_id}.json`; None for any other key."""
    # A copy of `research_ledger.records._plan_parts` (the image has no `records`): change both.
    study, _, name = key.removeprefix(ledger_constants.PLANS_PREFIX).partition("/")
    plan_id = name.removesuffix(".json")
    if (
        plan_id == name
        or ledger_constants.STUDY_SLUG_RE.fullmatch(study) is None
        or ledger_constants.PLAN_ID_RE.fullmatch(plan_id) is None
    ):
        return None
    return study, plan_id


def _list_runs(ledger: store.LedgerStore, study: str) -> Folders:
    """The study's run folders. A key under no run id is not a run's."""
    prefix = f"{ledger_constants.RUNS_PREFIX}{study}/"
    folders: Folders = {}
    for info in ledger.list(prefix):
        run_id, _, name = info.key.removeprefix(prefix).partition("/")
        if ledger_constants.RUN_ID_RE.fullmatch(run_id):
            folders.setdefault(run_id, {})[name] = info
    return folders


def _read_new_records(
    ledger: store.LedgerStore,
    folders: Folders,
    after: datetime,
    through: datetime,
    unreadable: dict[str, datetime],
) -> None:
    """Read the run records that are new to this run, so that a broken one is found now,
    with or without a notice to weigh (F16). One written later is the next run's."""
    for folder in folders.values():
        for name, read in (("start.json", _record), ("finish.json", _read_finish)):
            info = folder.get(name)
            if info is None or not after < info.last_modified <= through:
                continue
            try:
                read(ledger, info.key)
            except _UNREADABLE as error:
                _note(unreadable, info, error)


def _check_plan(
    ctx: StepContext,
    ledger: store.LedgerStore,
    terms: forward.ForwardTerms,
    locked_at: datetime,
    folders: Folders,
    unreadable: dict[str, datetime],
) -> Found | None:
    """What tonight's run finds for one plan, sending its notice when there is one."""
    days = calendar_nyse.trading_days(forward.lock_day(locked_at), ctx.last_session)
    eligible = len(forward.eligible_sessions(locked_at, days))
    kind = forward.notice_for(eligible, terms.n_sessions)
    today = ctx.now_utc.astimezone(calendar_nyse.EASTERN).date()
    # A run whose last session is not yesterday has no new session since the run before it,
    # which has already sent this `due`.
    if kind is None or (kind == "due" and ctx.last_session != today - timedelta(days=1)):
        return None
    runs = _forward_runs(ledger, terms, locked_at, folders, unreadable)
    if any(status == "ok" for status, _ in runs):
        return "done"
    if kind == "overdue":
        recent = calendar_nyse.recent_sessions(ctx.last_session, forward.OVERDUE_AFTER_SESSIONS)
        covered = any(through in recent for _, through in runs)
        if covered or today.weekday() != _OVERDUE_WEEKDAY:
            return "quiet"
    monitoring.report_forward(
        kind,
        study=terms.study,
        plan_id=terms.plan_id,
        eligible=eligible,
        n_sessions=terms.n_sessions,
    )
    log.info(
        "research-forward-check %s %s/%s eligible=%d n_sessions=%d",
        kind,
        terms.study,
        terms.plan_id,
        eligible,
        terms.n_sessions,
    )
    return kind


def _forward_runs(
    ledger: store.LedgerStore,
    terms: forward.ForwardTerms,
    locked_at: datetime,
    folders: Folders,
    unreadable: dict[str, datetime],
) -> list[tuple[object, date | None]]:
    """(status, eligible_through) of each finished forward run of the plan that started
    after its lock."""
    found = []
    for folder in folders.values():
        start, finish = folder.get("start.json"), folder.get("finish.json")
        if start is None or start.last_modified <= locked_at:
            continue
        reading = start
        try:
            head = _record(ledger, start.key)
            if head.get("mode") != "forward" or head.get("plan_id") != terms.plan_id:
                continue
            if finish is None:
                continue
            reading = finish
            status, through = _read_finish(ledger, finish.key)
        except _UNREADABLE as error:
            _note(unreadable, reading, error)
        else:
            found.append((status, through))
    return found


def _read_finish(ledger: store.LedgerStore, key: str) -> tuple[object, date | None]:
    """(status, eligible_through) of the finish record at `key`. `eligible_through` is read
    from an `incomplete` run only: an `ok` one ends the notices anyway, and an `error` one
    holds nothing off."""
    record = _record(ledger, key)
    status = record.get("status")
    return status, _eligible_through(record) if status == "incomplete" else None


def _eligible_through(finish: dict[str, Any]) -> date | None:
    """The last eligible session a forward run counted; None when it counted none."""
    block = finish.get("forward")
    if block is None:
        return None
    if not isinstance(block, dict):
        raise ValueError("forward: not a JSON object")
    through = block.get("eligible_through")
    if through is None:
        return None
    if not isinstance(through, str):
        raise ValueError("forward.eligible_through: not text")
    return date.fromisoformat(through)


def _record(ledger: store.LedgerStore, key: str) -> dict[str, Any]:
    """The JSON object stored at `key`, checked against its sha256."""
    record = json.loads(ledger.get(key))
    if not isinstance(record, dict):
        raise ValueError("not a JSON object")
    return record


def _note(unreadable: dict[str, datetime], info: store.ObjectInfo, error: Exception) -> None:
    """Tally an unreadable object once, however many plans read it. The log names the key
    and the error's class, never its text."""
    if info.key not in unreadable:
        log.warning("research-forward-check unreadable %s (%s)", info.key, type(error).__name__)
    unreadable[info.key] = info.last_modified
