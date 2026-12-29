"""Confirmatory runs: `research_run(..., plan=<id>)` under a locked, signed plan.

Every test runs the real `research_run` and the real `LedgerStore` against the
in-memory `FakeS3` of the conftest's autouse `ledger_store` fixture, so nothing
reaches R2. `constants.REPO_ROOT` points into pytest's temp folder, with the plan
file and a copy of the session calendar, and `ledger._git` answers for git, except
in the tests of the code check's helpers, which call them over the real checkout
with a canned `ls-tree`. No test of this file runs git.

Signing is real in two tests only, with one key and one signature made once for
the module; the others answer `signing.verify` themselves. The file makes at most
12 real `ssh-keygen` or `git` calls; keep it at that. Everything here is made up.
"""

from __future__ import annotations

import hashlib
import shutil
import subprocess
import sys
import types
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

import pytest
import yaml
from ledger_fakes import FakeS3, client_error, runs

from research_ledger import (
    cli,
    constants,
    current_mode,
    ledger,
    registry,
    research_run,
    scheduled_run,
    sessions,
    signing,
    verdict,
)
from research_ledger import plan as plan_module
from research_ledger.store import LedgerError, LedgerUnavailable

STUDY = "confirm-demo"
PLAN_ID = "exit-v1"
RIVAL = "current-rule"
SHA = "c3" * 20
MOVED = "d4" * 20
TUNE = (date(2026, 10, 1), date(2026, 12, 31))
HOLDOUT = (date(2027, 1, 4), date(2027, 1, 8))
# The holdout's NYSE sessions, Monday to Friday.
SESSIONS = [date(2027, 1, day) for day in (4, 5, 6, 7, 8)]
PARAMS: dict[str, Any] = {"min_premium": 100000, "include_puts": True, "top_k": 5}
UNPINNED = {"data_dir": "made/up/data", "out_dir": "made/up/out"}
PLAN_KEY = f"{constants.PLANS_PREFIX}{STUDY}/{PLAN_ID}.json"
PLAN_FILE = f"ml/plans/{STUDY}/{PLAN_ID}.yaml"
CALENDAR = "nightly/src/calendar_nyse.py"
ML_ROOT = Path(__file__).resolve().parents[1]
FAKE_SIGNATURE = "-----BEGIN SSH SIGNATURE-----\ngood\n-----END SSH SIGNATURE-----\n"
START_FIELDS = {
    "schema",
    "run_id",
    "study",
    "mode",
    "argv",
    "params",
    "declared_window",
    "seeds",
    "git",
    "python",
    "hostname",
    "claudecode",
    "railway_deployment_id",
    "lock_verified",
    "client_time_utc",
}
FINISH_FIELDS = {
    "schema",
    "run_id",
    "study",
    "status",
    "error",
    "metrics",
    "variants",
    "observed_window",
    "modules",
    "attachments",
    "client_time_utc",
}

# The real ones, for the tests that undo the `checkout` fixture's stand-ins.
REAL_VERIFY = signing.verify
REAL_PROBLEM = ledger._locked_code_problem


# ── the made-up plan, its signature and the checkout ────────────────────────


def plan_text(**changes: Any) -> str:
    """The plan template as a plan of `STUDY`: one rival, room for two candidates."""
    data = yaml.safe_load((ML_ROOT / "plans/_template.yaml").read_text("utf-8"))
    data.update(
        study=STUDY,
        plan_id=PLAN_ID,
        windows={
            "tune": {"start": TUNE[0], "end": TUNE[1]},
            "holdout": {"start": HOLDOUT[0], "end": HOLDOUT[1]},
            "forward": data["windows"]["forward"],
        },
        variants={"space": {"k": [1]}, "max_variants": 3},
        rivals=[{"variant": RIVAL, "tuning_budget": 0}],
        seeds=[7],
        params=PARAMS,
        unpinned_params=sorted(UNPINNED),
        code=["ml/src/confirm_demo/"],
    )
    data.update(changes)
    return yaml.safe_dump(data, sort_keys=False)


def windows(
    tune: tuple[date, date] = TUNE, holdout: tuple[date, date] | None = HOLDOUT
) -> dict[str, Any]:
    return {
        "tune": {"start": tune[0], "end": tune[1]},
        "holdout": None
        if holdout is None
        else {"start": holdout[0], "end": holdout[1]},
        "forward": {
            "n_sessions": 40,
            "min_trades": 30,
            "fill_check": "lottery-fire-outcome-filled",
        },
    }


@dataclass(frozen=True)
class Signed:
    signer: bytes  # the allowed-signers line
    signature: str  # over the default plan's lock message, locked at SHA


@pytest.fixture(scope="module")
def signed(tmp_path_factory) -> Signed:
    """One throwaway key and one signature for the module: two `ssh-keygen` calls."""
    folder = tmp_path_factory.mktemp("signer")
    key = folder / "k"
    with pytest.MonkeyPatch.context() as patches:
        patches.setenv("HOME", str(folder))
        patches.setenv("USERPROFILE", str(folder))
        subprocess.run(
            [signing.find_ssh_keygen(), "-q", "-t", "ed25519", "-N", ""]
            + ["-C", "test", "-f", str(key)],
            check=True,
        )
        plan = plan_module.parse_plan(plan_text())
        message = signing.lock_message(
            STUDY, PLAN_ID, plan_module.plan_sha256(plan), SHA
        )
        signature = signing.sign(message, key)
    public = Path(f"{key}.pub").read_text(encoding="utf-8")
    return Signed(signing.allowed_signers_line(public), signature)


@dataclass
class Checkout:
    """The stand-in checkout and what `ledger._git` answers about it."""

    root: Path
    fake: FakeS3
    head: str | None = SHA
    status: str | None = ""

    def git(self, *args: str) -> str | None:
        if args == ("rev-parse", "HEAD"):
            return None if self.head is None else f"{self.head}\n"
        assert args[0] == "status", args
        return self.status

    def write_plan_file(self, text: str) -> None:
        path = self.root / PLAN_FILE
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))

    def lock(
        self,
        text: str | None = None,
        *,
        locked_sha: str = SHA,
        signature: str = FAKE_SIGNATURE,
    ) -> str:
        """Seed the plan object and lay the plan file in the checkout; the plan's hash."""
        text = plan_text() if text is None else text
        plan = plan_module.parse_plan(text)
        record = plan_module.plan_object(
            plan,
            text,
            locked_sha,
            signature,
            claudecode=None,
            client_time_utc="2027-01-11T15:00:00.000Z",
        )
        self.fake.seed(PLAN_KEY, ledger._canonical_json(record))
        self.write_plan_file(text)
        return plan_module.plan_sha256(plan)


@pytest.fixture(autouse=True)
def isolated(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: {})
    study = registry.Study(slug=STUDY, entry_files=(), modules=(), make_targets=())
    monkeypatch.setitem(registry.STUDIES, STUDY, study)


@pytest.fixture
def fake(ledger_store) -> FakeS3:
    return ledger_store.client


@pytest.fixture
def checkout(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fake: FakeS3) -> Checkout:
    """A checkout at SHA, clean, with no plan yet. The code check, the loaded
    modules and the signature all pass unless a test says otherwise."""
    root = tmp_path / "checkout"
    (root / CALENDAR).parent.mkdir(parents=True)
    shutil.copyfile(ML_ROOT.parent / CALENDAR, root / CALENDAR)
    stand_in = Checkout(root, fake)
    monkeypatch.setattr(constants, "REPO_ROOT", root)
    monkeypatch.setattr(ledger, "_git", stand_in.git)
    monkeypatch.setattr(ledger, "_repo_modules", lambda: {})
    monkeypatch.setattr(ledger, "_foreign_modules", lambda: ())
    monkeypatch.setattr(ledger, "_locked_code_problem", lambda locked_sha: None)
    monkeypatch.setattr(signing, "verify", lambda *args: True)
    return stand_in


@pytest.fixture
def locked(checkout: Checkout, signed: Signed) -> Checkout:
    """The checkout with the default plan locked at SHA and a signer stored."""
    checkout.fake.seed(constants.SIGNER_KEY, signed.signer)
    checkout.lock()
    return checkout


def confirm(**changes: Any):
    """A confirmatory run that matches the default plan, unless `changes` say not."""
    arguments: dict[str, Any] = {
        "params": {**PARAMS, **UNPINNED},
        "declared_window": (TUNE[0], HOLDOUT[1]),
        "seed": 7,
        "plan": PLAN_ID,
    }
    arguments.update(changes)
    return research_run(STUDY, **arguments)


def daily(days: list[date] = SESSIONS) -> dict[str, list[Any]]:
    return {
        "date": list(days),
        "n_trades": [1] * len(days),
        "sum_return_pct": [1.5] * len(days),
        "n_wins": [1] * len(days),
    }


def record_days(run: Any, *names: str, days: list[date] = SESSIONS) -> None:
    """Declare each variant and give it a row for each of `days`."""
    for name in names or (RIVAL, "a"):
        run.variant(name)
        run.add_daily(name, daily(days))


def the_records(fake: FakeS3) -> tuple[dict[str, Any], dict[str, Any]]:
    [(start, finish)] = runs(fake, STUDY)
    assert finish is not None
    return start, finish


def uploaded_daily(fake: FakeS3) -> bool:
    return any(key.endswith("/files/daily.parquet") for key in fake.objects)


def refused(
    fake: FakeS3, match: str, kind: type[LedgerError] = LedgerError, **changes: Any
) -> str:
    """The message of a start that is refused: the body never ran and the ledger
    holds no new object."""
    before = set(fake.objects)
    with pytest.raises(kind, match=match) as caught:
        with confirm(**changes):
            raise AssertionError("the body ran")
    assert set(fake.objects) == before
    assert current_mode() is None
    return str(caught.value)


def raising(error: BaseException):
    def stub(*args: Any, **kwargs: Any) -> Any:
        raise error

    return stub


def from_the_finish(monkeypatch: pytest.MonkeyPatch, check: Any) -> list[str]:
    """The start's code comparison passes and the finish's is `check`; the list
    holds the commit each of the two was asked about."""
    asked: list[str] = []

    def problem(locked_sha: str) -> str | None:
        asked.append(locked_sha)
        return None if len(asked) == 1 else check(locked_sha)

    monkeypatch.setattr(ledger, "_locked_code_problem", problem)
    return asked


# ── the start ───────────────────────────────────────────────────────────────


def test_a_confirmatory_run_records_its_plan(locked, signed, monkeypatch):
    monkeypatch.setattr(signing, "verify", REAL_VERIFY)
    plan_sha256 = locked.lock(signature=signed.signature)

    with confirm() as run:
        assert current_mode() == "confirmatory"
        record_days(run)

    start, finish = the_records(locked.fake)
    assert set(start) == START_FIELDS | {"plan_id", "plan_sha256"}
    assert (start["mode"], start["plan_id"]) == ("confirmatory", PLAN_ID)
    assert start["plan_sha256"] == plan_sha256
    assert start["git"] == {"head": SHA, "modified": [], "untracked": []}
    assert start["lock_verified"] is True
    assert set(finish) == FINISH_FIELDS | {"code_check"}
    assert (finish["status"], finish["code_check"]) == ("ok", "passed")
    assert uploaded_daily(locked.fake)
    # Before the lock check only the plan object and the signer are read.
    calls = locked.fake.calls
    probes = [
        i for i, (name, key, _) in enumerate(calls) if key in constants.CANARY_KEYS
    ]
    assert {key for _, key, _ in calls[: probes[0]]} == {
        PLAN_KEY,
        constants.SIGNER_KEY,
    }


def test_refuses_without_a_plan_object(checkout, signed):
    checkout.fake.seed(constants.SIGNER_KEY, signed.signer)
    checkout.write_plan_file(plan_text())

    refused(checkout.fake, "no locked plan")


def test_refuses_a_plan_object_that_is_not_json(locked):
    locked.fake.seed(PLAN_KEY, b"{not json")

    refused(locked.fake, "is not JSON")


def test_refuses_a_plan_id_that_is_not_one(locked):
    before = len(locked.fake.calls)

    refused(locked.fake, "plan id", plan="../exit-v1")

    assert len(locked.fake.calls) == before


def test_refuses_a_plan_whose_signature_fails(locked, signed, monkeypatch):
    # A real signature of the lock at SHA, on an object that names another commit.
    monkeypatch.setattr(signing, "verify", REAL_VERIFY)
    locked.lock(locked_sha=MOVED, signature=signed.signature)

    refused(locked.fake, "does not verify")


def test_refuses_when_no_signer_is_stored(checkout):
    checkout.lock()

    refused(checkout.fake, "no signer key")


@pytest.mark.parametrize(
    ("text", "match"),
    [
        pytest.param(
            plan_text(question="Another question?"), "plan_sha256 differs", id="changed"
        ),
        pytest.param(None, "cannot be read", id="missing"),
    ],
)
def test_refuses_a_plan_file_that_hashes_differently(locked, text, match):
    if text is None:
        (locked.root / PLAN_FILE).unlink()
    else:
        locked.write_plan_file(text)

    refused(locked.fake, match)


@pytest.mark.parametrize("head", [MOVED, None], ids=["another", "unknown"])
def test_refuses_head_other_than_the_locked_sha(locked, head, monkeypatch):
    locked.head = head
    # R24: the calendar is read from the checkout, so only once HEAD is the lock's.
    # Nor are the loaded files compared with a commit the checkout is not at.
    monkeypatch.setattr(sessions, "trading_days", raising(AssertionError("read")))
    monkeypatch.setattr(
        ledger, "_locked_code_problem", raising(AssertionError("compared"))
    )

    refused(locked.fake, "not the locked commit")


@pytest.mark.parametrize(
    "status",
    [
        pytest.param(" M ml/src/confirm_demo/load.py\0", id="modified"),
        pytest.param("?? ml/src/confirm_demo/new.py\0", id="untracked"),
        pytest.param(" M ml/plots/a.png\0?? nightly/src/x.py\0", id="one-of-two"),
        pytest.param(None, id="unknown"),
    ],
)
def test_refuses_a_dirty_tree_but_not_output_paths(locked, status, monkeypatch):
    with monkeypatch.context() as patches:
        # R24: nor is the calendar read, or a file compared, in a tree that is not
        # clean.
        patches.setattr(sessions, "trading_days", raising(AssertionError("read")))
        patches.setattr(
            ledger, "_locked_code_problem", raising(AssertionError("compared"))
        )
        locked.status = status

        refused(locked.fake, "not clean")

    locked.status = (
        " M ml/findings.json\0?? ml/plots/a.png\0?? docs/tmp/b.md\0"
        "?? ml/experiments/c.json\0"
    )
    with confirm() as run:
        record_days(run)

    assert the_records(locked.fake)[1]["status"] == "ok"


def test_refuses_to_start_with_a_module_from_outside_the_checkout(locked, monkeypatch):
    monkeypatch.setattr(ledger, "_foreign_modules", lambda: ("lottery_scoring",))

    refused(locked.fake, "lottery_scoring")


def test_refuses_a_loaded_module_that_is_not_the_locked_code(locked, monkeypatch):
    monkeypatch.setattr(ledger, "_locked_code_problem", REAL_PROBLEM)
    monkeypatch.setattr(ledger, "_repo_modules", lambda: {"ml/a.py": "a" * 40})
    monkeypatch.setattr(cli, "_git_run", lambda *a, **k: ls_tree({"ml/a.py": "b" * 40}))
    # The comparison is made before the calendar is read.
    monkeypatch.setattr(sessions, "trading_days", raising(AssertionError("read")))

    message = refused(locked.fake, "not the locked commit's copy: ml/a.py")

    assert "CRLF" in message


def test_refuses_when_the_code_cannot_be_compared_at_the_start(locked, monkeypatch):
    monkeypatch.setattr(ledger, "_locked_code_problem", REAL_PROBLEM)
    monkeypatch.setattr(cli, "_git_run", raising(cli._GitFailed("git ls-tree failed")))

    refused(locked.fake, "git ls-tree failed")


@pytest.mark.parametrize("operation", ["head_object", "get_object"])
@pytest.mark.parametrize(
    "key", [PLAN_KEY, constants.SIGNER_KEY], ids=["plan", "signer"]
)
def test_a_failed_read_at_the_start_runs_nothing(locked, operation, key):
    error = client_error(500, "InternalError", operation)
    locked.fake.fail_next(operation, error, key=key)

    refused(locked.fake, "R2 (lookup|read) of", kind=LedgerUnavailable)


@pytest.mark.parametrize(
    "window",
    [
        (TUNE[0], TUNE[1]),
        (TUNE[1], HOLDOUT[1]),
        (TUNE[0], None),
        (None, None),
    ],
)
def test_refuses_a_window_other_than_the_plans(locked, window):
    refused(locked.fake, "declared_window must be", declared_window=window)


@pytest.mark.parametrize("seed", [8, None, [7, 7], []])
def test_refuses_seeds_other_than_the_plans(locked, seed):
    refused(locked.fake, "seeds are not the plan's", seed=seed)


def test_no_seed_matches_a_plan_with_none(locked):
    locked.lock(plan_text(seeds=[]))

    with confirm(seed=None) as run:
        record_days(run)

    assert the_records(locked.fake)[0]["seeds"] is None


@pytest.mark.parametrize(
    ("changes", "match"),
    [
        pytest.param({"min_premium": 999999}, "'min_premium' differs", id="changed"),
        pytest.param({"surprise": 424242}, "'surprise' is not", id="extra"),
        pytest.param({"include_puts": ...}, "'include_puts' is missing", id="missing"),
        pytest.param({"top_k": 5.0}, "'top_k' differs", id="float-for-int"),
    ],
)
def test_refuses_params_other_than_the_plans(locked, changes, match):
    params = {**PARAMS, **UNPINNED, **changes}
    params = {key: value for key, value in params.items() if value is not ...}

    message = refused(locked.fake, match, params=params)

    assert not any(value in message for value in ("999999", "424242", "5.0", "True"))


def test_unpinned_params_may_take_any_value(locked):
    for data_dir in ("made/up/one", "made/up/two"):
        with confirm(params={**PARAMS, **UNPINNED, "data_dir": data_dir}) as run:
            record_days(run)

    found = runs(locked.fake, STUDY)
    assert [start["params"]["data_dir"] for start, _ in found] == [
        "made/up/one",
        "made/up/two",
    ]
    assert [finish and finish["status"] for _, finish in found] == ["ok", "ok"]


def test_refuses_when_the_lock_check_fails(locked):
    locked.fake.locked_prefixes = ()  # the canaries can be overwritten

    refused(locked.fake, "lock check failed")


def test_refuses_a_holdout_past_the_calendar(locked):
    tune = (date(2023, 10, 2), date(2023, 12, 29))
    holdout = (date(2024, 1, 8), date(2024, 1, 12))
    locked.lock(plan_text(windows=windows(tune, holdout)))
    before = set(locked.fake.objects)

    with pytest.raises(sessions.CalendarOutOfRange):
        with confirm(declared_window=(tune[0], holdout[1])):
            raise AssertionError("the body ran")

    assert set(locked.fake.objects) == before


def test_child_mode_refuses_a_plan(locked, monkeypatch):
    monkeypatch.setenv(constants.PARENT_RUN_ENV, "20270111T150000000Z-1a2b3c4d")
    before = len(locked.fake.calls)

    refused(locked.fake, "nightly child")

    assert len(locked.fake.calls) == before


# ── variants ────────────────────────────────────────────────────────────────


def test_more_variants_than_max_variants_raises(locked):
    with pytest.raises(LedgerError, match="max_variants is 3"):
        with confirm() as run:
            record_days(run, RIVAL, "a", "b")
            run.variant("a")  # a repeat is not one more
            run.variant("c")

    finish = the_records(locked.fake)[1]
    assert finish["status"] == "error"
    assert [entry["name"] for entry in finish["variants"]] == [RIVAL, "a", "b"]


def test_the_total_cap_holds_for_rivals_too(locked):
    # A plan no lock would write, with more rivals than max_variants.
    rivals = [{"variant": name, "tuning_budget": 0} for name in (RIVAL, "other")]
    locked.lock(plan_text(rivals=rivals, variants={"space": {}, "max_variants": 1}))

    with pytest.raises(LedgerError, match="max_variants is 1"):
        with confirm() as run:
            run.variant(RIVAL)
            run.variant("other")


def test_a_skipped_rival_cannot_free_a_candidate_slot(locked):
    with pytest.raises(LedgerError, match="not rivals"):
        with confirm() as run:
            run.variant("a")
            run.variant("b")
            run.variant("c")

    assert the_records(locked.fake)[1]["status"] == "error"


# ── the daily rows ──────────────────────────────────────────────────────────


def test_a_confirmatory_run_without_daily_ends_error_missing_daily(locked):
    with confirm() as run:
        run.variant(RIVAL)
        run.variant("a")

    finish = the_records(locked.fake)[1]
    assert (finish["status"], finish["error"]["type"]) == ("error", "MissingDaily")
    assert finish["code_check"] == "passed"


@pytest.mark.parametrize(
    ("names", "said"),
    [
        pytest.param(("a",), "the rival 'current-rule' is not", id="no-rival"),
        pytest.param((RIVAL,), "no candidate is", id="no-candidate"),
    ],
)
def test_a_run_missing_a_rival_or_every_candidate_ends_error(locked, names, said):
    with confirm() as run:
        record_days(run, *names, days=SESSIONS[:1])

    finish = the_records(locked.fake)[1]
    assert finish["status"] == "error"
    assert finish["error"]["type"] == verdict.DailyIncomplete.__name__
    assert said in finish["error"]["message"]


@pytest.mark.parametrize(
    ("with_rows", "said"),
    [
        pytest.param("a", "the rival 'current-rule' is not", id="rival"),
        pytest.param(RIVAL, "no candidate is", id="candidate"),
    ],
)
def test_with_no_holdout_a_variant_without_rows_is_missing_too(locked, with_rows, said):
    locked.lock(plan_text(windows=windows(holdout=None)))

    with confirm(declared_window=TUNE) as run:
        run.variant(RIVAL)
        run.variant("a")
        run.add_daily(with_rows, daily([TUNE[0]]))

    finish = the_records(locked.fake)[1]
    assert finish["error"]["type"] == verdict.DailyIncomplete.__name__
    assert said in finish["error"]["message"]
    assert "daily rows" in finish["error"]["message"]


@pytest.mark.parametrize("gapped", ["a", RIVAL])
def test_a_holdout_session_missing_for_one_variant_ends_error_daily_incomplete(
    locked, gapped
):
    with confirm() as run:
        for name in (RIVAL, "a"):
            run.variant(name)
            days = [day for day in SESSIONS if name != gapped or day != SESSIONS[2]]
            run.add_daily(name, daily(days))

    finish = the_records(locked.fake)[1]
    assert finish["status"] == "error"
    assert finish["error"]["type"] == verdict.DailyIncomplete.__name__
    assert f"variant {gapped!r}" in finish["error"]["message"]
    assert "2027-01-06" in finish["error"]["message"]
    assert uploaded_daily(locked.fake)  # its code passed: the rows are kept


# ── the other modes ─────────────────────────────────────────────────────────


def test_exploratory_and_scheduled_records_are_unchanged(checkout, tmp_path):
    with research_run(STUDY, params={}, declared_window=(None, None), seed=None):
        pass
    with scheduled_run(
        STUDY, argv=["a.py"], params={}, attach_root=tmp_path, child_environ={}
    ):
        pass

    found = runs(checkout.fake, STUDY)
    assert [start["mode"] for start, _ in found] == ["exploratory", "scheduled"]
    for start, finish in found:
        assert set(start) == START_FIELDS
        assert finish is not None and set(finish) == FINISH_FIELDS


def test_exploratory_runs_skip_the_code_check(checkout, monkeypatch):
    monkeypatch.setattr(
        ledger, "_locked_code_problem", raising(AssertionError("checked"))
    )

    with research_run(STUDY, params={}, declared_window=(None, None), seed=None):
        pass

    finish = the_records(checkout.fake)[1]
    assert finish["status"] == "ok"
    assert "code_check" not in finish


def test_the_image_modules_do_not_import_plan_or_yaml():
    code = "\n".join(
        [
            "import sys",
            f"sys.path.append({str(ML_ROOT / 'src')!r})",
            "import research_ledger.ledger",
            "names = 'plan signing sessions verdict records family report cli'.split()",
            "found = [f'research_ledger.{name}' for name in names]",
            "found = [name for name in [*found, 'yaml'] if name in sys.modules]",
            "assert not found, found",
        ]
    )

    done = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, check=False
    )

    assert done.returncode == 0, done.stderr


# ── the finish's code check ─────────────────────────────────────────────────


@pytest.mark.parametrize("rows", [True, False], ids=["rows", "no-rows"])
def test_a_failed_code_check_ends_the_run_error_code_not_locked(
    locked, rows, monkeypatch
):
    asked = from_the_finish(monkeypatch, lambda sha: "made-up reason")

    with confirm() as run:
        if rows:
            record_days(run)

    assert asked == [SHA, SHA]  # once at the start, once at the finish
    finish = the_records(locked.fake)[1]
    assert (finish["status"], finish["error"]["type"]) == ("error", "CodeNotLocked")
    assert finish["code_check"] == "failed: made-up reason"
    assert finish["attachments"] == []
    assert not uploaded_daily(locked.fake)


@pytest.mark.parametrize(
    "error",
    [cli._GitFailed("git ls-tree failed"), OSError("made up"), TypeError("made up")],
    ids=["git", "os", "type"],
)
def test_a_code_check_that_cannot_run_still_writes_the_finish(
    locked, error, monkeypatch, capsys
):
    from_the_finish(monkeypatch, REAL_PROBLEM)
    monkeypatch.setattr(cli, "_git_run", raising(error))

    with confirm() as run:
        record_days(run)

    finish = the_records(locked.fake)[1]
    assert (finish["status"], finish["error"]["type"]) == ("error", "CodeNotLocked")
    assert finish["code_check"] == f"could not check: {type(error).__name__}"
    assert not uploaded_daily(locked.fake)
    # The record names only the type; a ledger error's own words reach the terminal.
    printed = capsys.readouterr().err
    assert ("the code check could not run" in printed) == isinstance(error, LedgerError)
    said = "the code check could not run: 'git ls-tree failed'"
    assert (said in printed) == isinstance(error, LedgerError)


def test_the_reason_reaches_the_terminal_on_one_safe_line(locked, monkeypatch, capsys):
    # git's words are outside text: a colour code, a new line and a bidi override.
    error = cli._GitFailed("fatal: \x1b[31mmade\nup\u202e words")
    from_the_finish(monkeypatch, raising(error))

    with confirm() as run:
        record_days(run)

    printed = capsys.readouterr().err
    [line] = [row for row in printed.split("\n") if "could not run" in row]
    assert line.endswith(r"'fatal: \x1b[31mmade\nup\u202e words'")
    assert "\x1b" not in printed and "\u202e" not in printed


def test_the_reason_never_prints_a_secret(locked, monkeypatch, capsys):
    secret = "made-up-secret-value-0123"
    known = {secret: "MADE_UP_TOKEN"}  # the value, then the variable that held it
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: known)
    from_the_finish(monkeypatch, raising(cli._GitFailed(f"git said {secret}")))

    with confirm() as run:
        record_days(run)

    printed = capsys.readouterr().err
    assert secret not in printed and "MADE_UP_TOKEN" in printed


def test_a_reason_that_cannot_be_printed_costs_no_finish(locked, monkeypatch):
    real_say = ledger._say

    def say(text: str) -> None:
        if "could not run" in text:
            raise OSError("made-up closed stream")
        real_say(text)

    monkeypatch.setattr(ledger, "_say", say)
    from_the_finish(monkeypatch, raising(cli._GitFailed("git ls-tree failed")))

    with confirm() as run:
        record_days(run)

    assert the_records(locked.fake)[1]["code_check"] == "could not check: _GitFailed"


def test_an_interrupt_during_the_code_check_still_writes_the_finish(
    locked, monkeypatch
):
    from_the_finish(monkeypatch, raising(KeyboardInterrupt()))

    with pytest.raises(KeyboardInterrupt):
        with confirm() as run:
            record_days(run)

    assert current_mode() is None
    finish = the_records(locked.fake)[1]
    assert finish["code_check"] == "could not check: KeyboardInterrupt"
    assert finish["status"] == "error"


def test_a_body_that_raises_still_records_the_code_check(locked):
    with pytest.raises(ValueError, match="the study broke"):
        with confirm():
            raise ValueError("the study broke")

    finish = the_records(locked.fake)[1]
    assert finish["error"] == {"type": "ValueError", "message": "the study broke"}
    assert finish["code_check"] == "passed"


# ── the code check's helpers, over the real checkout ────────────────────────


def blob_of(path: str) -> str:
    data = (constants.REPO_ROOT / path).read_bytes()
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def ls_tree(blobs: dict[str, str]) -> bytes:
    """What `git ls-tree -z` prints for these files."""
    return b"".join(
        f"100644 blob {blob}\t{path}".encode() + b"\0" for path, blob in blobs.items()
    )


def agreeing(*args: str, timeout: float) -> bytes:
    """An `ls-tree` that holds every asked path as it is on disk."""
    assert args[0] == "ls-tree", args
    return ls_tree({path: blob_of(path) for path in args[args.index("--") + 1 :]})


@pytest.mark.parametrize(
    "held",
    [
        pytest.param({"ml/a.py": "a" * 40, "ml/b.py": "c" * 40}, id="changed"),
        pytest.param({"ml/a.py": "a" * 40}, id="absent"),
    ],
)
def test_a_module_changed_since_the_lock_is_named(held, monkeypatch):
    calls: list[tuple[str, ...]] = []

    def canned(*args: str, timeout: float) -> bytes:
        calls.append(args)
        return ls_tree(held)

    loaded = {"ml/a.py": "a" * 40, "ml/b.py": "b" * 40}
    monkeypatch.setattr(ledger, "_repo_modules", lambda: loaded)
    monkeypatch.setattr(ledger, "_foreign_modules", lambda: ())
    monkeypatch.setattr(cli, "_git_run", canned)

    problem = ledger._locked_code_problem(SHA)

    assert problem is not None and "ml/b.py" in problem and "ml/a.py" not in problem
    assert calls == [("ls-tree", "-z", SHA, "--", "ml/a.py", "ml/b.py")]


def test_a_module_from_outside_the_checkout_is_named(monkeypatch, tmp_path):
    outside = types.ModuleType("made_up_outside")
    outside.__file__ = str(tmp_path / "made_up_outside.py")
    monkeypatch.setitem(sys.modules, "made_up_outside", outside)
    # A frozen or built-in module's file can be a name and not a path.
    frozen = types.ModuleType("made_up_frozen")
    frozen.__file__ = "<frozen made_up_frozen>"
    monkeypatch.setitem(sys.modules, "made_up_frozen", frozen)
    # From here such a name, read as a path, would lie outside the checkout.
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(cli, "_git_run", agreeing)

    assert ledger._foreign_modules() == ("made_up_outside",)
    problem = ledger._locked_code_problem(SHA)

    assert problem is not None and "made_up_outside" in problem
    assert str(tmp_path) not in problem and tmp_path.name not in problem


def test_a_loaded_module_whose_file_cannot_be_read_is_named(monkeypatch):
    # One file removed after its import (an OSError on the read), and one whose
    # read raises ValueError, as a NUL in the name does on Windows.
    for name in ("made_up_gone", "made_up_nul"):
        module = types.ModuleType(name)
        module.__file__ = str(constants.REPO_ROOT / "ml" / "src" / f"{name}.py")
        monkeypatch.setitem(sys.modules, name, module)
    real = Path.read_bytes

    def read_bytes(path):
        if path.name == "made_up_nul.py":
            raise ValueError("embedded null character")
        return real(path)

    monkeypatch.setattr(Path, "read_bytes", read_bytes)
    # A name that is not a path is no missing file, even read from in the checkout.
    frozen = types.ModuleType("made_up_frozen")
    frozen.__file__ = "<frozen made_up_frozen>"
    monkeypatch.setitem(sys.modules, "made_up_frozen", frozen)
    monkeypatch.chdir(constants.REPO_ROOT)
    monkeypatch.setattr(cli, "_git_run", agreeing)

    assert ledger._foreign_modules() == ()
    unread = ["ml/src/made_up_gone.py", "ml/src/made_up_nul.py"]
    assert ledger._locked_code_problem(SHA) == f"cannot be read: {', '.join(unread)}"
    # The finish's `modules` lists what was hashed, and scanning does not raise.
    assert not set(unread) & set(ledger._repo_modules())


class _Unreadable(types.ModuleType):
    """A lazy module that raises when asked where it came from."""

    def __getattr__(self, name: str) -> Any:
        if name == "__file__":
            raise RuntimeError("made-up lazy import failure")
        raise AttributeError(name)


def test_a_file_that_cannot_be_placed_counts_as_foreign(monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "made_up_lazy", _Unreadable("made_up_lazy"))
    broken = types.ModuleType("made_up_broken")
    broken.__file__ = str(tmp_path / "made_up_broken.py")
    monkeypatch.setitem(sys.modules, "made_up_broken", broken)
    real = ledger._inside_a_root

    def fails_for_one(path, roots):
        if path.name == "made_up_broken.py":
            raise OSError("made-up failure")
        return real(path, roots)

    monkeypatch.setattr(ledger, "_inside_a_root", fails_for_one)

    # The lazy module is passed over; a file that cannot be placed is not let in.
    assert ledger._foreign_modules() == ("made_up_broken",)


def test_a_failed_ls_tree_raises(monkeypatch):
    monkeypatch.setattr(cli, "_git_run", raising(cli._GitFailed("git ls-tree failed")))

    with pytest.raises(cli._GitFailed):
        ledger._locked_code_problem(SHA)


def test_this_process_passes_the_code_check(monkeypatch):
    monkeypatch.setattr(cli, "_git_run", agreeing)

    assert ledger._foreign_modules() == ()
    assert ledger._locked_code_problem(SHA) is None
