"""Families, the Bonferroni threshold, the holdout register, a plan's counted run and
its forward candidates, and the trading calendar.

A plan is the template (`ml/plans/_template.yaml`, holdout 2026-04-01..2026-06-30)
with fields replaced. A run is either `RunFacts` built by hand or records read by
`run_facts`. The forward candidates are read from runs seeded into the conftest's
in-memory ledger. No test runs git or reaches R2, and every name, date and hash is
made up.
"""

from __future__ import annotations

import functools
import hashlib
import json
import sys
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any, Literal

import pytest
from ledger_fakes import FakeS3, client_error

from research_ledger import (
    constants,
    family,
    ledger,
    records,
    sessions,
    store,
    verdict,
)
from research_ledger import plan as plan_module
from research_ledger.family import Family, HoldoutStatus, RunFacts
from research_ledger.plan import LockedPlan, Plan

TEMPLATE = Path(__file__).resolve().parents[1] / "plans" / "_template.yaml"
STUDY = "alpha-study"
OTHER = "beta-study"
UNRELATED = "gamma-study"
PLAN_ID = "exit-rules-v1"
SHA = "a" * 40
DIGEST = "d" * 64
LOADED = "ml/src/alpha_study/load.py"
# Before the template's holdout, so that only runs can make it seen.
EPOCH = date(2026, 1, 1)
LOCKED_AT = datetime(2026, 7, 1, 14, 0, tzinfo=UTC)
NOW = datetime(2026, 8, 1, 14, 0, tzinfo=UTC)
STARTED = LOCKED_AT + timedelta(days=1)
FINISHED = STARTED + timedelta(minutes=30)
# The records of a confirmatory run that ran the plan exactly as locked.
START: dict[str, Any] = {
    "mode": "confirmatory",
    "plan_id": PLAN_ID,
    "plan_sha256": DIGEST,
    "git": {"head": SHA, "modified": [], "untracked": []},
    # A later end than the finish's observed one, to tell the two apart.
    "declared_window": {"start": "2026-04-06", "end": "2026-04-17"},
}
FINISH: dict[str, Any] = {
    "status": "ok",
    "code_check": "passed",
    "observed_window": {"start": "2026-04-06", "end": "2026-04-10"},
    "modules": {LOADED: "0" * 40},
}


@functools.cache
def _template() -> Plan:
    return plan_module.parse_plan(TEMPLATE.read_text(encoding="utf-8"))


def a_plan(study: str = STUDY, plan_id: str = PLAN_ID, **changes: Any) -> Plan:
    """A plan whose code is its study's own folder, so two studies share none."""
    changes.setdefault("code", (f"ml/src/{study.replace('-', '_')}/",))
    return replace(_template(), study=study, plan_id=plan_id, **changes)


def locked(plan: Plan) -> LockedPlan:
    return LockedPlan(plan, "", DIGEST, SHA, "made-up", None, "2026-07-01T14:00:00Z")


def a_run(run_id: str = "run-1", **changes: Any) -> RunFacts:
    """An exploratory run of the study that read a week of April, after the lock."""
    facts: dict[str, Any] = {
        "study": STUDY,
        "run_id": run_id,
        "mode": "exploratory",
        "plan_id": None,
        "started": STARTED,
        "status": "ok",
        "window": (date(2026, 4, 6), date(2026, 4, 10)),
        "declared_end": date(2026, 4, 10),
        "modules": frozenset(),
        "plan_sha256": None,
        "head": SHA,
        "clean": True,
        "code_check": "unreadable",
    }
    facts |= changes
    facts.setdefault("finished", facts["started"])
    return RunFacts(**facts)


def own_run(run_id: str = "own-1", **changes: Any) -> RunFacts:
    """A confirmatory run of the plan that ran it exactly as locked."""
    as_locked = {
        "mode": "confirmatory",
        "plan_id": PLAN_ID,
        "plan_sha256": DIGEST,
        "code_check": "passed",
    }
    return a_run(run_id, **{**as_locked, **changes})


def families_of(*plans: Plan, runs: list[RunFacts] | None = None) -> list[Family]:
    return family.families([(plan, LOCKED_AT) for plan in plans], runs or [])


def status_of(
    runs: list[RunFacts], plan: Plan | None = None, *, epoch: date = EPOCH
) -> HoldoutStatus:
    plan = plan or a_plan()
    [found] = families_of(plan, runs=runs)
    return family.holdout_status(
        plan, locked(plan), LOCKED_AT, found, runs, epoch=epoch
    )


def looks(status: HoldoutStatus) -> list[str]:
    """The run id each reason names."""
    return [reason.split("`")[1] for reason in status.reasons]


def a_view(
    *,
    start: dict[str, Any] | Literal["missing", "unreadable", "unread"] = START,
    finish: dict[str, Any] | Literal["missing", "unreadable"] = FINISH,
    started: datetime = STARTED,
    finished: datetime = FINISHED,
) -> records.RunView:
    """A run as `read_run` returns it. `start` and `finish` are a record, or the
    state of one that has none."""
    return records.RunView(
        study=STUDY,
        run_id="run-1",
        started=None if start == "missing" else started,
        finished=None if finish == "missing" else finished,
        start=None if isinstance(start, str) else start,
        start_state=start if isinstance(start, str) else "present",
        finish=None if isinstance(finish, str) else finish,
        finish_state=finish if isinstance(finish, str) else "present",
        notes=(),
        note_count=0,
    )


def facts_of(view: records.RunView) -> RunFacts:
    facts = family.run_facts(view, now=NOW)
    assert facts is not None
    return facts


# ── the calendar ────────────────────────────────────────────────────────────


def test_trading_days_come_from_the_nightly_calendar():
    days = sessions.trading_days(date(2026, 12, 24), date(2026, 12, 28))

    # 12-25 is a holiday, 12-26 and 12-27 a weekend.
    assert days == [date(2026, 12, 24), date(2026, 12, 28)]
    holding = [
        name
        for name, module in list(sys.modules.items())
        if str(getattr(module, "__file__", None)).endswith("calendar_nyse.py")
    ]
    assert holding == []


def test_the_calendar_is_loaded_once_from_the_repo_root(tmp_path, monkeypatch):
    stub = tmp_path / "nightly" / "src" / "calendar_nyse.py"
    stub.parent.mkdir(parents=True)
    stub.write_text(
        "LOADED = object()\n\n\ndef trading_days(start, end):\n    return [LOADED]\n",
        encoding="utf-8",
    )
    day = date(2026, 1, 5)

    with monkeypatch.context() as patched:
        patched.setattr(constants, "REPO_ROOT", tmp_path)
        [first] = sessions.trading_days(day, day)
        assert type(first) is object  # the stub answered, not a calendar held before
        assert sessions.trading_days(day, day) == [first]  # the same load answers

    assert sessions.trading_days(day, day) == [day]  # another path, another load


@pytest.mark.parametrize(
    ("start", "end", "named"),
    [
        (date(2029, 1, 2), date(2029, 1, 5), "2029-01-02"),
        (date(2028, 12, 28), date(2029, 1, 3), "2029-01-03"),
        (date(2024, 12, 30), date(2025, 1, 3), "2024-12-30"),
    ],
)
def test_a_date_past_the_holiday_table_is_a_ledger_error(start, end, named):
    with pytest.raises(sessions.CalendarOutOfRange, match=named) as caught:
        sessions.trading_days(start, end)

    assert isinstance(caught.value, store.LedgerError)


# ── families ────────────────────────────────────────────────────────────────

SHARED = "ml/src/shared/load.py"


@pytest.mark.parametrize(
    ("first", "second", "count"),
    [
        pytest.param({}, {}, 2, id="nothing-shared"),
        pytest.param(
            {}, {"study": STUDY, "code": ("ml/src/second_try/",)}, 1, id="study"
        ),
        pytest.param(
            {},
            {"study": STUDY, "supersedes": PLAN_ID, "code": ("ml/src/second_try/",)},
            1,
            id="supersedes",
        ),
        # `supersedes` is study-local: the same id in another study is another plan.
        pytest.param({}, {"supersedes": PLAN_ID}, 2, id="supersedes-another-studys-id"),
        pytest.param({"supersedes": "v9"}, {}, 2, id="superseded-by-another-studys-id"),
        pytest.param({"related_studies": (OTHER,)}, {}, 1, id="related"),
        pytest.param({}, {"related_studies": (STUDY,)}, 1, id="related-back"),
        pytest.param({"code": (SHARED,)}, {"code": (SHARED,)}, 1, id="same-file"),
        pytest.param(
            {"code": ("ml/src/shared/",)}, {"code": (SHARED,)}, 1, id="folder-holds"
        ),
        pytest.param(
            {"code": (SHARED,)}, {"code": ("ml/src/shared/",)}, 1, id="held-by-folder"
        ),
        pytest.param(
            {"code": ("ml/src/shared/",)},
            {"code": ("ml/src/shared_more/load.py",)},
            2,
            id="name-that-starts-alike",
        ),
    ],
)
def test_families_link_by_study_supersedes_related_and_code(first, second, count):
    one = a_plan(**first)
    other = a_plan(**{"study": OTHER, "plan_id": "v9", **second})

    assert len(families_of(one, other)) == count


def test_a_later_plan_can_join_two_families():
    first = a_plan("a-study", "a1")
    second = a_plan("b-study", "b1")
    bridge = a_plan("c-study", "c1", related_studies=("a-study", "b-study"))
    assert len(families_of(first, second)) == 2

    [joined] = families_of(first, second, bridge)

    assert joined.studies == {"a-study", "b-study", "c-study"}
    assert joined.related == {"a-study", "b-study"}
    assert joined.code == {"ml/src/a_study/", "ml/src/b_study/", "ml/src/c_study/"}


@pytest.mark.parametrize(
    "shared",
    [
        "ml/src/utils/__init__.py",
        "ml/src/research_ledger/ledger.py",
        "scripts/_cli_paths.py",
    ],
)
def test_infra_paths_never_link_families(shared):
    listed = families_of(
        a_plan(code=("ml/src/alpha_study/", shared)),
        a_plan(OTHER, "v9", code=("ml/src/beta_study/", shared)),
    )
    loaded = frozenset({shared})
    imported = families_of(
        a_plan(),
        a_plan(OTHER, "v9"),
        runs=[
            own_run(modules=loaded),
            own_run("own-2", study=OTHER, plan_id="v9", modules=loaded),
        ],
    )

    for found in (listed, imported):
        assert len(found) == 2
        assert all(shared not in one.code for one in found)


def test_confirmatory_modules_can_join_families():
    plans = (a_plan(), a_plan(OTHER, "v9"))
    loaded = frozenset({"ml/src/beta_study/load.py"})
    # An exploratory run adds no path to its plan, even one that names it.
    exploratory = a_run(plan_id=PLAN_ID, modules=loaded)
    assert len(families_of(*plans, runs=[exploratory])) == 2

    [joined] = families_of(*plans, runs=[own_run(modules=loaded)])

    assert "ml/src/beta_study/load.py" in joined.code


@pytest.mark.parametrize(("study", "plan_id"), [(OTHER, PLAN_ID), (STUDY, "v9")])
def test_another_studys_plan_id_does_not_join_the_code(study, plan_id):
    # A plan id is unique only within its study: neither run is alpha's plan's.
    stray = own_run(
        study=study, plan_id=plan_id, modules=frozenset({"ml/src/stray/load.py"})
    )

    found = families_of(a_plan(), a_plan(OTHER, "v9"), runs=[stray])

    assert all("ml/src/stray/load.py" not in one.code for one in found)


def test_infra_modules_never_gain_a_path():
    """Once a plan is locked an added infra path could split its family and lower
    its m, so the list may only shrink (see `constants.INFRA_MODULES`)."""
    assert set(constants.INFRA_MODULES) <= {
        "ml/src/utils/",
        "ml/src/research_ledger/",
        "ml/src/__init__.py",
        "scripts/_cli_paths.py",
        "nightly/src/calendar_nyse.py",
    }


def test_threshold_is_bonferroni_over_forward_candidates():
    plans = [
        (a_plan(plan_id="v2"), LOCKED_AT + timedelta(days=1)),
        (a_plan(plan_id="v1"), LOCKED_AT),
        (a_plan(plan_id="v3", forward_candidates=3), LOCKED_AT + timedelta(days=2)),
    ]

    [found] = family.families(plans, [])

    assert [plan.plan_id for plan, _ in found.plans] == ["v1", "v2", "v3"]
    assert family.threshold(found) == (5, 0.01)


def test_the_threshold_divides_the_verdicts_forward_alpha(monkeypatch):
    # One constant: the forward verdict's ceiling is what the family splits.
    monkeypatch.setattr(verdict, "FORWARD_ALPHA", 0.04)
    [found] = families_of(a_plan(forward_candidates=4))

    assert family.threshold(found) == (4, 0.01)


@pytest.mark.parametrize(
    ("changes", "member"),
    [
        pytest.param({}, True, id="the-familys-study"),
        pytest.param({"study": OTHER}, True, id="a-related-study"),
        pytest.param({"study": UNRELATED}, False, id="another-study"),
        pytest.param(
            {"study": UNRELATED, "modules": frozenset({LOADED})}, True, id="its-code"
        ),
        pytest.param(
            {"study": UNRELATED, "modules": frozenset({"ml/src/gamma_study/x.py"})},
            False,
            id="other-code",
        ),
    ],
)
def test_in_family_matches_by_study_related_study_or_code(changes, member):
    [found] = families_of(a_plan(related_studies=(OTHER,)))

    assert family.in_family(a_run(**changes), found) is member


# ── the holdout register ────────────────────────────────────────────────────


def test_a_plan_without_a_holdout_has_nothing_to_see():
    got = status_of([a_run()], a_plan(holdout=None), epoch=date(2027, 1, 1))

    assert got == HoldoutStatus("n/a", ())


def test_a_holdout_before_the_epoch_is_seen():
    got = status_of([], epoch=date(2026, 12, 27))

    assert got == HoldoutStatus(
        "seen", ("holdout starts 2026-04-01, before the ledger epoch 2026-12-27",)
    )
    # A holdout that starts on the epoch is not before it.
    assert status_of([], epoch=date(2026, 4, 1)) == HoldoutStatus("unseen", ())


def test_an_exploratory_run_over_the_holdout_makes_it_seen():
    got = status_of([a_run("run-7")])

    assert got == HoldoutStatus(
        "seen",
        ("run `run-7` (`alpha-study`, `exploratory`) read `2026-04-06..2026-04-10`",),
    )


@pytest.mark.parametrize(
    ("window", "state"),
    [
        ((date(2026, 1, 5), date(2026, 3, 31)), "unseen"),
        ((date(2026, 1, 5), date(2026, 4, 1)), "seen"),
        ((date(2026, 6, 30), date(2026, 7, 31)), "seen"),
        ((date(2026, 7, 1), date(2026, 7, 31)), "unseen"),
        ((date(2026, 1, 5), date(2026, 12, 31)), "seen"),
    ],
)
def test_a_window_that_touches_the_holdout_counts(window, state):
    assert status_of([a_run(window=window)]).state == state


def test_every_look_is_listed():
    got = status_of([a_run("run-1"), a_run("run-2")], epoch=date(2026, 12, 27))

    assert len(got.reasons) == 3


def test_a_run_of_an_unrelated_study_does_not_count():
    got = status_of([a_run(study=UNRELATED, window=None)])

    assert got == HoldoutStatus("unseen", ())


def test_the_plans_own_confirmatory_runs_do_not_count():
    runs = [
        own_run("own-1", status="error"),
        own_run("own-2", started=STARTED + timedelta(hours=1)),
    ]

    assert status_of(runs) == HoldoutStatus("unseen", ())


def test_a_run_after_the_first_ok_confirmatory_run_does_not_count():
    def at(hours: int) -> datetime:
        return STARTED + timedelta(hours=hours)

    error = own_run("own-1", status="error", started=at(0))
    first_ok = own_run("own-2", started=at(2))
    later_ok = own_run("own-3", started=at(4))
    before = a_run("before", started=at(1))
    after = a_run("after", started=at(3))

    # The later `ok` run is listed first: the cut is the earliest, not the first seen.
    assert looks(status_of([error, later_ok, before, first_ok])) == ["before"]
    assert status_of([error, later_ok, first_ok, after]).state == "unseen"
    assert looks(status_of([error, after])) == ["after"]  # no `ok` run, no cut


@pytest.mark.parametrize(
    "changes",
    [
        pytest.param({"plan_sha256": "e" * 64}, id="another-plan-hash"),
        pytest.param({"head": "b" * 40}, id="another-head"),
        pytest.param({"clean": False}, id="dirty-tree"),
    ],
)
def test_an_unaccountable_confirmatory_run_counts_as_a_look(changes):
    unaccountable = own_run(**changes)  # status ok, yet it sets no cut
    later = a_run("later", started=STARTED + timedelta(hours=1))

    assert looks(status_of([unaccountable, later])) == ["own-1", "later"]


@pytest.mark.parametrize(
    "code_check",
    [
        pytest.param("unreadable", id="no-code-check"),
        pytest.param("failed: load.py", id="failed"),
    ],
)
def test_an_ok_run_whose_code_check_did_not_pass_sets_no_cut(code_check):
    unchecked = own_run(code_check=code_check)  # accountable, and status ok
    later = a_run("later", started=STARTED + timedelta(hours=1))

    assert looks(status_of([unchecked, later])) == ["own-1", "later"]


@pytest.mark.parametrize(
    ("changes", "lock"),
    [
        pytest.param({"mode": "exploratory"}, {}, id="mode"),
        pytest.param({"study": OTHER}, {}, id="study"),
        pytest.param({"plan_id": "v9"}, {}, id="plan-id"),
        pytest.param({"plan_sha256": "e" * 64}, {}, id="plan-hash"),
        pytest.param({"head": "b" * 40}, {}, id="head"),
        pytest.param({"clean": False}, {}, id="clean"),
        pytest.param({"started": LOCKED_AT}, {}, id="started-at-the-lock"),
        pytest.param({}, {"locked": None}, id="no-locked-plan"),
        pytest.param({}, {"locked_at": None}, id="no-lock-time"),
    ],
)
def test_accountable_needs_every_field(changes, lock):
    given = {"locked": locked(a_plan()), "locked_at": LOCKED_AT}
    assert family.accountable(own_run(), STUDY, PLAN_ID, **given) is True

    run = own_run(**changes)

    assert family.accountable(run, STUDY, PLAN_ID, **{**given, **lock}) is False


@pytest.mark.parametrize(
    ("changes", "lock", "reasons"),
    [
        pytest.param({}, {}, [], id="as-locked"),
        pytest.param(
            {"mode": "exploratory"}, {}, ["not a confirmatory run"], id="mode"
        ),
        pytest.param(
            {"plan_id": "v9"}, {}, ["it names another study or plan"], id="plan-id"
        ),
        pytest.param({}, {"locked_at": None}, ["no locked plan"], id="no-lock-time"),
        pytest.param(
            {
                "plan_sha256": "e" * 64,
                "head": "b" * 40,
                "clean": False,
                "started": LOCKED_AT,
            },
            {},
            [
                "a different plan_sha256",
                "a head other than the locked SHA",
                "a dirty or unknown tree",
                "started before the lock",
            ],
            id="every-field",
        ),
    ],
)
def test_the_reasons_a_run_is_not_accountable(changes, lock, reasons):
    given = {"locked": locked(a_plan()), "locked_at": LOCKED_AT, **lock}

    found = family.unaccountable_reasons(own_run(**changes), STUDY, PLAN_ID, **given)

    assert found == reasons


def minutes(count: int) -> datetime:
    return STARTED + timedelta(minutes=count)


def counted_of(*runs: RunFacts) -> RunFacts | None:
    return family.counted_run(list(runs), STUDY, PLAN_ID, locked(a_plan()), LOCKED_AT)


def test_counted_run_takes_the_first_ok_passed_accountable_run_to_finish():
    errored = own_run("own-1", started=minutes(0), finished=minutes(1), status="error")
    unchecked = own_run(
        "own-2", started=minutes(0), finished=minutes(2), code_check="failed: load.py"
    )
    # Not accountable.
    dirty = own_run("own-0", started=minutes(0), finished=minutes(1), clean=False)
    slower = own_run("own-4", started=minutes(0), finished=minutes(60))
    # It started later and finished first: the finish alone decides.
    first = own_run("own-9", started=minutes(5), finished=minutes(10))
    runs = [slower, unchecked, errored, dirty, first]

    assert counted_of(*runs) is first
    assert counted_of(errored, unchecked, dirty) is None
    assert family.counted_run(runs, STUDY, PLAN_ID, None, None) is None


def test_a_later_finish_never_replaces_the_counted_run():
    # A starts at 0 and finishes at 60; B starts at 5 and finishes at 10.
    b = own_run("own-b", started=minutes(5), finished=minutes(10))
    still_running = own_run(
        "own-a", started=minutes(0), finished=None, status="running"
    )
    assert counted_of(still_running, b) is b

    landed = own_run("own-a", started=minutes(0), finished=minutes(60))

    assert counted_of(landed, b) is b


@pytest.mark.parametrize(
    ("first", "second"),
    [
        pytest.param(("own-9", 0), ("own-1", 1), id="by-start"),
        pytest.param(("own-1", 0), ("own-2", 0), id="by-run-id"),
    ],
)
def test_a_tie_in_the_finish_is_broken_by_the_start_then_the_run_id(first, second):
    one, other = (
        own_run(run_id, started=minutes(started), finished=minutes(30))
        for run_id, started in (first, second)
    )

    assert counted_of(other, one) is one
    assert counted_of(one, other) is one


def test_a_run_with_no_finish_is_never_counted():
    # `status` comes from the finish, so a run with none is never `ok`; the check
    # stands on its own all the same.
    assert counted_of(own_run(status="ok", finished=None)) is None


@pytest.mark.parametrize(
    ("finished", "later"),
    [
        pytest.param(minutes(9), False, id="before"),
        pytest.param(minutes(10), False, id="at-it-and-started-first"),
        pytest.param(minutes(11), True, id="after"),
        pytest.param(None, True, id="no-finish"),
    ],
)
def test_finished_after_is_a_finish_that_landed_later_or_not_yet(finished, later):
    counted = own_run("own-b", started=minutes(5), finished=minutes(10))
    run = own_run("own-a", started=minutes(0), finished=finished)

    assert family.finished_after(run, counted) is later
    assert family.finished_after(counted, counted) is False


def test_the_holdout_is_cut_at_the_counted_runs_start_not_its_finish():
    counted = own_run(started=minutes(5), finished=minutes(60))
    # It read the holdout while the counted run was running: after the cut.
    meanwhile = a_run("look", started=minutes(10))
    before = a_run("early", started=minutes(4))

    assert looks(status_of([counted, meanwhile])) == []
    assert looks(status_of([counted, before])) == ["early"]


def test_a_run_started_before_the_lock_is_not_accountable():
    early = own_run(started=LOCKED_AT - timedelta(seconds=1))
    later = a_run("later")

    assert not family.accountable(early, STUDY, PLAN_ID, locked(a_plan()), LOCKED_AT)
    assert looks(status_of([early, later])) == ["own-1", "later"]


def test_before_the_lock_every_run_of_the_family_is_a_look():
    plan = a_plan()
    runs = [own_run()]
    [found] = families_of(plan, runs=runs)

    got = family.holdout_status(plan, None, None, found, runs, epoch=EPOCH)

    assert looks(got) == ["own-1"]


# ── forward mode ────────────────────────────────────────────────────────────

NOT_CLOSED = "its declared end had not closed when it started"
NO_COUNTED_RUN = "the plan has no counted confirmatory run"
BEFORE_COUNTED = "started before the plan's counted confirmatory run finished"
# The moment the counted confirmatory run's finish landed, which a forward run
# must start after.
COUNTED_AT = STARTED


def forward_run(run_id: str = "fwd-1", **changes: Any) -> RunFacts:
    """A forward run of the plan that ran it exactly as locked, a month after the
    counted confirmatory run, to an end that had closed."""
    as_forward = {
        "mode": "forward",
        "started": COUNTED_AT + timedelta(days=30),
        "declared_end": date(2026, 7, 31),
    }
    return own_run(run_id, **{**as_forward, **changes})


def forward_reasons(
    run: RunFacts, after: datetime | None = COUNTED_AT, *, lock: Any = LOCKED_AT
) -> list[str]:
    return family.unaccountable_reasons(
        run, STUDY, PLAN_ID, locked(a_plan()), lock, mode="forward", after=after
    )


def test_forward_mode_names_its_own_clause():
    run = forward_run()
    assert forward_reasons(run) == []
    confirmatory = forward_run(mode="confirmatory")
    assert forward_reasons(confirmatory) == ["not a forward run"]
    # Nor is a forward run a confirmatory one.
    given = (STUDY, PLAN_ID, locked(a_plan()), LOCKED_AT)
    assert family.unaccountable_reasons(run, *given) == ["not a confirmatory run"]
    assert forward_reasons(run, lock=None) == ["no locked plan"]

    odd = forward_run(
        plan_id="v9",
        plan_sha256="e" * 64,
        head="b" * 40,
        clean=False,
        started=LOCKED_AT,
    )

    assert forward_reasons(odd) == [  # every confirmatory clause still applies
        "it names another study or plan",
        "a different plan_sha256",
        "a head other than the locked SHA",
        "a dirty or unknown tree",
        "started before the lock",
        BEFORE_COUNTED,
        NOT_CLOSED,
    ]


@pytest.mark.parametrize(("seconds", "reasons"), [(-1, 1), (0, 1), (1, 0)])
def test_a_forward_run_before_the_counted_confirmatory_run_is_unaccountable(
    seconds, reasons
):
    run = forward_run(
        started=COUNTED_AT + timedelta(seconds=seconds), declared_end=date(2026, 6, 30)
    )

    assert forward_reasons(run) == [BEFORE_COUNTED] * reasons


def test_a_forward_run_with_no_counted_confirmatory_run_is_unaccountable():
    run = forward_run()

    assert forward_reasons(run, after=None) == [NO_COUNTED_RUN]
    given = (run, STUDY, PLAN_ID, locked(a_plan()), LOCKED_AT)
    assert family.accountable(*given, mode="forward", after=COUNTED_AT) is True
    assert family.accountable(*given, mode="forward") is False


@pytest.mark.parametrize(
    ("started", "end", "closed"),
    [
        # 16:00 New York is 21:00 UTC in January and 20:00 UTC in July.
        (datetime(2027, 1, 5, 20, 59, tzinfo=UTC), date(2027, 1, 5), False),
        (datetime(2027, 1, 5, 21, 0, tzinfo=UTC), date(2027, 1, 5), False),
        (datetime(2027, 1, 5, 21, 1, tzinfo=UTC), date(2027, 1, 5), True),
        (datetime(2027, 7, 6, 19, 59, tzinfo=UTC), date(2027, 7, 6), False),
        (datetime(2027, 7, 6, 20, 1, tzinfo=UTC), date(2027, 7, 6), True),
    ],
)
def test_a_forward_run_whose_end_had_not_closed_by_its_r2_start_is_unaccountable(
    started, end, closed
):
    # The declared end's session had no fires, so the loads observed nothing there.
    window = (date(2026, 1, 5), end - timedelta(days=1))
    run = forward_run(started=started, declared_end=end, window=window)

    assert forward_reasons(run) == ([] if closed else [NOT_CLOSED])


def test_a_forward_run_with_no_declared_end_to_read_is_unaccountable():
    assert forward_reasons(forward_run(declared_end=None)) == [NOT_CLOSED]


def test_counted_run_in_forward_mode_takes_the_first_forward_run_after_the_other():
    def at(hours: int) -> datetime:
        return COUNTED_AT + timedelta(hours=hours)

    closed = date(2026, 6, 30)
    confirmatory = own_run(started=COUNTED_AT)
    early = forward_run("fwd-0", started=at(-1), declared_end=closed)
    incomplete = forward_run("fwd-1", started=at(1), status="incomplete")
    # It started first and finished last, so it does not count.
    slower = forward_run("fwd-2", started=at(2), finished=at(5), declared_end=closed)
    first = forward_run("fwd-3", started=at(3), finished=at(4), declared_end=closed)
    runs = [confirmatory, early, incomplete, slower, first]
    given = (runs, STUDY, PLAN_ID, locked(a_plan()), LOCKED_AT)

    found = family.counted_run(*given, mode="forward", after=COUNTED_AT)

    assert found is first
    assert family.counted_run(*given, mode="forward") is None  # no confirmatory run
    assert family.counted_run(*given) is confirmatory


@pytest.mark.parametrize(
    "finish",
    [
        pytest.param("missing", id="no-finish"),
        pytest.param("unreadable", id="unreadable"),
        pytest.param({**FINISH, "observed_window": None}, id="null-window"),
        pytest.param(
            {**FINISH, "observed_window": {"start": "April", "end": "May"}},
            id="not-dates",
        ),
        pytest.param({**FINISH, "observed_window": {}}, id="no-ends"),
        pytest.param(
            {
                **FINISH,
                "observed_window": {"start": "2026-04-10", "end": "2026-04-06"},
            },
            id="ends-before-it-starts",
        ),
    ],
)
def test_a_run_without_a_readable_finish_counts_as_all_history(finish):
    run = facts_of(
        a_view(
            start={**START, "mode": "exploratory"},
            finish=finish,
            started=datetime(2026, 7, 10, 15, 0, tzinfo=UTC),
        )
    )

    assert run.window is None
    assert status_of([run]) == HoldoutStatus(
        "seen",
        ("run `run-1` (`alpha-study`, `exploratory`) read `all history..2026-07-10`",),
    )
    # All history ends on the New York date of the start: 02:00 UTC on 04-01 is
    # still 03-31 there, and 05:00 UTC is 04-01.
    early = replace(run, started=datetime(2026, 4, 1, 2, 0, tzinfo=UTC))
    assert status_of([early]).state == "unseen"
    first_day = replace(run, started=datetime(2026, 4, 1, 5, 0, tzinfo=UTC))
    assert status_of([first_day]).state == "seen"


@pytest.mark.parametrize("state", ["unreadable", "unread"])
def test_an_unreadable_start_is_a_look_not_an_error(state):
    run = facts_of(a_view(start=state))

    assert (run.mode, run.plan_id, run.plan_sha256, run.head) == (None,) * 4
    assert run.clean is False
    got = status_of([run])
    assert got.state == "seen"
    assert "(`alpha-study`, `mode not read`)" in got.reasons[0]


@pytest.mark.parametrize(
    ("finish", "age_hours", "status", "state"),
    [
        pytest.param(
            {**FINISH, "status": "error", "code_check": "failed: load.py"},
            2,
            "error",
            "seen",
            id="failed",
        ),
        pytest.param(
            {**FINISH, "status": "error", "code_check": "could not check: OSError"},
            2,
            "error",
            "seen",
            id="could-not-check",
        ),
        pytest.param("unreadable", 2, "unreadable", "seen", id="unreadable-finish"),
        pytest.param(
            {key: value for key, value in FINISH.items() if key != "code_check"},
            2,
            "ok",
            "seen",
            id="ok-with-no-code-check",
        ),
        pytest.param(
            {"status": "error", "observed_window": FINISH["observed_window"]},
            2,
            "error",
            "seen",
            id="error-with-no-code-check",
        ),
        pytest.param("missing", 1, "running", "unseen", id="running"),
        pytest.param("missing", 30, "abandoned", "unseen", id="abandoned"),
        pytest.param(
            {**FINISH, "status": "error"}, 2, "error", "unseen", id="error-passed"
        ),
    ],
)
def test_own_runs_count_as_looks_only_when_their_code_check_did_not_pass(
    finish, age_hours, status, state
):
    run = facts_of(a_view(finish=finish, started=NOW - timedelta(hours=age_hours)))

    assert run.status == status
    assert family.accountable(run, STUDY, PLAN_ID, locked(a_plan()), LOCKED_AT)
    assert status_of([run]).state == state


# ── reading a run ───────────────────────────────────────────────────────────


def test_run_facts_reads_the_start_and_the_finish():
    assert facts_of(a_view()) == RunFacts(
        study=STUDY,
        run_id="run-1",
        mode="confirmatory",
        plan_id=PLAN_ID,
        started=STARTED,
        finished=FINISHED,
        status="ok",
        window=(date(2026, 4, 6), date(2026, 4, 10)),
        declared_end=date(2026, 4, 17),
        modules=frozenset({LOADED}),
        plan_sha256=DIGEST,
        head=SHA,
        clean=True,
        code_check="passed",
    )


def test_run_facts_needs_a_start_in_the_listing():
    assert family.run_facts(a_view(start="missing"), now=NOW) is None


def test_run_facts_of_a_run_with_no_finish_has_no_finish_time():
    assert facts_of(a_view(finish="missing")).finished is None


@pytest.mark.parametrize(
    "declared",
    [
        None,
        [],
        {},
        {"start": "2026-04-06", "end": None},
        {"start": "2026-04-06", "end": 20260417},
        {"start": "2026-04-06", "end": "April"},
    ],
)
def test_a_start_with_no_readable_declared_end_gives_none(declared):
    view = a_view(start={**START, "declared_window": declared})

    assert facts_of(view).declared_end is None


@pytest.mark.parametrize("state", ["unreadable", "unread"])
def test_an_unreadable_start_gives_no_declared_end(state):
    assert facts_of(a_view(start=state)).declared_end is None


@pytest.mark.parametrize(
    "finish",
    [
        "missing",
        {**FINISH, "modules": None},
        {**FINISH, "modules": [LOADED]},
    ],
)
def test_a_finish_with_no_module_map_names_no_module(finish):
    assert facts_of(a_view(finish=finish)).modules == frozenset()


@pytest.mark.parametrize(
    ("changed", "clean"),
    [
        pytest.param(
            {
                "modified": ["ml/findings.json"],
                "untracked": [
                    "ml/plots/a.png",
                    "ml/experiments/x/y.csv",
                    "docs/tmp/note.md",
                ],
            },
            True,
            id="outputs-only",
        ),
        pytest.param({"modified": [LOADED], "untracked": []}, False, id="modified"),
        pytest.param(
            {"modified": [], "untracked": ["ml/plots.py"]}, False, id="untracked"
        ),
        pytest.param(
            {"modified": ["ml/findings.json.bak"], "untracked": []},
            False,
            id="beside-an-output-file",
        ),
        pytest.param(
            {"modified": "unknown", "untracked": []}, False, id="modified-unknown"
        ),
        pytest.param(
            {"modified": [], "untracked": "unknown"}, False, id="untracked-unknown"
        ),
        pytest.param({"modified": []}, False, id="no-untracked"),
        pytest.param({"modified": [1], "untracked": []}, False, id="not-a-path"),
        pytest.param({"modified": {}, "untracked": []}, False, id="not-a-list"),
        pytest.param(None, False, id="no-git"),
    ],
)
def test_clean_means_nothing_changed_outside_the_output_paths(changed, clean):
    git = None if changed is None else {"head": SHA, **changed}

    assert facts_of(a_view(start={**START, "git": git})).clean is clean


def test_a_run_of_a_study_without_a_plan_reads_only_its_finish(ledger_store):
    fake = ledger_store.client
    run_ids = {
        STUDY: "20260702T150000000Z-0000000a",
        OTHER: "20260702T160000000Z-0000000b",
    }
    for study, run_id in run_ids.items():
        for name, record in (("start.json", START), ("finish.json", FINISH)):
            key = records.run_key(study, run_id, name)
            fake.seed(key, json.dumps(record).encode("utf-8"))

    found: dict[str, RunFacts] = {}
    for keys in records.list_runs(ledger_store).runs:
        facts = family.read_facts(ledger_store, keys, planned_studies={STUDY}, now=NOW)
        assert facts is not None
        found[keys.study] = facts

    reads = [key for operation, key, _ in fake.calls if operation == "get_object"]
    assert {
        study: sum(run_id in key for key in reads) for study, run_id in run_ids.items()
    } == {STUDY: 2, OTHER: 1}
    assert found[STUDY].mode == "confirmatory"
    assert found[OTHER].mode is None
    # The finish alone gives what decides whether the run is a look.
    assert found[OTHER].window == (date(2026, 4, 6), date(2026, 4, 10))
    assert found[OTHER].modules == {LOADED}


# ── forward candidates ──────────────────────────────────────────────────────

# A week before the lock: the made-up plan's holdout, five sessions.
WEEK = tuple(date(2026, 6, day) for day in range(22, 27))
# The counted run's variants in the order it recorded them, a rival among them.
RECORDED = ("b-mid", "current-rule", "a-weak", "c-strong")
# The sessions of WEEK each variant wins: the more, the smaller its p.
HITS = {"a-weak": 3, "b-mid": 4, "c-strong": 5, "current-rule": 0}
COUNTED_ID = "20260702T140000000Z-0000000c"


def picking_plan(**changes: Any) -> Plan:
    """Three candidates and a rival, judged by `rate_above` over WEEK."""
    fields = {
        "holdout": plan_module.Window(WEEK[0], WEEK[-1]),
        "rule": "rate_above",
        "thresholds": {"min_rate": 0.5, "min_n": 5},
        "max_variants": 4,
        "forward_candidates": 2,
        "rivals": (("current-rule", 0),),
    }
    return a_plan(**{**fields, **changes})


def daily_file(hits: dict[str, int]) -> bytes:
    """One trade a session of WEEK for each variant: the first `hits` of them make
    1%, the rest lose 1%."""
    tables = []
    for variant, won in hits.items():
        returns = [1.0] * won + [-1.0] * (len(WEEK) - won)
        rows = {
            "date": list(WEEK),
            "n_trades": [1] * len(WEEK),
            "sum_return_pct": returns,
            "n_wins": [int(value > 0) for value in returns],
        }
        added = ledger._daily_table(variant, rows, (None, None))
        assert added is not None
        tables.append(added[0])
    return ledger._daily_parquet(tables)


def seed_confirmatory(
    fake: FakeS3,
    run_id: str = COUNTED_ID,
    *,
    at: datetime = STARTED,
    finished_at: datetime | None = None,
    hits: dict[str, int] = HITS,
    listed: bytes | None = None,
    status: str = "ok",
    variants: list[dict[str, Any]] | None = None,
) -> None:
    """A confirmatory run's three objects, its start stamped `at` and its finish
    `finished_at` (by default `at`). The finish lists the sha256 of `listed`, by
    default that of the daily file it holds, and `variants`, by default each of
    RECORDED with no params."""
    body = daily_file(hits)
    digest = hashlib.sha256(body if listed is None else listed).hexdigest()
    if variants is None:
        variants = [{"name": name, "params": {}} for name in RECORDED]
    finish = {
        **FINISH,
        "status": status,
        "variants": variants,
        "attachments": [
            {"name": constants.DAILY_NAME, "size": len(body), "sha256": digest}
        ],
    }
    fake.now = at
    for name, content in (
        ("start.json", json.dumps(START).encode("utf-8")),
        (f"files/{constants.DAILY_NAME}", body),
    ):
        fake.seed(records.run_key(STUDY, run_id, name), content)
    fake.now = finished_at or at
    key = records.run_key(STUDY, run_id, "finish.json")
    fake.seed(key, json.dumps(finish).encode("utf-8"))


def test_forward_candidates_reads_the_counted_runs_daily_file(ledger_store):
    fake = ledger_store.client
    other = {"a-weak": 5, "b-mid": 0, "c-strong": 0, "current-rule": 0}
    # An errored run before the counted one and a good one after it: either would
    # pick `a-weak` first.
    seed_confirmatory(
        fake,
        "20260702T130000000Z-0000000a",
        at=STARTED - timedelta(hours=1),
        hits=other,
        status="error",
    )
    seed_confirmatory(fake)
    seed_confirmatory(
        fake,
        "20260702T150000000Z-0000000b",
        at=STARTED + timedelta(hours=1),
        hits=other,
    )
    # It started before the counted run and finished after it.
    seed_confirmatory(
        fake,
        "20260702T135000000Z-0000000e",
        at=STARTED - timedelta(minutes=30),
        finished_at=STARTED + timedelta(hours=2),
        hits=other,
    )

    found = family.forward_candidates(ledger_store, locked(picking_plan()), LOCKED_AT)

    assert (found.run.run_id, found.run.mode) == (COUNTED_ID, "confirmatory")
    # By historical p, neither the recorded order nor the names', and no rival.
    assert found.names == ("c-strong", "b-mid")


def test_forward_candidates_takes_the_counted_run_it_is_given(ledger_store):
    fake = ledger_store.client
    seed_confirmatory(fake)
    seed_confirmatory(
        fake,
        "20260702T135000000Z-0000000e",
        at=STARTED + timedelta(hours=1),
        hits={"a-weak": 5, "b-mid": 0, "c-strong": 0, "current-rule": 0},
    )
    [keys] = [
        keys
        for keys in records.list_runs(ledger_store, study=STUDY).runs
        if keys.run_id.endswith("000e")
    ]
    given = facts_of(records.read_run(ledger_store, keys))
    before = len(fake.calls)

    found = family.forward_candidates(
        ledger_store, locked(picking_plan()), LOCKED_AT, counted=given
    )

    # Its own finish and daily file, with no listing and no other run's record.
    assert found.run == given
    assert found.names == ("a-weak", "b-mid")
    after = fake.calls[before:]
    assert "list_objects_v2" not in [operation for operation, _, _ in after]
    assert all(COUNTED_ID not in key for _, key, _ in after)


def recorded_as(params: dict[str, Any]) -> list[dict[str, Any]]:
    """RECORDED as a finish lists it, each with its `params` or none."""
    return [{"name": name, "params": params.get(name, {})} for name in RECORDED]


def test_forward_candidates_gives_the_recorded_params_of_candidates_and_rivals(
    ledger_store,
):
    params = {"c-strong": {"b": 2, "a": [1]}, "current-rule": {"k": 0}, "a-weak": {}}
    seed_confirmatory(ledger_store.client, variants=recorded_as(params))

    found = family.forward_candidates(ledger_store, locked(picking_plan()), LOCKED_AT)

    # The candidates in pick order, then the rivals; `a-weak` was not picked.
    assert list(found.params.items()) == [
        ("c-strong", {"a": [1], "b": 2}),
        ("b-mid", {}),
        ("current-rule", {"k": 0}),
    ]


@pytest.mark.parametrize(
    "variants, name",
    [
        pytest.param(
            [entry for entry in recorded_as({}) if entry["name"] != "current-rule"],
            "current-rule",
            id="a-rival-not-recorded",
        ),
        pytest.param(
            [*recorded_as({}), {"name": "current-rule", "params": {"k": 1}}],
            "current-rule",
            id="a-rival-recorded-twice-apart",
        ),
    ],
)
def test_forward_candidates_refuses_a_name_whose_params_cannot_be_read(
    ledger_store, variants, name
):
    # The daily file has every row, so the historical verdict itself computes.
    seed_confirmatory(ledger_store.client, variants=variants)

    refusal = (
        f"^variant '{name}' has no readable params in the counted confirmatory "
        "run's finish record$"
    )
    with pytest.raises(store.LedgerError, match=refusal):
        family.forward_candidates(ledger_store, locked(picking_plan()), LOCKED_AT)


def test_forward_candidates_never_reads_a_folder_with_no_start(ledger_store):
    fake = ledger_store.client
    seed_confirmatory(fake)
    # A finish and no start: a stray object, not a run.
    stray = records.run_key(STUDY, "20260702T120000000Z-0000000d", "finish.json")
    fake.seed(stray, json.dumps(FINISH).encode("utf-8"))

    found = family.forward_candidates(ledger_store, locked(picking_plan()), LOCKED_AT)

    assert found.run.run_id == COUNTED_ID
    read = [key for operation, key, _ in fake.calls if operation == "get_object"]
    assert records.run_key(STUDY, COUNTED_ID, "finish.json") in read  # reads show
    assert stray not in read


def test_forward_candidates_with_no_holdout_takes_every_recorded_candidate(
    ledger_store,
):
    seed_confirmatory(ledger_store.client)
    plan = picking_plan(holdout=None, forward_candidates=3)

    found = family.forward_candidates(ledger_store, locked(plan), LOCKED_AT)

    assert found.names == ("b-mid", "a-weak", "c-strong")  # as recorded, no rival


def test_forward_candidates_with_no_counted_run_raises(ledger_store):
    refusal = "^the plan has no counted confirmatory run$"
    given = (ledger_store, locked(picking_plan()), LOCKED_AT)
    with pytest.raises(store.LedgerError, match=refusal):
        family.forward_candidates(*given)

    seed_confirmatory(ledger_store.client, status="error")

    with pytest.raises(store.LedgerError, match=refusal):
        family.forward_candidates(*given)


@pytest.mark.parametrize(
    "changes",
    [
        pytest.param({}, id="holdout"),
        pytest.param({"holdout": None, "forward_candidates": 3}, id="no-holdout"),
    ],
)
def test_forward_candidates_refuses_a_daily_file_that_is_not_the_one_listed(
    ledger_store, changes
):
    seed_confirmatory(ledger_store.client, listed=b"another file")
    plan = locked(picking_plan(**changes))

    with pytest.raises(store.LedgerError, match="not the file its finish record lists"):
        family.forward_candidates(ledger_store, plan, LOCKED_AT)


def test_forward_candidates_lets_an_r2_outage_through(ledger_store):
    fake = ledger_store.client
    seed_confirmatory(fake)
    fake.fail_next(
        "get_object",
        client_error(500, "InternalError", "GetObject"),
        key=records.run_key(STUDY, COUNTED_ID, "finish.json"),
    )

    # Not "no counted run": an outage says nothing about the runs.
    with pytest.raises(store.LedgerUnavailable, match="InternalError"):
        family.forward_candidates(ledger_store, locked(picking_plan()), LOCKED_AT)
