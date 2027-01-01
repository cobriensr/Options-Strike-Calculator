"""Families of plans, their shared threshold, and the holdout register.

Plans that share a search are one family: the same study (so a plan and those it
supersedes), one naming the other's study as related, or code in common. A forward
candidate passes at Bonferroni 0.05 / m over the family's candidates, so each try
costs the whole family. The register is derived from the run records, with no extra
write: a plan's holdout is seen once a look at it is on record.

Families are computed by whatever checkout runs, not at each plan's locked commit.
So once a plan is locked these link rules may only gain links (and
`constants.INFRA_MODULES` may only shrink): a dropped link would split a family and
lower its m after results are known. A doubtful case is read the same way, towards
"seen" and a larger family.

The package's image files never import this module (`nightly/Dockerfile`).
"""

from __future__ import annotations

import hashlib
from collections.abc import Collection, Sequence
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

from . import constants, records, sessions, store, verdict
from . import plan as plan_module
from .plan import LockedPlan, Plan

_FORWARD_ALPHA = 0.05  # over the family's m, the forward p a candidate must reach


def _holds(entry: str, path: str) -> bool:
    """Whether `entry` is `path`, or a folder (ending /) that holds it."""
    return path == entry or (entry.endswith("/") and path.startswith(entry))


def _overlap(some: Collection[str], others: Collection[str]) -> bool:
    return any(_holds(a, b) or _holds(b, a) for a in some for b in others)


# ── what the register needs of one run ──────────────────────────────────────


@dataclass(frozen=True)
class RunFacts:
    """One run, without its record bodies: what families and the register read."""

    study: str
    run_id: str
    mode: str | None
    plan_id: str | None
    started: datetime  # the start.json object's LastModified (UTC)
    status: str  # records.run_status
    window: tuple[date, date] | None  # None = all history up to the day it started
    modules: frozenset[str]
    plan_sha256: str | None
    head: str | None
    clean: bool  # nothing modified or untracked outside constants.OUTPUT_PATHS
    # None = no finish. "unreadable" = a finish with no `code_check` text: one that
    # cannot be read, or that of a run that was not confirmatory.
    code_check: str | None


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _window(finish: dict[str, Any] | None) -> tuple[date, date] | None:
    """The finish's `observed_window`. Anything but two ISO dates in order is None,
    all history, so that a window that makes no sense cannot hide a look."""
    window = records.field_of(finish, "observed_window")
    if not isinstance(window, dict):
        return None
    try:
        start = date.fromisoformat(window["start"])
        end = date.fromisoformat(window["end"])
    except (KeyError, TypeError, ValueError):
        return None
    return (start, end) if start <= end else None


def _is_clean(git: Any) -> bool:
    """False when git could not say ("unknown"), or the record does not."""
    if not isinstance(git, dict):
        return False
    modified, untracked = git.get("modified"), git.get("untracked")
    if not (isinstance(modified, list) and isinstance(untracked, list)):
        return False
    return all(
        isinstance(path, str)
        and any(_holds(entry, path) for entry in constants.OUTPUT_PATHS)
        for path in [*modified, *untracked]
    )


def run_facts(view: records.RunView, *, now: datetime) -> RunFacts | None:
    """The facts of one run; None when the listing shows no start for it.

    A start that is unreadable, or was not read, gives no mode, plan or git state,
    so such a run is never accountable.
    """
    if view.started is None:
        return None
    git = records.field_of(view.start, "git")
    modules = records.field_of(view.finish, "modules")
    code_check = None
    if view.finish_state != "missing":
        code_check = _text(records.field_of(view.finish, "code_check"))
        code_check = code_check or records.UNREADABLE
    return RunFacts(
        study=view.study,
        run_id=view.run_id,
        mode=records.word(view.start, "mode"),
        plan_id=_text(records.field_of(view.start, "plan_id")),
        started=view.started,
        status=records.run_status(view, now),
        window=_window(view.finish),
        modules=frozenset(modules) if isinstance(modules, dict) else frozenset(),
        plan_sha256=_text(records.field_of(view.start, "plan_sha256")),
        head=_text(git.get("head")) if isinstance(git, dict) else None,
        clean=_is_clean(git),
        code_check=code_check,
    )


def read_facts(
    ledger_store: store.LedgerStore,
    keys: records.RunKeys,
    *,
    planned_studies: Collection[str],
    now: datetime,
) -> RunFacts | None:
    """One run's facts, reading no more of it than they can use; its bodies are
    dropped on return.

    Only a run of a study with a plan (stored, or about to be locked) can be
    accountable or add code to a plan, so only such a run has its start read. Any
    other is decided by its finish alone: the window and modules that say whether
    it was a look.
    """
    view = records.read_run(
        ledger_store, keys, read_start=keys.study in planned_studies
    )
    return run_facts(view, now=now)


def unaccountable_reasons(
    run: RunFacts,
    study: str,
    plan_id: str,
    locked: LockedPlan | None,
    locked_at: datetime | None,
) -> list[str]:
    """Why `run` is not a confirmatory run of this plan that ran it exactly as
    locked, after the lock; empty when it is one (`accountable`). The report prints
    these, so a clause added here is named there.

    The lock time and the start time are R2's. The other fields are JSON that
    anyone with the R2 key could write before the lock, from the plan's file.
    """
    if locked is None or locked_at is None:
        return ["no locked plan"]
    clauses = (
        (run.mode != "confirmatory", "not a confirmatory run"),
        (
            (run.study, run.plan_id) != (study, plan_id),
            "it names another study or plan",
        ),
        (run.plan_sha256 != locked.plan_sha256, "a different plan_sha256"),
        (run.head != locked.locked_sha, "a head other than the locked SHA"),
        (not run.clean, "a dirty or unknown tree"),
        (run.started <= locked_at, "started before the lock"),
    )
    return [reason for failed, reason in clauses if failed]


def accountable(
    run: RunFacts,
    study: str,
    plan_id: str,
    locked: LockedPlan | None,
    locked_at: datetime | None,
) -> bool:
    """Whether `run` is a confirmatory run of this plan that ran it exactly as
    locked, after the lock. False for a plan that is not locked."""
    return not unaccountable_reasons(run, study, plan_id, locked, locked_at)


# ── a plan's counted run ────────────────────────────────────────────────────


def counted_run(
    runs: Sequence[RunFacts],
    study: str,
    plan_id: str,
    locked: LockedPlan | None,
    locked_at: datetime | None,
) -> RunFacts | None:
    """The plan's run that counts: the first by start that is accountable, ended
    `ok` and has `code_check` passed; None when there is none yet. The historical
    verdict reads its daily file, and its start cuts the holdout."""
    return min(
        (
            run
            for run in runs
            if run.status == "ok"
            and run.code_check == "passed"
            and accountable(run, study, plan_id, locked, locked_at)
        ),
        key=lambda run: (run.started, run.run_id),  # as a listing orders them
        default=None,
    )


def historical_verdict_of(
    ledger_store: store.LedgerStore,
    plan: Plan,
    *,
    study: str,
    run_id: str,
    daily_sha256: str | None,
    variants: Sequence[str] | None,
    seen: bool,
) -> verdict.HistoricalVerdict:
    """The verdict on the plan's holdout from the daily file of run `run_id` of
    `study`, checked against what that run's finish record lists: `daily_sha256`
    and `variants`, each None when the record does not give it. With no holdout
    the label is `n/a`, after the same checks. What stops it is a `LedgerError`;
    `LedgerUnavailable` means R2 failed.

    `head` goes first, because `get` answers a missing key as it answers an outage.
    """
    key = records.run_key(study, run_id, f"files/{constants.DAILY_NAME}")
    if ledger_store.head(key) is None:
        raise store.LedgerError("daily file missing")
    body = ledger_store.get(key)
    if daily_sha256 is None:
        raise store.LedgerError("its finish record lists no daily.parquet")
    if hashlib.sha256(body).hexdigest() != daily_sha256:
        raise store.LedgerError("daily.parquet is not the file its finish record lists")
    if variants is None:
        raise store.LedgerError("the variants of its finish record cannot be read")
    rule = verdict.RULES.get(plan.rule)  # an unknown rule is the verdict's to name
    if rule is not None and rule.bootstrap and not plan.seeds:
        raise store.LedgerError("the rule bootstraps and the plan gives no seed")
    holdout = plan.holdout
    return verdict.historical_verdict(
        verdict.read_daily(body),
        rule=plan.rule,
        thresholds=plan.thresholds,
        hit_threshold_pct=plan_module.hit_threshold_pct(plan),
        correction=plan.correction,
        candidates=plan_module.candidates(plan, variants),
        rivals=[name for name, _ in plan.rivals],
        holdout_sessions=None
        if holdout is None
        else sessions.trading_days(holdout.start, holdout.end),
        # A bootstrap rule draws from the plan's first seed, and one with none was
        # refused above. A rule that draws no bootstrap reads no seed, so a plan
        # of one may give none and 0 stands in.
        seed=plan.seeds[0] if plan.seeds else 0,
        seen=seen,
    )


# ── families ────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Family:
    """Plans that share a search, and so one threshold."""

    plans: tuple[tuple[Plan, datetime], ...]  # (plan, lock time), in lock order
    studies: frozenset[str]
    related: frozenset[str]
    code: frozenset[str]  # the plans' code paths, less INFRA_MODULES


def _code_of(plan: Plan, runs: Sequence[RunFacts]) -> frozenset[str]:
    """The plan's `code` and what its own confirmatory runs loaded, less the shared
    plumbing. A plan id is unique only within its study, so a run must name both."""
    paths = set(plan.code)
    for run in runs:
        named = (run.study, run.plan_id)
        if run.mode == "confirmatory" and named == (plan.study, plan.plan_id):
            paths |= run.modules
    return frozenset(
        path
        for path in paths
        if not any(_holds(entry, path) for entry in constants.INFRA_MODULES)
    )


def _linked_by_name(a: Plan, b: Plan) -> bool:
    """Whether a study slug links the two plans, code aside.

    `supersedes` needs no clause of its own. It is study-local: it names the
    earlier plan of the same study, whose object is plans/{study}/{plan_id}.json,
    so the shared study already links the two, and a chain of them. The same id
    in another study is another plan.
    """
    return (
        a.study == b.study
        or a.study in b.related_studies
        or b.study in a.related_studies
    )


def families(
    plans: Sequence[tuple[Plan, datetime]], runs: Sequence[RunFacts]
) -> list[Family]:
    """The connected groups of `plans` (each with its lock time), the family with
    the earliest lock first."""
    ordered = sorted(plans, key=lambda entry: entry[1])
    codes = [_code_of(plan, runs) for plan, _ in ordered]
    groups: list[set[int]] = []
    for new, (plan, _) in enumerate(ordered):
        linked = [
            group
            for group in groups
            if any(
                _linked_by_name(plan, ordered[old][0])
                or _overlap(codes[new], codes[old])
                for old in group
            )
        ]
        groups = [group for group in groups if group not in linked]
        groups.append({new}.union(*linked))
    return [
        Family(
            plans=tuple(ordered[i] for i in sorted(group)),
            studies=frozenset(ordered[i][0].study for i in group),
            related=frozenset(
                slug for i in group for slug in ordered[i][0].related_studies
            ),
            code=frozenset().union(*(codes[i] for i in group)),
        )
        for group in sorted(groups, key=min)
    ]


def threshold(family: Family) -> tuple[int, float]:
    """(m, 0.05 / m), where m counts every forward candidate in the family."""
    m = sum(plan.forward_candidates for plan, _ in family.plans)
    return m, _FORWARD_ALPHA / m


def in_family(run: RunFacts, family: Family) -> bool:
    """A run of one of the family's studies or of a related one, or a run that
    loaded its code."""
    return run.study in family.studies | family.related or _overlap(
        run.modules, family.code
    )


# ── the holdout register ────────────────────────────────────────────────────


@dataclass(frozen=True)
class HoldoutStatus:
    """Whether a plan's holdout was looked at, and why. `n/a` with no holdout."""

    state: Literal["n/a", "unseen", "seen"]
    reasons: tuple[str, ...]


def holdout_status(
    plan: Plan,
    locked: LockedPlan | None,
    locked_at: datetime | None,
    family: Family,
    runs: Sequence[RunFacts],
    *,
    epoch: date,
) -> HoldoutStatus:
    """Whether the plan's holdout was seen before it is judged, with every reason.

    A look is a run of the family that read a holdout date and started before the
    cut. The cut is the start of the plan's counted run (`counted_run`): with none
    yet, every run is before it. The plan's own accountable runs are no look when
    their finish says the locked code ran (`code_check` passed), or when they left
    no finish: running the locked code again gives the same answer.
    """
    holdout = plan.holdout
    if holdout is None:
        return HoldoutStatus("n/a", ())

    def ran_as_locked(run: RunFacts) -> bool:
        return accountable(run, plan.study, plan.plan_id, locked, locked_at)

    reasons = []
    if holdout.start < epoch:
        reasons.append(
            f"holdout starts {holdout.start}, before the ledger epoch {epoch}"
        )
    counted = counted_run(runs, plan.study, plan.plan_id, locked, locked_at)
    cut = None if counted is None else counted.started
    for run in runs:
        if not in_family(run, family) or (cut is not None and run.started >= cut):
            continue
        if run.code_check in (None, "passed") and ran_as_locked(run):
            continue
        # All history ends on the New York date the run started.
        first, last = run.window or (
            date.min,
            run.started.astimezone(ZoneInfo("America/New_York")).date(),
        )
        if first > holdout.end or last < holdout.start:
            continue
        since = "all history" if run.window is None else first.isoformat()
        reasons.append(
            f"run `{run.run_id}` (`{run.study}`, `{run.mode or 'mode not read'}`) "
            f"read `{since}..{last.isoformat()}`"
        )
    return HoldoutStatus("seen" if reasons else "unseen", tuple(reasons))
