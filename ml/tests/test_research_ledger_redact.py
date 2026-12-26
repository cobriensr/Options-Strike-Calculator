"""Redaction: every secret value of the environment and the env files is kept out
of the ledger's records and attachments.

Each test builds its own environment and env-file pairs, so none reads the real
`os.environ` or the real `.env.local`. Every value is made up.
"""

from __future__ import annotations

import ipaddress
import itertools
import os
import types
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import unquote

import pytest

from research_ledger import constants, redact
from research_ledger.store import LedgerError, LedgerUnavailable

# The owner-approved names (plan, Task 3), plus `APP_URL` and `SENTRY_ORG`, which
# the owner ruled public in the owner read of 2026-12-23. A test pins the module's
# sets to these, so adding a name is a change to two files, in front of the reviewer.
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
    MPLBACKEND POLARS_MAX_THREADS APP_URL SENTRY_ORG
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


def assert_no_fragment(output: str, *secrets: str) -> None:
    """No run of eight characters of any secret survives in `output`."""
    for secret in secrets:
        for index in range(len(secret) - 7):
            assert secret[index : index + 8] not in output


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

    assert secrets == {
        redis: "REDIS_URL",
        "cache.example.test": "REDIS_URL",  # a URL's host is secret too
        kv: "KV_URL",
        code: "RECOVERY_TWILIO_CODE",
    }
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


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("APP_URL", "https://app.demo-host.example.test"),
        ("SENTRY_ORG", "demo-research-org"),
    ],
)
def test_a_name_the_owner_ruled_public_is_left_wherever_it_is_set(
    monkeypatch, name, value
):
    # Owner read, 2026-12-23: APP_URL holds the app's public URL and SENTRY_ORG the
    # Sentry organisation slug, so a value held only by either is no secret.
    use_environment(monkeypatch, {name: value})
    assert redact.secret_values() == {}

    use_environment(monkeypatch, files=[(name, value)])
    assert redact.secret_values() == {}

    # An env-file name in lower case counts as its upper-case self.
    use_environment(monkeypatch, files=[(name.lower(), value)])
    assert redact.secret_values() == {}

    # The control: the same value under a name that is not allowed is secret. Without
    # it, the checks above would pass for any name, however the rule read.
    use_environment(monkeypatch, {f"DEMO_{name}": value})
    assert redact.secret_values()[value] == f"DEMO_{name}"


RUN_ID = "20261224T031500123Z-1a2b3c4d"


def test_the_run_id_the_nightly_hands_a_child_run_is_no_secret(monkeypatch):
    """The child writes the run id back as its summary's `parent_id`, so a value that read as
    secret would blank it."""
    name = constants.PARENT_RUN_ENV
    token = "demo-token-9f3b2c71"
    use_environment(monkeypatch, {name: RUN_ID, "DEMO_API_TOKEN": token})
    assert redact.secret_values() == {token: "DEMO_API_TOKEN"}
    assert redact.environ_secret_values({name: RUN_ID}) == {}

    use_environment(monkeypatch, {"DEMO_API_TOKEN": token}, files=[(name, RUN_ID)])
    assert redact.secret_values() == {token: "DEMO_API_TOKEN"}

    # The control: the same value under another name is secret, so the checks above do not
    # pass for any value.
    use_environment(monkeypatch, {f"DEMO_{name}": RUN_ID})
    assert redact.secret_values() == {RUN_ID: f"DEMO_{name}"}


@pytest.mark.parametrize(
    "value",
    [
        pytest.param("demo-token-9f3b2c71", id="a token"),
        pytest.param(RUN_ID + "-x", id="a run id with a tail"),
        pytest.param(" " + RUN_ID, id="a run id with a space before it"),
        pytest.param(RUN_ID + "\n", id="a run id and a newline"),
    ],
)
def test_a_value_under_the_parent_run_name_that_is_no_run_id_is_secret(
    monkeypatch, value
):
    """The exemption is for a run id, not for the name: a real secret set under it is redacted."""
    name = constants.PARENT_RUN_ENV
    use_environment(monkeypatch, {name: value})
    assert redact.secret_values() == {value: name}
    assert redact.environ_secret_values({name: value}) == {value: name}

    use_environment(monkeypatch, files=[(name, value)])
    assert redact.secret_values() == {value: name}


def test_a_value_the_parent_run_name_holds_stays_secret_for_another_name(monkeypatch):
    """A secret under the exempt name does not exempt the variable that holds the same value."""
    value = "demo-token-9f3b2c71"
    environment = {constants.PARENT_RUN_ENV: value, "OTHER_VAR": value}
    use_environment(monkeypatch, environment)
    assert redact.secret_values() == {value: "OTHER_VAR"}
    assert redact.environ_secret_values(environment) == {value: "OTHER_VAR"}


def test_the_summary_path_variable_is_not_exempt(monkeypatch):
    """The summary body never holds the file's path, so nothing needs the variable left
    alone: the path is a secret like any other value, and any other name holding it is too."""
    value = "made-up-folder/not-yet-there/ledger-child.json"
    name = constants.CHILD_SUMMARY_ENV
    use_environment(monkeypatch, {name: value})
    assert redact.secret_values() == {value: name}

    environment = {name: value, "OTHER_VAR": value}
    assert redact.environ_secret_values(environment) == {value: "OTHER_VAR"}


def test_a_public_app_value_stays_in_a_record_beside_a_redacted_secret(monkeypatch):
    app_url = "https://app.demo-host.example.test"
    org = "demo-research-org"
    token = "demo-token-9f3b2c71"
    use_environment(
        monkeypatch, {"APP_URL": app_url, "SENTRY_ORG": org, "DEMO_API_TOKEN": token}
    )

    secrets = redact.secret_values()

    assert secrets == {token: "DEMO_API_TOKEN"}
    record = {"links": [f"{app_url}/report", org], "note": f"auth {token}"}
    assert redact.redact(record, secrets) == {
        "links": [f"{app_url}/report", org],
        "note": "auth [redacted:DEMO_API_TOKEN]",
    }
    assert redact.find_secret(f"{app_url} {org}", secrets) is None


def test_the_other_names_the_owner_weighed_stay_secret(monkeypatch):
    # The owner read of 2026-12-23 left these two secret: a database user name and
    # the sidecar's address.
    pguser = "demo-db-user-ab12"
    sidecar = "https://sidecar.demo-host.example.test"
    use_environment(monkeypatch, {"PGUSER": pguser, "SIDECAR_URL": sidecar})

    assert redact.secret_values() == {
        pguser: "PGUSER",
        sidecar: "SIDECAR_URL",
        "sidecar.demo-host.example.test": "SIDECAR_URL",  # its host goes with it
    }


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


def test_a_relative_path_is_left_only_from_a_folder_where_it_exists(
    monkeypatch, tmp_path: Path
):
    # `os.path.exists` resolves a relative value against the current folder, so
    # the same variable is left from one folder and replaced from another.
    (tmp_path / "reports").mkdir()
    (tmp_path / "reports" / "study-output.json").write_text("{}")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    relative = "reports/study-output.json"
    use_environment(monkeypatch, {"REPORT_FILE": relative})

    monkeypatch.chdir(tmp_path)
    assert redact.secret_values() == {}

    monkeypatch.chdir(elsewhere)
    assert redact.secret_values() == {relative: "REPORT_FILE"}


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


def test_secrets_that_overlap_leave_no_fragment():
    a = "abcdefgh12345678"
    # Probe 1: B ends where A begins, inside the text's first run.
    b = "zzabcdefgh"
    # Probe 2: B begins inside A and runs past its end.
    c = "12345678-tail-end"

    for secrets in ({a: "A", b: "B"}, {b: "B", a: "A"}):
        output = redact.redact("zzabcdefgh12345678", secrets)
        assert output == "[redacted:B][redacted:A]"
        assert_no_fragment(output, a, b)
        framed = redact.redact("pre zzabcdefgh12345678 post", secrets)
        assert framed == "pre [redacted:B][redacted:A] post"
    for secrets in ({a: "A", c: "C"}, {c: "C", a: "A"}):
        output = redact.redact("abcdefgh12345678-tail-end", secrets)
        assert output == "[redacted:A][redacted:C]"
        assert_no_fragment(output, a, c)


def test_every_overlap_of_two_secrets_gives_two_placeholders():
    base = "0123456789abcdefghijklmnopqrstuv"  # 32 distinct characters
    first = base[:16]
    # Offset 16 is the adjacent case: the second starts where the first ends.
    for offset in range(1, 17):
        second = base[offset : offset + 16]
        text = base[: offset + 16]
        for secrets in ({first: "A", second: "B"}, {second: "B", first: "A"}):
            output = redact.redact(text, secrets)
            assert output == "[redacted:A][redacted:B]", offset
            assert_no_fragment(output, first, second)


def test_a_chain_of_overlaps_gives_one_placeholder_each_and_none_for_one_inside():
    base = "0123456789abcdefghijklmnopqrstuvwxyzABCDEF"
    a, b, c = base[0:16], base[8:24], base[20:36]
    inside_b = base[10:18]  # starts inside A's run and ends inside B's
    secrets = {a: "A", b: "B", c: "C", inside_b: "D"}

    output = redact.redact(f"x {base[:36]} y", secrets)

    assert output == "x [redacted:A][redacted:B][redacted:C] y"
    assert_no_fragment(output, a, b, c)


def test_a_secret_inside_a_longer_one_adds_no_placeholder():
    base = "0123456789abcdefghijklmnopqrstuvwxyz"
    longer = base[:20]
    head = base[:8]  # starts where `longer` starts
    middle = base[4:12]  # wholly inside
    tail = base[12:20]  # ends where `longer` ends
    secrets = {longer: "A", head: "H", middle: "M", tail: "T"}

    # Alone, a shorter one still gets its own placeholder.
    text = f"x {longer} y {tail} z"
    assert redact.redact(text, secrets) == "x [redacted:A] y [redacted:T] z"


def test_a_secret_is_matched_literally_and_its_replacement_is_not_expanded():
    # Regex characters, then the backslash forms that `re.sub` would expand.
    value = "ab+(cd)*[e]?.f$^1"
    backslashed = "pw\\1-\\g<0>-end"
    secrets = {value: "S", backslashed: "T"}

    assert redact.redact(f"x{value}y {backslashed}", secrets) == (
        "x[redacted:S]y [redacted:T]"
    )
    assert redact.redact("abbbcd) and abcdef", secrets) == "abbbcd) and abcdef"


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
        "environment.example.test": "REDIS_URL",
        "main-checkout.example.test": "REDIS_URL",
        "this-checkout.example.test": "REDIS_URL",
    }


def test_two_keys_that_redact_to_the_same_text_raise_naming_the_variable(monkeypatch):
    main = "redis://main-checkout.example.test"
    this = "redis://this-checkout.example.test"
    # The two checkouts' files disagree on one name: two values, one variable.
    use_environment(monkeypatch, {}, files=[("REDIS_URL", main), ("REDIS_URL", this)])
    secrets = redact.secret_values()
    assert secrets == {
        main: "REDIS_URL",
        this: "REDIS_URL",
        "main-checkout.example.test": "REDIS_URL",
        "this-checkout.example.test": "REDIS_URL",
    }

    with pytest.raises(LedgerError) as raised:
        redact.redact({"keep": 1, "nested": [{main: 1, this: 2}]}, secrets)

    message = str(raised.value)
    assert "REDIS_URL" in message
    assert main not in message
    assert this not in message
    # A key that is already the placeholder's text collides with the redacted one,
    # whichever of the two comes first.
    with pytest.raises(LedgerError, match="REDIS_URL"):
        redact.redact({"[redacted:REDIS_URL]": 1, main: 2}, secrets)
    with pytest.raises(LedgerError, match="REDIS_URL"):
        redact.redact({main: 1, "[redacted:REDIS_URL]": 2}, secrets)
    # Every variable involved is named, sorted.
    both = {"abcdefgh12345678": "A", "zyxwvuts87654321": "B"}
    with pytest.raises(LedgerError, match="involved: A, B$"):
        redact.redact(
            {"abcdefgh12345678zyxwvuts87654321": 1, "[redacted:A][redacted:B]": 2},
            both,
        )
    # The same secret in keys that differ elsewhere is no collision.
    assert redact.redact({f"a-{main}": 1, f"b-{main}": 2}, secrets) == {
        "a-[redacted:REDIS_URL]": 1,
        "b-[redacted:REDIS_URL]": 2,
    }


def test_values_that_are_not_json_types_are_returned_untouched():
    secret = "redis://environment.example.test"
    secrets = {secret: "REDIS_URL"}
    untouched = [
        Path(secret),
        {secret},
        secret.encode(),
        types.MappingProxyType({"url": secret}),
        datetime(2026, 12, 22, tzinfo=UTC),
    ]

    # The same object comes back, secret and all: the caller converts first.
    for item in untouched:
        assert redact.redact(item, secrets) is item
    assert redact.redact([*untouched, secret], secrets)[-1] == "[redacted:REDIS_URL]"
    assert redact.redact({("a", "b"): secret}, secrets) == {
        ("a", "b"): "[redacted:REDIS_URL]"
    }


def test_with_no_secrets_a_value_comes_back_equal_and_converted():
    record = {"argv": ("run.py", "--flag"), "count": 3, "name": "plain text"}

    assert redact.redact(record, {}) == {
        "argv": ["run.py", "--flag"],
        "count": 3,
        "name": "plain text",
    }
    assert redact.redact("plain text", {}) == "plain text"


def test_secret_values_fails_closed_when_the_env_files_cannot_be_read(monkeypatch):
    use_environment(monkeypatch, {"REDIS_URL": "redis://environment.example.test"})

    def unreadable() -> list[tuple[str, str]]:
        raise PermissionError("the env file is locked")

    monkeypatch.setattr("research_ledger.envfiles.read_env_files", unreadable)

    # No partial answer: a record written without every secret known could leak one.
    with pytest.raises(PermissionError):
        redact.secret_values()


@pytest.mark.real_ledger_store
def test_secret_values_raises_when_a_worktrees_main_checkout_cannot_be_found(
    monkeypatch, tmp_path
):
    # The real env-file reader, in a folder marked as a linked worktree: its main
    # checkout holds the env files, git cannot say where that is, and a partial
    # answer would drop most secret values without a word.
    (tmp_path / ".git").write_text("gitdir: nowhere\n", encoding="utf-8")
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(
        os, "environ", {"REDIS_URL": "redis://environment.example.test"}
    )

    def no_git(*args, **kwargs):
        raise FileNotFoundError("git")

    monkeypatch.setattr("research_ledger.envfiles.subprocess.run", no_git)

    with pytest.raises(LedgerUnavailable, match="main checkout"):
        redact.secret_values()


@pytest.mark.real_ledger_store
def test_secret_values_holds_both_forms_of_an_escaped_file_value(monkeypatch, tmp_path):
    # `vercel env pull` writes a real newline as a backslash and `n` inside double
    # quotes; a loader that decodes it holds the other form. Both must be known.
    (tmp_path / ".env.local").write_text(
        'SIGNING_PEM="line-one-aaaa\\nline-two-bbbb"\n'
        'QUOTED_NOTE="quote\\"inside-cccc"\n'
        "PLAIN_VALUE=no-escapes-dddd\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(os, "environ", {})

    secrets = redact.secret_values()

    assert secrets == {
        "line-one-aaaa\\nline-two-bbbb": "SIGNING_PEM",
        "line-one-aaaa\nline-two-bbbb": "SIGNING_PEM",
        'quote\\"inside-cccc': "QUOTED_NOTE",
        'quote"inside-cccc': "QUOTED_NOTE",
        "no-escapes-dddd": "PLAIN_VALUE",
    }
    # Text with either form is redacted, so a decoded copy does not leak.
    text = (
        "as written line-one-aaaa\\nline-two-bbbb, decoded line-one-aaaa\nline-two-bbbb"
    )
    assert redact.redact(text, secrets) == (
        "as written [redacted:SIGNING_PEM], decoded [redacted:SIGNING_PEM]"
    )


@pytest.mark.real_ledger_store
def test_secret_values_holds_a_value_under_any_key_dotenv_reads(monkeypatch, tmp_path):
    # A key like these is read by python-dotenv, so a study that loads its
    # secrets with it holds the value; a reader that skipped the line would
    # leave the value out of redaction.
    (tmp_path / ".env.local").write_text(
        "DB.PASSWORD=dotted-secret-aaaa\n"
        "'SERVICE TOKEN'=quoted-key-secret-bbbb\n"
        "export\tTAB_SECRET=after-a-tab-secret-cccc\n"
        "9LEADING_KEY=digit-key-secret-dddd\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(os, "environ", {})

    secrets = redact.secret_values()

    assert secrets == {
        "dotted-secret-aaaa": "DB.PASSWORD",
        "quoted-key-secret-bbbb": "SERVICE TOKEN",
        "after-a-tab-secret-cccc": "TAB_SECRET",
        "digit-key-secret-dddd": "9LEADING_KEY",
    }
    # `FOO.BAR` and a quoted key with single spaces are shown as they are: the
    # owner needs the name to decide whether to allow it.
    assert redact.redact("a dotted-secret-aaaa b quoted-key-secret-bbbb", secrets) == (
        "a [redacted:DB.PASSWORD] b [redacted:SERVICE TOKEN]"
    )


@pytest.mark.real_ledger_store
def test_secret_values_raises_for_a_value_python_dotenv_would_interpolate(
    monkeypatch, tmp_path
):
    # `${NOPE_UNSET:-...}` and `${zz}` are filled in by python-dotenv, so the value
    # a study holds is not the text in the file, and redaction could not know it.
    (tmp_path / ".env.local").write_text(
        'FINE_ONE="fine-secret-aaaa"\nD="${NOPE_UNSET:-fallback-secret-bbbb}"\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(os, "environ", {})

    with pytest.raises(LedgerUnavailable, match=r"line 2 of \.env\.local") as raised:
        redact.secret_values()

    assert "fallback-secret-bbbb" not in str(raised.value)
    assert "NOPE_UNSET" not in str(raised.value)


@pytest.mark.real_ledger_store
def test_a_name_that_is_not_plain_text_is_shown_as_unnamed(monkeypatch, tmp_path):
    # A pasted `https://user:pw@host/?token=...` line has the key
    # `https://user:pw@host/?token`; a placeholder is written to permanent records.
    (tmp_path / ".env.local").write_text(
        "https://user:pw@host.example/?token=abcdefgh1234\nFOO.BAR=dotted-value-9999\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(os, "environ", {})

    secrets = redact.secret_values()
    text = "a abcdefgh1234 b dotted-value-9999"

    assert redact.redact(text, secrets) == "a [redacted:UNNAMED] b [redacted:FOO.BAR]"
    assert redact.find_secret("x abcdefgh1234", secrets) == "UNNAMED"
    assert redact.find_secret("x dotted-value-9999", secrets) == "FOO.BAR"


@pytest.mark.parametrize(
    "name, shown",
    [
        ("REDIS_URL", "REDIS_URL"),
        ("FOO.BAR", "FOO.BAR"),
        ("foo-bar_9", "foo-bar_9"),
        ("_PRIVATE", "_PRIVATE"),
        # Word runs separated by single spaces are shown: the owner needs the name.
        ("JETBRAINS RIDER", "JETBRAINS RIDER"),
        ("SERVICE TOKEN", "SERVICE TOKEN"),
        ("A B C", "A B C"),
        ("A 1", "A 1"),
        ("A -b.c_9", "A -b.c_9"),
        # Anything else is not: a leading digit, other characters, odd spacing.
        ("https://user:pw@host/?token", "UNNAMED"),
        ("9LEADING", "UNNAMED"),
        ("9 LEADING", "UNNAMED"),
        ("", "UNNAMED"),
        ("A]B", "UNNAMED"),
        ("A\nB", "UNNAMED"),
        ("PROGRAMFILES(X86)", "UNNAMED"),
        ('"DQ"', "UNNAMED"),
        ("A  B", "UNNAMED"),
        (" A", "UNNAMED"),
        ("A ", "UNNAMED"),
        ("A B ", "UNNAMED"),
        ("A\tB", "UNNAMED"),
        (" ", "UNNAMED"),
        ("A:B", "UNNAMED"),
        ("A B:C", "UNNAMED"),
        ("A@B", "UNNAMED"),
        ("A B@C", "UNNAMED"),
        ("A/B", "UNNAMED"),
        ("A B/C", "UNNAMED"),
        ("A?B", "UNNAMED"),
        ("A B?C", "UNNAMED"),
        ("user:pw@host", "UNNAMED"),
    ],
)
def test_a_name_is_shown_only_when_it_looks_like_a_variable_name(name, shown):
    secrets = {"abcdefgh12345678": name}

    assert redact.redact("x abcdefgh12345678 y", secrets) == f"x [redacted:{shown}] y"
    assert redact.find_secret("x abcdefgh12345678 y", secrets) == shown


def test_the_collision_error_shows_a_name_only_when_it_looks_like_one():
    secrets = {
        "abcdefgh12345678": "https://user:pw@host/?token",
        "zyxwvuts87654321": "B",
    }

    with pytest.raises(LedgerError) as raised:
        redact.redact(
            {
                "abcdefgh12345678zyxwvuts87654321": 1,
                "[redacted:UNNAMED][redacted:B]": 2,
            },
            secrets,
        )

    assert str(raised.value).endswith("involved: B, UNNAMED")
    assert "user:pw" not in str(raised.value)


@pytest.mark.real_ledger_store
def test_secret_values_raises_for_a_line_no_reader_can_parse(monkeypatch, tmp_path):
    (tmp_path / ".env.local").write_text(
        "FINE=fine-value\nzqxj some words\n", encoding="utf-8"
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(os, "environ", {})

    with pytest.raises(LedgerUnavailable, match=r"\.env\.local") as raised:
        redact.secret_values()

    assert "line 2" in str(raised.value)
    assert "zqxj" not in str(raised.value)


@pytest.mark.real_ledger_store
def test_secret_values_raises_for_an_env_file_value_that_does_not_close(
    monkeypatch, tmp_path
):
    (tmp_path / ".env.local").write_text(
        'SIGNING_PEM="line-one-aaaa\n', encoding="utf-8"
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)
    monkeypatch.setattr(os, "environ", {})

    with pytest.raises(LedgerUnavailable, match=r"line 1 of \.env\.local") as raised:
        redact.secret_values()

    # The key is pasted text in the general case: place only, no variable name.
    assert "SIGNING_PEM" not in str(raised.value)
    assert "line-one-aaaa" not in str(raised.value)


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


# ── the host of a URL-shaped secret (owner decision D4, 2026-12-25) ─────────

DB_HOST = "ep-demo-darkness-123.us-east-2.aws.example.test"
DB_URL = f"postgresql://owner:made-up-pw-7q2@{DB_HOST}:5432/db?sslmode=require"


def test_the_host_of_a_url_secret_is_redacted_beside_the_url(monkeypatch):
    use_environment(monkeypatch, {"DATABASE_URL": DB_URL})

    secrets = redact.secret_values()

    assert secrets == {DB_URL: "DATABASE_URL", DB_HOST: "DATABASE_URL"}
    # What a driver prints when it cannot connect names the host, not the URL.
    error = f'could not translate host name "{DB_HOST}" to address'
    assert (
        redact.redact(error, secrets)
        == 'could not translate host name "[redacted:DATABASE_URL]" to address'
    )
    assert redact.find_secret(f"host={DB_HOST} port=5432", secrets) == "DATABASE_URL"
    assert "owner" not in secrets  # the user and password are not split off


def test_a_hosts_other_case_is_redacted_too(monkeypatch):
    shouty = DB_HOST.upper()
    use_environment(
        monkeypatch, {"DATABASE_URL": f"postgresql://owner:made-up-pw-7q2@{shouty}/db"}
    )

    secrets = redact.secret_values()

    assert secrets[shouty] == secrets[DB_HOST] == "DATABASE_URL"


def test_a_password_with_an_at_sign_does_not_move_the_host(monkeypatch):
    url = f"postgresql://owner:made-up@pw-7q2@{DB_HOST}/db"
    use_environment(monkeypatch, {"DATABASE_URL": url})

    # The host both drivers read is `pw-7q2@host`: held whole, beside the host itself.
    assert redact.secret_values() == {
        url: "DATABASE_URL",
        f"pw-7q2@{DB_HOST}": "DATABASE_URL",
        DB_HOST: "DATABASE_URL",
    }


HOST_A = "h1.example.test"
HOST_B = "h2.example.test"
IPV6 = "[2001:db8::1]"
# Neither libpq nor SQLAlchemy ends a host at a `#`: it is part of the name they read.
HASH_HOST = "db#x.example.test"

# (url, the host libpq reads from it, the hosts of that which count: a name with a dot,
# no IP address, 8 characters or more). libpq's reading is what
# `psycopg2.extensions.parse_dsn` returns (the oracle test below); a password that
# holds an `@` leaves the host counted inside libpq's (`pw-7q2@host`).
LIBPQ_URLS = [
    pytest.param(
        f"postgresql://owner:made-up?pw-7q2@{DB_HOST}/db",
        DB_HOST,
        [DB_HOST],
        id="? in the password",
    ),
    pytest.param(
        f"postgresql://owner:made-up#pw-7q2@{DB_HOST}/db",
        DB_HOST,
        [DB_HOST],
        id="# in the password",
    ),
    pytest.param(
        f"postgresql://owner:made-up?pw#7q2@{DB_HOST}/db",
        DB_HOST,
        [DB_HOST],
        id="? and # in the password",
    ),
    pytest.param(
        f"postgresql://owner:made-up/pw-7q2@{DB_HOST}/db",
        "owner",
        [],
        id="/ in the password (libpq ends the host at it)",
    ),
    pytest.param(
        f"postgresql://owner:made-up@pw-7q2@{DB_HOST}/db",
        f"pw-7q2@{DB_HOST}",
        [DB_HOST],
        id="@ in the password",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{HOST_A}:5432,{HOST_B}:5433/db",
        f"{HOST_A},{HOST_B}",
        [HOST_A, HOST_B],
        id="two hosts with ports",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{HOST_A},{HOST_B}/db",
        f"{HOST_A},{HOST_B}",
        [HOST_A, HOST_B],
        id="two hosts without ports",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@10.20.30.40:5432,{HOST_B}/db",
        f"10.20.30.40,{HOST_B}",
        [HOST_B],
        id="an IPv4 address and a name",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{IPV6}:5432/db",
        "2001:db8::1",
        [],
        id="an IPv6 literal with a port",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{IPV6}:5432,{HOST_B}/db",
        f"2001:db8::1,{HOST_B}",
        [HOST_B],
        id="an IPv6 literal and a name",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{DB_HOST}:5432/db",
        DB_HOST,
        [DB_HOST],
        id="a port",
    ),
    pytest.param(
        f"postgresql://{DB_HOST}:5432/db",
        DB_HOST,
        [DB_HOST],
        id="no user",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{DB_HOST}?sslmode=require",
        DB_HOST,
        [DB_HOST],
        id="a query and no path",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{DB_HOST}#frag",
        f"{DB_HOST}#frag",
        [f"{DB_HOST}#frag"],
        id="a fragment and no path",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{HASH_HOST}/db",
        HASH_HOST,
        [HASH_HOST],
        id="# in the host",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{HASH_HOST}:5432/db",
        HASH_HOST,
        [HASH_HOST],
        id="# in the host, with a port",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{HASH_HOST}?sslmode=require",
        HASH_HOST,
        [HASH_HOST],
        id="# in the host, a query and no path",
    ),
    pytest.param(
        f"postgresql://{HASH_HOST}/db",
        HASH_HOST,
        [HASH_HOST],
        id="# in the host, no user",
    ),
    pytest.param(
        f"postgresql://owner:made-up#pw-7q2@{HASH_HOST}/db",
        HASH_HOST,
        [HASH_HOST],
        id="# in the password and in the host",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{HOST_A}#x,{HOST_B}/db",
        f"{HOST_A}#x,{HOST_B}",
        [f"{HOST_A}#x", HOST_B],
        id="# in the first of two hosts",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{DB_HOST}/db?host=other#x.example.test",
        "other#x.example.test",
        ["other#x.example.test"],
        id="# in the host of the query",
    ),
]


def hosts_of(url):
    """The host names a URL-shaped secret adds to the secrets, sorted."""
    secrets = redact.environ_secret_values({"DATABASE_URL": url})
    return sorted(value for value in secrets if value != url)


@pytest.mark.parametrize(("url", "libpq_host", "counted"), LIBPQ_URLS)
def test_every_host_libpq_reads_from_a_url_secret_is_redacted(url, libpq_host, counted):
    # The set also holds what other readers find (below), so it may hold more.
    assert set(counted) <= set(hosts_of(url))


@pytest.mark.parametrize(("url", "libpq_host", "counted"), LIBPQ_URLS)
def test_libpq_reads_the_hosts_the_table_says(url, libpq_host, counted):
    # The oracle: libpq itself, through psycopg2. It is in ml/requirements.txt and
    # nightly's, so a missing one skips the test and nothing else.
    parse_dsn = pytest.importorskip("psycopg2.extensions").parse_dsn

    assert parse_dsn(url)["host"] == libpq_host
    assert all(host in libpq_host for host in counted)


# The same for SQLAlchemy, which `make_engine` builds the database engine with: it
# ends the user information at the first `@` wherever it falls, so a password may hold
# a `/`, `?` or `#`, and it reads the host from what follows. (url, the host
# `sqlalchemy.engine.make_url` reads, the hosts of that which count.)
SQLALCHEMY_URLS = [
    pytest.param(
        f"postgresql://owner:made-up/pw-7q2@{DB_HOST}/db",
        DB_HOST,
        [DB_HOST],
        id="/ in the password",
    ),
    pytest.param(
        f"postgresql://owner:made-up/pw?7q2@{DB_HOST}/db",
        DB_HOST,
        [DB_HOST],
        id="/ and ? in the password",
    ),
    pytest.param(
        f"postgresql://owner:made-up/pw#7q2@{DB_HOST}/db",
        DB_HOST,
        [DB_HOST],
        id="/ and # in the password",
    ),
    pytest.param(
        f"postgresql://owner:made-up@pw-7q2@{DB_HOST}/db",
        f"pw-7q2@{DB_HOST}",
        [DB_HOST],
        id="@ in the password",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{HASH_HOST}/db",
        HASH_HOST,
        [HASH_HOST],
        id="# in the host",
    ),
    pytest.param(
        f"postgresql://owner:made-up/pw-7q2@{HASH_HOST}/db",
        HASH_HOST,
        [HASH_HOST],
        id="/ in the password and # in the host",
    ),
    pytest.param(
        f"postgresql://owner:made-up#pw-7q2@{HASH_HOST}/db",
        HASH_HOST,
        [HASH_HOST],
        id="# in the password and in the host",
    ),
]


@pytest.mark.parametrize(("url", "sqlalchemy_host", "counted"), SQLALCHEMY_URLS)
def test_every_host_sqlalchemy_reads_from_a_url_secret_is_redacted(
    url, sqlalchemy_host, counted
):
    assert set(counted) <= set(hosts_of(url))


@pytest.mark.parametrize(("url", "sqlalchemy_host", "counted"), SQLALCHEMY_URLS)
def test_sqlalchemy_reads_the_hosts_the_table_says(url, sqlalchemy_host, counted):
    make_url = pytest.importorskip("sqlalchemy.engine").make_url

    assert make_url(url).host == sqlalchemy_host
    assert all(host in sqlalchemy_host for host in counted)


def test_a_host_in_the_query_is_redacted_beside_the_one_before_it():
    # libpq connects to the `host=` of the query, not the one before it, and
    # SQLAlchemy hands the value to the driver.
    url = f"postgresql://owner:made-up-pw@{DB_HOST}/db?host={HOST_A},{HOST_B}"

    assert hosts_of(url) == sorted([DB_HOST, HOST_A, HOST_B])


def test_a_host_with_a_hash_is_redacted_whole_from_an_error(monkeypatch):
    # Both drivers read `db#x.example.test` as the host (the two tables above), so
    # an error names it whole; the part before the `#` alone is too short to count.
    use_environment(
        monkeypatch,
        {"DATABASE_URL": f"postgresql://owner:made-up-pw@{HASH_HOST}/db"},
    )

    error = f'could not translate host name "{HASH_HOST}" to address'

    assert (
        redact.redact(error, redact.secret_values())
        == 'could not translate host name "[redacted:DATABASE_URL]" to address'
    )


def test_a_host_before_a_hash_is_held_cut_there_and_whole():
    # `urlsplit` ends the authority at the `#`; the drivers read it on. Redaction is by
    # substring, so a name held both ways covers whichever one an error prints.
    url = f"postgresql://owner:made-up-pw@{DB_HOST}#frag"

    assert hosts_of(url) == sorted([DB_HOST, f"{DB_HOST}#frag"])


def test_the_query_host_is_the_one_libpq_reads():
    parse_dsn = pytest.importorskip("psycopg2.extensions").parse_dsn
    url = f"postgresql://owner:made-up-pw@{DB_HOST}/db?host={HOST_A},{HOST_B}"

    assert parse_dsn(url)["host"] == f"{HOST_A},{HOST_B}"


def test_a_percent_encoded_host_is_redacted_in_both_spellings():
    # libpq decodes the host before it resolves it; SQLAlchemy passes it on as it
    # is, so a driver error may name either spelling.
    encoded = DB_HOST.replace(".", "%2E")
    url = f"postgresql://owner:made-up-pw@{encoded}/db"

    # `_secrets_of` adds each spelling in lower case too; `%2e` is the same escape.
    assert hosts_of(url) == sorted([DB_HOST, encoded, encoded.lower()])


def test_the_two_spellings_of_a_percent_encoded_host_are_the_ones_the_readers_use():
    parse_dsn = pytest.importorskip("psycopg2.extensions").parse_dsn
    make_url = pytest.importorskip("sqlalchemy.engine").make_url
    encoded = DB_HOST.replace(".", "%2E")
    url = f"postgresql://owner:made-up-pw@{encoded}/db"

    assert parse_dsn(url)["host"] == DB_HOST
    assert make_url(url).host == encoded


def test_the_host_before_a_query_that_holds_an_at_sign_is_still_redacted():
    # `urllib.parse.urlsplit` reads this host from the authority, which ends at the
    # `?`; SQLAlchemy reads the name after the `@`. The set holds both.
    url = "https://api.example.test?email=a@b.example.test"

    assert hosts_of(url) == ["api.example.test", "b.example.test"]


def test_an_at_sign_in_the_query_does_not_hide_the_host_before_it():
    url = f"postgresql://owner:made-up-pw@{DB_HOST}?application_name=ops@team.example.test"

    assert DB_HOST in hosts_of(url)


@pytest.mark.parametrize(
    "password",
    [
        pytest.param("made-up?pw-7q2", id="? in the password: libpq's host"),
        pytest.param("made-up/pw-7q2", id="/ in the password: SQLAlchemy's host"),
    ],
)
def test_the_host_of_either_reading_is_redacted_from_an_error(monkeypatch, password):
    # Round 2 ruled out the first: libpq connects with that URL, and its error text
    # names the host. The second URL reaches the driver through `make_engine`, where
    # SQLAlchemy reads the host libpq would not.
    use_environment(
        monkeypatch,
        {"DATABASE_URL": f"postgresql://owner:{password}@{DB_HOST}/db"},
    )

    error = f'connection to server at "{DB_HOST}", port 5432 failed: timeout expired'

    assert (
        redact.redact(error, redact.secret_values())
        == 'connection to server at "[redacted:DATABASE_URL]", port 5432 failed: '
        "timeout expired"
    )


@pytest.mark.parametrize(
    "host",
    [
        pytest.param("10.20.30.40", id="an IPv4 address"),
        pytest.param(DB_HOST, id="a name"),
    ],
)
def test_the_whole_host_a_driver_reads_after_an_at_sign_is_redacted(monkeypatch, host):
    # A password with an `@` ends at the first one for both drivers, so they read
    # `pw-7q2@host`; an error text names that, and no part of it may be left. The dot
    # and no-IP filters do not apply: it is part of a secret.
    use_environment(
        monkeypatch,
        {"DATABASE_URL": f"postgresql://owner:made-up@pw-7q2@{host}/db"},
    )

    error = f'could not translate host name "pw-7q2@{host}" to address'

    shown = redact.redact(error, redact.secret_values())

    assert shown == 'could not translate host name "[redacted:DATABASE_URL]" to address'
    assert "pw-7q2" not in shown


def test_the_user_information_of_the_authority_is_not_taken_for_a_host(monkeypatch):
    # `ops.team-account` has a dot and is long enough, and it is followed by a colon
    # and an `@`: user information, not a host name.
    url = f"postgresql://ops.team-account:made-up-pw@{DB_HOST}/db"
    use_environment(monkeypatch, {"DATABASE_URL": url})

    assert redact.secret_values() == {url: "DATABASE_URL", DB_HOST: "DATABASE_URL"}


def test_a_short_host_with_an_at_sign_is_left_by_the_length_rule(monkeypatch):
    # The one limit: `a@b` is shorter than `constants.REDACTION_MIN_LENGTH`, and a
    # shorter value would blank ordinary words.
    use_environment(monkeypatch, {"DATABASE_URL": "postgresql://owner:made-up@a@b/db"})

    assert redact.secret_values() == {
        "postgresql://owner:made-up@a@b/db": "DATABASE_URL"
    }


COMMA_URLS = [
    pytest.param(
        f"postgresql://owner:made-up-pw@{HOST_A}%2C{HOST_B}/db",
        f"{HOST_A},{HOST_B}",
        [HOST_A, HOST_B],
        id="%2C in the host",
    ),
    pytest.param(
        f"postgresql://owner:made-up-pw@{DB_HOST}/db?host={HOST_A}%2C{HOST_B}",
        f"{HOST_A},{HOST_B}",
        [HOST_A, HOST_B],
        id="%2C in the host of the query",
    ),
]


@pytest.mark.parametrize(("url", "host_read", "counted"), COMMA_URLS)
def test_each_part_of_a_host_list_with_an_encoded_comma_is_redacted(
    url, host_read, counted
):
    # libpq decodes `%2C` and then splits the list at the comma, trying each host,
    # so an error may name one part alone.
    assert set(counted) <= set(hosts_of(url))


@pytest.mark.parametrize(("url", "host_read", "counted"), COMMA_URLS)
def test_libpq_reads_an_encoded_comma_as_a_list_of_hosts(url, host_read, counted):
    parse_dsn = pytest.importorskip("psycopg2.extensions").parse_dsn

    assert parse_dsn(url)["host"] == host_read
    assert host_read.split(",") == counted


# ── the claim, proved over a generated grid ─────────────────────────────────
# `_hosts_of` says its set holds every host either driver reads that passes the
# filters. This crosses user information, host and ending shapes into URLs, parses
# each with the real drivers (`parse_dsn` and `make_url` only parse: no connection,
# no DNS lookup) and checks every host they read against the set. The names are
# made up, under `.example.test`.
GRID_TAIL = "tail-7q2"  # what follows the first `@` of a password that holds one
GRID_USERS = [
    "",
    "owner@",
    "owner:made-up-pw@",
    "owner:made-up?pw@",
    "owner:made-up#pw@",
    "owner:made-up/pw@",
    f"owner:made-up@{GRID_TAIL}@",
    "owner:made-up%23pw@",
    "owner:made-up%40pw@",
    "owner:made-up%2Cpw@",
]
GRID_HOSTS = [
    "db.example.test",
    "h1.example.test,h2.example.test",
    "h1.example.test:5432,h2.example.test:5433",
    "db.example.test:5432",
    "10.20.30.40",
    "10.20.30.40,db.example.test",
    "[2001:db8::1]",
    "db%2Eexample%2Etest",
    "h1.example.test%2Ch2.example.test",
    "db.example.test.",
    "db#x.example.test",
    "DB.EXAMPLE.TEST",
]
GRID_ENDINGS = [
    "",
    "/db",
    "/db?sslmode=require",
    "/db?host=other#x.example.test",
    "/db?host=h3.example.test%2Ch4.example.test",
    "#frag",
]


def grid_urls() -> list[str]:
    return [
        f"postgresql://{user}{host}{ending}"
        for user, host, ending in itertools.product(
            GRID_USERS, GRID_HOSTS, GRID_ENDINGS
        )
    ]


def is_ip(text: str) -> bool:
    try:
        ipaddress.ip_address(text)
    except ValueError:
        return False
    return True


def reads_of_libpq(url: str) -> list[str]:
    psycopg2 = pytest.importorskip("psycopg2")
    pytest.importorskip("psycopg2.extensions")
    try:
        host = psycopg2.extensions.parse_dsn(url).get("host")
    except psycopg2.ProgrammingError:  # a URL it rejects reads no host
        return []
    return [host] if host else []


def reads_of_sqlalchemy(url: str) -> list[str]:
    pytest.importorskip("sqlalchemy")
    from sqlalchemy.engine import make_url
    from sqlalchemy.exc import ArgumentError

    try:
        parsed = make_url(url)
    except (ArgumentError, ValueError):  # a URL it rejects reads no host
        return []
    query_host = parsed.query.get("host", ())  # a str, or a tuple when repeated
    if isinstance(query_host, str):
        query_host = (query_host,)
    return [host for host in (parsed.host, *query_host) if host]


def grid_misses(reads_of) -> tuple[list[str], int]:
    """What the set lacks of the hosts a driver reads over the grid, and how many
    hosts were checked: `(url, host)` lines for the first, a count for the second."""
    misses = []
    checked = 0
    for url in grid_urls():
        secrets = redact.environ_secret_values({"DATABASE_URL": url})
        for read in reads_of(url):
            # libpq splits a list at the comma, and decodes a name before it does.
            for host in {*read.split(","), *unquote(read).split(",")}:
                if len(host) < constants.REDACTION_MIN_LENGTH:
                    continue  # the one limit: a shorter text would blank real words
                if "@" in host:
                    # A password with an `@`: the driver reads `tail@host`, and an
                    # error that names it must show none of it.
                    checked += 1
                    error = f'could not translate host name "{host}" to address'
                    shown = redact.redact(error, secrets)
                    if shown != error.replace(host, "[redacted:DATABASE_URL]"):
                        misses.append(f"{url} -> {host} shown as {shown}")
                elif "." in host and not is_ip(host):
                    checked += 1
                    if host not in secrets and unquote(host) not in secrets:
                        misses.append(f"{url} -> {host}")
    return misses, checked


def test_the_grid_is_made_of_distinct_urls_and_is_small_enough():
    urls = grid_urls()

    assert len(urls) == len(GRID_USERS) * len(GRID_HOSTS) * len(GRID_ENDINGS) < 2000
    assert len(set(urls)) == len(urls)


@pytest.mark.parametrize(
    ("reads_of", "least_checked"),
    [
        pytest.param(reads_of_libpq, 700, id="libpq"),
        pytest.param(reads_of_sqlalchemy, 900, id="SQLAlchemy"),
    ],
)
def test_every_host_a_driver_reads_over_the_grid_is_held(reads_of, least_checked):
    misses, checked = grid_misses(reads_of)

    assert misses == []
    # Not vacuous: the drivers accept most of the grid, and the hosts they read pass.
    assert checked >= least_checked


@pytest.mark.parametrize(
    "value",
    [
        pytest.param("postgresql://owner:made-up-pw-1@10.20.30.40:5432/db", id="IPv4"),
        pytest.param(
            "postgresql://owner:made-up-pw-1@[2001:db8::1]:5432/db", id="IPv6"
        ),
        pytest.param(
            "postgresql://owner:made-up-pw-1@postgres-db:5432/db", id="no dot"
        ),
        pytest.param("postgresql://owner:made-up-pw-1@a.io:5432/db", id="too short"),
        pytest.param(f"owner:made-up-pw-1@{DB_HOST}", id="no scheme"),
        pytest.param("postgresql:///db?host=/var/run/postgresql", id="no host"),
    ],
)
def test_only_a_dotted_name_of_eight_characters_or_more_counts_as_a_host(
    monkeypatch, value
):
    use_environment(monkeypatch, {"DATABASE_URL": value})

    assert redact.secret_values() == {value: "DATABASE_URL"}


def test_a_host_that_a_public_value_holds_is_left(monkeypatch):
    # APP_URL is public (owner read, 2026-12-23): a secret URL on the same site
    # must not make the site's name vanish from every record.
    app = "https://app.demo-host.example.test"
    link = f"{app}/reports?token=made-up-9f3b2c71"
    use_environment(monkeypatch, {"APP_URL": app, "REPORT_LINK": link})

    assert redact.secret_values() == {link: "REPORT_LINK"}


def test_two_variables_on_one_host_name_it_by_the_first(monkeypatch):
    use_environment(
        monkeypatch,
        {
            "B_DATABASE_URL": f"postgresql://b-user:made-up-pw-2@{DB_HOST}/db",
            "A_DATABASE_URL": f"postgresql://a-user:made-up-pw-1@{DB_HOST}/db",
        },
    )

    assert redact.secret_values()[DB_HOST] == "A_DATABASE_URL"


def test_the_secrets_of_a_given_environment_follow_the_same_rules(monkeypatch):
    # The environment a child process gets: its own URL and host count, but neither
    # this process's environment nor the env files are read.
    use_environment(
        monkeypatch,
        {"PARENT_ONLY_TOKEN": "parent-only-value-1"},
        files=[("FILE_ONLY_KEY", "file-only-value-22")],
    )
    child = {
        "DATABASE_URL": DB_URL,
        "DATABASE_URL_UNPOOLED": DB_URL,
        "PATH": "/usr/local/bin:/usr/bin",
        "TZ": "UTC",
        "SHORT_PIN": "abc",
        "PGAPPNAME": "nightly-demo-step",
    }

    assert redact.environ_secret_values(child) == {
        DB_URL: "DATABASE_URL",
        DB_HOST: "DATABASE_URL",
    }
    assert redact.environ_secret_values({}) == {}
