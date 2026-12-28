"""Configure pytest to find source modules in ml/src/ and cross-test
helpers in ml/tests/, to keep a test run from rewriting tracked files, and
to keep it off every real database and outside host.

The takeit suite (test_takeit_export.py) reuses the synthetic-frame
builder from test_takeit_train.py to avoid duplicating the ~30-line
fixture, so the tests dir needs to be importable as well.

The src modules write to ml/findings.json and ml/plots/ by default, so a
test that forgets to redirect those paths to tmp_path dirties the checkout
without failing. The session guard below catches that.

No test may connect to or write to a real database (owner rule, 2026-11-04;
spec: docs/superpowers/specs/tests-no-db-2026-11-04.md). The src modules
read DATABASE_URL from os.environ and from the repo-root .env FILE
(utils.load_env, which overrides os.environ), so unsetting env vars alone
cannot keep a run off a database.
The block is therefore the connect call itself: this file replaces
psycopg2._connect (and psycopg 3's connect, Connection.connect and
AsyncConnection.connect, and asyncpg.connect / create_pool, when those are
installed) before any test module is imported. psycopg2.connect,
`from psycopg2 import connect`, psycopg2.pool and SQLAlchemy's psycopg2
dialect all go through it. An attempt is recorded and raises a
BaseException, which the `except Exception` wrappers in utils do not
swallow. A caller that swallows it anyway (`except BaseException`, a bare
`except:`) is caught by the session-end check. Left open: constructing
psycopg2.extensions.connection(...) directly, which bypasses _connect.
The production stores follow the same design: botocore.client.BaseClient.
_make_api_call, where every boto3 call to R2 or S3 ends, is replaced by a stub
with its own message ("tests must not reach a production store"), reads
included, when botocore imports. DuckDB httpfs and s3fs reach R2 on credentials
alone, so those are closed at the source: utils.load_env and src.utils.load_env
(two module objects, one file) are wrapped to drop the store credentials they
read from the repo-root .env FILE.
Nor may a test reach an outside host or spend the Unusual Whales key. UW_API_KEY
is deleted from os.environ before each test and dropped by the same loader
wrap. The HTTP clients are blocked at their connect call, below requests: the
connect of http.client.HTTPConnection (where urllib.request ends too) and of
urllib3's HTTPConnection and HTTPSConnection (where requests ends; urllib3 2.x
gives each its own connect, and the HTTPS one never calls the plain one). A
connect to localhost or a loopback address goes through, so a test may run a
throwaway server; any other host raises the same BaseException, with its own
message ("tests must not reach an outside host"), naming only the host, never
the query or the headers. A test that patches requests.get or a module's own
fetch function never reaches the block.
Left open: a raw socket, asyncio streams, and clients with a network stack of
their own. In the venv those are DuckDB httpfs, curl_cffi (yfinance, which
moc_gex_regime.py, moc_regime_vix.py and options_features/vix.py use),
httpx2 and httpcore2 (anthropic) and websockets. Also open: a plain-http request
through a loopback forwarding proxy (a proxy from the environment or the Windows
registry), where the connect names only the proxy and the stub sees nothing
else; and the non-HTTP handlers of urllib.request, such as ftp://, which use
ftplib's raw socket. A test that sets a proxy, or reaches a host by one of
these, is not stopped.
ml/tests/test_no_database_guard.py proves each block.

Every test also runs against an in-memory research ledger, so none opens the real
R2 store or reads .env.local through the ledger's secret scan (the research
ledger section below; ml/tests/ledger_fakes.py is the fake).

Twin of scripts/conftest.py (the root scripts/test_*.py suite). The guard
section, from the "No-database guard" rule line to the "End" one, and the
research ledger section, from the "Research ledger fake" rule line to the "End"
one, must each stay identical in the two files; scripts/test_guard_twins.py
fails if either drifts.
"""

import hashlib
import importlib
import importlib.util
import ipaddress
import subprocess
import sys
import warnings
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE / "src"))
sys.path.insert(0, str(_HERE / "tests"))

# ── No-database guard ────────────────────────────────────────────────────────

# Every name a database client, a writable remote store or the Unusual Whales
# client reads. Tests that need a value set their own fake after the fixture
# below has run.
_DATABASE_ENV_NAMES = (
    "DATABASE_URL",
    "DATABASE_URL_UNPOOLED",
    "POSTGRES_URL",
    "POSTGRES_URL_NON_POOLING",
    "POSTGRES_PRISMA_URL",
    "NEON_DATABASE_URL",
)
_STORE_ENV_NAMES = (
    "KV_REST_API_URL",
    "KV_REST_API_TOKEN",
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
    "BLOB_READ_WRITE_TOKEN",
    "R2_ACCOUNT_ID",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_ENDPOINT_URL",
    "R2_BUCKET_FULLTAPE",
)
# Keys to outside services, which a test could otherwise spend on a real call.
_API_KEY_ENV_NAMES = ("UW_API_KEY",)
BLOCKED_ENV_NAMES = _DATABASE_ENV_NAMES + _STORE_ENV_NAMES + _API_KEY_ENV_NAMES

_BLOCK_MESSAGE = "tests must not connect to a database"
_STORE_BLOCK_MESSAGE = "tests must not reach a production store"
_HTTP_BLOCK_MESSAGE = "tests must not reach an outside host"

# Every attempt the stubs saw, in order. Module state is fine here: the list
# lives for one test process and never grows past the attempts of one run.
_attempts: list[str] = []


class DatabaseAccessBlocked(BaseException):
    """A test reached for a real database or a production store.

    A BaseException on purpose: the code under test wraps its connects in
    `except Exception`, which a plain Exception subclass would let swallow
    the block and report a green run.
    """


def _blocked(kind: str, message: str = _BLOCK_MESSAGE):
    def stub(*args, **kwargs):
        # The DSN is not recorded or echoed: it may be a real secret.
        _attempts.append(kind)
        raise DatabaseAccessBlocked(f"{kind}: {message}")

    return stub


# (module, attribute path inside it, label in the attempt log). psycopg 3 is
# what SQLAlchemy 2.1 picks for a bare postgresql:// URL; it is not a
# dependency, so its entries only apply where it is importable.
_CONNECT_POINTS = (
    ("psycopg2", "_connect", "psycopg2.connect"),
    ("psycopg", "connect", "psycopg.connect"),
    ("psycopg", "Connection.connect", "psycopg.Connection.connect"),
    ("psycopg", "AsyncConnection.connect", "psycopg.AsyncConnection.connect"),
    ("asyncpg", "connect", "asyncpg.connect"),
    ("asyncpg", "create_pool", "asyncpg.create_pool"),
)

# The production stores, blocked where a call leaves the process. R2 and
# S3 are reached through boto3, whose every operation (reads included, a
# read reaches production as surely as a write) ends in
# BaseClient._make_api_call. Presigning signs locally and is untouched.
_STORE_POINTS = (
    ("botocore.client", "BaseClient._make_api_call", "botocore.make_api_call"),
)

# Outbound HTTP, blocked at the connect call of each client library. That sits
# below requests, so a test that patches requests.get, or a module's own fetch
# function, never reaches it. requests ends in urllib3, whose HTTPConnection and
# HTTPSConnection (2.x) each define their own connect, and the HTTPS one never
# calls the plain one: both need an entry. urllib.request and http.client end in
# http.client.HTTPConnection.connect, which http.client's HTTPSConnection calls
# through super(). A socket-level block would also catch raw sockets, but it
# fires after the name lookup, so offline the lookup's own error would reach the
# test first unless getaddrinfo were blocked too, and ordinary code calls that.
# Loopback passes so that a test can run a throwaway server. A socket-level block
# would also have had to let loopback through, because asyncio's Windows
# socketpair emulation connects to 127.0.0.1; this block never sees that.
_HTTP_POINTS = (
    ("http.client", "HTTPConnection.connect", "http.client.connect"),
    ("urllib3.connection", "HTTPConnection.connect", "urllib3.connect"),
    ("urllib3.connection", "HTTPSConnection.connect", "urllib3.connect"),
)

# The message the session-end summary gives for each kind of attempt.
_MESSAGE_BY_KIND = {
    kind: message
    for points, message in (
        (_CONNECT_POINTS, _BLOCK_MESSAGE),
        (_STORE_POINTS, _STORE_BLOCK_MESSAGE),
        (_HTTP_POINTS, _HTTP_BLOCK_MESSAGE),
    )
    for _, _, kind in points
}


def _find_attribute(module_name: str, path: str):
    """The object holding the attribute at `path`, and its name.

    None when the module is not installed, so there is nothing to block.
    """
    try:
        owner = importlib.import_module(module_name)
    except ImportError:
        return None
    *parents, attribute = path.split(".")
    for parent in parents:
        owner = getattr(owner, parent)
    return owner, attribute


def _is_loopback_host(host: object) -> bool:
    """True for localhost and for a loopback address (127.0.0.0/8, ::1)."""
    if not isinstance(host, str):
        return False
    host = host.strip("[]")
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _blocked_outside_loopback(kind: str, connect):
    """Wrap an HTTP client's connect: a loopback host passes, any other raises."""

    def stub(self, *args, **kwargs):
        hosts = [getattr(self, "host", None)]
        if getattr(self, "_tunnel_host", None):
            # A tunnel names the real target behind a proxy.
            hosts.append(self._tunnel_host)
        outside = [host for host in hosts if not _is_loopback_host(host)]
        if not outside:
            return connect(self, *args, **kwargs)
        # Only the host is recorded or named: the URL's query and the request
        # headers can carry a key.
        _attempts.append(kind)
        raise DatabaseAccessBlocked(f"{kind}: {_HTTP_BLOCK_MESSAGE} ({outside[0]})")

    return stub


def _install_db_block() -> None:
    """Replace each driver's connect call, each store's call and each HTTP
    client's connect with a stub.

    A library that is not installed has nothing to block.
    """
    for points, message in (
        (_CONNECT_POINTS, _BLOCK_MESSAGE),
        (_STORE_POINTS, _STORE_BLOCK_MESSAGE),
    ):
        for module_name, path, kind in points:
            found = _find_attribute(module_name, path)
            if found is not None:
                owner, attribute = found
                setattr(owner, attribute, _blocked(kind, message))
    for module_name, path, kind in _HTTP_POINTS:
        found = _find_attribute(module_name, path)
        if found is not None:
            owner, attribute = found
            setattr(
                owner,
                attribute,
                _blocked_outside_loopback(kind, getattr(owner, attribute)),
            )


_install_db_block()

# Env-file loaders. utils.load_env merges the repo-root .env FILE over
# os.environ, so the fixture below, which clears os.environ only, does not
# keep the store credentials in that file out of a test. DuckDB's httpfs and
# pandas via s3fs reach R2 without botocore and need only credentials to do
# it, so those credentials are closed at the source: the loader drops the
# store names. It drops the Unusual Whales key too, which would otherwise come
# back out of the same file. The database names stay in what it returns. The
# connect call is their block, and a loader that returned no URL would end
# get_connection in sys.exit before the attempt is recorded. The loader has two
# module paths: `utils` (ml/src on sys.path) and `src.utils` (ml/ on sys.path,
# which is how ml/src/spread_regime/extract.py gets it:
# `from src.utils import load_env`).
# They are two module objects loaded from one file, each with its own
# load_env, so wrapping one leaves the other open. The wrap happens here, at
# conftest import, so it reaches only a module that is importable by then.
# ml's loaders are, and a consumer that imports the name later binds the
# wrapper. The scripts suite puts ml/src on sys.path later
# (backfill_lottery_scores does), so there `utils` stays unwrapped, and
# `src.utils` is either not found or, with the repo root on sys.path, the React
# src/utils folder, which has no load_env: the getattr below skips it. That
# leaves no R2 hole: utils/r2.py reads os.environ, which the fixture below
# clears. The Unusual Whales key has no such cover there: a scripts test that
# calls the unwrapped utils.load_env can read it from .env, but the outside-host
# block still stops the request that would spend it.
_ENV_FILE_LOADERS = (("utils", "load_env"), ("src.utils", "load_env"))
_LOADER_DROPPED_NAMES = _STORE_ENV_NAMES + _API_KEY_ENV_NAMES


def _without_secret_names(loader):
    def load_without_secret_names(*args, **kwargs):
        env = loader(*args, **kwargs)
        return {k: v for k, v in env.items() if k not in _LOADER_DROPPED_NAMES}

    load_without_secret_names._without_secret_names = True
    return load_without_secret_names


def _install_env_file_strip() -> None:
    """Wrap each env-file loader to drop the secret names. Idempotent."""
    for module_name, function in _ENV_FILE_LOADERS:
        try:
            module = importlib.import_module(module_name)
        except ImportError:
            continue
        loader = getattr(module, function, None)
        if loader is not None and not hasattr(loader, "_without_secret_names"):
            setattr(module, function, _without_secret_names(loader))


_install_env_file_strip()


@pytest.fixture(autouse=True)
def _tests_have_no_database_env(monkeypatch):
    """Start every test without a database URL, a writable-store token or an API key."""
    for name in BLOCKED_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)


class _AttemptsSinceTestStart:
    """The attempts one test made, for a self-test that provokes them.

    Entries logged before the test started belong to some other test that
    swallowed the block. They stay in the log, so the session-end check still
    names that offender; wiping the whole log would hide it.
    """

    def __init__(self) -> None:
        self._start = len(_attempts)

    @property
    def new(self) -> list[str]:
        return _attempts[self._start :]

    def discard(self) -> None:
        """Drop the entries this test added, and nothing earlier."""
        del _attempts[self._start :]


@pytest.fixture
def db_block_attempts() -> _AttemptsSinceTestStart:
    """The attempts this test makes. A self-test that provokes one discards it."""
    return _AttemptsSinceTestStart()


@pytest.fixture(scope="session", autouse=True)
def _tests_never_reach_a_database():
    """Fail the session if any test attempted a database, store or outside call.

    The stub raises in the test that tried, but a caller may swallow that;
    the log still has it. The block itself is installed once, at import
    (above); the self-tests prove it is in place.
    """
    yield
    if _attempts:
        listed = "\n".join(f"  {kind}" for kind in _attempts)
        rules = "; ".join(dict.fromkeys(_MESSAGE_BY_KIND[kind] for kind in _attempts))
        pytest.fail(
            f"{rules}; this run tried {len(_attempts)} time(s):\n"
            f"{listed}\n"
            "Mock the connection at the module boundary (patch psycopg2.connect, "
            "the boto3 client, the HTTP fetch, or the loader that calls them). A "
            "self-test that provokes an attempt on purpose calls "
            "db_block_attempts.discard() itself.",
            pytrace=False,
        )


# ── End no-database guard ────────────────────────────────────────────────────

# ── Research ledger fake ─────────────────────────────────────────────────────

# Every test runs against an in-memory research ledger, so none opens the real R2
# store and none reads .env.local through `redact.secret_values()`. The fake is
# ml/tests/ledger_fakes.py: this block loads it by path and registers it as
# `sys.modules["ledger_fakes"]`, so a test module that imports it gets this same
# object. The block appends ml/src to sys.path only where it is not there yet. The
# ml/ conftest has already put it first, so the append changes nothing there; in
# scripts/ it goes on the END, never the front, so it cannot shadow a scripts/
# module. It is what makes `research_ledger` importable. The guard above has already
# run, so botocore is blocked before the package loads.
#
# The block is inert when the package or the fake is not beside this file. The
# guard's self-tests copy only a conftest into an empty folder, and two of their
# probes put a stand-in `botocore` package there that `import boto3` would trip
# on. Then nothing is added to sys.path or imported, and both fixtures yield
# without patching.
#
# `_ledger_session` patches for the whole session, ahead of every module-scoped
# fixture, so a module fixture that calls a study's `main()` writes to a fake as
# well: `ledger_fakes.HOLDER.fallback`. `ledger_store` gives each test its own
# fresh store. A test can find the records of a module fixture's run when the
# fixture wraps the run in `ledger_fakes.own_ledger`, which gives it a store of
# its own; otherwise they land in the shared fallback, together with every other
# module fixture's, so a study's test cannot tell its own runs from the rest. A
# test that needs the real `open_store` or `read_env_files` carries
# `@pytest.mark.real_ledger_store`.
#
# The same text stands between these two rule lines in ml/conftest.py and
# scripts/conftest.py; scripts/test_guard_twins.py fails if it drifts.


def _ledger_folder() -> Path | None:
    """The ml/ folder that holds the research_ledger package and its fake.

    It is the folder of the conftest that holds this text (ml/) or, for the scripts
    conftest, the repo's ml/ beside it. None when neither has both.
    """
    here = Path(__file__).resolve().parent
    for folder in (here, here.parent / "ml"):
        package = folder / "src" / "research_ledger" / "__init__.py"
        if package.is_file() and (folder / "tests" / "ledger_fakes.py").is_file():
            return folder
    return None


def _load_ledger_fakes():
    """The `ledger_fakes` module, loaded once by path; None when the block is inert."""
    folder = _ledger_folder()
    if folder is None:
        return None
    if str(folder / "src") not in sys.path:
        sys.path.append(str(folder / "src"))
    if "ledger_fakes" not in sys.modules:
        spec = importlib.util.spec_from_file_location(
            "ledger_fakes", folder / "tests" / "ledger_fakes.py"
        )
        module = importlib.util.module_from_spec(spec)
        sys.modules["ledger_fakes"] = module
        try:
            spec.loader.exec_module(module)
        except BaseException:
            del sys.modules["ledger_fakes"]
            raise
    return sys.modules["ledger_fakes"]


_LEDGER_FAKES = _load_ledger_fakes()


@pytest.fixture(scope="session", autouse=True)
def _ledger_session(tmp_path_factory):
    """Run the session against an in-memory ledger; restore everything at the end."""
    if _LEDGER_FAKES is None:
        yield
        return
    with _LEDGER_FAKES.offline_ledger((tmp_path_factory.getbasetemp(),)):
        yield


@pytest.fixture(autouse=True)
def ledger_store(request, monkeypatch):
    """This test's own in-memory ledger store; its fake is `ledger_store.client`.

    With `@pytest.mark.real_ledger_store` the real `open_store` and
    `read_env_files` are put back for the test instead, and this yields None.
    """
    if _LEDGER_FAKES is None:
        yield None
        return
    holder = _LEDGER_FAKES.HOLDER
    if request.node.get_closest_marker("real_ledger_store") is not None:
        monkeypatch.setattr(
            "research_ledger.store.open_store", holder.originals["open_store"]
        )
        monkeypatch.setattr(
            "research_ledger.envfiles.read_env_files",
            holder.originals["read_env_files"],
        )
        yield None
        return
    ledger = _LEDGER_FAKES.make_store()[0]
    holder.current = ledger
    yield ledger
    holder.current = holder.fallback


# ── End research ledger fake ─────────────────────────────────────────────────


def _tracked_files() -> list[str] | None:
    """List the files git tracks under ml/, or None when git cannot.

    None covers git not installed, not a checkout, or an unsafe-directory
    refusal, so the guard skips instead of breaking the run.
    """
    try:
        listing = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=_HERE,
            capture_output=True,
            check=True,
            timeout=60,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    return [name for name in listing.decode().split("\0") if name]


def _digest(path: Path) -> str | None:
    """Hash a file's bytes, so rewriting identical content is no change."""
    try:
        return hashlib.sha1(path.read_bytes(), usedforsecurity=False).hexdigest()
    except OSError:
        return None


@pytest.fixture(scope="session", autouse=True)
def _tests_leave_tracked_files_alone():
    """Fail the session if the run changed or deleted a tracked ml/ file.

    It compares each file before and after the run, so edits made before
    the run never trip it. Untracked and gitignored files are not checked.
    """
    tracked = _tracked_files()
    if tracked is None:
        warnings.warn(
            "tracked-file guard skipped: git could not list the ml/ files",
            stacklevel=1,
        )
        yield
        return
    before = {name: _digest(_HERE / name) for name in tracked}
    yield
    changed = [
        name for name, digest in before.items() if _digest(_HERE / name) != digest
    ]
    if changed:
        listed = "\n".join(f"  ml/{name}" for name in changed)
        pytest.fail(
            f"This test run changed tracked files:\n{listed}\n"
            "Point the path the code under test writes to (ML_ROOT, "
            "REPO_ROOT, PLOT_DIR, ...) at tmp_path with monkeypatch. If you "
            "edited these files during the run, rerun.",
            pytrace=False,
        )
