"""Signing a plan lock with ssh-keygen: the signed message, the signer line, sign and verify.

Signing and verifying are real, with throwaway keys that have no passphrase, made in
temp folders. A fake stands in for `subprocess.run` only where the real
ssh-keygen cannot serve: for a result it cannot be made to give (an exit code and
output that disagree, a hang), to see how it is called, or to show that it is not.
Every name and hash is made up.

Each real `ssh-keygen` call is a process, so the module shares two keys and one
signature. The file makes 16 such calls, plus 5 processes where the agent test runs
(its key, the agent, `ssh-add` and two signs); keep it at that.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import time
from collections.abc import Callable
from pathlib import Path

import pytest

from research_ledger import signing
from research_ledger.signing import SigningError

STUDY = "example-study"
PLAN_ID = "exit-rules-v1"
PLAN_SHA256 = "a1" * 32
LOCKED_SHA = "b2" * 20
MADE_UP_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAImade+up/key=="
SIGNERS = (
    'research-ledger-owner namespaces="research-ledger-lock" '
    f"ssh-ed25519 {MADE_UP_KEY}\n"
).encode()
SIGNATURE_FILE = b"-----BEGIN SSH SIGNATURE-----\nmadeup\n-----END SSH SIGNATURE-----\n"
MADE_UP_SIGNATURE = SIGNATURE_FILE.decode()
GOOD = (
    b'Good "research-ledger-lock" signature for research-ledger-owner'
    b" with ED25519 key SHA256:made-up\n"
)


def _message(plan_id: str = PLAN_ID) -> bytes:
    return signing.lock_message(STUDY, plan_id, PLAN_SHA256, LOCKED_SHA)


def _make_key(folder: Path) -> Path:
    key = folder / "k"
    subprocess.run(
        [signing.find_ssh_keygen(), "-q", "-t", "ed25519", "-N", ""]
        + ["-C", "test", "-f", str(key)],
        check=True,
    )
    return key


def _signers(key: Path) -> bytes:
    public = key.with_suffix(".pub").read_text(encoding="utf-8")
    return signing.allowed_signers_line(public)


@pytest.fixture(scope="module")
def key(tmp_path_factory) -> Path:
    return _make_key(tmp_path_factory.mktemp("lock-key"))


@pytest.fixture(scope="module")
def other_key(tmp_path_factory) -> Path:
    return _make_key(tmp_path_factory.mktemp("other-key"))


@pytest.fixture(scope="module")
def signature(key) -> str:
    """`key`'s signature over `_message()`."""
    return signing.sign(_message(), key)


def _fake_run(
    monkeypatch,
    returncode: int,
    stdout: bytes = b"",
    *,
    writes: bytes | None = None,
    during: Callable[[list[str], dict], None] | None = None,
) -> list[tuple[list[str], dict]]:
    """Replace `subprocess.run`; `writes` becomes the `.sig` beside the last argument.

    `during(argv, kwargs)` runs inside the fake, while the caller's files still exist.

    The kwargs of a sign call hold the shell's environment, and pytest prints what a
    failing assert's expression holds. So take a count, a key set or one value into
    a name first, and assert on that, never on `calls` or `kwargs`.
    """
    calls: list[tuple[list[str], dict]] = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        if during is not None:
            during(argv, kwargs)
        if writes is not None:
            Path(f"{argv[-1]}.sig").write_bytes(writes)
        return subprocess.CompletedProcess(argv, returncode, stdout, b"")

    monkeypatch.setattr(signing.subprocess, "run", run)
    return calls


# ── the tool, the message and the signer line ───────────────────────────────


def test_a_missing_ssh_keygen_is_named(monkeypatch):
    monkeypatch.setattr(signing.shutil, "which", lambda name: None)

    with pytest.raises(SigningError, match="ssh-keygen"):
        signing.find_ssh_keygen()


def test_lock_message_spells_out_every_field():
    assert _message() == (
        b"research-ledger-lock v1\n"
        b"study=example-study\n"
        b"plan_id=exit-rules-v1\n"
        b"plan_sha256=" + b"a1" * 32 + b"\n"
        b"locked_sha=" + b"b2" * 20 + b"\n"
    )


@pytest.mark.parametrize(
    "field, value",
    [
        ("study", ""),
        ("study", "Example-Study"),
        ("study", "example-study\n"),
        ("plan_id", "exit.rules"),
        ("plan_id", "p" * 65),
        ("plan_id", "exit-rules-v1\nlocked_sha=0"),
        ("plan_sha256", "A1" * 32),
        ("plan_sha256", "g1" * 32),
        ("plan_sha256", "a1" * 31),
        ("plan_sha256", "a1" * 32 + "\n"),
        ("locked_sha", "b2" * 32),
        ("locked_sha", "B2" * 20),
        ("locked_sha", None),
    ],
)
def test_lock_message_refuses_bad_hex_and_bad_names(field, value):
    fields = {
        "study": STUDY,
        "plan_id": PLAN_ID,
        "plan_sha256": PLAN_SHA256,
        "locked_sha": LOCKED_SHA,
    }

    with pytest.raises(SigningError, match=f"^{field}: "):
        signing.lock_message(**{**fields, field: value})


def test_allowed_signers_line_drops_the_comment():
    # The Windows build writes its .pub with a CRLF.
    public = f"ssh-ed25519 {MADE_UP_KEY} someone@example.test\r\n"

    assert signing.allowed_signers_line(public) == SIGNERS
    assert signing.allowed_signers_line(f"ssh-ed25519 {MADE_UP_KEY}") == SIGNERS


@pytest.mark.parametrize(
    "public",
    [
        "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABmadeup test\n",
        f"ssh-ed25519 {MADE_UP_KEY} one\nssh-ed25519 {MADE_UP_KEY} two\n",
        "",
        "ssh-ed25519\n",
        "ssh-ed25519 not*base64 test\n",
        f"restrict ssh-ed25519 {MADE_UP_KEY} test\n",
        f"sk-ssh-ed25519@openssh.com {MADE_UP_KEY} test\n",
    ],
)
def test_allowed_signers_line_accepts_ed25519_only(public):
    with pytest.raises(SigningError):
        signing.allowed_signers_line(public)


# ── sign and verify ─────────────────────────────────────────────────────────


def test_sign_then_verify(key, signature):
    assert signature.startswith("-----BEGIN SSH SIGNATURE-----\n")
    assert signing.verify(_message(), signature, _signers(key)) is True


def test_a_tampered_message_fails(key, signature):
    tampered = _message().replace(b"b2", b"b3", 1)

    assert signing.verify(tampered, signature, _signers(key)) is False


def test_a_key_not_in_the_signers_file_fails(other_key, signature):
    assert signing.verify(_message(), signature, _signers(other_key)) is False


def test_a_signers_line_for_another_namespace_fails(key, signature):
    signers = _signers(key).replace(b'="research-ledger-lock"', b'="file"')
    assert signers != _signers(key)

    assert signing.verify(_message(), signature, signers) is False


def test_crlf_signers_file_still_verifies(key, signature):
    signers = _signers(key).replace(b"\n", b"\r\n")
    # So does a signature that made a CRLF round trip.
    round_tripped = signature.replace("\n", "\r\n")

    assert signing.verify(_message(), round_tripped, signers) is True


def test_a_signature_without_its_final_newline_verifies(key, signature):
    trimmed = signature.removesuffix("\n")
    assert trimmed != signature

    assert signing.verify(_message(), trimmed, _signers(key)) is True


def _blank_between_body_lines(signed: str) -> str:
    header, first, rest = signed.split("\n", 2)
    assert not rest.startswith("-----END")  # so the blank is between two body lines
    return "\n".join([header, first, "", rest])


@pytest.mark.parametrize(
    "reshape",
    [
        lambda signed: signed + "x",
        lambda signed: signed + signed,
        lambda signed: "\n" + signed,
        lambda signed: signed + "\n",
        lambda signed: signed + "x\n-----END SSH SIGNATURE-----\n",
        lambda signed: signed.replace("\n", "\n ", 1),
        lambda signed: signed.replace("\n", "\n\n", 1),
        _blank_between_body_lines,
    ],
    ids=[
        "text-after",
        "second-block",
        "blank-line-first",
        "blank-line-after",
        "second-end-line",
        "space-inside",
        "blank-inside",
        "blank-between-body-lines",
    ],
)
def test_a_signature_that_is_more_than_sign_wrote_is_refused(
    monkeypatch, key, signature, reshape
):
    # ssh-keygen takes most of these for the genuine signature, so none reaches it.
    signers = _signers(key)
    calls = _fake_run(monkeypatch, 0, GOOD)

    assert signing.verify(_message(), reshape(signature), signers) is False
    count = len(calls)
    assert count == 0


def test_a_signature_for_another_plan_id_fails(key, signature):
    another_plan = _message("exit-rules-v2")

    assert signing.verify(another_plan, signature, _signers(key)) is False


def test_signing_twice_writes_two_fresh_signatures(key, signature):
    second_message = _message("exit-rules-v2")

    second = signing.sign(second_message, key)

    assert second != signature
    assert signing.verify(second_message, second, _signers(key)) is True
    assert signing.verify(_message(), second, _signers(key)) is False
    # That `signature` fails `second_message` is the other-plan-id test above.


def test_a_second_signer_line_is_not_trusted(key, other_key, signature):
    # ssh-keygen would take the signature from either line; `fingerprint` shows one.
    signers = _signers(other_key) + _signers(key)

    assert signing.verify(_message(), signature, signers) is False


def test_a_signer_line_of_another_shape_is_not_trusted(key, signature):
    signers = _signers(key).replace(b"\n", b" a-comment\n")

    assert signing.verify(_message(), signature, signers) is False


@pytest.mark.parametrize("returncode", [255, 4294967295])
def test_a_nonzero_exit_fails_even_with_good_text(monkeypatch, returncode):
    calls = _fake_run(monkeypatch, returncode, GOOD)

    assert signing.verify(b"made up", MADE_UP_SIGNATURE, SIGNERS) is False
    count = len(calls)
    assert count == 1


def test_exit_0_without_the_good_line_fails(monkeypatch):
    unnamed = b'Good "research-ledger-lock" signature with ED25519 key SHA256:x\n'
    calls = _fake_run(monkeypatch, 0, unnamed)

    assert signing.verify(b"made up", MADE_UP_SIGNATURE, SIGNERS) is False
    count = len(calls)
    assert count == 1


def test_a_signature_that_is_not_ascii_fails(key, signature):
    # A stored plan object is JSON, which can hold a lone surrogate.
    assert signing.verify(_message(), signature + "\ud800", _signers(key)) is False


def test_verify_raises_when_ssh_keygen_is_missing(monkeypatch):
    # False would read as a bad signature on a genuine plan.
    monkeypatch.setattr(signing.shutil, "which", lambda name: None)

    with pytest.raises(SigningError, match="ssh-keygen"):
        signing.verify(b"made up", MADE_UP_SIGNATURE, SIGNERS)


@pytest.mark.parametrize(
    "call",
    [
        lambda: signing.verify(b"made up", MADE_UP_SIGNATURE, SIGNERS),
        lambda: signing.fingerprint(SIGNERS),
    ],
    ids=["verify", "fingerprint"],
)
def test_a_hung_ssh_keygen_is_a_signing_error(monkeypatch, call):
    calls: list[dict] = []

    def hang(argv, **kwargs):
        calls.append(kwargs)
        raise subprocess.TimeoutExpired(argv, kwargs["timeout"])

    monkeypatch.setattr(signing.subprocess, "run", hang)

    with pytest.raises(SigningError, match="ssh-keygen"):
        call()
    [kwargs] = calls
    timeout = kwargs["timeout"]
    assert timeout > 0


def test_sign_leaves_the_terminal_to_ssh_keygen(monkeypatch, tmp_path):
    calls = _fake_run(monkeypatch, 0, writes=SIGNATURE_FILE)

    assert signing.sign(_message(), tmp_path / "k") == SIGNATURE_FILE.decode()

    # Nothing redirects stdin, stdout or stderr, so the passphrase prompt is seen,
    # and no timeout cuts the owner off while typing it.
    [(_, kwargs)] = calls
    redirects = {"stdin", "stdout", "stderr", "capture_output", "input"}
    passed = set(kwargs)
    assert not (redirects | {"timeout"}) & passed


def test_sign_gives_ssh_keygen_no_agent_to_reach(monkeypatch, tmp_path):
    callers_socket = str(tmp_path / "agent.sock")
    monkeypatch.setenv("SSH_AUTH_SOCK", callers_socket)
    monkeypatch.setenv("MADE_UP_VARIABLE", "made-up value")

    def check(argv, kwargs):
        env = kwargs.get("env")
        assert env is not None, "ssh-keygen got the caller's environment"
        socket = env["SSH_AUTH_SOCK"]
        # Names only: a failing dict comparison would print the shell's values.
        expected = {**os.environ, "SSH_AUTH_SOCK": socket}
        names = env.keys() | expected.keys()
        changed = sorted(name for name in names if env.get(name) != expected.get(name))
        assert not changed
        made_up = env.get("MADE_UP_VARIABLE")
        assert made_up == "made-up value"
        assert socket and socket != callers_socket
        # In `sign`'s own new folder, so no listener can already be waiting there,
        # and the path is never made.
        assert Path(socket).parent == Path(argv[-1]).parent
        assert not Path(socket).exists()

    calls = _fake_run(monkeypatch, 0, writes=SIGNATURE_FILE, during=check)

    signing.sign(_message(), tmp_path / "k")

    count = len(calls)
    assert count == 1


def _agent_tools() -> list[str] | None:
    """`ssh-keygen`, `ssh-agent` and `ssh-add` of one build, for a test's own agent.

    None for Windows's own build: its agent is a service, and it can't use Git's.
    """
    tools: list[str] = []
    for name in ("ssh-keygen", "ssh-agent", "ssh-add"):
        found = shutil.which(name)
        if found is None:
            return None
        tools.append(found)
    folders = {Path(tool).parent for tool in tools}
    if len(folders) != 1:
        return None
    last_two = [part.lower() for part in folders.pop().parts[-2:]]
    return None if last_two == ["system32", "openssh"] else tools


_AGENT_TOOLS = _agent_tools()


@pytest.mark.skipif(
    _AGENT_TOOLS is None,
    reason="needs ssh-keygen, ssh-agent and ssh-add of one build other than Windows's",
)
def test_sign_ignores_an_agent_that_holds_the_key(monkeypatch):
    assert _AGENT_TOOLS is not None  # the skip above; this tells the type checker
    ssh_keygen, ssh_agent, ssh_add = _AGENT_TOOLS
    # Not `tmp_path`: a Unix socket's path is capped at about 100 bytes.
    with tempfile.TemporaryDirectory() as folder:
        key = _make_key(Path(folder))
        socket = Path(folder, "agent.sock")
        # Git's build takes its home folder from HOME: keep it off the real ~/.ssh.
        env = {**os.environ, "SSH_AUTH_SOCK": str(socket), "HOME": folder}
        agent = subprocess.Popen(
            [ssh_agent, "-D", "-a", str(socket)], env=env, stdout=subprocess.DEVNULL
        )
        try:
            deadline = time.monotonic() + 10
            while not socket.exists():
                waiting = agent.poll() is None and time.monotonic() < deadline
                assert waiting, "ssh-agent did not start"
                time.sleep(0.05)
            subprocess.run([ssh_add, str(key)], env=env, check=True, timeout=30)
            key.unlink()  # only the `.pub` is left, so a signature needs the agent

            # The control: the agent signs when it can be reached, which is the hole.
            control = Path(folder, "control")
            control.write_bytes(_message())
            subprocess.run(
                [ssh_keygen, "-Y", "sign", "-f", str(key)]
                + ["-n", signing.SIGN_NAMESPACE, str(control)],
                env=env,
                check=True,
                timeout=30,
            )
            assert Path(f"{control}.sig").read_bytes().startswith(b"-----BEGIN SSH")

            monkeypatch.setenv("SSH_AUTH_SOCK", str(socket))
            with pytest.raises(SigningError, match="did not sign"):
                signing.sign(_message(), key)
        finally:
            agent.kill()
            agent.wait(timeout=10)


@pytest.mark.parametrize(
    "returncode, writes",
    [
        (255, SIGNATURE_FILE),
        (0, None),
        (0, b""),
        (0, b"not a signature\n"),
    ],
)
def test_sign_needs_exit_0_and_a_signature(monkeypatch, tmp_path, returncode, writes):
    _fake_run(monkeypatch, returncode, writes=writes)

    with pytest.raises(SigningError):
        signing.sign(_message(), tmp_path / "k")


# ── the fingerprint ─────────────────────────────────────────────────────────


def test_fingerprint_matches_ssh_keygen_on_the_pub_file(key):
    listed = subprocess.run(
        [signing.find_ssh_keygen(), "-lf", str(key.with_suffix(".pub"))],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    token = listed.split()[1]

    assert token.startswith("SHA256:")
    assert signing.fingerprint(_signers(key)) == token


@pytest.mark.parametrize(
    "signers",
    [
        b"",
        SIGNERS.replace(b"ssh-ed25519", b"ssh-rsa"),
        SIGNERS + SIGNERS,
        SIGNERS + b"research-ledger-owner ssh-rsa AAAAmade+up\n",
        # ssh-keygen trusts a line's first key and reads the rest as a comment.
        SIGNERS.replace(b"ssh-ed25519", b"ecdsa-sha2-nistp256 AAAAmade+up ssh-ed25519"),
    ],
    ids=["empty", "rsa", "two-lines", "rsa-line-after", "other-key-first"],
)
def test_fingerprint_needs_exactly_one_key(monkeypatch, signers):
    calls = _fake_run(monkeypatch, 0, b"256 SHA256:made-up test (ED25519)\n")

    with pytest.raises(SigningError):
        signing.fingerprint(signers)
    count = len(calls)
    assert count == 0


def test_fingerprint_refuses_a_key_ssh_keygen_cannot_read():
    signers = SIGNERS.replace(MADE_UP_KEY.encode(), b"AAAA")

    with pytest.raises(SigningError, match="exit"):
        signing.fingerprint(signers)
