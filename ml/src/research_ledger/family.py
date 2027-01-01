"""A plan's counted run and forward candidates, families of plans, their shared
threshold, and the holdout register.

The report and forward mode both ask which run of a plan counts, what its holdout
says and which variants go forward, so the answers live here.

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
from datetime import UTC, date, datetime, time
from typing import Any, Literal
from zoneinfo import ZoneInfo

from . import constants, records, sessions, store, verdict
from . import plan as plan_module
from .plan import LockedPlan, Plan

PlanMode = Literal["confirmatory", "forward"]  # the runs a plan must account for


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
    finished: datetime | None  # the finish.json object's; None = no finish
    status: str  # records.run_status
    window: tuple[date, date] | None  # None = all history up to the day it started
    # The end the run declared in its start; None = none to read. Not `window`'s
    # end: that is the last date its loads returned, which can stop short of it.
    declared_end: date | None
    modules: frozenset[str]
    plan_sha256: str | None
    head: str | None
    clean: bool  # nothing modified or untracked outside constants.OUTPUT_PATHS
    # None = no finish. "unreadable" = a finish with no `code_check` text: one that
    # cannot be read, or that of a run with no plan to check its code against.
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


def _declared_end(start: dict[str, Any] | None) -> date | None:
    """The end of the start's `declared_window`; None when there is none to read."""
    window = records.field_of(start, "declared_window")
    if not isinstance(window, dict):
        return None
    try:
        return date.fromisoformat(window["end"])
    except (KeyError, TypeError, ValueError):
        return None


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
        finished=view.finished,
        status=records.run_status(view, now),
        window=_window(view.finish),
        declared_end=_declared_end(view.start),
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


def _new_york_close(day: date) -> datetime:
    """16:00 New York on `day`; late for a half day, which errs toward waiting."""
    return datetime.combine(day, time(16), ZoneInfo("America/New_York"))


def unaccountable_reasons(
    run: RunFacts,
    study: str,
    plan_id: str,
    locked: LockedPlan | None,
    locked_at: datetime | None,
    *,
    mode: PlanMode = "confirmatory",
    after: datetime | None = None,
) -> list[str]:
    """Why `run` is not a run of this plan, of `mode`, that ran it exactly as
    locked, after the lock; empty when it is one (`accountable`). The report prints
    these, so a clause added here is named there.

    A forward run must also start after `after`, the moment the finish of the
    plan's counted confirmatory run landed (None = it has none), and after the New
    York close of the end it declared: an end still open would count as a session
    with no trade.

    The lock, start and finish times are R2's. The other fields are JSON that
    anyone with the R2 key could write before the lock, from the plan's file.
    """
    if locked is None or locked_at is None:
        return ["no locked plan"]
    clauses = [
        (run.mode != mode, f"not a {mode} run"),
        (
            (run.study, run.plan_id) != (study, plan_id),
            "it names another study or plan",
        ),
        (run.plan_sha256 != locked.plan_sha256, "a different plan_sha256"),
        (run.head != locked.locked_sha, "a head other than the locked SHA"),
        (not run.clean, "a dirty or unknown tree"),
        (run.started <= locked_at, "started before the lock"),
    ]
    if mode == "forward":
        end = run.declared_end
        clauses += [
            (after is None, "the plan has no counted confirmatory run"),
            (
                after is not None and run.started <= after,
                "started before the plan's counted confirmatory run finished",
            ),
            (
                end is None or _new_york_close(end) >= run.started,
                "its declared end had not closed when it started",
            ),
        ]
    return [reason for failed, reason in clauses if failed]


def accountable(
    run: RunFacts,
    study: str,
    plan_id: str,
    locked: LockedPlan | None,
    locked_at: datetime | None,
    *,
    mode: PlanMode = "confirmatory",
    after: datetime | None = None,
) -> bool:
    """Whether `unaccountable_reasons` has none. False for a plan that is not
    locked."""
    return not unaccountable_reasons(
        run, study, plan_id, locked, locked_at, mode=mode, after=after
    )


# ── a plan's counted run ────────────────────────────────────────────────────


def _finish_order(run: RunFacts) -> tuple[datetime, datetime, str]:
    """Where a run with a finish stands: by its finish, then its start, then its
    run id."""
    assert run.finished is not None
    return run.finished, run.started, run.run_id


def finished_after(run: RunFacts, counted: RunFacts) -> bool:
    """Whether the finish of `run` landed after that of `counted`, or has not
    landed at all: `counted_run` could not have taken `run` before it."""
    return run.finished is None or _finish_order(run) > _finish_order(counted)


def counted_run(
    runs: Sequence[RunFacts],
    study: str,
    plan_id: str,
    locked: LockedPlan | None,
    locked_at: datetime | None,
    *,
    mode: PlanMode = "confirmatory",
    after: datetime | None = None,
) -> RunFacts | None:
    """The plan's run of `mode` that counts: of those accountable that ended `ok`
    with `code_check` passed, the first whose finish landed in R2, so that a later
    finish never replaces a result already seen. None when there is none yet. The
    historical verdict reads the confirmatory one's daily file, and its start cuts
    the holdout. `after` is its finish, for `mode` forward."""
    return min(
        (
            run
            for run in runs
            if run.status == "ok"
            and run.code_check == "passed"
            and run.finished is not None
            and accountable(
                run, study, plan_id, locked, locked_at, mode=mode, after=after
            )
        ),
        key=_finish_order,
        default=None,
    )


def daily_file_of(
    ledger_store: store.LedgerStore,
    *,
    study: str,
    run_id: str,
    daily_sha256: str | None,
) -> bytes:
    """The daily file of run `run_id` of `study`, checked against the sha256 its
    finish record lists (None = it lists none). What stops it is a `LedgerError`;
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
    return body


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
    """
    body = daily_file_of(
        ledger_store, study=study, run_id=run_id, daily_sha256=daily_sha256
    )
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


@dataclass(frozen=True)
class Candidates:
    """The variants a plan sends to the forward test, and the run they came from."""

    run: RunFacts  # the plan's counted confirmatory run
    names: tuple[str, ...]  # the forward candidates, in pick order
    # What that run recorded with each candidate, in pick order, then with each
    # rival, in the plan's order: a forward run's variants, params and all.
    params: dict[str, dict[str, Any]]


def _listed_counted_run(
    ledger_store: store.LedgerStore, locked: LockedPlan, locked_at: datetime
) -> RunFacts:
    """The plan's counted confirmatory run, from a listing of its study's runs,
    each read in turn; a `LedgerError` when none counts."""
    plan = locked.plan
    # Only a run with no finish has a status that depends on the time, and it is
    # never `ok`, so the clock cannot change which run counts.
    now = datetime.now(UTC)
    runs: list[RunFacts] = []
    for keys in records.list_runs(ledger_store, study=plan.study).runs:
        if keys.started is None:  # a folder with no start is a stray, not a run
            continue
        facts = run_facts(records.read_run(ledger_store, keys), now=now)
        assert facts is not None  # the listing showed a start
        runs.append(facts)
    counted = counted_run(runs, plan.study, plan.plan_id, locked, locked_at)
    if counted is None:
        raise store.LedgerError("the plan has no counted confirmatory run")
    return counted


def forward_candidates(
    ledger_store: store.LedgerStore,
    locked: LockedPlan,
    locked_at: datetime,
    *,
    counted: RunFacts | None = None,
) -> Candidates:
    """The plan's forward candidates, picked from its counted confirmatory run's
    recorded variants (rivals aside) by their historical results
    (`verdict.pick_candidates`), and the params that run recorded with them and
    with the rivals. `counted` is that run, when the caller has already chosen it;
    with none, every run of the study is read to find it. With no counted run, a
    verdict it cannot compute, or a candidate or rival whose params that run's
    finish does not give, it raises a `LedgerError`; `LedgerUnavailable` means R2
    failed.
    """
    plan = locked.plan
    if counted is None:
        counted = _listed_counted_run(ledger_store, locked, locked_at)
    finish = records.read_finish(ledger_store, counted.study, counted.run_id)
    variants = records.variant_names(records.variants_of(finish))
    result = historical_verdict_of(
        ledger_store,
        plan,
        study=counted.study,
        run_id=counted.run_id,
        daily_sha256=records.daily_sha256_of(finish),
        variants=variants,
        seen=False,  # it only caps the label; the p values are the same
    )
    assert variants is not None  # the verdict refuses a list it cannot read
    recorded = plan_module.candidates(plan, variants)
    picked = verdict.pick_candidates(result, recorded, plan.forward_candidates)
    of_counted = records.variant_params_of(finish)
    params = {}
    for name in (*picked, *(rival for rival, _ in plan.rivals)):
        if name not in of_counted:
            raise store.LedgerError(
                f"variant {name!r} has no readable params in the counted "
                "confirmatory run's finish record"
            )
        params[name] = of_counted[name]
    return Candidates(counted, picked, params)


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
    return m, verdict.FORWARD_ALPHA / m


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
