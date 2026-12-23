"""The research ledger's `init` and `verify-lock` commands.

Every test runs the real CLI and the real `LedgerStore` against the in-memory
`ledger_fakes.FakeS3`; the `ledger_store` fixture makes `open_store` return it.
A test that makes a probe's put fail patches `research_ledger.store.time.sleep`,
so none sleeps. Nothing here reaches R2.
"""

from __future__ import annotations

import hashlib
import os
import subprocess
import sys
from pathlib import Path

import pytest
from botocore.exceptions import EndpointConnectionError
from ledger_fakes import (
    client_error,
    ledger_store,  # noqa: F401
    make_store,
)

from research_ledger import cli, constants, store

ML_ROOT = Path(__file__).resolve().parents[1]
CANARY, PLANS, RUNS = constants.CANARY_KEYS


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record the lock probe's backoff sleeps instead of waiting."""
    slept: list[float] = []
    monkeypatch.setattr("research_ledger.store.time.sleep", slept.append)
    return slept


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
    ledger_store,  # noqa: F811 (an imported fixture, used as a parameter)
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
    ledger_store,  # noqa: F811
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
    ledger_store,  # noqa: F811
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
    ledger_store,  # noqa: F811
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
    ledger_store,  # noqa: F811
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
    ledger_store,  # noqa: F811
    capsys,
):
    del ledger_store.client.objects[PLANS]

    _, _, err = run(capsys, "verify-lock")

    assert "run init again" not in err


def test_verify_lock_reports_a_missing_canary(
    ledger_store,  # noqa: F811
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
    ledger_store,  # noqa: F811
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
    ledger_store,  # noqa: F811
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
    ledger_store,  # noqa: F811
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


def test_a_command_run_in_a_test_never_opens_the_real_store(capsys):
    # No `ledger_store` fixture here: `open_store` itself refuses under pytest.
    code, lines, err = run(capsys, "verify-lock")

    assert code == 2
    assert lines == []
    assert "a test may not open the real ledger store" in err


# ── the entry points ────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "argv, code, stream",
    [([], 2, "err"), (["bogus"], 2, "err"), (["--help"], 0, "out")],
)
def test_main_returns_the_argparse_exit_code(argv, code, stream, capsys):
    result, lines, err = run(capsys, *argv)

    assert result == code
    shown = "\n".join(lines) if stream == "out" else err
    assert "verify-lock" in shown


def test_main_reads_sys_argv_when_given_no_arguments(
    ledger_store,  # noqa: F811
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
    assert "init" in result.stdout
    assert "verify-lock" in result.stdout
    # The help warns that verify-lock's probes are real writes.
    assert "probes are real writes" in " ".join(result.stdout.split())
