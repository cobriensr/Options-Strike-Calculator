"""Signing a plan lock with `ssh-keygen`, and checking the signature.

The owner signs `lock_message` with a key only they hold. `verify` checks a signature
against that key's public half, stored at `constants.SIGNER_KEY` in ssh-keygen's
allowed-signers format. Either OpenSSH build works: Windows's own, or Git's.

Importing this module reads no file and starts no process. `plan` imports it, so keep
it to the standard library, `constants` and `store`.
"""

from __future__ import annotations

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
_BASE64_RE = re.compile(r"[A-Za-z0-9+/]+={0,2}")
_KEY_IN_LINE_RE = re.compile(rb"(?<!\S)ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?!\S)")
_SIGNATURE_HEADER = b"-----BEGIN SSH SIGNATURE-----"


class SigningError(LedgerError):
    """`ssh-keygen` is missing or failed, or a value cannot go into a lock."""


def find_ssh_keygen() -> str:
    """The `ssh-keygen` on PATH."""
    path = shutil.which("ssh-keygen")
    if path is None:
        raise SigningError("ssh-keygen is not on PATH: install OpenSSH")
    return path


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
    keys = _KEY_IN_LINE_RE.findall(allowed_signers)
    if len(keys) != 1:
        raise SigningError(
            f"the allowed-signers line must hold one ssh-ed25519 key, not {len(keys)}"
        )
    ssh_keygen = find_ssh_keygen()
    with tempfile.TemporaryDirectory() as folder:
        public = Path(folder, "signer.pub")
        public.write_bytes(b"ssh-ed25519 " + keys[0] + b"\n")
        done = subprocess.run([ssh_keygen, "-lf", str(public)], capture_output=True)
    token = re.search(rb"SHA256:\S+", done.stdout)
    if token is None:
        raise SigningError(
            f"ssh-keygen could not read the signer key (exit {done.returncode})"
        )
    return token.group().decode("ascii")


def sign(message: bytes, key_path: Path) -> str:
    """The armored signature of `message` by the private key at `key_path`.

    ssh-keygen asks for the key's passphrase, so it inherits stdin, stdout and
    stderr: never capture them, and never pipe it a passphrase. The message goes into
    a new folder, because over an existing `.sig` ssh-keygen asks before it
    overwrites, and with no answer it exits 0 and leaves the old signature.
    """
    ssh_keygen = find_ssh_keygen()
    with tempfile.TemporaryDirectory() as folder:
        message_file = Path(folder, "message")
        message_file.write_bytes(message)
        done = subprocess.run(
            [ssh_keygen, "-Y", "sign", "-f", str(key_path)]
            + ["-n", SIGN_NAMESPACE, str(message_file)]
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

    True only when ssh-keygen exits 0 and names the signer. The exit code of a failed
    check differs by build (255, or 4294967295), so no failure code is compared.
    """
    ssh_keygen = find_ssh_keygen()
    good = f'Good "{SIGN_NAMESPACE}" signature for {SIGNER_PRINCIPAL}'.encode("ascii")
    with tempfile.TemporaryDirectory() as folder:
        signers_file = Path(folder, "allowed_signers")
        signers_file.write_bytes(allowed_signers)
        signature_file = Path(folder, "message.sig")
        # "replace": a stored signature can hold a lone surrogate, which then fails
        # the check instead of raising here.
        signature_file.write_bytes(signature.encode("utf-8", "replace"))
        done = subprocess.run(
            [ssh_keygen, "-Y", "verify", "-f", str(signers_file)]
            + ["-I", SIGNER_PRINCIPAL, "-n", SIGN_NAMESPACE]
            + ["-s", str(signature_file)],
            # A pipe, always: on the null device the Windows build never sees the
            # end of the message and hangs.
            input=message,
            capture_output=True,
        )
    return done.returncode == 0 and good in done.stdout
