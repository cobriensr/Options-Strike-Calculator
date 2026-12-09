"""Tests for the Periscope R2 archive writer (src/archive.py).

No test reaches R2 or the network. ``boto3.client`` is replaced with ``FakeR2``, an
in-memory bucket whose puts can be scripted to fail or to block. The one test that
needs the real SDK's request shapes wraps a real client in botocore's ``Stubber``,
which answers before anything is signed or sent.

Every archive a test starts is stopped and joined by the ``make_archive`` fixture,
so no worker thread outlives its test. Backoff waits are patched short wherever a
test runs a failing upload through the worker; the doubling itself is pinned with
the real constants in ``test_backoff_doubles_to_the_cap``.
"""

from __future__ import annotations

import gzip
import hashlib
import re
import threading
import time
import warnings
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

import boto3
import pytest
import urllib3.exceptions
from botocore.exceptions import (
    ClientError,
    ConnectionClosedError,
    ConnectTimeoutError,
    EndpointConnectionError,
    HTTPClientError,
    ReadTimeoutError,
    SSLError,
)
from botocore.stub import Stubber

import archive
from archive import (
    ARCHIVE_QUEUE_MAX,
    ARCHIVE_RETRIES,
    GZIP_LEVEL,
    R2_VARIABLES,
    ArchiveConfig,
    ArchiveSnapshot,
    PeriscopeArchive,
    _is_transient,
    archive_config,
    archive_key,
)

ENDPOINT = "https://fixture-account.r2.example"
SECRET = "fixture-secret-value"  # a throwaway test fixture, never a credential
CONFIG = ArchiveConfig(
    access_key_id="fixture-access-id",
    secret_access_key=SECRET,
    endpoint_url=ENDPOINT,
    bucket="fixture-bucket",
)
NOON_UTC_MS = int(datetime(2026, 12, 9, 12, 0, tzinfo=UTC).timestamp() * 1000)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _snap(snapshot_ms: int = NOON_UTC_MS, *, lines: tuple[bytes, ...] | None = None):
    """A snapshot with two short lines and the ten metadata keys the handler sends."""
    return ArchiveSnapshot(
        ticker="SPX",
        snapshot_ms=snapshot_ms,
        lines=lines if lines is not None else (b'{"frame":1}', b'{"frame":2}'),
        metadata={
            "ticker": "SPX",
            "snapshot-ms": str(snapshot_ms),
            "total-rows": "40",
            "received-rows": "40",
            "invalid-rows": "0",
            "repeated-rows": "0",
            "frames": "2",
            "complete": "true",
            "finalize-reason": "closed",
            "received-at": "2026-12-09T12:00:01+00:00",
        },
    )


def _body(snap: ArchiveSnapshot) -> bytes:
    """The object body the archive must produce for ``snap``, byte for byte."""
    return gzip.compress(
        b"".join(line + b"\n" for line in snap.lines), compresslevel=GZIP_LEVEL, mtime=0
    )


def _md5(body: bytes) -> str:
    return hashlib.md5(body, usedforsecurity=False).hexdigest()


def _client_error(status: int, code: str = "AccessDenied") -> ClientError:
    return ClientError(
        {
            "Error": {"Code": code, "Message": "fixture"},
            "ResponseMetadata": {"HTTPStatusCode": status},
        },
        "PutObject",
    )


def _wait_for(predicate: Callable[[], bool], timeout: float = 5.0) -> None:
    """Poll until ``predicate()`` is true, or fail the test at the deadline."""
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "timed out waiting for the archive"
        time.sleep(0.005)


class FakeR2:
    """Stands in for the boto3 S3 client: an in-memory bucket.

    ``on_put(index, kwargs)`` runs at the start of every put, where ``index`` counts
    puts across all keys from 0; it may raise (the put fails) or block. A put that
    returns normally stores the body. ``head_etag`` and ``head_length_delta``
    change what ``head_object`` reports, to simulate a corrupt upload.
    """

    def __init__(
        self,
        on_put: Callable[[int, dict[str, Any]], None] | None = None,
        head_etag: str | None = None,
        head_length_delta: int = 0,
    ) -> None:
        self.puts: list[dict[str, Any]] = []
        self.objects: dict[str, bytes] = {}
        self._on_put = on_put
        self._head_etag = head_etag
        self._head_length_delta = head_length_delta
        self._lock = threading.Lock()

    def put_object(self, **kwargs: Any) -> dict[str, Any]:
        with self._lock:
            index = len(self.puts)
            self.puts.append(kwargs)
        if self._on_put is not None:
            self._on_put(index, kwargs)
        self.objects[kwargs["Key"]] = kwargs["Body"]
        return {}

    def head_object(self, **kwargs: Any) -> dict[str, Any]:
        body = self.objects[kwargs["Key"]]
        etag = self._head_etag or _md5(body)
        return {"ContentLength": len(body) + self._head_length_delta, "ETag": f'"{etag}"'}

    def puts_for(self, key: str) -> list[dict[str, Any]]:
        with self._lock:
            return [p for p in self.puts if p["Key"] == key]


def _fail_first(count: int, make_error: Callable[[], BaseException]):
    """An ``on_put`` that fails the first ``count`` puts, then lets puts land."""

    def on_put(index: int, kwargs: dict[str, Any]) -> None:
        if index < count:
            raise make_error()

    return on_put


def _install_client(monkeypatch: pytest.MonkeyPatch, fake: FakeR2) -> list[dict[str, Any]]:
    """Replace ``boto3.client`` with a recorder that returns ``fake``."""
    calls: list[dict[str, Any]] = []

    def fake_client(*args: Any, **kwargs: Any) -> FakeR2:
        calls.append({"args": args, "kwargs": kwargs, "thread": threading.current_thread()})
        return fake

    monkeypatch.setattr(archive.boto3, "client", fake_client)
    return calls


class _SentrySpy:
    def __init__(self) -> None:
        self.messages: list[tuple[str, dict[str, Any]]] = []
        self.exceptions: list[tuple[BaseException, dict[str, Any]]] = []

    def capture_message(self, text: str, **kwargs: Any) -> None:
        self.messages.append((text, kwargs))

    def capture_exception(self, exc: BaseException, **kwargs: Any) -> None:
        self.exceptions.append((exc, kwargs))

    def kinds(self) -> list[str]:
        return [kwargs["tags"]["kind"] for _, kwargs in self.messages]


@pytest.fixture
def sentry(monkeypatch: pytest.MonkeyPatch) -> _SentrySpy:
    spy = _SentrySpy()
    monkeypatch.setattr(archive, "capture_message", spy.capture_message)
    monkeypatch.setattr(archive, "capture_exception", spy.capture_exception)
    return spy


@pytest.fixture
def make_archive() -> Iterator[Callable[[], PeriscopeArchive]]:
    """Build archives; stop and join each one at teardown so no thread leaks."""
    made: list[PeriscopeArchive] = []

    def factory() -> PeriscopeArchive:
        arch = PeriscopeArchive(CONFIG)
        made.append(arch)
        return arch

    yield factory
    for arch in made:
        arch.stop()
        thread = arch._thread
        if thread is not None:
            thread.join(timeout=5)
            assert not thread.is_alive(), "the archive worker did not stop"


@pytest.fixture
def short_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    """Backoff waits of a few milliseconds, for tests that fail through the worker."""
    monkeypatch.setattr(archive, "_BACKOFF_FIRST_S", 0.001)
    monkeypatch.setattr(archive, "_BACKOFF_CAP_S", 0.002)


# ---------------------------------------------------------------------------
# Keys and writer id
# ---------------------------------------------------------------------------


def test_archive_key_uses_the_utc_date():
    writer = "1765280000000_ab12"
    assert (
        archive_key("SPX", NOON_UTC_MS, writer, 0)
        == f"periscope/raw/2026-12-09/SPX/{NOON_UTC_MS}-{writer}-0.jsonl.gz"
    )
    evening_ct = datetime(2026, 12, 9, 18, 30, tzinfo=ZoneInfo("America/Chicago"))
    evening_ms = int(evening_ct.timestamp() * 1000)
    # 18:30 CT is 00:30 UTC the next day, and the key follows the UTC date.
    assert archive_key("SPX", evening_ms, writer, 7).startswith("periscope/raw/2026-12-10/SPX/")
    assert archive_key("SPX", evening_ms, writer, 7).endswith(f"{evening_ms}-{writer}-7.jsonl.gz")


def test_writer_id_is_boot_ms_and_four_hex(monkeypatch: pytest.MonkeyPatch):
    asked: list[int] = []

    def token_hex(nbytes: int) -> str:
        asked.append(nbytes)
        return "ab12"

    with monkeypatch.context() as patched:
        patched.setattr(archive.time, "time", lambda: 1765280000.0)
        patched.setattr(archive.secrets, "token_hex", token_hex)
        assert PeriscopeArchive(CONFIG).writer_id == "1765280000000_ab12"
    assert asked == [2]
    assert re.fullmatch(r"[0-9]{13}_[0-9a-f]{4}", PeriscopeArchive(CONFIG).writer_id)


def test_each_submit_takes_a_new_n(make_archive):
    arch = make_archive()
    first = arch.submit(_snap())
    second = arch.submit(_snap())
    assert first is not None
    assert second is not None
    assert first.endswith("-0.jsonl.gz")
    assert second.endswith("-1.jsonl.gz")
    assert first.removesuffix("-0.jsonl.gz") == second.removesuffix("-1.jsonl.gz")


def test_a_restart_never_reuses_a_key(monkeypatch: pytest.MonkeyPatch):
    keys = []
    for boot_s in (1765280000.0, 1765283600.0):
        with monkeypatch.context() as patched:
            patched.setattr(archive.time, "time", lambda boot_s=boot_s: boot_s)
            keys.append(PeriscopeArchive(CONFIG).submit(_snap()))
    # Same snapshot, same n (0): only the writer id differs, and it must.
    assert keys[0] is not None
    assert keys[1] is not None
    assert keys[0] != keys[1]
    assert keys[0].endswith("-0.jsonl.gz")
    assert keys[1].endswith("-0.jsonl.gz")


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------


def _values(**overrides: str) -> dict[str, str]:
    base = {
        "R2_ACCESS_KEY_ID": "fixture-access-id",
        "R2_SECRET_ACCESS_KEY": SECRET,
        "R2_ENDPOINT_URL": ENDPOINT,
        "R2_BUCKET_FULLTAPE": "fixture-bucket",
    }
    return {**base, **overrides}


def test_archive_config_states():
    assert R2_VARIABLES == (
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        "R2_ENDPOINT_URL",
        "R2_BUCKET_FULLTAPE",
    )
    # None set, or only whitespace: off, nothing to report.
    assert archive_config(dict.fromkeys(R2_VARIABLES, "")) == (None, [])
    assert archive_config(dict.fromkeys(R2_VARIABLES, "  \t")) == (None, [])
    assert archive_config({}) == (None, [])
    # All set: a config.
    config, problems = archive_config(_values())
    assert problems == []
    assert config == CONFIG
    # Values are stripped.
    config, problems = archive_config(_values(R2_BUCKET_FULLTAPE="  fixture-bucket "))
    assert problems == []
    assert config is not None
    assert config.bucket == "fixture-bucket"
    # Some set: the blank names, in order.
    assert archive_config(_values(R2_BUCKET_FULLTAPE="")) == (None, ["R2_BUCKET_FULLTAPE"])
    assert archive_config(_values(R2_BUCKET_FULLTAPE="   ")) == (None, ["R2_BUCKET_FULLTAPE"])
    assert archive_config(_values(R2_ACCESS_KEY_ID="", R2_ENDPOINT_URL="")) == (
        None,
        ["R2_ACCESS_KEY_ID", "R2_ENDPOINT_URL"],
    )
    # An endpoint that is not https is named, alone or after the blank ones.
    assert archive_config(_values(R2_ENDPOINT_URL="http://fixture-account.r2.example")) == (
        None,
        ["R2_ENDPOINT_URL"],
    )
    assert archive_config(
        _values(R2_BUCKET_FULLTAPE="", R2_ENDPOINT_URL="http://fixture-account.r2.example")
    ) == (None, ["R2_BUCKET_FULLTAPE", "R2_ENDPOINT_URL"])
    # A blank endpoint is named once, not twice.
    assert archive_config(_values(R2_ENDPOINT_URL="")) == (None, ["R2_ENDPOINT_URL"])


def test_archive_config_never_shows_the_secret():
    config, _ = archive_config(_values())
    assert config is not None
    # Neither half of the key pair appears, so a logged config leaks neither.
    for value in (SECRET, CONFIG.access_key_id):
        assert value not in repr(config)
        assert value not in str(config)
    # The endpoint and bucket are not secrets and stay readable in the repr.
    assert ENDPOINT in repr(config)
    assert "fixture-bucket" in repr(config)


# ---------------------------------------------------------------------------
# The queue
# ---------------------------------------------------------------------------


def test_full_queue_drops_the_oldest(make_archive, sentry, service_log_records):
    arch = make_archive()
    keys = [arch.submit(_snap(NOON_UTC_MS + i)) for i in range(ARCHIVE_QUEUE_MAX + 1)]
    assert all(keys)
    assert arch.overflow_drops == 1
    queued = [item.key for item in arch._queue]
    assert len(queued) == ARCHIVE_QUEUE_MAX
    assert keys[0] not in queued
    assert queued == keys[1:]
    assert sentry.kinds() == ["overflow"]
    text, kwargs = sentry.messages[0]
    assert kwargs["level"] == "warning"
    assert kwargs["tags"] == {
        "component": "archive",
        "alert": "periscope_archive_drop",
        "kind": "overflow",
    }
    assert kwargs["context"]["key"] == keys[0]
    assert kwargs["context"]["counts"]["overflow_drops"] == 1
    assert "overflow" in text

    # A 22nd submit drops another, counted and logged by key, but inside the window
    # it sends no second Sentry event.
    assert arch.submit(_snap(NOON_UTC_MS + 99)) is not None
    assert arch.overflow_drops == 2
    assert sentry.kinds() == ["overflow"]
    named = [
        r for r in service_log_records if r.levelname == "WARNING" and keys[1] in r.getMessage()
    ]
    assert named, "the second drop must log a WARNING naming its key"


def test_drop_alerts_are_windowed_per_kind(make_archive, sentry, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(archive.time, "monotonic", lambda: clock[0])
    arch = make_archive()
    for i in range(ARCHIVE_QUEUE_MAX + 1):
        arch.submit(_snap(NOON_UTC_MS + i))
    assert sentry.kinds() == ["overflow"]

    # An upload drop is its own kind: it alerts inside the overflow window.
    arch._report_drop("upload", "some/key")
    assert sentry.kinds() == ["overflow", "upload"]
    arch._report_drop("upload", "some/other-key")
    assert sentry.kinds() == ["overflow", "upload"]

    # So is a refusal: it alerts inside both windows, and a second one is throttled.
    assert arch.submit(_snap(10**20)) is None
    assert sentry.kinds() == ["overflow", "upload", "refused"]
    assert arch.submit(_snap(10**20)) is None
    assert sentry.kinds() == ["overflow", "upload", "refused"]

    # Just inside the window: still throttled. At the window's end: one more.
    clock[0] += archive.DROP_ALERT_WINDOW_S - 1
    arch.submit(_snap(NOON_UTC_MS + 50))
    assert sentry.kinds() == ["overflow", "upload", "refused"]
    clock[0] += 1
    arch.submit(_snap(NOON_UTC_MS + 51))
    assert sentry.kinds() == ["overflow", "upload", "refused", "overflow"]


def test_queued_bytes_tracks_the_queue(make_archive):
    arch = make_archive()
    assert arch.queued_bytes() == 0
    arch.submit(_snap(lines=(b"x" * 10,)))
    arch.submit(_snap(lines=(b"y" * 8, b"z" * 12)))
    assert arch.queued_bytes() == 30

    # Fill to the cap, then overflow: the total falls by the dropped item's 10 bytes
    # and rises by the new item's 3.
    for i in range(ARCHIVE_QUEUE_MAX - 2):
        arch.submit(_snap(NOON_UTC_MS + i, lines=(b"w" * 20,)))
    full = arch.queued_bytes()
    assert full == 30 + 20 * (ARCHIVE_QUEUE_MAX - 2)
    arch.submit(_snap(lines=(b"abc",)))
    assert arch.queued_bytes() == full - 10 + 3


def test_submit_after_stop_is_refused(make_archive, sentry, service_log_records):
    arch = make_archive()
    assert arch.stop() == 0
    assert arch.submit(_snap()) is None
    assert arch.refused == 1
    assert arch.queued_bytes() == 0
    assert arch.stop() == 0
    stopped = [r for r in service_log_records if r.getMessage() == "periscope archive stopped"]
    assert len(stopped) == 1
    # A refusal at shutdown is expected: it is counted but neither alerted nor logged.
    assert sentry.messages == []
    assert sentry.exceptions == []
    assert not [r for r in service_log_records if "dropped a snapshot" in r.getMessage()]


# ---------------------------------------------------------------------------
# Transient or not
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "exc",
    [
        pytest.param(EndpointConnectionError(endpoint_url=ENDPOINT), id="endpoint-connection"),
        pytest.param(ConnectTimeoutError(endpoint_url=ENDPOINT), id="connect-timeout"),
        pytest.param(ReadTimeoutError(endpoint_url=ENDPOINT), id="read-timeout"),
        pytest.param(ConnectionClosedError(endpoint_url=ENDPOINT), id="connection-closed"),
        # A peer that closes or alerts during the TLS handshake gives no response either.
        pytest.param(
            SSLError(endpoint_url=ENDPOINT, error="peer closed the handshake"), id="ssl-handshake"
        ),
        pytest.param(_client_error(500, "InternalError"), id="500"),
        pytest.param(_client_error(503, "Whatever"), id="503"),
        pytest.param(_client_error(502, "BadGateway"), id="502"),
        pytest.param(_client_error(408, "Whatever"), id="408"),
        pytest.param(_client_error(429, "TooManyRequests"), id="429"),
        # The code alone is enough, whatever the status.
        pytest.param(_client_error(400, "SlowDown"), id="code-SlowDown"),
        pytest.param(_client_error(400, "RequestTimeout"), id="code-RequestTimeout"),
        pytest.param(_client_error(400, "InternalError"), id="code-InternalError"),
        pytest.param(_client_error(400, "ServiceUnavailable"), id="code-ServiceUnavailable"),
    ],
)
def test_transient_classification_true(exc):
    assert _is_transient(exc) is True


@pytest.mark.parametrize(
    "exc",
    [
        pytest.param(_client_error(403, "AccessDenied"), id="403-AccessDenied"),
        pytest.param(_client_error(404, "NoSuchBucket"), id="404-NoSuchBucket"),
        pytest.param(_client_error(400, "InvalidRequest"), id="400-InvalidRequest"),
        pytest.param(_client_error(301, "PermanentRedirect"), id="301"),
        # A permanent 5xx: retried as "any other" failure, not forever.
        pytest.param(_client_error(501, "NotImplemented"), id="501-NotImplemented"),
        # The TLS guard (start() turns InsecureRequestWarning into an error): botocore
        # wraps it in HTTPClientError, which stays out of the transient list so that an
        # unverified connection is dropped after its retries, never retried for ever.
        pytest.param(
            HTTPClientError(error=urllib3.exceptions.InsecureRequestWarning("unverified HTTPS")),
            id="tls-guard-HTTPClientError",
        ),
        pytest.param(TypeError("not an S3 error"), id="TypeError"),
        pytest.param(ValueError("nor this"), id="ValueError"),
    ],
)
def test_transient_classification_false(exc):
    assert _is_transient(exc) is False


# ---------------------------------------------------------------------------
# One upload
# ---------------------------------------------------------------------------


def test_upload_puts_heads_and_verifies(make_archive, monkeypatch, tmp_path):
    # The real client below reads boto3's default session: keep it off this machine's
    # AWS profile and config files.
    monkeypatch.delenv("AWS_PROFILE", raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "none"))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "none"))
    arch = make_archive()
    snap = _snap()
    key = arch.submit(snap)
    assert key is not None
    item = arch._queue[0]
    body = _body(snap)
    assert gzip.decompress(body) == b'{"frame":1}\n{"frame":2}\n'

    client = boto3.client(
        "s3",
        region_name="auto",
        endpoint_url=ENDPOINT,
        aws_access_key_id="fixture-access-id",
        aws_secret_access_key=SECRET,
    )
    stubber = Stubber(client)
    stubber.add_response(
        "put_object",
        {"ETag": f'"{_md5(body)}"'},
        {
            "Bucket": "fixture-bucket",
            "Key": key,
            "Body": body,
            "ContentType": "application/gzip",
            "Metadata": {**snap.metadata, "writer-id": arch.writer_id},
        },
    )
    stubber.add_response(
        "head_object",
        {"ContentLength": len(body), "ETag": f'"{_md5(body)}"'},
        {"Bucket": "fixture-bucket", "Key": key},
    )
    with stubber:
        assert arch._upload(client, item) is True
    stubber.assert_no_pending_responses()


def test_retry_reuses_the_key_and_the_bytes(make_archive, monkeypatch):
    monkeypatch.setattr(archive, "_BACKOFF_FIRST_S", 0.0)
    monkeypatch.setattr(archive, "_BACKOFF_CAP_S", 0.0)
    arch = make_archive()
    snap = _snap()
    key = arch.submit(snap)
    assert key is not None
    fake = FakeR2(_fail_first(2, lambda: EndpointConnectionError(endpoint_url=ENDPOINT)))

    assert arch._upload(fake, arch._queue[0]) is True

    assert len(fake.puts) == 3
    assert {put["Key"] for put in fake.puts} == {key}
    assert len({put["Body"] for put in fake.puts}) == 1
    assert fake.puts[0]["Body"] == _body(snap)
    assert fake.puts[0]["ContentType"] == "application/gzip"
    assert fake.puts[0]["Metadata"]["writer-id"] == arch.writer_id


def test_submit_keeps_its_own_copy_of_the_metadata(make_archive):
    arch = make_archive()
    snap = _snap()
    arch.submit(snap)
    snap.metadata["total-rows"] = "999999"  # the caller reuses its dict afterwards
    snap.metadata["added-later"] = "x"
    fake = FakeR2()

    assert arch._upload(fake, arch._queue[0]) is True

    metadata = fake.puts[0]["Metadata"]
    assert metadata["total-rows"] == "40"
    assert "added-later" not in metadata


def test_backoff_doubles_to_the_cap(make_archive, monkeypatch):
    arch = make_archive()
    arch.submit(_snap())
    waits: list[float] = []

    def record(timeout: float | None = None) -> bool:
        assert timeout is not None
        waits.append(timeout)
        return False

    monkeypatch.setattr(arch._stop_event, "wait", record)
    fake = FakeR2(_fail_first(8, lambda: ConnectTimeoutError(endpoint_url=ENDPOINT)))

    assert arch._upload(fake, arch._queue[0]) is True
    assert waits == [1, 2, 4, 8, 16, 32, 60, 60]
    assert len(fake.puts) == 9


_OTHER_FAILURES = pytest.mark.parametrize(
    "fake_factory",
    [
        lambda: FakeR2(head_etag="0" * 32),
        lambda: FakeR2(head_length_delta=-1),
        lambda: FakeR2(_fail_first(10**6, lambda: _client_error(403, "AccessDenied"))),
    ],
    ids=["etag-mismatch", "size-mismatch", "access-denied"],
)


@_OTHER_FAILURES
def test_other_failures_retry_then_drop(make_archive, short_backoff, fake_factory):
    arch = make_archive()
    arch.submit(_snap())
    fake = fake_factory()

    assert arch._upload(fake, arch._queue[0]) is False
    assert len(fake.puts) == 1 + ARCHIVE_RETRIES


@_OTHER_FAILURES
def test_other_failure_through_the_worker_is_an_upload_drop(
    make_archive, short_backoff, sentry, monkeypatch, fake_factory
):
    fake = fake_factory()
    _install_client(monkeypatch, fake)
    arch = make_archive()
    key = arch.submit(_snap())
    arch.start()

    _wait_for(lambda: arch.upload_drops == 1)

    assert arch.uploaded == 0
    assert arch.overflow_drops == 0
    assert sentry.kinds() == ["upload"]
    _, kwargs = sentry.messages[0]
    assert kwargs["level"] == "warning"
    assert kwargs["tags"] == {
        "component": "archive",
        "alert": "periscope_archive_drop",
        "kind": "upload",
    }
    assert kwargs["context"]["key"] == key
    assert arch.queued_bytes() == 0


def test_unexpected_upload_error_is_counted_and_the_worker_continues(
    make_archive, short_backoff, sentry, monkeypatch, service_log_records
):
    def on_put(index: int, kwargs: dict[str, Any]) -> None:
        if kwargs["Key"].endswith("-0.jsonl.gz"):
            raise TypeError("a bug in the upload path")

    fake = FakeR2(on_put)
    _install_client(monkeypatch, fake)
    arch = make_archive()
    first = arch.submit(_snap(NOON_UTC_MS))
    second = arch.submit(_snap(NOON_UTC_MS + 60_000))
    arch.start()

    _wait_for(lambda: arch.uploaded == 1 and arch.upload_drops == 1)

    assert len(fake.puts_for(first)) == 1 + ARCHIVE_RETRIES
    assert len(fake.puts_for(second)) == 1
    assert sentry.exceptions == []
    assert sentry.kinds() == ["upload"]
    # The traceback of a failure nobody expected reaches the log.
    assert any(r.exc_info for r in service_log_records if r.levelname == "WARNING")


def test_an_item_evicted_before_its_attempt_is_not_put(make_archive):
    arch = make_archive()
    arch.submit(_snap())
    item = arch._queue[0]
    item.evicted = True
    fake = FakeR2()

    assert arch._upload(fake, item) is False
    assert fake.puts == []


def test_a_stopped_archive_makes_no_attempt(make_archive):
    arch = make_archive()
    arch.submit(_snap())
    item = arch._queue[0]
    arch.stop()
    fake = FakeR2()

    assert arch._upload(fake, item) is False
    assert fake.puts == []


def test_a_put_that_lands_after_eviction_still_verifies_as_uploaded(make_archive):
    arch = make_archive()
    arch.submit(_snap())
    item = arch._queue[0]

    def evict_during_put(index: int, kwargs: dict[str, Any]) -> None:
        item.evicted = True

    fake = FakeR2(evict_during_put)
    assert arch._upload(fake, item) is True
    assert len(fake.puts) == 1


# ---------------------------------------------------------------------------
# The worker
# ---------------------------------------------------------------------------


def test_an_outage_longer_than_the_retry_count_loses_nothing(
    make_archive, short_backoff, sentry, monkeypatch
):
    def on_put(index: int, kwargs: dict[str, Any]) -> None:
        if index < 12:
            raise EndpointConnectionError(endpoint_url=ENDPOINT)
        if index < 15:
            raise _client_error(503, "ServiceUnavailable")

    fake = FakeR2(on_put)
    _install_client(monkeypatch, fake)
    arch = make_archive()
    snaps = [_snap(NOON_UTC_MS + 60_000 * i) for i in range(3)]
    keys = [arch.submit(s) for s in snaps]
    arch.start()

    _wait_for(lambda: arch.uploaded == 3)

    assert arch.upload_drops == 0
    assert arch.overflow_drops == 0
    assert sentry.messages == []
    # The head item took 15 failed puts and a 16th that landed, all on one key and
    # one body; the others landed first time.
    assert len(fake.puts_for(keys[0])) == 16
    for key, snap in zip(keys, snaps, strict=True):
        assert {p["Body"] for p in fake.puts_for(key)} == {_body(snap)}
        assert fake.objects[key] == _body(snap)
    assert arch.queued_bytes() == 0


def test_overflow_evicts_the_item_being_retried(make_archive, short_backoff, sentry, monkeypatch):
    def on_put(index: int, kwargs: dict[str, Any]) -> None:
        if kwargs["Key"].endswith("-0.jsonl.gz"):
            raise EndpointConnectionError(endpoint_url=ENDPOINT)

    fake = FakeR2(on_put)
    _install_client(monkeypatch, fake)
    arch = make_archive()
    head_key = arch.submit(_snap(NOON_UTC_MS))
    assert head_key is not None
    head = arch._queue[0]
    arch.start()
    _wait_for(lambda: len(fake.puts_for(head_key)) >= 3)  # it is retrying

    later = [arch.submit(_snap(NOON_UTC_MS + 60_000 * (i + 1))) for i in range(ARCHIVE_QUEUE_MAX)]

    assert head.evicted is True
    assert arch.overflow_drops == 1
    _wait_for(lambda: arch.uploaded == ARCHIVE_QUEUE_MAX)
    assert arch.upload_drops == 0
    assert head_key not in fake.objects
    assert all(key in fake.objects for key in later)
    assert sentry.kinds() == ["overflow"]
    # The worker stopped retrying the evicted item once it saw the flag.
    settled = len(fake.puts_for(head_key))
    time.sleep(0.05)
    assert len(fake.puts_for(head_key)) == settled


def test_a_put_that_lands_after_eviction_counts_as_uploaded(make_archive, monkeypatch):
    in_put = threading.Event()
    release = threading.Event()

    def on_put(index: int, kwargs: dict[str, Any]) -> None:
        if kwargs["Key"].endswith("-0.jsonl.gz"):
            in_put.set()
            release.wait(timeout=5)

    fake = FakeR2(on_put)
    _install_client(monkeypatch, fake)
    arch = make_archive()
    head_key = arch.submit(_snap(NOON_UTC_MS))
    assert head_key is not None
    arch.start()
    assert in_put.wait(timeout=5)

    for i in range(ARCHIVE_QUEUE_MAX):  # the last one evicts the head, mid-put
        arch.submit(_snap(NOON_UTC_MS + 60_000 * (i + 1)))
    assert arch.overflow_drops == 1
    release.set()

    _wait_for(lambda: arch.uploaded == ARCHIVE_QUEUE_MAX + 1)
    # The evicted item's put landed and is counted as uploaded, not as a drop of
    # either kind beyond the one overflow.
    assert head_key in fake.objects
    assert arch.upload_drops == 0
    assert arch.overflow_drops == 1
    assert arch.queued_bytes() == 0


def test_client_failure_marks_the_archive_dead(
    make_archive, sentry, monkeypatch, service_log_records
):
    def broken(*args: Any, **kwargs: Any) -> Any:
        raise ValueError("Invalid endpoint")

    monkeypatch.setattr(archive.boto3, "client", broken)
    arch = make_archive()
    arch.submit(_snap(NOON_UTC_MS))
    arch.submit(_snap(NOON_UTC_MS + 60_000))
    arch.start()

    thread = arch._thread
    assert thread is not None
    thread.join(timeout=5)
    assert not thread.is_alive()

    assert len(sentry.exceptions) == 1
    exc, kwargs = sentry.exceptions[0]
    assert isinstance(exc, ValueError)
    assert kwargs["tags"] == {
        "component": "archive",
        "stage": "client",
        "alert": "periscope_archive_dead",
    }
    assert arch.upload_drops == 2
    assert arch.queued_bytes() == 0
    # One WARNING line says how many queued snapshots the dead archive dropped.
    dead = [r for r in service_log_records if "periscope archive is dead" in r.getMessage()]
    assert [r.getMessage() for r in dead] == [
        "periscope archive is dead: 2 queued snapshots dropped"
    ]
    assert dead[0].levelname == "WARNING"
    assert arch.submit(_snap()) is None
    assert arch.refused == 1
    # A refusal by a dead archive is silent: no alert and no "dropped a snapshot" line.
    assert sentry.messages == []
    assert not [r for r in service_log_records if "dropped a snapshot" in r.getMessage()]


def test_a_crash_in_the_worker_loop_marks_the_archive_dead(
    make_archive, short_backoff, sentry, monkeypatch
):
    # A fault outside the per-item handling: the drop report for the first item raises.
    def boom(self: PeriscopeArchive, kind: str, key: str) -> None:
        raise RuntimeError("the loop broke")

    def on_put(index: int, kwargs: dict[str, Any]) -> None:
        if kwargs["Key"].endswith("-0.jsonl.gz"):
            raise _client_error(403, "AccessDenied")

    monkeypatch.setattr(PeriscopeArchive, "_report_drop", boom)
    _install_client(monkeypatch, FakeR2(on_put))
    arch = make_archive()
    arch.submit(_snap(NOON_UTC_MS))
    arch.submit(_snap(NOON_UTC_MS + 60_000))
    arch.start()

    thread = arch._thread
    assert thread is not None
    thread.join(timeout=5)
    assert not thread.is_alive()

    assert len(sentry.exceptions) == 1
    exc, kwargs = sentry.exceptions[0]
    assert str(exc) == "the loop broke"
    assert kwargs["tags"] == {
        "component": "archive",
        "stage": "worker",
        "alert": "periscope_archive_dead",
    }
    # The first item gave up (counted), the second was queued when the loop died.
    assert arch.upload_drops == 2
    assert arch.queued_bytes() == 0
    assert arch.submit(_snap()) is None
    assert arch.refused == 1


def test_a_snapshot_that_cannot_be_built_is_dropped_and_the_archive_goes_on(
    make_archive, sentry, monkeypatch, service_log_records
):
    fake = FakeR2()
    _install_client(monkeypatch, fake)
    arch = make_archive()
    # A line that is a str, not bytes: the body cannot be built.
    bad = arch.submit(_snap(NOON_UTC_MS, lines=("not bytes",)))  # type: ignore[arg-type]
    good = arch.submit(_snap(NOON_UTC_MS + 60_000))
    arch.start()

    _wait_for(lambda: arch.uploaded == 1)

    assert arch.upload_drops == 1
    assert arch.overflow_drops == 0
    assert sentry.kinds() == ["upload"]
    assert sentry.exceptions == []
    assert sentry.messages[0][1]["context"]["key"] == bad
    assert bad not in fake.objects
    assert good in fake.objects
    # The log names the key and the exception class, not the exception's message.
    lines = [
        r
        for r in service_log_records
        if r.levelname == "WARNING"
        and getattr(r, "key", None) == bad
        and "TypeError" in r.getMessage()
    ]
    assert len(lines) == 1
    assert "concatenate" not in lines[0].getMessage()
    # The archive is alive: a later submit is queued and lands.
    later = arch.submit(_snap(NOON_UTC_MS + 120_000))
    assert later is not None
    _wait_for(lambda: arch.uploaded == 2)
    assert arch.refused == 0
    assert arch.upload_drops == 1


def test_a_second_start_does_nothing(make_archive, monkeypatch):
    calls = _install_client(monkeypatch, FakeR2())
    arch = make_archive()
    arch.start()
    first = arch._thread
    arch.start()

    assert arch._thread is first
    workers = [t for t in threading.enumerate() if t.name == "periscope-archive" and t.is_alive()]
    assert workers == [first]
    _wait_for(lambda: len(calls) >= 1)
    time.sleep(0.05)
    assert len(calls) == 1


def _refused_alerts(sentry: _SentrySpy) -> list[tuple[str, dict[str, Any]]]:
    return [(t, k) for t, k in sentry.messages if k["tags"]["kind"] == "refused"]


@pytest.mark.parametrize("snapshot_ms", [10**20, 10**30, -(10**20)])
def test_submit_refuses_a_timestamp_outside_the_date_range(make_archive, sentry, snapshot_ms):
    arch = make_archive()

    assert arch.submit(_snap(snapshot_ms)) is None

    assert arch.refused == 1
    assert arch.queued_bytes() == 0
    # The first refusal alerts: one Sentry warning of kind "refused", no exception event.
    assert sentry.kinds() == ["refused"]
    assert sentry.exceptions == []
    _, kwargs = sentry.messages[0]
    assert kwargs["level"] == "warning"
    assert kwargs["tags"] == {
        "component": "archive",
        "alert": "periscope_archive_drop",
        "kind": "refused",
    }
    context = kwargs["context"]
    assert context["snapshot_ms"] == snapshot_ms
    assert context["reason"] == "timestamp out of range"
    # The exception's class name, never its text.
    assert context["error"] in {"OverflowError", "OSError", "ValueError"}
    assert context["counts"]["refused"] == 1
    assert set(context) == {"snapshot_ms", "reason", "error", "counts"}
    # The refusal took no n: the next good snapshot is still number 0.
    key = arch.submit(_snap())
    assert key is not None
    assert key.endswith("-0.jsonl.gz")


def test_refusals_share_one_alert_window_and_log_once_each(make_archive, sentry, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(archive.time, "monotonic", lambda: clock[0])
    arch = make_archive()

    assert arch.submit(_snap(10**20)) is None  # alerts
    assert len(_refused_alerts(sentry)) == 1

    # Inside the window, either reason is throttled: one Sentry warning for the kind.
    assert arch.submit(_snap(10**20)) is None
    assert arch.submit(_snap(lines=(object(),))) is None  # type: ignore[arg-type]
    assert len(sentry.messages) == 1
    assert arch.refused == 3

    # At the window's end, the next refusal alerts again.
    clock[0] += archive.DROP_ALERT_WINDOW_S
    assert arch.submit(_snap(10**20)) is None
    assert sentry.kinds() == ["refused", "refused"]
    assert sentry.messages[1][1]["context"]["counts"]["refused"] == 4


def test_a_refusal_writes_exactly_one_log_line(make_archive, service_log_records):
    # No Sentry spy: the alert's own capture_message writes the line for the first
    # refusal of a window, and a plain WARNING stands in for the throttled ones. Never both.
    arch = make_archive()

    def lines_for_refusals() -> list[str]:
        return [
            r.getMessage()
            for r in service_log_records
            if r.levelname == "WARNING" and "dropped a snapshot (refused)" in r.getMessage()
        ]

    assert arch.submit(_snap(10**20)) is None
    first = lines_for_refusals()
    assert len(first) == 1
    assert "snapshot_ms" in first[0]
    assert "timestamp out of range" in first[0]

    assert arch.submit(_snap(lines=(object(),))) is None  # type: ignore[arg-type]
    second = lines_for_refusals()
    assert len(second) == 2
    assert "lines have no length" in second[1]
    assert second[1].endswith("error=TypeError")
    assert "snapshot_ms=" in second[1]
    # The exception's text ("has no len") and the entry's repr never reach the log.
    assert not any("has no len" in line or "object at" in line for line in second)


def test_submit_refuses_lines_with_no_length_before_touching_a_full_queue(make_archive, sentry):
    arch = make_archive()  # no worker: the queue stays full
    keys = [arch.submit(_snap(NOON_UTC_MS + 60_000 * i)) for i in range(ARCHIVE_QUEUE_MAX)]
    assert [item.key for item in arch._queue] == keys
    bytes_before = arch.queued_bytes()

    # An entry that is not sized (not bytes): the handler never sends one, but submit
    # must refuse it, not raise, and not evict the oldest item on the way.
    assert arch.submit(_snap(lines=(object(),))) is None  # type: ignore[arg-type]

    assert arch.refused == 1
    assert arch.overflow_drops == 0
    assert [item.key for item in arch._queue] == keys
    assert arch.queued_bytes() == bytes_before
    # One alert, of kind "refused" only: no overflow or upload drop report.
    assert sentry.kinds() == ["refused"]
    assert sentry.exceptions == []
    _, kwargs = sentry.messages[0]
    assert kwargs["context"]["reason"] == "lines have no length"
    assert kwargs["context"]["error"] == "TypeError"
    assert kwargs["context"]["snapshot_ms"] == NOON_UTC_MS
    assert kwargs["context"]["counts"]["overflow_drops"] == 0
    # No n was taken: the next good snapshot is number ARCHIVE_QUEUE_MAX, and only it evicts.
    key = arch.submit(_snap())
    assert key is not None
    assert key.endswith(f"-{ARCHIVE_QUEUE_MAX}.jsonl.gz")
    assert arch.overflow_drops == 1
    assert keys[0] not in [item.key for item in arch._queue]


def test_worker_uploads_off_the_loop_then_stops(make_archive, monkeypatch):
    fake = FakeR2()
    calls = _install_client(monkeypatch, fake)
    arch = make_archive()
    arch.start()
    arch.submit(_snap(NOON_UTC_MS))
    arch.submit(_snap(NOON_UTC_MS + 60_000))

    _wait_for(lambda: arch.uploaded == 2)

    assert len(calls) == 1
    call = calls[0]
    assert call["thread"] is arch._thread
    assert call["thread"] is not threading.current_thread()
    assert call["thread"].name == "periscope-archive"
    assert call["thread"].daemon is True
    assert call["args"] == ("s3",)
    kwargs = call["kwargs"]
    assert kwargs["endpoint_url"] == ENDPOINT
    assert kwargs["aws_access_key_id"] == "fixture-access-id"
    assert kwargs["aws_secret_access_key"] == SECRET
    assert kwargs["region_name"] == "auto"
    assert kwargs["verify"] is True
    config = kwargs["config"]
    assert config.connect_timeout == 5
    assert config.read_timeout == 15
    assert config.signature_version == "s3v4"
    assert config.retries["mode"] == "standard"
    assert config.request_checksum_calculation == "when_required"
    assert config.response_checksum_validation == "when_required"

    thread = arch._thread
    assert thread is not None
    started = time.monotonic()
    arch.stop()
    thread.join(timeout=1)
    assert not thread.is_alive()
    assert time.monotonic() - started < 1


def test_start_turns_insecure_tls_into_an_error(make_archive, monkeypatch):
    _install_client(monkeypatch, FakeR2())

    def is_the_guard(entry: tuple) -> bool:
        return entry[0] == "error" and entry[2] is urllib3.exceptions.InsecureRequestWarning

    assert not any(is_the_guard(entry) for entry in warnings.filters)
    arch = make_archive()
    arch.start()
    assert any(is_the_guard(entry) for entry in warnings.filters)
    with pytest.raises(urllib3.exceptions.InsecureRequestWarning):
        warnings.warn(
            "an unverified request", urllib3.exceptions.InsecureRequestWarning, stacklevel=2
        )


def test_stop_does_not_wait_for_a_put_in_progress(make_archive, monkeypatch, service_log_records):
    in_put = threading.Event()
    release = threading.Event()

    def blocked(index: int, kwargs: dict[str, Any]) -> None:
        in_put.set()
        release.wait(timeout=5)

    _install_client(monkeypatch, FakeR2(blocked))
    arch = make_archive()
    arch.submit(_snap(NOON_UTC_MS))
    arch.start()
    assert in_put.wait(timeout=5)
    arch.submit(_snap(NOON_UTC_MS + 60_000))

    started = time.monotonic()
    dropped = arch.stop()
    elapsed = time.monotonic() - started

    try:
        assert dropped == 1
        assert elapsed < 0.5
        stopped = [r for r in service_log_records if r.getMessage() == "periscope archive stopped"]
        assert len(stopped) == 1
        assert stopped[0].dropped_queued == 1
        assert stopped[0].uploaded == 0
        assert stopped[0].upload_drops == 0
        assert stopped[0].overflow_drops == 0
        assert stopped[0].refused == 0
    finally:
        release.set()
        thread = arch._thread
        assert thread is not None
        thread.join(timeout=5)
    assert not thread.is_alive()
    # The put in progress was left alone: it landed and counted as uploaded.
    assert arch.uploaded == 1
    assert arch.upload_drops == 0


def test_stop_ends_a_backoff_wait(make_archive, monkeypatch, service_log_records):
    monkeypatch.setattr(archive, "_BACKOFF_FIRST_S", 30.0)
    fake = FakeR2(_fail_first(10**6, lambda: EndpointConnectionError(endpoint_url=ENDPOINT)))
    _install_client(monkeypatch, fake)
    arch = make_archive()
    key = arch.submit(_snap())
    arch.start()
    _wait_for(lambda: len(fake.puts) >= 1)

    arch.stop()
    thread = arch._thread
    assert thread is not None
    thread.join(timeout=1)

    assert not thread.is_alive()
    assert arch.upload_drops == 0
    assert arch.uploaded == 0
    # The item left behind is in no counter, so it is named in the log.
    left = [
        r
        for r in service_log_records
        if r.getMessage() == "periscope archive left a snapshot at stop"
    ]
    assert len(left) == 1
    assert left[0].levelname == "INFO"
    assert left[0].key == key
