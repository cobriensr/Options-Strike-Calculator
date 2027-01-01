"""`init-signer`, `lock` and `checkout`: store the signer key, sign and lock a
plan, and check out a locked plan's commit.

Every test runs the real CLI and the real `LedgerStore` against the in-memory
`FakeS3` of the conftest's autouse `ledger_store` fixture, so nothing reaches R2.

Git is real in three tests only, over a throwaway repository with a bare `origin`
built once for the module; the other tests answer `cli._git_run` themselves.
`constants.REPO_ROOT` always points into pytest's temp folder and no `GIT_*`
variable of the caller survives, so no git command of this file can reach the real
repository. The home folder is a temp one too, so the default lock key is never the
owner's. Signing is real where the key matters; elsewhere `signing.sign` and
`signing.verify` are fakes. Everything here is made up.

Each real `git` or `ssh-keygen` call is a process, so the module shares one
repository and one key. The file makes at most 40 such calls; keep it at that.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import pytest
import yaml
from ledger_fakes import FakeS3, client_error

from research_ledger import cli, constants, ledger, registry, signing, store
from research_ledger import plan as plan_module

STUDY = "lock-demo"
OTHER = "lock-other"
PLAN_ID = "exit-rules-v1"
SHA = "c3" * 20
MOVED = "d4" * 20
# 09:00 in Chicago, the Monday after the holdout's week.
NOW = datetime(2027, 1, 11, 15, 0, tzinfo=UTC)
EARLIER = datetime(2027, 1, 4, 15, 0, tzinfo=UTC)
# Monday to Friday: five NYSE sessions.
HOLDOUT = (date(2027, 1, 4), date(2027, 1, 8))
TUNE = (date(2026, 10, 1), date(2026, 12, 31))
PLAN_PATH = f"ml/plans/{STUDY}/{PLAN_ID}.yaml"
CODE = "ml/src/lock_demo/"
FORWARD = "ml/src/research_ledger/forward.py"
# A study's entry file that no `code` path holds, for the tests of the import rule.
ENTRY = "ml/src/lock_study.py"
CALENDAR = "nightly/src/calendar_nyse.py"
ML_ROOT = Path(__file__).resolve().parents[1]
FAKE_SIGNATURE = "-----BEGIN SSH SIGNATURE-----\ngood\n-----END SSH SIGNATURE-----\n"
BAD_SIGNATURE = FAKE_SIGNATURE.replace("good", "bad")


def _never(*args: Any, **kwargs: Any) -> Any:
    raise AssertionError("must not be called")


# ── the made-up plan, repository and keys ───────────────────────────────────


def plan_text(
    study: str = STUDY,
    plan_id: str = PLAN_ID,
    *,
    holdout: tuple[date, date] | None = HOLDOUT,
    tune: tuple[date, date] = TUNE,
    **changes: Any,
) -> str:
    """The plan template as a plan of `study`: one candidate, `rate_above`."""
    data = yaml.safe_load((ML_ROOT / "plans/_template.yaml").read_text("utf-8"))
    del data["multiple_comparisons"]
    data.update(
        study=study,
        plan_id=plan_id,
        windows={
            "tune": {"start": tune[0], "end": tune[1]},
            "holdout": None
            if holdout is None
            else {"start": holdout[0], "end": holdout[1]},
            "forward": data["windows"]["forward"],
        },
        variants={"space": {"k": [1]}, "max_variants": 1},
        rivals=[],
        budget_asymmetry=None,
        seeds=[],
        verdict={"rule": "rate_above", "thresholds": {"min_rate": 0.5, "min_n": 5}},
        code=[CODE],
    )
    data.update(changes)
    return yaml.safe_dump(data, sort_keys=False)


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode("utf-8"))


def lay_out(root: Path, text: str) -> None:
    """The files `lock` reads from the checkout: the plan, its code, the forward
    stub and the session calendar."""
    write(root / PLAN_PATH, text)
    write(root / CODE / "load.py", "# made up\n")
    write(root / FORWARD, "# a stub\n")
    write(root / CALENDAR, (ML_ROOT.parent / CALENDAR).read_text("utf-8"))


def public_key(byte: int = 7) -> str:
    """A well-formed ed25519 public-key line that is nobody's key."""
    blob = b"\0\0\0\x0bssh-ed25519\0\0\0\x20" + bytes([byte]) * 32
    return f"ssh-ed25519 {base64.b64encode(blob).decode('ascii')} made-up"


def fingerprint_of(public: str) -> str:
    """What `ssh-keygen -lf` prints for a public-key line, without running it."""
    digest = hashlib.sha256(base64.b64decode(public.split()[1])).digest()
    return f"SHA256:{base64.b64encode(digest).decode('ascii').rstrip('=')}"


def isolate_git(patches: pytest.MonkeyPatch, folder: Path) -> None:
    """No `GIT_*` variable of the caller (a git hook sets `GIT_DIR`, which would
    point every command at the real repository) and no user or system config."""
    for name in [name for name in os.environ if name.startswith("GIT_")]:
        patches.delenv(name)
    config = folder / "gitconfig"
    config.write_text("[init]\n\tdefaultBranch = main\n", encoding="utf-8")
    patches.setenv("GIT_CONFIG_GLOBAL", str(config))
    patches.setenv("GIT_CONFIG_NOSYSTEM", "1")


def git(folder: Path, *args: str) -> str:
    done = subprocess.run(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com"]
        + ["-c", "commit.gpgsign=false", "-C", str(folder), *args],
        check=True,
        capture_output=True,
        encoding="utf-8",
    )
    return done.stdout


@dataclass(frozen=True)
class Built:
    root: Path  # a repository whose pushed `main` holds the plan
    head: str
    key: Path  # a private key with no passphrase; its .pub lies beside it

    @property
    def public(self) -> str:
        return Path(f"{self.key}.pub").read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def built(tmp_path_factory) -> Built:
    base = tmp_path_factory.mktemp("lock-repo")
    with pytest.MonkeyPatch.context() as patches:
        isolate_git(patches, base)
        git(base, "init", "--quiet", "--bare", "origin.git")
        git(base, "clone", "--quiet", "origin.git", "repo")
        root = base / "repo"
        lay_out(root, plan_text())
        git(root, "add", "--all")
        git(root, "commit", "--quiet", "-m", "made up")
        git(root, "push", "--quiet", "origin", "main")
    key = base / "k"
    subprocess.run(
        [signing.find_ssh_keygen(), "-q", "-t", "ed25519", "-N", ""]
        + ["-C", "test", "-f", str(key)],
        check=True,
    )
    head = (root / ".git/refs/heads/main").read_text(encoding="utf-8").strip()
    return Built(root, head, key)


def copy_of(built: Built, tmp_path: Path) -> Path:
    """The built repository, copied for a test that changes it."""
    return Path(shutil.copytree(built.root, tmp_path / "repo"))


# ── the world of one test ───────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def isolated(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.delenv("CLAUDECODE", raising=False)
    isolate_git(monkeypatch, tmp_path)
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path.parent))
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path / "checkout")
    monkeypatch.setattr("research_ledger.redact.secret_values", lambda: {})
    monkeypatch.setattr("research_ledger.cli._now", lambda: NOW)
    for slug in (STUDY, OTHER):
        study = registry.Study(slug=slug, entry_files=(), modules=(), make_targets=())
        monkeypatch.setitem(registry.STUDIES, slug, study)


@pytest.fixture
def fake(ledger_store) -> FakeS3:
    ledger_store.client.now = NOW
    return ledger_store.client


@pytest.fixture
def checkout_dir(tmp_path: Path) -> Path:
    """A folder that stands for the checkout: its files, and no repository."""
    root = tmp_path / "checkout"
    lay_out(root, plan_text())
    return root


class FakeGit:
    """Canned answers for `cli._git_run`, recording each call. An entry of
    `answers` replaces a command's answer: bytes, an error to raise, or a function
    of the arguments."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.calls: list[tuple[tuple[str, ...], float]] = []
        self.answers: dict[
            str, bytes | BaseException | Callable[[tuple[str, ...]], bytes]
        ] = {}

    def __call__(self, *args: str, timeout: float) -> bytes:
        self.calls.append((args, timeout))
        answer = self.answers.get(args[0])
        if isinstance(answer, BaseException):
            raise answer
        if callable(answer):
            return answer(args)
        if answer is not None:
            return answer
        if args[0] == "rev-parse":
            return f"{SHA}\n".encode()
        if args[0] == "show":
            return (self.root / PLAN_PATH).read_bytes()
        if args[0] == "ls-tree":
            return f"{PLAN_PATH}\0{CODE}load.py\0".encode()
        if args[0] == "status":  # clean, with HEAD at the pinned commit
            return f"# branch.oid {SHA}\n# branch.head main\n".encode()
        assert args[0] in ("fetch", "merge-base", "cat-file", "worktree")
        return b""

    def commands(self) -> list[str]:
        return [args[0] for args, _ in self.calls]


@pytest.fixture
def fake_git(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> FakeGit:
    answered = FakeGit(tmp_path / "checkout")
    monkeypatch.setattr("research_ledger.cli._git_run", answered)
    return answered


def tracks(fake_git: FakeGit, files: dict[str, str | bytes]) -> None:
    """git tracks the plan and `files` at SHA, and `cat-file blob` gives each file's
    bytes. `cat-file -e`, the forward check, shares the key and succeeds."""
    fake_git.answers["ls-tree"] = "".join(
        f"{name}\0" for name in [PLAN_PATH, *files]
    ).encode()

    def cat_file(args: tuple[str, ...]) -> bytes:
        if args[1] == "-e":
            return b""
        sha, _, path = args[2].partition(":")
        assert sha == SHA
        body = files[path]
        return body.encode("utf-8") if isinstance(body, str) else body

    fake_git.answers["cat-file"] = cat_file


def register_entry(monkeypatch: pytest.MonkeyPatch) -> None:
    study = registry.Study(
        slug=STUDY, entry_files=(ENTRY,), modules=(), make_targets=()
    )
    monkeypatch.setitem(registry.STUDIES, STUDY, study)


def blobs_read(fake_git: FakeGit) -> list[str]:
    """The files whose bytes `lock` asked git for."""
    return [
        args[2].partition(":")[2]
        for args, _ in fake_git.calls
        if args[:2] == ("cat-file", "blob")
    ]


@pytest.fixture
def signed(monkeypatch: pytest.MonkeyPatch) -> list[tuple[bytes, Path]]:
    """Fake signing: `sign` gives FAKE_SIGNATURE, the only one `verify` accepts.
    The list holds what `sign` was asked."""
    asked: list[tuple[bytes, Path]] = []

    def sign(message: bytes, key_path: Path) -> str:
        asked.append((message, key_path))
        return FAKE_SIGNATURE

    monkeypatch.setattr("research_ledger.signing.sign", sign)
    monkeypatch.setattr(
        "research_ledger.signing.verify",
        lambda message, signature, allowed: signature == FAKE_SIGNATURE,
    )
    return asked


@pytest.fixture
def signer(fake: FakeS3) -> None:
    fake.seed(constants.SIGNER_KEY, signing.allowed_signers_line(public_key()))


@pytest.fixture
def typed(monkeypatch: pytest.MonkeyPatch) -> Callable[..., list[str]]:
    """`typed(...)` is what the owner types, a line a prompt, then end of input;
    it returns the list the prompts are recorded in."""

    def give(*lines: str) -> list[str]:
        left, prompts = list(lines), []

        def ask(prompt: str = "") -> str:
            prompts.append(prompt)
            if not left:
                raise EOFError
            return left.pop(0)

        monkeypatch.setattr("builtins.input", ask)
        return prompts

    return give


def run(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    capsys.readouterr()
    code = cli.main(list(argv))
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def lock(
    capsys: pytest.CaptureFixture[str], root: Path, *more: str
) -> tuple[int, str, str]:
    return run(capsys, "lock", str(root / PLAN_PATH), *more)


def puts(fake: FakeS3) -> list[str]:
    return [key for operation, key, _ in fake.calls if operation == "put_object"]


def plan_key(study: str = STUDY, plan_id: str = PLAN_ID) -> str:
    return f"{constants.PLANS_PREFIX}{study}/{plan_id}.json"


def canonical(record: Any) -> bytes:
    return json.dumps(record, sort_keys=True, separators=(",", ":")).encode("utf-8")


def seed_plan(
    fake: FakeS3,
    *,
    study: str = STUDY,
    plan_id: str = PLAN_ID,
    text: str | None = None,
    signature: str = FAKE_SIGNATURE,
    locked_sha: str = SHA,
    **record_changes: Any,
) -> None:
    """Put a plan object in the store, as an earlier lock or a forger did."""
    text = plan_text(study, plan_id) if text is None else text
    record = plan_module.plan_object(
        plan_module.parse_plan(text),
        text,
        locked_sha,
        signature,
        claudecode=None,
        client_time_utc=ledger.utc_text(EARLIER),
    )
    record.update(record_changes)
    now, fake.now = fake.now, EARLIER
    fake.seed(plan_key(study, plan_id), canonical(record))
    fake.now = now


# ── who may run them ────────────────────────────────────────────────────────


@pytest.mark.parametrize("command", ["init-signer", "lock"])
def test_init_signer_and_lock_refuse_under_claudecode(
    command, monkeypatch, capsys, fake, tmp_path
):
    monkeypatch.setenv("CLAUDECODE", "1")
    monkeypatch.setattr("research_ledger.cli._git_run", _never)
    monkeypatch.setattr("research_ledger.signing.sign", _never)
    monkeypatch.setattr("research_ledger.redact.secret_values", _never)
    absent = str(tmp_path / "absent")  # reading it would be exit 1, not 2
    argv = [command, "--key", absent] if command == "init-signer" else [command, absent]

    code, out, err = run(capsys, *argv)

    assert (code, out) == (2, "")
    assert "CLAUDECODE=1" in err
    assert fake.calls == []


def test_checkout_runs_under_claudecode(
    monkeypatch, capsys, fake, signer, signed, fake_git
):
    monkeypatch.setenv("CLAUDECODE", "1")
    seed_plan(fake)

    code, _, err = run(capsys, "checkout", STUDY, PLAN_ID)

    assert code == 0, err
    assert [args[:2] for args, _ in fake_git.calls] == [
        ("worktree", "add"),
        ("worktree", "lock"),
    ]
    assert puts(fake) == []


@pytest.mark.parametrize(
    "argv",
    [
        ["init-signer"],
        ["lock"],
        ["checkout", STUDY],
        ["checkout", "Bad_Slug", PLAN_ID],
        ["checkout", STUDY, "exit.rules"],
    ],
)
def test_a_usage_error_reads_and_writes_nothing(argv, capsys, fake, fake_git):
    code, out, _ = run(capsys, *argv)

    assert (code, out) == (2, "")
    assert fake.calls == [] and fake_git.calls == []


# ── init-signer ─────────────────────────────────────────────────────────────


def test_init_signer_writes_once_and_reports_the_fingerprint(built, capsys, fake):
    home = Path(os.environ["HOME"])
    shutil.copy(built.key, home / "k")
    shutil.copy(f"{built.key}.pub", home / "k.pub")
    shown = fingerprint_of(built.public)

    first = run(capsys, "init-signer", "--key", "~/k")
    second = run(capsys, "init-signer", "--key", "~/k")

    assert first[:2] == (0, f"written {shown}\n"), first[2]
    assert second[:2] == (0, f"already {shown}\n"), second[2]
    stored = fake.objects[constants.SIGNER_KEY].body
    assert stored == signing.allowed_signers_line(built.public)
    assert puts(fake) == [constants.SIGNER_KEY]


def test_init_signer_refuses_a_different_stored_key(built, capsys, fake):
    stored = signing.allowed_signers_line(public_key())
    fake.seed(constants.SIGNER_KEY, stored)

    code, out, err = run(capsys, "init-signer", "--key", str(built.key))

    assert (code, out) == (1, "")
    assert (
        f"a different signer key is already stored ({fingerprint_of(public_key())}). "
        "It signs every plan and cannot be replaced: tell the owner"
    ) in err
    assert puts(fake) == []
    assert fake.objects[constants.SIGNER_KEY].body == stored


def test_init_signer_says_why_a_stored_signer_has_no_fingerprint(built, capsys, fake):
    # Another shape than the one line `allowed_signers_line` writes.
    fake.seed(constants.SIGNER_KEY, f"{public_key()}\n".encode())

    code, out, err = run(capsys, "init-signer", "--key", str(built.key))

    assert (code, out) == (1, "")
    assert "a different signer key is already stored (the allowed-signers" in err
    assert "It signs every plan and cannot be replaced: tell the owner" in err
    assert puts(fake) == []


def test_init_signer_writes_nothing_when_the_key_cannot_sign(
    built, capsys, fake, tmp_path
):
    key = tmp_path / "k"
    shutil.copy(built.key, key)
    write(tmp_path / "k.pub", public_key())  # another key's public half

    code, out, err = run(capsys, "init-signer", "--key", str(key))

    assert (code, out) == (1, "")
    assert f"ssh-keygen did not sign with {key}" in err
    assert puts(fake) == []
    assert constants.SIGNER_KEY not in fake.objects


def test_init_signer_writes_nothing_when_the_probe_does_not_verify(
    monkeypatch, capsys, fake, signed, tmp_path
):
    write(tmp_path / "k.pub", public_key())
    checked: list[tuple[bytes, str, bytes]] = []
    monkeypatch.setattr(
        "research_ledger.signing.verify",
        lambda *asked: checked.append(asked) or False,
    )

    code, out, err = run(capsys, "init-signer", "--key", str(tmp_path / "k"))

    assert (code, out) == (1, "")
    assert "Nothing was written" in err
    probe = signing.lock_message("signer-probe", "probe", "0" * 64, "0" * 40)
    assert signed == [(probe, tmp_path / "k")]
    line = signing.allowed_signers_line(public_key())
    assert checked == [(probe, FAKE_SIGNATURE, line)]
    assert puts(fake) == []


def test_init_signer_names_a_public_key_it_cannot_read(
    monkeypatch, capsys, fake, tmp_path
):
    monkeypatch.setattr("research_ledger.signing.sign", _never)

    code, out, err = run(capsys, "init-signer", "--key", str(tmp_path / "absent"))

    assert (code, out) == (1, "")
    assert "absent.pub" in err
    assert fake.calls == []


# ── lock: the object it writes ──────────────────────────────────────────────


def test_lock_writes_a_signed_plan_object(built, monkeypatch, capsys, fake, typed):
    monkeypatch.setattr(constants, "REPO_ROOT", built.root)
    signer_line = signing.allowed_signers_line(built.public)
    fake.seed(constants.SIGNER_KEY, signer_line)
    prompts = typed(PLAN_ID, "yes")

    code, out, err = lock(capsys, built.root, "--key", str(built.key))

    assert code == 0, err
    assert prompts == ["Type the plan id to lock it: ", "Sign and lock? Type yes: "]
    record = json.loads(fake.objects[plan_key()].body)
    locked = plan_module.parse_plan_object(record, study=STUDY, plan_id=PLAN_ID)
    committed = (built.root / PLAN_PATH).read_bytes().decode("utf-8")
    assert locked.raw_text == committed
    assert locked.locked_sha == built.head
    assert locked.plan_sha256 == plan_module.plan_sha256(
        plan_module.parse_plan(committed)
    )
    message = signing.lock_message(STUDY, PLAN_ID, locked.plan_sha256, built.head)
    assert signing.verify(message, locked.signature, signer_line)
    assert locked.client_time_utc == "2027-01-11T15:00:00.000Z"
    # The first line the owner reads names the commit the signature will cover.
    assert out.startswith(f"Locking {STUDY}/{PLAN_ID} at commit {built.head}\n")
    assert "m = 1, forward p <= 0.05\nHoldout: unseen\n" in out
    assert "Unpinned params: data_dir, out_dir, forward\n" in out
    assert out.endswith(f"locked {STUDY}/{PLAN_ID} at 2027-01-11 09:00 CT\n")


def test_lock_signs_the_commit_it_pinned_even_if_head_moves(
    monkeypatch, capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    register_entry(monkeypatch)
    tracks(fake_git, {f"{CODE}load.py": "x = 1\n", ENTRY: "y = 2\n"})
    heads = iter([SHA, MOVED, MOVED])
    fake_git.answers["rev-parse"] = lambda args: f"{next(heads)}\n".encode()
    typed(PLAN_ID, "yes")

    code, _, err = lock(capsys, checkout_dir)

    assert code == 0, err
    assert fake_git.commands() == [
        "rev-parse",
        "show",
        "fetch",
        "merge-base",
        "ls-tree",
        "status",
        "cat-file",
        "cat-file",
        "cat-file",
    ]
    later = [args for args, _ in fake_git.calls[1:]]
    assert not any("HEAD" in word for args in later for word in args)
    for command in ("show", "merge-base", "ls-tree"):
        [args] = [args for args in later if args[0] == command]
        assert any(word == SHA or word.startswith(f"{SHA}:") for word in args)
    # FakeGit lists the same files whatever it is asked for, so pin what `lock` asks
    # ls-tree for: the plan, its code and the study's entry files.
    [listing] = [args for args in later if args[0] == "ls-tree"]
    assert listing[listing.index("--") + 1 :] == (PLAN_PATH, CODE, ENTRY)
    # The forward check, then each scanned file's bytes, all at the pinned commit.
    assert [args for args in later if args[0] == "cat-file"] == [
        ("cat-file", "-e", f"{SHA}:{FORWARD}"),
        ("cat-file", "blob", f"{SHA}:{CODE}load.py"),
        ("cat-file", "blob", f"{SHA}:{ENTRY}"),
    ]
    assert dict((args[0], timeout) for args, timeout in fake_git.calls)["fetch"] == 120
    record = json.loads(fake.objects[plan_key()].body)
    assert record["locked_sha"] == SHA
    [(message, key_path)] = signed
    assert message == signing.lock_message(STUDY, PLAN_ID, record["plan_sha256"], SHA)
    # With no --key it is the default, under this test's own home folder.
    assert key_path == Path(os.environ["HOME"]) / ".ssh" / "research_lock"


# ── lock: each check, in its order ──────────────────────────────────────────


def refused(
    capsys: pytest.CaptureFixture[str],
    fake: FakeS3,
    root: Path,
    signed: list[tuple[bytes, Path]],
    *more: str,
) -> str:
    """A `lock` that must exit 1 having signed and written nothing: its stderr."""
    code, _, err = lock(capsys, root, *more)
    assert code == 1, err
    assert signed == []
    assert puts(fake) == []
    return err


def test_lock_refuses_a_committed_text_that_differs_from_the_file(
    capsys, fake, signed, fake_git, checkout_dir
):
    fake_git.answers["show"] = plan_text(question="An older question?").encode()

    err = refused(capsys, fake, checkout_dir, signed)

    assert "differs from its committed text" in err


def test_lock_refuses_a_plan_file_that_is_not_committed(
    capsys, fake, signed, fake_git, checkout_dir
):
    fake_git.answers["show"] = cli._GitFailed("git show failed: made up", 128)

    err = refused(capsys, fake, checkout_dir, signed)

    assert "is not committed" in err and "git show failed: made up" in err


@pytest.mark.parametrize(
    "secret, change",
    [
        # Only in the file's text, which the object stores.
        ("made-up-secret-value", lambda text: text + "# made-up-secret-value\n"),
        # Only in the parsed plan: the file folds it over two lines.
        (
            "made-up secret phrase",
            lambda text: text.replace(
                "question: QUESTION\n",
                "question: >-\n  a made-up\n  secret phrase\n",
            ),
        ),
    ],
)
def test_a_plan_holding_a_secret_value_is_refused_before_signing(
    secret, change, monkeypatch, capsys, fake, signed, fake_git, checkout_dir
):
    text = change(plan_text(question="QUESTION"))
    lay_out(checkout_dir, text)
    monkeypatch.setattr(
        "research_ledger.redact.secret_values", lambda: {secret: "MADE_UP_VARIABLE"}
    )

    code, out, err = lock(capsys, checkout_dir)

    assert code == 1
    assert "MADE_UP_VARIABLE" in err
    assert secret not in out + err
    assert fake_git.commands() == ["rev-parse", "show"]
    assert signed == [] and puts(fake) == []


def test_lock_exits_1_when_git_fetch_fails(
    capsys, fake, signed, fake_git, checkout_dir
):
    fake_git.answers["fetch"] = cli._GitFailed(
        "git fetch failed (exit 128): fatal: made-up remote is unreachable", 128
    )

    err = refused(capsys, fake, checkout_dir, signed)

    assert "fatal: made-up remote is unreachable" in err
    assert fake_git.commands()[-1] == "fetch"


def test_lock_refuses_head_not_on_origin_main(
    built, tmp_path, monkeypatch, capsys, fake, signed
):
    repo = copy_of(built, tmp_path)
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "not pushed")
    monkeypatch.setattr(constants, "REPO_ROOT", repo)

    err = refused(capsys, fake, repo, signed)

    assert "is not on origin/main" in err


def test_lock_names_git_when_the_ancestry_check_itself_fails(
    capsys, fake, signed, fake_git, checkout_dir
):
    fake_git.answers["merge-base"] = cli._GitFailed("git merge-base broke", 128)

    err = refused(capsys, fake, checkout_dir, signed)

    assert "git merge-base broke" in err
    assert "is not on origin/main" not in err


@pytest.mark.parametrize("path", [CODE, "ml/src/lock_extra.py"])
def test_lock_refuses_a_code_path_that_is_not_tracked(
    path, capsys, fake, signed, fake_git, checkout_dir
):
    lay_out(checkout_dir, plan_text(code=[path]))
    fake_git.answers["ls-tree"] = f"{PLAN_PATH}\0".encode()

    err = refused(capsys, fake, checkout_dir, signed)

    assert f"{path} is not tracked" in err


def test_lock_refuses_a_dirty_code_path(capsys, fake, signed, fake_git, checkout_dir):
    changed = f"1 .M N... 100644 100644 100644 {SHA} {SHA} {CODE}load.py"
    fake_git.answers["status"] = f"# branch.oid {SHA}\n{changed}\n".encode()

    err = refused(capsys, fake, checkout_dir, signed)

    # git's line is shown as a line of its own, and its header is not a change.
    assert f"\n{changed}" in err and "# branch" not in err
    [args] = [args for args, _ in fake_git.calls if args[0] == "status"]
    assert args[args.index("--") + 1 :] == (PLAN_PATH, CODE, CALENDAR)
    # A config with status.showUntrackedFiles=no would hide a new file under a
    # code folder, and the lock would pass without it.
    assert "--untracked-files=all" in args


def status_for_the_calendar(
    line: str,
) -> Callable[[tuple[str, ...]], bytes]:
    """`git status` with `line` for the holiday table, which git prints only when
    a pathspec asks for that file."""

    def status(args: tuple[str, ...]) -> bytes:
        asked = args[args.index("--") + 1 :]
        changed = [line] if CALENDAR in asked else []
        return "\n".join([f"# branch.oid {SHA}", *changed, ""]).encode()

    return status


@pytest.mark.parametrize(
    "line",
    [
        pytest.param(
            f"1 .M N... 100644 100644 100644 {SHA} {SHA} {CALENDAR}", id="modified"
        ),
        pytest.param(f"? {CALENDAR}", id="untracked"),
    ],
)
def test_lock_refuses_a_holiday_table_that_is_not_clean(
    line, capsys, fake, signed, fake_git, checkout_dir
):
    fake_git.answers["status"] = status_for_the_calendar(line)

    err = refused(capsys, fake, checkout_dir, signed)

    assert "must be clean" in err and f"\n{line}" in err


def test_lock_takes_a_clean_holiday_table(
    capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    typed(PLAN_ID, "yes")

    code, _, err = lock(capsys, checkout_dir)

    assert code == 0, err
    [args] = [args for args, _ in fake_git.calls if args[0] == "status"]
    assert CALENDAR in args[args.index("--") + 1 :]


def test_lock_refuses_a_table_edited_but_not_committed(
    built, tmp_path, monkeypatch, capsys, fake, signed
):
    repo = copy_of(built, tmp_path)
    table = (repo / CALENDAR).read_text(encoding="utf-8")
    write(repo / CALENDAR, table + "# extended, not committed\n")
    monkeypatch.setattr(constants, "REPO_ROOT", repo)

    err = refused(capsys, fake, repo, signed)

    assert "must be clean" in err and CALENDAR in err


@pytest.mark.parametrize(
    "status",
    [f"# branch.oid {MOVED}\n# branch.head main\n", "# branch.head main\n", ""],
    ids=["moved", "no-oid", "empty"],
)
def test_lock_refuses_when_head_is_not_at_the_pinned_commit(
    status, capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    # Nothing is listed as changed: against another HEAD that proves nothing.
    fake_git.answers["status"] = status.encode()
    typed(PLAN_ID, "yes")

    err = refused(capsys, fake, checkout_dir, signed)

    assert f"HEAD is no longer at {SHA[:12]}" in err


def test_lock_stores_the_committed_text_not_the_crlf_file_on_disk(
    capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    committed = plan_text()
    fake_git.answers["show"] = committed.encode()
    (checkout_dir / PLAN_PATH).write_bytes(committed.replace("\n", "\r\n").encode())
    typed(PLAN_ID, "yes")

    code, _, err = lock(capsys, checkout_dir)

    assert code == 0, err
    record = json.loads(fake.objects[plan_key()].body)
    locked = plan_module.parse_plan_object(record, study=STUDY, plan_id=PLAN_ID)
    assert locked.raw_text == committed


@pytest.mark.parametrize("command", ["init-signer", "lock"])
def test_a_failed_write_exits_2_and_reports_no_success(
    command, monkeypatch, capsys, fake, signed, fake_git, checkout_dir, typed, tmp_path
):
    error = client_error(500, "InternalError", "PutObject")
    fake.fail_next("put_object", error, times=99)

    if command == "lock":
        fake.seed(constants.SIGNER_KEY, signing.allowed_signers_line(public_key()))
        typed(PLAN_ID, "yes")
        key, (code, out, err) = plan_key(), lock(capsys, checkout_dir)
    else:
        monkeypatch.setattr(
            "research_ledger.signing.fingerprint", lambda line: "SHA256:made-up"
        )
        (tmp_path / "k.pub").write_text(public_key(), encoding="utf-8")
        key = constants.SIGNER_KEY
        code, out, err = run(capsys, "init-signer", "--key", str(tmp_path / "k"))

    assert code == 2
    assert "locked " not in out and "written " not in out
    assert key in err
    assert key not in fake.objects


@pytest.mark.parametrize("answer", ["unavailable", "missing"])
def test_a_lock_whose_time_cannot_be_read_still_says_locked(
    answer,
    monkeypatch,
    capsys,
    fake,
    ledger_store,
    signer,
    signed,
    fake_git,
    checkout_dir,
    typed,
):
    look = ledger_store.head

    def head(key):
        if key != plan_key() or key not in fake.objects:
            return look(key)
        if answer == "missing":
            return None
        raise store.LedgerUnavailable("made up: the lookup failed")

    monkeypatch.setattr(ledger_store, "head", head)
    typed(PLAN_ID, "yes")

    code, out, err = lock(capsys, checkout_dir)

    assert code == 0, err
    assert plan_key() in fake.objects
    assert out.endswith(f"locked {STUDY}/{PLAN_ID}; its lock time could not be read\n")


def test_lock_refuses_without_forward_py(capsys, fake, signed, fake_git, checkout_dir):
    fake_git.answers["cat-file"] = cli._GitFailed("git cat-file failed", 128)

    err = refused(capsys, fake, checkout_dir, signed)

    assert f"has no {FORWARD}" in err and "lock at the tip of main" in err
    assert "Phase" not in err
    assert fake_git.calls[-1][0] == ("cat-file", "-e", f"{SHA}:{FORWARD}")


# ── lock: the study files import everything at the top ──────────────────────


@pytest.fixture
def no_store(monkeypatch: pytest.MonkeyPatch) -> None:
    """The refusals of the import rule end before the ledger is opened."""
    monkeypatch.setattr("research_ledger.store.open_store", _never)


@pytest.mark.parametrize(
    "source, problem",
    [
        pytest.param("def f():\n    import x\n", "2: imports x inside f", id="import"),
        pytest.param(
            "class C:\n    def m(self):\n        from x import y\n",
            "3: imports x inside m",
            id="from-in-a-method",
        ),
        pytest.param(
            "async def go():\n    import x\n",
            "2: imports x inside go",
            id="async-def",
        ),
        pytest.param(
            "def f():\n    importlib.import_module('x')\n",
            "2: imports x inside f",
            id="import-module",
        ),
        pytest.param(
            "def f():\n    def g():\n        __import__('x')\n",
            "3: imports x inside g",
            id="nested",
        ),
        pytest.param(
            "load = lambda: import_module('x')\n",
            "1: imports x inside a lambda",
            id="lambda",
        ),
        pytest.param(
            'if __name__ == "__main__":\n    with research_run("s"):\n        pass\n',
            "2: opens research_run outside a function",
            id="run-in-main-block",
        ),
        pytest.param(
            "def f():\n    @importlib.import_module('x').wrap\n"
            "    def g():\n        pass\n",
            "2: imports x inside f",
            id="decorator-of-a-nested-def",
        ),
    ],
)
def test_lock_refuses_an_import_in_a_function_or_an_early_run(
    source, problem, capsys, fake, signed, fake_git, checkout_dir, no_store
):
    tracks(fake_git, {f"{CODE}load.py": source})

    err = refused(capsys, fake, checkout_dir, signed)

    assert "lock refused: " in err
    assert f"\n{CODE}load.py:{problem}\n" in err


def test_lock_lists_the_problems_of_every_file_sorted(
    capsys, fake, signed, fake_git, checkout_dir, no_store
):
    late = "def f():\n    import {}\n"
    tracks(fake_git, {f"{CODE}b.py": late.format("y"), f"{CODE}a.py": late.format("x")})

    err = refused(capsys, fake, checkout_dir, signed)

    assert err.endswith(
        f"\n{CODE}a.py:2: imports x inside f\n{CODE}b.py:2: imports y inside f\n"
    )


@pytest.mark.parametrize(
    "count, more", [(20, None), (21, "and 1 more"), (25, "and 5 more")]
)
def test_lock_shows_twenty_problems_and_counts_the_rest(
    count, more, capsys, fake, signed, fake_git, checkout_dir, no_store
):
    source = "def f():\n" + "".join(f"    import m{i:02}\n" for i in range(count))
    tracks(fake_git, {f"{CODE}load.py": source})

    err = refused(capsys, fake, checkout_dir, signed)

    listed = err.splitlines()[1:]  # after the line that says why
    shown = [f"{CODE}load.py:{i + 2}: imports m{i:02} inside f" for i in range(20)]
    assert listed == shown + ([more] if more else [])


@pytest.mark.parametrize(
    "files",
    [
        pytest.param(
            {
                f"{CODE}load.py": "try:\n    import x\n"
                "except ImportError:\n    x = None\n"
            },
            id="try-except",
        ),
        pytest.param(
            {
                f"{CODE}load.py": "if TYPE_CHECKING:\n    import x\n"
                'if __name__ == "__main__":\n    import y\n'
            },
            id="type-checking-and-main",
        ),
        pytest.param({f"{CODE}load.py": "class C:\n    import x\n"}, id="class-body"),
        pytest.param(
            {
                f"{CODE}load.py": "@importlib.import_module('x').wrap\n"
                "def f(m=__import__('y')):\n    return m\n"
            },
            id="decorator-and-default",
        ),
        pytest.param(
            {f"{CODE}load.py": "module = importlib.import_module(name)\n"},
            id="module-level-import-module",
        ),
        pytest.param({f"{CODE}load.py": b"\xef\xbb\xbfimport x\n"}, id="bom"),
    ],
)
def test_lock_takes_load_time_imports(
    files, capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    tracks(fake_git, files)
    typed(PLAN_ID, "yes")

    code, _, err = lock(capsys, checkout_dir)

    assert code == 0, err
    assert puts(fake) == [plan_key()]
    assert blobs_read(fake_git) == list(files)  # so the file was scanned


def test_lock_skips_a_file_that_is_not_python(
    capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    late = "def f():\n    import x\n"
    tracks(fake_git, {f"{CODE}load.py": "x = 1\n", f"{CODE}panel.ts": late})
    typed(PLAN_ID, "yes")

    code, _, err = lock(capsys, checkout_dir)

    assert code == 0, err
    assert blobs_read(fake_git) == [f"{CODE}load.py"]


@pytest.mark.parametrize(
    "name", [f"{CODE}deep/er.py", ENTRY], ids=["under-a-folder", "entry-file"]
)
def test_lock_scans_every_code_file_and_every_entry_file(
    name, monkeypatch, capsys, fake, signed, fake_git, checkout_dir, no_store
):
    register_entry(monkeypatch)
    late = "def f():\n    import x\n"
    tracks(fake_git, {f"{CODE}load.py": "x = 1\n", ENTRY: "y = 2\n", name: late})

    err = refused(capsys, fake, checkout_dir, signed)

    assert f"\n{name}:2: imports x inside f\n" in err


def test_lock_refuses_an_entry_file_that_is_not_tracked(
    monkeypatch, capsys, fake, signed, fake_git, checkout_dir, no_store
):
    register_entry(monkeypatch)
    tracks(fake_git, {f"{CODE}load.py": "x = 1\n"})

    err = refused(capsys, fake, checkout_dir, signed)

    assert f"{ENTRY} is not tracked at {SHA[:12]}" in err


def test_lock_refuses_a_dirty_entry_file_before_it_scans(
    monkeypatch, capsys, fake, signed, fake_git, checkout_dir, no_store
):
    register_entry(monkeypatch)
    tracks(fake_git, {f"{CODE}load.py": "x = 1\n", ENTRY: "y = 2\n"})
    changed = f"1 .M N... 100644 100644 100644 {SHA} {SHA} {ENTRY}"
    fake_git.answers["status"] = f"# branch.oid {SHA}\n{changed}\n".encode()

    err = refused(capsys, fake, checkout_dir, signed)

    assert "the study's entry files must be clean" in err and f"\n{changed}" in err
    [args] = [args for args, _ in fake_git.calls if args[0] == "status"]
    assert args[args.index("--") + 1 :] == (PLAN_PATH, CODE, ENTRY, CALENDAR)
    assert blobs_read(fake_git) == []


@pytest.mark.parametrize(
    "source, line",
    [
        pytest.param(b"def (:\n", "1", id="syntax"),
        pytest.param(b"a = 1\x00\n", "unknown", id="nul-byte"),
        pytest.param(
            b"a = " + b"-" * 200_000 + b"1\n", "unknown", id="parser-overflow"
        ),
        pytest.param(b"a = 1" + b"+1" * 200_000 + b"\n", "unknown", id="too-deep"),
    ],
)
def test_lock_refuses_a_file_that_does_not_parse(
    source, line, capsys, fake, signed, fake_git, checkout_dir, no_store
):
    tracks(fake_git, {f"{CODE}load.py": source})

    err = refused(capsys, fake, checkout_dir, signed)

    assert f"\n{CODE}load.py cannot be parsed (line {line})\n" in err
    assert "Traceback" not in err


def test_lock_exits_1_when_git_cannot_give_a_file(
    capsys, fake, signed, fake_git, checkout_dir, no_store
):
    def cat_file(args: tuple[str, ...]) -> bytes:
        if args[1] == "blob":
            raise cli._GitFailed("git cat-file failed (exit 128): made up", 128)
        return b""

    fake_git.answers["cat-file"] = cat_file

    err = refused(capsys, fake, checkout_dir, signed)

    assert "git cat-file failed (exit 128): made up" in err


def test_a_module_name_cannot_drive_the_terminal(
    capsys, fake, signed, fake_git, checkout_dir, no_store
):
    # The file's text holds the escape `\x1b`: the constant is a real ESC.
    source = "def f():\n    import_module('\\x1b[2Kx')\n"
    tracks(fake_git, {f"{CODE}load.py": source})

    err = refused(capsys, fake, checkout_dir, signed)

    assert f"{CODE}load.py:2: imports \\x1b[2Kx inside f\n" in err
    assert "\x1b" not in err


def test_a_second_lock_of_the_same_id_is_refused(
    capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    typed(PLAN_ID, "yes", PLAN_ID, "yes")

    first = lock(capsys, checkout_dir)
    second = lock(capsys, checkout_dir)

    assert (first[0], second[0]) == (0, 1), first[2]
    assert "already locked" in second[2]
    assert puts(fake) == [plan_key()]
    assert len(signed) == 1


@pytest.mark.parametrize("study, expected", [(STUDY, 0), (OTHER, 1)])
def test_lock_finds_a_superseded_plan_in_its_own_study_only(
    study, expected, capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    seed_plan(fake, study=study, plan_id="old-v1")
    lay_out(
        checkout_dir,
        plan_text(supersedes="old-v1", why_superseded="a made-up fix"),
    )
    typed(PLAN_ID, "yes")

    code, _, err = lock(capsys, checkout_dir)

    assert code == expected, err
    assert puts(fake) == ([plan_key()] if expected == 0 else [])
    assert ("names no plan object" in err) == (expected == 1)


@pytest.mark.parametrize(
    "now",
    [
        datetime(2027, 1, 8, 15, 0, tzinfo=UTC),  # the holdout's last day
        datetime(2027, 1, 9, 3, 0, tzinfo=UTC),  # still the 8th in New York
    ],
)
def test_lock_refuses_a_window_that_reaches_the_lock_day(
    now, monkeypatch, capsys, fake, signed, fake_git, checkout_dir
):
    monkeypatch.setattr("research_ledger.cli._now", lambda: now)

    err = refused(capsys, fake, checkout_dir, signed)

    assert "windows.holdout.end" in err and "2027-01-08" in err


@pytest.mark.parametrize(
    "holdout, tune, why",
    [
        (
            (date(2024, 1, 2), date(2024, 1, 31)),
            (date(2023, 10, 2), date(2023, 12, 29)),
            "windows.holdout: the session calendar cannot cover it",
        ),
        ((date(2027, 1, 4), date(2027, 1, 7)), TUNE, "4 NYSE sessions, fewer than"),
    ],
)
def test_lock_refuses_a_holdout_the_calendar_cannot_fill(
    holdout, tune, why, capsys, fake, signed, fake_git, checkout_dir
):
    lay_out(checkout_dir, plan_text(holdout=holdout, tune=tune))

    err = refused(capsys, fake, checkout_dir, signed)

    assert why in err


def test_lock_takes_a_plan_with_no_holdout(
    capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    lay_out(checkout_dir, plan_text(holdout=None))
    typed(PLAN_ID, "yes")

    code, out, err = lock(capsys, checkout_dir)

    assert code == 0, err
    assert "Holdout: n/a\n" in out


# The holiday table ends with 2028. A lock before Thu 2028-09-07 opens leaves 80
# sessions in it, the 2 x n_sessions a set of the template's 40 may walk. 13:30
# UTC is 09:30 in New York.
EVENING_BEFORE = datetime(2028, 9, 6, 21, 0, tzinfo=UTC)
BEFORE_THE_OPEN = datetime(2028, 9, 7, 13, 29, tzinfo=UTC)
AT_THE_OPEN = datetime(2028, 9, 7, 13, 30, tzinfo=UTC)
AFTER_THE_CLOSE = datetime(2028, 9, 7, 21, 0, tzinfo=UTC)


def with_n_sessions(n_sessions: int) -> str:
    data = yaml.safe_load(plan_text())
    data["windows"]["forward"]["n_sessions"] = n_sessions
    return yaml.safe_dump(data, sort_keys=False)


@pytest.mark.parametrize(
    "now", [EVENING_BEFORE, BEFORE_THE_OPEN], ids=["evening-before", "before-the-open"]
)
def test_lock_takes_a_plan_the_holiday_table_has_room_for(
    now, monkeypatch, capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    monkeypatch.setattr("research_ledger.cli._now", lambda: now)
    typed(PLAN_ID, "yes")

    code, _, err = lock(capsys, checkout_dir)

    assert code == 0, err


@pytest.mark.parametrize(
    "now, text, left, needed",
    [
        pytest.param(AT_THE_OPEN, plan_text(), 79, 80, id="at-the-open"),
        pytest.param(AFTER_THE_CLOSE, plan_text(), 79, 80, id="after-the-close"),
        pytest.param(
            AFTER_THE_CLOSE, plan_text(holdout=None), 79, 80, id="with-no-holdout"
        ),
        pytest.param(BEFORE_THE_OPEN, with_n_sessions(50), 80, 100, id="a-longer-set"),
        pytest.param(
            datetime(2029, 1, 2, 15, 0, tzinfo=UTC),
            plan_text(),
            0,
            80,
            id="a-year-past-the-table",
        ),
    ],
)
def test_lock_refuses_a_plan_the_holiday_table_has_no_room_for(
    now, text, left, needed, monkeypatch, capsys, fake, signed, fake_git, checkout_dir
):
    monkeypatch.setattr("research_ledger.cli._now", lambda: now)
    lay_out(checkout_dir, text)

    err = refused(capsys, fake, checkout_dir, signed)

    assert (
        f"windows.forward: the holiday table ({CALENDAR}) ends in 2028 and holds "
        f"only {left} sessions after the lock, fewer than the {needed} a forward "
        "set may walk" in err
    )
    assert "extend the table on main before this plan is locked" in err


def test_lock_refuses_with_no_signer_stored(
    capsys, fake, signed, fake_git, checkout_dir
):
    err = refused(capsys, fake, checkout_dir, signed)

    assert "run init-signer" in err


# ── lock: the other plans, and what it shows ────────────────────────────────


def test_lock_refuses_while_a_verified_plan_is_unreadable(
    capsys, fake, signer, signed, fake_git, checkout_dir
):
    seed_plan(fake, study=OTHER, plan_id="broken-v1", plan_sha256="0" * 64)

    err = refused(capsys, fake, checkout_dir, signed)

    assert plan_key(OTHER, "broken-v1") in err
    assert "plan_sha256" in err


def test_lock_ignores_an_unsigned_plan_object(
    capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    nine = plan_text(
        plan_id="junk-v1",
        forward_candidates=9,
        variants={"space": {"k": [1]}, "max_variants": 9},
    )
    seed_plan(fake, plan_id="junk-v1", text=nine, signature=BAD_SIGNATURE)
    seed_plan(fake, study=OTHER, plan_id="junk-v2", signature=BAD_SIGNATURE)
    typed(PLAN_ID, "yes")

    code, out, err = lock(capsys, checkout_dir)

    assert code == 0, err
    assert "m = 1, forward p <= 0.05\n" in out
    assert "Plan objects that do not count (ignored: they block nothing):\n" in out
    for key in (plan_key(plan_id="junk-v1"), plan_key(OTHER, "junk-v2")):
        assert f"  {key}: FAILED (the stored signer rejected it)\n" in out
    assert (
        "- m may be understated, a holdout shown `unseen` may have been seen, and a "
        "historical `pass` may really be a `capped-pass`: 2 plan object(s) that do "
        'not count could belong to a family here (see "Plan objects that do not '
        'count")\n'
    ) in out
    assert puts(fake) == [plan_key()]


def test_lock_shows_the_family_the_plan_joins_and_why_its_holdout_is_seen(
    capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    related = plan_text(OTHER, "earlier-v1", related_studies=[STUDY])
    seed_plan(fake, study=OTHER, plan_id="earlier-v1", text=related)
    run_id = "20270106T150000000Z-aaaaaaaa"
    folder = f"{constants.RUNS_PREFIX}{STUDY}/{run_id}/"
    window = {"start": "2027-01-05", "end": "2027-01-06"}
    fake.seed(folder + "start.json", canonical({"mode": "exploratory"}))
    fake.seed(
        folder + "finish.json",
        canonical({"status": "ok", "observed_window": window, "modules": {}}),
    )
    typed(PLAN_ID, "no")

    code, out, _ = lock(capsys, checkout_dir)

    assert code == 1
    assert (
        "The family this plan would join, in lock order:\n"
        f"  {OTHER}/earlier-v1: 1 forward candidate(s), locked 2027-01-04 09:00 CT\n"
        f"  {STUDY}/{PLAN_ID}: 1 forward candidate(s), this plan, not yet locked\n"
        "m = 2, forward p <= 0.025\n"
        "Holdout: seen\n"
        f"  - run `{run_id}` (`{STUDY}`, `exploratory`) read `2027-01-05..2027-01-06`\n"
    ) in out
    assert signed == [] and puts(fake) == []


# ── lock: from the owner's answer to the write ──────────────────────────────


@pytest.mark.parametrize(
    "lines", [("exit-rules-v2", "yes"), (PLAN_ID, "y"), (PLAN_ID,), ()]
)
def test_lock_refuses_a_mistyped_plan_id_and_a_missing_yes(
    lines, capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    typed(*lines)

    err = refused(capsys, fake, checkout_dir, signed)

    assert "nothing was signed or written" in err


def test_a_signature_the_stored_signer_rejects_writes_nothing(
    built, capsys, fake, signer, fake_git, checkout_dir, typed
):
    typed(PLAN_ID, "yes")  # the stored signer is another key than --key's

    code, _, err = lock(capsys, checkout_dir, "--key", str(built.key))

    assert code == 1
    assert "the stored signer rejects this signature" in err
    assert puts(fake) == [] and plan_key() not in fake.objects


@pytest.mark.parametrize("step", ["sign", "verify"])
def test_a_signing_failure_exits_1_and_writes_nothing(
    step, monkeypatch, capsys, fake, signer, fake_git, checkout_dir, typed
):
    def fails(*asked):
        raise signing.SigningError("made up: did not sign")

    # A wrong or cancelled passphrase fails `sign`; a broken ssh-keygen, either.
    monkeypatch.setattr("research_ledger.signing.sign", lambda *asked: FAKE_SIGNATURE)
    monkeypatch.setattr("research_ledger.signing.verify", _never)
    monkeypatch.setattr(f"research_ledger.signing.{step}", fails)
    typed(PLAN_ID, "yes")

    code, _, err = lock(capsys, checkout_dir)

    assert code == 1
    assert "made up: did not sign" in err
    assert puts(fake) == []
    assert plan_key() not in fake.objects


def test_lock_refuses_an_object_redaction_would_change(
    monkeypatch, capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    monkeypatch.setattr(
        "research_ledger.redact.secret_values",
        lambda: {FAKE_SIGNATURE[:12]: "MADE_UP_TOKEN"},
    )
    typed(PLAN_ID, "yes")

    code, out, err = lock(capsys, checkout_dir)

    assert code == 1
    assert "redaction would change the object's signature field(s)" in err
    assert FAKE_SIGNATURE[:12] not in out + err
    assert len(signed) == 1 and puts(fake) == []


# ── what reaches the terminal ───────────────────────────────────────────────


def test_a_plans_own_text_cannot_drive_the_preview(
    capsys, fake, signer, signed, fake_git, checkout_dir, typed
):
    # Cursor up, erase the line and print another: over the `m` the owner reads.
    forged = "data_dir\x1b[3A\x1b[2K\r\nm = 1, forward p <= 0.05"
    lay_out(checkout_dir, plan_text(unpinned_params=[forged]))
    typed()

    code, out, _ = lock(capsys, checkout_dir)

    assert code == 1
    assert (
        "Unpinned params: data_dir\\x1b[3A\\x1b[2K\\x0d\\x0am = 1, forward p <= 0.05\n"
    ) in out
    assert "\x1b" not in out and "\r" not in out
    assert out.count("\nm = ") == 1


@pytest.mark.parametrize(
    "error, exit_code",
    [
        (cli._GitFailed("git fetch failed: \x1b[2Kremote says\r", 128), 1),
        (store.LedgerConflict("made up: \x1b[2Kremote says\r"), 1),
        (store.LedgerUnavailable("made up: \x1b[2Kremote says\r"), 2),
    ],
    ids=["ledger-error", "conflict", "unavailable"],
)
def test_an_error_cannot_drive_the_terminal(
    error, exit_code, capsys, fake, signed, fake_git, checkout_dir
):
    fake_git.answers["fetch"] = error

    code, _, err = lock(capsys, checkout_dir)

    assert code == exit_code
    assert "\\x1b[2Kremote says\\x0d" in err
    assert "\x1b" not in err and "\r" not in err


@pytest.mark.parametrize("command", ["lock", "checkout"])
def test_an_unreadable_plans_reason_cannot_drive_the_terminal(
    command, capsys, fake, signer, signed, fake_git, checkout_dir
):
    # A key the parser does not know, named in the reason as it is written.
    forged = plan_text(plan_id="broken-v1") + '"\\e[2Kforged\\rkey": 1\n'
    seed_plan(fake, plan_id="broken-v1", raw_text=forged)

    if command == "lock":
        code, _, err = lock(capsys, checkout_dir)
    else:
        code, _, err = run(capsys, "checkout", STUDY, "broken-v1")

    assert code == 1
    assert "\\x1b[2Kforged\\x0dkey: unknown key" in err
    assert "\x1b" not in err and "\r" not in err


def test_checkout_escapes_the_folder_it_prints(
    monkeypatch, capsys, fake, signer, signed, fake_git, tmp_path
):
    main = tmp_path / "ma\x1bin"
    monkeypatch.setattr("research_ledger.envfiles._main_checkout", lambda root: main)
    seed_plan(fake)

    code, out, err = run(capsys, "checkout", STUDY, PLAN_ID)

    assert code == 0, err
    assert out.count("ma\\x1bin") == 2  # the worktree and the main folder
    assert "\x1b" not in out


# ── the git helper ──────────────────────────────────────────────────────────


def test_git_run_carries_gits_message_without_a_secret(monkeypatch):
    asked: dict[str, Any] = {}

    def answer(argv, **kwargs):
        asked.update(kwargs, argv=argv)
        kwargs["stderr"].write(b"fatal: made-up-secret-value refused\n")
        return subprocess.CompletedProcess(argv, 128)

    monkeypatch.setattr(cli.subprocess, "run", answer)
    monkeypatch.setattr(
        "research_ledger.redact.secret_values",
        lambda: {"made-up-secret-value": "MADE_UP_VARIABLE"},
    )

    with pytest.raises(cli._GitFailed) as failed:
        cli._git_run("fetch", "origin", timeout=120)

    assert str(failed.value) == (
        "git fetch failed (exit 128): fatal: [redacted:MADE_UP_VARIABLE] refused"
    )
    assert failed.value.returncode == 128
    assert asked["argv"] == ["git", "-C", str(constants.REPO_ROOT), "fetch", "origin"]
    assert (asked["timeout"], asked["stdin"]) == (120, subprocess.DEVNULL)


@pytest.mark.parametrize(
    "error, message",
    [
        (
            subprocess.TimeoutExpired("git", 120),
            "git fetch did not answer within 120 s",
        ),
        (FileNotFoundError(), "git could not be started"),
    ],
)
def test_git_run_names_git_when_it_gives_no_answer(error, message, monkeypatch):
    def fail(argv, **kwargs):
        raise error

    monkeypatch.setattr(cli.subprocess, "run", fail)

    with pytest.raises(cli._GitFailed, match=re.escape(message)):
        cli._git_run("fetch", "origin", timeout=120)


# ── checkout ────────────────────────────────────────────────────────────────


def worktree_of(root: Path) -> Path:
    return root / ".worktrees" / f"research.{STUDY}.{PLAN_ID}"


def porcelain(path: Path, head: str, *, locked: bool) -> bytes:
    """One entry of `git worktree list --porcelain`."""
    lines = [f"worktree {path.as_posix()}", f"HEAD {head}", "detached"]
    if locked:
        lines.append("locked made up")
    return ("\n".join(lines) + "\n\n").encode()


def test_checkout_creates_a_locked_detached_worktree(
    built, tmp_path, monkeypatch, capsys, fake, signer, signed
):
    repo = copy_of(built, tmp_path)
    monkeypatch.setattr(constants, "REPO_ROOT", repo)
    seed_plan(fake, locked_sha=built.head)
    target = worktree_of(repo)

    code, out, err = run(capsys, "checkout", STUDY, PLAN_ID)

    assert code == 0, err
    listed = git(repo, "worktree", "list", "--porcelain").strip().split("\n\n")
    [mine] = [entry.splitlines() for entry in listed if target.name in entry]
    where = Path(mine[0].removeprefix("worktree "))
    assert where.resolve() == target.resolve()
    assert where.resolve().is_relative_to(tmp_path.resolve())
    assert mine[1:] == [
        f"HEAD {built.head}",
        "detached",
        f"locked research plan {STUDY}/{PLAN_ID}: keep while the plan is open",
    ]
    assert (target / CODE / "load.py").is_file()
    assert str(target) in out
    assert f"ml/data/ and the venvs live in the main folder, {repo}" in out

    again = run(capsys, "checkout", STUDY, PLAN_ID)
    assert again[0] == 0, again[2]
    assert str(target) in again[1]

    seed_plan(fake, locked_sha=built.head, signature=BAD_SIGNATURE)
    tampered = run(capsys, "checkout", STUDY, PLAN_ID)
    assert tampered[:2] == (1, "")
    assert "the stored signer rejected it" in tampered[2]
    assert puts(fake) == []


def test_checkout_builds_the_worktree_under_the_main_checkout(
    monkeypatch, capsys, fake, signer, signed, fake_git, tmp_path
):
    main = tmp_path / "main"
    monkeypatch.setattr("research_ledger.envfiles._main_checkout", lambda root: main)
    seed_plan(fake)

    code, out, err = run(capsys, "checkout", STUDY, PLAN_ID)

    assert code == 0, err
    add = fake_git.calls[0][0]
    assert add == ("worktree", "add", "--detach", str(worktree_of(main)), SHA)
    assert f"the venvs live in the main folder, {main}" in out


def test_checkout_refuses_a_worktree_at_another_commit(
    capsys, fake, signer, signed, fake_git, tmp_path
):
    target = worktree_of(tmp_path / "checkout")
    target.mkdir(parents=True)
    fake_git.answers["worktree"] = porcelain(target, MOVED, locked=True)
    seed_plan(fake)

    code, out, err = run(capsys, "checkout", STUDY, PLAN_ID)

    assert (code, out) == (1, "")
    assert MOVED[:12] in err and SHA[:12] in err
    assert [args[1] for args, _ in fake_git.calls] == ["list"]


@pytest.mark.parametrize("locked, asked", [(True, ["list"]), (False, ["list", "lock"])])
def test_checkout_keeps_a_worktree_already_at_the_locked_commit(
    locked, asked, capsys, fake, signer, signed, fake_git, tmp_path
):
    target = worktree_of(tmp_path / "checkout")
    target.mkdir(parents=True)
    fake_git.answers["worktree"] = lambda args: (
        porcelain(target, SHA, locked=locked) if args[1] == "list" else b""
    )
    seed_plan(fake)

    code, out, err = run(capsys, "checkout", STUDY, PLAN_ID)

    assert code == 0, err
    assert str(target) in out
    assert [args[1] for args, _ in fake_git.calls] == asked


@pytest.mark.parametrize(
    "changes, why",
    [
        (None, "no plan object at"),
        ({"plan_sha256": "0" * 64}, "plan_sha256: does not match"),
    ],
)
def test_checkout_refuses_a_missing_or_unreadable_plan_object(
    changes, why, capsys, fake, signer, signed, fake_git
):
    if changes is not None:
        seed_plan(fake, **changes)

    code, out, err = run(capsys, "checkout", STUDY, PLAN_ID)

    assert (code, out) == (1, "")
    assert why in err
    assert fake_git.calls == []
