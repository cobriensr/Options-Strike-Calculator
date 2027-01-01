"""Forward runs: `research_run(..., plan=<id>, forward=True)`, start and finish.

The stand-in checkout, the made-up plan and the signer are the confirmatory
tests'. Each forward test first makes the plan's counted confirmatory run with
the real `research_run`, then sets the ledger's clock and the store's to one
made-up moment. The fill check is replaced in every test, and the ones that run
the real one replace its connection, so nothing reaches R2, git or a database.
"""

from __future__ import annotations

import io
import json
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from typing import Any

import pandas as pd
import psycopg2
import pyarrow.parquet as pq
import pytest
import test_research_ledger_confirmatory as confirmatory
from ledger_fakes import FakeS3, client_error, runs
from test_research_ledger_confirmatory import (
    FINISH_FIELDS,
    HOLDOUT,
    MOVED,
    PARAMS,
    PLAN_ID,
    PLAN_KEY,
    RIVAL,
    SESSIONS,
    START_FIELDS,
    STUDY,
    TUNE,
    UNPINNED,
    Checkout,
    confirm,
    from_the_finish,
    plan_text,
    record_days,
    refused,
    windows,
)
from test_research_ledger_fills import FakeConnection, replace_connect

from research_ledger import (
    constants,
    current_mode,
    family,
    fills,
    ledger,
    records,
    report,
    research_run,
    signing,
    store,
)
from research_ledger import plan as plan_module
from research_ledger.store import LedgerError, LedgerUnavailable

# The confirmatory tests' fixtures, by assignment: one imported by name would be a
# redefinition wherever a test takes it as a parameter. `isolated` is autouse.
checkout = confirmatory.checkout
fake = confirmatory.fake
isolated = confirmatory.isolated
locked = confirmatory.locked
signed = confirmatory.signed

# Monday 10:00 New York, after the open: the first eligible session is 01-12.
LOCKED_AT = datetime(2027, 1, 11, 15, 0, tzinfo=UTC)
# Wednesday 16:30 New York, after the close.
NOW = datetime(2027, 2, 10, 21, 30, tzinfo=UTC)
END = date(2027, 2, 10)
# The NYSE sessions 01-12 to 02-10; 01-18 is a holiday.
ELIGIBLE = [date(2027, 1, day) for day in (12, 13, 14, 15, 19, 20, 21, 22)]
ELIGIBLE += [date(2027, 1, day) for day in (25, 26, 27, 28, 29)]
ELIGIBLE += [date(2027, 2, day) for day in (1, 2, 3, 4, 5, 8, 9, 10)]
# The counted run records the rival, then these two. With five holdout sessions
# both are below the rule's minimum n, so the tie goes by name and `a` is picked.
RECORDED = (RIVAL, "b", "a")
CANDIDATE, UNPICKED = "a", "b"
FILL_CHECK = "lottery-eod-settled"  # the default plan's
REAL_PENDING = fills.pending_sessions  # every test replaces it


@dataclass
class FillStub:
    """What `fills.pending_sessions` is replaced with: it records each call.
    `pending` and `error` are its answer at a run's finish, `at_start` and
    `start_error` at its start, before the run is open."""

    pending: tuple[date, ...] = ()
    error: BaseException | None = None
    at_start: tuple[date, ...] = ()
    start_error: BaseException | None = None
    calls: list[tuple[str, tuple[date, ...]]] = field(default_factory=list)

    def __call__(self, fill_check: str, sessions: Sequence[date]) -> frozenset[date]:
        self.calls.append((fill_check, tuple(sessions)))
        opening = current_mode() is None
        error = self.start_error if opening else self.error
        if error is not None:
            raise error
        return frozenset(self.at_start if opening else self.pending)


@pytest.fixture(autouse=True)
def fill_stub(monkeypatch: pytest.MonkeyPatch) -> FillStub:
    stub = FillStub()
    monkeypatch.setattr("research_ledger.fills.pending_sessions", stub)
    return stub


def lock_plan(
    checkout: Checkout, text: str | None = None, *, at: datetime = LOCKED_AT
) -> str:
    """Lock the plan with the store's clock at `at`, the plan's lock time."""
    checkout.fake.now = at
    return checkout.lock(text)


def run_confirmatory(**changes: Any) -> str:
    """The plan's counted confirmatory run; its run id."""
    with confirm(**changes) as run:
        record_days(run, *RECORDED)
    return run.run_id


def set_clock(
    monkeypatch: pytest.MonkeyPatch, fake: FakeS3, moment: datetime = NOW
) -> None:
    """The ledger's clock and the store's."""
    monkeypatch.setattr(ledger, "_now", lambda: moment)
    fake.now = moment


def forward_run(**changes: Any):
    """A forward run that matches the default plan, unless `changes` say not."""
    return confirm(**{"forward": True, "declared_window": (TUNE[0], END), **changes})


def refused_forward(fake: FakeS3, match: str, **changes: Any) -> str:
    """`refused` for a forward run, which also put nothing, canaries included."""
    before = len(fake.calls)
    arguments = {"forward": True, "declared_window": (TUNE[0], END), **changes}

    message = refused(fake, match, **arguments)

    assert message.startswith("forward run refused: ")
    assert [name for name, _, _ in fake.calls[before:] if name == "put_object"] == []
    return message


def the_forward_records(fake: FakeS3) -> tuple[dict[str, Any], dict[str, Any]]:
    start, finish = runs(fake, STUDY)[-1]
    assert start["mode"] == "forward" and finish is not None
    return start, finish


def eligible_of(run: Any) -> tuple[date, ...]:
    """The eligible sessions the start computed, which the finish will judge."""
    return run._confirmation.forward.eligible


@pytest.fixture
def planned(locked: Checkout) -> Checkout:
    """The default plan, locked at LOCKED_AT, with no run yet."""
    lock_plan(locked)
    return locked


@pytest.fixture
def counted(planned: Checkout, monkeypatch: pytest.MonkeyPatch) -> str:
    """The id of the planned study's counted confirmatory run; the clock is NOW."""
    run_id = run_confirmatory()
    set_clock(monkeypatch, planned.fake)
    return run_id


# ── who may start one ───────────────────────────────────────────────────────


def test_forward_without_a_plan_is_refused(planned, monkeypatch):
    def read() -> dict[str, str]:
        raise AssertionError("the environment was read")

    monkeypatch.setattr("research_ledger.redact.secret_values", read)
    before = len(planned.fake.calls)

    with pytest.raises(LedgerError, match="forward=True needs plan="):
        with research_run(
            STUDY, params={}, declared_window=(None, None), seed=None, forward=True
        ):
            raise AssertionError("the body ran")

    assert len(planned.fake.calls) == before


def test_a_nightly_child_refuses_forward(planned, monkeypatch):
    monkeypatch.setenv(constants.PARENT_RUN_ENV, "20270111T150000000Z-1a2b3c4d")
    before = len(planned.fake.calls)

    refused(planned.fake, "nightly child", forward=True)

    assert len(planned.fake.calls) == before


# ── the start record ────────────────────────────────────────────────────────


def test_forward_start_records_the_lock_time_candidates_and_counted_run(
    planned, monkeypatch
):
    plan_sha256 = lock_plan(planned)
    counted_id = run_confirmatory()
    set_clock(monkeypatch, planned.fake)

    with forward_run() as run:
        assert current_mode() == "forward"
        record_days(run, RIVAL, CANDIDATE, days=ELIGIBLE)
        assert eligible_of(run) == tuple(ELIGIBLE)

    start, finish = the_forward_records(planned.fake)
    assert set(start) == START_FIELDS | {"plan_id", "plan_sha256", "forward"}
    assert (start["plan_id"], start["plan_sha256"]) == (PLAN_ID, plan_sha256)
    assert start["forward"] == {
        "locked_at_utc": "2027-01-11T15:00:00.000Z",
        "counted_run_id": counted_id,
        "candidates": [CANDIDATE],
        "pending_at_start": [],
    }
    assert start["declared_window"] == {"start": "2026-10-01", "end": "2027-02-10"}
    assert start["lock_verified"] is True
    # One clock: the run id's moment and both records' times.
    assert run.run_id.startswith("20270210T213000000Z-")
    assert start["client_time_utc"] == "2027-02-10T21:30:00.000Z"
    assert finish["client_time_utc"] == "2027-02-10T21:30:00.000Z"
    assert finish["code_check"] == "passed"


def test_a_forward_start_is_accountable_to_its_plan(counted, planned, ledger_store):
    with forward_run():
        pass

    stored = json.loads(planned.fake.objects[PLAN_KEY].body)
    plan = plan_module.parse_plan_object(stored, study=STUDY, plan_id=PLAN_ID)
    facts = {}
    for keys in records.list_runs(ledger_store, study=STUDY).runs:
        view = records.read_run(ledger_store, keys)
        facts[view.run_id] = family.run_facts(view, now=NOW)
    [forward] = [one for one in facts.values() if one.run_id != counted]

    # What the report asks of it (`family`), from the record alone.
    why = family.unaccountable_reasons(
        forward,
        STUDY,
        PLAN_ID,
        plan,
        LOCKED_AT,
        mode="forward",
        after=facts[counted].finished,
    )
    assert why == []


@pytest.mark.parametrize(
    ("at", "first"),
    [
        pytest.param(
            datetime(2027, 1, 11, 14, 0, tzinfo=UTC), date(2027, 1, 11), id="pre-open"
        ),
        pytest.param(LOCKED_AT, date(2027, 1, 12), id="after-open"),
    ],
)
def test_the_eligible_sessions_open_after_the_lock(locked, monkeypatch, at, first):
    lock_plan(locked, at=at)
    run_confirmatory()
    set_clock(monkeypatch, locked.fake)

    with forward_run() as run:
        assert eligible_of(run)[0] == first


# ── the window ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "start",
    [date(2027, 1, 11), date(2026, 10, 2), None],
    ids=["lock-day", "late", "none"],
)
def test_forward_window_must_start_at_the_tune_start(counted, planned, start):
    refused_forward(
        planned.fake,
        "declared_window must start at 2026-10-01",
        declared_window=(start, END),
    )


def test_a_row_before_the_lock_is_recorded_but_is_no_eligible_session(counted, planned):
    # History a study reads for its features: after the tune start, before the lock.
    before_lock = date(2026, 11, 2)
    one_session = (TUNE[0], ELIGIBLE[0])  # so the rows cover every eligible session

    with forward_run(declared_window=one_session) as run:
        run.observe_dates([before_lock, ELIGIBLE[0]])
        record_days(run, RIVAL, CANDIDATE, days=[before_lock, ELIGIBLE[0]])
        eligible = eligible_of(run)

    finish = the_forward_records(planned.fake)[1]
    assert finish["status"] != "error"
    assert finish["observed_window"] == {"start": "2026-11-02", "end": "2027-01-12"}
    key = records.run_key(STUDY, run.run_id, f"files/{constants.DAILY_NAME}")
    stored = pq.read_table(io.BytesIO(planned.fake.objects[key].body))
    assert before_lock in stored.column("date").to_pylist()
    assert before_lock not in eligible
    assert HOLDOUT[1] not in eligible and LOCKED_AT.date() not in eligible
    assert eligible == (ELIGIBLE[0],)
    # Two rows each of one trade, and only the one after the lock is in a set.
    assert finish["forward"]["eligible_through"] == "2027-01-12"
    assert finish["forward"]["candidates"] == [
        block(CANDIDATE, "growing", 1, 1, "2027-01-12")
    ]


# 16:00 New York is 21:00 UTC in winter, and 20:00 UTC from 2027-03-14.
@pytest.mark.parametrize(
    ("now", "end"),
    [
        pytest.param((2027, 2, 10, 20, 59), (2027, 2, 10), id="15:59"),
        pytest.param((2027, 2, 10, 21, 0), (2027, 2, 10), id="16:00"),
        pytest.param((2027, 3, 15, 19, 59), (2027, 3, 15), id="15:59-summer-time"),
        pytest.param((2027, 2, 13, 20, 59), (2027, 2, 13), id="a-saturday-at-15:59"),
        pytest.param((2027, 2, 10, 21, 30), (2027, 2, 11), id="tomorrow"),
    ],
)
def test_forward_window_refuses_an_end_whose_close_has_not_passed(
    counted, planned, monkeypatch, now, end
):
    set_clock(monkeypatch, planned.fake, datetime(*now, tzinfo=UTC))

    refused_forward(
        planned.fake,
        "whose 16:00 New York close has not passed",
        declared_window=(TUNE[0], date(*end)),
    )


@pytest.mark.parametrize(
    ("now", "end", "last"),
    [
        pytest.param((2027, 2, 10, 20, 59), (2027, 2, 9), 9, id="the-session-before"),
        pytest.param((2027, 2, 10, 21, 0, 1), (2027, 2, 10), 10, id="just-closed"),
        pytest.param((2027, 2, 14, 17, 0), (2027, 2, 12), 12, id="friday-on-sunday"),
        # A day with no session: its own 16:00 has passed, and Fri 02-12 is last.
        pytest.param((2027, 2, 13, 21, 0, 1), (2027, 2, 13), 12, id="a-saturday"),
        pytest.param((2027, 2, 15, 21, 0, 1), (2027, 2, 15), 12, id="a-holiday"),
    ],
)
def test_forward_window_takes_an_end_whose_close_has_passed(
    counted, planned, monkeypatch, now, end, last
):
    set_clock(monkeypatch, planned.fake, datetime(*now, tzinfo=UTC))
    declared = (TUNE[0], date(*end))

    with forward_run(declared_window=declared) as run:
        assert eligible_of(run)[-1] == date(2027, 2, last)


def test_forward_window_takes_an_end_on_a_closed_summer_session(
    counted, planned, monkeypatch
):
    set_clock(monkeypatch, planned.fake, datetime(2027, 3, 15, 20, 30, tzinfo=UTC))

    with forward_run(declared_window=(TUNE[0], date(2027, 3, 15))) as run:
        assert eligible_of(run)[-1] == date(2027, 3, 15)


@pytest.mark.parametrize(
    "end",
    [
        pytest.param(HOLDOUT[1], id="before-the-lock"),
        pytest.param(LOCKED_AT.date(), id="the-lock-day"),
    ],
)
def test_forward_window_may_end_before_the_first_eligible_session(
    counted, planned, end
):
    with forward_run(declared_window=(TUNE[0], end)) as run:
        assert eligible_of(run) == ()


def test_forward_refuses_an_end_past_the_holiday_table(counted, planned, monkeypatch):
    set_clock(monkeypatch, planned.fake, datetime(2029, 1, 3, 15, 0, tzinfo=UTC))

    refused_forward(
        planned.fake,
        "holiday table does not cover",
        declared_window=(TUNE[0], date(2029, 1, 2)),
    )


def test_a_clock_past_the_holiday_table_does_not_refuse_an_end_inside_it(
    counted, planned, monkeypatch
):
    set_clock(monkeypatch, planned.fake, datetime(2029, 1, 3, 15, 0, tzinfo=UTC))

    with forward_run() as run:
        assert eligible_of(run) == tuple(ELIGIBLE)


def test_forward_window_needs_an_end(counted, planned):
    refused_forward(
        planned.fake, "declared_window needs an end", declared_window=(TUNE[0], None)
    )


def test_forward_window_cannot_end_before_it_starts(counted, planned):
    # `_parse_window` refuses it for every run, before the mode is looked at.
    refused(
        planned.fake,
        "declared_window starts after it ends",
        forward=True,
        declared_window=(TUNE[0], date(2026, 9, 30)),
    )


def test_forward_accepts_a_tune_start_before_the_calendar(locked, monkeypatch):
    # The holiday table starts in 2025; the sessions after the lock are all it needs.
    tune = (date(2024, 10, 1), date(2024, 12, 31))
    lock_plan(locked, plan_text(windows=windows(tune)))
    run_confirmatory(declared_window=(tune[0], HOLDOUT[1]))
    set_clock(monkeypatch, locked.fake)

    with forward_run(declared_window=(tune[0], END)) as run:
        assert eligible_of(run) == tuple(ELIGIBLE)


# ── the other refusals ──────────────────────────────────────────────────────


def test_forward_refused_without_a_counted_confirmatory_run(planned, monkeypatch):
    set_clock(monkeypatch, planned.fake)

    refused_forward(planned.fake, "the plan has no counted confirmatory run")


def test_forward_refuses_a_fill_check_it_does_not_know(locked, monkeypatch):
    forward_terms = {
        "n_sessions": 40,
        "min_trades": 30,
        "fill_check": "lottery-fire-outcome-filled",
    }
    text = plan_text(windows={**windows(), "forward": forward_terms})
    lock_plan(locked, text)
    # The confirmatory run reads no fill check, so the plan has a counted run.
    run_confirmatory()
    set_clock(monkeypatch, locked.fake)

    refused_forward(locked.fake, "'lottery-fire-outcome-filled'")


def test_forward_refused_when_the_lock_check_fails(counted, planned):
    planned.fake.locked_prefixes = ()  # the canaries can be overwritten

    message = refused(
        planned.fake,
        "lock check failed",
        forward=True,
        declared_window=(TUNE[0], END),
    )

    assert message.startswith("forward run refused: ")


def another_head(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    checkout.head = MOVED


def a_dirty_tree(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    checkout.status = " M ml/src/confirm_demo/load.py\0"


def a_bad_signature(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    patches.setattr(signing, "verify", lambda *args: False)


def another_plan_file(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    checkout.write_plan_file(plan_text(question="Another question?"))


def a_foreign_module(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    patches.setattr(ledger, "_foreign_modules", lambda: ("lottery_scoring",))


def other_code(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    patches.setattr(ledger, "_locked_code_problem", lambda sha: "made-up reason")


def no_plan(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    del checkout.fake.objects[PLAN_KEY]


def no_signer(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    del checkout.fake.objects[constants.SIGNER_KEY]


def nothing(checkout: Checkout, patches: pytest.MonkeyPatch) -> None:
    pass


@pytest.mark.parametrize(
    ("broken", "changes", "match"),
    [
        pytest.param(no_plan, {}, "no locked plan", id="no-plan"),
        pytest.param(no_signer, {}, "no signer key", id="no-signer"),
        pytest.param(a_bad_signature, {}, "does not verify", id="signature"),
        pytest.param(another_plan_file, {}, "plan_sha256 differs", id="plan-file"),
        pytest.param(another_head, {}, "not the locked commit", id="head"),
        pytest.param(a_foreign_module, {}, "lottery_scoring", id="foreign"),
        pytest.param(a_dirty_tree, {}, "not clean", id="dirty"),
        pytest.param(other_code, {}, "made-up reason", id="code"),
        pytest.param(nothing, {"seed": 8}, "seeds are not the plan's", id="seeds"),
        pytest.param(
            nothing,
            {"params": {**PARAMS, **UNPINNED, "top_k": 6}},
            "'top_k' differs",
            id="params",
        ),
    ],
)
def test_forward_shares_the_confirmatory_checks(
    counted, planned, monkeypatch, broken, changes, match
):
    broken(planned, monkeypatch)
    before = len(planned.fake.calls)

    refused_forward(planned.fake, match, **changes)

    # No run is listed: the candidates are read from a plan only once it passed.
    assert "list_objects_v2" not in [name for name, _, _ in planned.fake.calls[before:]]


def test_an_r2_outage_while_reading_the_runs_is_not_a_refusal(counted, planned):
    planned.fake.fail_next(
        "get_object",
        client_error(500, "InternalError", "GetObject"),
        key=records.run_key(STUDY, counted, "finish.json"),
    )

    # The type says R2 failed; a refusal would say something about the runs.
    with pytest.raises(LedgerUnavailable, match="InternalError"):
        with forward_run():
            raise AssertionError("the body ran")


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        pytest.param({"seed": 8}, "the seeds are not the plan's", id="seeds"),
        pytest.param(
            {"declared_window": TUNE},
            "declared_window must be 2026-10-01 to 2027-01-08",
            id="window",
        ),
        pytest.param(
            {"params": {**PARAMS, **UNPINNED, "top_k": 6}},
            "the param 'top_k' differs from the plan's",
            id="params",
        ),
    ],
)
def test_confirmatory_refusals_keep_their_text(planned, changes, message):
    said = refused(planned.fake, "refused", **changes)

    assert said == f"confirmatory run refused: {message}"


def test_the_confirmatory_lock_check_refusal_keeps_its_text(planned):
    planned.fake.locked_prefixes = ()

    said = refused(planned.fake, "refused")

    assert said == (
        "confirmatory run refused: the lock check failed: ledger objects can be "
        "overwritten (run verify-lock)"
    )


# ── variants ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("name", [UNPICKED, "new-rule"])
def test_forward_refuses_a_variant_outside_the_candidates_and_rivals(
    counted, planned, name
):
    with forward_run() as run:
        run.variant(RIVAL)
        run.variant(CANDIDATE)
        with pytest.raises(LedgerError) as caught:
            run.variant(name)

    assert str(caught.value) == (
        f"variant '{name}' is not a forward candidate or rival of the plan"
    )
    finish = the_forward_records(planned.fake)[1]
    assert finish["status"] == "error"  # caught, and still marked
    assert [entry["name"] for entry in finish["variants"]] == [RIVAL, CANDIDATE]


# ── variants: the counted run's params ──────────────────────────────────────

# A second rival, later in the plan and earlier in the alphabet than RIVAL.
OTHER_RIVAL = "always-flat"
# What the counted run records with each variant.
COUNTED_PARAMS: dict[str, dict[str, Any]] = {
    RIVAL: {"stop": 2},
    OTHER_RIVAL: {},
    "b": {"k": 1},
    "a": {"k": 2, "grid": [1, 2]},
}


@pytest.fixture
def with_params(locked: Checkout, monkeypatch: pytest.MonkeyPatch) -> Checkout:
    """A plan of two rivals and two candidates, its counted run with COUNTED_PARAMS;
    the clock is NOW."""
    rivals = [{"variant": name, "tuning_budget": 0} for name in (RIVAL, OTHER_RIVAL)]
    lock_plan(
        locked,
        short_plan(
            forward_candidates=2,
            rivals=rivals,
            variants={"space": {"k": [1]}, "max_variants": 4},
        ),
    )
    with confirm() as run:
        for name in (OTHER_RIVAL, "b", RIVAL, "a"):
            run.variant(name, params=COUNTED_PARAMS[name])
            run.add_daily(name, rows_for(SESSIONS))
    set_clock(monkeypatch, locked.fake)
    return locked


def test_forward_variants_gives_each_candidate_and_rival_its_counted_params(
    with_params,
):
    # Candidates in pick order (a tie, so by name), then rivals in plan order.
    wanted = [(name, COUNTED_PARAMS[name]) for name in ("a", "b", RIVAL, OTHER_RIVAL)]

    with forward_run() as run:
        given = run.forward_variants
        assert given is not None
        assert list(given.items()) == wanted
        # A study that edits what it was given changes nothing the run holds.
        grid = given["a"]["grid"]
        assert isinstance(grid, list)
        grid.append(3)
        given["a"]["k"] = 99
        del given[RIVAL]
        again = run.forward_variants
        assert again is not None
        assert list(again.items()) == wanted
        for name, params in again.items():
            record(run, name, params=params)

    finish = finish_of(with_params)
    assert (finish["status"], finish["error"]) == ("ok", None)
    recorded = {entry["name"]: entry["params"] for entry in finish["variants"]}
    assert recorded == COUNTED_PARAMS


def test_forward_variants_is_none_outside_forward_mode(locked):
    lock_plan(locked)
    with confirm() as confirmed:
        assert confirmed.forward_variants is None
        record_days(confirmed, *RECORDED)
    with research_run(
        STUDY, params={}, declared_window=(None, None), seed=None
    ) as exploratory:
        assert exploratory.forward_variants is None


@pytest.mark.parametrize(
    "name, params",
    [
        pytest.param("a", {"k": 999, "grid": [1, 2]}, id="another-value"),
        pytest.param("a", {"k": 2.0, "grid": [1, 2]}, id="a-float-for-a-whole-number"),
        pytest.param("a", {"k": 2, "grid": [2, 1]}, id="a-list-reordered"),
        pytest.param("a", None, id="no-params"),
        pytest.param(RIVAL, {"stop": 3}, id="a-rival"),
        pytest.param(OTHER_RIVAL, {"stop": 2}, id="params-where-there-were-none"),
    ],
)
def test_forward_refuses_params_other_than_the_counted_runs(with_params, name, params):
    first = "b"

    with forward_run() as run:
        record(run, first, params=COUNTED_PARAMS[first])
        with pytest.raises(LedgerError) as caught:
            run.variant(name, params=params)

    said = f"variant '{name}' has params other than the counted confirmatory run's"
    assert str(caught.value) == said
    finish = finish_of(with_params)
    # Caught, and still marked: the run never counts.
    assert (finish["status"], finish["error"]) == (
        "error",
        {"type": "LedgerError", "message": said},
    )
    assert [entry["name"] for entry in finish["variants"]] == [first]


def test_forward_takes_the_counted_params_whatever_their_key_order(with_params):
    # The record holds the keys sorted, so give them the other way round.
    with forward_run() as run:
        record(run, "a", params={"k": 2, "grid": (1, 2)})
        record(run, "b", params=COUNTED_PARAMS["b"])
        record(run, RIVAL, params=COUNTED_PARAMS[RIVAL])
        record(run, OTHER_RIVAL)

    assert finish_of(with_params)["status"] == "ok"


def unlist_the_rival(variants: list[dict[str, Any]]) -> None:
    variants[:] = [one for one in variants if one["name"] != RIVAL]


def break_the_candidates_params(variants: list[dict[str, Any]]) -> None:
    next(one for one in variants if one["name"] == CANDIDATE)["params"] = "k=1"


@pytest.mark.parametrize(
    "broken, match",
    [
        pytest.param(
            unlist_the_rival,
            f"variant '{RIVAL}' has no readable params",
            id="a-rival-not-listed",
        ),
        pytest.param(
            break_the_candidates_params,
            "the variants of its finish record cannot be read",
            id="params-that-are-no-mapping",
        ),
    ],
)
def test_forward_refused_when_the_counted_run_gives_a_name_no_params(
    counted, planned, broken, match
):
    key = records.run_key(STUDY, counted, "finish.json")
    finish = json.loads(planned.fake.objects[key].body)
    broken(finish["variants"])
    planned.fake.seed(key, ledger._canonical_json(finish))

    refused_forward(planned.fake, match)


# ── the finish ──────────────────────────────────────────────────────────────


def short_plan(n_sessions: int = 3, min_trades: int = 3, **changes: Any) -> str:
    """The default plan with forward floors small enough for a few sessions: by
    default a set takes three sessions with trades, and starves after six. A seeded
    plan is never held to the policy's floors."""
    terms = {
        "n_sessions": n_sessions,
        "min_trades": min_trades,
        "fill_check": FILL_CHECK,
    }
    return plan_text(windows={**windows(), "forward": terms}, **changes)


@pytest.fixture
def short(locked: Checkout, monkeypatch: pytest.MonkeyPatch) -> Checkout:
    """`short_plan` locked, with its counted run; the clock is NOW."""
    lock_plan(locked, short_plan())
    run_confirmatory()
    set_clock(monkeypatch, locked.fake)
    return locked


def rows_for(
    days: Sequence[date], trades: dict[date, int] | None = None
) -> dict[str, list[Any]]:
    """Daily rows for `days`: each day's count is `trades`' (0 where it has none),
    or 1 when `trades` is not given."""
    counts = [1 if trades is None else trades.get(day, 0) for day in days]
    return {
        "date": list(days),
        "n_trades": counts,
        "sum_return_pct": [1.5 if count else 0.0 for count in counts],
        "n_wins": [min(count, 1) for count in counts],
    }


def record(
    run: Any,
    name: str,
    trades: dict[date, int] | None = None,
    days: Sequence[date] = ELIGIBLE,
    params: dict[str, Any] | None = None,
) -> None:
    run.variant(name, params=params)
    run.add_daily(name, rows_for(days, trades))


def record_both(run: Any, trades: dict[date, int] | None = None) -> None:
    """The rival, trading every eligible session, and the candidate."""
    record(run, RIVAL)
    record(run, CANDIDATE, trades)


def block(
    name: str, state: str, with_trades: int, trades: int, last: str | None
) -> dict[str, Any]:
    """One entry of the finish record's `forward.candidates`."""
    return {
        "name": name,
        "state": state,
        "with_trades": with_trades,
        "trades": trades,
        "last_session": last,
    }


def finish_of(checkout: Checkout) -> dict[str, Any]:
    return the_forward_records(checkout.fake)[1]


def daily_key(run: Any) -> str:
    return records.run_key(STUDY, run.run_id, f"files/{constants.DAILY_NAME}")


def test_forward_run_with_complete_sets_and_settled_fills_ends_ok(short, fill_stub):
    with forward_run() as run:
        record_both(run, {ELIGIBLE[0]: 2, ELIGIBLE[2]: 1, ELIGIBLE[3]: 4})

    finish = finish_of(short)
    assert (finish["status"], finish["error"]) == ("ok", None)
    assert finish["code_check"] == "passed"
    assert set(finish) == FINISH_FIELDS | {"code_check", "forward"}
    assert finish["forward"] == {
        "eligible_through": "2027-02-10",
        "fill_check": FILL_CHECK,
        "candidates": [block(CANDIDATE, "complete", 3, 7, "2027-01-15")],
        "pending": [],
        "stuck": [],
        "fill_error": None,
    }
    # At the start and at the finish, over every eligible session, not only the
    # set's.
    assert fill_stub.calls == [(FILL_CHECK, tuple(ELIGIBLE))] * 2
    assert the_forward_records(short.fake)[0]["forward"]["pending_at_start"] == []
    assert daily_key(run) in short.fake.objects


def test_a_growing_set_ends_incomplete_and_needs_no_note(counted, planned):
    # 21 sessions with trades, of the 40 the default plan asks for.
    with forward_run() as run:
        record_both(run)

    finish = finish_of(planned)
    assert (finish["status"], finish["error"]) == ("incomplete", None)
    assert finish["forward"]["candidates"] == [
        block(CANDIDATE, "growing", 21, 21, "2027-02-10")
    ]
    written = report.study_report(store.open_store(), STUDY, now=NOW)
    assert written.problems == 0
    lines = written.text.split("\n")
    assert "- status: incomplete" in lines
    assert (
        "- Runs that need a note: 0 (error, interrupted or abandoned, and no note)"
        in lines
    )


def test_the_report_judges_a_forward_run_as_the_ledger_wrote_it(short):
    with forward_run() as run:
        record_both(run, {ELIGIBLE[0]: 2, ELIGIBLE[2]: 1, ELIGIBLE[3]: 4})

    written = report.study_report(store.open_store(), STUDY, now=NOW)

    assert written.problems == 0
    lines = written.text.split("\n")
    # The run's own block, as the ledger wrote it.
    assert "  - candidate a: complete, 3 sessions with trades, 7 trades" in lines
    # The same set, recomputed from the lock time, the calendar and the daily file.
    assert (
        f"- forward verdict from run `{run.run_id}`, eligible sessions through "
        "2027-02-10" in lines
    )
    assert (
        "- candidate a: fail, set 2027-01-12 to 2027-01-15 (4 sessions, 3 with "
        "trades), n = 4, enough n: no, p = 1.0" in lines
    )


def test_a_pending_session_inside_the_set_ends_incomplete(short, fill_stub):
    fill_stub.pending = (ELIGIBLE[2],)  # the set's last session

    with forward_run() as run:
        record_both(run)

    start, finish = the_forward_records(short.fake)
    assert start["forward"]["pending_at_start"] == []
    assert (finish["status"], finish["error"]) == ("incomplete", None)
    assert finish["forward"]["candidates"][0]["state"] == "complete"
    assert finish["forward"]["pending"] == ["2027-01-14"]


def test_a_session_pending_at_the_start_stays_pending_though_settled_later(
    short, fill_stub, capsys
):
    # Its fires are provisional when the study reads them, and a tape pass settles
    # them before the run ends. 18 sessions closed after it, yet it is not stuck:
    # the next run will use it.
    fill_stub.at_start = (ELIGIBLE[2],)

    with forward_run() as run:
        record_both(run)

    start, finish = the_forward_records(short.fake)
    assert start["forward"]["pending_at_start"] == ["2027-01-14"]
    assert (finish["status"], finish["error"]) == ("incomplete", None)
    assert finish["forward"]["pending"] == ["2027-01-14"]
    assert finish["forward"]["fill_error"] is None
    assert finish["forward"]["stuck"] == []
    assert "stuck" not in capsys.readouterr().err


def test_the_finish_lists_both_answers_as_pending_and_only_its_own_as_stuck(
    short, fill_stub, capsys
):
    # 20, 10 and 9 sessions closed after these. 01-27 was pending at the start
    # alone, so it has settled; 01-28 is pending now and is not stuck yet.
    fill_stub.at_start = (ELIGIBLE[10], ELIGIBLE[0])
    fill_stub.pending = (ELIGIBLE[0], ELIGIBLE[11])

    with forward_run() as run:
        record_both(run)

    start, finish = the_forward_records(short.fake)
    assert start["forward"]["pending_at_start"] == ["2027-01-12", "2027-01-27"]
    assert finish["forward"]["pending"] == ["2027-01-12", "2027-01-27", "2027-01-28"]
    assert finish["forward"]["stuck"] == ["2027-01-12"]
    err = capsys.readouterr().err
    assert "2027-01-12 has fires not settled" in err
    assert "2027-01-27 has fires not settled" not in err


def test_a_session_pending_at_the_start_is_listed_when_the_finish_check_fails(
    short, fill_stub
):
    fill_stub.at_start = (ELIGIBLE[0],)
    fill_stub.error = fills.FillsUnavailable("made up")

    with forward_run() as run:
        record_both(run)

    finish = finish_of(short)
    assert (finish["status"], finish["forward"]["fill_error"]) == (
        "incomplete",
        "FillsUnavailable",
    )
    assert finish["forward"]["pending"] == ["2027-01-12"]
    # The finish got no answer, so nothing is known to be pending still.
    assert finish["forward"]["stuck"] == []


# ── the start: the fill check ───────────────────────────────────────────────


# The two shapes of a `FillsUnavailable` text, and how a message quotes each: one
# in the check's own words, one that already opens with what the message says.
OUTAGES = [
    pytest.param(
        fills.FillsUnavailable("DATABASE_URL is not set"),
        "'DATABASE_URL is not set'",
        id="own-words",
    ),
    pytest.param(
        fills._unavailable(psycopg2.OperationalError("made-up")),
        "'OperationalError'",
        id="already-says-it",
    ),
]


@pytest.mark.parametrize(("outage", "quoted"), OUTAGES)
def test_a_fill_check_outage_at_the_start_refuses_the_run(
    counted, planned, fill_stub, outage, quoted
):
    fill_stub.start_error = outage

    message = refused_forward(planned.fake, "the fill check could not run")

    assert message == f"forward run refused: the fill check could not run: {quoted}"
    assert len(fill_stub.calls) == 1


def test_a_refusal_at_the_start_does_not_quote_a_secret(
    counted, planned, fill_stub, monkeypatch
):
    monkeypatch.setattr(
        "research_ledger.redact.secret_values",
        lambda: {"made-up-secret-value": "MADE_UP_TOKEN"},
    )
    fill_stub.start_error = fills.FillsUnavailable("lost made-up-secret-value")

    message = refused_forward(planned.fake, "the fill check could not run")

    assert message.endswith("<text holding the value of MADE_UP_TOKEN>")
    assert "made-up-secret-value" not in message


@pytest.mark.parametrize(
    "raised",
    [
        pytest.param(RuntimeError("made-up words"), id="any-error"),
        pytest.param(
            psycopg2.ProgrammingError("made-up: no such column"), id="a-broken-query"
        ),
    ],
)
def test_another_fill_check_error_at_the_start_refuses_with_its_type(
    counted, planned, fill_stub, raised
):
    fill_stub.start_error = raised

    with pytest.raises(LedgerError) as caught:
        with forward_run():
            raise AssertionError("the body ran")

    # The type alone, and no chain that a traceback would print with the text.
    assert str(caught.value) == (
        f"forward run refused: the fill check could not run: {type(raised).__name__}"
    )
    assert caught.value.__cause__ is None and caught.value.__suppress_context__
    assert current_mode() is None
    assert runs(planned.fake, STUDY)[-1][0]["mode"] == "confirmatory"


def test_a_pending_session_after_every_set_ended_changes_nothing(short, fill_stub):
    fill_stub.pending = (ELIGIBLE[-1], ELIGIBLE[3])  # the set ends at ELIGIBLE[2]

    with forward_run() as run:
        record_both(run)

    finish = finish_of(short)
    assert (finish["status"], finish["error"]) == ("ok", None)
    assert finish["forward"]["pending"] == ["2027-01-15", "2027-02-10"]


# `a` completes at its third session and `b` at its sixth.
@pytest.mark.parametrize(
    ("pending", "status"),
    [
        pytest.param(4, "incomplete", id="past-a-inside-b"),
        pytest.param(5, "incomplete", id="b-last"),
        pytest.param(6, "ok", id="past-both"),
    ],
)
def test_a_pending_session_counts_up_to_the_furthest_set_end(
    locked, monkeypatch, fill_stub, pending, status
):
    lock_plan(locked, short_plan(forward_candidates=2))
    run_confirmatory()
    set_clock(monkeypatch, locked.fake)
    fill_stub.pending = (ELIGIBLE[pending],)

    with forward_run() as run:
        record_both(run)
        record(run, "b", {ELIGIBLE[0]: 1, ELIGIBLE[3]: 1, ELIGIBLE[5]: 1})

    finish = finish_of(locked)
    assert finish["status"] == status
    assert finish["forward"]["candidates"] == [
        block(CANDIDATE, "complete", 3, 3, "2027-01-14"),
        block("b", "complete", 3, 3, "2027-01-20"),
    ]


def test_a_starved_set_with_settled_fills_ends_ok(short):
    with forward_run() as run:
        record_both(run, {ELIGIBLE[0]: 1})  # one session with trades in the six

    finish = finish_of(short)
    assert (finish["status"], finish["error"]) == ("ok", None)
    assert finish["forward"]["candidates"] == [
        block(CANDIDATE, "starved", 1, 1, "2027-01-20")
    ]


@pytest.mark.parametrize(
    ("pending", "status"),
    [
        pytest.param(5, "incomplete", id="its-last"),
        pytest.param(6, "ok", id="past-it"),
    ],
)
def test_a_pending_session_counts_for_a_starved_set_too(
    short, fill_stub, pending, status
):
    fill_stub.pending = (ELIGIBLE[pending],)

    with forward_run() as run:
        record_both(run, {ELIGIBLE[0]: 1})

    assert finish_of(short)["status"] == status


def test_a_set_takes_each_floor_from_the_plan(locked, monkeypatch):
    lock_plan(locked, short_plan(n_sessions=2, min_trades=5))
    run_confirmatory()
    set_clock(monkeypatch, locked.fake)

    with forward_run() as run:
        record_both(run, dict.fromkeys(ELIGIBLE, 2))

    # Two sessions with trades are there at once, five trades only at the third.
    assert finish_of(locked)["forward"]["candidates"] == [
        block(CANDIDATE, "complete", 3, 6, "2027-01-14")
    ]


def test_eligible_through_is_the_last_session_not_the_declared_end(short):
    saturday = date(2027, 1, 30)
    days = [day for day in ELIGIBLE if day < saturday]

    with forward_run(declared_window=(TUNE[0], saturday)) as run:
        record(run, RIVAL, days=days)
        record(run, CANDIDATE, days=days)

    assert finish_of(short)["forward"]["eligible_through"] == "2027-01-29"


def test_a_set_is_read_by_date_whatever_order_the_rows_came_in(short):
    trades = {ELIGIBLE[0]: 1, ELIGIBLE[4]: 1, ELIGIBLE[5]: 1}
    later, sooner = ELIGIBLE[:4:-1], ELIGIBLE[4::-1]  # each newest first
    frame = pd.DataFrame(rows_for(later, trades)).astype({"n_trades": "int32"})

    with forward_run() as run:
        record(run, RIVAL)
        run.variant(CANDIDATE)
        run.add_daily(CANDIDATE, frame)
        run.add_daily(CANDIDATE, rows_for(sooner, trades))

    finish = finish_of(short)
    assert finish["status"] == "ok"
    assert finish["forward"]["candidates"] == [
        block(CANDIDATE, "complete", 3, 3, "2027-01-20")
    ]


# ── the finish: the fill check ──────────────────────────────────────────────


@pytest.mark.parametrize(("outage", "quoted"), OUTAGES)
def test_a_fill_check_outage_ends_incomplete_with_its_type(
    short, fill_stub, capsys, outage, quoted
):
    fill_stub.error = outage

    with forward_run() as run:
        record_both(run)

    finish = finish_of(short)
    assert (finish["status"], finish["error"]) == ("incomplete", None)
    assert finish["forward"]["fill_error"] == "FillsUnavailable"
    assert (finish["forward"]["pending"], finish["forward"]["stuck"]) == ([], [])
    assert daily_key(run) in short.fake.objects
    # The record holds the type alone, so the reason is printed.
    err = capsys.readouterr().err
    assert [line for line in err.splitlines() if "fill check" in line] == [
        f"research-ledger: the fill check is unavailable: {quoted}"
    ]


def test_an_outage_reason_that_holds_a_secret_is_not_printed(
    short, fill_stub, monkeypatch, capsys
):
    fill_stub.error = fills.FillsUnavailable("lost made-up-secret-value")

    with forward_run() as run:
        record_both(run)
        monkeypatch.setattr(
            "research_ledger.redact.secret_values",
            lambda: {"made-up-secret-value": "MADE_UP_TOKEN"},
        )

    err = capsys.readouterr().err
    assert "<text holding the value of MADE_UP_TOKEN>" in err
    assert "made-up-secret-value" not in err


def test_any_other_fill_check_error_ends_error_not_abandoned(short, fill_stub):
    fill_stub.error = RuntimeError("made-up words")

    with forward_run() as run:
        record_both(run)

    finish = finish_of(short)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "RuntimeError",
        "message": "the fill check could not run: RuntimeError",
    }
    assert finish["forward"]["fill_error"] == "RuntimeError"
    assert daily_key(run) in short.fake.objects


@pytest.mark.parametrize(
    ("raised", "status", "fill_error"),
    [
        pytest.param(
            psycopg2.ProgrammingError("made-up: no such column"),
            "error",
            "ProgrammingError",
            id="a-renamed-column",
        ),
        pytest.param(
            psycopg2.OperationalError("made-up: connection lost"),
            "incomplete",
            "FillsUnavailable",
            id="a-lost-connection",
        ),
    ],
)
def test_the_real_fill_check_tells_an_outage_from_a_broken_query(
    short, monkeypatch, raised, status, fill_error
):
    connection = FakeConnection(fails_with=raised)

    with forward_run() as run:
        monkeypatch.setattr(fills, "pending_sessions", REAL_PENDING)  # the finish's
        replace_connect(monkeypatch, connection)
        record_both(run)

    finish = finish_of(short)
    assert finish["status"] == status
    assert finish["forward"]["fill_error"] == fill_error
    assert "made-up" not in json.dumps(finish)  # a driver's text is never kept
    assert len(connection.executed) == 1 and connection.closes == 1
    if status == "error":
        assert finish["error"]["type"] == "ProgrammingError"


def test_an_interrupted_fill_check_writes_the_record_then_raises(short, fill_stub):
    fill_stub.error = KeyboardInterrupt()

    with pytest.raises(KeyboardInterrupt):
        with forward_run() as run:
            record_both(run)

    finish = finish_of(short)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "KeyboardInterrupt"
    assert current_mode() is None


def test_stuck_sessions_are_listed_and_printed(short, fill_stub, capsys):
    # 20, 10 and 9 sessions closed after these: the last is not stuck yet.
    fill_stub.pending = (ELIGIBLE[11], ELIGIBLE[0], ELIGIBLE[10])

    with forward_run() as run:
        record_both(run)

    finish = finish_of(short)
    assert finish["forward"]["pending"] == ["2027-01-12", "2027-01-27", "2027-01-28"]
    assert finish["forward"]["stuck"] == ["2027-01-12", "2027-01-27"]
    said = [line for line in capsys.readouterr().err.splitlines() if "stuck" in line]
    assert said == [
        "research-ledger: 2027-01-12 has fires not settled 20 sessions after it "
        "closed (stuck)",
        "research-ledger: 2027-01-27 has fires not settled 10 sessions after it "
        "closed (stuck)",
    ]


@pytest.mark.parametrize(
    ("marker", "outcome", "stuck"),
    [
        pytest.param(
            "(stuck)", {"pending": (ELIGIBLE[0],)}, ["2027-01-12"], id="stuck"
        ),
        pytest.param(
            "the fill check is unavailable",
            {"error": fills.FillsUnavailable("made up")},
            [],
            id="outage",
        ),
    ],
)
def test_a_line_that_cannot_print_does_not_cost_the_record(
    short, monkeypatch, marker, outcome, stuck
):
    monkeypatch.setattr(fills, "pending_sessions", FillStub(**outcome))
    say = ledger._say
    lost: list[str] = []

    def broken(text: str) -> None:
        if marker in text:
            lost.append(text)
            raise OSError("made-up")
        say(text)

    monkeypatch.setattr(ledger, "_say", broken)

    with forward_run() as run:
        record_both(run)

    finish = finish_of(short)
    assert len(lost) == 1
    assert (finish["status"], finish["error"]) == ("incomplete", None)
    assert finish["forward"]["stuck"] == stuck  # the block survived the lost line


# ── the finish: gaps ────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("name", "missing"),
    [
        pytest.param(CANDIDATE, (3, 7), id="candidate"),
        pytest.param(RIVAL, (20,), id="rival-past-the-set"),
    ],
)
def test_a_missing_session_row_ends_error_daily_incomplete(
    short, fill_stub, name, missing
):
    days = [day for index, day in enumerate(ELIGIBLE) if index not in missing]

    with forward_run() as run:
        record(run, RIVAL, days=days if name == RIVAL else ELIGIBLE)
        record(run, CANDIDATE, days=days if name == CANDIDATE else ELIGIBLE)

    finish = finish_of(short)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "DailyIncomplete",
        "message": f"variant {name!r} has no daily row for the eligible session "
        f"{ELIGIBLE[missing[0]]}",
    }
    # No set can be walked over a gap, so the finish asks no fill check.
    assert "forward" not in finish and len(fill_stub.calls) == 1  # the start's


@pytest.mark.parametrize(
    ("recorded", "lacking"),
    [
        pytest.param(CANDIDATE, RIVAL, id="rival"),
        pytest.param(RIVAL, CANDIDATE, id="candidate"),
    ],
)
def test_a_missing_rival_ends_error(short, recorded, lacking):
    with forward_run() as run:
        record(run, recorded)

    finish = finish_of(short)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "DailyIncomplete",
        "message": f"variant {lacking!r} has no daily row for the eligible session "
        "2027-01-12",
    }


def test_a_forward_run_with_no_daily_rows_ends_error_daily_incomplete(short):
    with forward_run() as run:
        run.variant(RIVAL)
        run.variant(CANDIDATE)

    finish = finish_of(short)
    assert finish["error"] == {
        "type": "DailyIncomplete",
        "message": f"variant {CANDIDATE!r} has no daily row for the eligible "
        "session 2027-01-12",
    }


def test_a_forward_run_before_any_eligible_session_ends_incomplete(short, fill_stub):
    with forward_run(declared_window=(TUNE[0], HOLDOUT[1])) as run:
        run.variant(RIVAL)
        run.variant(CANDIDATE)

    finish = finish_of(short)
    assert (finish["status"], finish["error"]) == ("incomplete", None)
    assert finish["forward"] == {
        "eligible_through": None,
        "fill_check": FILL_CHECK,
        "candidates": [block(CANDIDATE, "growing", 0, 0, None)],
        "pending": [],
        "stuck": [],
        "fill_error": None,
    }
    assert fill_stub.calls == [(FILL_CHECK, ())] * 2


def test_a_variant_must_be_recorded_with_no_eligible_session_too(short):
    with forward_run(declared_window=(TUNE[0], HOLDOUT[1])) as run:
        run.variant(RIVAL)

    finish = finish_of(short)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "DailyIncomplete",
        "message": f"variant {CANDIDATE!r} is not among the run's variants",
    }


# ── the finish: earlier causes win ──────────────────────────────────────────


# Every row is in and the set is still growing, so `incomplete` must not win.
@pytest.mark.parametrize(
    ("raised", "status"),
    [
        pytest.param(ValueError("made-up"), "error", id="error"),
        pytest.param(KeyboardInterrupt(), "interrupted", id="interrupt"),
    ],
)
def test_a_body_error_still_ends_error(counted, planned, raised, status):
    with pytest.raises(type(raised)):
        with forward_run() as run:
            record_both(run)
            raise raised

    finish = finish_of(planned)
    assert finish["status"] == status
    assert finish["error"]["type"] == type(raised).__name__
    assert finish["forward"]["candidates"][0]["state"] == "growing"


def test_a_body_error_wins_over_a_failing_fill_check(short, fill_stub):
    fill_stub.error = RuntimeError("made-up")

    with pytest.raises(ValueError):
        with forward_run() as run:
            record_both(run)
            raise ValueError("made-up")

    finish = finish_of(short)
    assert (finish["status"], finish["error"]["type"]) == ("error", "ValueError")
    assert finish["forward"]["fill_error"] == "RuntimeError"


def test_a_cause_marked_earlier_still_ends_error(counted, planned, fill_stub):
    fill_stub.error = RuntimeError("made-up")

    with forward_run() as run:
        record_both(run)
        run.mark_error("MadeUpCause", "made up")

    finish = finish_of(planned)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "MadeUpCause"


def test_a_failed_code_check_ends_error_with_no_daily_upload(short, monkeypatch):
    from_the_finish(monkeypatch, lambda sha: "made-up reason")

    with forward_run() as run:
        record_both(run)

    finish = finish_of(short)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "CodeNotLocked"
    assert finish["code_check"] == "failed: made-up reason"
    assert finish["attachments"] == []
    assert daily_key(run) not in short.fake.objects


def test_incomplete_uploads_the_daily_file(counted, planned):
    with forward_run() as run:
        record_both(run)

    finish = finish_of(planned)
    assert finish["status"] == "incomplete"
    assert [entry["name"] for entry in finish["attachments"]] == [constants.DAILY_NAME]
    stored = pq.read_table(io.BytesIO(planned.fake.objects[daily_key(run)].body))
    assert stored.num_rows == 2 * len(ELIGIBLE)


def test_the_forward_block_is_redacted_like_every_record(short, monkeypatch):
    with forward_run() as run:
        record_both(run)
        # A value that turns secret mid-run, which only the block would carry.
        # Secrets map a value to its variable's name.
        monkeypatch.setattr(
            "research_ledger.redact.secret_values",
            lambda: {FILL_CHECK: "MADE_UP_TOKEN"},
        )

    assert finish_of(short)["forward"]["fill_check"] == "[redacted:MADE_UP_TOKEN]"
