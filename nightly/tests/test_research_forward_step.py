"""Tests for the `research-forward-check` step: which locked plans are told that their
forward test is due or overdue (plan decisions F4, F11, F12, F13 and F16).

The ledger is a moto bucket, and each object's LastModified is set by patching moto's
clock around its write, because that time is when a plan was locked and when a run
started. Sentry is patched at `capture_message`.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import UTC, date, datetime, time, timedelta
from time import monotonic
from typing import Any, get_args
from unittest.mock import create_autospec, patch
from uuid import uuid4

import boto3
import pytest
import sentry_sdk
from botocore.exceptions import ClientError
from moto import mock_aws
from research_ledger import constants as ledger_constants
from research_ledger import forward
from research_ledger.store import LedgerStore, LedgerUnavailable

import calendar_nyse
import main
import monitoring
import research_forward_step
from config import load_settings
from constants import FORWARD_CHECK_BUDGET_SECONDS, FORWARD_CHECK_STEP_NAME
from steps import Step, StepContext, StepOutcome, StepResult, run_steps

STUDY = "example-study"
PLAN_KEY = f"{ledger_constants.PLANS_PREFIX}{STUDY}/plan-a.json"
LOCKED_AT = datetime(2027, 1, 5, 23, 0, tzinfo=UTC)  # a Tuesday, 18:00 in New York
FIRST_SESSION = date(2027, 1, 6)  # the first session that opens after LOCKED_AT
DUE = "research forward test due"
OVERDUE = "research forward test overdue"


# --- the rig ---------------------------------------------------------------------------------


@pytest.fixture(scope="module")
def s3(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Any]:
    """One moto and one client for the file: building them for each test was most of its run
    time. boto3 reads ~/.aws and may cache under the home dir; keep it off the real one."""
    home = str(tmp_path_factory.mktemp("home"))
    with pytest.MonkeyPatch.context() as patched, mock_aws():
        patched.setenv("HOME", home)
        patched.setenv("USERPROFILE", home)
        yield boto3.client("s3", region_name="us-east-1")


@pytest.fixture
def ledger(s3: Any, monkeypatch: pytest.MonkeyPatch) -> LedgerStore:
    """A store on a bucket no other test has written to."""
    bucket = f"ledger-test-{uuid4().hex}"
    s3.create_bucket(Bucket=bucket)
    opened = LedgerStore(s3, bucket)
    monkeypatch.setattr("research_ledger.store.open_store", lambda: opened)
    return opened


@pytest.fixture
def notices(monkeypatch: pytest.MonkeyPatch):
    capture = create_autospec(sentry_sdk.capture_message)
    monkeypatch.setattr(sentry_sdk, "capture_message", capture)
    return capture


def _as_of(at: datetime):
    """moto stamps an object's LastModified from its own clock, as naive UTC."""
    return patch("moto.s3.models.utcnow", return_value=at.replace(tzinfo=None))


def _put(ledger: LedgerStore, key: str, body: object, at: datetime) -> None:
    """Write `body` (a record, or raw bytes) at `key` as of `at`."""
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    with _as_of(at):
        ledger.put_new(key, raw, content_type="application/json")


def _plan_record(
    plan_id: str = "plan-a",
    *,
    study: str = STUDY,
    n_sessions: int = 40,
    supersedes: str | None = None,
) -> dict[str, Any]:
    terms = {"n_sessions": n_sessions, "min_trades": 30, "fill_check": "example-check"}
    return {
        "study": study,
        "plan_id": plan_id,
        "plan": {"supersedes": supersedes, "windows": {"forward": terms}},
    }


def _plan(
    ledger: LedgerStore, plan_id: str = "plan-a", *, at: datetime = LOCKED_AT, **fields: Any
) -> None:
    record = _plan_record(plan_id, **fields)
    key = f"{ledger_constants.PLANS_PREFIX}{record['study']}/{plan_id}.json"
    _put(ledger, key, record, at)


def _run_key(run: int, name: str, *, study: str = STUDY) -> str:
    return f"{ledger_constants.RUNS_PREFIX}{study}/20270301T071500000Z-{run:08x}/{name}"


def _run(
    ledger: LedgerStore,
    run: int = 1,
    *,
    at: datetime = LOCKED_AT + timedelta(days=1),
    mode: str = "forward",
    plan_id: str = "plan-a",
    status: str | None = "ok",
    eligible_through: str | None = None,
) -> None:
    """One run folder written at `at`. `status=None` leaves it without a finish record."""
    start = {"study": STUDY, "mode": mode, "plan_id": plan_id}
    _put(ledger, _run_key(run, "start.json"), start, at)
    if status is not None:
        finish = {"status": status, "forward": {"eligible_through": eligible_through}}
        _put(ledger, _run_key(run, "finish.json"), finish, at)


def _session(n: int) -> date:
    """The nth session that opens after LOCKED_AT, counting from 1."""
    return calendar_nyse.trading_days(FIRST_SESSION, FIRST_SESSION + timedelta(days=2 * n + 10))[
        n - 1
    ]


def _morning_after(day: date) -> datetime:
    """The scheduled run that follows `day`: 07:15 UTC on the next calendar day."""
    return datetime.combine(day + timedelta(days=1), time(7, 15, 30), UTC)


def _check(at: datetime) -> StepResult:
    """Run the step as the nightly run that starts at `at` does."""
    return research_forward_step.run(
        StepContext(
            settings=load_settings(),
            now_utc=at,
            last_session=calendar_nyse.last_completed_session(at),
            deadline=monotonic() + FORWARD_CHECK_BUDGET_SECONDS,
            tape=(),
        )
    )


def _run_through_the_runner(at: datetime) -> StepOutcome:
    """Run the step through `run_steps`, which is what turns a raised step into `failed`."""
    (outcome,) = run_steps(
        [Step(FORWARD_CHECK_STEP_NAME, research_forward_step.run, FORWARD_CHECK_BUDGET_SECONDS)],
        settings=load_settings(),
        now_utc=at,
        last_session=calendar_nyse.last_completed_session(at),
        run_deadline=monotonic() + FORWARD_CHECK_BUDGET_SECONDS + 1,
        tape=(),
        on_outcome=lambda _outcome: None,
    )
    return outcome


def _counts(**found: int) -> dict[str, int]:
    names = ("plans", "due", "overdue", "quiet", "done", "superseded", "unreadable")
    return dict.fromkeys(names, 0) | found


def _sent(notices) -> list[tuple[str, str]]:
    """(title, plan id) of every notice, in order."""
    return [
        (call.args[0], call.kwargs["contexts"]["research_forward"]["plan_id"])
        for call in notices.call_args_list
    ]


# --- due -------------------------------------------------------------------------------------


def test_a_plan_reaching_n_sessions_sends_due_once(ledger: LedgerStore, notices) -> None:
    _plan(ledger)

    assert _check(_morning_after(_session(39))) == StepResult("ok", _counts(plans=1))
    assert _check(_morning_after(_session(40))) == StepResult("ok", _counts(plans=1, due=1))
    assert _check(_morning_after(_session(41))) == StepResult("ok", _counts(plans=1))

    assert _sent(notices) == [(DUE, "plan-a")]
    assert notices.call_args.kwargs["contexts"]["research_forward"] == {
        "study": STUDY,
        "plan_id": "plan-a",
        "eligible": 40,
        "n_sessions": 40,
    }


def test_due_is_not_repeated_the_night_after_a_weekday_holiday(
    ledger: LedgerStore, notices
) -> None:
    # Good Friday 2027-03-26 has no session, so Saturday's run sees the same last session
    # as Friday's and the same count of eligible sessions.
    reached = calendar_nyse.trading_days(FIRST_SESSION, date(2027, 3, 25))
    friday = datetime(2027, 3, 26, 7, 15, 30, tzinfo=UTC)
    saturday = friday + timedelta(days=1)
    assert {calendar_nyse.last_completed_session(at) for at in (friday, saturday)} == {
        date(2027, 3, 25)
    }
    _plan(ledger, n_sessions=len(reached))

    assert _check(friday).counts == _counts(plans=1, due=1)
    assert _check(saturday).counts == _counts(plans=1)

    assert _sent(notices) == [(DUE, "plan-a")]


# --- overdue ---------------------------------------------------------------------------------


def test_overdue_goes_on_tuesdays_until_an_ok_forward_run(ledger: LedgerStore, notices) -> None:
    mondays = {47: date(2027, 3, 15), 52: date(2027, 3, 22), 56: date(2027, 3, 29)}
    assert {n: _session(n) for n in mondays} == mondays
    _plan(ledger)

    assert _check(_morning_after(_session(47))).counts == _counts(plans=1, overdue=1)
    assert _check(_morning_after(_session(48))).counts == _counts(plans=1, quiet=1)
    assert _check(_morning_after(_session(52))).counts == _counts(plans=1, overdue=1)
    _run(ledger, at=datetime(2027, 3, 24, 15, 0, tzinfo=UTC))
    assert _check(_morning_after(_session(56))).counts == _counts(plans=1, done=1)

    assert _sent(notices) == [(OVERDUE, "plan-a")] * 2


def test_overdue_stops_past_the_horizon(ledger: LedgerStore, notices) -> None:
    # Both runs are Tuesdays. A set can run 80 sessions, and overdue ends 5 after that.
    assert (_session(81), _session(86)) == (date(2027, 5, 3), date(2027, 5, 10))
    _plan(ledger)

    assert _check(_morning_after(_session(81))).counts == _counts(plans=1, overdue=1)
    assert _check(_morning_after(_session(86))).counts == _counts(plans=1)

    assert _sent(notices) == [(OVERDUE, "plan-a")]


@pytest.mark.parametrize(
    ("status", "eligible_through", "held_off"),
    [
        # The run is on Tuesday 03-16: the last 5 sessions are 03-09 to 03-12 and 03-15.
        pytest.param("incomplete", "2027-03-15", True, id="through-the-last-session"),
        pytest.param("incomplete", "2027-03-09", True, id="the-fifth-last-session"),
        pytest.param("incomplete", "2027-03-08", False, id="the-sixth-last-session"),
        pytest.param("incomplete", None, False, id="no-eligible-session"),
        pytest.param("error", "2027-03-15", False, id="an-error-run"),
    ],
)
def test_overdue_is_quiet_while_a_recent_forward_run_covers_the_plan(
    ledger: LedgerStore, notices, status: str, eligible_through: str | None, held_off: bool
) -> None:
    _plan(ledger)
    _run(ledger, status=status, eligible_through=eligible_through)

    result = _check(_morning_after(_session(47)))

    expected = {"quiet": 1} if held_off else {"overdue": 1}
    assert result == StepResult("ok", _counts(plans=1, **expected))
    assert _sent(notices) == ([] if held_off else [(OVERDUE, "plan-a")])


# --- which runs count ------------------------------------------------------------------------


def test_only_runs_started_after_the_lock_are_read(ledger: LedgerStore, notices) -> None:
    # The record is broken, so a step that read it would count it as unreadable.
    _plan(ledger)
    _put(ledger, _run_key(1, "start.json"), b"{", LOCKED_AT - timedelta(hours=1))

    assert _check(_morning_after(_session(40))) == StepResult("ok", _counts(plans=1, due=1))
    assert _sent(notices) == [(DUE, "plan-a")]


def test_an_ok_forward_run_ends_the_notices(ledger: LedgerStore, notices) -> None:
    _plan(ledger)
    _run(ledger)

    assert _check(_morning_after(_session(40))) == StepResult("ok", _counts(plans=1, done=1))
    assert _sent(notices) == []


def test_an_incomplete_forward_run_does_not(ledger: LedgerStore, notices) -> None:
    _plan(ledger)
    _run(ledger, status="incomplete")

    assert _check(_morning_after(_session(40))).counts == _counts(plans=1, due=1)
    assert _sent(notices) == [(DUE, "plan-a")]


def test_a_folder_that_is_not_a_run_is_not_read(ledger: LedgerStore, notices) -> None:
    _plan(ledger)
    folder = f"{ledger_constants.RUNS_PREFIX}{STUDY}/a-copy"
    written = LOCKED_AT + timedelta(days=1)
    start = {"study": STUDY, "mode": "forward", "plan_id": "plan-a"}
    _put(ledger, f"{folder}/start.json", start, written)
    _put(ledger, f"{folder}/finish.json", {"status": "ok"}, written)

    assert _check(_morning_after(_session(40))).counts == _counts(plans=1, due=1)
    assert _sent(notices) == [(DUE, "plan-a")]


@pytest.mark.parametrize(
    "run",
    [
        pytest.param({"mode": "confirmatory"}, id="a-confirmatory-run"),
        pytest.param({"plan_id": "plan-z"}, id="another-plan"),
        pytest.param({"status": None}, id="an-unfinished-run"),
    ],
)
def test_other_runs_do_not_end_the_notices(
    ledger: LedgerStore, notices, run: dict[str, Any]
) -> None:
    _plan(ledger)
    _run(ledger, **run)

    assert _check(_morning_after(_session(40))) == StepResult("ok", _counts(plans=1, due=1))
    assert _sent(notices) == [(DUE, "plan-a")]


# --- which plans count -----------------------------------------------------------------------


def test_a_superseded_plan_gets_no_notice(ledger: LedgerStore, notices) -> None:
    _plan(ledger)
    _plan(ledger, "plan-b", supersedes="plan-a", at=LOCKED_AT + timedelta(days=7))

    result = _check(_morning_after(_session(40)))

    assert result == StepResult("ok", _counts(plans=2, superseded=1))
    assert _sent(notices) == []


def test_a_plan_of_another_study_supersedes_nothing_here(ledger: LedgerStore, notices) -> None:
    _plan(ledger)
    _plan(ledger, "plan-b", study="other-study", n_sessions=99, supersedes="plan-a")

    assert _check(_morning_after(_session(40))).counts == _counts(plans=2, due=1)
    assert _sent(notices) == [(DUE, "plan-a")]


def test_the_lock_canary_and_other_keys_are_not_plans(ledger: LedgerStore, notices) -> None:
    written = LOCKED_AT
    _put(ledger, ledger_constants.CANARY_KEYS[1], {"canary": "lock check"}, written)
    _put(ledger, f"{ledger_constants.PLANS_PREFIX}{STUDY}/notes.txt", b"not a plan", written)

    assert _check(_morning_after(_session(40))) == StepResult("ok", _counts())
    assert _sent(notices) == []


# --- unreadable objects ----------------------------------------------------------------------

BROKEN_KEY = f"{ledger_constants.PLANS_PREFIX}{STUDY}/plan-broken.json"


@pytest.mark.parametrize(
    "body",
    [
        pytest.param(b"{", id="not-json"),
        pytest.param(b"\xff\xfe\x00", id="not-text"),
        pytest.param(b"[]", id="not-an-object"),
        pytest.param(b"[" * 100_000, id="nested-past-the-recursion-limit"),
        pytest.param(
            json.dumps(_plan_record("plan-broken", n_sessions="40")).encode(),
            id="bad-forward-terms",
        ),
    ],
)
def test_a_new_malformed_plan_object_is_partial_and_the_rest_still_checked(
    ledger: LedgerStore, notices, body: bytes
) -> None:
    _plan(ledger)
    run_at = _morning_after(_session(40))
    _put(ledger, BROKEN_KEY, body, run_at - timedelta(hours=6))

    result = _check(run_at)

    assert result == StepResult(
        "partial",
        _counts(plans=2, due=1, unreadable=1),
        "a new ledger record is unreadable",
    )
    assert _sent(notices) == [(DUE, "plan-a")]


def test_an_object_with_no_checksum_is_unreadable(ledger: LedgerStore, notices) -> None:
    run_at = _morning_after(_session(40))
    with _as_of(run_at - timedelta(hours=6)):
        ledger.client.put_object(Bucket=ledger.bucket, Key=BROKEN_KEY, Body=b"{}")

    assert _check(run_at).counts == _counts(plans=1, unreadable=1)


@pytest.mark.parametrize(
    ("written", "run_day", "status"),
    [
        # Tuesday's run: the one before it was Saturday 03-13 07:15 UTC.
        pytest.param(datetime(2027, 3, 13, 6, 0), 16, "ok", id="before-saturdays-run"),
        pytest.param(datetime(2027, 3, 13, 7, 15), 16, "ok", id="at-saturdays-slot"),
        pytest.param(datetime(2027, 3, 13, 8, 0), 16, "partial", id="after-saturdays-run"),
        pytest.param(datetime(2027, 3, 15, 12, 0), 16, "partial", id="monday-for-tuesday"),
        # Wednesday's run: Tuesday 07:15 UTC has already seen Monday's object.
        pytest.param(datetime(2027, 3, 15, 12, 0), 17, "ok", id="monday-for-wednesday"),
        pytest.param(datetime(2027, 3, 16, 7, 15), 16, "partial", id="at-tuesdays-slot"),
        # Written after Tuesday's 07:15, while that run is still going: Wednesday's run flags
        # it, so Tuesday's does not.
        pytest.param(datetime(2027, 3, 16, 8, 0), 16, "ok", id="during-tuesdays-run"),
        pytest.param(datetime(2027, 3, 16, 8, 0), 17, "partial", id="tuesday-for-wednesday"),
    ],
)
def test_a_malformed_object_is_partial_on_one_run_only(
    ledger: LedgerStore, notices, written: datetime, run_day: int, status: str
) -> None:
    _put(ledger, BROKEN_KEY, b"{", written.replace(tzinfo=UTC))

    result = _check(datetime(2027, 3, run_day, 7, 15, 30, tzinfo=UTC))

    assert (result.status, result.counts) == (status, _counts(plans=1, unreadable=1))


@pytest.mark.parametrize(
    ("name", "body"),
    [
        pytest.param("start.json", b"{", id="start-not-json"),
        pytest.param("start.json", b"[]", id="start-not-an-object"),
        pytest.param("finish.json", b"{", id="finish-not-json"),
        pytest.param(
            "finish.json",
            b'{"status": "incomplete", "forward": "soon"}',
            id="forward-not-an-object",
        ),
        pytest.param(
            "finish.json",
            b'{"status": "incomplete", "forward": {"eligible_through": 20270301}}',
            id="eligible-through-not-text",
        ),
        pytest.param(
            "finish.json",
            b'{"status": "incomplete", "forward": {"eligible_through": "soon"}}',
            id="eligible-through-not-a-date",
        ),
    ],
)
def test_an_unreadable_run_record_is_partial_and_silences_nothing(
    ledger: LedgerStore, notices, name: str, body: bytes
) -> None:
    _plan(ledger)
    run_at = _morning_after(_session(40))
    written = run_at - timedelta(hours=6)
    if name == "finish.json":
        start = {"study": STUDY, "mode": "forward", "plan_id": "plan-a"}
        _put(ledger, _run_key(1, "start.json"), start, written)
    _put(ledger, _run_key(1, name), body, written)

    result = _check(run_at)

    assert result.status == "partial"
    assert result.counts == _counts(plans=1, due=1, unreadable=1)
    assert _sent(notices) == [(DUE, "plan-a")]


# --- new run records on any night (F16) -------------------------------------------------------

WEDNESDAY_10 = datetime(2027, 1, 13, 10, 0, tzinfo=UTC)
THURSDAY = datetime(2027, 1, 14, 7, 15, 30, tzinfo=UTC)  # six sessions in: no notice is due
FRIDAY = THURSDAY + timedelta(days=1)
NEW_UNREADABLE = "a new ledger record is unreadable"


@pytest.mark.parametrize(
    "body",
    [
        pytest.param(b"{", id="not-json"),
        pytest.param(b'{"status": "incomplete", "forward": "soon"}', id="forward-not-an-object"),
    ],
)
def test_a_broken_run_record_on_a_quiet_night_is_partial_once(
    ledger: LedgerStore, notices, body: bytes
) -> None:
    _plan(ledger)
    _put(ledger, _run_key(1, "finish.json"), body, WEDNESDAY_10)

    assert _check(THURSDAY) == StepResult("partial", _counts(plans=1, unreadable=1), NEW_UNREADABLE)
    # Old by Friday, and no notice makes Friday's run read it again.
    assert _check(FRIDAY) == StepResult("ok", _counts(plans=1))
    assert _sent(notices) == []


def test_a_run_record_written_during_a_quiet_night_waits_for_the_next_one(
    ledger: LedgerStore, notices
) -> None:
    _plan(ledger)
    _put(ledger, _run_key(1, "start.json"), b"{", THURSDAY.replace(hour=8))

    assert _check(THURSDAY) == StepResult("ok", _counts(plans=1))
    assert _check(FRIDAY) == StepResult("partial", _counts(plans=1, unreadable=1), NEW_UNREADABLE)


def test_a_run_record_written_during_the_due_night_is_flagged_the_next_night(
    ledger: LedgerStore, notices
) -> None:
    _plan(ledger)
    due_night, next_night = _morning_after(_session(40)), _morning_after(_session(41))
    assert next_night - due_night == timedelta(days=1)
    written = due_night.replace(hour=8, minute=0, second=0)
    _put(ledger, _run_key(1, "start.json"), b"{", written)

    assert _check(due_night) == StepResult("ok", _counts(plans=1, due=1, unreadable=1))
    assert _check(next_night) == StepResult(
        "partial", _counts(plans=1, unreadable=1), NEW_UNREADABLE
    )
    assert _sent(notices) == [(DUE, "plan-a")]


def test_a_record_read_by_both_paths_counts_once(ledger: LedgerStore, notices) -> None:
    # Two due plans of one study: the night's own read and each plan's read meet the record.
    _plan(ledger)
    _plan(ledger, "plan-b")
    run_at = _morning_after(_session(40))
    _put(ledger, _run_key(1, "start.json"), b"{", run_at - timedelta(hours=6))

    assert _check(run_at) == StepResult(
        "partial", _counts(plans=2, due=2, unreadable=1), NEW_UNREADABLE
    )
    assert sorted(_sent(notices)) == [(DUE, "plan-a"), (DUE, "plan-b")]


@pytest.mark.parametrize(
    ("supersedes", "study"),
    [
        # A plan that names itself: how a study with a readable plan can have none left.
        pytest.param("plan-a", STUDY, id="its-only-plan-is-superseded"),
        pytest.param(None, "other-study", id="it-has-no-plan"),
    ],
)
def test_runs_of_a_study_with_no_live_plan_are_not_read(
    ledger: LedgerStore, notices, supersedes: str | None, study: str
) -> None:
    _plan(ledger, supersedes=supersedes)
    _put(ledger, _run_key(1, "start.json", study=study), b"{", WEDNESDAY_10)

    superseded = int(supersedes is not None)
    assert _check(THURSDAY) == StepResult("ok", _counts(plans=1, superseded=superseded))


def test_a_study_whose_only_plan_is_unreadable_has_its_runs_read(
    ledger: LedgerStore, notices
) -> None:
    # No plan supersedes it, so the study is live.
    _put(ledger, BROKEN_KEY, b"{", LOCKED_AT)
    _put(ledger, _run_key(1, "start.json"), b"{", WEDNESDAY_10)

    assert _check(THURSDAY) == StepResult("partial", _counts(plans=1, unreadable=2), NEW_UNREADABLE)


@pytest.mark.parametrize(
    "key",
    [
        pytest.param(_run_key(1, "files/daily.parquet"), id="an-attachment-of-a-run"),
        pytest.param(f"{ledger_constants.RUNS_PREFIX}{STUDY}/a-copy/start.json", id="no-run"),
    ],
)
def test_only_a_runs_own_records_are_read(ledger: LedgerStore, notices, key: str) -> None:
    _plan(ledger)
    _put(ledger, key, b"PAR1 not json", WEDNESDAY_10)

    assert _check(THURSDAY) == StepResult("ok", _counts(plans=1))


def test_each_live_study_is_listed_once(
    ledger: LedgerStore, notices, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A due night, when the plans read the runs too: three live plans of two studies.
    _plan(ledger)
    _plan(ledger, "plan-b")
    _plan(ledger, "plan-c", study="other-study")
    listed: list[str] = []
    listing = ledger.list

    def recording(prefix: str):
        listed.append(prefix)
        return listing(prefix)

    monkeypatch.setattr(ledger, "list", recording)

    assert _check(_morning_after(_session(40))).counts == _counts(plans=3, due=3)
    runs = ledger_constants.RUNS_PREFIX
    assert sorted(listed) == [
        ledger_constants.PLANS_PREFIX,
        f"{runs}{STUDY}/",
        f"{runs}other-study/",
    ]


# --- R2 failures and the schedule ------------------------------------------------------------


def _refuse(**_request: object) -> None:
    error = {"Error": {"Code": "InternalError"}, "ResponseMetadata": {"HTTPStatusCode": 500}}
    raise ClientError(error, "GetObject")


def _no_store() -> None:
    raise LedgerUnavailable("no store")


@pytest.mark.parametrize("failing", ["open", "list_objects_v2", "get_object"])
def test_an_r2_outage_fails_the_step(
    ledger: LedgerStore, notices, monkeypatch: pytest.MonkeyPatch, failing: str
) -> None:
    # Through run_steps, as the run does it: the step is `failed`, never `ok` or `partial`.
    _plan(ledger)
    if failing == "open":
        monkeypatch.setattr("research_ledger.store.open_store", _no_store)
    else:
        monkeypatch.setattr(ledger.client, failing, _refuse)
    captured = create_autospec(sentry_sdk.capture_exception)
    monkeypatch.setattr(sentry_sdk, "capture_exception", captured)
    outcome = _run_through_the_runner(_morning_after(_session(40)))

    assert (outcome.status, outcome.error) == ("failed", "LedgerUnavailable")
    captured.assert_called_once()
    assert _sent(notices) == []


@pytest.mark.parametrize("failing", ["list_objects_v2", "get_object"])
def test_an_r2_outage_on_the_new_run_records_fails_the_step(
    ledger: LedgerStore, notices, monkeypatch: pytest.MonkeyPatch, failing: str
) -> None:
    # A quiet night, so only the read of the new records touches the runs.
    _plan(ledger)
    start = {"study": STUDY, "mode": "forward", "plan_id": "plan-a"}
    _put(ledger, _run_key(1, "start.json"), start, WEDNESDAY_10)
    working = getattr(ledger.client, failing)

    def refuse_the_runs(**request: Any):
        if request.get("Prefix", request.get("Key")).startswith(ledger_constants.RUNS_PREFIX):
            _refuse()
        return working(**request)

    monkeypatch.setattr(ledger.client, failing, refuse_the_runs)
    captured = create_autospec(sentry_sdk.capture_exception)
    monkeypatch.setattr(sentry_sdk, "capture_exception", captured)

    outcome = _run_through_the_runner(THURSDAY)

    assert (outcome.status, outcome.error) == ("failed", "LedgerUnavailable")
    captured.assert_called_once()


def test_an_r2_outage_on_a_new_record_does_not_hold_back_a_notice(
    ledger: LedgerStore, notices, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A `due` goes once, so the read that only looks for broken records must come after it.
    run_at = _morning_after(_session(40))
    _plan(ledger)
    _plan(ledger, "plan-b", study="other-study", n_sessions=99)  # nothing due
    refused = _run_key(1, "start.json", study="other-study")
    start = {"study": "other-study", "mode": "forward", "plan_id": "plan-b"}
    _put(ledger, refused, start, run_at - timedelta(hours=6))
    working = ledger.client.get_object

    def refuse_that_record(**request: Any):
        if request["Key"] == refused:
            _refuse()
        return working(**request)

    monkeypatch.setattr(ledger.client, "get_object", refuse_that_record)
    captured = create_autospec(sentry_sdk.capture_exception)
    monkeypatch.setattr(sentry_sdk, "capture_exception", captured)

    outcome = _run_through_the_runner(run_at)

    assert (outcome.status, outcome.error) == ("failed", "LedgerUnavailable")
    captured.assert_called_once()
    assert _sent(notices) == [(DUE, "plan-a")]


def test_the_notice_kinds_are_the_ones_the_rule_returns() -> None:
    # monitoring spells the kinds again; one added on one side only is a KeyError at 07:15.
    kinds = get_args(forward.Notice)
    assert get_args(monitoring.ForwardNotice) == kinds == tuple(monitoring._FORWARD_NOTICES)


def test_the_previous_run_is_read_from_the_same_schedule_as_the_cron() -> None:
    minute, hour, _month_day, _month, week_days = main.MONITOR_CONFIG["schedule"]["value"].split()
    first, last = (int(day) for day in week_days.split("-"))

    assert time(int(hour), int(minute), tzinfo=UTC) == research_forward_step._RUN_AT
    # cron counts Sunday as 0 and Python counts Monday as 0.
    assert set(range(first - 1, last)) == research_forward_step._RUN_WEEKDAYS
