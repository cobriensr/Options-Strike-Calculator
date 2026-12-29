"""The research ledger's `init`, `verify-lock`, `note` and `list` commands.

Every test runs the real CLI and the real `LedgerStore` against the in-memory
`ledger_fakes.FakeS3`; the conftest's autouse `ledger_store` fixture makes
`open_store` return it.
A test that makes a probe's put fail patches `research_ledger.store.time.sleep`,
so none sleeps. `list` reads the clock only through `research_ledger.cli._now`,
which the tests that care patch. This session may run inside Claude Code, so
every test starts with `CLAUDECODE` cleared and sets it where it matters. The
secrets, the hostnames and the run ids here are made up. Nothing reaches R2.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from botocore.exceptions import EndpointConnectionError
from ledger_fakes import (
    FakeS3,
    client_error,
    make_store,
)

from research_ledger import cli, constants, ledger, registry, store

ML_ROOT = Path(__file__).resolve().parents[1]
CANARY, PLANS, RUNS = constants.CANARY_KEYS
STUDY = "demo-study"
OTHER = "other-study"
SECRET = "sk-demo-1234567890"


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record the lock probe's backoff sleeps instead of waiting."""
    slept: list[float] = []
    monkeypatch.setattr("research_ledger.store.time.sleep", slept.append)
    return slept


@pytest.fixture(autouse=True)
def demo_study_is_registered(monkeypatch: pytest.MonkeyPatch) -> None:
    """`research_run` refuses a study the registry does not name."""
    study = registry.Study(slug=STUDY, entry_files=(), modules=(), make_targets=())
    monkeypatch.setitem(registry.STUDIES, STUDY, study)


@pytest.fixture(autouse=True)
def outside_claude_code(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start every test as a human's shell; a test that needs the variable sets it."""
    monkeypatch.delenv("CLAUDECODE", raising=False)


@pytest.fixture(autouse=True)
def no_secrets(monkeypatch: pytest.MonkeyPatch) -> None:
    """The real environment holds secrets; none of them may reach a record."""
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: {})


@pytest.fixture
def fake(ledger_store) -> FakeS3:
    return ledger_store.client


def set_clock(monkeypatch: pytest.MonkeyPatch, moment: datetime) -> None:
    monkeypatch.setattr("research_ledger.cli._now", lambda: moment)


def run(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, list[str], str]:
    """Run the CLI: its exit code, its stdout lines and its stderr text."""
    code = cli.main(list(argv))
    captured = capsys.readouterr()
    return code, captured.out.splitlines(), captured.err


def passing_lines() -> list[str]:
    return [
        f"{key}: {check}"
        for key in constants.CANARY_KEYS
        for check in ("head: present", "overwrite: locked", "delete: locked")
    ]


# ── init ────────────────────────────────────────────────────────────────────


def test_init_writes_the_three_canaries_then_reports_already(
    ledger_store,
    capsys,
):
    fake = ledger_store.client
    fake.objects.clear()

    first = run(capsys, "init")
    second = run(capsys, "init")

    assert first == (0, [f"{key}: written" for key in constants.CANARY_KEYS], "")
    assert second == (0, [f"{key}: already" for key in constants.CANARY_KEYS], "")
    assert set(fake.objects) == set(constants.CANARY_KEYS)
    for key in constants.CANARY_KEYS:
        assert fake.objects[key].body == store.canary_body(key)
        assert fake.objects[key].content_type == "application/json"
    # The first run's three writes carry If-None-Match; so does every repeat.
    puts = [call for call in fake.calls if call[0] == "put_object"]
    assert len(puts) == 6
    assert all(call[2]["IfNoneMatch"] == "*" for call in puts)


def test_init_exits_1_naming_the_key_that_holds_another_body(
    ledger_store,
    capsys,
):
    fake = ledger_store.client
    fake.objects.clear()
    fake.seed(PLANS, b"not the canary")

    code, lines, err = run(capsys, "init")

    assert code == 1
    assert lines == [f"{CANARY}: written"]
    assert PLANS in err
    assert fake.objects[PLANS].body == b"not the canary"
    assert RUNS not in fake.objects


def test_init_exits_2_when_a_write_cannot_complete(
    ledger_store,
    capsys,
):
    fake = ledger_store.client
    fake.objects.clear()
    fake.fail_next("put_object", client_error(500, "InternalError", "PutObject"))

    code, lines, err = run(capsys, "init")

    assert code == 2
    assert lines == []
    assert CANARY in err
    assert "InternalError" in err


# ── verify-lock ─────────────────────────────────────────────────────────────


def test_verify_lock_passes_when_every_overwrite_and_delete_is_refused(
    ledger_store,
    capsys,
):
    fake = ledger_store.client

    code, lines, err = run(capsys, "verify-lock")

    assert code == 0
    assert lines == passing_lines()
    assert len(lines) == 9
    assert err == ""
    # It writes nothing: the lock held, so the three canaries are untouched.
    assert set(fake.objects) == set(constants.CANARY_KEYS)
    for key in constants.CANARY_KEYS:
        assert fake.objects[key].body == store.canary_body(key)
    # The checks, in order, canary by canary: head, plain overwrite, delete.
    assert [(op, key) for op, key, _ in fake.calls] == [
        (op, key)
        for key in constants.CANARY_KEYS
        for op in ("head_object", "put_object", "delete_object")
    ]
    assert all("IfNoneMatch" not in call[2] for call in fake.calls)
    # Each probe PUT carries the canary's own body, so an unlocked bucket would
    # see the same bytes written back, never another body.
    probe_bodies = {key: kw["Body"] for op, key, kw in fake.calls if op == "put_object"}
    assert probe_bodies == {
        key: store.canary_body(key) for key in constants.CANARY_KEYS
    }


def test_verify_lock_fails_naming_each_unlocked_canary(monkeypatch, capsys):
    ledger, fake = make_store(locked_prefixes=("research-ledger/runs/",))
    monkeypatch.setattr("research_ledger.store.open_store", lambda: ledger)

    code, lines, err = run(capsys, "verify-lock")

    assert code == 1
    output = "\n".join(lines)
    assert "_lockcheck/canary.json" in output
    assert "plans/_lockcheck.json" in output
    assert lines == [
        f"{CANARY}: head: present",
        f"{CANARY}: overwrite: unlocked",
        f"{CANARY}: delete: unlocked",
        f"{PLANS}: head: present",
        f"{PLANS}: overwrite: unlocked",
        f"{PLANS}: delete: unlocked",
        f"{RUNS}: head: present",
        f"{RUNS}: overwrite: locked",
        f"{RUNS}: delete: locked",
    ]
    assert "verify-lock failed" in err
    assert RUNS in fake.objects


@pytest.mark.parametrize("unlocked", ["overwrite", "delete"])
def test_verify_lock_fails_when_only_one_probe_is_unlocked(
    unlocked,
    ledger_store,
    sleeps,
    capsys,
):
    # A refusal of the other probe on the same canary does not hide it. A 412 is
    # what the store reads as "unlocked" (see LedgerStore.probe_overwrite).
    operation = {"overwrite": "put_object", "delete": "delete_object"}[unlocked]
    ledger_store.client.fail_next(
        operation,
        client_error(412, "PreconditionFailed", operation),
        key=PLANS,
    )

    code, lines, err = run(capsys, "verify-lock")

    assert code == 1
    expected = passing_lines()
    expected[expected.index(f"{PLANS}: {unlocked}: locked")] = (
        f"{PLANS}: {unlocked}: unlocked"
    )
    assert lines == expected
    assert "verify-lock failed" in err
    # A refused overwrite probe (412) rewrote nothing, so the hint only says it may.
    assert "may have rewritten or deleted" in err
    assert sleeps == []  # a 412 answers at once; only a failed try backs off


def test_verify_lock_without_the_lock_rule_rewrites_and_deletes_so_init_repairs_it(
    monkeypatch, capsys
):
    # The probes are real writes. With no lock rule the overwrite probe rewrites
    # a canary with its own body and checksum, and the delete probe deletes it;
    # the failure message says so, and `init` then puts the canaries back.
    ledger, fake = make_store(locked_prefixes=("research-ledger/runs/",))
    monkeypatch.setattr("research_ledger.store.open_store", lambda: ledger)

    code, _, err = run(capsys, "verify-lock")

    assert code == 1
    assert "run init again" in err
    assert "may have rewritten or deleted" in err
    assert set(fake.objects) == {RUNS}
    [probe] = [kw for op, key, kw in fake.calls if op == "put_object" and key == PLANS]
    assert probe["Metadata"] == {
        "sha256": hashlib.sha256(store.canary_body(PLANS)).hexdigest()
    }

    assert run(capsys, "init") == (
        0,
        [f"{CANARY}: written", f"{PLANS}: written", f"{RUNS}: already"],
        "",
    )


def test_a_missing_canary_alone_does_not_say_the_probes_wrote_anything(
    ledger_store,
    capsys,
):
    del ledger_store.client.objects[PLANS]

    _, _, err = run(capsys, "verify-lock")

    assert "run init again" not in err


def test_verify_lock_reports_a_missing_canary(
    ledger_store,
    capsys,
):
    fake = ledger_store.client
    del fake.objects[PLANS]

    code, lines, err = run(capsys, "verify-lock")

    assert code == 1
    assert lines == [
        f"{CANARY}: head: present",
        f"{CANARY}: overwrite: locked",
        f"{CANARY}: delete: locked",
        f"{PLANS}: head: missing: run init",
        f"{RUNS}: head: present",
        f"{RUNS}: overwrite: locked",
        f"{RUNS}: delete: locked",
    ]
    assert "verify-lock failed" in err
    # A plain PUT over the missing key would create it with no sha256 metadata,
    # and the lock rule would then keep that object for good: it is not probed.
    assert [op for op, key, _ in fake.calls if key == PLANS] == ["head_object"]
    assert PLANS not in fake.objects


def test_verify_lock_on_an_empty_ledger_probes_nothing(
    ledger_store,
    capsys,
):
    fake = ledger_store.client
    fake.objects.clear()

    code, lines, _ = run(capsys, "verify-lock")

    assert code == 1
    assert lines == [f"{key}: head: missing: run init" for key in constants.CANARY_KEYS]
    assert [op for op, _, _ in fake.calls] == ["head_object"] * 3
    assert fake.objects == {}


def test_verify_lock_exits_2_when_r2_is_unreachable(
    ledger_store,
    sleeps,
    capsys,
):
    fake = ledger_store.client
    fake.fail_next(
        "put_object",
        EndpointConnectionError(endpoint_url="https://account.example.invalid"),
        times=constants.CANARY_TRIES,
    )

    code, lines, err = run(capsys, "verify-lock")

    assert code == 2
    # The head of the first canary had answered; no probe result was printed.
    assert lines == [f"{CANARY}: head: present"]
    assert CANARY in err
    assert "EndpointConnectionError" in err
    assert "account.example.invalid" not in err
    assert sleeps == list(constants.CANARY_BACKOFF_SECONDS)


@pytest.mark.parametrize(
    "operation, expected_lines",
    [
        ("head_object", []),
        ("put_object", [f"{CANARY}: head: present"]),
        (
            "delete_object",
            [
                f"{CANARY}: head: present",
                f"{CANARY}: overwrite: locked",
            ],
        ),
    ],
)
def test_verify_lock_exits_2_when_any_check_cannot_complete(
    operation,
    expected_lines,
    ledger_store,
    sleeps,
    capsys,
):
    ledger_store.client.fail_next(
        operation,
        client_error(500, "InternalError", operation),
        times=constants.CANARY_TRIES,
    )

    code, lines, err = run(capsys, "verify-lock")

    assert code == 2
    assert lines == expected_lines
    assert "InternalError" in err


@pytest.mark.parametrize("command", ["init", "verify-lock"])
def test_a_command_exits_2_when_the_store_cannot_be_opened(
    command, monkeypatch, capsys
):
    def unavailable() -> store.LedgerStore:
        raise store.LedgerUnavailable("R2 is not configured: missing R2_ENDPOINT_URL")

    monkeypatch.setattr("research_ledger.store.open_store", unavailable)

    code, lines, err = run(capsys, command)

    assert code == 2
    assert lines == []
    assert "missing R2_ENDPOINT_URL" in err


@pytest.mark.real_ledger_store
@pytest.mark.parametrize("command", ["init", "verify-lock"])
def test_a_command_exits_2_naming_a_worktree_whose_main_checkout_is_missing(
    command, monkeypatch, capsys
):
    # The real `open_store`, which reads the env files before it checks R2's
    # variables; nothing is sent, because the read raises first.
    monkeypatch.delenv("PYTEST_CURRENT_TEST")

    def unfindable() -> list[tuple[str, str]]:
        raise store.LedgerUnavailable(
            "cannot find the main checkout of this worktree (FileNotFoundError "
            "from git), so its env files cannot be read"
        )

    monkeypatch.setattr("research_ledger.envfiles.read_env_files", unfindable)

    code, lines, err = run(capsys, command)

    assert code == 2
    assert lines == []
    assert "main checkout of this worktree" in err
    assert "R2 is not configured" not in err


@pytest.mark.real_ledger_store
def test_a_command_run_in_a_test_never_opens_the_real_store(capsys):
    # The marker puts the real `open_store` back: it refuses under pytest.
    code, lines, err = run(capsys, "verify-lock")

    assert code == 2
    assert lines == []
    assert "a test may not open the real ledger store" in err


# ── note and list: seeding ──────────────────────────────────────────────────

SEEN = datetime(2026, 12, 22, 23, 30, tzinfo=UTC)  # 17:30 in Chicago (CST)
NOTE_TIME = datetime(2026, 12, 23, 15, 0, 0, 123456, tzinfo=UTC)
UNREADABLE = "unreadable"


def canonical(record: Any) -> bytes:
    return json.dumps(
        record,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def run_id_at(moment: datetime, suffix: str = "1a2b3c4d") -> str:
    return f"{moment:%Y%m%dT%H%M%S}{moment.microsecond // 1000:03d}Z-{suffix}"


def run_key(study: str, run_id: str, name: str) -> str:
    return f"{constants.RUNS_PREFIX}{study}/{run_id}/{name}"


def seed_run(
    fake: FakeS3,
    study: str,
    at: datetime,
    *,
    suffix: str = "1a2b3c4d",
    id_at: datetime | None = None,
    mode: str = "exploratory",
    lock: bool = True,
    argv: tuple[str, ...] = ("src/eda.py", "--plot"),
    status: str | None = None,
    notes: int = 0,
    start: Any = None,
    finish: Any = None,
    start_sha256: str | None = None,
) -> str:
    """Put a run's records in the fake and return its run id.

    The start is stamped `at`, which is what `list` reads as its LastModified. A
    `status` (or a `finish`) adds a finish.json a millisecond later. `start` and
    `finish` replace a record's default content: a dict is written as canonical
    JSON and bytes as they are. `id_at` mints the run id from another moment.
    """
    run_id = run_id_at(id_at or at, suffix)
    fake.now = at
    if start is None:
        start = {
            "schema": constants.SCHEMA_VERSION,
            "run_id": run_id,
            "study": study,
            "mode": mode,
            "argv": list(argv),
            "lock_verified": lock,
        }
    body = start if isinstance(start, bytes) else canonical(start)
    fake.seed(run_key(study, run_id, "start.json"), body, sha256=start_sha256)
    if finish is None and status is not None:
        finish = {
            "schema": constants.SCHEMA_VERSION,
            "run_id": run_id,
            "study": study,
            "status": status,
            "error": None,
        }
    if finish is not None:
        body = finish if isinstance(finish, bytes) else canonical(finish)
        fake.seed(run_key(study, run_id, "finish.json"), body)
    for number in range(notes):
        # A note's name is a run id's shape: what `note` writes (`mint_run_id`).
        note_id = run_id_at(at + timedelta(seconds=number + 1), "aaaaaaaa")
        fake.seed(
            run_key(study, run_id, f"notes/{note_id}.json"),
            canonical({"schema": constants.SCHEMA_VERSION, "text": "made up"}),
        )
    return run_id


def notes_of(fake: FakeS3, study: str, run_id: str) -> dict[str, dict[str, Any]]:
    prefix = run_key(study, run_id, "notes/")
    return {
        key: json.loads(stored.body)
        for key, stored in fake.objects.items()
        if key.startswith(prefix)
    }


def note_args(
    study: str, run_id: str, *, text: str = "made up", kind: str = "owner"
) -> list[str]:
    return ["note", study, run_id, "--text", text, "--author-kind", kind]


# ── note ────────────────────────────────────────────────────────────────────


def test_note_writes_a_redacted_note_for_an_existing_run(fake, monkeypatch, capsys):
    # A finished run takes a note too: that is how an errored run is explained.
    run_id = seed_run(fake, STUDY, SEEN, status="error")
    monkeypatch.setattr(
        "research_ledger.redact.secret_values", lambda: {SECRET: "DEMO_API_KEY"}
    )
    monkeypatch.setattr("socket.gethostname", lambda: "test-host")
    set_clock(monkeypatch, NOTE_TIME)

    code, lines, err = run(
        capsys, *note_args(STUDY, run_id, text=f"I pasted {SECRET} into the run")
    )

    assert (code, err) == (0, "")
    [(key, record)] = notes_of(fake, STUDY, run_id).items()
    assert re.fullmatch(
        re.escape(run_key(STUDY, run_id, "notes/"))
        + r"20261223T150000123Z-[0-9a-f]{8}\.json",
        key,
    )
    assert lines == [f"{key}: written"]
    assert record == {
        "schema": constants.SCHEMA_VERSION,
        "study": STUDY,
        "run_id": run_id,
        "text": "I pasted [redacted:DEMO_API_KEY] into the run",
        "author_kind": "owner",
        "claudecode": None,
        "hostname": "test-host",
        "client_time_utc": "2026-12-23T15:00:00.123Z",
    }
    stored = fake.objects[key]
    assert stored.body == canonical(record)
    assert SECRET.encode() not in stored.body
    assert stored.content_type == "application/json"
    assert stored.metadata == {"sha256": hashlib.sha256(stored.body).hexdigest()}
    [put] = [
        kw for op, put_key, kw in fake.calls if op == "put_object" and put_key == key
    ]
    assert put["IfNoneMatch"] == "*"


def test_two_notes_in_the_same_millisecond_are_both_kept(fake, monkeypatch, capsys):
    run_id = seed_run(fake, STUDY, SEEN)
    set_clock(monkeypatch, NOTE_TIME)

    first = run(capsys, *note_args(STUDY, run_id, text="same words"))
    second = run(capsys, *note_args(STUDY, run_id, text="same words"))

    assert first[0] == second[0] == 0
    assert len(notes_of(fake, STUDY, run_id)) == 2


def test_note_refuses_an_unknown_run(fake, capsys):
    elsewhere = seed_run(fake, OTHER, SEEN)  # a real run id, but of another study

    code, lines, err = run(capsys, *note_args(STUDY, elsewhere))

    assert code == 1
    assert lines == []
    assert elsewhere in err
    assert "start.json" in err
    # It asks `head`, which answers "missing" quietly, and writes nothing.
    assert [(op, key) for op, key, _ in fake.calls] == [
        ("head_object", run_key(STUDY, elsewhere, "start.json"))
    ]
    assert notes_of(fake, STUDY, elsewhere) == {}


def test_note_exits_2_when_the_run_lookup_cannot_complete(fake, capsys):
    run_id = seed_run(fake, STUDY, SEEN)
    fake.fail_next("head_object", client_error(500, "InternalError", "HeadObject"))

    code, lines, err = run(capsys, *note_args(STUDY, run_id))

    assert (code, lines) == (2, [])
    assert "InternalError" in err
    assert notes_of(fake, STUDY, run_id) == {}


def test_note_exits_2_when_the_write_cannot_complete(fake, capsys):
    run_id = seed_run(fake, STUDY, SEEN)
    fake.fail_next("put_object", client_error(500, "InternalError", "PutObject"))

    code, lines, err = run(capsys, *note_args(STUDY, run_id))

    assert (code, lines) == (2, [])
    assert "InternalError" in err
    assert notes_of(fake, STUDY, run_id) == {}


def test_note_that_would_write_a_secret_is_refused_by_name(fake, monkeypatch, capsys):
    # The study slug is part of the note's key, and a secret that equals it would
    # sit in the key: the writer refuses by the variable's name, never the value.
    run_id = seed_run(fake, STUDY, SEEN)
    monkeypatch.setattr(
        "research_ledger.redact.secret_values", lambda: {STUDY: "DEMO_STUDY_NAME"}
    )

    code, lines, err = run(capsys, *note_args(STUDY, run_id))

    assert (code, lines) == (1, [])
    assert "DEMO_STUDY_NAME" in err
    assert STUDY not in err
    assert notes_of(fake, STUDY, run_id) == {}


@pytest.mark.parametrize("kind", ["owner", "other"])
def test_note_from_a_claude_session_must_say_claude(
    kind,
    ledger_store,
    monkeypatch,
    capsys,
):
    monkeypatch.setenv("CLAUDECODE", "1")
    opened: list[str] = []
    monkeypatch.setattr(
        "research_ledger.store.open_store",
        lambda: opened.append("opened") or ledger_store,
    )
    run_id = run_id_at(SEEN)

    code, lines, err = run(capsys, *note_args(STUDY, run_id, kind=kind))

    assert (code, lines) == (2, [])
    assert "--author-kind claude" in err
    assert opened == []  # refused before the store was opened
    assert ledger_store.client.calls == []


def test_note_from_a_claude_session_says_claude_and_records_the_context(
    fake, monkeypatch, capsys
):
    monkeypatch.setenv("CLAUDECODE", "1")
    run_id = seed_run(fake, STUDY, SEEN)

    code, _, err = run(capsys, *note_args(STUDY, run_id, kind="claude"))

    assert (code, err) == (0, "")
    [record] = notes_of(fake, STUDY, run_id).values()
    assert (record["author_kind"], record["claudecode"]) == ("claude", "1")


@pytest.mark.parametrize("claudecode", [None, "", "0"])
@pytest.mark.parametrize("kind", ["owner", "claude", "other"])
def test_note_outside_a_claude_session_takes_any_author_kind(
    kind, claudecode, fake, monkeypatch, capsys
):
    # `CLAUDECODE=1` is what Claude Code sets. The kind is self-declared, so the
    # record carries the variable too, for whoever reads the note.
    if claudecode is not None:
        monkeypatch.setenv("CLAUDECODE", claudecode)
    run_id = seed_run(fake, STUDY, SEEN)

    code, _, err = run(capsys, *note_args(STUDY, run_id, kind=kind))

    assert (code, err) == (0, "")
    [record] = notes_of(fake, STUDY, run_id).values()
    assert (record["author_kind"], record["claudecode"]) == (kind, claudecode)


# ── usage errors: no store call ─────────────────────────────────────────────

RUN_ID = run_id_at(SEEN)
# The same id with its date and time in full-width digits: `\d` matches them.
_DIGITS, _TAIL = RUN_ID.split("Z-")
WIDE_RUN_ID = _DIGITS.translate(str.maketrans("0123456789", "０１２３４５６７８９")) + (
    "Z-" + _TAIL
)


@pytest.mark.parametrize(
    "argv",
    [
        pytest.param(note_args("Bad_Study", RUN_ID), id="note-bad-study"),
        pytest.param(note_args("../up", RUN_ID), id="note-study-climbs"),
        pytest.param(note_args(STUDY, "not-a-run-id"), id="note-bad-run-id"),
        pytest.param(note_args(STUDY, RUN_ID.upper()), id="note-upper-case-run-id"),
        pytest.param(note_args(STUDY, WIDE_RUN_ID), id="note-full-width-run-id"),
        pytest.param(note_args(STUDY, RUN_ID, text=""), id="note-empty-text"),
        pytest.param(note_args(STUDY, RUN_ID, text="  \n "), id="note-blank-text"),
        pytest.param(
            note_args(STUDY, RUN_ID, text="half a pair \udc80"),
            id="note-lone-surrogate",
        ),
        pytest.param(note_args(STUDY, RUN_ID, kind="robot"), id="note-bad-kind"),
        pytest.param(["note", STUDY, RUN_ID, "--text", "x"], id="note-no-kind"),
        pytest.param(
            ["note", STUDY, RUN_ID, "--author-kind", "owner"], id="note-no-text"
        ),
        pytest.param(["list", "--study", "Bad_Study"], id="list-bad-study"),
        pytest.param(["list", "--study", ""], id="list-empty-study"),
        pytest.param(["list", "--since", "2026-13-01"], id="list-no-such-month"),
        pytest.param(["list", "--since", "2026-02-30"], id="list-no-such-day"),
        pytest.param(["list", "--since", "20261201"], id="list-basic-form"),
        pytest.param(["list", "--since", "2026-1-5"], id="list-unpadded"),
        pytest.param(["list", "--since", "yesterday"], id="list-a-word"),
        pytest.param(["list", "--since", "２０２６-１２-０１"], id="list-wide-digits"),
        pytest.param(["list", "--since", "2026-12-01T00:00"], id="list-a-time"),
    ],
)
def test_a_bad_argument_exits_2_before_the_store_is_opened(
    argv,
    ledger_store,
    monkeypatch,
    capsys,
):
    opened: list[str] = []
    monkeypatch.setattr(
        "research_ledger.store.open_store",
        lambda: opened.append("opened") or ledger_store,
    )

    code, lines, err = run(capsys, *argv)

    assert (code, lines) == (2, [])
    assert err != ""
    assert opened == []
    assert ledger_store.client.calls == []


# ── list ────────────────────────────────────────────────────────────────────


def test_list_prints_runs_newest_first_in_central_time(fake, monkeypatch, capsys):
    oldest = seed_run(
        fake,
        OTHER,
        datetime(2026, 7, 1, 3, 30, tzinfo=UTC),  # 22:30 on June 30 (CDT)
        suffix="aaaaaaaa",
        mode="scheduled",
        lock=False,
        argv=(r"C:\work\nightly\run_x.py",),
        status="error",
    )
    middle = seed_run(
        fake, STUDY, SEEN, suffix="bbbbbbbb", status="ok", notes=2
    )  # 17:30 CST
    newest = seed_run(
        fake,
        STUDY,
        datetime(2026, 12, 23, 1, 0, tzinfo=UTC),  # 19:00 CST
        suffix="cccccccc",
        argv=("python",),
    )
    set_clock(monkeypatch, datetime(2026, 12, 23, 12, 0, tzinfo=UTC))

    code, lines, err = run(capsys, "list")

    assert (code, err) == (0, "")
    assert lines == [
        f"{newest}  {STUDY}  exploratory  running  lock=yes  2026-12-22 19:00 CT"
        "  notes=0  python",
        f"{middle}  {STUDY}  exploratory  ok  lock=yes  2026-12-22 17:30 CT"
        "  notes=2  eda.py",
        f"{oldest}  {OTHER}  scheduled  error  lock=no  2026-06-30 22:30 CT"
        "  notes=0  run_x.py",
    ]


def test_list_orders_by_the_start_objects_time_not_the_run_id(
    fake, monkeypatch, capsys
):
    # The run id carries the client's clock; the start time shown is R2's.
    early_id_late_object = seed_run(
        fake,
        STUDY,
        datetime(2026, 12, 22, 20, 0, tzinfo=UTC),
        id_at=datetime(2026, 12, 20, 9, 0, tzinfo=UTC),
        status="ok",
    )
    late_id_early_object = seed_run(
        fake,
        STUDY,
        datetime(2026, 12, 21, 20, 0, tzinfo=UTC),
        id_at=datetime(2026, 12, 22, 9, 0, tzinfo=UTC),
        status="ok",
    )
    set_clock(monkeypatch, datetime(2026, 12, 23, 12, 0, tzinfo=UTC))

    _, lines, _ = run(capsys, "list")

    assert [line.split("  ")[0] for line in lines] == [
        early_id_late_object,
        late_id_early_object,
    ]


@pytest.mark.parametrize(
    "age, status",
    [
        (timedelta(0), "running"),
        (timedelta(hours=23), "running"),
        (constants.ABANDONED_AFTER - timedelta(milliseconds=1), "running"),
        (constants.ABANDONED_AFTER, "abandoned"),
        (timedelta(hours=25), "abandoned"),
        (timedelta(days=40), "abandoned"),
    ],
)
def test_list_shows_running_then_abandoned(age, status, fake, monkeypatch, capsys):
    # A start with no finish: the finish write failed, or the process died.
    run_id = seed_run(fake, STUDY, SEEN)
    set_clock(monkeypatch, SEEN + age)

    code, lines, err = run(capsys, "list")

    assert (code, err) == (0, "")
    [line] = lines
    assert line.split("  ")[:4] == [run_id, STUDY, "exploratory", status]


@pytest.mark.parametrize("status", ["ok", "error", "interrupted"])
def test_list_shows_a_finished_run_by_its_finish_status_whatever_its_age(
    status, fake, monkeypatch, capsys
):
    seed_run(fake, STUDY, SEEN, status=status)
    set_clock(monkeypatch, SEEN + timedelta(days=40))

    _, lines, _ = run(capsys, "list")

    assert [line.split("  ")[3] for line in lines] == [status]


def test_list_filters_by_study_and_since(fake, monkeypatch, capsys):
    # `--since` is a Chicago date: 05:59 UTC on Dec 23 is still Dec 22 (CST).
    early = seed_run(
        fake, STUDY, datetime(2026, 12, 20, 15, 0, tzinfo=UTC), suffix="a1a1a1a1"
    )
    just_before = seed_run(
        fake,
        STUDY,
        datetime(2026, 12, 23, 5, 59, 59, 999000, tzinfo=UTC),
        suffix="b2b2b2b2",
    )
    midnight = seed_run(
        fake, STUDY, datetime(2026, 12, 23, 6, 0, tzinfo=UTC), suffix="c3c3c3c3"
    )
    elsewhere = seed_run(
        fake, OTHER, datetime(2026, 12, 23, 15, 0, tzinfo=UTC), suffix="d4d4d4d4"
    )
    set_clock(monkeypatch, datetime(2026, 12, 24, 12, 0, tzinfo=UTC))

    def listed(*argv: str) -> list[str]:
        code, lines, _ = run(capsys, "list", *argv)
        assert code == 0
        return [line.split("  ")[0] for line in lines]

    assert listed() == [elsewhere, midnight, just_before, early]
    assert listed("--study", STUDY) == [midnight, just_before, early]
    assert listed("--study", OTHER) == [elsewhere]
    assert listed("--since", "2026-12-23") == [elsewhere, midnight]
    assert listed("--since", "2026-12-22") == [elsewhere, midnight, just_before]
    assert listed("--since", "2026-12-24") == []
    assert listed("--study", STUDY, "--since", "2026-12-22") == [midnight, just_before]
    # A prefix of a slug is not the slug.
    assert listed("--study", "demo") == []


def test_list_narrows_the_listing_to_the_study_it_was_given(fake, capsys):
    seed_run(fake, STUDY, SEEN)
    seed_run(fake, OTHER, SEEN, suffix="2b2b2b2b")
    fake.calls.clear()

    run(capsys, "list", "--study", STUDY)

    prefixes = [key for op, key, _ in fake.calls if op == "list_objects_v2"]
    assert prefixes == [f"{constants.RUNS_PREFIX}{STUDY}/"]


REAL_LINE = (
    "{run_id}  " + STUDY + "  exploratory  ok  lock=yes  2026-12-22 17:30 CT"
    "  notes=0  eda.py"
)
LOOSE = f"{constants.RUNS_PREFIX}loose.json"
STRAY_AT = datetime(2026, 12, 23, 15, 0, tzinfo=UTC)


def stray_line(count: int, prefix: str = constants.RUNS_PREFIX) -> str:
    """The one stderr line `list` prints for objects that belong to no run: the
    count and what it can and cannot see, and never a key."""
    return (
        f"research-ledger: {count} object(s) under {prefix} belong to no run: a run "
        "folder with no start.json, or a key the helper never writes. That is "
        "tampering or a bug; look in the bucket (the keys are not shown). list "
        "checks key names only: a forgery under a name the helper does write is for "
        "the later audit. It checks only keys under runs/: report counts the strays "
        "under plans/"
    )


def orphan_keys(study: str = STUDY) -> list[str]:
    """Three objects of one run folder that has no start.json."""
    folder = f"{constants.RUNS_PREFIX}{study}/{run_id_at(STRAY_AT)}/"
    return [
        folder + "finish.json",
        folder + "files/report.md",
        folder + "notes/01-bbbbbbbb.json",
    ]


def seed_objects(fake: FakeS3, *keys: str) -> None:
    fake.now = STRAY_AT
    for key in keys:
        fake.seed(key, b"{}")


def test_list_counts_the_objects_that_belong_to_no_run_and_exits_1(
    fake, monkeypatch, capsys
):
    # The canaries are in the ledger already, `runs/_lockcheck.json` among them;
    # they are not counted. These are: a loose key, two folders whose names are not
    # a study slug and a run id, and a run folder with no start.json (3 objects).
    assert RUNS in fake.objects
    real = seed_run(fake, STUDY, SEEN, status="ok")
    seed_objects(
        fake,
        LOOSE,
        f"{constants.RUNS_PREFIX}Bad_Study/{run_id_at(STRAY_AT)}/start.json",
        f"{constants.RUNS_PREFIX}{STUDY}/not-a-run-id/start.json",
        *orphan_keys(),
    )
    set_clock(monkeypatch, datetime(2026, 12, 24, tzinfo=UTC))

    code, lines, err = run(capsys, "list")

    # Every run line first, then one line that gives the count and no key text.
    assert code == 1
    assert lines == [REAL_LINE.format(run_id=real)]
    assert err.splitlines() == [stray_line(6)]
    for hidden in ("loose", "Bad_Study", "not-a-run-id", run_id_at(STRAY_AT)):
        assert hidden not in err


def test_list_exits_1_for_a_run_folder_with_no_start(fake, monkeypatch, capsys):
    seed_objects(fake, orphan_keys()[0])
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert (code, lines) == (1, [])
    assert "1 object(s)" in err


def test_list_exits_1_for_a_loose_key(fake, monkeypatch, capsys):
    seed_objects(fake, LOOSE)
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert (code, lines) == (1, [])
    assert "1 object(s)" in err


def test_list_does_not_count_the_canaries(fake, monkeypatch, capsys):
    # `runs/_lockcheck.json` sits beside the runs; the store lists no canary key,
    # so it is not an object that belongs to no run.
    assert RUNS in fake.objects
    set_clock(monkeypatch, STRAY_AT)

    assert run(capsys, "list") == (0, [], "")


@pytest.mark.parametrize(
    "key",
    [
        f"{constants.RUNS_PREFIX}_x/finish.json",
        f"{constants.RUNS_PREFIX}_x/{run_id_at(STRAY_AT)}/start.json",
        f"{constants.RUNS_PREFIX}{STUDY}/_x/finish.json",
        f"{constants.RUNS_PREFIX}_lockcheck.json.bak",
    ],
    ids=["study-folder", "start-under-study", "run-folder", "canary-lookalike"],
)
def test_list_counts_a_key_with_an_underscore_segment_that_is_not_a_canary(
    fake, monkeypatch, capsys, key
):
    # Only the three canaries are hidden from the listing, so a forged key that
    # merely looks like one is an object that belongs to no run.
    seed_objects(fake, key)
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert (code, lines) == (1, [])
    assert err.splitlines() == [stray_line(1)]


@pytest.mark.parametrize(
    "name",
    [
        "finish.json.bak",
        "forged-report.md",
        "start.json2",
        "files2/x.md",
        "files/a/b.md",
        "files/.hidden",
        "files/two words.md",
        "files/",
        "notes/not-a-run-id.json",
        "notes/00-aaaaaaaa.json",
        "notes/{note_id}.txt",
        "notes/{note_id}.json.bak",
        "notes/sub/{note_id}.json",
        "notes2/{note_id}.json",
    ],
)
def test_list_counts_a_name_the_helper_never_writes_beside_a_real_start(
    fake, monkeypatch, capsys, name
):
    """A run folder with a start.json still holds only the helper's own names."""
    real = seed_run(fake, STUDY, SEEN, status="ok", notes=1)
    note_id = run_id_at(STRAY_AT, "bbbbbbbb")
    fake.seed(run_key(STUDY, real, name.format(note_id=note_id)), b"{}")
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert code == 1
    assert lines == [REAL_LINE.format(run_id=real).replace("notes=0", "notes=1")]
    assert err.splitlines() == [stray_line(1)]
    assert name.split("/")[0] not in err  # no key text


def test_list_counts_every_name_the_helper_never_writes_in_one_run_folder(
    fake, monkeypatch, capsys
):
    real = seed_run(fake, STUDY, SEEN, status="ok")
    for name in ("finish.json.bak", "files2/x.md", "notes/bad.json"):
        fake.seed(run_key(STUDY, real, name), b"{}")
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert code == 1
    assert len(lines) == 1
    assert err.splitlines() == [stray_line(3)]


def test_list_does_not_count_the_helpers_own_names(fake, monkeypatch, capsys):
    """A real run has a start, a finish, files under a plain name and notes under a
    run id's shape: `daily.parquet` is a file name like any other."""
    real = seed_run(fake, STUDY, SEEN, status="ok", notes=2)
    for name in ("daily.parquet", "report.md", "a=1+b-2_c.csv", "R2.final.txt"):
        fake.seed(run_key(STUDY, real, f"files/{name}"), b"x")
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert (code, err) == (0, "")
    assert lines == [REAL_LINE.format(run_id=real).replace("notes=0", "notes=2")]


def test_list_does_not_count_twice_a_name_in_a_folder_with_no_start(
    fake, monkeypatch, capsys
):
    """A folder without start.json already counts all its objects, valid names too."""
    seed_objects(fake, *orphan_keys())
    set_clock(monkeypatch, STRAY_AT)

    code, _, err = run(capsys, "list")

    assert (code, err.splitlines()) == (1, [stray_line(3)])


def test_list_counts_a_stray_name_whatever_since_hides(fake, monkeypatch, capsys):
    """`--since` hides a run's line, never an object that does not belong."""
    real = seed_run(fake, STUDY, SEEN, status="ok")
    fake.seed(run_key(STUDY, real, "finish.json.bak"), b"{}")
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list", "--since", "2030-01-01")

    assert (code, lines) == (1, [])
    assert err.splitlines() == [stray_line(1)]


def test_list_does_not_forge_check_a_name_that_fits_the_grammar(
    fake, monkeypatch, capsys
):
    """Ruled out of scope: `list` reads key names only. A `files/<plain name>` that
    finish.json does not list, and a `notes/<run id>.json` the CLI never wrote, are
    for the later audit."""
    real = seed_run(fake, STUDY, SEEN, status="ok")
    fake.seed(run_key(STUDY, real, "files/forged.md"), b"{}")
    fake.seed(
        run_key(STUDY, real, f"notes/{run_id_at(STRAY_AT, 'cccccccc')}.json"), b"{}"
    )
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert (code, err) == (0, "")
    assert lines == [REAL_LINE.format(run_id=real).replace("notes=0", "notes=1")]


def test_list_counts_only_the_objects_under_the_study_it_was_given(
    fake, monkeypatch, capsys
):
    seed_objects(fake, LOOSE, *orphan_keys(STUDY), orphan_keys(OTHER)[0])
    set_clock(monkeypatch, STRAY_AT)

    def counted(*argv: str) -> tuple[int, str]:
        code, _, err = run(capsys, "list", *argv)
        return code, err

    assert "5 object(s)" in counted()[1]
    # The loose key and the other study's folder lie outside the prefix.
    assert counted("--study", STUDY)[0] == 1
    assert (
        "3 object(s) under research-ledger/runs/demo-study/"
        in counted("--study", STUDY)[1]
    )
    assert (
        "1 object(s) under research-ledger/runs/other-study/"
        in counted("--study", OTHER)[1]
    )
    assert counted("--study", "empty-study") == (0, "")
    # `--since` cannot place an object that has no start time, so it never hides one.
    assert "5 object(s)" in counted("--since", "2030-01-01")[1]


def test_list_reports_unreadable_records_and_stray_objects_together(
    fake, monkeypatch, capsys
):
    seed_run(fake, STUDY, SEEN, start=b"not json", status="ok")
    seed_objects(fake, LOOSE)
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert code == 1
    assert len(lines) == 1
    assert [line.split()[1] for line in err.splitlines()] == ["1", "1"]
    assert "run(s) have a record that could not be read" in err
    assert "belong to no run" in err


def test_list_counts_only_the_notes_of_each_run(fake, monkeypatch, capsys):
    first = seed_run(fake, STUDY, SEEN, suffix="a1a1a1a1", status="ok", notes=3)
    second = seed_run(
        fake, STUDY, SEEN + timedelta(hours=1), suffix="b2b2b2b2", notes=1
    )
    fake.seed(run_key(STUDY, first, "files/notes.md"), b"# not a note")
    set_clock(monkeypatch, SEEN + timedelta(hours=2))

    _, lines, _ = run(capsys, "list")

    assert [(line.split("  ")[0], line.split("  ")[6]) for line in lines] == [
        (second, "notes=1"),
        (first, "notes=3"),
    ]


def test_list_on_an_empty_ledger_prints_nothing(fake, monkeypatch, capsys):
    set_clock(monkeypatch, SEEN)

    assert run(capsys, "list") == (0, [], "")
    assert [op for op, _, _ in fake.calls] == ["list_objects_v2"]


def test_list_pages_through_the_whole_listing(fake, monkeypatch, capsys):
    monkeypatch.setattr("ledger_fakes.DEFAULT_MAX_KEYS", 2)
    ids = [
        seed_run(
            fake, STUDY, SEEN + timedelta(hours=hour), suffix=f"{hour:08x}", status="ok"
        )
        for hour in range(4)
    ]
    set_clock(monkeypatch, SEEN + timedelta(hours=5))

    _, lines, _ = run(capsys, "list")

    assert [line.split("  ")[0] for line in lines] == ids[::-1]
    pages = [op for op, _, _ in fake.calls if op == "list_objects_v2"]
    assert len(pages) > 1


def test_list_reads_each_run_as_it_prints_never_every_body_first(
    fake, monkeypatch, capsys
):
    for hour in range(3):
        seed_run(
            fake, STUDY, SEEN + timedelta(hours=hour), suffix=f"{hour:08x}", status="ok"
        )
    set_clock(monkeypatch, SEEN + timedelta(hours=5))
    printed = 0
    printed_before_each_start: list[int] = []
    reads: list[str] = []
    original = fake.get_object

    def spy(**kwargs: Any) -> dict[str, Any]:
        nonlocal printed
        printed += capsys.readouterr().out.count("\n")
        reads.append(kwargs["Key"].rsplit("/", 1)[-1])
        if reads[-1] == "start.json":
            printed_before_each_start.append(printed)
        return original(**kwargs)

    monkeypatch.setattr(fake, "get_object", spy)

    assert cli.main(["list"]) == 0

    assert printed_before_each_start == [0, 1, 2]
    assert reads == ["start.json", "finish.json"] * 3


def test_list_reads_the_finish_only_of_a_run_that_has_one(fake, monkeypatch, capsys):
    seed_run(fake, STUDY, SEEN)
    set_clock(monkeypatch, SEEN)
    fake.calls.clear()

    run(capsys, "list")

    assert [
        key.rsplit("/", 1)[-1] for op, key, _ in fake.calls if op == "get_object"
    ] == ["start.json"]


GOOD_START = {
    "schema": constants.SCHEMA_VERSION,
    "mode": "exploratory",
    "argv": ["src/eda.py"],
    "lock_verified": True,
}


@pytest.mark.parametrize(
    "bad",
    [
        pytest.param(b"not json", id="not-json"),
        pytest.param(b"[1, 2]", id="a-list"),
        pytest.param(b'"text"', id="a-string"),
        pytest.param(b"\xff\xfe\x00", id="not-utf8"),
        pytest.param(b"[" * 100_000, id="nested-too-deep"),
    ],
)
def test_list_marks_a_record_that_does_not_parse_and_carries_on(
    bad, fake, monkeypatch, capsys
):
    broken_start = seed_run(
        fake, STUDY, SEEN, suffix="a1a1a1a1", start=bad, status="ok"
    )
    broken_finish = seed_run(
        fake, STUDY, SEEN + timedelta(hours=1), suffix="b2b2b2b2", finish=bad
    )
    healthy = seed_run(
        fake, STUDY, SEEN + timedelta(hours=2), suffix="c3c3c3c3", status="error"
    )
    set_clock(monkeypatch, SEEN + timedelta(hours=3))

    code, lines, err = run(capsys, "list")

    assert code == 1  # every line is printed first, then the exit says one was bad
    assert "unreadable" in err
    assert lines == [
        f"{healthy}  {STUDY}  exploratory  error  lock=yes  2026-12-22 19:30 CT"
        "  notes=0  eda.py",
        f"{broken_finish}  {STUDY}  exploratory  unreadable  lock=yes  "
        "2026-12-22 18:30 CT  notes=0  eda.py",
        f"{broken_start}  {STUDY}  unreadable  ok  lock=unreadable  "
        "2026-12-22 17:30 CT  notes=0  unreadable",
    ]


def test_list_marks_a_record_that_fails_its_integrity_check_and_carries_on(
    fake, monkeypatch, capsys
):
    # The body no longer matches the sha256 the object was written with.
    tampered = seed_run(
        fake,
        STUDY,
        SEEN,
        suffix="a1a1a1a1",
        status="ok",
        start_sha256="0" * 64,
    )
    healthy = seed_run(
        fake, STUDY, SEEN + timedelta(hours=1), suffix="b2b2b2b2", status="ok"
    )
    set_clock(monkeypatch, SEEN + timedelta(hours=2))

    code, lines, err = run(capsys, "list")

    assert code == 1
    assert "unreadable" in err
    assert lines == [
        f"{healthy}  {STUDY}  exploratory  ok  lock=yes  2026-12-22 18:30 CT"
        "  notes=0  eda.py",
        f"{tampered}  {STUDY}  unreadable  ok  lock=unreadable  "
        "2026-12-22 17:30 CT  notes=0  unreadable",
    ]


def test_list_marks_a_finish_that_fails_its_integrity_check(fake, monkeypatch, capsys):
    run_id = seed_run(fake, STUDY, SEEN, status="ok")
    fake.objects[run_key(STUDY, run_id, "finish.json")].metadata["sha256"] = "0" * 64
    set_clock(monkeypatch, SEEN)

    code, lines, _ = run(capsys, "list")

    assert code == 1
    assert [line.split("  ")[3] for line in lines] == [UNREADABLE]


@pytest.mark.parametrize(
    "override, shown",
    [
        pytest.param({"mode": ...}, (UNREADABLE, "lock=yes", "eda.py"), id="no-mode"),
        pytest.param(
            {"mode": None}, (UNREADABLE, "lock=yes", "eda.py"), id="null-mode"
        ),
        pytest.param({"mode": 7}, (UNREADABLE, "lock=yes", "eda.py"), id="number-mode"),
        pytest.param(
            {"mode": "exploratory\n20261223T0 forged  line"},
            (UNREADABLE, "lock=yes", "eda.py"),
            id="mode-with-a-newline",
        ),
        pytest.param(
            {"mode": "a  b"}, (UNREADABLE, "lock=yes", "eda.py"), id="mode-with-spaces"
        ),
        pytest.param(
            {"lock_verified": ...},
            ("exploratory", "lock=unreadable", "eda.py"),
            id="no-lock",
        ),
        pytest.param(
            {"lock_verified": "yes"},
            ("exploratory", "lock=unreadable", "eda.py"),
            id="text-lock",
        ),
        pytest.param(
            {"lock_verified": False}, ("exploratory", "lock=no", "eda.py"), id="lock-no"
        ),
        pytest.param(
            {"argv": ...}, ("exploratory", "lock=yes", UNREADABLE), id="no-argv"
        ),
        pytest.param(
            {"argv": "src/eda.py"},
            ("exploratory", "lock=yes", UNREADABLE),
            id="text-argv",
        ),
        pytest.param(
            {"argv": []}, ("exploratory", "lock=yes", UNREADABLE), id="empty-argv"
        ),
        pytest.param(
            {"argv": [3, "x"]},
            ("exploratory", "lock=yes", UNREADABLE),
            id="number-argv0",
        ),
        pytest.param(
            {"argv": ["\x1b[31mred.py"]},
            ("exploratory", "lock=yes", UNREADABLE),
            id="escape-in-argv0",
        ),
        pytest.param(
            {"argv": ["a\nb.py"]},
            ("exploratory", "lock=yes", UNREADABLE),
            id="newline-in-argv0",
        ),
        pytest.param(
            {"argv": [""]}, ("exploratory", "lock=yes", "-"), id="blank-argv0"
        ),
        pytest.param(
            {"argv": ["/usr/bin/my script.py", "-x"]},
            ("exploratory", "lock=yes", "my script.py"),
            id="posix-path-with-a-space",
        ),
        pytest.param(
            {"argv": ["src\\a.py"]},
            ("exploratory", "lock=yes", "a.py"),
            id="windows-path",
        ),
    ],
)
def test_list_shows_unreadable_for_a_start_field_that_is_not_what_the_helper_writes(
    override, shown, fake, monkeypatch, capsys
):
    record = {**GOOD_START, **override}
    start = {name: value for name, value in record.items() if value is not ...}
    run_id = seed_run(fake, STUDY, SEEN, start=start, status="ok")
    set_clock(monkeypatch, SEEN)

    code, lines, _ = run(capsys, "list")

    mode, lock, argv0 = shown
    assert lines == [
        f"{run_id}  {STUDY}  {mode}  ok  {lock}  2026-12-22 17:30 CT  notes=0  {argv0}"
    ]
    assert code == (1 if any(UNREADABLE in part for part in shown) else 0)


@pytest.mark.parametrize(
    "finish",
    [
        pytest.param({"status": ...}, id="no-status"),
        pytest.param({"status": None}, id="null-status"),
        pytest.param({"status": 3}, id="number-status"),
        pytest.param({"status": "ok\nforged"}, id="status-with-a-newline"),
    ],
)
def test_list_shows_unreadable_for_a_finish_status_that_is_not_a_word(
    finish, fake, monkeypatch, capsys
):
    record = {"schema": constants.SCHEMA_VERSION, "status": "ok", **finish}
    run_id = seed_run(
        fake,
        STUDY,
        SEEN,
        finish={name: value for name, value in record.items() if value is not ...},
    )
    set_clock(monkeypatch, SEEN)

    code, lines, _ = run(capsys, "list")

    assert code == 1
    assert lines == [
        f"{run_id}  {STUDY}  exploratory  unreadable  lock=yes  2026-12-22 17:30 CT"
        "  notes=0  eda.py"
    ]


def test_a_command_named_unreadable_is_not_an_unreadable_record(
    fake, monkeypatch, capsys
):
    # The word is only what an unreadable field shows. A script that is really
    # called `unreadable` makes a readable record, so the exit stays 0.
    run_id = seed_run(fake, STUDY, SEEN, argv=("bin/unreadable",), status="ok")
    set_clock(monkeypatch, SEEN)

    code, lines, err = run(capsys, "list")

    assert (code, err) == (0, "")
    assert lines == [
        f"{run_id}  {STUDY}  exploratory  ok  lock=yes  2026-12-22 17:30 CT"
        "  notes=0  unreadable"
    ]


def test_list_prints_a_non_ascii_command_name_as_ascii_so_a_narrow_stdout_survives(
    fake, monkeypatch
):
    # The only record text `list` prints that is not ASCII already is `argv[0]`:
    # the study and the run id passed their patterns, the mode and the status are
    # one lowercase word, and the rest is yes, no, a time or a number. On a cp1252
    # pipe `print` would raise mid-listing and the older runs would be lost.
    older = seed_run(fake, STUDY, SEEN, suffix="a1a1a1a1", status="ok")
    accent = seed_run(
        fake,
        STUDY,
        SEEN + timedelta(hours=1),
        suffix="b2b2b2b2",
        argv=("src/café.py",),
        status="ok",
    )
    wide = seed_run(
        fake,
        STUDY,
        SEEN + timedelta(hours=2),
        suffix="c3c3c3c3",
        argv=("src/分析.py",),
        status="ok",
    )
    set_clock(monkeypatch, SEEN + timedelta(hours=3))
    raw = io.BytesIO()
    narrow = io.TextIOWrapper(raw, encoding="cp1252", errors="strict")
    monkeypatch.setattr(sys, "stdout", narrow)

    code = cli.main(["list"])
    narrow.flush()

    assert code == 0
    lines = raw.getvalue().decode("ascii").splitlines()  # ascii: nothing was lost
    assert [line.split("  ")[0] for line in lines] == [wide, accent, older]
    assert lines[0].endswith("  notes=0  \\u5206\\u6790.py")
    assert lines[1].endswith("  notes=0  caf\\xe9.py")
    assert lines[2].endswith("  notes=0  eda.py")


def test_list_counts_a_run_id_in_full_width_digits_as_no_run_and_lists_the_rest(
    fake, monkeypatch, capsys
):
    # The store refuses such a key as a segment. Were the pattern to take it, `get`
    # would raise a LedgerKeyError and `list` would end with no line at all.
    older = seed_run(fake, STUDY, SEEN, status="ok")
    seed_objects(fake, run_key(STUDY, WIDE_RUN_ID, "start.json"))
    set_clock(monkeypatch, STRAY_AT)

    code, lines, err = run(capsys, "list")

    assert code == 1
    assert lines == [REAL_LINE.format(run_id=older)]
    assert "1 object(s)" in err


def test_list_carries_on_when_a_key_the_store_refuses_gets_past_the_pattern(
    fake, monkeypatch, capsys
):
    # A second guard, for a pattern that slips: the key is shown with its record
    # fields unreadable, and every other run still prints.
    monkeypatch.setattr(
        "research_ledger.constants.RUN_ID_RE",
        re.compile(r"^\d{8}T\d{9}Z-[0-9a-f]{8}$"),
    )
    older = seed_run(fake, STUDY, SEEN, status="ok")
    fake.now = SEEN + timedelta(hours=1)
    fake.seed(run_key(STUDY, WIDE_RUN_ID, "start.json"), canonical(GOOD_START))
    set_clock(monkeypatch, SEEN + timedelta(hours=2))

    code, lines, err = run(capsys, "list")

    assert code == 1
    assert lines == [
        f"{WIDE_RUN_ID}  {STUDY}  unreadable  running  lock=unreadable  "
        "2026-12-22 18:30 CT  notes=0  unreadable",
        REAL_LINE.format(run_id=older),
    ]
    assert "unreadable" in err


def test_list_exits_2_when_the_listing_cannot_complete(fake, capsys):
    fake.fail_next(
        "list_objects_v2", client_error(500, "InternalError", "ListObjectsV2")
    )

    code, lines, err = run(capsys, "list")

    assert (code, lines) == (2, [])
    assert "InternalError" in err
    assert constants.RUNS_PREFIX in err


def test_list_exits_2_when_a_record_cannot_be_read_after_earlier_runs_printed(
    fake, monkeypatch, capsys
):
    first = seed_run(
        fake, STUDY, SEEN + timedelta(hours=1), suffix="a1a1a1a1", status="ok"
    )
    second = seed_run(fake, STUDY, SEEN, suffix="b2b2b2b2", status="ok")
    set_clock(monkeypatch, SEEN + timedelta(hours=2))
    fake.fail_next(
        "get_object",
        client_error(500, "InternalError", "GetObject"),
        key=run_key(STUDY, second, "start.json"),
    )

    code, lines, err = run(capsys, "list")

    assert code == 2
    assert [line.split("  ")[0] for line in lines] == [first]
    assert "InternalError" in err


def test_list_exits_2_when_the_store_cannot_be_opened(monkeypatch, capsys):
    def unavailable() -> store.LedgerStore:
        raise store.LedgerUnavailable("R2 is not configured: missing R2_ENDPOINT_URL")

    monkeypatch.setattr("research_ledger.store.open_store", unavailable)

    code, lines, err = run(capsys, "list")

    assert (code, lines) == (2, [])
    assert "missing R2_ENDPOINT_URL" in err


def test_a_run_the_helper_wrote_is_listed_and_takes_a_note(fake, monkeypatch, capsys):
    # The records `research_run` really writes, read back through the CLI.
    monkeypatch.setattr("sys.argv", ["/work/src/eda.py", "--flag"])
    monkeypatch.setattr("research_ledger.ledger._git", lambda *args: None)
    with ledger.research_run(
        STUDY, params={}, declared_window=(None, None), seed=None
    ) as active:
        run_id = active.run_id
    capsys.readouterr()  # the helper's own stderr lines
    set_clock(monkeypatch, datetime(2026, 12, 22, 12, 0, tzinfo=UTC))

    assert run(capsys, *note_args(STUDY, run_id, text="why it ran"))[0] == 0
    code, lines, err = run(capsys, "list")

    assert (code, err) == (0, "")
    # fake.now starts at 2026-12-22 00:00 UTC, which is 18:00 on Dec 21 in Chicago.
    [line] = lines
    assert re.fullmatch(
        rf"{run_id}  {STUDY}  exploratory  ok  lock=yes  2026-12-21 18:00 CT"
        r"  notes=1  eda\.py",
        line,
    )


# ── the entry points ────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "argv, code, stream",
    [([], 2, "err"), (["bogus"], 2, "err"), (["--help"], 0, "out")],
)
def test_main_returns_the_argparse_exit_code(argv, code, stream, capsys):
    result, lines, err = run(capsys, *argv)

    assert result == code
    shown = "\n".join(lines) if stream == "out" else err
    for command in ("init", "verify-lock", "note", "list"):
        assert command in shown


@pytest.mark.parametrize("command", ["note", "list"])
def test_a_command_prints_its_own_help(command, capsys):
    result, lines, _ = run(capsys, command, "--help")

    assert result == 0
    assert f"python -m research_ledger {command}" in " ".join(" ".join(lines).split())


def test_main_reads_sys_argv_when_given_no_arguments(
    ledger_store,
    monkeypatch,
    capsys,
):
    monkeypatch.setattr(sys, "argv", ["research_ledger", "verify-lock"])

    code = cli.main()

    assert code == 0
    assert capsys.readouterr().out.splitlines() == passing_lines()


def test_the_module_entry_point_prints_help():
    env = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith("R2_") and name != "PYTEST_CURRENT_TEST"
    }

    result = subprocess.run(
        [sys.executable, "-m", "research_ledger", "--help"],
        cwd=ML_ROOT / "src",
        capture_output=True,
        text=True,
        env=env,
        timeout=120,
    )

    assert result.returncode == 0, result.stderr
    for command in ("init", "verify-lock", "note", "list"):
        assert command in result.stdout
    # The help warns that verify-lock's probes are real writes.
    assert "probes are real writes" in " ".join(result.stdout.split())
