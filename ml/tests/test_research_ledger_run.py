"""`research_run`: a start record before the body and a finish record after it.

Every test runs the real helper and the real `LedgerStore` against the in-memory
`ledger_fakes.FakeS3`; the conftest's autouse `ledger_store` fixture makes
`open_store` return it, and the `fake` fixture below hands it out. A test that
makes a lock probe fail patches `research_ledger.store.time.sleep`, so none sleeps.
`research_ledger.redact.secret_values` is patched to return nothing in every test,
so the real environment never reaches a record; a test that needs a secret sets
its own. Every secret, path and name here is made up. Nothing reaches R2.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import platform
import re
import socket
import stat
import subprocess
import sys
import types
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import polars as pl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from ledger_fakes import (
    FakeS3,
    client_error,
    make_store,
)

from research_ledger import constants, ledger, redact, registry, store
from research_ledger.ledger import (
    AttachmentTooLarge,
    LedgerWindowError,
    current_mode,
    research_run,
    scheduled_run,
)
from research_ledger.redact import SecretInAttachment
from research_ledger.store import LedgerError, LedgerUnavailable

ML_ROOT = Path(__file__).resolve().parents[1]
STUDY = "demo-study"
START_KEY = "research-ledger/runs/demo-study/*/start.json"
FINISH_KEY = "research-ledger/runs/demo-study/*/finish.json"
SECRET = "sk-demo-1234567890"
SECRETS = {SECRET: "DEMO_API_KEY"}
NUMERIC_SECRETS = {"12345678": "DEMO_PIN", "1234.5678": "DEMO_RATIO"}
FINISH_NOTE = (
    "research-ledger: finish.json was not written ({name}); "
    "the run will show as abandoned"
)
REAL_SECRET_VALUES = redact.secret_values
REAL_OPEN_STORE = store.open_store


def register(monkeypatch: pytest.MonkeyPatch, slug: str) -> None:
    """Put a made-up study in the registry for this test, which refuses any other."""
    study = registry.Study(slug=slug, entry_files=(), modules=(), make_targets=())
    monkeypatch.setitem(registry.STUDIES, slug, study)


@pytest.fixture(autouse=True)
def demo_study_is_registered(monkeypatch: pytest.MonkeyPatch) -> None:
    register(monkeypatch, STUDY)


@pytest.fixture(autouse=True)
def no_secrets(monkeypatch: pytest.MonkeyPatch) -> None:
    """The real environment holds secrets; none of them may reach these records."""
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: {})


# The names of the operating system that a subprocess (`git`) needs. All of them are
# non-secret names, so their values are never taken for secrets.
OS_ENVIRONMENT_NAMES = (
    "PATH",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "COMSPEC",
    "HOME",
    "USERPROFILE",
    "TEMP",
    "TMP",
    "TMPDIR",
)


@pytest.fixture
def fixed_environment(monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    """`os.environ` with only the operating system's names, for a test that runs the
    real secret scan (`REAL_SECRET_VALUES`).

    Without it the scan would read the environment of whoever runs the test, and the
    test would see that machine's secrets, or fail on a value another setup holds. A
    test adds what it needs with `monkeypatch.setenv`, which this dict takes.
    """
    kept = {
        name: os.environ[name] for name in OS_ENVIRONMENT_NAMES if name in os.environ
    }
    monkeypatch.setattr(os, "environ", kept)
    return kept


@pytest.fixture
def fake(ledger_store) -> FakeS3:
    """The conftest's in-memory ledger for this test."""
    return ledger_store.client


def use_secrets(monkeypatch: pytest.MonkeyPatch, secrets: dict[str, str]) -> None:
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: secrets)


def run_block(study: str = STUDY, **overrides: Any):
    kwargs: dict[str, Any] = {
        "params": {},
        "declared_window": (None, None),
        "seed": None,
    }
    kwargs.update(overrides)
    return research_run(study, **kwargs)


def stored_runs(fake: FakeS3, study: str = STUDY) -> dict[str, dict[str, Any]]:
    """run_id -> {"start": record, "finish": record} for what the fake holds."""
    prefix = f"research-ledger/runs/{study}/"
    found: dict[str, dict[str, Any]] = {}
    for key, stored in fake.objects.items():
        if key.startswith(prefix):
            run_id, _, name = key[len(prefix) :].partition("/")
            if name in ("start.json", "finish.json"):  # not the run's files/
                found.setdefault(run_id, {})[name.removesuffix(".json")] = json.loads(
                    stored.body
                )
    return found


def sole_run(fake: FakeS3) -> tuple[str, dict[str, Any]]:
    found = stored_runs(fake)
    assert len(found) == 1, sorted(found)
    return next(iter(found.items()))


def start_of(fake: FakeS3) -> dict[str, Any]:
    return sole_run(fake)[1]["start"]


def finish_of(fake: FakeS3) -> dict[str, Any]:
    return sole_run(fake)[1]["finish"]


def window_of(fake: FakeS3) -> dict[str, str] | None:
    return finish_of(fake)["observed_window"]


def canonical(record: Any) -> bytes:
    return json.dumps(
        record,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def blob_sha1(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()  # noqa: S324


def git_head(root: Path) -> str:
    return subprocess.run(
        ["git", "-C", str(root), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


# ── the two records ─────────────────────────────────────────────────────────


def test_a_run_writes_start_before_the_body_and_finish_after(fake, monkeypatch):
    monkeypatch.setenv("CLAUDECODE", "1")
    monkeypatch.setenv("RAILWAY_DEPLOYMENT_ID", "dep-made-up")
    monkeypatch.setattr(sys, "argv", ["study.py", "--k", "1"])
    before = datetime.now(UTC)
    inside: dict[str, Any] = {}

    with run_block(
        params={"k": 1, "out": Path("reports") / "x.md", "label": "café"},
        declared_window=("2026-01-02", date(2026, 2, 3)),
        seed=[1, 2],
    ) as run:
        inside["keys"] = sorted(k for k in fake.objects if "/runs/demo-study/" in k)
        inside["run_id"] = run.run_id
        inside["mode"] = (run.study, run.mode)

    after = datetime.now(UTC)
    run_id = inside["run_id"]
    base = f"research-ledger/runs/demo-study/{run_id}/"
    assert inside["keys"] == [base + "start.json"]
    assert inside["mode"] == (STUDY, "exploratory")
    assert sorted(k for k in fake.objects if "/runs/demo-study/" in k) == [
        base + "finish.json",
        base + "start.json",
    ]

    start, finish = sole_run(fake)[1]["start"], sole_run(fake)[1]["finish"]
    assert set(start) == {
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
    assert start["schema"] == constants.SCHEMA_VERSION
    assert (start["run_id"], start["study"], start["mode"]) == (
        run_id,
        STUDY,
        "exploratory",
    )
    assert start["argv"] == ["study.py", "--k", "1"]
    assert start["params"] == {"k": 1, "out": "reports/x.md", "label": "café"}
    assert start["declared_window"] == {"start": "2026-01-02", "end": "2026-02-03"}
    assert start["seeds"] == [1, 2]
    assert set(start["git"]) == {"head", "modified", "untracked"}
    assert start["python"] == platform.python_version()
    assert start["hostname"] == socket.gethostname()
    assert start["claudecode"] == "1"
    assert start["railway_deployment_id"] == "dep-made-up"
    assert start["lock_verified"] is True

    assert set(finish) == {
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
    assert finish["schema"] == constants.SCHEMA_VERSION
    assert (finish["run_id"], finish["study"], finish["status"]) == (
        run_id,
        STUDY,
        "ok",
    )
    assert finish["error"] is None
    assert finish["metrics"] == {}
    assert finish["variants"] == []
    assert finish["observed_window"] is None
    assert finish["attachments"] == []
    assert all(
        re.fullmatch(r"[0-9a-f]{40}", digest) for digest in finish["modules"].values()
    )

    # The id is the start time to the millisecond, then four random bytes.
    assert constants.RUN_ID_RE.fullmatch(run_id)
    stamp = datetime.strptime(run_id[:18], "%Y%m%dT%H%M%S%f").replace(tzinfo=UTC)
    floor = before.replace(microsecond=before.microsecond // 1000 * 1000)
    assert floor <= stamp <= after
    moment = r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"
    assert re.fullmatch(moment, start["client_time_utc"])
    assert re.fullmatch(moment, finish["client_time_utc"])
    assert start["client_time_utc"][:-1] == stamp.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]
    assert start["client_time_utc"] <= finish["client_time_utc"]

    # Both are canonical JSON written once, with the checksum the store keeps.
    for name in ("start.json", "finish.json"):
        stored = fake.objects[base + name]
        assert stored.body == canonical(json.loads(stored.body))
        assert stored.content_type == "application/json"
        assert stored.metadata == {"sha256": hashlib.sha256(stored.body).hexdigest()}
        assert "café".encode() in fake.objects[base + "start.json"].body
    puts = [c for c in fake.calls if c[0] == "put_object" and c[1].startswith(base)]
    assert [c[2]["IfNoneMatch"] for c in puts] == ["*", "*"]
    assert [c[1] for c in puts] == [base + "start.json", base + "finish.json"]


def test_optional_environment_fields_are_null_when_absent(fake, monkeypatch):
    monkeypatch.delenv("CLAUDECODE", raising=False)
    monkeypatch.delenv("RAILWAY_DEPLOYMENT_ID", raising=False)

    with run_block():
        pass

    start = start_of(fake)
    assert start["claudecode"] is None
    assert start["railway_deployment_id"] is None
    assert start["seeds"] is None
    assert start["declared_window"] == {"start": None, "end": None}


@pytest.mark.parametrize(
    ("seed", "seeds"),
    [
        pytest.param(7, [7], id="int"),
        pytest.param(np.int64(7), [7], id="numpy int"),
        pytest.param((1, 2), [1, 2], id="tuple"),
        pytest.param([np.int32(3)], [3], id="list of numpy ints"),
        pytest.param([], [], id="empty"),
    ],
)
def test_seeds_are_recorded_as_a_list(fake, seed, seeds):
    with run_block(seed=seed):
        pass

    assert start_of(fake)["seeds"] == seeds


def test_a_start_write_failure_raises_before_the_body_runs(fake):
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=START_KEY
    )
    ran = []

    with pytest.raises(LedgerUnavailable), run_block():
        ran.append(True)

    assert ran == []
    assert stored_runs(fake) == {}
    assert current_mode() is None


# ── status ──────────────────────────────────────────────────────────────────

STATUS_CASES = [
    pytest.param(None, "ok", None, id="return"),
    pytest.param(ValueError("boom"), "error", ("ValueError", "boom"), id="ValueError"),
    pytest.param(
        KeyboardInterrupt(),
        "interrupted",
        ("KeyboardInterrupt", ""),
        id="KeyboardInterrupt",
    ),
    pytest.param(SystemExit(0), "ok", None, id="SystemExit(0)"),
    pytest.param(SystemExit(None), "ok", None, id="SystemExit(None)"),
    pytest.param(SystemExit(3), "error", ("SystemExit", "3"), id="SystemExit(3)"),
    pytest.param(
        SystemExit("No fires found"),
        "error",
        ("SystemExit", "No fires found"),
        id="SystemExit(text)",
    ),
]


@pytest.mark.parametrize(("error", "status", "cause"), STATUS_CASES)
def test_status_follows_how_the_body_ended(fake, error, status, cause):
    if error is None:
        with run_block():
            pass
    else:
        with pytest.raises(type(error)) as raised, run_block():
            raise error
        assert raised.value is error

    finish = finish_of(fake)
    assert finish["status"] == status
    expected = None if cause is None else {"type": cause[0], "message": cause[1]}
    assert finish["error"] == expected


def test_the_finished_line_names_the_status(fake, capsys):
    with pytest.raises(ValueError), run_block():
        raise ValueError("boom")

    run_id = sole_run(fake)[0]
    assert capsys.readouterr().err.splitlines() == [
        f"research-ledger: run {run_id} started (demo-study, exploratory)",
        f"research-ledger: run {run_id} finished (error)",
    ]


def test_the_error_message_is_redacted(fake, monkeypatch):
    use_secrets(monkeypatch, SECRETS)

    with pytest.raises(RuntimeError), run_block():
        raise RuntimeError(f"upstream refused {SECRET} twice")

    assert finish_of(fake)["error"] == {
        "type": "RuntimeError",
        "message": "upstream refused [redacted:DEMO_API_KEY] twice",
    }
    assert all(SECRET.encode() not in stored.body for stored in fake.objects.values())


def test_a_long_error_message_is_cut_to_2000_characters(fake):
    with pytest.raises(ValueError), run_block():
        raise ValueError("x" * 5000)

    assert finish_of(fake)["error"]["message"] == "x" * 2000


def test_a_secret_at_the_cut_is_redacted_before_the_message_is_shortened(
    fake, monkeypatch
):
    use_secrets(monkeypatch, SECRETS)

    with pytest.raises(ValueError), run_block():
        raise ValueError("x" * 1990 + SECRET + " and more")

    message = finish_of(fake)["error"]["message"]
    assert len(message) == 2000
    assert message == "x" * 1990 + "[redacted:"
    assert "sk-demo" not in message


# ── start: the lock check ───────────────────────────────────────────────────


def test_a_failed_lock_check_is_recorded_and_warned(monkeypatch, capsys):
    ledger_unlocked, fake_unlocked = make_store(locked_prefixes=())
    monkeypatch.setattr("research_ledger.store.open_store", lambda: ledger_unlocked)
    monkeypatch.setattr("research_ledger.envfiles.read_env_files", lambda: [])
    ran = []

    with run_block():
        ran.append(True)

    assert ran == [True]
    assert start_of(fake_unlocked)["lock_verified"] is False
    assert finish_of(fake_unlocked)["status"] == "ok"
    run_id = sole_run(fake_unlocked)[0]
    assert capsys.readouterr().err.splitlines() == [
        "research-ledger: WARNING the lock check failed: ledger objects can be "
        "overwritten (run verify-lock)",
        f"research-ledger: run {run_id} started (demo-study, exploratory)",
        f"research-ledger: run {run_id} finished (ok)",
    ]


def test_a_lock_check_that_cannot_complete_refuses_the_run(fake, monkeypatch):
    monkeypatch.setattr("research_ledger.store.time.sleep", lambda seconds: None)
    fake.fail_next(
        "put_object",
        client_error(500, "InternalError", "PutObject"),
        times=3,
        key=constants.CANARY_KEYS[0],
    )
    ran = []

    with pytest.raises(LedgerUnavailable), run_block():
        ran.append(True)

    assert ran == []
    assert stored_runs(fake) == {}
    assert current_mode() is None


# ── start: validation and order ─────────────────────────────────────────────


class Steps:
    """Record which of the three start steps ran, in order."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.order: list[str] = []
        self.ledger = store.open_store()  # the `fake` fixture's store
        monkeypatch.setattr("research_ledger.redact.secret_values", self._secrets)
        monkeypatch.setattr("research_ledger.store.open_store", self._open)
        monkeypatch.setattr("research_ledger.store.check_lock", self._lock)

    def _secrets(self):
        self.order.append("secrets")
        return {}

    def _open(self):
        self.order.append("open")
        return self.ledger

    def _lock(self, _ledger):
        self.order.append("lock")
        return True


def test_start_steps_run_in_the_documented_order(fake, monkeypatch):
    steps = Steps(monkeypatch)

    with run_block():
        assert steps.order == ["secrets", "open", "lock"]


UNREGISTERED = "not-in-the-registry"
REGISTRY_MESSAGE = (
    f"study {UNREGISTERED} is not in research_ledger.registry.STUDIES; "
    "register it in the commit that wires it"
)


def unregistered_run(entry: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """The three ways a run starts, each for the slug no registry entry names.

    The child's parent id is malformed on purpose: the registry answers before the
    child reads it.
    """
    if entry == "research_run":
        return run_block(UNREGISTERED)
    if entry == "scheduled_run":
        return scheduled_run(
            UNREGISTERED,
            argv=["nightly.py"],
            params={},
            attach_root=tmp_path,
            child_environ={},
        )
    monkeypatch.setenv(constants.PARENT_RUN_ENV, "not a run id")
    monkeypatch.setenv(constants.CHILD_SUMMARY_ENV, str(tmp_path / "child.json"))
    return run_block(UNREGISTERED)


@pytest.mark.parametrize("entry", ["research_run", "scheduled_run", "child mode"])
def test_an_unregistered_study_is_refused_before_any_write(
    fake, monkeypatch, tmp_path, entry
):
    steps = Steps(monkeypatch)
    ran = []

    with (
        pytest.raises(LedgerError) as raised,
        unregistered_run(entry, monkeypatch, tmp_path),
    ):
        ran.append(True)

    assert str(raised.value) == REGISTRY_MESSAGE
    assert ran == []
    # Before the secret scan, the store and the lock check, which puts a canary
    # under runs/: nothing was called, so no put reached runs/.
    assert steps.order == []
    assert [c for c in fake.calls if c[0] == "put_object" and "/runs/" in c[1]] == []
    assert fake.calls == []
    assert not (tmp_path / "child.json").exists()
    assert current_mode() is None


BAD_INPUT = [
    pytest.param({"study": ""}, LedgerError, id="empty slug"),
    pytest.param({"study": "Bad"}, LedgerError, id="upper-case slug"),
    pytest.param({"study": "has space"}, LedgerError, id="slug with a space"),
    pytest.param({"study": "-lead"}, LedgerError, id="slug with a leading dash"),
    pytest.param({"study": "under_score"}, LedgerError, id="slug with an underscore"),
    pytest.param({"study": "demo-study\n"}, LedgerError, id="slug with a newline"),
    pytest.param({"study": None}, LedgerError, id="slug that is not text"),
    pytest.param(
        {"declared_window": ("2026-02-03", "2026-01-02")},
        LedgerError,
        id="window start after end",
    ),
    pytest.param(
        {"declared_window": (date(2026, 2, 3), "2026-02-02")},
        LedgerError,
        id="window start after end (date and text)",
    ),
    pytest.param({"declared_window": ("2026-01-02",)}, LedgerError, id="one end"),
    pytest.param(
        {"declared_window": "2026-01-02.."}, LedgerError, id="text for a window"
    ),
    pytest.param(
        {"declared_window": ("not-a-date", None)}, LedgerError, id="start not a date"
    ),
    pytest.param({"declared_window": (None, 5)}, LedgerError, id="end is a number"),
    pytest.param(
        {"declared_window": (float("nan"), None)}, LedgerError, id="start is NaN"
    ),
    pytest.param({"params": {"x": b"bytes"}}, TypeError, id="params with bytes"),
    pytest.param({"params": [1, 2]}, TypeError, id="params that is not a mapping"),
    pytest.param({"params": None}, TypeError, id="params None"),
    pytest.param({"params": {"x": object()}}, TypeError, id="params with an object"),
    pytest.param({"seed": "7"}, TypeError, id="seed text"),
    pytest.param({"seed": 1.5}, TypeError, id="seed float"),
    pytest.param({"seed": True}, TypeError, id="seed bool"),
    pytest.param({"seed": [1, "a"]}, TypeError, id="seed list with text"),
]


@pytest.mark.parametrize(("overrides", "error"), BAD_INPUT)
def test_invalid_input_is_refused_before_anything_else_runs(
    fake, monkeypatch, overrides, error
):
    steps = Steps(monkeypatch)
    overrides = dict(overrides)
    study = overrides.pop("study", STUDY)
    ran = []

    with pytest.raises(error), run_block(study, **overrides):
        ran.append(True)

    assert ran == []
    assert steps.order == []
    assert fake.calls == []
    assert current_mode() is None


@pytest.mark.parametrize(
    "window",
    [
        pytest.param((None, None), id="open"),
        pytest.param(("2026-01-02", "2026-01-02"), id="one day"),
        pytest.param((date(2026, 1, 2), "2026-02-03T10:00:00"), id="date and text"),
        pytest.param((None, pd.Timestamp("2026-02-03")), id="open start"),
    ],
)
def test_a_valid_window_is_accepted(fake, window):
    with run_block(declared_window=window):
        pass

    assert finish_of(fake)["status"] == "ok"


def test_a_window_end_that_is_a_zoned_time_is_recorded_as_its_new_york_date(fake):
    zoned = datetime(2026, 3, 2, 1, 0, tzinfo=UTC)  # 20:00 on 2026-03-01 in New York

    with run_block(declared_window=(None, zoned)):
        pass

    assert start_of(fake)["declared_window"] == {"start": None, "end": "2026-03-01"}


@pytest.mark.parametrize(
    "failing",
    [
        pytest.param("secret_values", id="secret scan"),
        pytest.param("open_store", id="open store"),
    ],
)
def test_a_start_step_that_cannot_run_raises_before_the_body(
    fake, monkeypatch, failing
):
    def refuse(*args, **kwargs):
        raise LedgerUnavailable(f"{failing} refused")

    target = (
        "research_ledger.redact.secret_values"
        if failing == "secret_values"
        else "research_ledger.store.open_store"
    )
    monkeypatch.setattr(target, refuse)
    ran = []

    with pytest.raises(LedgerUnavailable, match=failing), run_block():
        ran.append(True)

    assert ran == []
    assert fake.calls == []
    assert current_mode() is None


@pytest.mark.usefixtures("fixed_environment")
def test_an_env_file_that_cannot_be_read_refuses_the_run_before_the_body(
    fake, monkeypatch
):
    """The real secret scan, with the env-file reader failing as it does on an
    unclosed line or a git failure in a linked worktree."""
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)

    def unreadable():
        raise LedgerUnavailable("an env file has a line that cannot be read")

    monkeypatch.setattr("research_ledger.envfiles.read_env_files", unreadable)
    ran = []

    with pytest.raises(LedgerUnavailable, match="cannot be read"), run_block():
        ran.append(True)

    assert ran == []
    assert fake.calls == []
    assert current_mode() is None


def test_the_real_store_is_refused_in_a_test_before_the_body_runs(fake, monkeypatch):
    monkeypatch.setattr("research_ledger.store.open_store", REAL_OPEN_STORE)
    ran = []

    with pytest.raises(LedgerUnavailable, match="may not open the real ledger"):
        with run_block():
            ran.append(True)

    assert ran == []
    assert fake.calls == []


# ── start: secrets ──────────────────────────────────────────────────────────


def test_params_and_argv_are_normalised_then_redacted(fake, monkeypatch):
    use_secrets(monkeypatch, SECRETS)
    monkeypatch.setattr(sys, "argv", ["study.py", f"--key={SECRET}"])

    with run_block(
        params={
            "out": Path("reports") / f"{SECRET}.md",
            "when": datetime(2026, 3, 1, 10, 0),
            "n": np.int64(4),
            "ratio": np.float64("nan"),
            "nested": {"day": date(2026, 3, 1), "keys": (SECRET, 1)},
        }
    ):
        pass

    start = start_of(fake)
    assert start["argv"] == ["study.py", "--key=[redacted:DEMO_API_KEY]"]
    assert start["params"] == {
        "out": "reports/[redacted:DEMO_API_KEY].md",
        "when": "2026-03-01T10:00:00",
        "n": 4,
        "ratio": None,
        "nested": {"day": "2026-03-01", "keys": ["[redacted:DEMO_API_KEY]", 1]},
    }
    assert all(SECRET.encode() not in stored.body for stored in fake.objects.values())


@pytest.mark.usefixtures("fixed_environment")
def test_secrets_come_from_the_environment_through_redact_secret_values(
    fake, monkeypatch
):
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    monkeypatch.setenv("DEMO_STUDY_TOKEN", "tok-1234567890-demo")

    with run_block(params={"note": "uses tok-1234567890-demo here"}):
        pass

    assert start_of(fake)["params"] == {"note": "uses [redacted:DEMO_STUDY_TOKEN] here"}


@pytest.fixture
def machine_secret(monkeypatch: pytest.MonkeyPatch) -> str:
    """A secret in the real `os.environ`, set before `fixed_environment` replaces it."""
    monkeypatch.setenv("MACHINE_ONLY_TOKEN", "machine-token-5566-qq")
    return "machine-token-5566-qq"


def test_the_fixed_environment_hides_what_the_machine_holds(
    machine_secret, fixed_environment
):
    assert "MACHINE_ONLY_TOKEN" not in os.environ
    assert machine_secret not in REAL_SECRET_VALUES()
    # pytest itself writes this one name into `os.environ` while a test runs
    assert set(fixed_environment) - {"PYTEST_CURRENT_TEST"} <= set(OS_ENVIRONMENT_NAMES)


@pytest.mark.parametrize(
    ("params", "name"),
    [
        pytest.param({"pin": 12345678}, "DEMO_PIN", id="int"),
        pytest.param({"pin": 9912345678}, "DEMO_PIN", id="int holding the secret"),
        pytest.param({"ratio": 1234.5678}, "DEMO_RATIO", id="float"),
        pytest.param({"deep": [{"pin": 12345678}]}, "DEMO_PIN", id="nested"),
    ],
)
def test_a_number_equal_to_a_secret_is_refused_by_name_before_the_body_runs(
    fake, monkeypatch, params, name
):
    use_secrets(monkeypatch, NUMERIC_SECRETS)
    ran = []

    with pytest.raises(LedgerError, match=name) as raised, run_block(params=params):
        ran.append(True)

    assert ran == []
    assert type(raised.value) is LedgerError
    for secret in NUMERIC_SECRETS:
        assert secret not in str(raised.value)
    assert stored_runs(fake) == {}
    assert current_mode() is None


def test_a_numeric_dict_key_equal_to_a_secret_is_redacted_as_text(fake, monkeypatch):
    use_secrets(monkeypatch, NUMERIC_SECRETS)

    with run_block() as run:
        run.metrics({12345678: 1})

    assert finish_of(fake)["metrics"] == {"[redacted:DEMO_PIN]": 1}


def test_a_study_slug_that_holds_a_secret_is_refused_by_name(fake, monkeypatch):
    # Registered, so the run reaches the secret scan that refuses it.
    register(monkeypatch, "demosecretvalue1")
    use_secrets(monkeypatch, {"demosecretvalue1": "DEMO_SLUG_TOKEN"})
    ran = []

    with (
        pytest.raises(LedgerError, match="DEMO_SLUG_TOKEN") as raised,
        run_block("demosecretvalue1"),
    ):
        ran.append(True)

    assert ran == []
    assert "demosecretvalue1" not in str(raised.value)
    assert fake.objects.keys() == set(constants.CANARY_KEYS)


@pytest.mark.parametrize(
    "place",
    [
        pytest.param("value", id="string value"),
        pytest.param("key", id="dict key"),
        pytest.param("list", id="list item"),
        pytest.param("int", id="int"),
        pytest.param("float", id="float"),
    ],
)
def test_the_backstop_refuses_a_secret_that_survives_redaction(
    fake, monkeypatch, place
):
    """With redaction switched off, the scan of the finished bytes is what stops it."""
    use_secrets(monkeypatch, {**SECRETS, **NUMERIC_SECRETS})
    monkeypatch.setattr("research_ledger.redact.redact", lambda value, secrets: value)
    record = {
        "value": {"note": f"see {SECRET}"},
        "key": {SECRET: 1},
        "list": {"items": ["fine", f"{SECRET}!"]},
        "int": {"n": 12345678},
        "float": {"n": 1234.5678},
    }[place]
    name = {"int": "DEMO_PIN", "float": "DEMO_RATIO"}.get(place, "DEMO_API_KEY")
    key = "research-ledger/runs/demo-study/20261222T231500123Z-1a2b3c4d/start.json"

    with pytest.raises(LedgerError, match=name) as raised:
        ledger.put_record(store.open_store(), key, record, redact.secret_values())

    assert type(raised.value) is LedgerError
    for secret in (*SECRETS, *NUMERIC_SECRETS):
        assert secret not in str(raised.value)
    assert key not in fake.objects


def test_a_secret_found_at_finish_ends_a_clean_run_with_a_ledger_error(
    fake, monkeypatch, capsys
):
    use_secrets(monkeypatch, NUMERIC_SECRETS)

    with pytest.raises(LedgerError, match="DEMO_PIN") as raised, run_block() as run:
        run.metrics({"count": 12345678})

    assert type(raised.value) is LedgerError
    assert set(sole_run(fake)[1]) == {"start"}
    assert "finished" not in capsys.readouterr().err
    assert current_mode() is None


def test_a_secret_found_at_finish_keeps_the_study_exception(fake, monkeypatch):
    use_secrets(monkeypatch, NUMERIC_SECRETS)

    with pytest.raises(ValueError, match="boom") as raised, run_block() as run:
        run.metrics({"count": 12345678})
        raise ValueError("boom")

    # The second note is the refusal's own message: it names the variable.
    assert raised.value.__notes__ == [
        FINISH_NOTE.format(name="LedgerError"),
        "finish.json holds the value of DEMO_PIN; refusing to write it",
    ]
    assert set(sole_run(fake)[1]) == {"start"}


# ── secrets that change during a run ────────────────────────────────────────

LATE = "late-token-4455-xyz"
ROTATED = "rotated-token-9876-abc"


@pytest.mark.usefixtures("fixed_environment")
def test_a_secret_that_enters_the_environment_after_start_is_redacted_at_finish(
    fake, monkeypatch
):
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)

    with pytest.raises(RuntimeError), run_block() as run:
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)
        run.metrics({"note": f"key {LATE}"})
        raise RuntimeError(f"401 for key {LATE}")

    finish = finish_of(fake)
    assert finish["error"] == {
        "type": "RuntimeError",
        "message": "401 for key [redacted:DEMO_LATE_TOKEN]",
    }
    assert finish["metrics"] == {"note": "key [redacted:DEMO_LATE_TOKEN]"}
    assert all(LATE.encode() not in stored.body for stored in fake.objects.values())


@pytest.mark.usefixtures("fixed_environment")
def test_a_secret_removed_from_the_environment_after_start_is_still_redacted(
    fake, monkeypatch
):
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    monkeypatch.setenv("DEMO_ROTATED_TOKEN", ROTATED)

    with pytest.raises(RuntimeError), run_block() as run:
        monkeypatch.delenv("DEMO_ROTATED_TOKEN")
        run.metrics({"note": f"key {ROTATED}"})
        raise RuntimeError(f"401 for key {ROTATED}")

    finish = finish_of(fake)
    assert finish["error"]["message"] == "401 for key [redacted:DEMO_ROTATED_TOKEN]"
    assert finish["metrics"] == {"note": "key [redacted:DEMO_ROTATED_TOKEN]"}
    assert all(ROTATED.encode() not in s.body for s in fake.objects.values())


def test_a_secret_set_that_shrinks_mid_run_still_redacts_at_finish(fake, monkeypatch):
    """The secret scan itself answers with less at finish than it did at start."""
    answers = [dict(SECRETS), {}]
    monkeypatch.setattr(
        "research_ledger.redact.secret_values", lambda: answers.pop(0) or {}
    )

    with pytest.raises(RuntimeError), run_block():
        raise RuntimeError(f"401 for key {SECRET}")

    assert finish_of(fake)["error"]["message"] == "401 for key [redacted:DEMO_API_KEY]"
    assert all(SECRET.encode() not in stored.body for stored in fake.objects.values())


@pytest.mark.usefixtures("fixed_environment")
def test_variant_sees_a_secret_added_to_the_environment_mid_run(fake, monkeypatch):
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)

    with run_block() as run:
        run.variant("rule-before")
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)
        with pytest.raises(LedgerError, match="DEMO_LATE_TOKEN") as raised:
            run.variant(f"rule-{LATE}")

    assert LATE not in str(raised.value)
    finish = finish_of(fake)
    assert finish["variants"] == [{"name": "rule-before", "params": {}}]
    assert LATE not in finish["error"]["message"]


@pytest.mark.usefixtures("fixed_environment")
def test_a_secret_that_appears_only_in_an_env_file_mid_run_is_redacted_at_finish(
    fake, monkeypatch
):
    """`os.environ` is unchanged, so only the finish's own scan can see the file."""
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)

    with pytest.raises(RuntimeError), run_block():
        monkeypatch.setattr(
            "research_ledger.envfiles.read_env_files",
            lambda: [("DEMO_FILE_TOKEN", LATE)],
        )
        raise RuntimeError(f"401 for key {LATE}")

    finish = finish_of(fake)
    assert finish["error"]["message"] == "401 for key [redacted:DEMO_FILE_TOKEN]"
    assert all(LATE.encode() not in stored.body for stored in fake.objects.values())


@pytest.mark.usefixtures("fixed_environment")
def test_a_variant_scan_that_fails_leaves_what_the_run_knew_and_is_tried_again(
    fake, monkeypatch
):
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    failures = [LedgerUnavailable("the env file cannot be read")]
    real = REAL_SECRET_VALUES

    def flaky():
        if failures:
            raise failures.pop()
        return real()

    with run_block() as run:
        monkeypatch.setattr("research_ledger.redact.secret_values", flaky)
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)
        with pytest.raises(LedgerUnavailable, match="cannot be read"):
            run.variant("rule-one")
        # The refused call did not mark the environment as scanned.
        with pytest.raises(LedgerError, match="DEMO_LATE_TOKEN"):
            run.variant(f"rule-{LATE}")


@pytest.mark.usefixtures("fixed_environment")
def test_variants_scan_the_environment_again_only_when_it_has_changed(
    fake, monkeypatch
):
    scans = []

    def counting():
        scans.append(True)
        return REAL_SECRET_VALUES()

    monkeypatch.setattr("research_ledger.redact.secret_values", counting)

    with run_block() as run:
        for index in range(30):
            run.variant(f"rule-{index}")
        assert len(scans) == 1  # the start's
        monkeypatch.setenv("DEMO_ANOTHER_VALUE", "another-value-1122")
        for index in range(30, 60):
            run.variant(f"rule-{index}")
        assert len(scans) == 2  # one more, for the change

    assert len(scans) == 3  # the finish always scans
    assert len(finish_of(fake)["variants"]) == 60


# ── observe_dates ───────────────────────────────────────────────────────────

D = date


def _arrow_dates() -> pd.Series:
    return pd.Series(
        [date(2026, 3, 3), None, date(2026, 3, 1)], dtype=pd.ArrowDtype(pa.date32())
    )


OBSERVE_CASES: list[Any] = [
    pytest.param(
        lambda: pd.Series(
            pd.to_datetime(["2026-03-02 23:00", None, "2026-03-04 01:00"])
        ),
        (D(2026, 3, 2), D(2026, 3, 4)),
        id="pandas naive datetime Series with NaT",
    ),
    pytest.param(
        lambda: pd.Series(
            pd.to_datetime(["2026-03-02T01:00:00Z", "2026-03-05T03:00:00Z"])
        ),
        (D(2026, 3, 1), D(2026, 3, 4)),
        id="pandas UTC Series, New York dates",
    ),
    pytest.param(
        lambda: pd.DatetimeIndex(["2026-03-09T04:30:00Z"]),
        (D(2026, 3, 9), D(2026, 3, 9)),
        id="UTC just after the March clock change (EDT)",
    ),
    pytest.param(
        lambda: pd.DatetimeIndex(["2026-11-02T04:30:00Z"]),
        (D(2026, 11, 1), D(2026, 11, 1)),
        id="UTC just after the November clock change (EST)",
    ),
    pytest.param(
        lambda: pd.DatetimeIndex(["2026-03-02T23:00", "2026-03-03T01:00"]),
        (D(2026, 3, 2), D(2026, 3, 3)),
        id="pandas naive DatetimeIndex",
    ),
    pytest.param(
        lambda: pd.Index([date(2026, 3, 3), date(2026, 3, 1)]),
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="pandas Index of dates",
    ),
    pytest.param(
        lambda: pd.Series([date(2026, 3, 3), None, date(2026, 3, 1)], dtype=object),
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="pandas object Series of dates with None",
    ),
    pytest.param(
        lambda: pd.Series(["2026-03-03", "2026-03-01", None]),
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="pandas string Series with a null",
    ),
    pytest.param(
        _arrow_dates,
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="pandas Arrow date32 Series",
    ),
    pytest.param(
        lambda: pl.Series([date(2026, 3, 3), None, date(2026, 3, 1)]),
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="polars Date Series with a null",
    ),
    pytest.param(
        lambda: pl.Series([datetime(2026, 3, 2, 23, 0), datetime(2026, 3, 4, 1, 0)]),
        (D(2026, 3, 2), D(2026, 3, 4)),
        id="polars naive Datetime Series",
    ),
    pytest.param(
        lambda: pl.Series(
            [datetime(2026, 3, 2, 1, 0), datetime(2026, 3, 5, 3, 0)]
        ).dt.replace_time_zone("UTC"),
        (D(2026, 3, 1), D(2026, 3, 4)),
        id="polars UTC Datetime Series, New York dates",
    ),
    pytest.param(
        lambda: pl.Series(["2026-03-03", None, "2026-03-01"]),
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="polars string Series with a null",
    ),
    pytest.param(
        lambda: np.array(
            ["2026-03-02T23:00", "NaT", "2026-03-04T01:00"], dtype="datetime64[ns]"
        ),
        (D(2026, 3, 2), D(2026, 3, 4)),
        id="numpy datetime64[ns] with NaT",
    ),
    pytest.param(
        lambda: np.array(["2026-03-03", "2026-03-01"], dtype="datetime64[D]"),
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="numpy datetime64[D]",
    ),
    pytest.param(
        lambda: np.array([date(2026, 3, 3), None, date(2026, 3, 1)], dtype=object),
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="numpy object array of dates",
    ),
    pytest.param(
        lambda: np.array(["2026-03-03", "2026-03-01"]),
        (D(2026, 3, 1), D(2026, 3, 3)),
        id="numpy string array",
    ),
    pytest.param(
        lambda: [
            date(2026, 3, 3),
            datetime(2026, 3, 1, 23, 0),
            "2026-03-04",
            np.datetime64("2026-03-05"),
            pd.Timestamp("2026-03-06 12:00", tz="UTC"),
            None,
            float("nan"),
            pd.NaT,
            np.datetime64("NaT"),
        ],
        (D(2026, 3, 1), D(2026, 3, 6)),
        id="a list of every scalar type and the nulls",
    ),
    pytest.param(
        lambda: (value for value in ["2026-03-04T10:00:00-05:00", "2026-03-02"]),
        (D(2026, 3, 2), D(2026, 3, 4)),
        id="a generator of strings, one with an offset",
    ),
    pytest.param(
        lambda: (datetime(2026, 3, 2, 1, 0, tzinfo=UTC),),
        (D(2026, 3, 1), D(2026, 3, 1)),
        id="a tuple with a zoned datetime",
    ),
    pytest.param(
        lambda: ["2026-03-04T03:30:00Z"],
        (D(2026, 3, 3), D(2026, 3, 3)),
        id="an ISO string ending in Z",
    ),
    pytest.param(
        lambda: [datetime(2026, 3, 2, 23, 59, 59)],
        (D(2026, 3, 2), D(2026, 3, 2)),
        id="a naive datetime keeps its own date",
    ),
]


@pytest.mark.parametrize(("make_values", "expected"), OBSERVE_CASES)
def test_observe_dates_reads_every_supported_input(fake, make_values, expected):
    with run_block() as run:
        run.observe_dates(make_values())

    assert window_of(fake) == {
        "start": expected[0].isoformat(),
        "end": expected[1].isoformat(),
    }


def test_observe_dates_keeps_min_and_max_across_calls_and_types(fake):
    with run_block() as run:
        run.observe_dates(pd.DatetimeIndex(["2026-03-02T01:00:00Z"]))  # 03-01 in NY
        run.observe_dates(pl.Series([date(2026, 3, 5), None]))
        run.observe_dates(["2026-02-27", "2026-03-03"])
        run.observe_dates([date(2026, 3, 2)])  # inside: narrows nothing
        run.observe_dates([])  # nothing: resets nothing
        run.observe_dates(pd.Series([None, None], dtype="datetime64[ns]"))

    assert window_of(fake) == {"start": "2026-02-27", "end": "2026-03-05"}


@pytest.mark.parametrize(
    "values",
    [
        pytest.param([], id="empty list"),
        pytest.param([None, float("nan"), pd.NaT], id="only nulls"),
        pytest.param(pd.Series([], dtype="datetime64[ns]"), id="empty pandas"),
        pytest.param(pl.Series([None, None], dtype=pl.Date), id="null polars"),
        pytest.param(np.array(["NaT"], dtype="datetime64[ns]"), id="NaT numpy"),
    ],
)
def test_observing_only_nulls_leaves_the_window_null(fake, values):
    with run_block() as run:
        run.observe_dates(values)

    assert window_of(fake) is None


def test_a_run_that_never_observes_records_a_null_window(fake):
    with run_block():
        pass

    assert window_of(fake) is None


@pytest.mark.parametrize("all_history_first", [True, False])
def test_observe_all_history_nulls_the_window_even_after_observed_dates(
    fake, all_history_first
):
    with run_block() as run:
        if all_history_first:
            run.observe_all_history()
        run.observe_dates(["2026-03-01", "2026-03-05"])
        if not all_history_first:
            run.observe_all_history()

    assert window_of(fake) is None
    assert finish_of(fake)["status"] == "ok"


BAD_DATES = [
    pytest.param(["not-a-date"], ValueError, id="text that is not a date"),
    pytest.param([""], ValueError, id="empty text"),
    pytest.param([12345], TypeError, id="an int"),
    pytest.param([1.5], TypeError, id="a float"),
    pytest.param([True], TypeError, id="a bool"),
    pytest.param([b"2026-03-01"], TypeError, id="bytes"),
    pytest.param([object()], TypeError, id="an object"),
    pytest.param(
        [np.datetime64("20000-01-01")], ValueError, id="a numpy date past year 9999"
    ),
    pytest.param(pd.Series([20260301]), TypeError, id="an int column"),
    pytest.param("2026-03-01", TypeError, id="a bare string"),
    pytest.param(date(2026, 3, 1), TypeError, id="a bare date"),
    pytest.param(np.datetime64("2026-03-01"), TypeError, id="a bare numpy date"),
    pytest.param(pd.DataFrame({"d": ["2026-03-01"]}), TypeError, id="a pandas frame"),
    pytest.param(pl.DataFrame({"d": ["2026-03-01"]}), TypeError, id="a polars frame"),
]


@pytest.mark.parametrize(("values", "error"), BAD_DATES)
def test_observe_dates_refuses_what_is_not_a_date_and_fails_the_run(
    fake, values, error
):
    with run_block() as run:
        with pytest.raises(error):
            run.observe_dates(values)

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == error.__name__
    assert finish["observed_window"] is None


def test_a_refused_call_observes_none_of_its_dates(fake):
    with run_block() as run:
        run.observe_dates(["2026-03-02"])
        with pytest.raises(ValueError):
            run.observe_dates(["2026-02-01", "bogus"])

    assert window_of(fake) == {"start": "2026-03-02", "end": "2026-03-02"}


# ── numpy datetime64 outside the years 1 to 9999, and in range in every unit ─
# A cast of a coarse unit to microseconds wraps instead of failing, so the helper
# converts only a unit finer than a microsecond (floored in Python ints, below) and
# reads the rest with `.item()`.

OUT_OF_RANGE_NUMPY_DATES = [
    pytest.param(np.datetime64("20000-01-01", "D"), id="year 20000 in days"),
    pytest.param(np.datetime64("586580-01-01", "D"), id="year 586580 in days"),
    pytest.param(np.datetime64("-0005-01-01", "D"), id="year 6 BC in days"),
    pytest.param(np.datetime64("10000-01-01", "D"), id="the day after 9999-12-31"),
    pytest.param(np.datetime64("0000-12-31", "D"), id="the day before 0001-01-01"),
    pytest.param(np.datetime64("20000", "Y"), id="year 20000 in years"),
    pytest.param(np.datetime64("20000-01", "M"), id="year 20000 in months"),
    pytest.param(np.datetime64("20000-01-01", "s"), id="year 20000 in seconds"),
    pytest.param(np.datetime64("20000-01-01", "us"), id="year 20000 in microseconds"),
    pytest.param(np.datetime64("-0005-01-01", "us"), id="year 6 BC in microseconds"),
]

# (value, the session date, the text a metric keeps)
IN_RANGE_NUMPY_DATES = [
    pytest.param(np.datetime64("2026", "Y"), D(2026, 1, 1), "2026-01-01", id="years"),
    pytest.param(
        np.datetime64("2026-03", "M"), D(2026, 3, 1), "2026-03-01", id="months"
    ),
    pytest.param(
        np.datetime64("2026-03-05", "W"), D(2026, 3, 5), "2026-03-05", id="weeks"
    ),
    pytest.param(
        np.datetime64("2026-03-05", "D"), D(2026, 3, 5), "2026-03-05", id="days"
    ),
    pytest.param(
        np.datetime64("2026-03-05T10", "h"),
        D(2026, 3, 5),
        "2026-03-05T10:00:00",
        id="hours",
    ),
    pytest.param(
        np.datetime64("2026-03-05T10:30", "m"),
        D(2026, 3, 5),
        "2026-03-05T10:30:00",
        id="minutes",
    ),
    pytest.param(
        np.datetime64("2026-03-05T10:30:15", "s"),
        D(2026, 3, 5),
        "2026-03-05T10:30:15",
        id="seconds",
    ),
    pytest.param(
        np.datetime64("2026-03-05T10:30:15.123", "ms"),
        D(2026, 3, 5),
        "2026-03-05T10:30:15.123000",
        id="milliseconds",
    ),
    pytest.param(
        np.datetime64("2026-03-05T10:30:15.123456", "us"),
        D(2026, 3, 5),
        "2026-03-05T10:30:15.123456",
        id="microseconds",
    ),
    pytest.param(
        np.datetime64("2026-03-05T10:30:15.123456789", "ns"),
        D(2026, 3, 5),
        "2026-03-05T10:30:15.123456",
        id="nanoseconds, cast down to microseconds",
    ),
    pytest.param(
        np.datetime64("1970-01-02T00:00:00.000000123456", "ps"),
        D(1970, 1, 2),
        "1970-01-02T00:00:00",
        id="picoseconds, cast down",
    ),
    pytest.param(
        np.datetime64("1970-01-01T00:00:00.000000000000123", "fs"),
        D(1970, 1, 1),
        "1970-01-01T00:00:00",
        id="femtoseconds, cast down",
    ),
    pytest.param(
        np.datetime64("1970-01-01T00:00:01.000000000000000123", "as"),
        D(1970, 1, 1),
        "1970-01-01T00:00:01",
        id="attoseconds, cast down",
    ),
    pytest.param(
        np.datetime64("0001-01-01", "D"), D(1, 1, 1), "0001-01-01", id="the first day"
    ),
    pytest.param(
        np.datetime64("9999-12-31", "D"),
        D(9999, 12, 31),
        "9999-12-31",
        id="the last day",
    ),
    pytest.param(
        np.datetime64("9999-12-31T23:59:59.999999", "us"),
        D(9999, 12, 31),
        "9999-12-31T23:59:59.999999",
        id="the last microsecond",
    ),
]


@pytest.mark.parametrize("value", OUT_OF_RANGE_NUMPY_DATES)
@pytest.mark.parametrize("wrap", [list, np.array], ids=["in a list", "in an array"])
def test_observe_dates_refuses_a_numpy_date_outside_the_years_1_to_9999(
    fake, value, wrap
):
    with run_block() as run:
        with pytest.raises(ValueError, match="outside the years 1 to 9999"):
            run.observe_dates(wrap([value]))

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["observed_window"] is None  # a wrapped date was never recorded


@pytest.mark.parametrize(("value", "day", "text"), IN_RANGE_NUMPY_DATES)
@pytest.mark.parametrize("wrap", [list, np.array], ids=["in a list", "in an array"])
def test_observe_dates_reads_a_numpy_date_of_any_unit(fake, value, day, text, wrap):
    with run_block() as run:
        run.observe_dates(wrap([value]))

    assert window_of(fake) == {"start": day.isoformat(), "end": day.isoformat()}


def test_a_numpy_date_past_the_window_end_in_days_is_not_wrapped_into_it(fake):
    """Year 586580 wraps to 2025-12-13 under a microsecond cast: inside this window."""
    with run_block(declared_window=("2025-01-01", "2025-12-31")) as run:
        with pytest.raises(ValueError, match="outside the years 1 to 9999"):
            run.observe_dates([np.datetime64("586580-01-01", "D")])

    assert finish_of(fake)["status"] == "error"


# A unit with a multiplier (`10D`, `1000000ns`) is refused: the cast to microseconds
# and numpy's own `.item()` both wrap past the int64 range for one.

MULTIPLIER_NUMPY_DATES = [
    pytest.param(
        np.datetime64("400000-01-01T00:00:00", "1000000ns"),
        id="year 400000 in 1000000ns, which wraps to 1918",
    ),
    pytest.param(
        np.array([2**63 - 1], dtype="int64").view("datetime64[10D]")[0],
        id="the largest 10D count, which numpy reads as 1969",
    ),
    pytest.param(np.datetime64("2026-03-05", "10D"), id="an in-range 10D"),
    pytest.param(np.datetime64("2026-03-05T10:30:15", "5s"), id="an in-range 5s"),
    pytest.param(
        np.datetime64("2026-03-05T10:30:15.123456789", "1000ns"),
        id="an in-range 1000ns",
    ),
]


@pytest.mark.parametrize("value", MULTIPLIER_NUMPY_DATES)
@pytest.mark.parametrize("wrap", [list, np.array], ids=["in a list", "in an array"])
def test_observe_dates_refuses_a_numpy_date_with_a_unit_multiplier(fake, value, wrap):
    with run_block() as run:
        with pytest.raises(ValueError, match="a numpy date with a unit multiplier"):
            run.observe_dates(wrap([value]))

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["observed_window"] is None  # a wrapped date was never recorded


def test_a_wrapped_multiplier_date_is_not_read_into_the_declared_window(fake):
    """Year 400000 in 1000000ns wraps to 1918-09-11: inside this window."""
    with run_block(declared_window=("1918-01-01", "1918-12-31")) as run:
        with pytest.raises(ValueError, match="unit multiplier"):
            run.observe_dates([np.datetime64("400000-01-01T00:00:00", "1000000ns")])

    assert finish_of(fake)["status"] == "error"


# A unit finer than a microsecond is floored to whole microseconds in Python ints.
# numpy's own cast to `datetime64[us]` overflows for a raw count just above int64's
# minimum and wraps with no error: `pd.Timestamp.min` (1677-09-21) read as
# 2262-04-11. The right instant is computed here without numpy.

_INT64_MIN = -(2**63)  # NaT; every other int64 count is a date
_TEST_PER_MICROSECOND = {"ns": 10**3, "ps": 10**6, "fs": 10**9, "as": 10**12}


def _raw_numpy_date(raw: int, unit: str) -> np.datetime64:
    return np.array([raw], dtype="int64").view(f"datetime64[{unit}]")[0]


def _floored_instant(raw: int, unit: str) -> datetime:
    """`raw` counts of `unit` after the epoch, floored to a whole microsecond."""
    microseconds = raw // _TEST_PER_MICROSECOND[unit]
    return datetime(1970, 1, 1) + timedelta(microseconds=microseconds)


# (raw count, unit)
SUB_MICROSECOND_NUMPY_DATES = [
    pytest.param(_INT64_MIN + 1, "ns", id="ns at -2^63+1, pd.Timestamp.min"),
    pytest.param(_INT64_MIN + 998, "ns", id="ns at -2^63+998, the last that wrapped"),
    pytest.param(_INT64_MIN + 999, "ns", id="ns at -2^63+999"),
    pytest.param(2**63 - 1, "ns", id="ns at 2^63-1"),
    *(
        pytest.param(_INT64_MIN + 1, unit, id=f"{unit} at -2^63+1")
        for unit in ("ps", "fs", "as")
    ),
    *(
        pytest.param(raw, unit, id=f"{unit} at {raw}")
        for unit in ("ns", "ps", "fs", "as")
        for raw in (0, -1)
    ),
]


@pytest.mark.parametrize(("raw", "unit"), SUB_MICROSECOND_NUMPY_DATES)
@pytest.mark.parametrize("wrap", [list, np.array], ids=["in a list", "in an array"])
def test_observe_dates_floors_a_sub_microsecond_numpy_date_without_wrapping(
    fake, raw, unit, wrap
):
    # A naive value's session date is its own date, as `_session_date` reads it.
    day = _floored_instant(raw, unit).date().isoformat()

    with run_block() as run:
        run.observe_dates(wrap([_raw_numpy_date(raw, unit)]))

    assert window_of(fake) == {"start": day, "end": day}


@pytest.mark.parametrize(
    "to_values",
    [lambda s: s, lambda s: s.to_numpy()],
    ids=["the Series", "its numpy array"],
)
def test_timestamp_min_reads_the_same_from_a_series_and_from_its_numpy_array(
    fake, to_values
):
    series = pd.Series([pd.Timestamp.min, pd.Timestamp("2026-01-05")])
    assert series.to_numpy().dtype == np.dtype("datetime64[ns]")

    with run_block() as run:
        run.observe_dates(to_values(series))

    assert window_of(fake) == {"start": "1677-09-21", "end": "2026-01-05"}


def test_timestamp_min_is_not_wrapped_into_a_declared_window_in_2262(fake):
    """numpy's own cast read `pd.Timestamp.min` as 2262-04-11: inside this window."""
    with (
        pytest.raises(LedgerWindowError, match="1677-09-21"),
        run_block(declared_window=("2262-01-01", "2262-12-31")) as run,
    ):
        run.observe_dates([pd.Timestamp.min.to_datetime64()])

    assert finish_of(fake)["status"] == "error"


# ── the declared window ─────────────────────────────────────────────────────


def test_a_date_outside_the_declared_window_ends_the_run_in_error(fake):
    with (
        pytest.raises(LedgerWindowError) as raised,
        run_block(declared_window=("2026-01-02", "2026-02-03")) as run,
    ):
        run.observe_dates(["2026-01-15", "2026-02-04"])

    for text in ("2026-02-04", "2026-01-02", "2026-02-03"):
        assert text in str(raised.value)
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerWindowError"
    assert "2026-02-04" in finish["error"]["message"]
    # The date was read, so the window records it.
    assert finish["observed_window"] == {"start": "2026-01-15", "end": "2026-02-04"}


def test_a_date_before_the_declared_window_is_refused_too(fake):
    with (
        pytest.raises(LedgerWindowError, match="2026-01-01"),
        run_block(declared_window=("2026-01-02", "2026-02-03")) as run,
    ):
        run.observe_dates([date(2026, 1, 1)])

    assert finish_of(fake)["status"] == "error"


def test_the_declared_window_is_inclusive_and_an_open_side_takes_any_date(fake):
    with run_block(declared_window=("2026-01-02", "2026-02-03")) as run:
        run.observe_dates(["2026-01-02", "2026-02-03"])
    with run_block(declared_window=(None, "2026-02-03")) as run:
        run.observe_dates(["1999-01-01"])
    with run_block(declared_window=("2026-01-02", None)) as run:
        run.observe_dates(["2099-01-01"])

    statuses = [parts["finish"]["status"] for parts in stored_runs(fake).values()]
    assert statuses == ["ok", "ok", "ok"]


def test_a_swallowed_window_error_still_ends_the_run_in_error(fake):
    with run_block(declared_window=("2026-01-02", "2026-02-03")) as run:
        try:
            run.observe_dates(["2026-03-01"])
        except LedgerWindowError:
            pass

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerWindowError"


# ── mark_error ──────────────────────────────────────────────────────────────


def test_mark_error_ends_a_clean_run_in_error(fake):
    with run_block() as run:
        run.mark_error("ExitCode", "2")

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == {"type": "ExitCode", "message": "2"}


def test_a_second_mark_error_keeps_the_first_cause(fake):
    with run_block() as run:
        run.mark_error("ExitCode", "2")
        run.mark_error("Later", "not the root cause")

    assert finish_of(fake)["error"] == {"type": "ExitCode", "message": "2"}


def test_a_mark_wins_over_how_the_body_ends(fake):
    with pytest.raises(RuntimeError), run_block() as run:
        run.mark_error("ExitCode", "2")
        raise RuntimeError("later")

    assert finish_of(fake)["error"] == {"type": "ExitCode", "message": "2"}


def test_mark_error_redacts_and_cuts_its_message(fake, monkeypatch):
    use_secrets(monkeypatch, SECRETS)

    with run_block() as run:
        run.mark_error("Failure", f"{SECRET} " + "y" * 3000)

    message = finish_of(fake)["error"]["message"]
    assert message.startswith("[redacted:DEMO_API_KEY] y")
    assert len(message) == 2000


# ── variants ────────────────────────────────────────────────────────────────


def test_variants_are_recorded_in_order_with_normalised_params(fake):
    with run_block() as run:
        run.variant("k=5", params={"k": np.int64(5), "dir": Path("a") / "b"})
        run.variant("plain")
        run.variant("also-plain", params={})

    assert finish_of(fake)["variants"] == [
        {"name": "k=5", "params": {"k": 5, "dir": "a/b"}},
        {"name": "plain", "params": {}},
        {"name": "also-plain", "params": {}},
    ]


def test_variant_repeats_are_no_ops_and_conflicts_raise(fake):
    with run_block() as run:
        run.variant("rule-1", params={"k": 1})
        run.variant("rule-1", params={"k": np.int64(1)})  # the same params: no-op
        run.variant("plain")
        run.variant("plain", params={})  # None and {} are the same params
        with pytest.raises(LedgerError, match="rule-1"):
            run.variant("rule-1", params={"k": 2})

    finish = finish_of(fake)
    assert finish["variants"] == [
        {"name": "rule-1", "params": {"k": 1}},
        {"name": "plain", "params": {}},
    ]
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerError"


@pytest.mark.parametrize(
    "name",
    [
        pytest.param("", id="empty"),
        pytest.param("a b", id="space"),
        pytest.param("-a", id="leading dash"),
        pytest.param("a\n", id="trailing newline"),
        pytest.param("x" * 129, id="too long"),
        pytest.param("ticker=SPXW & tod=open", id="a label, not a name"),
        pytest.param(5, id="not text"),
    ],
)
def test_a_bad_variant_name_is_refused_and_fails_the_run(fake, name):
    with run_block() as run:
        with pytest.raises(LedgerError):
            run.variant(name)

    finish = finish_of(fake)
    assert finish["variants"] == []
    assert finish["status"] == "error"


def test_a_variant_name_at_the_length_limit_is_accepted(fake):
    with run_block() as run:
        run.variant("x" * 128)

    assert finish_of(fake)["status"] == "ok"


def test_a_variant_name_holding_a_secret_is_refused_by_variable_name(fake, monkeypatch):
    use_secrets(monkeypatch, {"secretvariant1": "DEMO_VARIANT_VALUE"})

    with run_block() as run:
        with pytest.raises(LedgerError, match="DEMO_VARIANT_VALUE") as raised:
            run.variant("rule-secretvariant1-x")

    assert "secretvariant1" not in str(raised.value)
    finish = finish_of(fake)
    assert finish["variants"] == []
    assert "secretvariant1" not in finish["error"]["message"]
    assert finish["status"] == "error"


def test_a_variant_with_params_that_cannot_be_recorded_fails_the_run(fake):
    with run_block() as run:
        with pytest.raises(TypeError):
            run.variant("rule-1", params={"x": {1, 2}})
        with pytest.raises(TypeError):
            run.variant("rule-2", params=[1, 2])  # type: ignore[arg-type]

    finish = finish_of(fake)
    assert finish["variants"] == []
    assert finish["error"]["type"] == "TypeError"


# ── metrics ─────────────────────────────────────────────────────────────────


def test_metrics_normalise_numpy_nan_and_dates_and_reject_other_types(fake):
    with run_block() as run:
        run.metrics(
            {
                "np_float": np.float64(1.5),
                "np_int": np.int64(3),
                "np_bool": np.bool_(True),
                "np_str": np.str_("text"),
                "nan": float("nan"),
                "np_nan": np.float64("nan"),
                "inf": float("inf"),
                "neg_inf": -float("inf"),
                "date": date(2026, 3, 1),
                "datetime": datetime(2026, 3, 1, 10, 0),
                "aware": datetime(2026, 3, 1, 10, 0, tzinfo=UTC),
                "timestamp": pd.Timestamp("2026-03-01 10:00"),
                "np_date": np.datetime64("2026-03-01"),
                "np_ns": np.datetime64("2026-03-01T10:00:00.000000000"),
                "nat": pd.NaT,
                "np_nat": np.datetime64("NaT"),
                "na": pd.NA,
                "path": Path("reports") / "x.md",
                "nested": {"list": [1, np.int32(2), (3, 4), None], "deep": {"k": 1.5}},
                "none": None,
                "text": "t",
                "flag": False,
                12: "int key",
            }
        )
        run.metrics({"second": 2, "np_int": 4})  # merged; the later value wins

    assert finish_of(fake)["metrics"] == {
        "np_float": 1.5,
        "np_int": 4,
        "np_bool": True,
        "np_str": "text",
        "nan": None,
        "np_nan": None,
        "inf": None,
        "neg_inf": None,
        "date": "2026-03-01",
        "datetime": "2026-03-01T10:00:00",
        "aware": "2026-03-01T10:00:00+00:00",
        "timestamp": "2026-03-01T10:00:00",
        "np_date": "2026-03-01",
        "np_ns": "2026-03-01T10:00:00",
        "nat": None,
        "np_nat": None,
        "na": None,
        "path": "reports/x.md",
        "nested": {"list": [1, 2, [3, 4], None], "deep": {"k": 1.5}},
        "none": None,
        "text": "t",
        "flag": False,
        "12": "int key",
        "second": 2,
    }


REJECTED_METRICS = [
    pytest.param({"x": b"bytes"}, id="bytes"),
    pytest.param({"x": {1, 2}}, id="a set"),
    pytest.param({"x": object()}, id="an object"),
    pytest.param({"x": Decimal("1.5")}, id="a Decimal"),
    pytest.param({"x": 1 + 2j}, id="a complex"),
    pytest.param({"x": np.array([1, 2])}, id="an array"),
    pytest.param({"x": np.timedelta64(5, "ns")}, id="a numpy timedelta"),
    pytest.param({"x": np.datetime64("20000-01-01")}, id="a numpy date past year 9999"),
    pytest.param({"x": np.clongdouble(1 + 2j)}, id="a numpy complex longdouble"),
    pytest.param({"x": np.bytes_(b"b")}, id="numpy bytes"),
    pytest.param({"x": pd.Series([1])}, id="a Series"),
    pytest.param({"x": [1, {"y": b"deep"}]}, id="bytes deep inside"),
    pytest.param({1.5: 1}, id="a float key"),
    pytest.param({True: 1}, id="a bool key"),
    pytest.param({(1, 2): 1}, id="a tuple key"),
    pytest.param({1: "a", "1": "b"}, id="two keys that become one"),
    pytest.param([1, 2], id="a list for the whole"),
]


def test_a_numpy_longdouble_is_a_float_that_goes_through_the_finite_check(fake):
    """`.item()` of a longdouble is a longdouble again, so the walk cannot recurse."""
    with run_block() as run:
        run.metrics(
            {
                "half": np.longdouble(1.5),
                "nan": np.longdouble("nan"),
                "inf": np.longdouble("inf"),
                "nested": [np.longdouble(-2.25)],
            }
        )

    assert finish_of(fake)["metrics"] == {
        "half": 1.5,
        "nan": None,
        "inf": None,
        "nested": [-2.25],
    }


@pytest.mark.parametrize("value", OUT_OF_RANGE_NUMPY_DATES)
def test_metrics_refuse_a_numpy_date_outside_the_years_1_to_9999(fake, value):
    with run_block() as run:
        run.metrics({"kept": 1})
        with pytest.raises(
            TypeError,
            match=r"metrics\['x'\] is a numpy date outside the years 1 to 9999",
        ):
            run.metrics({"x": value})

    finish = finish_of(fake)
    assert finish["metrics"] == {"kept": 1}  # nothing wrapped into a date was kept
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "TypeError"


@pytest.mark.parametrize("value", MULTIPLIER_NUMPY_DATES)
def test_metrics_refuse_a_numpy_date_with_a_unit_multiplier(fake, value):
    with run_block() as run:
        run.metrics({"kept": 1})
        with pytest.raises(
            TypeError,
            match=r"metrics\['x'\] is a numpy date with a unit multiplier",
        ):
            run.metrics({"x": value})

    finish = finish_of(fake)
    assert finish["metrics"] == {"kept": 1}
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "TypeError"


@pytest.mark.parametrize(("value", "day", "text"), IN_RANGE_NUMPY_DATES)
def test_metrics_keep_a_numpy_date_of_any_unit_as_text(fake, value, day, text):
    assert day.isoformat() == text[:10]  # the table agrees with itself

    with run_block() as run:
        run.metrics({"x": value})

    assert finish_of(fake)["metrics"] == {"x": text}


@pytest.mark.parametrize(("raw", "unit"), SUB_MICROSECOND_NUMPY_DATES)
def test_metrics_floor_a_sub_microsecond_numpy_date_without_wrapping(fake, raw, unit):
    with run_block() as run:
        run.metrics({"x": _raw_numpy_date(raw, unit)})

    assert finish_of(fake)["metrics"] == {"x": _floored_instant(raw, unit).isoformat()}


@pytest.mark.parametrize("unit", ["ns", "ps", "fs", "as", "us", "D", "10D", "1000ns"])
def test_metrics_keep_a_numpy_nat_of_any_unit_as_null(fake, unit):
    """NaT is checked first: its int64 is -2^63, which read as a count is 1677-09-21
    in nanoseconds. A NaT with a unit multiplier is a null too, not a refusal."""
    nat = np.datetime64("NaT", unit)
    assert np.isnat(nat)

    with run_block() as run:
        run.metrics({"x": nat})

    finish = finish_of(fake)
    assert finish["metrics"] == {"x": None}
    assert finish["status"] == "ok"


@pytest.mark.parametrize("values", REJECTED_METRICS)
def test_metrics_reject_other_types_at_the_call_and_fail_the_run(fake, values):
    with run_block() as run:
        run.metrics({"kept": 1})
        with pytest.raises(TypeError):
            run.metrics(values)

    finish = finish_of(fake)
    assert finish["metrics"] == {"kept": 1}  # a refused call changes nothing
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "TypeError"


def test_the_metrics_error_names_the_place_of_the_bad_value(fake):
    with run_block() as run:
        with pytest.raises(TypeError, match=r"metrics\['a'\]\[1\]\['b'\].*bytes"):
            run.metrics({"a": [0, {"b": b"x"}]})


def test_metrics_are_redacted_in_the_finish_record(fake, monkeypatch):
    use_secrets(monkeypatch, SECRETS)

    with run_block() as run:
        run.metrics({"note": f"key {SECRET}", f"k-{SECRET}": [SECRET]})

    assert finish_of(fake)["metrics"] == {
        "note": "key [redacted:DEMO_API_KEY]",
        "k-[redacted:DEMO_API_KEY]": ["[redacted:DEMO_API_KEY]"],
    }


# ── one run at a time, and no state between runs ────────────────────────────


def test_nested_runs_are_refused(fake):
    with run_block() as outer:
        calls_before = len(fake.calls)
        ran = []

        with (
            pytest.raises(LedgerError) as raised,
            run_block(),
        ):
            ran.append(True)
        with pytest.raises(LedgerError):
            with run_block("other-study"):
                ran.append(True)

        assert str(raised.value) == f"a run is already active: {outer.run_id}"
        assert ran == []
        assert len(fake.calls) == calls_before  # the refusal touched nothing
        assert current_mode() == "exploratory"  # and did not end the outer run

    assert list(stored_runs(fake)) == [outer.run_id]
    assert finish_of(fake)["status"] == "ok"
    assert current_mode() is None


def test_sequential_runs_share_no_state_even_after_an_error(fake):
    with (
        pytest.raises(RuntimeError),
        run_block(declared_window=("2026-01-02", None)) as run,
    ):
        run.observe_dates(["2026-02-01"])
        run.variant("first", params={"k": 1})
        run.metrics({"first": 1})
        run.mark_error("Marked", "from the first run")
        raise RuntimeError("the first run failed")

    assert current_mode() is None
    with run_block() as run:
        run.variant("first", params={"k": 2})  # no conflict: a new run

    runs = list(stored_runs(fake).values())  # in the order the runs were written
    assert len(runs) == 2
    first, second = (parts["finish"] for parts in runs)
    assert first["variants"] == [{"name": "first", "params": {"k": 1}}]
    assert first["metrics"] == {"first": 1}
    assert first["status"] == "error"
    assert second["variants"] == [{"name": "first", "params": {"k": 2}}]
    assert second["metrics"] == {}
    assert second["observed_window"] is None
    assert second["status"] == "ok"
    assert second["error"] is None
    assert runs[0]["start"]["run_id"] != runs[1]["start"]["run_id"]


def test_the_active_run_is_cleared_on_every_path(fake, monkeypatch):
    def failing_finish():
        fake.fail_next(
            "put_object",
            client_error(500, "InternalError", "PutObject"),
            key=FINISH_KEY,
        )

    outcomes = []

    # the body returns, raises, exits, and the finish write fails
    with run_block():
        outcomes.append(current_mode())
    with pytest.raises(ValueError), run_block():
        raise ValueError("boom")
    with pytest.raises(SystemExit), run_block():
        raise SystemExit(1)
    failing_finish()
    with pytest.raises(LedgerUnavailable), run_block():
        pass
    # the start is refused: a bad window, a failed put, a secret in the record
    with pytest.raises(LedgerError), run_block(declared_window=("b", None)):
        pass
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=START_KEY
    )
    with pytest.raises(LedgerUnavailable), run_block():
        pass
    use_secrets(monkeypatch, NUMERIC_SECRETS)
    with pytest.raises(LedgerError), run_block(params={"n": 12345678}):
        pass

    assert outcomes == ["exploratory"]
    assert current_mode() is None
    use_secrets(monkeypatch, {})
    with run_block():
        assert current_mode() == "exploratory"


def test_current_mode_is_exploratory_inside_a_run_and_none_outside(fake):
    assert current_mode() is None
    with run_block():
        assert current_mode() == "exploratory"
    assert current_mode() is None
    with pytest.raises(ValueError), run_block():
        raise ValueError("boom")
    assert current_mode() is None


# ── a finish that cannot be written ─────────────────────────────────────────


@pytest.mark.parametrize(
    "error",
    [ValueError("boom"), KeyboardInterrupt(), SystemExit(3)],
    ids=["ValueError", "KeyboardInterrupt", "SystemExit"],
)
def test_a_finish_write_failure_keeps_the_study_exception(fake, capsys, error):
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=FINISH_KEY
    )

    with pytest.raises(type(error)) as raised, run_block():
        raise error

    assert raised.value is error
    first, cause = error.__notes__
    assert first == FINISH_NOTE.format(name="LedgerUnavailable")
    assert re.fullmatch(
        r"R2 write of research-ledger/runs/demo-study/\S+/finish\.json failed: "
        r"InternalError, HTTP 500",
        cause,
    )
    assert set(sole_run(fake)[1]) == {"start"}
    assert "finished" not in capsys.readouterr().err
    assert current_mode() is None


def test_a_finish_write_failure_without_a_study_error_raises_unavailable(fake, capsys):
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=FINISH_KEY
    )

    with pytest.raises(LedgerUnavailable):
        with run_block():
            pass

    assert set(sole_run(fake)[1]) == {"start"}
    assert "finished" not in capsys.readouterr().err
    assert current_mode() is None


def test_a_secret_scan_that_fails_at_finish_is_a_finish_failure(fake, monkeypatch):
    calls = []

    def scan():
        calls.append(True)
        if len(calls) > 1:
            raise LedgerUnavailable("the env file cannot be read")
        return {}

    monkeypatch.setattr("research_ledger.redact.secret_values", scan)

    with pytest.raises(ValueError) as raised, run_block():
        raise ValueError("boom")

    assert raised.value.__notes__ == [
        FINISH_NOTE.format(name="LedgerUnavailable"),
        "the env file cannot be read",
    ]
    assert set(sole_run(fake)[1]) == {"start"}


def test_a_finish_that_fails_for_another_reason_still_keeps_the_study_exception(fake):
    fake.fail_next(
        "put_object", RuntimeError("an unexpected client bug"), key=FINISH_KEY
    )

    with pytest.raises(ValueError) as raised, run_block():
        raise ValueError("boom")

    # Only a ledger error's message is added: another exception's text could hold
    # anything, so its note names the class and nothing more.
    assert raised.value.__notes__ == [FINISH_NOTE.format(name="RuntimeError")]


# ── git, modules and the checkout ───────────────────────────────────────────


@pytest.mark.usefixtures("fixed_environment")
def test_records_resolve_from_the_package_checkout_not_the_cwd(
    fake, monkeypatch, tmp_path
):
    head = git_head(constants.REPO_ROOT)
    # CI exports the commit under test as GITHUB_SHA; the family rule must keep
    # that name from blanking git.head.
    monkeypatch.setenv("GITHUB_SHA", head)
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    # The session keeps the answers to the module scan and to git across runs
    # (ledger_fakes.offline_ledger), and none of them was asked from the folder
    # this test moves to. So the real scan goes back, and `subprocess.run`
    # becomes a wrapper of the real one, which makes `_git` ask git for real.
    scans: list[str] = []
    real_scan = ledger._repo_modules.__wrapped__

    def scan_and_count() -> dict[str, str]:
        scans.append("scan")
        return real_scan()

    monkeypatch.setattr(ledger, "_repo_modules", scan_and_count)
    asked: list[list[str]] = []
    real_run = subprocess.run

    def run_and_note(command, *args, **kwargs):
        asked.append(list(command))
        return real_run(command, *args, **kwargs)

    monkeypatch.setattr(subprocess, "run", run_and_note)
    monkeypatch.chdir(tmp_path)

    with run_block():
        pass

    # Else what follows is an answer from some other test's folder
    root = str(constants.REPO_ROOT)
    assert [call for call in asked if call[:1] == ["git"]] == [
        ["git", "-C", root, "rev-parse", "HEAD"],
        ["git", "-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    ]
    assert scans == ["scan"]
    assert start_of(fake)["git"]["head"] == head
    modules = finish_of(fake)["modules"]
    path = "ml/src/research_ledger/ledger.py"
    assert path in modules
    assert modules[path] == blob_sha1((constants.REPO_ROOT / path).read_bytes())
    assert not any(
        {".venv", "site-packages"} & set(key.split("/")) or key.startswith("/")
        for key in modules
    )


def test_modules_lists_repo_files_by_blob_hash_and_leaves_the_rest(
    fake, monkeypatch, tmp_path
):
    repo = tmp_path / "repo"
    files = {
        "ml/src/study.py": b"print('study')\r\nsecond line\n",
        "scripts/tool.py": b"",
        "ml/.venv/Lib/site-packages/dep.py": b"dep",
        "tools/site-packages/other.py": b"other",
        ".venv/lib/inside.py": b"inside",
    }
    for relative, data in files.items():
        target = repo / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    outside = tmp_path / "outside.py"
    outside.write_bytes(b"outside")
    monkeypatch.setattr("research_ledger.constants.REPO_ROOT", repo)
    for name, path in {
        "demo_study": repo / "ml/src/study.py",
        "demo_tool": repo / "scripts/tool.py",
        "demo_dep": repo / "ml/.venv/Lib/site-packages/dep.py",
        "demo_other": repo / "tools/site-packages/other.py",
        "demo_inside": repo / ".venv/lib/inside.py",
        "demo_outside": outside,
        "demo_gone": repo / "ml/src/deleted.py",
    }.items():
        module = types.ModuleType(name)
        module.__file__ = str(path)
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setitem(sys.modules, "demo_no_file", types.ModuleType("demo_no_file"))
    no_file = types.ModuleType("demo_none_file")
    no_file.__file__ = None
    monkeypatch.setitem(sys.modules, "demo_none_file", no_file)
    monkeypatch.setitem(sys.modules, "demo_blocked", None)

    with run_block():
        pass

    assert finish_of(fake)["modules"] == {
        "ml/src/study.py": blob_sha1(files["ml/src/study.py"]),
        "scripts/tool.py": "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",  # the empty blob
    }


GIT_ARGS = [
    ["git", "-C", str(constants.REPO_ROOT), "rev-parse", "HEAD"],
    [
        "git",
        "-C",
        str(constants.REPO_ROOT),
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
    ],
]


def test_git_is_asked_for_head_and_status_of_the_package_checkout(fake, monkeypatch):
    seen: list[tuple[list[str], dict[str, Any]]] = []

    def fake_git(args, **kwargs):
        seen.append((list(args), kwargs))
        output = b"a" * 40 + b"\n" if args[-1] == "HEAD" else b""
        return subprocess.CompletedProcess(args, 0, stdout=output, stderr=b"")

    monkeypatch.setattr("research_ledger.ledger.subprocess.run", fake_git)

    with run_block():
        pass

    assert [args for args, _ in seen] == GIT_ARGS
    for _, kwargs in seen:
        assert kwargs["timeout"] == 10
        assert kwargs["env"]["GIT_OPTIONAL_LOCKS"] == "0"
    assert start_of(fake)["git"] == {
        "head": "a" * 40,
        "modified": [],
        "untracked": [],
    }


def test_git_status_output_is_split_into_modified_and_untracked(fake, monkeypatch):
    status = (
        b" M a.txt\0"
        b"A  new file.txt\0"
        b"R  moved.txt\0was.txt\0"
        b"?? dir/untracked one.txt\0"
        b"UU both.txt\0"
        b"C  copied.txt\0source.txt\0"
        b"?? two.txt\0"
    )

    def fake_git(args, **kwargs):
        output = b"b" * 40 + b"\n" if args[-1] == "HEAD" else status
        return subprocess.CompletedProcess(args, 0, stdout=output, stderr=b"")

    monkeypatch.setattr("research_ledger.ledger.subprocess.run", fake_git)

    with run_block():
        pass

    assert start_of(fake)["git"] == {
        "head": "b" * 40,
        "modified": [
            "a.txt",
            "new file.txt",
            "moved.txt",
            "was.txt",
            "both.txt",
            "copied.txt",
            "source.txt",
        ],
        "untracked": ["dir/untracked one.txt", "two.txt"],
    }


def test_a_rename_entry_cut_short_still_lists_the_new_path(fake, monkeypatch):
    def fake_git(args, **kwargs):
        output = b"d" * 40 if args[-1] == "HEAD" else b"R  moved.txt\0"
        return subprocess.CompletedProcess(args, 0, stdout=output, stderr=b"")

    monkeypatch.setattr("research_ledger.ledger.subprocess.run", fake_git)

    with run_block():
        pass

    assert start_of(fake)["git"]["modified"] == ["moved.txt"]


GIT_FAILURES = [
    pytest.param(FileNotFoundError("git"), id="git is not installed"),
    pytest.param(PermissionError("denied"), id="git cannot be run"),
    pytest.param(subprocess.TimeoutExpired(["git"], 10), id="git times out"),
    pytest.param(subprocess.SubprocessError("odd"), id="another subprocess error"),
    pytest.param(128, id="git exits non-zero"),
]


@pytest.mark.parametrize("failure", GIT_FAILURES)
def test_git_unavailable_records_unknown(fake, monkeypatch, failure):
    def failing_git(args, **kwargs):
        if isinstance(failure, int):
            return subprocess.CompletedProcess(args, failure, stdout=b"", stderr=b"")
        raise failure

    monkeypatch.setattr("research_ledger.ledger.subprocess.run", failing_git)
    ran = []

    with run_block():
        ran.append(True)

    assert ran == [True]
    assert start_of(fake)["git"] == {
        "head": "unknown",
        "modified": "unknown",
        "untracked": "unknown",
    }


def test_each_git_field_is_unknown_on_its_own(fake, monkeypatch):
    def head_only(args, **kwargs):
        if args[-1] == "HEAD":
            return subprocess.CompletedProcess(args, 0, stdout=b"c" * 40, stderr=b"")
        raise FileNotFoundError("git")

    monkeypatch.setattr("research_ledger.ledger.subprocess.run", head_only)

    with run_block():
        pass

    assert start_of(fake)["git"] == {
        "head": "c" * 40,
        "modified": "unknown",
        "untracked": "unknown",
    }


def test_git_state_of_a_real_repository(fake, monkeypatch, tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    for name in ("GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"):
        monkeypatch.delenv(name, raising=False)

    def git(*args: str) -> None:
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=Demo",
                "-c",
                "user.email=demo@example.test",
                "-c",
                "commit.gpgsign=false",
                "-c",
                f"core.hooksPath={tmp_path / 'no-hooks'}",
                "-C",
                str(repo),
                *args,
            ],
            check=True,
            capture_output=True,
        )

    git("init", "--quiet")
    for name in ("a.txt", "b.txt", "c.txt"):
        (repo / name).write_text(f"{name}\n")
    git("add", "--all")
    git("commit", "--quiet", "--message", "demo")
    (repo / "a.txt").write_text("changed\n")
    git("mv", "b.txt", "d.txt")
    (repo / "sub").mkdir()
    (repo / "sub" / "new.txt").write_text("new\n")
    monkeypatch.setattr("research_ledger.constants.REPO_ROOT", repo)

    with run_block():
        pass

    git_state = start_of(fake)["git"]
    assert git_state["head"] == git_head(repo)
    assert sorted(git_state["modified"]) == ["a.txt", "b.txt", "d.txt"]
    assert git_state["untracked"] == ["sub/new.txt"]


# ── stdout, the started line and the package ────────────────────────────────


def test_the_started_and_finished_lines_go_to_stderr_only(fake, capsys):
    with run_block() as run:
        run.variant("a")
        run.metrics({"n": 1})
        run.observe_dates(["2026-03-01"])
    with pytest.raises(ValueError), run_block():
        raise ValueError("boom")

    captured = capsys.readouterr()
    assert captured.out == ""
    ids = list(stored_runs(fake))  # in the order the runs were written
    assert captured.err.splitlines() == [
        f"research-ledger: run {ids[0]} started (demo-study, exploratory)",
        f"research-ledger: run {ids[0]} finished (ok)",
        f"research-ledger: run {ids[1]} started (demo-study, exploratory)",
        f"research-ledger: run {ids[1]} finished (error)",
    ]


class _StderrFailingOn:
    """A stream that raises `error` on a write holding `word`, as a closed pipe does."""

    def __init__(self, word, error):
        self.word = word
        self.error = error

    def write(self, text):
        if self.word in text:
            raise self.error
        return len(text)

    def flush(self):
        pass


def test_a_failing_started_line_is_recorded_as_the_runs_error(fake, monkeypatch):
    monkeypatch.setattr(
        sys, "stderr", _StderrFailingOn("started", OSError("stderr is closed"))
    )
    ran = []

    with pytest.raises(OSError, match="stderr is closed"), run_block():
        ran.append(True)

    assert ran == []  # the body never started
    assert current_mode() is None
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == {"type": "OSError", "message": "stderr is closed"}


FINISHED_LINE_NOTE = "research-ledger: the finished line could not be printed (OSError)"


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (ValueError("study failed"), "error"),
        (KeyboardInterrupt(), "interrupted"),
        (SystemExit(3), "error"),
    ],
    ids=["ValueError", "KeyboardInterrupt", "SystemExit"],
)
def test_a_failing_finished_line_keeps_the_study_exception_with_a_note(
    fake, monkeypatch, error, status
):
    monkeypatch.setattr(
        sys, "stderr", _StderrFailingOn("finished", OSError("stderr is closed"))
    )

    with pytest.raises(type(error)) as raised, run_block() as run:
        run.variant("a")
        run.metrics({"n": 1})
        raise error

    assert raised.value is error
    assert error.__notes__ == [FINISHED_LINE_NOTE]
    finish = finish_of(fake)  # the record was complete before the print
    assert finish["status"] == status
    assert finish["metrics"] == {"n": 1}
    assert finish["variants"] == [{"name": "a", "params": {}}]
    assert current_mode() is None


def test_a_failing_finished_line_after_a_clean_body_raises_the_oserror(
    fake, monkeypatch
):
    monkeypatch.setattr(
        sys, "stderr", _StderrFailingOn("finished", OSError("stderr is closed"))
    )

    with pytest.raises(OSError, match="stderr is closed") as raised:
        with run_block() as run:
            run.metrics({"n": 1})

    assert getattr(raised.value, "__notes__", []) == []
    finish = finish_of(fake)
    assert finish["status"] == "ok"
    assert finish["metrics"] == {"n": 1}
    assert current_mode() is None


def test_only_an_oserror_from_the_finished_line_is_kept_off_the_study_exception(
    fake, monkeypatch
):
    """A closed file object raises ValueError: not the ruled case, so it propagates."""
    monkeypatch.setattr(
        sys,
        "stderr",
        _StderrFailingOn("finished", ValueError("I/O operation on closed file")),
    )
    study_error = RuntimeError("study failed")

    with pytest.raises(ValueError, match="closed file") as raised, run_block():
        raise study_error

    assert raised.value.__context__ is study_error
    assert getattr(study_error, "__notes__", []) == []
    assert finish_of(fake)["status"] == "error"


def test_the_package_re_exports_the_entry_points():
    import research_ledger

    assert research_ledger.research_run is ledger.research_run
    assert research_ledger.scheduled_run is ledger.scheduled_run
    assert research_ledger.current_mode is ledger.current_mode


_IMPORT_PROBE = """
import json, sys
sys.path.insert(0, sys.argv[1])
import research_ledger
from research_ledger import current_mode, research_run, scheduled_run
loaded = [n for n in ("numpy", "pandas", "polars", "pyarrow") if n in sys.modules]
print(json.dumps({"loaded": loaded, "mode": current_mode()}))
"""


def test_importing_the_package_loads_no_frame_library():
    env = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith("R2_") and name != "PYTEST_CURRENT_TEST"
    }

    result = subprocess.run(
        [sys.executable, "-I", "-c", _IMPORT_PROBE, str(ML_ROOT / "src")],
        capture_output=True,
        text=True,
        env=env,
        timeout=120,
    )

    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {"loaded": [], "mode": None}


# ── the daily results file ──────────────────────────────────────────────────

RUN_ID = "20261222T231500123Z-1a2b3c4d"
DAILY_TYPES = [pa.date32(), pa.string(), pa.int64(), pa.float64(), pa.int64()]
DAILY_NAMES = ["date", "variant", "n_trades", "sum_return_pct", "n_wins"]


def rows(*entries: tuple[Any, int, float, int]) -> dict[str, list[Any]]:
    """(date, n_trades, sum_return_pct, n_wins) tuples, as a dict of lists."""
    return {
        "date": [entry[0] for entry in entries],
        "n_trades": [entry[1] for entry in entries],
        "sum_return_pct": [entry[2] for entry in entries],
        "n_wins": [entry[3] for entry in entries],
    }


def files_of(fake: FakeS3) -> dict[str, bytes]:
    """name -> body of every file the sole run uploaded."""
    run_id = sole_run(fake)[0]
    prefix = f"research-ledger/runs/{STUDY}/{run_id}/files/"
    return {
        key[len(prefix) :]: stored.body
        for key, stored in fake.objects.items()
        if key.startswith(prefix)
    }


def upload_order(fake: FakeS3) -> list[str]:
    """The names of the files put to R2, in the order they were put."""
    return [
        key.rsplit("/files/", 1)[1]
        for operation, key, _ in fake.calls
        if operation == "put_object" and "/files/" in key
    ]


def read_daily(fake: FakeS3) -> pa.Table:
    return pq.read_table(io.BytesIO(files_of(fake)["daily.parquet"]))


def test_daily_rows_are_written_once_sorted_with_the_schema(
    fake, monkeypatch, tmp_path
):
    monkeypatch.chdir(tmp_path)

    with run_block(declared_window=("2026-03-01", "2026-03-31")) as run:
        run.variant("rule-b")
        run.variant("rule-a")
        run.add_daily(
            "rule-b",
            rows((date(2026, 3, 3), 2, -1.5, 0), (date(2026, 3, 2), 3, 4.0, 2)),
        )
        run.add_daily("rule-a", rows((date(2026, 3, 5), 0, -0.0, 0)))
        run.add_daily("rule-b", rows((date(2026, 3, 1), 1, 0.5, 1)))
        run.add_daily("rule-a", rows((date(2026, 3, 4), 1, 2.0, 1)))

    table = read_daily(fake)
    assert table.schema.names == DAILY_NAMES
    assert table.schema.types == DAILY_TYPES
    assert table.schema.metadata is None
    assert table.num_rows == 5
    assert [
        (row["variant"], row["date"], row["n_trades"], row["n_wins"])
        for row in table.to_pylist()
    ] == [
        ("rule-a", date(2026, 3, 4), 1, 1),
        ("rule-a", date(2026, 3, 5), 0, 0),
        ("rule-b", date(2026, 3, 1), 1, 1),
        ("rule-b", date(2026, 3, 2), 3, 2),
        ("rule-b", date(2026, 3, 3), 2, 0),
    ]
    assert table.column("sum_return_pct").to_pylist() == [2.0, 0.0, 0.5, 4.0, -1.5]

    # One upload, with the store's write-once checks; finish.json lists it.
    body = files_of(fake)["daily.parquet"]
    assert upload_order(fake) == ["daily.parquet"]
    put = next(c for c in fake.calls if c[1].endswith("/files/daily.parquet"))
    assert put[2]["IfNoneMatch"] == "*"
    assert put[2]["ContentType"] == "application/octet-stream"
    assert put[2]["Metadata"] == {"sha256": hashlib.sha256(body).hexdigest()}
    assert finish_of(fake)["status"] == "ok"
    assert finish_of(fake)["attachments"] == [
        {
            "name": "daily.parquet",
            "size": len(body),
            "sha256": hashlib.sha256(body).hexdigest(),
        }
    ]
    assert list(tmp_path.iterdir()) == []  # built in memory, never written to disk


NAIVE_DATES = [datetime(2026, 3, 2, 9, 30), datetime(2026, 3, 3, 16, 0)]
OTHER_COLUMNS = {
    "n_trades": [2, 0],
    "sum_return_pct": [1.5, 0.0],
    "n_wins": [1, 0],
}
DAY_ONE, DAY_TWO = date(2026, 3, 2), date(2026, 3, 3)

FRAME_KINDS = [
    pytest.param(lambda: {"date": [DAY_ONE, DAY_TWO], **OTHER_COLUMNS}, id="dict"),
    pytest.param(
        lambda: {"date": NAIVE_DATES, **OTHER_COLUMNS}, id="dict, naive datetimes"
    ),
    pytest.param(
        lambda: {"date": ["2026-03-02", "2026-03-03T10:00:00"], **OTHER_COLUMNS},
        id="dict, ISO strings",
    ),
    pytest.param(
        lambda: pd.DataFrame({"date": [DAY_ONE, DAY_TWO], **OTHER_COLUMNS}),
        id="pandas, dates",
    ),
    pytest.param(
        lambda: pd.DataFrame({"date": pd.to_datetime(NAIVE_DATES), **OTHER_COLUMNS}),
        id="pandas, datetime64",
    ),
    pytest.param(
        lambda: pd.DataFrame({"date": ["2026-03-02", "2026-03-03"], **OTHER_COLUMNS}),
        id="pandas, strings",
    ),
    pytest.param(
        lambda: pl.DataFrame({"date": [DAY_ONE, DAY_TWO], **OTHER_COLUMNS}),
        id="polars, dates",
    ),
    pytest.param(
        lambda: pl.DataFrame({"date": NAIVE_DATES, **OTHER_COLUMNS}),
        id="polars, datetimes",
    ),
    pytest.param(
        lambda: pl.DataFrame({"date": ["2026-03-02", "2026-03-03"], **OTHER_COLUMNS}),
        id="polars, strings",
    ),
    pytest.param(
        lambda: pa.table(
            {"date": pa.array([DAY_ONE, DAY_TWO], type=pa.date64()), **OTHER_COLUMNS}
        ),
        id="pyarrow, date64",
    ),
]


@pytest.mark.parametrize("make_frame", FRAME_KINDS)
def test_add_daily_accepts_pandas_and_polars_frames(fake, make_frame):
    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", make_frame())

    table = read_daily(fake)
    assert table.schema.types == DAILY_TYPES
    assert table.column("date").to_pylist() == [DAY_ONE, DAY_TWO]
    assert table.column("n_trades").to_pylist() == [2, 0]
    assert table.column("n_wins").to_pylist() == [1, 0]
    assert table.column("sum_return_pct").to_pylist() == [1.5, 0.0]


def test_add_daily_takes_narrow_integers_and_an_integer_return(fake):
    frame = pd.DataFrame(
        {
            "date": [DAY_ONE, DAY_TWO],
            "n_trades": np.array([2, 0], dtype="uint8"),
            "sum_return_pct": [3, 0],
            "n_wins": np.array([1, 0], dtype="int32"),
        }
    )

    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", frame)

    table = read_daily(fake)
    assert table.schema.types == DAILY_TYPES
    assert table.column("sum_return_pct").to_pylist() == [3.0, 0.0]


def stored_rows(fake: FakeS3) -> list[tuple[Any, ...]]:
    """(variant, date, n_trades, sum_return_pct, n_wins) of every stored row."""
    return [
        (r["variant"], r["date"], r["n_trades"], r["sum_return_pct"], r["n_wins"])
        for r in read_daily(fake).to_pylist()
    ]


def test_a_frame_edited_in_place_after_add_daily_does_not_change_the_stored_rows(fake):
    """A template frame, validated and added for one variant, then edited and
    added for the next: the first variant's rows stay as they were checked."""
    frame = pd.DataFrame(
        {
            "date": [DAY_ONE, DAY_TWO],
            "n_trades": [2, 3],
            "sum_return_pct": [1.5, 2.5],
            "n_wins": [1, 2],
        }
    )

    with run_block() as run:
        run.variant("rule-a")
        run.variant("rule-b")
        run.add_daily("rule-a", frame)
        frame.loc[:, "n_trades"] = [0, 0]
        frame.loc[:, "n_wins"] = [0, 0]
        frame.loc[:, "sum_return_pct"] = [0.0, 0.0]
        run.add_daily("rule-b", frame)  # the same object, edited in place

    assert stored_rows(fake) == [
        ("rule-a", DAY_ONE, 2, 1.5, 1),
        ("rule-a", DAY_TWO, 3, 2.5, 2),
        ("rule-b", DAY_ONE, 0, 0.0, 0),
        ("rule-b", DAY_TWO, 0, 0.0, 0),
    ]


@pytest.mark.parametrize("column", ["date", "n_trades", "sum_return_pct", "n_wins"])
def test_a_buffer_edited_in_place_after_add_daily_does_not_change_the_stored_rows(
    fake, column
):
    """pyarrow reads a numpy array, and a date32 over a numpy buffer, without
    copying. Each column on its own: an edit after the call must not be written."""
    epoch = date(1970, 1, 1)
    buffers = {
        "date": np.array([(DAY_ONE - epoch).days, (DAY_TWO - epoch).days], np.int32),
        "n_trades": np.array([2, 3], dtype=np.int64),
        "sum_return_pct": np.array([1.5, 2.5], dtype=np.float64),
        "n_wins": np.array([1, 2], dtype=np.int64),
    }
    frame = {
        name: (
            pa.Array.from_buffers(pa.date32(), 2, [None, pa.py_buffer(values)])
            if name == "date"
            else values
        )
        for name, values in buffers.items()
    }

    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", frame)
        buffers[column][:] = 0  # the caller reuses its arrays

    assert stored_rows(fake) == [
        ("rule-a", DAY_ONE, 2, 1.5, 1),
        ("rule-a", DAY_TWO, 3, 2.5, 2),
    ]


GOOD_ROW = (date(2026, 3, 2), 2, 1.5, 1)
WINDOW = ("2026-03-01", "2026-03-31")


def without(frame: dict[str, list[Any]], column: str) -> dict[str, list[Any]]:
    return {name: values for name, values in frame.items() if name != column}


def with_column(frame: dict[str, list[Any]], column: str, values: list[Any]):
    return {**frame, column: values}


BAD_DAILY = [
    pytest.param("rule-z", rows(GOOD_ROW), "declared with variant", id="undeclared"),
    pytest.param(5, rows(GOOD_ROW), "declared with variant", id="variant not text"),
    pytest.param(
        ["rule-a"], rows(GOOD_ROW), "declared with variant", id="variant unhashable"
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "extra", [1]),
        "columns must be exactly",
        id="extra column",
    ),
    pytest.param(
        "rule-a",
        without(rows(GOOD_ROW), "n_wins"),
        "columns must be exactly",
        id="missing column",
    ),
    pytest.param(
        "rule-a",
        {"Date" if name == "date" else name: v for name, v in rows(GOOD_ROW).items()},
        "columns must be exactly",
        id="a column in the wrong case",
    ),
    pytest.param(
        "rule-a",
        pd.DataFrame(rows(GOOD_ROW), index=[7]),
        "columns must be exactly",
        id="a pandas index that is not a column",
    ),
    pytest.param("rule-a", [1, 2, 3], "could not be read", id="a list"),
    pytest.param("rule-a", None, "could not be read", id="None"),
    pytest.param("rule-a", "text", "could not be read", id="a string"),
    pytest.param(
        "rule-a",
        {
            "date": [GOOD_ROW[0]],
            "n_trades": [1, 2],
            "sum_return_pct": [1.0],
            "n_wins": [0],
        },
        "could not be read",
        id="columns of different lengths",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "date", [date(2026, 3, 2), "2026-03-03"]),
        "could not be read",
        id="dates and text in one column",
    ),
    pytest.param(
        "rule-a",
        rows((date(2026, 3, 2), -1, 1.5, 0)),
        "n_trades must not be negative",
        id="negative trades",
    ),
    pytest.param(
        "rule-a",
        rows((date(2026, 3, 2), 3, 1.5, -1)),
        "n_wins must not be negative",
        id="negative wins",
    ),
    pytest.param(
        "rule-a",
        rows((date(2026, 3, 2), 2, 1.5, 3)),
        "n_wins exceeds n_trades",
        id="wins over trades",
    ),
    pytest.param(
        "rule-a",
        rows((date(2026, 3, 2), 2, float("nan"), 1)),
        "missing or non-finite",
        id="NaN return",
    ),
    pytest.param(
        "rule-a",
        pd.DataFrame(rows((date(2026, 3, 2), 2, float("nan"), 1))),
        "missing or non-finite",
        id="NaN return from pandas, which arrives as a null",
    ),
    pytest.param(
        "rule-a",
        rows((date(2026, 3, 2), 2, float("inf"), 1)),
        "missing or non-finite",
        id="infinite return",
    ),
    pytest.param(
        "rule-a",
        rows((date(2026, 3, 2), 2, -float("inf"), 1)),
        "missing or non-finite",
        id="negative infinite return",
    ),
    pytest.param(
        "rule-a",
        rows((date(2026, 3, 2), 0, 0.01, 0)),
        "no trades",
        id="a return with zero trades",
    ),
    pytest.param(
        "rule-a",
        rows(GOOD_ROW, (date(2026, 3, 3), 0, 0.0, 0), (date(2026, 3, 4), 0, -2.0, 0)),
        "no trades",
        id="a return with zero trades on a later row",
    ),
    pytest.param(
        "rule-a",
        rows(GOOD_ROW, (date(2026, 3, 2), 1, 0.5, 0)),
        "repeated",
        id="a repeated date",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW, GOOD_ROW), "date", [DAY_ONE, NAIVE_DATES[0]]),
        "repeated",
        id="a repeated date written two ways",
    ),
    pytest.param(
        "rule-a",
        rows((date(2026, 2, 28), 1, 0.5, 0)),
        "outside the declared window",
        id="a date before the window",
    ),
    pytest.param(
        "rule-a",
        rows(GOOD_ROW, (date(2026, 4, 1), 1, 0.5, 0)),
        "outside the declared window",
        id="a date after the window",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "date", [datetime(2026, 3, 2, 14, 0, tzinfo=UTC)]),
        "time zone",
        id="a zoned datetime",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "date", ["2026-03-02T10:00:00+00:00"]),
        "time zone",
        id="an ISO string with an offset",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "date", ["2026-03-02T10:00:00Z"]),
        "time zone",
        id="an ISO string ending in Z",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "date", ["March 2"]),
        "not an ISO date",
        id="text that is not a date",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "date", [""]),
        "not an ISO date",
        id="empty text",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "date", [None]),
        "date has a missing value",
        id="a null date",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "date", [20260302]),
        "date must hold",
        id="a date as a number",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "n_trades", [2.0]),
        "n_trades must hold whole numbers",
        id="float trades",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "n_trades", [True]),
        "n_trades must hold whole numbers",
        id="bool trades",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "n_trades", ["2"]),
        "n_trades must hold whole numbers",
        id="text trades",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "n_trades", [None]),
        "n_trades has a missing value",
        id="null trades",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "n_wins", [None]),
        "n_wins has a missing value",
        id="null wins",
    ),
    # A null among real values keeps its column's type, and the aggregates that
    # check the other rules skip it: only the null count catches it.
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW, GOOD_ROW), "date", [DAY_ONE, None]),
        "date has a missing value",
        id="a null date among dates",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW, GOOD_ROW), "n_trades", [2, None]),
        "n_trades has a missing value",
        id="a null among trades",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW, GOOD_ROW), "n_wins", [1, None]),
        "n_wins has a missing value",
        id="a null among wins",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW, GOOD_ROW), "sum_return_pct", [1.5, None]),
        "sum_return_pct has a missing or non-finite value",
        id="a null among returns",
    ),
    pytest.param(
        "rule-a",
        with_column(
            rows(GOOD_ROW), "n_trades", pa.array([2**63 + 5], type=pa.uint64())
        ),
        "n_trades is out of range",
        id="trades beyond int64",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "n_trades", [2**63 + 5]),
        "could not be read",
        id="trades beyond int64 in a dict, which pyarrow cannot read",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "sum_return_pct", ["1.5"]),
        "sum_return_pct must hold numbers",
        id="text return",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "sum_return_pct", [True]),
        "sum_return_pct must hold numbers",
        id="bool return",
    ),
    pytest.param(
        "rule-a",
        with_column(rows(GOOD_ROW), "sum_return_pct", [2**60 + 1]),
        "sum_return_pct is out of range",
        id="an integer return a float cannot hold",
    ),
]


@pytest.mark.parametrize(("variant", "frame", "match"), BAD_DAILY)
def test_add_daily_rejects_bad_rows(fake, variant, frame, match):
    with run_block(declared_window=WINDOW) as run:
        run.variant("rule-a")
        with pytest.raises(LedgerError, match=match) as raised:
            run.add_daily(variant, frame)

    assert type(raised.value) is LedgerError
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerError"
    assert match in finish["error"]["message"]
    assert "daily.parquet" not in files_of(fake)
    assert finish["attachments"] == []


def test_a_date_repeated_in_a_later_call_is_refused_but_another_variant_may_use_it(
    fake,
):
    with run_block() as run:
        run.variant("rule-a")
        run.variant("rule-b")
        run.add_daily("rule-a", rows(GOOD_ROW))
        run.add_daily("rule-b", rows(GOOD_ROW))  # the same day, another variant
        with pytest.raises(LedgerError, match="repeated"):
            run.add_daily("rule-a", rows((date(2026, 3, 9), 1, 0.5, 0), GOOD_ROW))

    assert read_daily(fake).num_rows == 2


def test_a_refused_add_daily_adds_none_of_its_rows_and_remembers_none_of_its_dates(
    fake,
):
    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", rows(GOOD_ROW))
        with pytest.raises(LedgerError, match="n_wins exceeds"):
            run.add_daily(
                "rule-a",
                rows((date(2026, 3, 7), 1, 0.5, 1), (date(2026, 3, 8), 1, 0.5, 5)),
            )
        run.add_daily("rule-a", rows((date(2026, 3, 7), 1, 0.5, 1)))  # not remembered

    assert read_daily(fake).column("date").to_pylist() == [
        date(2026, 3, 2),
        date(2026, 3, 7),
    ]


def test_an_empty_daily_frame_adds_nothing_and_writes_no_file(fake):
    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", rows())

    assert files_of(fake) == {}
    finish = finish_of(fake)
    assert finish["status"] == "ok"
    assert finish["attachments"] == []


def test_a_daily_file_over_the_cap_ends_the_run_in_error(fake, monkeypatch, roots):
    monkeypatch.setattr("research_ledger.constants.DAILY_MAX_BYTES", 1024)
    report = roots.docs_tmp / "report.md"
    report.write_bytes(b"findings\n")

    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", rows(GOOD_ROW, (date(2026, 3, 3), 1, 0.5, 1)))
        run.attach(report)

    assert list(files_of(fake)) == ["report.md"]  # only the daily file is skipped
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerError"
    assert finish["error"]["message"].startswith("daily file over")
    assert [item["name"] for item in finish["attachments"]] == ["report.md"]


def test_the_daily_cap_message_names_the_real_cap(fake, monkeypatch):
    def oversize(table, sink, **options):
        sink.write(b"x" * (constants.DAILY_MAX_BYTES + 1))

    monkeypatch.setattr("pyarrow.parquet.write_table", oversize)

    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", rows(GOOD_ROW))

    assert finish_of(fake)["error"] == {
        "type": "LedgerError",
        "message": "daily file over 20 MiB",
    }
    assert files_of(fake) == {}


def test_the_daily_file_at_the_cap_is_uploaded(fake, monkeypatch):
    def exact(table, sink, **options):
        sink.write(b"x" * constants.DAILY_MAX_BYTES)

    monkeypatch.setattr("pyarrow.parquet.write_table", exact)

    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", rows(GOOD_ROW))

    assert finish_of(fake)["status"] == "ok"
    assert len(files_of(fake)["daily.parquet"]) == constants.DAILY_MAX_BYTES


# ── attachments ─────────────────────────────────────────────────────────────


@dataclass
class Roots:
    base: Path
    docs_tmp: Path
    experiments: Path
    plots: Path
    outside: Path

    @property
    def all(self) -> tuple[Path, ...]:
        return (self.docs_tmp, self.experiments, self.plots)


@pytest.fixture
def roots(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Roots:
    """Three attachment roots under a made-up checkout, and a folder outside them."""
    base = tmp_path.resolve() / "checkout"
    found = Roots(
        base=base,
        docs_tmp=base / "docs" / "tmp",
        experiments=base / "ml" / "experiments",
        plots=base / "ml" / "plots",
        outside=tmp_path.resolve() / "elsewhere",
    )
    for folder in (*found.all, found.outside):
        folder.mkdir(parents=True)
    monkeypatch.setattr("research_ledger.constants.ATTACHMENT_ROOTS", found.all)
    return found


def put(path: Path, data: bytes = b"made-up report\n") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def test_attach_stores_the_bytes_seen_at_the_call(fake, roots):
    report = put(roots.docs_tmp / "report.md", b"first version\n")

    with run_block() as run:
        run.attach(report)
        report.write_bytes(b"second version, written after the call\n")

    assert files_of(fake) == {"report.md": b"first version\n"}
    assert finish_of(fake)["attachments"] == [
        {
            "name": "report.md",
            "size": 14,
            "sha256": hashlib.sha256(b"first version\n").hexdigest(),
        }
    ]
    key = next(k for k in fake.objects if k.endswith("/files/report.md"))
    assert key.startswith(f"research-ledger/runs/{STUDY}/{sole_run(fake)[0]}/files/")
    stored = fake.objects[key]
    assert stored.metadata == {"sha256": hashlib.sha256(stored.body).hexdigest()}
    assert stored.content_type == "text/plain; charset=utf-8"
    assert finish_of(fake)["status"] == "ok"


def test_attachments_come_from_every_root_and_follow_the_daily_file_in_order(
    fake, roots
):
    chart = put(roots.plots / "chart.png", b"\x89PNG\r\n\x1a\n\xff\xfe\x00")
    table = put(roots.experiments / "table.csv", b"a,b\n1,2\n")
    report = put(roots.docs_tmp / "report.md", b"# findings\n")

    with run_block() as run:
        run.variant("rule-a")
        run.attach(chart)
        run.attach(str(table))  # a str is as good as a Path
        run.attach(report)
        run.add_daily("rule-a", rows(GOOD_ROW))  # added last, uploaded first

    assert upload_order(fake) == [
        "daily.parquet",
        "chart.png",
        "table.csv",
        "report.md",
    ]
    finish = finish_of(fake)
    assert [item["name"] for item in finish["attachments"]] == upload_order(fake)
    assert files_of(fake)["chart.png"] == b"\x89PNG\r\n\x1a\n\xff\xfe\x00"
    chart_key = next(k for k in fake.objects if k.endswith("/chart.png"))
    assert fake.objects[chart_key].content_type == "application/octet-stream"
    for item in finish["attachments"]:
        body = files_of(fake)[item["name"]]
        assert item["size"] == len(body)
        assert item["sha256"] == hashlib.sha256(body).hexdigest()


def test_a_relative_path_is_read_from_the_current_folder(fake, roots, monkeypatch):
    put(roots.docs_tmp / "report.md")
    monkeypatch.chdir(roots.base)

    with run_block() as run:
        run.attach(Path("docs") / "tmp" / "report.md")

    assert list(files_of(fake)) == ["report.md"]


OUTSIDE_PATHS = [
    pytest.param(
        lambda r: r.docs_tmp / ".." / "x.md",
        "outside the folders",
        id="a .. escape from docs/tmp",
    ),
    pytest.param(
        lambda r: r.outside / "x.md",
        "outside the folders",
        id="an absolute path outside the roots",
    ),
    pytest.param(
        lambda r: r.base / "docs" / "tmp-extra" / "x.md",
        "outside the folders",
        id="a sibling whose name starts like a root's",
    ),
    pytest.param(
        lambda r: r.docs_tmp / "missing.md",
        "cannot be resolved",
        id="a missing file",
    ),
    pytest.param(lambda r: r.docs_tmp, "not a file", id="a folder"),
    pytest.param(
        lambda r: "bad\0name.md", "cannot be resolved", id="a NUL in the path"
    ),
]


@pytest.mark.parametrize(("make_path", "match"), OUTSIDE_PATHS)
def test_attach_refuses_a_path_that_resolves_outside_the_roots(
    fake, roots, make_path, match
):
    put(roots.base / "docs" / "x.md")
    put(roots.outside / "x.md")
    put(roots.base / "docs" / "tmp-extra" / "x.md")

    with run_block() as run:
        with pytest.raises(LedgerError, match=match) as raised:
            run.attach(make_path(roots))

    assert type(raised.value) is LedgerError
    assert files_of(fake) == {}
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerError"
    assert finish["attachments"] == []


@pytest.mark.parametrize(
    "failure",
    [ValueError("embedded null byte"), RuntimeError("Symlink loop from 'x'")],
    ids=["a ValueError, as POSIX raises for a NUL", "a RuntimeError, from a loop"],
)
def test_attach_reports_whatever_resolve_raises_by_class(
    fake, roots, monkeypatch, failure
):
    """Which of these `resolve` raises depends on the platform and Python."""
    target = put(roots.docs_tmp / "report.md")
    real_resolve = Path.resolve

    def resolve(self, *args, **kwargs):
        if self.name == "report.md":
            raise failure
        return real_resolve(self, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", resolve)

    with run_block() as run:
        with pytest.raises(
            LedgerError, match=rf"cannot be resolved \({type(failure).__name__}\)"
        ) as raised:
            run.attach(target)

    assert str(failure) not in str(raised.value)
    assert files_of(fake) == {}
    assert finish_of(fake)["error"]["type"] == "LedgerError"


def test_attach_refuses_a_symlink_that_points_outside_the_roots(fake, roots):
    target = put(roots.outside / "target.md")
    link = roots.docs_tmp / "link.md"
    try:
        link.symlink_to(target)
    except OSError:
        pytest.skip("this machine cannot create symlinks")

    with run_block() as run:
        with pytest.raises(LedgerError, match="outside the folders"):
            run.attach(link)

    assert files_of(fake) == {}


def swap_drive_case(path: Path) -> Path:
    text = str(path)
    return Path(text[0].swapcase() + text[1:])


@pytest.mark.skipif(os.name != "nt", reason="drive letters exist on Windows only")
@pytest.mark.parametrize("swap", ["the file", "the roots"])
def test_attach_accepts_either_drive_letter_case(fake, roots, monkeypatch, swap):
    report = put(roots.docs_tmp / "report.md")
    attached = report
    if swap == "the file":
        attached = swap_drive_case(report)
    else:
        monkeypatch.setattr(
            "research_ledger.constants.ATTACHMENT_ROOTS",
            tuple(swap_drive_case(root) for root in roots.all),
        )

    with run_block() as run:
        run.attach(attached)

    assert list(files_of(fake)) == ["report.md"]
    assert finish_of(fake)["status"] == "ok"


def sized(*sizes: int):
    """Makes files f0.md, f1.md, ... of these sizes in docs/tmp."""
    return lambda r: [
        put(r.docs_tmp / f"f{number}.md", b"x" * size)
        for number, size in enumerate(sizes)
    ]


def two_files_one_name(r: Roots) -> list[Path]:
    return [
        put(r.docs_tmp / "a" / "same.md", b"one"),
        put(r.docs_tmp / "b" / "same.md", b"two"),
    ]


# (per-file cap, run cap, makes the paths, the error type and text of the LAST
# attach, the names accepted before it); a cap of None leaves the real one.
RULE_CASES = [
    pytest.param(
        10,
        100,
        sized(11),
        AttachmentTooLarge,
        "one attachment",
        [],
        id="over the file cap",
    ),
    pytest.param(
        10,
        15,
        sized(10, 6),
        AttachmentTooLarge,
        "for attachments",
        ["f0.md"],
        id="over the run cap",
    ),
    pytest.param(
        10,
        25,
        sized(10, 10, 6),
        AttachmentTooLarge,
        "for attachments",
        ["f0.md", "f1.md"],
        id="over the run cap on the third file",
    ),
    pytest.param(
        None,
        None,
        lambda r: [put(r.docs_tmp / "a.md")] * 2,
        LedgerError,
        "already has a file",
        ["a.md"],
        id="the same file twice",
    ),
    pytest.param(
        None,
        None,
        two_files_one_name,
        LedgerError,
        "already has a file",
        ["same.md"],
        id="two folders, one name",
    ),
    pytest.param(
        None,
        None,
        lambda r: [put(r.docs_tmp / "daily.parquet")],
        LedgerError,
        "daily results file",
        [],
        id="the daily file's name",
    ),
    pytest.param(
        None,
        None,
        lambda r: [put(r.docs_tmp / ".hidden.md")],
        LedgerError,
        "must match",
        [],
        id="a leading dot",
    ),
    pytest.param(
        None,
        None,
        lambda r: [put(r.docs_tmp / "my report.md")],
        LedgerError,
        "must match",
        [],
        id="a space",
    ),
    pytest.param(
        None,
        None,
        lambda r: [put(r.docs_tmp / "résumé.md")],
        LedgerError,
        "must match",
        [],
        id="non-ASCII",
    ),
    pytest.param(
        None,
        None,
        lambda r: [put(r.docs_tmp / ("n" * 126 + ".md"))],
        LedgerError,
        "must match",
        [],
        id="129 characters",
    ),
]


@pytest.mark.parametrize(
    ("per_file", "per_run", "make_paths", "error", "match", "kept"), RULE_CASES
)
def test_attach_enforces_the_caps_and_unique_names(
    fake, roots, monkeypatch, per_file, per_run, make_paths, error, match, kept
):
    if per_file is not None:
        monkeypatch.setattr("research_ledger.constants.ATTACHMENT_MAX_BYTES", per_file)
    if per_run is not None:
        monkeypatch.setattr(
            "research_ledger.constants.RUN_ATTACHMENTS_MAX_BYTES", per_run
        )
    paths = make_paths(roots)

    with run_block() as run:
        for path in paths[:-1]:
            run.attach(path)
        with pytest.raises(error, match=match) as raised:
            run.attach(paths[-1])

    assert type(raised.value) is error
    assert sorted(files_of(fake)) == sorted(kept)
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == error.__name__
    assert [item["name"] for item in finish["attachments"]] == kept


def test_files_exactly_at_the_caps_are_accepted(fake, roots, monkeypatch):
    monkeypatch.setattr("research_ledger.constants.ATTACHMENT_MAX_BYTES", 10)
    monkeypatch.setattr("research_ledger.constants.RUN_ATTACHMENTS_MAX_BYTES", 20)

    with run_block() as run:
        run.attach(put(roots.docs_tmp / "a.md", b"x" * 10))
        run.attach(put(roots.docs_tmp / "b.md", b"y" * 10))

    assert finish_of(fake)["status"] == "ok"
    assert sorted(files_of(fake)) == ["a.md", "b.md"]


def test_the_real_caps_are_5_and_25_mib():
    assert constants.ATTACHMENT_MAX_BYTES == 5 * 1024 * 1024
    assert constants.RUN_ATTACHMENTS_MAX_BYTES == 25 * 1024 * 1024
    assert constants.DAILY_MAX_BYTES == 20 * 1024 * 1024


def test_the_daily_file_does_not_count_toward_the_attachment_total(
    fake, roots, monkeypatch
):
    monkeypatch.setattr("research_ledger.constants.RUN_ATTACHMENTS_MAX_BYTES", 5)

    with run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", rows(GOOD_ROW))
        run.attach(put(roots.docs_tmp / "a.md", b"x" * 5))

    assert finish_of(fake)["status"] == "ok"
    assert sorted(files_of(fake)) == ["a.md", "daily.parquet"]


def test_a_failed_attach_is_not_remembered_by_the_total_or_the_names(
    fake, roots, monkeypatch
):
    monkeypatch.setattr("research_ledger.constants.ATTACHMENT_MAX_BYTES", 10)
    monkeypatch.setattr("research_ledger.constants.RUN_ATTACHMENTS_MAX_BYTES", 12)
    big = put(roots.docs_tmp / "same.md", b"x" * 11)

    with run_block() as run:
        with pytest.raises(AttachmentTooLarge):
            run.attach(big)
        big.write_bytes(b"x" * 10)
        run.attach(big)  # the same name, now small enough

    assert files_of(fake) == {"same.md": b"x" * 10}


def test_a_name_of_128_characters_is_accepted(fake, roots):
    name = "n" * 125 + ".md"
    assert len(name) == 128

    with run_block() as run:
        run.attach(put(roots.docs_tmp / name))

    assert list(files_of(fake)) == [name]


SECRET_BODY = f"intro\nthe key is {SECRET}\nend\n".encode()


@pytest.mark.parametrize("suffix", [".md", ".json", ".csv", ".log", ".MD", ".Txt"])
def test_a_text_attachment_holding_a_secret_is_refused_by_variable_name(
    fake, roots, monkeypatch, suffix
):
    use_secrets(monkeypatch, SECRETS)
    leaky = put(roots.docs_tmp / f"leaky{suffix}", SECRET_BODY)

    with run_block() as run:
        with pytest.raises(SecretInAttachment, match="DEMO_API_KEY") as raised:
            run.attach(leaky)
        # Not remembered: once the file is clean, the same name can be attached.
        leaky.write_bytes(b"clean now\n")
        run.attach(leaky)

    assert SECRET not in str(raised.value)
    assert files_of(fake) == {f"leaky{suffix}": b"clean now\n"}
    finish = finish_of(fake)
    assert finish["error"]["type"] == "SecretInAttachment"
    assert "DEMO_API_KEY" in finish["error"]["message"]
    assert all(SECRET.encode() not in stored.body for stored in fake.objects.values())


@pytest.mark.parametrize("suffix", [".md", ".png"])
def test_a_file_name_holding_a_secret_is_refused_by_variable_name(
    fake, roots, monkeypatch, suffix
):
    """The name becomes part of the R2 key, which finish.json also lists."""
    use_secrets(monkeypatch, SECRETS)
    named = put(roots.docs_tmp / f"report-{SECRET}{suffix}", b"clean body\n")

    with run_block() as run:
        with pytest.raises(SecretInAttachment, match="DEMO_API_KEY") as raised:
            run.attach(named)

    assert SECRET not in str(raised.value)
    assert files_of(fake) == {}
    finish = finish_of(fake)
    assert finish["error"]["type"] == "SecretInAttachment"
    assert "DEMO_API_KEY" in finish["error"]["message"]
    assert finish["attachments"] == []
    assert all(SECRET.encode() not in stored.body for stored in fake.objects.values())
    assert all(SECRET not in key for key in fake.objects)


def test_a_secret_in_a_file_that_is_not_text_is_stored_as_the_bytes_it_is(
    fake, roots, monkeypatch
):
    """Only the suffixes in TEXT_SUFFIXES are decoded and scanned."""
    use_secrets(monkeypatch, SECRETS)
    body = b"\x89PNG\r\n\x1a\n\xff\xfe\x00 not text \x00"
    chart = put(roots.plots / "chart.png", body)

    with run_block() as run:
        run.attach(chart)

    assert files_of(fake) == {"chart.png": body}
    assert finish_of(fake)["status"] == "ok"


def test_a_text_file_that_is_not_utf8_is_scanned_after_replacement(
    fake, roots, monkeypatch
):
    use_secrets(monkeypatch, SECRETS)
    body = b"\xff\xfe broken " + SECRET.encode() + b" \xc3\x28"

    with run_block() as run:
        with pytest.raises(SecretInAttachment, match="DEMO_API_KEY"):
            run.attach(put(roots.docs_tmp / "broken.txt", body))


@pytest.mark.usefixtures("fixed_environment")
def test_attach_sees_a_secret_added_to_the_environment_mid_run(
    fake, roots, monkeypatch
):
    """The scan at the call learns what arrived since the run began."""
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    leaky = put(roots.docs_tmp / "leaky.md", f"token {LATE}\n".encode())
    named = put(roots.docs_tmp / f"report-{LATE}.md", b"clean body\n")

    with run_block() as run:
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)
        with pytest.raises(SecretInAttachment, match="DEMO_LATE_TOKEN") as in_body:
            run.attach(leaky)
        with pytest.raises(SecretInAttachment, match="DEMO_LATE_TOKEN") as in_name:
            run.attach(named)

    assert LATE not in str(in_body.value) + str(in_name.value)
    assert files_of(fake) == {}
    assert finish_of(fake)["attachments"] == []


@pytest.mark.usefixtures("fixed_environment")
def test_a_secret_that_enters_the_environment_mid_run_is_caught_at_finish(
    fake, roots, monkeypatch
):
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    leaky = put(roots.docs_tmp / "leaky.md", f"token {LATE}\n".encode())
    clean = put(roots.docs_tmp / "clean.md", b"nothing to hide\n")
    chart = put(roots.plots / "chart.png", b"\x89PNG not text")

    with run_block() as run:
        run.attach(leaky)  # no secret is known yet
        run.attach(clean)
        run.attach(chart)
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)

    assert sorted(files_of(fake)) == ["chart.png", "clean.md"]
    assert upload_order(fake) == ["clean.md", "chart.png"]  # the rest still land
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "SecretInAttachment",
        "message": "leaky.md was left out of the ledger: it holds the value of "
        "DEMO_LATE_TOKEN",
    }
    assert [item["name"] for item in finish["attachments"]] == ["clean.md", "chart.png"]
    assert all(LATE.encode() not in stored.body for stored in fake.objects.values())


@pytest.mark.usefixtures("fixed_environment")
def test_every_leaky_file_is_dropped_but_the_first_cause_is_kept(
    fake, roots, monkeypatch
):
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    one = put(roots.docs_tmp / "one.md", f"a {LATE} b\n".encode())
    two = put(roots.docs_tmp / "two.md", f"c {ROTATED} d\n".encode())

    with run_block() as run:
        run.attach(one)
        run.attach(two)
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)
        monkeypatch.setenv("DEMO_ROTATED_TOKEN", ROTATED)

    assert files_of(fake) == {}
    error = finish_of(fake)["error"]
    assert error["type"] == "SecretInAttachment"
    assert error["message"].startswith("one.md was left out")
    assert "DEMO_LATE_TOKEN" in error["message"]


LATE_CAUSES = [
    pytest.param("clean", "error", ("LedgerError", "daily file over"), id="clean body"),
    pytest.param(
        "marked", "error", ("Marked", "first"), id="a cause marked by the body"
    ),
    pytest.param("raised", "error", ("ValueError", "boom"), id="a body that raised"),
    pytest.param(
        "interrupted",
        "error",
        ("KeyboardInterrupt", ""),
        id="an interrupted body, now an error",
    ),
    pytest.param(
        "exit0", "error", ("LedgerError", "daily file over"), id="SystemExit(0)"
    ),
    pytest.param("exit3", "error", ("SystemExit", "3"), id="SystemExit(3)"),
]


@pytest.mark.parametrize(("how", "status", "cause"), LATE_CAUSES)
def test_a_cause_found_at_finish_never_replaces_an_earlier_one(
    fake, monkeypatch, how, status, cause
):
    monkeypatch.setattr("research_ledger.constants.DAILY_MAX_BYTES", 1024)
    outcomes = {
        "raised": ValueError("boom"),
        "interrupted": KeyboardInterrupt(),
        "exit0": SystemExit(0),
        "exit3": SystemExit(3),
    }
    error = outcomes.get(how)
    raises = type(error) if error is not None else Exception

    def body():
        with run_block() as run:
            run.variant("rule-a")
            run.add_daily("rule-a", rows(GOOD_ROW, (date(2026, 3, 3), 1, 0.5, 1)))
            if how == "marked":
                run.mark_error("Marked", "first")
            if error is not None:
                raise error

    if error is None:
        body()
    else:
        with pytest.raises(raises):
            body()

    finish = finish_of(fake)
    assert finish["status"] == status
    assert finish["error"]["type"] == cause[0]
    assert finish["error"]["message"].startswith(cause[1])
    assert files_of(fake) == {}


# ── require_attachable_dir ──────────────────────────────────────────────────


@pytest.mark.parametrize("suffix", [".md", ".png"])
@pytest.mark.usefixtures("fixed_environment")
def test_a_file_name_that_holds_a_secret_by_finish_is_left_out(
    fake, roots, monkeypatch, suffix
):
    """The name is part of the R2 key, so it is checked again, text or not."""
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    named = put(roots.docs_tmp / f"report-{LATE}{suffix}", b"clean body\n")
    clean = put(roots.docs_tmp / "clean.md", b"nothing to hide\n")

    with run_block() as run:
        run.attach(named)  # no secret is known yet
        run.attach(clean)
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)

    assert list(files_of(fake)) == ["clean.md"]
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "SecretInAttachment",
        "message": "an attachment was left out of the ledger: its name holds the "
        "value of DEMO_LATE_TOKEN",
    }
    assert [item["name"] for item in finish["attachments"]] == ["clean.md"]
    assert all(LATE not in key for key in fake.objects)
    assert all(LATE.encode() not in stored.body for stored in fake.objects.values())


@pytest.mark.usefixtures("fixed_environment")
def test_a_variant_name_that_holds_a_secret_by_finish_keeps_the_daily_file_out(
    fake, monkeypatch
):
    """The name sits inside the binary Parquet file, which no record scan reads."""
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)

    with run_block() as run:
        run.variant("rule-a")
        run.variant(f"rule-{LATE}")
        run.add_daily("rule-a", rows(GOOD_ROW))
        run.add_daily(f"rule-{LATE}", rows(GOOD_ROW))
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)

    assert files_of(fake) == {}
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "SecretInAttachment",
        "message": "daily.parquet was left out of the ledger: a variant name holds "
        "the value of DEMO_LATE_TOKEN",
    }
    assert finish["attachments"] == []
    assert all(LATE.encode() not in stored.body for stored in fake.objects.values())


@pytest.mark.usefixtures("fixed_environment")
def test_a_variant_name_with_no_daily_rows_does_not_keep_the_daily_file_out(
    fake, monkeypatch
):
    """Only a name that is inside the file counts; the record redacts the rest."""
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)

    with run_block() as run:
        run.variant("rule-a")
        run.variant(f"rule-{LATE}")
        run.add_daily("rule-a", rows(GOOD_ROW))
        monkeypatch.setenv("DEMO_LATE_TOKEN", LATE)

    assert list(files_of(fake)) == ["daily.parquet"]
    assert finish_of(fake)["status"] == "ok"
    assert all(LATE.encode() not in stored.body for stored in fake.objects.values())


def test_sequential_runs_share_no_daily_rows_or_attachments_even_after_an_error(
    fake, roots
):
    report = put(roots.docs_tmp / "report.md", b"from the first run\n")
    with pytest.raises(RuntimeError), run_block() as run:
        run.variant("rule-a")
        run.add_daily("rule-a", rows(GOOD_ROW))
        run.attach(report)
        raise RuntimeError("the first run failed")

    with run_block() as run:
        run.variant("rule-a")  # a new run: no daily rows and no files carried over

    first, second = list(stored_runs(fake))
    first_files = [key for key in fake.objects if f"/{first}/files/" in key]
    assert sorted(key.rsplit("/", 1)[1] for key in first_files) == [
        "daily.parquet",
        "report.md",
    ]
    assert [key for key in fake.objects if f"/{second}/files/" in key] == []
    assert stored_runs(fake)[second]["finish"]["attachments"] == []
    assert stored_runs(fake)[second]["finish"]["status"] == "ok"


def test_a_later_run_may_add_the_same_variant_and_date_as_an_earlier_one(fake):
    for trades in (2, 3):
        with run_block() as run:
            run.variant("rule-a")
            run.add_daily("rule-a", rows((GOOD_ROW[0], trades, 1.5, 1)))

    for run_id, trades in zip(stored_runs(fake), (2, 3), strict=True):
        key = f"research-ledger/runs/{STUDY}/{run_id}/files/daily.parquet"
        table = pq.read_table(io.BytesIO(fake.objects[key].body))
        assert table.column("n_trades").to_pylist() == [trades]  # only its own row


def test_require_attachable_dir_refuses_a_folder_outside_the_roots_and_accepts_one_inside(
    fake, roots
):
    refused = [
        roots.outside / "reports",
        roots.docs_tmp / ".." / "elsewhere",
        roots.base / "docs" / "tmp-extra",
        roots.base,
    ]

    with run_block() as run:
        run.require_attachable_dir(roots.docs_tmp)  # a root itself
        run.require_attachable_dir(roots.plots / "new" / "deeper")  # need not exist
        run.require_attachable_dir(str(roots.experiments / "run-1"))
        for folder in refused:
            with pytest.raises(LedgerError) as raised:
                run.require_attachable_dir(folder)
            assert type(raised.value) is LedgerError
            assert str(raised.value) == (
                f"{folder} is outside docs/tmp/, ml/experiments/ and ml/plots/: "
                "the ledger could not keep this run's reports"
            )

    assert not (roots.plots / "new").exists()  # a check, not a mkdir
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == {
        "type": "LedgerError",
        "message": f"{refused[0]} is outside docs/tmp/, ml/experiments/ and "
        "ml/plots/: the ledger could not keep this run's reports",
    }


def test_a_scheduled_run_names_its_own_folder_when_it_refuses_a_directory(
    fake, tmp_path
):
    attach_root = tmp_path / "scheduled-out"
    attach_root.mkdir()
    outside = tmp_path / "elsewhere" / "reports"

    with scheduled_block(attach_root) as run:
        run.require_attachable_dir(attach_root / "inside" / "deeper")  # accepted
        with pytest.raises(LedgerError) as raised:
            run.require_attachable_dir(outside)

    message = str(raised.value)
    assert type(raised.value) is LedgerError
    assert message == (
        f"{outside} is outside this scheduled run's attachment folder: "
        "the ledger could not keep this run's reports"
    )
    # The three fixed roots are not the ones this run was given; neither they nor
    # the folder it was given are named.
    assert "docs/tmp" not in message
    assert str(attach_root) not in message
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == {"type": "LedgerError", "message": message}


def test_require_attachable_dir_accepts_a_folder_inside_a_root_in_any_drive_case(
    fake, roots
):
    if os.name != "nt":
        pytest.skip("drive letters exist on Windows only")

    with run_block() as run:
        run.require_attachable_dir(swap_drive_case(roots.plots / "run-1"))

    assert finish_of(fake)["status"] == "ok"


# ── a finish that cannot store a file ───────────────────────────────────────

UPLOAD_NOTE = (
    "research-ledger: an attachment was not stored ({name}); "
    "finish.json lists only the files that landed"
)
FILES_KEY = "research-ledger/runs/demo-study/*/files/{name}"


def fail_upload(fake: FakeS3, name: str, error: BaseException | None = None) -> None:
    fake.fail_next(
        "put_object",
        error or client_error(500, "InternalError", "PutObject"),
        key=FILES_KEY.format(name=name),
    )


def three_reports(roots: Roots) -> list[Path]:
    return [put(roots.docs_tmp / f"{name}.md", f"{name}\n".encode()) for name in "abc"]


UPLOAD_ERROR = (
    r"R2 write of research-ledger/runs/demo-study/\S+/files/b\.md failed: "
    r"InternalError, HTTP 500"
)


def test_an_upload_failure_ends_the_run_in_error(fake, roots, capsys):
    first, second, third = three_reports(roots)
    fail_upload(fake, "b.md")

    with pytest.raises(LedgerUnavailable, match=UPLOAD_ERROR) as raised:
        with run_block() as run:
            run.variant("rule-a")
            run.add_daily("rule-a", rows(GOOD_ROW))
            for path in (first, second, third):
                run.attach(path)

    # The daily file and a.md landed; b.md was tried and failed; c.md was never tried.
    assert upload_order(fake) == ["daily.parquet", "a.md", "b.md"]
    assert sorted(files_of(fake)) == ["a.md", "daily.parquet"]
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerUnavailable"
    assert re.fullmatch(UPLOAD_ERROR, finish["error"]["message"])
    assert [item["name"] for item in finish["attachments"]] == ["daily.parquet", "a.md"]
    assert getattr(raised.value, "__notes__", []) == []
    assert "finished (error)" in capsys.readouterr().err
    assert current_mode() is None


@pytest.mark.parametrize(
    ("error", "kind"),
    [
        (ValueError("boom"), "error"),
        (KeyboardInterrupt(), "error"),
        (SystemExit(3), "error"),
    ],
    ids=["ValueError", "KeyboardInterrupt", "SystemExit"],
)
def test_an_upload_failure_keeps_the_study_exception_with_notes(
    fake, roots, error, kind
):
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md")

    with pytest.raises(type(error)) as raised, run_block() as run:
        run.attach(first)
        run.attach(second)
        raise error

    assert raised.value is error
    headline, cause = error.__notes__
    assert headline == UPLOAD_NOTE.format(name="LedgerUnavailable")
    assert re.fullmatch(UPLOAD_ERROR, cause)
    finish = finish_of(fake)
    assert finish["status"] == kind
    assert finish["error"]["type"] == type(error).__name__
    assert [item["name"] for item in finish["attachments"]] == ["a.md"]


@pytest.mark.parametrize("code", [0, None], ids=["SystemExit(0)", "SystemExit(None)"])
def test_an_upload_failure_after_a_clean_exit_raises_the_upload_failure(
    fake, roots, code
):
    """A body that ended with `sys.exit(0)` did not fail, so a record that went
    wrong is raised, as for a body that returned: Python prints no note of a
    `SystemExit`, so the notes of the old behaviour were seen by nobody."""
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md")

    with pytest.raises(LedgerUnavailable, match=UPLOAD_ERROR) as raised:
        with run_block() as run:
            run.attach(first)
            run.attach(second)
            raise SystemExit(code)

    assert getattr(raised.value, "__notes__", []) == []
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerUnavailable"
    assert current_mode() is None


@pytest.mark.parametrize("code", [0, None], ids=["SystemExit(0)", "SystemExit(None)"])
def test_a_finish_write_failure_after_a_clean_exit_raises_unavailable(
    fake, capsys, code
):
    """`finish.json` failing after `sys.exit(0)` must not leave the process exit 0."""
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=FINISH_KEY
    )

    with pytest.raises(LedgerUnavailable, match="finish.json"):
        with run_block():
            raise SystemExit(code)

    assert set(sole_run(fake)[1]) == {"start"}
    assert "finished" not in capsys.readouterr().err
    assert current_mode() is None


def test_a_finish_write_failure_after_a_clean_exit_keeps_the_other_problems_as_notes(
    fake, roots
):
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md")
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=FINISH_KEY
    )

    with pytest.raises(LedgerUnavailable, match="finish.json") as raised:
        with run_block() as run:
            run.attach(first)
            run.attach(second)
            raise SystemExit(0)

    assert raised.value.__notes__[0] == UPLOAD_NOTE.format(name="LedgerUnavailable")
    assert re.fullmatch(UPLOAD_ERROR, raised.value.__notes__[1])


def test_a_finish_write_failure_after_a_failing_exit_prints_its_headline(fake, capsys):
    """Python prints nothing for a `SystemExit`, so a failing exit's notes would be
    invisible: the headline goes to stderr, and the exit status stays the study's."""
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=FINISH_KEY
    )

    with pytest.raises(SystemExit) as raised, run_block():
        raise SystemExit(1)

    assert raised.value.code == 1
    headline = FINISH_NOTE.format(name="LedgerUnavailable")
    assert headline in capsys.readouterr().err.splitlines()
    assert raised.value.__notes__[0] == headline  # a caller that reads notes
    assert current_mode() is None


def test_every_headline_of_a_failing_exit_is_printed_and_a_failing_stderr_is_ignored(
    fake, roots, monkeypatch
):
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md")
    monkeypatch.setattr(
        sys, "stderr", _StderrFailingOn("not stored", OSError("stderr is closed"))
    )

    with pytest.raises(SystemExit) as raised, run_block() as run:
        run.attach(first)
        run.attach(second)
        raise SystemExit(3)

    assert raised.value.code == 3  # the exit is not replaced by the print's OSError
    assert raised.value.__notes__[0] == UPLOAD_NOTE.format(name="LedgerUnavailable")


def test_a_study_error_other_than_an_exit_gets_its_headlines_as_notes_only(
    fake, capsys
):
    """Only a `SystemExit` is silent in Python; another exception prints its own notes."""
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=FINISH_KEY
    )

    with pytest.raises(ValueError), run_block():
        raise ValueError("boom")

    assert "finish.json was not written" not in capsys.readouterr().err


def test_an_upload_failure_never_replaces_a_cause_marked_earlier(fake, roots):
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md")

    with pytest.raises(LedgerUnavailable):
        with run_block() as run:
            run.mark_error("ExitCode", "2")
            run.attach(first)
            run.attach(second)

    assert finish_of(fake)["error"] == {"type": "ExitCode", "message": "2"}


def test_an_upload_failure_that_is_not_a_ledger_error_is_redacted_and_noted_by_class(
    fake, roots, monkeypatch
):
    use_secrets(monkeypatch, SECRETS)
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md", RuntimeError(f"client bug with {SECRET}"))

    with pytest.raises(RuntimeError, match="client bug"):
        with run_block() as run:
            run.attach(first)
            run.attach(second)

    assert finish_of(fake)["error"] == {
        "type": "RuntimeError",
        "message": "client bug with [redacted:DEMO_API_KEY]",
    }
    assert all(SECRET.encode() not in stored.body for stored in fake.objects.values())

    fail_upload(fake, "b.md", RuntimeError("client bug"))
    with pytest.raises(ValueError) as raised, run_block() as run:
        run.attach(first)
        run.attach(second)
        raise ValueError("boom")

    assert raised.value.__notes__ == [UPLOAD_NOTE.format(name="RuntimeError")]


def test_an_upload_failure_followed_by_a_finish_failure_leaves_the_run_running(
    fake, roots
):
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md")
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=FINISH_KEY
    )

    with pytest.raises(LedgerUnavailable, match="finish.json") as raised:
        with run_block() as run:
            run.attach(first)
            run.attach(second)

    assert set(sole_run(fake)[1]) == {"start"}  # no finish.json: abandoned later
    assert raised.value.__notes__[0] == UPLOAD_NOTE.format(name="LedgerUnavailable")
    assert re.fullmatch(UPLOAD_ERROR, raised.value.__notes__[1])
    assert current_mode() is None


def test_an_upload_and_a_finish_failure_after_a_study_error_note_both(fake, roots):
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md")
    fake.fail_next(
        "put_object", client_error(500, "InternalError", "PutObject"), key=FINISH_KEY
    )

    with pytest.raises(ValueError) as raised, run_block() as run:
        run.attach(first)
        run.attach(second)
        raise ValueError("boom")

    notes = raised.value.__notes__
    assert notes[0] == FINISH_NOTE.format(name="LedgerUnavailable")
    assert re.fullmatch(r"R2 write of \S+/finish\.json failed: .*", notes[1])
    assert notes[2] == UPLOAD_NOTE.format(name="LedgerUnavailable")
    assert re.fullmatch(UPLOAD_ERROR, notes[3])
    assert len(notes) == 4


def test_an_upload_failure_and_an_unprintable_finished_line_note_each_other(
    fake, roots, monkeypatch
):
    first, second, _ = three_reports(roots)
    fail_upload(fake, "b.md")
    monkeypatch.setattr(
        sys, "stderr", _StderrFailingOn("finished", OSError("stderr is closed"))
    )

    with pytest.raises(LedgerUnavailable, match=UPLOAD_ERROR) as raised:
        with run_block() as run:
            run.attach(first)
            run.attach(second)

    assert raised.value.__notes__ == [FINISHED_LINE_NOTE]

    fail_upload(fake, "b.md")
    with pytest.raises(ValueError) as study:
        with run_block() as run:
            run.attach(first)
            run.attach(second)
            raise ValueError("boom")

    headline, cause, printing = study.value.__notes__
    assert headline == UPLOAD_NOTE.format(name="LedgerUnavailable")
    assert re.fullmatch(UPLOAD_ERROR, cause)
    assert printing == FINISHED_LINE_NOTE


# ── messages that quote what a study passed in ─────────────────────────────

# A made-up secret that is longer than every cut a message makes and holds a quote
# and a backslash, which `repr` escapes: neither a cut nor an escape may leave a
# piece of it in a record. (A file name cannot hold a backslash on Windows, so the
# name tests use the quote-only form.)
LEAKY = "k'3f9\\a1b2c3d4e5f6-" * 4
LEAKY_NAME = "n'a1b2c3d4e5f6-" * 6
LEAKY_WINDOW = 6


def assert_no_piece_of(fake: FakeS3, secret: str) -> None:
    """No six characters of `secret` are in any string of the finish record."""
    text = "\0".join(ledger._strings_of(finish_of(fake)))
    for index in range(len(secret) - LEAKY_WINDOW + 1):
        assert secret[index : index + LEAKY_WINDOW] not in text


def test_a_date_that_holds_a_secret_is_left_out_of_the_message(fake, monkeypatch):
    use_secrets(monkeypatch, {LEAKY: "DEMO_LEAKY_KEY"})

    with run_block() as run:
        with pytest.raises(ValueError, match="not an ISO date") as raised:
            run.observe_dates(["z" * 20 + LEAKY])

    assert "DEMO_LEAKY_KEY" in str(raised.value)  # the name, as `variant` gives it
    assert_no_piece_of(fake, LEAKY)
    assert finish_of(fake)["status"] == "error"


def test_a_date_that_is_not_a_secret_is_still_quoted_cut_at_40(fake):
    with run_block() as run:
        with pytest.raises(ValueError, match="not an ISO date") as raised:
            run.observe_dates(["March " + "9" * 60])

    assert "'March " + "9" * 34 + "'" in str(raised.value)


def test_a_file_name_that_holds_a_secret_is_left_out_of_the_pattern_message(
    fake, roots, monkeypatch
):
    use_secrets(monkeypatch, {LEAKY_NAME: "DEMO_LEAKY_NAME"})
    report = put(roots.docs_tmp / ("x " + LEAKY_NAME + ".md"))  # a space: no match

    with run_block() as run:
        with pytest.raises(LedgerError, match="must match") as raised:
            run.attach(report)

    assert "DEMO_LEAKY_NAME" in str(raised.value)
    assert_no_piece_of(fake, LEAKY_NAME)


def test_a_path_that_holds_a_secret_is_left_out_of_the_resolve_message(
    fake, roots, monkeypatch
):
    use_secrets(monkeypatch, {LEAKY_NAME: "DEMO_LEAKY_NAME"})
    # Padded so the 200-character cut falls inside the secret: nine of its characters
    # are shown to a message that cuts first.
    padding = "d" * (190 - len(str(roots.docs_tmp)))
    missing = roots.docs_tmp / padding / (LEAKY_NAME + ".md")
    assert str(missing).index(LEAKY_NAME) < 200 < len(str(missing))

    with run_block() as run:
        with pytest.raises(LedgerError, match="cannot be resolved") as raised:
            run.attach(missing)

    assert "DEMO_LEAKY_NAME" in str(raised.value)
    assert_no_piece_of(fake, LEAKY_NAME)


def test_a_path_that_is_not_a_secret_is_still_shown_cut_at_200(fake, roots):
    missing = roots.docs_tmp / ("d" * 190) / "missing.md"

    with run_block() as run:
        with pytest.raises(LedgerError, match="cannot be resolved") as raised:
            run.attach(missing)

    assert str(missing)[:200] in str(raised.value)
    assert str(missing)[:201] not in str(raised.value)


def test_a_variant_name_that_holds_a_secret_is_left_out_of_the_daily_message(
    fake, monkeypatch
):
    use_secrets(monkeypatch, {LEAKY: "DEMO_LEAKY_KEY"})

    with run_block() as run:
        with pytest.raises(LedgerError, match="needs a variant declared") as raised:
            run.add_daily("z" * 10 + LEAKY, rows(GOOD_ROW))

    assert "DEMO_LEAKY_KEY" in str(raised.value)
    assert_no_piece_of(fake, LEAKY)


def test_a_metrics_key_that_holds_a_secret_is_left_out_of_the_place(fake, monkeypatch):
    use_secrets(monkeypatch, {LEAKY: "DEMO_LEAKY_KEY"})

    with run_block() as run:
        with pytest.raises(TypeError, match="bytes") as raised:
            run.metrics({"outer": {LEAKY: b"not a record value"}})

    assert LEAKY not in str(raised.value)
    assert_no_piece_of(fake, LEAKY)
    assert finish_of(fake)["error"]["type"] == "TypeError"


def test_a_metrics_key_with_a_quote_or_a_long_text_is_named_by_position(fake):
    """Not a secret, but `repr` would escape it or the message would be long."""
    with run_block() as run:
        with pytest.raises(TypeError, match=r"metrics\[key 2\].*bytes"):
            run.metrics({"a": 1, "b": 2, "it's": b"x"})
        with pytest.raises(TypeError, match=r"metrics\[key 1\].*bytes"):
            run.metrics({"a": 1, "k" * 200: b"x"})
    assert finish_of(fake)["status"] == "error"


# ── child mode ──────────────────────────────────────────────────────────────


def child_env(
    monkeypatch: pytest.MonkeyPatch,
    summary: Path | None = None,
    parent: str = RUN_ID,
) -> None:
    """Set the two internal variables as the nightly parent sets them for a child."""
    monkeypatch.setenv(constants.PARENT_RUN_ENV, parent)
    if summary is None:
        monkeypatch.delenv(constants.CHILD_SUMMARY_ENV, raising=False)
    else:
        monkeypatch.setenv(constants.CHILD_SUMMARY_ENV, str(summary))


def parent_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(constants.PARENT_RUN_ENV, raising=False)
    monkeypatch.delenv(constants.CHILD_SUMMARY_ENV, raising=False)


def read_summary(path: Path) -> dict[str, Any]:
    body = path.read_bytes()
    summary = json.loads(body)
    assert body == canonical(summary)  # the same canonical JSON as a record
    return summary


def study_body(run: ledger.Run) -> None:
    run.observe_dates(["2026-03-01", "2026-03-05"])
    run.variant("rule-1", params={"k": np.int64(5)})
    run.metrics({"n": np.int64(3), "when": date(2026, 3, 1), "ratio": float("nan")})


STUDY_SUMMARY = {
    "schema": 1,
    "parent_id": RUN_ID,
    "observed_window": {"start": "2026-03-01", "end": "2026-03-05"},
    "all_history": False,
    "variants": [{"name": "rule-1", "params": {"k": 5}}],
    "metrics": {"n": 3, "when": "2026-03-01", "ratio": None},
    "error": None,
}


def test_child_mode_writes_nothing_and_still_validates(
    fake, monkeypatch, tmp_path, capsys
):
    child_env(monkeypatch)
    use_secrets(monkeypatch, {"secretvariant1": "DEMO_VARIANT_VALUE"})
    anywhere = put(tmp_path / "anywhere.md")  # outside every root

    with run_block(declared_window=("2026-01-02", "2026-02-03")) as run:
        assert current_mode() == "scheduled"
        assert (run.run_id, run.study, run.mode) == (RUN_ID, STUDY, "scheduled")
        run.observe_dates(["2026-01-15"])
        with pytest.raises(LedgerWindowError):
            run.observe_dates(["2026-03-01"])
        run.variant("rule-1", params={"k": 1})
        with pytest.raises(LedgerError, match="DEMO_VARIANT_VALUE"):
            run.variant("rule-secretvariant1-x")  # the child learned the secrets
        with pytest.raises(LedgerError, match="rule-1"):
            run.variant("rule-1", params={"k": 2})
        run.metrics({"n": 1})
        with pytest.raises(TypeError):
            run.metrics({"x": b"bytes"})
        run.add_daily("rule-1", rows((date(2026, 1, 20), 1, 1.0, 1)))
        with pytest.raises(LedgerError, match="repeated"):
            run.add_daily("rule-1", rows((date(2026, 1, 20), 1, 1.0, 1)))
        with pytest.raises(LedgerError, match="outside the declared window"):
            run.add_daily("rule-1", rows((date(2026, 3, 1), 1, 1.0, 1)))
        run.attach(anywhere)  # the parent attaches from its own root
        with pytest.raises(LedgerError, match="cannot be resolved"):
            run.attach(tmp_path / "missing.md")
        with pytest.raises(LedgerError, match="not a file"):
            run.attach(tmp_path)

    assert fake.calls == []
    assert fake.objects.keys() == set(constants.CANARY_KEYS)
    assert capsys.readouterr().out == ""
    assert current_mode() is None


def test_a_child_opens_no_store_and_checks_no_lock(fake, monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("a child must not reach the ledger")

    monkeypatch.setattr("research_ledger.store.open_store", refuse)
    monkeypatch.setattr("research_ledger.store.check_lock", refuse)
    child_env(monkeypatch)
    ran = []

    with run_block():
        ran.append(True)

    assert ran == [True]


def test_a_child_announces_itself_on_stderr_only(fake, monkeypatch, capsys):
    child_env(monkeypatch)

    with run_block() as run:
        run.variant("a")
        run.metrics({"n": 1})

    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err.splitlines() == [
        f"research-ledger: child of run {RUN_ID} (demo-study), recorded by the parent"
    ]


def test_a_failing_announcement_is_the_childs_error_and_the_body_never_starts(
    fake, monkeypatch, tmp_path
):
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary)
    monkeypatch.setattr(
        sys, "stderr", _StderrFailingOn("child of run", OSError("stderr is closed"))
    )
    ran = []

    with pytest.raises(OSError, match="stderr is closed"), run_block():
        ran.append(True)

    assert ran == []
    assert read_summary(summary)["variants"] == []  # the summary is still written
    assert current_mode() is None


MALFORMED_IDS = [
    pytest.param("", id="empty"),
    pytest.param("not-a-run-id", id="text"),
    pytest.param(RUN_ID + "\n", id="a trailing newline"),
    pytest.param(" " + RUN_ID, id="a leading space"),
    pytest.param(RUN_ID.upper(), id="upper case"),
    pytest.param(RUN_ID[:-1], id="one character short"),
    pytest.param(RUN_ID + "0", id="one character long"),
]


@pytest.mark.parametrize("parent", MALFORMED_IDS)
def test_child_mode_rejects_a_malformed_parent_run_id(
    fake, monkeypatch, tmp_path, parent
):
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary, parent)
    ran = []

    with pytest.raises(LedgerError, match=constants.PARENT_RUN_ENV) as raised:
        with run_block():
            ran.append(True)

    assert type(raised.value) is LedgerError
    if parent.strip():
        assert parent.strip() not in str(raised.value)  # the value is never echoed
    assert ran == []
    assert fake.calls == []
    assert not summary.exists()
    assert current_mode() is None


MARKED = {"type": "ExitCode", "message": "2"}
CHILD_ENDINGS = [
    pytest.param("returns", None, None, id="the body returns"),
    pytest.param(
        "raises",
        ValueError("boom"),
        {"type": "ValueError", "message": "boom"},
        id="the body raises",
    ),
    pytest.param(
        "interrupted",
        KeyboardInterrupt(),
        {"type": "KeyboardInterrupt", "message": ""},
        id="the body is interrupted",
    ),
    pytest.param(
        "exits",
        SystemExit(2),
        {"type": "SystemExit", "message": "2"},
        id="the body exits",
    ),
    pytest.param("exits", SystemExit(0), None, id="the body exits with 0"),
    pytest.param("marks", None, MARKED, id="the body marks an error"),
    pytest.param(
        "marks", ValueError("later"), MARKED, id="a marked cause beats the exception"
    ),
]


@pytest.mark.parametrize(("how", "error", "reported"), CHILD_ENDINGS)
def test_a_child_writes_its_summary_where_the_parent_said_even_on_error(
    fake, monkeypatch, tmp_path, how, error, reported
):
    """The summary's `error` is the cause `_outcome` gives, as `finish.json` has it."""
    summary = tmp_path / "work" / "ledger-child.json"
    summary.parent.mkdir()
    child_env(monkeypatch, summary)

    def body():
        with run_block(declared_window=("2026-03-01", "2026-03-31")) as run:
            study_body(run)
            if how == "marks":
                run.mark_error("ExitCode", "2")
            if error is not None:
                raise error

    if error is None:
        body()
    else:
        with pytest.raises(type(error)) as raised:
            body()
        assert raised.value is error
        assert getattr(error, "__notes__", []) == []

    assert read_summary(summary) == {**STUDY_SUMMARY, "error": reported}
    assert [p.name for p in summary.parent.iterdir()] == ["ledger-child.json"]
    assert fake.calls == []


def test_a_child_that_catches_its_own_window_error_still_tells_the_parent(
    fake, monkeypatch, tmp_path, parent_run
):
    """The same run recorded directly ends `error`: `observe_dates` marks it."""
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary)
    with run_block(declared_window=("2026-03-01", "2026-03-05")) as run:
        study_body(run)
        with pytest.raises(LedgerWindowError):
            run.observe_dates(["2026-04-01"])  # the study catches it and goes on

    reported = read_summary(summary)["error"]
    assert reported["type"] == "LedgerWindowError"
    assert "2026-04-01" in reported["message"]
    parent_env(monkeypatch)

    with scheduled_block(tmp_path) as parent:
        parent.adopt_child_summary(summary)

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == reported
    assert finish["variants"] == STUDY_SUMMARY["variants"]  # the rest is adopted too


def test_a_childs_summary_says_so_when_nothing_was_observed_and_when_all_history_was(
    monkeypatch, tmp_path
):
    first, second = tmp_path / "first.json", tmp_path / "second.json"

    child_env(monkeypatch, first)
    with run_block():
        pass
    child_env(monkeypatch, second)
    with run_block() as run:
        run.observe_dates(["2026-03-01"])
        run.observe_all_history()

    assert read_summary(first) == {
        "schema": 1,
        "parent_id": RUN_ID,
        "observed_window": None,
        "all_history": False,
        "variants": [],
        "metrics": {},
        "error": None,
    }
    assert read_summary(second) == {
        "schema": 1,
        "parent_id": RUN_ID,
        "observed_window": {"start": "2026-03-01", "end": "2026-03-01"},
        "all_history": True,
        "variants": [],
        "metrics": {},
        "error": None,
    }


def test_the_summary_replaces_an_older_file_through_a_temp_file_in_its_own_folder(
    monkeypatch, tmp_path
):
    summary = put(tmp_path / "ledger-child.json", b'{"stale": true}')
    child_env(monkeypatch, summary)
    seen: list[tuple[Path, Path, bytes, bytes]] = []
    real_replace = os.replace

    def spy(source, target):
        if Path(target) == summary:
            before = Path(target).read_bytes()
            seen.append((Path(source), Path(target), Path(source).read_bytes(), before))
        real_replace(source, target)

    monkeypatch.setattr("research_ledger.ledger.os.replace", spy)

    with run_block() as run:
        study_body(run)

    [(source, target, written, before)] = seen
    assert target == summary
    assert source.parent == summary.parent  # a sibling file, in the target's folder
    assert source != summary
    assert before == b'{"stale": true}'  # the target held the old bytes until the swap
    assert json.loads(written) == STUDY_SUMMARY  # the temp file was already complete
    assert read_summary(summary) == STUDY_SUMMARY
    assert not source.exists()


@pytest.mark.parametrize("value", [None, ""], ids=["unset", "empty"])
def test_a_child_without_a_summary_path_writes_no_file(monkeypatch, tmp_path, value):
    monkeypatch.chdir(tmp_path)
    child_env(monkeypatch)
    if value is not None:
        monkeypatch.setenv(constants.CHILD_SUMMARY_ENV, value)

    with run_block() as run:
        study_body(run)

    assert list(tmp_path.iterdir()) == []


def test_the_summary_variable_alone_does_not_make_a_run_a_child(
    fake, monkeypatch, tmp_path
):
    summary = tmp_path / "ledger-child.json"
    parent_env(monkeypatch)
    monkeypatch.setenv(constants.CHILD_SUMMARY_ENV, str(summary))

    with run_block() as run:
        study_body(run)

    assert finish_of(fake)["status"] == "ok"  # recorded as usual
    assert current_mode() is None
    assert not summary.exists()


def test_a_summary_that_cannot_be_written_is_raised_after_a_clean_body(
    monkeypatch, tmp_path
):
    child_env(monkeypatch, tmp_path / "no-such-folder" / "ledger-child.json")

    with pytest.raises(OSError) as raised, run_block():
        pass

    assert getattr(raised.value, "__notes__", []) == []
    assert current_mode() is None


def test_a_summary_that_cannot_be_written_is_raised_after_a_clean_exit(
    monkeypatch, tmp_path
):
    """`sys.exit(0)` is a clean body: the parent must not see an exit 0 with no summary."""
    child_env(monkeypatch, tmp_path / "no-such-folder" / "ledger-child.json")

    with pytest.raises(FileNotFoundError), run_block():
        raise SystemExit(0)

    assert current_mode() is None


def test_a_summary_that_cannot_be_written_after_a_failing_exit_keeps_the_exit(
    monkeypatch, tmp_path, capsys
):
    child_env(monkeypatch, tmp_path / "no-such-folder" / "ledger-child.json")

    with pytest.raises(SystemExit) as raised, run_block():
        raise SystemExit(2)

    assert raised.value.code == 2
    headline = (
        "research-ledger: the child summary could not be written "
        "(FileNotFoundError); the parent will not see this run's variants"
    )
    assert raised.value.__notes__ == [headline]
    assert headline in capsys.readouterr().err.splitlines()


def test_a_summary_that_cannot_be_written_is_noted_on_the_study_exception(
    monkeypatch, tmp_path
):
    child_env(monkeypatch, tmp_path / "no-such-folder" / "ledger-child.json")

    with pytest.raises(ValueError) as raised, run_block():
        raise ValueError("boom")

    assert raised.value.__notes__ == [
        "research-ledger: the child summary could not be written "
        "(FileNotFoundError); the parent will not see this run's variants"
    ]
    assert current_mode() is None


REPLACE_FAILURES = [
    pytest.param(PermissionError("replace refused"), id="an OSError"),
    pytest.param(RuntimeError("replace refused"), id="not an OSError"),
    pytest.param(KeyboardInterrupt(), id="an interrupt"),
]


@pytest.mark.parametrize("failure", REPLACE_FAILURES)
def test_a_summary_whose_swap_fails_leaves_no_temp_file_and_the_old_summary(
    monkeypatch, tmp_path, failure
):
    summary = put(tmp_path / "ledger-child.json", b'{"stale": true}')
    child_env(monkeypatch, summary)

    def refuse(source, target):
        raise failure

    monkeypatch.setattr("research_ledger.ledger.os.replace", refuse)

    with pytest.raises(type(failure)) as raised:
        with run_block() as run:
            study_body(run)

    assert raised.value is failure
    assert [p.name for p in tmp_path.iterdir()] == ["ledger-child.json"]
    assert summary.read_bytes() == b'{"stale": true}'
    assert current_mode() is None


def test_a_summary_that_fails_part_way_through_the_write_leaves_no_temp_file(
    monkeypatch, tmp_path
):
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary)
    real_write = Path.write_bytes

    def half_write(self, data):
        real_write(self, data[: len(data) // 2])
        raise OSError("the disk is full")

    monkeypatch.setattr(Path, "write_bytes", half_write)

    with pytest.raises(OSError, match="the disk is full"), run_block() as run:
        study_body(run)

    assert list(tmp_path.iterdir()) == []


def test_a_temp_file_that_cannot_be_removed_does_not_hide_the_swap_failure(
    monkeypatch, tmp_path
):
    child_env(monkeypatch, tmp_path / "ledger-child.json")

    def refuse(source, target):
        raise RuntimeError("replace refused")

    def stuck(self, missing_ok=False):
        raise PermissionError("unlink refused")

    monkeypatch.setattr("research_ledger.ledger.os.replace", refuse)
    monkeypatch.setattr(Path, "unlink", stuck)

    with pytest.raises(RuntimeError, match="replace refused"), run_block() as run:
        study_body(run)

    assert [p.suffix for p in tmp_path.iterdir()] == [".tmp"]  # kept: unlink failed


def test_sequential_child_runs_share_no_state(monkeypatch, tmp_path):
    first, second = tmp_path / "first.json", tmp_path / "second.json"
    child_env(monkeypatch, first)
    with pytest.raises(RuntimeError), run_block() as run:
        study_body(run)
        raise RuntimeError("first run failed")
    child_env(monkeypatch, second)
    with run_block() as run:
        run.variant("rule-1", params={"k": 6})  # no conflict: a new run

    assert read_summary(first) == {
        **STUDY_SUMMARY,
        "error": {"type": "RuntimeError", "message": "first run failed"},
    }
    second_summary = read_summary(second)
    assert second_summary["variants"] == [{"name": "rule-1", "params": {"k": 6}}]
    assert second_summary["error"] is None  # the first run's error is not carried
    assert read_summary(second)["observed_window"] is None


def test_require_attachable_dir_is_a_no_op_in_a_child(fake, monkeypatch, roots):
    child_env(monkeypatch)

    with run_block() as run:
        run.require_attachable_dir(roots.outside / "reports")
        run.require_attachable_dir(roots.base)

    assert fake.calls == []


def test_a_run_inside_another_is_refused_in_every_mode(fake, monkeypatch, tmp_path):
    with scheduled_block(tmp_path) as outer:
        with pytest.raises(LedgerError) as raised, run_block():
            pass
        with pytest.raises(LedgerError), scheduled_block(tmp_path):
            pass
        assert str(raised.value) == f"a run is already active: {outer.run_id}"
        assert current_mode() == "scheduled"
    with run_block():
        with pytest.raises(LedgerError, match="already active"):
            with scheduled_block(tmp_path):
                pass
    child_env(monkeypatch)
    with run_block():
        with pytest.raises(LedgerError, match="already active"):
            with run_block():
                pass


# ── adopting a child's summary ──────────────────────────────────────────────


def scheduled_block(root: Path, **overrides: Any):
    kwargs: dict[str, Any] = {
        "argv": ["nightly.py", "report"],
        "params": {},
        "attach_root": root,
        "child_environ": {},
    }
    kwargs.update(overrides)
    return scheduled_run(STUDY, **kwargs)


def valid_summary(**changes: Any) -> dict[str, Any]:
    summary: dict[str, Any] = {
        "schema": 1,
        "parent_id": RUN_ID,
        "observed_window": {"start": "2026-02-01", "end": "2026-02-20"},
        "all_history": False,
        "variants": [{"name": "rule-1", "params": {"k": 1}}],
        "metrics": {"n": 3},
        "error": None,
    }
    summary.update(changes)
    return summary


OTHER_RUN_ID = "20261222T231500124Z-1a2b3c4d"  # a run that is not `RUN_ID`


@pytest.fixture
def parent_run(monkeypatch: pytest.MonkeyPatch) -> str:
    """The id the next recorded run gets: `RUN_ID`, the one a summary names, which
    a test writes before the parent's run opens. One run a test."""
    monkeypatch.setattr(ledger, "mint_run_id", lambda moment: RUN_ID)
    return RUN_ID


def dropped(summary: dict[str, Any], field: str) -> dict[str, Any]:
    return {name: value for name, value in summary.items() if name != field}


def write_summary(path: Path, content: Any) -> Path:
    return put(
        path, content if isinstance(content, bytes) else json.dumps(content).encode()
    )


def test_the_parent_adopts_a_child_summary(fake, tmp_path, parent_run):
    summary = write_summary(
        tmp_path / "ledger-child.json",
        valid_summary(
            variants=[
                {"name": "rule-1", "params": {"k": 1}},
                {"name": "rule-2", "params": {}},
            ],
            metrics={"n": 3, "z": 9},
        ),
    )

    with scheduled_block(tmp_path) as run:
        run.observe_dates(["2026-02-10", "2026-02-25"])
        run.variant("rule-0")
        run.variant("rule-1", params={"k": 1})  # the same name and params: shared
        run.metrics({"n": 1, "m": 2})
        run.adopt_child_summary(summary)

    finish = finish_of(fake)
    assert finish["status"] == "ok"
    assert finish["observed_window"] == {"start": "2026-02-01", "end": "2026-02-25"}
    assert finish["variants"] == [
        {"name": "rule-0", "params": {}},
        {"name": "rule-1", "params": {"k": 1}},
        {"name": "rule-2", "params": {}},
    ]
    assert finish["metrics"] == {"n": 3, "m": 2, "z": 9}  # the child's value wins


WINDOW_MERGES = [
    pytest.param(
        None, False, {"start": "2026-02-01", "end": "2026-02-20"}, id="the child's"
    ),
    pytest.param(
        ("2026-02-05", "2026-02-10"),
        False,
        {"start": "2026-02-01", "end": "2026-02-20"},
        id="the parent's inside the child's",
    ),
    pytest.param(
        ("2026-01-10", "2026-03-01"),
        False,
        {"start": "2026-01-10", "end": "2026-03-01"},
        id="the parent's around the child's",
    ),
    pytest.param(
        ("2026-01-10", "2026-02-10"),
        False,
        {"start": "2026-01-10", "end": "2026-02-20"},
        id="the parent's earlier",
    ),
    pytest.param(
        ("2026-02-10", "2026-03-01"),
        False,
        {"start": "2026-02-01", "end": "2026-03-01"},
        id="the parent's later",
    ),
    pytest.param(None, True, None, id="the child read all history"),
    pytest.param(
        ("2026-02-05", "2026-02-10"), True, None, id="all history, parent dated"
    ),
]


@pytest.mark.parametrize(("parent_dates", "child_all", "expected"), WINDOW_MERGES)
def test_adopting_merges_the_window_and_ors_the_all_history_flag(
    fake, tmp_path, parent_run, parent_dates, child_all, expected
):
    summary = write_summary(
        tmp_path / "ledger-child.json", valid_summary(all_history=child_all)
    )

    with scheduled_block(tmp_path) as run:
        if parent_dates is not None:
            run.observe_dates(list(parent_dates))
        run.adopt_child_summary(summary)

    assert window_of(fake) == expected


def test_a_child_that_read_nothing_dated_leaves_the_parents_window(
    fake, tmp_path, parent_run
):
    summary = write_summary(
        tmp_path / "ledger-child.json", valid_summary(observed_window=None)
    )

    with scheduled_block(tmp_path) as run:
        run.observe_dates(["2026-02-05"])
        run.adopt_child_summary(summary)
        run.adopt_child_summary(summary)  # a second adoption changes nothing more

    assert window_of(fake) == {"start": "2026-02-05", "end": "2026-02-05"}


def test_a_parent_that_read_all_history_stays_all_history(fake, tmp_path, parent_run):
    summary = write_summary(tmp_path / "ledger-child.json", valid_summary())

    with scheduled_block(tmp_path) as run:
        run.observe_all_history()
        run.adopt_child_summary(summary)

    assert window_of(fake) is None


def test_a_real_childs_summary_goes_into_the_parents_finish_record(
    fake, monkeypatch, tmp_path, parent_run
):
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary)
    with run_block(declared_window=("2026-03-01", "2026-03-31")) as run:
        study_body(run)
    parent_env(monkeypatch)

    with scheduled_block(tmp_path) as parent:
        parent.adopt_child_summary(summary)

    finish = finish_of(fake)
    assert finish["observed_window"] == STUDY_SUMMARY["observed_window"]
    assert finish["variants"] == STUDY_SUMMARY["variants"]
    assert finish["metrics"] == STUDY_SUMMARY["metrics"]
    assert finish["status"] == "ok"


def test_a_missing_child_summary_leaves_the_window_null(fake, tmp_path):
    with scheduled_block(tmp_path) as run:
        run.adopt_child_summary(tmp_path / "never-written.json")

    finish = finish_of(fake)
    assert finish["status"] == "ok"
    assert finish["observed_window"] is None
    assert finish["variants"] == []


def raw(content: Any) -> bytes:
    return json.dumps(content).encode()


def window(**fields: Any) -> dict[str, Any]:
    return valid_summary(observed_window=fields)


def variants(*entries: Any) -> dict[str, Any]:
    return valid_summary(variants=list(entries))


def nested(depth: int, **changes: Any) -> bytes:
    """A summary with `"NEST"` swapped for a list `depth` levels deep."""
    deep = "[" * depth + "]" * depth
    return json.dumps(valid_summary(**changes)).replace('"NEST"', deep).encode()


# A parser may read a nesting that the helper cannot normalise: Python 3.14's does
# at 1,500 levels, where 3.12's gives up first. Either way the run is told.
TOO_DEEP = "is not valid JSON|nested too deeply"

INVALID_SUMMARIES = [
    pytest.param(b"{not json", "is not valid JSON", id="bad JSON"),
    pytest.param(b"\xff\xfe\x00", "is not valid JSON", id="not UTF-8"),
    pytest.param(b"[" * 100_000, "is not valid JSON", id="nested too deep"),
    pytest.param(b"", "is not valid JSON", id="empty"),
    pytest.param(raw([1]), "is not a JSON object", id="a list"),
    pytest.param(raw("text"), "is not a JSON object", id="text"),
    pytest.param(raw(valid_summary(schema=2)), "has an unknown schema", id="schema 2"),
    pytest.param(
        raw(valid_summary(schema="1")), "has an unknown schema", id="schema text"
    ),
    pytest.param(
        raw(valid_summary(schema=True)), "has an unknown schema", id="schema true"
    ),
    pytest.param(
        raw(valid_summary(schema=1.0)), "has an unknown schema", id="schema 1.0"
    ),
    pytest.param(
        raw(dropped(valid_summary(), "schema")), "has an unknown schema", id="no schema"
    ),
    pytest.param(
        raw(dropped(valid_summary(), "metrics")),
        "must hold exactly",
        id="a missing field",
    ),
    pytest.param(
        raw(valid_summary(note="x")), "must hold exactly", id="an extra field"
    ),
    pytest.param(
        raw(dropped(valid_summary(), "parent_id")),
        "must hold exactly",
        id="no parent id",
    ),
    pytest.param(
        raw(valid_summary(parent_id=5)),
        "parent_id that is not a run id",
        id="parent id number",
    ),
    pytest.param(
        raw(valid_summary(parent_id="not-a-run-id")),
        "parent_id that is not a run id",
        id="parent id text",
    ),
    pytest.param(
        raw(valid_summary(parent_id=OTHER_RUN_ID)),
        "parent_id that is not this run's",
        id="another run's summary",
    ),
    pytest.param(
        raw(valid_summary(error={"type": "E" * 201, "message": "m"})),
        "error type longer than 200 characters",
        id="an error type that is too long",
    ),
    pytest.param(
        raw(valid_summary(observed_window="x")), "observed_window", id="window text"
    ),
    pytest.param(
        raw(window(start="2026-02-01")), "observed_window", id="window without end"
    ),
    pytest.param(
        raw(window(start="2026-02-01", end="2026-02-02", extra=1)),
        "observed_window",
        id="window with an extra field",
    ),
    pytest.param(
        raw(window(start="bad", end="2026-02-02")),
        "observed_window",
        id="window text date",
    ),
    pytest.param(
        raw(window(start="2026-02-01T10:00:00", end="2026-02-02")),
        "observed_window",
        id="window with a time",
    ),
    pytest.param(raw(window(start=1, end=2)), "observed_window", id="window numbers"),
    pytest.param(
        raw(window(start=None, end="2026-02-02")), "observed_window", id="null start"
    ),
    pytest.param(
        raw(window(start="2026-02-09", end="2026-02-02")),
        "observed_window",
        id="window backwards",
    ),
    pytest.param(
        raw(valid_summary(all_history="yes")), "all_history", id="all_history text"
    ),
    pytest.param(
        raw(valid_summary(all_history=1)), "all_history", id="all_history number"
    ),
    pytest.param(
        raw(valid_summary(all_history=None)), "all_history", id="all_history null"
    ),
    pytest.param(
        raw(valid_summary(variants={})),
        "variants that are not a list",
        id="variants object",
    ),
    pytest.param(
        raw(variants(5)),
        "variants that are not a list",
        id="a variant that is a number",
    ),
    pytest.param(
        raw(variants({"name": "a"})), "variants that are not a list", id="no params"
    ),
    pytest.param(
        raw(variants({"name": "a", "params": {}, "x": 1})),
        "variants that are not a list",
        id="a variant with an extra field",
    ),
    pytest.param(
        raw(variants({"name": 5, "params": {}})),
        "variants that are not a list",
        id="name number",
    ),
    pytest.param(
        raw(variants({"name": "a", "params": [1]})),
        "variants that are not a list",
        id="params list",
    ),
    pytest.param(
        raw(variants({"name": "bad name", "params": {}})),
        "must match",
        id="a name that is not a variant name",
    ),
    pytest.param(
        raw(
            variants(
                {"name": "a", "params": {"k": 1}}, {"name": "a", "params": {"k": 2}}
            )
        ),
        "other params",
        id="one name, two params",
    ),
    pytest.param(
        raw(valid_summary(metrics=[])),
        "metrics that are not an object",
        id="metrics list",
    ),
    pytest.param(
        raw(valid_summary(metrics=None)),
        "metrics that are not an object",
        id="metrics null",
    ),
    pytest.param(
        raw(dropped(valid_summary(), "error")),
        "must hold exactly",
        id="no error field",
    ),
    pytest.param(
        raw(valid_summary(error="boom")), "has an error that is not", id="error text"
    ),
    pytest.param(
        raw(valid_summary(error=[1])), "has an error that is not", id="error list"
    ),
    pytest.param(
        raw(valid_summary(error=5)), "has an error that is not", id="error number"
    ),
    pytest.param(
        raw(valid_summary(error={})), "has an error that is not", id="error empty"
    ),
    pytest.param(
        raw(valid_summary(error={"type": "E"})),
        "has an error that is not",
        id="error without a message",
    ),
    pytest.param(
        raw(valid_summary(error={"message": "m"})),
        "has an error that is not",
        id="error without a type",
    ),
    pytest.param(
        raw(valid_summary(error={"type": "E", "message": "m", "extra": 1})),
        "has an error that is not",
        id="error with an extra key",
    ),
    pytest.param(
        raw(valid_summary(error={"type": 5, "message": "m"})),
        "has an error that is not",
        id="error type number",
    ),
    pytest.param(
        raw(valid_summary(error={"type": "E", "message": None})),
        "has an error that is not",
        id="error message null",
    ),
    pytest.param(
        nested(1500, metrics={"x": "NEST"}), TOO_DEEP, id="metrics nested too deeply"
    ),
    pytest.param(
        nested(1500, variants=[{"name": "a", "params": {"x": "NEST"}}]),
        TOO_DEEP,
        id="params nested too deeply",
    ),
]


@pytest.mark.parametrize(("content", "match"), INVALID_SUMMARIES)
def test_a_malformed_child_summary_ends_the_parent_in_error_and_keeps_attachments(
    fake, tmp_path, parent_run, content, match
):
    summary = write_summary(tmp_path / "ledger-child.json", content)
    before = put(tmp_path / "before.md", b"written before the summary\n")
    after = put(tmp_path / "after.md", b"written after the summary\n")

    with scheduled_block(tmp_path) as run:
        run.attach(before)
        run.adopt_child_summary(summary)  # the run carries on: no exception
        run.attach(after)

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "ChildSummaryInvalid"
    assert finish["error"]["message"].startswith("the child summary ")
    assert re.search(match, finish["error"]["message"])
    assert [item["name"] for item in finish["attachments"]] == ["before.md", "after.md"]
    # Nothing of a malformed file is merged.
    assert finish["observed_window"] is None
    assert finish["variants"] == []
    assert finish["metrics"] == {}


def adopt_error(fake, tmp_path, summary):
    """The error a parent records after adopting `summary` (a path), from a run that
    was given nothing else to do."""
    with scheduled_block(tmp_path) as run:
        run.adopt_child_summary(summary)
    return finish_of(fake)["error"]


def test_a_summary_that_is_a_folder_is_invalid_but_a_missing_one_is_not(fake, tmp_path):
    # Windows will not open a folder (an OSError); POSIX opens it, and the check
    # that it is a regular file refuses it. Either way it is no "missing" file.
    error = adopt_error(fake, tmp_path, tmp_path)

    assert error["type"] == "ChildSummaryInvalid"
    assert re.fullmatch(
        r"the child summary (could not be read \(\w+\)|is not a regular file)",
        error["message"],
    )
    assert tmp_path.name not in error["message"]


def test_a_summary_that_is_not_a_regular_file_is_refused_before_it_is_wrapped(
    fake, tmp_path, monkeypatch
):
    """The kind of file is read off the raw descriptor, before `os.fdopen` wraps it: on Linux a
    folder opens, and wrapping one raises `IsADirectoryError`, which leaks the descriptor and
    words the refusal as a read error. Windows will not open a folder, so the descriptor here
    is a real file's, made to report one."""
    summary = put(tmp_path / "ledger-child.json", b"{}")
    opened: list[int] = []
    closed: list[int] = []
    real_open, real_close, real_fstat = os.open, os.close, os.fstat

    def open_spy(path, *args, **kwargs):
        descriptor = real_open(path, *args, **kwargs)
        if Path(path) == summary:
            opened.append(descriptor)
        return descriptor

    def close_spy(descriptor):
        if (
            opened
        ):  # the run's own subprocesses close descriptors before the summary opens
            closed.append(descriptor)
        real_close(descriptor)

    def fstat_as_a_folder(descriptor):
        reported = real_fstat(descriptor)
        if descriptor not in opened:
            return reported
        return os.stat_result((stat.S_IFDIR | 0o755, *tuple(reported)[1:10]))

    def wrapped(*args, **kwargs):
        raise AssertionError("the descriptor was wrapped before its kind was checked")

    monkeypatch.setattr(os, "open", open_spy)
    monkeypatch.setattr(os, "close", close_spy)
    monkeypatch.setattr(os, "fstat", fstat_as_a_folder)
    monkeypatch.setattr(os, "fdopen", wrapped)

    error = adopt_error(fake, tmp_path, summary)

    assert error == {
        "type": "ChildSummaryInvalid",
        "message": "the child summary is not a regular file",
    }
    assert len(opened) == 1
    assert closed[:1] == opened  # the first close after the open is the refusal's own


@pytest.mark.skipif(os.name == "nt", reason="Windows will not open a folder")
def test_a_summary_that_is_a_folder_is_refused_as_not_a_regular_file(fake, tmp_path):
    error = adopt_error(fake, tmp_path, tmp_path)

    assert error == {
        "type": "ChildSummaryInvalid",
        "message": "the child summary is not a regular file",
    }


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="a named pipe needs POSIX")
def test_a_summary_that_is_a_named_pipe_is_refused_without_waiting_for_a_writer(
    fake, tmp_path
):
    pipe = tmp_path / "ledger-child.json"
    os.mkfifo(pipe)  # nothing ever writes to it: a blocking open would hang

    error = adopt_error(fake, tmp_path, pipe)

    assert error == {
        "type": "ChildSummaryInvalid",
        "message": "the child summary is not a regular file",
    }


@pytest.mark.skipif(os.name == "nt", reason="a link needs privilege on Windows")
def test_a_summary_that_is_a_link_is_not_followed(fake, tmp_path):
    real = write_summary(tmp_path / "real.json", valid_summary())
    link = tmp_path / "ledger-child.json"
    link.symlink_to(real)

    error = adopt_error(fake, tmp_path, link)

    assert error["type"] == "ChildSummaryInvalid"
    assert error["message"].startswith("the child summary could not be read (")
    assert finish_of(fake)["variants"] == []  # nothing of the real file was merged


def test_a_summary_of_exactly_the_cap_is_read(fake, tmp_path, parent_run, monkeypatch):
    content = json.dumps(valid_summary()).encode()
    summary = write_summary(tmp_path / "ledger-child.json", content)
    monkeypatch.setattr(constants, "SUMMARY_MAX_BYTES", len(content))

    with scheduled_block(tmp_path) as run:
        run.adopt_child_summary(summary)
    assert finish_of(fake)["status"] == "ok"
    assert finish_of(fake)["variants"] == [{"name": "rule-1", "params": {"k": 1}}]


def test_a_summary_over_the_cap_is_refused_whole_and_merges_nothing(
    fake, tmp_path, parent_run, monkeypatch
):
    content = json.dumps(valid_summary()).encode()
    summary = write_summary(tmp_path / "ledger-child.json", content)
    monkeypatch.setattr(constants, "SUMMARY_MAX_BYTES", len(content) - 1)

    error = adopt_error(fake, tmp_path, summary)

    assert error == {
        "type": "ChildSummaryInvalid",
        "message": f"the child summary is larger than {len(content) - 1} bytes",
    }
    assert finish_of(fake)["variants"] == []


def test_a_summary_is_read_no_further_than_one_byte_past_the_cap(
    fake, tmp_path, parent_run, monkeypatch
):
    """A file of any length costs the helper at most `cap + 1` bytes of memory."""
    summary = put(tmp_path / "ledger-child.json", b"x" * 5000)
    monkeypatch.setattr(constants, "SUMMARY_MAX_BYTES", 100)
    asked: list[int] = []

    class Counting(io.BufferedReader):
        def read(self, size=-1):
            asked.append(size)
            return super().read(size)

    def spy(descriptor, mode, *args, **kwargs):
        return Counting(io.FileIO(descriptor, "rb"))

    monkeypatch.setattr("research_ledger.ledger.os.fdopen", spy)

    error = adopt_error(fake, tmp_path, summary)

    assert error["message"] == "the child summary is larger than 100 bytes"
    assert asked == [101]


def test_a_summary_of_another_run_is_refused_and_merges_nothing(
    fake, tmp_path, parent_run
):
    """A stale file left in a reused folder, or another run's: its numbers are not
    this run's, whatever else in it is valid."""
    summary = write_summary(
        tmp_path / "ledger-child.json", valid_summary(parent_id=OTHER_RUN_ID)
    )

    with scheduled_block(tmp_path) as run:
        run.adopt_child_summary(summary)

    finish = finish_of(fake)
    assert finish["error"] == {
        "type": "ChildSummaryInvalid",
        "message": "the child summary has a parent_id that is not this run's",
    }
    assert (finish["observed_window"], finish["variants"], finish["metrics"]) == (
        None,
        [],
        {},
    )


def test_an_error_type_of_exactly_the_limit_is_adopted(fake, tmp_path, parent_run):
    failure = {"type": "E" * 200, "message": "from the child"}
    summary = write_summary(
        tmp_path / "ledger-child.json", valid_summary(error=failure)
    )

    assert adopt_error(fake, tmp_path, summary) == failure


def test_only_the_first_problem_of_a_malformed_summary_is_reported(fake, tmp_path):
    summary = write_summary(
        tmp_path / "ledger-child.json",
        valid_summary(schema=2, observed_window="x", metrics=[]),
    )

    with scheduled_block(tmp_path) as run:
        run.adopt_child_summary(summary)

    assert finish_of(fake)["error"] == {
        "type": "ChildSummaryInvalid",
        "message": "the child summary has an unknown schema",
    }


def test_a_child_variant_that_clashes_with_the_parents_is_invalid_and_merges_nothing(
    fake, tmp_path, parent_run
):
    summary = write_summary(
        tmp_path / "ledger-child.json",
        valid_summary(
            variants=[
                {"name": "rule-2", "params": {}},
                {"name": "rule-1", "params": {"k": 1}},
            ],
            metrics={"z": 9},
        ),
    )

    with scheduled_block(tmp_path) as run:
        run.variant("rule-1", params={"k": 2})
        run.adopt_child_summary(summary)

    finish = finish_of(fake)
    assert finish["error"]["type"] == "ChildSummaryInvalid"
    assert "rule-1" in finish["error"]["message"]
    assert finish["variants"] == [{"name": "rule-1", "params": {"k": 2}}]
    assert finish["metrics"] == {}
    assert finish["observed_window"] is None


def test_an_invalid_child_summary_never_replaces_an_earlier_cause(fake, tmp_path):
    summary = write_summary(tmp_path / "ledger-child.json", b"{not json")

    with scheduled_block(tmp_path) as run:
        run.mark_error("ExitCode", "2")
        run.adopt_child_summary(summary)

    assert finish_of(fake)["error"] == {"type": "ExitCode", "message": "2"}


def test_a_child_error_ends_the_parent_in_error_and_the_rest_is_still_adopted(
    fake, tmp_path, parent_run
):
    failure = {"type": "LedgerWindowError", "message": "observed date 2026-04-01"}
    summary = write_summary(
        tmp_path / "ledger-child.json", valid_summary(error=failure)
    )

    with scheduled_block(tmp_path) as run:
        run.adopt_child_summary(summary)

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == failure
    assert finish["observed_window"] == {"start": "2026-02-01", "end": "2026-02-20"}
    assert finish["variants"] == [{"name": "rule-1", "params": {"k": 1}}]
    assert finish["metrics"] == {"n": 3}


def test_a_child_error_never_replaces_an_earlier_cause(fake, tmp_path, parent_run):
    summary = write_summary(
        tmp_path / "ledger-child.json",
        valid_summary(error={"type": "ChildError", "message": "from the child"}),
    )

    with scheduled_block(tmp_path) as run:
        run.mark_error("ExitCode", "2")
        run.adopt_child_summary(summary)

    assert finish_of(fake)["error"] == {"type": "ExitCode", "message": "2"}


def test_the_cause_a_run_was_marked_with_can_be_read_but_not_set(
    fake, tmp_path, parent_run
):
    failure = {"type": "ChildError", "message": "from the child"}
    summary = write_summary(
        tmp_path / "ledger-child.json", valid_summary(error=failure)
    )
    invalid = write_summary(tmp_path / "invalid.json", b"{not json")

    with scheduled_block(tmp_path) as run:
        assert run.failure is None
        run.adopt_child_summary(summary)
        assert run.failure == ("ChildError", "from the child")
        run.mark_error("ExitCode", "2")
        run.adopt_child_summary(invalid)
        assert run.failure == ("ChildError", "from the child")  # the first cause stays
        with pytest.raises(AttributeError):
            run.failure = ("ExitCode", "2")  # type: ignore[misc]

    assert finish_of(fake)["error"] == failure


def test_an_invalid_child_summary_is_a_failure_the_parent_can_read(fake, tmp_path):
    invalid = write_summary(tmp_path / "invalid.json", b"{not json")

    with scheduled_block(tmp_path) as run:
        run.adopt_child_summary(invalid)
        assert run.failure == (
            "ChildSummaryInvalid",
            "the child summary is not valid JSON",
        )


def test_a_child_error_is_redacted_like_any_other_cause(
    fake, tmp_path, monkeypatch, parent_run
):
    use_secrets(monkeypatch, SECRETS)
    summary = write_summary(
        tmp_path / "ledger-child.json",
        valid_summary(error={"type": "E", "message": f"the key {SECRET} failed"}),
    )

    with scheduled_block(tmp_path) as run:
        run.adopt_child_summary(summary)

    finish = finish_of(fake)
    assert finish["error"]["type"] == "E"
    assert SECRET not in finish["error"]["message"]
    assert "DEMO_API_KEY" in finish["error"]["message"]
    assert all(SECRET.encode() not in stored.body for stored in fake.objects.values())


def test_adopt_child_summary_outside_a_scheduled_run_raises(
    fake, tmp_path, monkeypatch
):
    summary = write_summary(tmp_path / "ledger-child.json", valid_summary())

    with run_block() as run:
        with pytest.raises(LedgerError, match="scheduled run") as raised:
            run.adopt_child_summary(summary)

    assert type(raised.value) is LedgerError
    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"]["type"] == "LedgerError"
    assert finish["observed_window"] is None
    assert finish["variants"] == []


# ── the secrets of the nightly child (owner decision D4, 2026-12-25) ─────────

DIRECT_HOST = "ep-demo-darkness-123.us-east-2.aws.example.test"
POOLED_HOST = "ep-demo-darkness-123-pooler.us-east-2.aws.example.test"
DIRECT_URL = f"postgresql://owner:made-up-pw-7q2@{DIRECT_HOST}/db?sslmode=require"
POOLED_URL = f"postgresql://owner:made-up-pw-7q2@{POOLED_HOST}/db?sslmode=require"
# What the nightly job gives a child: the direct database URL, which the job's own
# environment (the pooled one) does not hold.
CHILD_ENVIRONMENT = {
    "DATABASE_URL": DIRECT_URL,
    "DATABASE_URL_UNPOOLED": DIRECT_URL,
    "PATH": "/usr/local/bin:/usr/bin",
    "TZ": "UTC",
}
PARENT_SECRETS = {POOLED_URL: "DATABASE_URL", POOLED_HOST: "DATABASE_URL"}


def test_a_scheduled_run_knows_the_secrets_its_child_is_given(
    fake, monkeypatch, tmp_path, parent_run
):
    use_secrets(monkeypatch, PARENT_SECRETS)  # the parent holds the pooled URL only
    failure = {
        "type": "OperationalError",
        "message": f'could not translate host name "{DIRECT_HOST}" to address',
    }
    summary = write_summary(
        tmp_path / "ledger-child.json",
        valid_summary(error=failure, metrics={"dsn": DIRECT_URL}),
    )
    leaky_url = put(tmp_path / "url.md", f"connect to {DIRECT_URL}\n".encode())
    leaky_host = put(tmp_path / "host.md", f"refused by {DIRECT_HOST}\n".encode())
    clean = put(tmp_path / "clean.md", b"# clean\n")

    with scheduled_block(tmp_path, child_environ=CHILD_ENVIRONMENT) as run:
        run.adopt_child_summary(summary)
        run.metrics({"parent note": f"host {DIRECT_HOST}"})
        for report in (leaky_url, leaky_host):
            with pytest.raises(SecretInAttachment, match="DATABASE_URL") as raised:
                run.attach(report)
            assert DIRECT_HOST not in str(raised.value)
        run.attach(clean)

    finish = finish_of(fake)
    # The type and the rest of the message stay; the host does not.
    assert finish["error"] == {
        "type": "OperationalError",
        "message": 'could not translate host name "[redacted:DATABASE_URL]" to address',
    }
    assert finish["metrics"] == {
        "dsn": "[redacted:DATABASE_URL]",
        "parent note": "host [redacted:DATABASE_URL]",
    }
    assert [item["name"] for item in finish["attachments"]] == ["clean.md"]
    for key, stored in fake.objects.items():
        for leak in (DIRECT_HOST, "made-up-pw-7q2"):
            assert leak.encode() not in stored.body, key


def test_a_scheduled_run_told_nothing_of_its_child_keeps_only_the_parents_secrets(
    fake, monkeypatch, tmp_path
):
    use_secrets(monkeypatch, PARENT_SECRETS)

    with scheduled_block(tmp_path) as run:
        run.metrics({"pooled": POOLED_URL, "direct": DIRECT_HOST})

    assert finish_of(fake)["metrics"] == {
        "pooled": "[redacted:DATABASE_URL]",
        "direct": DIRECT_HOST,  # nothing told this run the child holds it
    }


def test_a_scheduled_run_leaves_the_parents_environment_alone(
    fake, monkeypatch, tmp_path
):
    monkeypatch.setattr(os, "environ", {"PATH": "/usr/bin"})
    use_secrets(monkeypatch, PARENT_SECRETS)

    with scheduled_block(tmp_path, child_environ=CHILD_ENVIRONMENT):
        assert dict(os.environ) == {"PATH": "/usr/bin"}

    assert dict(os.environ) == {"PATH": "/usr/bin"}


def test_a_childs_summary_is_redacted_with_the_childs_own_secrets(
    monkeypatch, tmp_path
):
    use_secrets(monkeypatch, {DIRECT_URL: "DATABASE_URL", DIRECT_HOST: "DATABASE_URL"})
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary)

    with run_block() as run:
        run.metrics({"dsn": DIRECT_URL, "n": 3})
        run.mark_error(
            "OperationalError",
            f'could not translate host name "{DIRECT_HOST}" to address',
        )

    left = read_summary(summary)
    assert left["metrics"] == {"dsn": "[redacted:DATABASE_URL]", "n": 3}
    assert left["error"] == {
        "type": "OperationalError",
        "message": 'could not translate host name "[redacted:DATABASE_URL]" to address',
    }
    assert DIRECT_HOST.encode() not in summary.read_bytes()


def test_a_childs_summary_is_redacted_with_a_secret_that_arrived_during_the_run(
    monkeypatch, tmp_path
):
    current: dict[str, str] = {}
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: dict(current))
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary)

    with run_block() as run:
        run.metrics({"dsn": DIRECT_URL})
        current[DIRECT_URL] = "DATABASE_URL"  # set after the run began

    assert read_summary(summary)["metrics"] == {"dsn": "[redacted:DATABASE_URL]"}


@pytest.mark.usefixtures("fixed_environment")
def test_a_childs_summary_keeps_its_parents_run_id_under_the_real_secret_scan(
    monkeypatch, tmp_path
):
    """The nightly puts the run id in the child's environment, and the child writes it back as
    `parent_id`. The scan knows no name for that variable, so a value it took for a secret
    would blank the field, and the parent would refuse every summary."""
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    monkeypatch.setattr("research_ledger.envfiles.read_env_files", list)
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary)

    with run_block() as run:
        run.metrics({"n": 3})

    left = read_summary(summary)
    assert left["parent_id"] == RUN_ID
    assert left["metrics"] == {"n": 3}


def test_a_childs_summary_that_cannot_check_for_secrets_is_not_written(
    monkeypatch, tmp_path
):
    calls: list[int] = []

    def scan() -> dict[str, str]:
        calls.append(1)
        if len(calls) > 1:  # the one at the start answers; the one at exit fails
            raise LedgerUnavailable("the env files could not be read")
        return {}

    monkeypatch.setattr("research_ledger.redact.secret_values", scan)
    summary = tmp_path / "ledger-child.json"
    child_env(monkeypatch, summary)

    with pytest.raises(LedgerUnavailable, match="env files"), run_block() as run:
        run.metrics({"dsn": DIRECT_URL})

    assert list(tmp_path.iterdir()) == []  # an unchecked summary is not left behind


# ── scheduled_run ───────────────────────────────────────────────────────────


def test_scheduled_run_records_the_child_command_and_attaches_from_its_root(
    fake, monkeypatch, tmp_path, capsys
):
    out = tmp_path / "nightly-out"
    report = put(out / "report.md", b"# nightly report\n")
    monkeypatch.setattr(sys, "argv", ["the-parent-argv-is-not-recorded"])
    argv = ["python", "-m", "scripts.report", "--day", "2026-03-02", 7]

    with scheduled_block(
        out, argv=argv, params={"step": "report", "out": out, "n": np.int64(2)}
    ) as run:
        assert current_mode() == "scheduled"
        assert (run.study, run.mode) == (STUDY, "scheduled")
        run.observe_dates(["2026-02-27", "2026-03-02"])  # no window was declared
        run.attach(report)

    run_id, parts = sole_run(fake)
    start, finish = parts["start"], parts["finish"]
    assert start["mode"] == "scheduled"
    assert start["argv"] == [
        "python",
        "-m",
        "scripts.report",
        "--day",
        "2026-03-02",
        "7",
    ]
    assert start["declared_window"] == {"start": None, "end": None}
    assert start["seeds"] is None
    assert start["params"] == {"step": "report", "out": out.as_posix(), "n": 2}
    assert start["lock_verified"] is True
    assert set(start["git"]) == {"head", "modified", "untracked"}
    assert finish["status"] == "ok"
    assert finish["observed_window"] == {"start": "2026-02-27", "end": "2026-03-02"}
    assert [item["name"] for item in finish["attachments"]] == ["report.md"]
    assert files_of(fake) == {"report.md": b"# nightly report\n"}
    assert capsys.readouterr().err.splitlines() == [
        f"research-ledger: run {run_id} started (demo-study, scheduled)",
        f"research-ledger: run {run_id} finished (ok)",
    ]
    assert current_mode() is None


def test_a_scheduled_run_attaches_from_its_own_root_only(fake, roots, tmp_path):
    out = tmp_path / "nightly-out"
    inside = put(out / "inside.md")
    default_root = put(roots.docs_tmp / "default-root.md")
    elsewhere = put(roots.outside / "elsewhere.md")
    escape = put(tmp_path / "escape.md")

    with scheduled_block(out) as run:
        run.attach(inside)
        for refused in (default_root, elsewhere, out / ".." / escape.name):
            with pytest.raises(LedgerError, match="outside the folders"):
                run.attach(refused)

    assert list(files_of(fake)) == ["inside.md"]
    assert finish_of(fake)["error"]["type"] == "LedgerError"


def test_a_scheduled_run_resolves_its_attach_root_once_at_the_start(
    fake, monkeypatch, tmp_path
):
    monkeypatch.chdir(tmp_path)
    report = put(tmp_path / "nightly-out" / "report.md")

    with scheduled_block(Path("nightly-out")) as run:
        monkeypatch.chdir(tmp_path / "nightly-out")  # a relative root would now move
        run.attach(report)

    assert list(files_of(fake)) == ["report.md"]
    assert finish_of(fake)["status"] == "ok"


@pytest.mark.parametrize(
    ("overrides", "error"),
    [
        pytest.param({"study": "Bad Slug"}, LedgerError, id="bad slug"),
        pytest.param({"argv": "python run.py"}, TypeError, id="argv as one string"),
        pytest.param({"argv": b"python"}, TypeError, id="argv as bytes"),
        pytest.param({"argv": None}, TypeError, id="argv None"),
        pytest.param({"argv": {"a": 1}}, TypeError, id="argv a mapping"),
        pytest.param({"params": [1]}, TypeError, id="params a list"),
        pytest.param({"params": {"x": b"b"}}, TypeError, id="params with bytes"),
    ],
)
def test_scheduled_run_refuses_bad_input_before_anything_else_runs(
    fake, tmp_path, overrides, error
):
    kwargs: dict[str, Any] = {
        "argv": ["python", "run.py"],
        "params": {},
        "attach_root": tmp_path,
        "child_environ": {},
        **overrides,
    }
    study = kwargs.pop("study", STUDY)
    ran = []

    with pytest.raises(error), scheduled_run(study, **kwargs):
        ran.append(True)

    assert ran == []
    assert fake.calls == []
    assert current_mode() is None


def test_a_scheduled_run_without_the_childs_environment_is_refused(fake, tmp_path):
    """No default: a caller that forgot to say what its child's environment holds would
    silently lose the redaction of the child's own secrets."""
    with pytest.raises(TypeError, match="child_environ"):
        scheduled_run(
            STUDY, argv=["nightly.py", "report"], params={}, attach_root=tmp_path
        )

    assert fake.calls == []
    assert current_mode() is None


def test_a_scheduled_run_ends_like_any_other_when_the_body_raises(fake, tmp_path):
    with pytest.raises(ValueError, match="boom"), scheduled_block(tmp_path):
        raise ValueError("boom")

    finish = finish_of(fake)
    assert finish["status"] == "error"
    assert finish["error"] == {"type": "ValueError", "message": "boom"}
    assert current_mode() is None
