"""Redaction: every secret value of the environment and the env files is kept out
of the ledger's records and attachments.

Each test builds its own environment and env-file pairs, so none reads the real
`os.environ` or the real `.env.local`. Every value is made up.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from research_ledger import constants, redact
from research_ledger.store import LedgerError

# The owner-approved names (plan, Task 3). A test pins the module's sets to these,
# so adding a name is a change to two files, in front of the reviewer.
APPROVED_ALLOWED_NAMES = frozenset(
    """
    _ PATH PATHEXT PYTHONPATH VIRTUAL_ENV TZ LANG LANGUAGE LC_ALL HOME USERPROFILE
    USERNAME USER LOGNAME COMPUTERNAME HOSTNAME USERDOMAIN USERDOMAIN_ROAMINGPROFILE
    LOGONSERVER SESSIONNAME PWD OLDPWD SHELL SHLVL TERM TERM_PROGRAM COLORTERM OS
    OSTYPE HOSTTYPE MACHTYPE MSYSTEM COMSPEC SYSTEMROOT WINDIR SYSTEMDRIVE HOMEDRIVE
    HOMEPATH TEMP TMP TMPDIR APPDATA LOCALAPPDATA PROGRAMDATA ALLUSERSPROFILE PUBLIC
    PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 COMMONPROGRAMFILES PSMODULEPATH
    PROCESSOR_ARCHITECTURE PROCESSOR_IDENTIFIER PROCESSOR_LEVEL PROCESSOR_REVISION
    NUMBER_OF_PROCESSORS CLAUDECODE NODE_ENV VERCEL_ENV PGAPPNAME PGOPTIONS
    MPLBACKEND POLARS_MAX_THREADS
    """.split()
)
APPROVED_PREFIXES = ("VSCODE_", "CLAUDE_CODE_", "GITHUB_", "RUNNER_", "RAILWAY_")
APPROVED_SECRET_WORDS = (
    "TOKEN",
    "KEY",
    "SECRET",
    "PASSWORD",
    "PASS",
    "AUTH",
    "CREDENTIAL",
    "COOKIE",
    "SESSION",
    "DSN",
    "PRIVATE",
)


def use_environment(
    monkeypatch: pytest.MonkeyPatch,
    environ: dict[str, str] | None = None,
    files: list[tuple[str, str]] | None = None,
) -> None:
    """Replace `os.environ` and the env-file reader, as the package looks them up."""
    monkeypatch.setattr(os, "environ", dict(environ or {}))
    monkeypatch.setattr(
        "research_ledger.envfiles.read_env_files", lambda: list(files or [])
    )


def test_a_value_is_redacted_from_every_string_and_key_whatever_its_name(monkeypatch):
    redis = "redis://:made-up-pw@cache.example.test:6379"
    kv = "kv-store-url-Nn04ab"
    code = "recover-4471-ZxQm"
    use_environment(
        monkeypatch,
        {"REDIS_URL": redis, "KV_URL": kv},
        files=[("RECOVERY_TWILIO_CODE", code)],
    )

    secrets = redact.secret_values()

    assert secrets == {redis: "REDIS_URL", kv: "KV_URL", code: "RECOVERY_TWILIO_CODE"}
    record = {
        "argv": ["run.py", f"--url={redis}"],
        "params": {"note": f"code {code} and {kv}", f"key-{kv}": 1},
        "nested": ({"deep": [redis]},),
        "count": 3,
        "ratio": 0.5,
        "ok": True,
        "none": None,
    }
    assert redact.redact(record, secrets) == {
        "argv": ["run.py", "--url=[redacted:REDIS_URL]"],
        "params": {
            "note": "code [redacted:RECOVERY_TWILIO_CODE] and [redacted:KV_URL]",
            "key-[redacted:KV_URL]": 1,
        },
        "nested": [{"deep": ["[redacted:REDIS_URL]"]}],
        "count": 3,
        "ratio": 0.5,
        "ok": True,
        "none": None,
    }
    # The input is left as it was: redaction builds new containers.
    assert record["argv"][1] == f"--url={redis}"
    assert isinstance(record["nested"], tuple)


def test_values_shorter_than_eight_characters_are_left(monkeypatch):
    use_environment(
        monkeypatch,
        {"SHORT_PIN": "Zq9xKm2", "JUST_LONG_ENOUGH": "Zq9xKm2P", "EMPTY_ONE": ""},
    )

    secrets = redact.secret_values()

    assert constants.REDACTION_MIN_LENGTH == 8
    assert secrets == {"Zq9xKm2P": "JUST_LONG_ENOUGH"}
    assert (
        redact.redact("a Zq9xKm2 b Zq9xKm2P", secrets)
        == "a Zq9xKm2 b [redacted:JUST_LONG_ENOUGH]"
    )


def test_allowlisted_names_are_left(monkeypatch):
    # One value per name, so rule 2 (a shared value) cannot be what leaves it.
    ordered = sorted(APPROVED_ALLOWED_NAMES)
    environ = {
        name: f"made-up-value-{number:03d}" for number, name in enumerate(ordered)
    }
    # An env-file name in lower case counts as its upper-case self.
    files = [("computername", "made-up-host-name"), ("Path", "made-up-path-list")]
    use_environment(
        monkeypatch, {**environ, "NOT_ON_THE_LIST": "made-up-secret-1"}, files=files
    )

    assert redact.secret_values() == {"made-up-secret-1": "NOT_ON_THE_LIST"}


def test_the_allowlist_is_exactly_the_owner_approved_set():
    assert redact.ALLOWED_NAMES == APPROVED_ALLOWED_NAMES
    assert redact.ALLOWED_PREFIXES == APPROVED_PREFIXES
    assert redact.SECRET_NAME_WORDS == APPROVED_SECRET_WORDS


def test_a_value_held_by_a_non_secret_name_is_left(monkeypatch):
    host = "devbox-ws-042"  # DEMO_API_TOKEN is a secret name; COMPUTERNAME is not
    token = "demo-token-9f3b2c71"
    use_environment(monkeypatch, {"DEMO_API_TOKEN": host, "COMPUTERNAME": host})
    assert redact.secret_values() == {}

    # The control: with no non-secret name holding it, the same secret name is
    # replaced. Without it, the check above would pass with the rule missing.
    use_environment(monkeypatch, {"DEMO_API_TOKEN": token, "COMPUTERNAME": host})
    assert redact.secret_values() == {token: "DEMO_API_TOKEN"}

    # The two names can sit in different sources: the environment and a file.
    use_environment(
        monkeypatch, {"COMPUTERNAME": host}, files=[("DEMO_API_TOKEN", host)]
    )
    assert redact.secret_values() == {}

    # A family name counts as non-secret too (Railway's environment name), and a
    # family name with a secret word does not.
    use_environment(
        monkeypatch,
        {
            "RAILWAY_ENVIRONMENT_NAME": "production",
            "APP_ENVIRONMENT": "production",
            "RAILWAY_PRIVATE_DOMAIN": "demo.internal.test",
            "DEMO_SERVICE_HOST": "demo.internal.test",
        },
    )
    assert redact.secret_values() == {"demo.internal.test": "DEMO_SERVICE_HOST"}


def test_family_names_are_left_unless_they_carry_a_secret_word(monkeypatch):
    sha = "0123456789abcdef0123456789abcdef01234567"
    oauth = "oauth-made-up-1234"
    github = "gh-made-up-token-5678"
    private = "svc.internal.example.test"
    use_environment(
        monkeypatch,
        {
            "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT": "markdown",
            "GITHUB_SHA": sha,
            "CLAUDE_CODE_OAUTH_TOKEN": oauth,
            "GITHUB_TOKEN": github,
            "RAILWAY_PRIVATE_DOMAIN": private,
            # The prefix must start the name.
            "NOT_GITHUB_SHA": "another-made-up-sha-value",
        },
    )

    assert redact.secret_values() == {
        oauth: "CLAUDE_CODE_OAUTH_TOKEN",
        github: "GITHUB_TOKEN",
        private: "RAILWAY_PRIVATE_DOMAIN",
        "another-made-up-sha-value": "NOT_GITHUB_SHA",
    }


def test_every_family_prefix_and_every_secret_word_is_checked(monkeypatch):
    families = {
        f"{prefix}SOMETHING": f"family-value-{prefix}" for prefix in APPROVED_PREFIXES
    }
    with_word = {
        f"RAILWAY_{word}_VALUE": f"worded-value-{word}"
        for word in APPROVED_SECRET_WORDS
    }
    use_environment(monkeypatch, {**families, **with_word})

    assert redact.secret_values() == {value: name for name, value in with_word.items()}


def test_a_value_that_is_an_existing_path_is_left(monkeypatch, tmp_path: Path):
    folder = tmp_path / "reports-folder"
    folder.mkdir()
    existing = tmp_path / "study-output.json"
    existing.write_text("{}")
    from_file = tmp_path / "second-output.json"
    from_file.write_text("{}")
    missing = tmp_path / "no-such-output.json"
    use_environment(
        monkeypatch,
        {
            "REPORT_DIR": str(folder),
            "REPORT_FILE": str(existing),
            "REPORT_GONE": str(missing),
        },
        files=[("OTHER_OUTPUT", str(from_file))],
    )

    secrets = redact.secret_values()

    assert secrets == {str(missing): "REPORT_GONE"}
    argv = ["python", str(existing), str(folder)]
    assert redact.redact(argv, secrets) == argv


def test_the_longest_value_is_replaced_first(monkeypatch):
    use_environment(monkeypatch, {"A": "abcdefgh12345678", "B": "abcdefgh"})
    secrets = redact.secret_values()
    swapped = dict(reversed(list(secrets.items())))

    for ordered in (secrets, swapped):
        text = "x abcdefgh12345678 y abcdefgh"
        assert redact.redact(text, ordered) == "x [redacted:A] y [redacted:B]"
        assert redact.redact("abcdefgh12345678abcdefgh", ordered) == (
            "[redacted:A][redacted:B]"
        )


def test_a_placeholder_is_not_scanned_again(monkeypatch):
    # "redacted" is itself a secret value here, and it occurs in every placeholder.
    use_environment(monkeypatch, {"A": "abcdefgh12345678", "NOTE": "redacted"})
    secrets = redact.secret_values()

    assert redact.redact("x abcdefgh12345678 redacted", secrets) == (
        "x [redacted:A] [redacted:NOTE]"
    )


def test_two_names_sharing_a_value_are_named_by_the_alphabetically_first(monkeypatch):
    shared = "shared-made-up-value"
    use_environment(
        monkeypatch,
        {"ZETA_TOKEN": shared, "MIDDLE_KEY": shared},
        files=[("ALPHA_SECRET", shared), ("OMEGA_KEY", shared)],
    )

    assert redact.secret_values() == {shared: "ALPHA_SECRET"}


def test_find_secret_names_the_variable_never_the_value():
    secrets = {
        "abcdefgh12345678": "A",
        "abcdefgh": "B",
        "other-value-13": "C",
    }
    swapped = dict(reversed(list(secrets.items())))

    assert redact.find_secret("nothing to see", secrets) is None
    assert redact.find_secret("", {}) is None
    for ordered in (secrets, swapped):
        assert redact.find_secret("see abcdefgh here", ordered) == "B"
        assert redact.find_secret("see abcdefgh12345678 here", ordered) == "A"
        # Both occur and the shorter one comes first in the text: longest wins.
        assert redact.find_secret("abcdefgh then other-value-13", ordered) == "C"
    name = redact.find_secret("see abcdefgh12345678 here", secrets)
    assert name is not None
    assert "abcdefgh" not in name


def test_env_file_values_count_when_os_environ_lacks_them(monkeypatch):
    code = "recover-4471-ZxQm"
    use_environment(monkeypatch, {}, files=[("RECOVERY_TWILIO_CODE", code)])
    assert redact.secret_values() == {code: "RECOVERY_TWILIO_CODE"}

    # Both checkouts' files and the environment count, even when they disagree on
    # one name: neither value may be left because the other one won.
    use_environment(
        monkeypatch,
        {"REDIS_URL": "redis://environment.example.test"},
        files=[
            ("REDIS_URL", "redis://main-checkout.example.test"),
            ("REDIS_URL", "redis://this-checkout.example.test"),
        ],
    )
    assert redact.secret_values() == {
        "redis://environment.example.test": "REDIS_URL",
        "redis://main-checkout.example.test": "REDIS_URL",
        "redis://this-checkout.example.test": "REDIS_URL",
    }


def test_secret_values_fails_closed_when_the_env_files_cannot_be_read(monkeypatch):
    use_environment(monkeypatch, {"REDIS_URL": "redis://environment.example.test"})

    def unreadable() -> list[tuple[str, str]]:
        raise PermissionError("the env file is locked")

    monkeypatch.setattr("research_ledger.envfiles.read_env_files", unreadable)

    # No partial answer: a record written without every secret known could leak one.
    with pytest.raises(PermissionError):
        redact.secret_values()


def test_redaction_prints_nothing(monkeypatch, capsys):
    use_environment(monkeypatch, {"REDIS_URL": "redis://environment.example.test"})

    secrets = redact.secret_values()
    redact.redact({"url": "redis://environment.example.test"}, secrets)
    redact.find_secret("redis://environment.example.test", secrets)

    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err == ""


def test_secret_in_attachment_is_a_ledger_error():
    assert issubclass(redact.SecretInAttachment, LedgerError)
