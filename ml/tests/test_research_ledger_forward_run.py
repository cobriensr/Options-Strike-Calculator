"""Forward runs, the start: `research_run(..., plan=<id>, forward=True)`.

The stand-in checkout, the made-up plan and the signer are the confirmatory
tests'. Each forward test first makes the plan's counted confirmatory run with
the real `research_run`, then sets the ledger's clock and the store's to one
made-up moment. Nothing reaches R2 or runs git.
"""

from __future__ import annotations

import io
import json
from datetime import UTC, date, datetime
from typing import Any

import pyarrow.parquet as pq
import pytest
import test_research_ledger_confirmatory as confirmatory
from ledger_fakes import FakeS3, client_error, runs
from test_research_ledger_confirmatory import (
    HOLDOUT,
    MOVED,
    PARAMS,
    PLAN_ID,
    PLAN_KEY,
    RIVAL,
    START_FIELDS,
    STUDY,
    TUNE,
    UNPINNED,
    Checkout,
    confirm,
    plan_text,
    record_days,
    refused,
    windows,
)

from research_ledger import (
    constants,
    current_mode,
    family,
    ledger,
    records,
    research_run,
    signing,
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
        after=facts[counted].started,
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


# 16:00 New York is 21:00 UTC in winter, and 20:00 UTC from 2027-03-14.
@pytest.mark.parametrize(
    ("now", "end"),
    [
        pytest.param((2027, 2, 10, 20, 59), (2027, 2, 10), id="15:59"),
        pytest.param((2027, 2, 10, 21, 0), (2027, 2, 10), id="16:00"),
        pytest.param((2027, 3, 15, 19, 59), (2027, 3, 15), id="15:59-summer-time"),
        # Fri 02-12 is the last session closed by Sunday.
        pytest.param((2027, 2, 14, 17, 0), (2027, 2, 13), id="a-saturday"),
        pytest.param((2027, 2, 10, 21, 30), (2027, 2, 11), id="tomorrow"),
    ],
)
def test_forward_window_refuses_an_end_past_the_last_closed_session(
    counted, planned, monkeypatch, now, end
):
    set_clock(monkeypatch, planned.fake, datetime(*now, tzinfo=UTC))

    refused_forward(
        planned.fake,
        "after the last session that has closed",
        declared_window=(TUNE[0], date(*end)),
    )


@pytest.mark.parametrize(
    ("now", "end"),
    [
        pytest.param((2027, 2, 10, 20, 59), (2027, 2, 9), id="the-session-before"),
        pytest.param((2027, 2, 10, 21, 0, 1), (2027, 2, 10), id="just-closed"),
        pytest.param((2027, 3, 15, 20, 30), (2027, 3, 15), id="summer-time"),
        pytest.param((2027, 2, 14, 17, 0), (2027, 2, 12), id="friday-on-sunday"),
    ],
)
def test_forward_window_takes_an_end_on_a_closed_session(
    counted, planned, monkeypatch, now, end
):
    set_clock(monkeypatch, planned.fake, datetime(*now, tzinfo=UTC))
    declared = (TUNE[0], date(*end))

    with forward_run(declared_window=declared) as run:
        assert eligible_of(run)[-1] == date(*end)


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


@pytest.mark.parametrize(
    ("tune", "end", "now"),
    [
        pytest.param(
            TUNE, END, datetime(2029, 1, 3, 15, 0, tzinfo=UTC), id="clock-past-it"
        ),
        pytest.param(
            (date(2024, 10, 1), date(2024, 12, 31)),
            date(2024, 12, 31),
            NOW,
            id="end-before-it",
        ),
    ],
)
def test_forward_refuses_a_window_the_calendar_cannot_place(
    locked, monkeypatch, tune, end, now
):
    lock_plan(locked, plan_text(windows=windows(tune)))
    set_clock(monkeypatch, locked.fake, now)

    refused_forward(
        locked.fake,
        "holiday table does not cover",
        declared_window=(tune[0], end),
    )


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
