"""`research_run`: a start record before the body and a finish record after it.

Every test runs the real helper and the real `LedgerStore` against the in-memory
`ledger_fakes.FakeS3`; the `fake` fixture below hands out that double. A test that
makes a lock probe fail patches `research_ledger.store.time.sleep`, so none sleeps.
`research_ledger.redact.secret_values` is patched to return nothing in every test,
so the real environment never reaches a record; a test that needs a secret sets
its own. Every secret, path and name here is made up. Nothing reaches R2.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import socket
import subprocess
import sys
import types
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import polars as pl
import pyarrow as pa
import pytest
from ledger_fakes import (
    FakeS3,
    client_error,
    ledger_store,  # noqa: F401
    make_store,
)

from research_ledger import constants, ledger, redact, store
from research_ledger.ledger import LedgerWindowError, current_mode, research_run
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


@pytest.fixture(autouse=True)
def no_secrets(monkeypatch: pytest.MonkeyPatch) -> None:
    """The real environment holds secrets; none of them may reach these records."""
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: {})


@pytest.fixture
def fake(
    ledger_store,  # noqa: F811 (an imported fixture, used as a parameter)
) -> FakeS3:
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


def test_secrets_come_from_the_environment_through_redact_secret_values(
    fake, monkeypatch
):
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    monkeypatch.setenv("DEMO_STUDY_TOKEN", "tok-1234567890-demo")

    with run_block(params={"note": "uses tok-1234567890-demo here"}):
        pass

    assert start_of(fake)["params"] == {"note": "uses [redacted:DEMO_STUDY_TOKEN] here"}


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


def test_records_resolve_from_the_package_checkout_not_the_cwd(
    fake, monkeypatch, tmp_path
):
    head = git_head(constants.REPO_ROOT)
    # CI exports the commit under test as GITHUB_SHA; the family rule must keep
    # that name from blanking git.head.
    monkeypatch.setenv("GITHUB_SHA", head)
    monkeypatch.setattr("research_ledger.redact.secret_values", REAL_SECRET_VALUES)
    monkeypatch.chdir(tmp_path)

    with run_block():
        pass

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
    assert research_ledger.current_mode is ledger.current_mode


_IMPORT_PROBE = """
import json, sys
sys.path.insert(0, sys.argv[1])
import research_ledger
from research_ledger import current_mode, research_run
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
