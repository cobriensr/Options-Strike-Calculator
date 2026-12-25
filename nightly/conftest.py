"""pytest setup.

Lives at the project root (not inside tests/) so it runs before any test
module is collected. Makes `src/` importable as top-level modules, matching
the first entry of the production `PYTHONPATH=/app/src:/app/scripts:/app/ml/src`, and puts
the repo's `scripts/` after it for the shared modules the image copies in
(`_pipeline_retry`, `_tape_reader`), then `ml/src/` for the ones nightly imports from there
(`lottery_weights`). The image copies those too, and its `PYTHONPATH` is src, scripts,
ml/src, the order used here.
Gives every required env var a default so `load_settings()` works unless a test
removes one.

No test may connect to a database (owner rule, 2026-11-04; spec:
docs/superpowers/specs/tests-no-db-2026-11-04.md). psycopg2._connect, where
every psycopg2.connect ends, is replaced with a stub that records the attempt and
raises a BaseException, which an `except Exception` does not swallow. A caller that
swallows it anyway is caught by the session-end check. Tests of code that connects
patch the connect call at the module boundary.
"""

from __future__ import annotations

import ipaddress
import os
import socket
import sys
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parent
_SRC = _ROOT / "src"
if str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))
# After src/ and the installed packages, so a name in scripts/ never shadows either.
_SCRIPTS = _ROOT.parent / "scripts"
if str(_SCRIPTS) not in sys.path:
    sys.path.append(str(_SCRIPTS))
# Last, the order the image has (its Dockerfile `PYTHONPATH`): a name in scripts/ wins over
# one in ml/src/. Without this line a test of a module that imports from ml/src passes only
# when scripts/ added the path first.
_ML_SRC = _ROOT.parent / "ml" / "src"
if str(_ML_SRC) not in sys.path:
    sys.path.append(str(_ML_SRC))

# Forced, not setdefault: a real exported credential must never reach a test.
os.environ["UW_API_KEY"] = "test-key"
os.environ["R2_ACCESS_KEY_ID"] = "test-access-key-id"
os.environ["R2_SECRET_ACCESS_KEY"] = "test-secret-access-key"
os.environ["R2_ENDPOINT_URL"] = "https://example.r2.cloudflarestorage.com"
os.environ["R2_BUCKET_FULLTAPE"] = "test-bucket"
os.environ["DATABASE_URL"] = "postgresql://test:test@localhost/test"

# Every attempt the stub saw. Module state is fine here: it lives for one test process
# and never grows past the attempts of one run.
_attempts: list[str] = []


class DatabaseAccessBlocked(BaseException):
    """A test reached for a real database.

    A BaseException on purpose: the code under test may wrap its connect in
    `except Exception`, which a plain Exception subclass would let swallow the block
    and report a green run.
    """


def _blocked_connect(*args: object, **kwargs: object) -> None:
    # The DSN is not recorded or echoed: it may be a real secret.
    _attempts.append("psycopg2.connect")
    raise DatabaseAccessBlocked("psycopg2.connect: tests must not connect to a database")


try:
    import psycopg2
except ImportError:  # not installed, so there is nothing to block
    pass
else:
    psycopg2._connect = _blocked_connect


def _is_loopback_host(host: object) -> bool:
    if isinstance(host, bytes):  # getaddrinfo takes bytes; ip_address would read them as packed
        host = host.decode("ascii", "replace")
    if host in ("localhost", ""):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _is_loopback(address: object) -> bool:
    if not isinstance(address, tuple) or not address:
        return True  # AF_UNIX paths and the like
    return _is_loopback_host(address[0])


@pytest.fixture(autouse=True)
def _no_real_network(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail loudly on any non-loopback connection or name lookup: tests use respx and moto only.

    The lookup is guarded too: a client resolves a name before it connects, so one that
    reaches the resolver would stall in DNS and its own retries before the connect guard saw it.
    """
    real_connect = socket.socket.connect
    real_connect_ex = socket.socket.connect_ex
    real_getaddrinfo = socket.getaddrinfo

    def _guard(real):
        def wrapper(self, address):
            if not _is_loopback(address):
                raise RuntimeError("test attempted a real network connection")
            return real(self, address)

        return wrapper

    def _guard_lookup(host, *args, **kwargs):
        # A None host asks for the wildcard or loopback addresses and resolves no name.
        if host is not None and not _is_loopback_host(host):
            raise RuntimeError("test attempted a real network connection")
        return real_getaddrinfo(host, *args, **kwargs)

    monkeypatch.setattr(socket.socket, "connect", _guard(real_connect))
    monkeypatch.setattr(socket.socket, "connect_ex", _guard(real_connect_ex))
    monkeypatch.setattr(socket, "getaddrinfo", _guard_lookup)


def _no_env_files() -> list[tuple[str, str]]:
    return []


@pytest.fixture(autouse=True)
def _no_ledger_store(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test reaches the research ledger's bucket or the repo's env files, unless its rig opts in.

    A report step whose script is registered in the ledger starts a run, and the run reads the
    secret values (`os.environ` and the repo's `.env` and `.env.local`) before it opens the
    store. So the env files read as empty here: no nightly test reads the real `.env.local`.
    `open_store` raises `LedgerUnavailable` by name. A test that runs a registered step gives
    itself a store in its own rig, which patches `open_store` after this fixture has run, and
    any other path to a registered step fails with this message. The two child-mode variables
    are deleted, so a shell that set them cannot turn a `research_run` in a test into a child's
    (it would then record nothing).
    """
    from research_ledger import constants as ledger_constants
    from research_ledger.store import LedgerUnavailable

    def no_store() -> None:
        raise LedgerUnavailable("this test has no ledger store")

    monkeypatch.setattr("research_ledger.store.open_store", no_store)
    monkeypatch.setattr("research_ledger.envfiles.read_env_files", _no_env_files)
    monkeypatch.delenv(ledger_constants.PARENT_RUN_ENV, raising=False)
    monkeypatch.delenv(ledger_constants.CHILD_SUMMARY_ENV, raising=False)


@pytest.fixture
def db_block_attempts() -> list[str]:
    """The attempt log. A self-test that provokes a block on purpose deletes its own entries."""
    return _attempts


@pytest.fixture(scope="session", autouse=True)
def _tests_never_reach_a_database():
    """Fail the session if any test attempted a database connect.

    The stub raises in the test that tried, but a caller may swallow that; the log
    still has it.
    """
    yield
    if _attempts:
        pytest.fail(
            f"tests must not connect to a database; this run tried {len(_attempts)} time(s). "
            "Patch the connect call at the module boundary.",
            pytrace=False,
        )
