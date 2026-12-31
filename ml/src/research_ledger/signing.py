"""Signing a plan lock with `ssh-keygen`, and checking the signature.

The owner signs `lock_message` with a key only they hold. `verify` checks a signature
against that key's public half, stored at `constants.SIGNER_KEY` in ssh-keygen's
allowed-signers format. Either OpenSSH build works: Windows's own, or Git's.

Importing this module reads no file and starts no process. `plan` imports it, so keep
it to the standard library, `constants` and `store`.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import constants
from .store import LedgerError

SIGN_NAMESPACE = "research-ledger-lock"
# The name in the allowed-signers line that a plan's signature is verified as.
SIGNER_PRINCIPAL = "research-ledger-owner"

_SHA256_RE = re.compile(r"[0-9a-f]{64}")
_GIT_SHA_RE = re.compile(r"[0-9a-f]{40}")
_BASE64 = r"[A-Za-z0-9+/]+={0,2}"
_BASE64_RE = re.compile(_BASE64)
# The one line `allowed_signers_line` writes, with any namespace, which ssh-keygen
# judges. The stored line is write-once, so a later change must still accept it.
_SIGNER_LINE_RE = re.compile(
    rf'{SIGNER_PRINCIPAL} namespaces="[^"\s]*" ssh-ed25519 ({_BASE64})\r?\n?'.encode()
)
_SIGNATURE_HEADER = b"-----BEGIN SSH SIGNATURE-----"
# The one armored block `sign` writes, its body unbroken base64 lines. ssh-keygen
# ignores text after the END line, and spaces or blank lines inside the block, so a
# stored signature holding any of them would still verify.
_SIGNATURE_BLOCK_RE = re.compile(
    r"-----BEGIN SSH SIGNATURE-----\r?\n"
    r"(?:[A-Za-z0-9+/=]+\r?\n)+"
    r"-----END SSH SIGNATURE-----(?:\r?\n)?"
)
# For the calls that ask nothing of anyone, so only a hang lasts this long.
_TIMEOUT_SECONDS = 60


class SigningError(LedgerError):
    """`ssh-keygen` is missing or failed, or a value cannot go into a lock."""


def find_ssh_keygen() -> str:
    """The `ssh-keygen` on PATH."""
    path = shutil.which("ssh-keygen")
    if path is None:
        raise SigningError("ssh-keygen is not on PATH: install OpenSSH")
    return path


def _run_captured(
    argv: list[str], *, input: bytes | None = None
) -> subprocess.CompletedProcess[bytes]:
    """Run an `ssh-keygen` call that reads and answers, within the timeout."""
    try:
        return subprocess.run(
            argv, input=input, capture_output=True, timeout=_TIMEOUT_SECONDS
        )
    except subprocess.TimeoutExpired as error:
        raise SigningError(
            f"ssh-keygen did not answer within {_TIMEOUT_SECONDS} s"
        ) from error


def _signer_key(allowed_signers: bytes) -> bytes | None:
    """The key of `allowed_signers` when it is that one signer line, else None.

    ssh-keygen trusts a key on every line of the file, and only the first key of a
    line, so any other shape could trust a key that `fingerprint` does not show.
    """
    found = _SIGNER_LINE_RE.fullmatch(allowed_signers)
    return found[1] if found else None


def lock_message(study: str, plan_id: str, plan_sha256: str, locked_sha: str) -> bytes:
    """The bytes a lock's signature covers.

    It names the study and the plan, so a signature can't be copied onto another
    plan's object.
    """
    lines = [f"{SIGN_NAMESPACE} v1"]
    for name, value, pattern in (
        ("study", study, constants.STUDY_SLUG_RE),
        ("plan_id", plan_id, constants.PLAN_ID_RE),
        ("plan_sha256", plan_sha256, _SHA256_RE),
        ("locked_sha", locked_sha, _GIT_SHA_RE),
    ):
        # fullmatch: `$` alone would let a trailing newline into the message.
        if not isinstance(value, str) or not pattern.fullmatch(value):
            raise SigningError(f"{name}: cannot be signed, got {value!r:.80}")
        lines.append(f"{name}={value}")
    return "".join(f"{line}\n" for line in lines).encode("ascii")


def allowed_signers_line(public_key_text: str) -> bytes:
    """The allowed-signers line for one ed25519 public key, without its comment."""
    lines = public_key_text.splitlines()
    parts = lines[0].split() if len(lines) == 1 else []
    if (
        len(parts) < 2
        or parts[0] != "ssh-ed25519"
        or not _BASE64_RE.fullmatch(parts[1])
    ):
        raise SigningError(
            "the public key must be one `ssh-ed25519 <base64> [comment]` line"
        )
    line = f'{SIGNER_PRINCIPAL} namespaces="{SIGN_NAMESPACE}" ssh-ed25519 {parts[1]}\n'
    return line.encode("ascii")


def fingerprint(allowed_signers: bytes) -> str:
    """The `SHA256:...` fingerprint of the one key in an allowed-signers line.

    `ssh-keygen -lf` refuses that line, which starts with a principal, so the key is
    first written out as a plain public-key line.
    """
    key = _signer_key(allowed_signers)
    if key is None:
        raise SigningError(
            "the allowed-signers file must be the one line that "
            "`allowed_signers_line` writes"
        )
    ssh_keygen = find_ssh_keygen()
    with tempfile.TemporaryDirectory() as folder:
        public = Path(folder, "signer.pub")
        public.write_bytes(b"ssh-ed25519 " + key + b"\n")
        done = _run_captured([ssh_keygen, "-lf", str(public)])
    token = re.search(rb"SHA256:\S+", done.stdout)
    if token is None:
        raise SigningError(
            f"ssh-keygen could not read the signer key (exit {done.returncode})"
        )
    return token.group().decode("ascii")


def sign(message: bytes, key_path: Path) -> str:
    """The armored signature of `message` by the private key at `key_path`.

    ssh-keygen asks for the key's passphrase, so it inherits stdin, stdout and
    stderr: never capture them, and never pipe it a passphrase. It has no timeout,
    because the owner is typing that passphrase. The message goes into a new folder,
    because over an existing `.sig` ssh-keygen asks before it overwrites, and with no
    answer it exits 0 and leaves the old signature.

    An ssh-agent that holds the key would sign with no passphrase, so
    `SSH_AUTH_SOCK` names a path in that folder that is never made. Unsetting it is
    not enough: Windows's build then tries its own agent's pipe.
    """
    ssh_keygen = find_ssh_keygen()
    with tempfile.TemporaryDirectory() as folder:
        message_file = Path(folder, "message")
        message_file.write_bytes(message)
        done = subprocess.run(
            [ssh_keygen, "-Y", "sign", "-f", str(key_path)]
            + ["-n", SIGN_NAMESPACE, str(message_file)],
            env={**os.environ, "SSH_AUTH_SOCK": str(Path(folder, "no-agent"))},
        )
        signature_file = Path(f"{message_file}.sig")
        signature = signature_file.read_bytes() if signature_file.is_file() else b""
    if done.returncode != 0 or not signature.startswith(_SIGNATURE_HEADER):
        raise SigningError(
            f"ssh-keygen did not sign with {key_path} (exit {done.returncode})"
        )
    return signature.decode("ascii")


def verify(message: bytes, signature: str, allowed_signers: bytes) -> bool:
    """Whether `signature` is the stored signer's signature of `message`.

    True only when `signature` is one armored block as `sign` writes it (the final
    newline is optional, CRLF line endings pass, and line width is not checked),
    `allowed_signers` is the one signer line, and ssh-keygen exits 0 and names the
    signer. The exit code of a failed check differs by build (255, or 4294967295),
    so no failure code is compared. A missing or hung ssh-keygen raises
    `SigningError`: that is no answer, and False would read as a bad signature.
    """
    ssh_keygen = find_ssh_keygen()
    if (
        not _SIGNATURE_BLOCK_RE.fullmatch(signature)
        or _signer_key(allowed_signers) is None
    ):
        return False
    good = f'Good "{SIGN_NAMESPACE}" signature for {SIGNER_PRINCIPAL}'.encode("ascii")
    with tempfile.TemporaryDirectory() as folder:
        signers_file = Path(folder, "allowed_signers")
        signers_file.write_bytes(allowed_signers)
        signature_file = Path(folder, "message.sig")
        signature_file.write_bytes(signature.encode("ascii"))
        done = _run_captured(
            [ssh_keygen, "-Y", "verify", "-f", str(signers_file)]
            + ["-I", SIGNER_PRINCIPAL, "-n", SIGN_NAMESPACE]
            + ["-s", str(signature_file)],
            # A pipe, always: on the null device the Windows build never sees the
            # end of the message and hangs.
            input=message,
        )
    return done.returncode == 0 and good in done.stdout
