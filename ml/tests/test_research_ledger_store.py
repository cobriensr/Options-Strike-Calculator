"""The research ledger's write-once store, its constants and its env-file reader.

Every store test runs the real `LedgerStore` against `ledger_fakes.FakeS3`, an
in-memory S3 with R2's lock behaviour. Nothing here reaches R2.
"""

from __future__ import annotations

import hashlib
import importlib
import json
import os
import shutil
import subprocess
import sys
import warnings
from datetime import timedelta
from pathlib import Path

import pytest
import urllib3
from botocore.exceptions import (
    ClientError,
    ConnectionClosedError,
    EndpointConnectionError,
)
from ledger_fakes import (
    CLOCK_START,
    LOCK_CODE,
    FakeS3,
    client_error,
    ledger_store,  # noqa: F401
    make_store,
)

import research_ledger.store as rl_store
from research_ledger import constants, envfiles
from research_ledger.store import (
    LedgerConflict,
    LedgerIntegrityError,
    LedgerKeyError,
    LedgerStore,
    LedgerUnavailable,
)

ML_ROOT = Path(__file__).resolve().parents[1]
RUN_ID = "20261222T231500123Z-1a2b3c4d"
KEY = f"research-ledger/runs/demo-study/{RUN_ID}/start.json"
SLEEP = "research_ledger.store.time.sleep"
R2_NAMES = (
    "R2_ENDPOINT_URL",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET_FULLTAPE",
)


def sha(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def operations(ledger: LedgerStore) -> dict[str, object]:
    """Every store call that takes a key, by name, each ready to call with `key`."""
    return {
        "put_new": lambda key: ledger.put_new(key, b"x", content_type="text/plain"),
        "head": ledger.head,
        "get": ledger.get,
        "probe_overwrite": lambda key: ledger.probe_overwrite(key, b"x"),
        "probe_delete": ledger.probe_delete,
        "list": ledger.list,
    }


# ── put_new ─────────────────────────────────────────────────────────────────


def test_put_new_writes_once_with_the_sha256_metadata_and_if_none_match():
    ledger, fake = make_store()

    assert ledger.put_new(KEY, b"x", content_type="application/json") == "written"

    stored = fake.objects[KEY]
    assert stored.body == b"x"
    assert stored.content_type == "application/json"
    assert stored.metadata == {"sha256": hashlib.sha256(b"x").hexdigest()}
    [(operation, key, kwargs)] = fake.calls
    assert (operation, key) == ("put_object", KEY)
    assert kwargs["IfNoneMatch"] == "*"
    assert kwargs["Bucket"] == ledger.bucket


@pytest.mark.parametrize(
    "locked_prefixes",
    [("research-ledger/",), ()],
    ids=["409-locked", "412-unlocked"],
)
def test_put_new_of_the_same_body_is_already(locked_prefixes):
    ledger, fake = make_store(locked_prefixes=locked_prefixes)
    ledger.put_new(KEY, b"x", content_type="text/plain")
    stamped = fake.objects[KEY].last_modified
    fake.calls.clear()

    assert ledger.put_new(KEY, b"x", content_type="text/plain") == "already"

    assert [operation for operation, _, _ in fake.calls] == [
        "put_object",
        "head_object",
    ]
    assert fake.objects[KEY].last_modified == stamped  # nothing was rewritten


@pytest.mark.parametrize(
    "locked_prefixes",
    [("research-ledger/",), ()],
    ids=["409-locked", "412-unlocked"],
)
def test_put_new_of_a_different_body_raises_conflict(locked_prefixes):
    ledger, fake = make_store(locked_prefixes=locked_prefixes)
    ledger.put_new(KEY, b"FIRST-BODY-123", content_type="text/plain")

    with pytest.raises(LedgerConflict) as raised:
        ledger.put_new(KEY, b"OTHER-BODY-456", content_type="text/plain")

    assert KEY in str(raised.value)
    assert "FIRST-BODY-123" not in str(raised.value)
    assert "OTHER-BODY-456" not in str(raised.value)
    assert fake.objects[KEY].body == b"FIRST-BODY-123"


def test_a_conflict_on_an_object_without_sha256_metadata_is_not_already():
    ledger, fake = make_store()
    fake.seed(KEY, b"x")
    fake.objects[KEY].metadata = {}

    with pytest.raises(LedgerConflict):
        ledger.put_new(KEY, b"x", content_type="text/plain")


@pytest.mark.parametrize("status", [409, 412])
def test_a_refused_write_whose_key_is_absent_raises_unavailable_not_conflict(status):
    """A transient race: a retry finds the object and resolves to "already"."""
    ledger, fake = make_store()
    fake.fail_next("put_object", client_error(status, "OperationAborted", "PutObject"))

    with pytest.raises(LedgerUnavailable) as raised:
        ledger.put_new(KEY, b"x", content_type="text/plain")

    assert not isinstance(raised.value, LedgerConflict)
    assert KEY in str(raised.value)
    assert str(status) in str(raised.value)
    assert KEY not in fake.objects
    assert ledger.put_new(KEY, b"x", content_type="text/plain") == "written"


def test_a_network_error_raises_unavailable_naming_only_the_key():
    ledger, fake = make_store()
    fake.fail_next("put_object", EndpointConnectionError(endpoint_url="https://x"))

    with pytest.raises(LedgerUnavailable) as raised:
        ledger.put_new(KEY, b"x", content_type="text/plain")

    message = str(raised.value)
    assert KEY in message
    assert "https://x" not in message
    assert raised.value.__cause__ is None  # the original text stays out of a traceback
    assert raised.value.__suppress_context__


def test_an_unexpected_status_on_put_raises_unavailable_with_the_code_only():
    ledger, fake = make_store()
    fake.fail_next("put_object", client_error(403, "AccessDenied", "PutObject"))

    with pytest.raises(LedgerUnavailable) as raised:
        ledger.put_new(KEY, b"body that must not be named", content_type="text/plain")

    assert KEY in str(raised.value)
    assert "AccessDenied" in str(raised.value)
    assert "body that must not be named" not in str(raised.value)
    assert KEY not in fake.objects


def test_a_head_that_fails_while_confirming_a_refused_write_raises_unavailable():
    ledger, fake = make_store(locked_prefixes=())
    ledger.put_new(KEY, b"x", content_type="text/plain")
    fake.fail_next("head_object", ConnectionClosedError(endpoint_url="https://x"))

    with pytest.raises(LedgerUnavailable) as raised:
        ledger.put_new(KEY, b"x", content_type="text/plain")

    assert KEY in str(raised.value)
    assert "https://x" not in str(raised.value)


# ── keys ────────────────────────────────────────────────────────────────────


def test_keys_with_attachment_name_characters_are_accepted():
    ledger, fake = make_store()
    key = f"research-ledger/runs/demo-study/{RUN_ID}/a=b+c-1.2_x.md"

    assert ledger.put_new(key, b"x", content_type="text/markdown") == "written"

    assert ledger.head(key) is not None
    assert fake.objects[key].body == b"x"


BAD_KEYS = [
    "other/x",
    "other-ledger/runs/demo-study/start.json",  # long enough to hide a prefix slip
    "Research-Ledger/runs/demo-study/start.json",
    "research-ledger/../x",
    "research-ledger//x",
    "research-ledger/./x",
    "research-ledger/a b",
    "research-ledger/a\\b",
]


@pytest.mark.parametrize(
    "operation",
    ["put_new", "head", "get", "probe_overwrite", "probe_delete", "list"],
)
@pytest.mark.parametrize("key", BAD_KEYS)
def test_keys_outside_the_prefix_or_with_bad_segments_are_refused(key, operation):
    ledger, fake = make_store()

    with pytest.raises(LedgerKeyError):
        operations(ledger)[operation](key)

    assert fake.calls == []


def test_the_run_id_pattern_takes_only_ascii_digits_as_the_store_does():
    # `\d` also matches full-width digits, which the store refuses in a key segment.
    # An id the pattern took would pass `list`'s shape check and fail at `get`.
    wide = RUN_ID.split("Z-")[0].translate(
        str.maketrans("0123456789", "０１２３４５６７８９")
    )
    wide_id = f"{wide}Z-1a2b3c4d"
    ledger, fake = make_store()

    assert constants.RUN_ID_RE.fullmatch(RUN_ID)
    assert constants.RUN_ID_RE.fullmatch(wide_id) is None
    assert ledger.head(KEY) is None  # the store accepts the ASCII id as a segment
    with pytest.raises(LedgerKeyError):
        ledger.head(f"research-ledger/runs/demo-study/{wide_id}/start.json")
    assert [call[0] for call in fake.calls] == ["head_object"]


@pytest.mark.parametrize("key", ["", "research-ledger/", "research-ledger/runs/"])
def test_a_key_with_no_final_name_is_refused(key):
    ledger, fake = make_store()

    for operation in ("put_new", "head", "get", "probe_overwrite", "probe_delete"):
        with pytest.raises(LedgerKeyError):
            operations(ledger)[operation](key)

    assert fake.calls == []


# ── head and get ────────────────────────────────────────────────────────────


def test_head_returns_none_for_a_missing_key_and_the_info_otherwise():
    ledger, fake = make_store()
    assert ledger.head(KEY) is None

    ledger.put_new(KEY, b"hello", content_type="text/plain")
    info = ledger.head(KEY)

    assert info is not None
    assert info.key == KEY
    assert info.size == 5
    assert info.sha256 == sha(b"hello")
    assert info.last_modified.tzinfo is not None
    assert info.last_modified.utcoffset().total_seconds() == 0
    assert info.last_modified == fake.objects[KEY].last_modified


def test_head_reads_a_naive_last_modified_as_utc():
    ledger, fake = make_store()
    fake.seed(KEY, b"x")
    fake.objects[KEY].last_modified = CLOCK_START.replace(tzinfo=None)

    info = ledger.head(KEY)

    assert info is not None
    assert info.last_modified == CLOCK_START


def test_head_of_an_object_without_metadata_has_no_sha256():
    ledger, fake = make_store()
    fake.seed(KEY, b"x")
    fake.objects[KEY].metadata = {}

    info = ledger.head(KEY)

    assert info is not None
    assert info.sha256 is None


@pytest.mark.parametrize(
    "error",
    [
        client_error(500, "InternalError", "HeadObject"),
        client_error(403, "403", "HeadObject"),
        EndpointConnectionError(endpoint_url="https://x"),
    ],
    ids=["500", "403", "network"],
)
def test_a_head_that_fails_for_any_reason_but_404_raises_unavailable(error):
    ledger, fake = make_store()
    fake.fail_next("head_object", error)

    with pytest.raises(LedgerUnavailable) as raised:
        ledger.head(KEY)

    assert KEY in str(raised.value)
    assert "https://x" not in str(raised.value)


def test_get_returns_the_body_when_it_matches_its_sha256_metadata():
    ledger, _ = make_store()
    ledger.put_new(KEY, b"the record", content_type="application/json")

    assert ledger.get(KEY) == b"the record"


def test_get_verifies_the_sha256_metadata():
    ledger, fake = make_store()
    fake.seed(KEY, b"tampered body", sha256=sha(b"the original body"))

    with pytest.raises(LedgerIntegrityError) as raised:
        ledger.get(KEY)

    assert KEY in str(raised.value)
    assert "tampered body" not in str(raised.value)


def test_get_refuses_an_object_that_carries_no_sha256_metadata():
    ledger, fake = make_store()
    fake.seed(KEY, b"x")
    fake.objects[KEY].metadata = {}

    with pytest.raises(LedgerIntegrityError):
        ledger.get(KEY)


def test_get_of_a_missing_key_raises_unavailable_naming_the_key():
    ledger, _ = make_store()

    with pytest.raises(LedgerUnavailable) as raised:
        ledger.get(KEY)

    assert KEY in str(raised.value)


def test_a_get_that_fails_on_the_network_raises_unavailable():
    ledger, fake = make_store()
    ledger.put_new(KEY, b"x", content_type="text/plain")
    fake.fail_next("get_object", EndpointConnectionError(endpoint_url="https://x"))

    with pytest.raises(LedgerUnavailable) as raised:
        ledger.get(KEY)

    assert KEY in str(raised.value)
    assert "https://x" not in str(raised.value)


# ── list ────────────────────────────────────────────────────────────────────


def test_list_pages_and_skips_the_three_canaries():
    ledger, fake = make_store()
    run_keys = {
        f"research-ledger/runs/demo-study/{RUN_ID[:-8]}{index:08x}/start.json"
        for index in range(1005)
    }
    for key in run_keys:
        fake.seed(key, b"{}")
    assert len(fake.objects) == 1005 + 3
    assert set(constants.CANARY_KEYS) <= set(fake.objects)

    listed = list(ledger.list(constants.LEDGER_PREFIX))

    assert {info.key for info in listed} == run_keys
    assert len(listed) == 1005
    assert not set(constants.CANARY_KEYS) & {info.key for info in listed}
    pages = [
        kwargs for operation, _, kwargs in fake.calls if operation == "list_objects_v2"
    ]
    assert len(pages) == 2
    assert "ContinuationToken" not in pages[0]
    assert pages[1]["ContinuationToken"]
    assert all(info.sha256 is None and info.size == 2 for info in listed)
    assert all(info.last_modified.tzinfo is not None for info in listed)


@pytest.mark.parametrize(
    "key",
    [
        "research-ledger/runs/_x/finish.json",
        "research-ledger/runs/demo-study/_tmp/x.json",
        "research-ledger/_scratch/x.json",
        "research-ledger/runs/_lockcheck.json.bak",
        "research-ledger/runs/demo-study/_lockcheck.json",
    ],
)
def test_list_yields_a_key_with_an_underscore_segment_that_is_not_a_canary(key):
    # Only the three canary keys are hidden. Any other object is the caller's to
    # see, so that a key the helper never writes cannot hide from `list`.
    ledger, fake = make_store()
    fake.seed(key, b"{}")

    listed = [info.key for info in ledger.list(constants.LEDGER_PREFIX)]

    assert listed == [key]


def test_list_reads_the_canary_keys_at_call_time(monkeypatch):
    ledger, fake = make_store()
    renamed = "research-ledger/runs/_renamed.json"
    fake.seed(renamed, b"{}")
    monkeypatch.setattr(
        constants, "CANARY_KEYS", (*constants.CANARY_KEYS[:-1], renamed)
    )

    listed = [info.key for info in ledger.list(constants.LEDGER_PREFIX)]

    # The first two stay hidden, the renamed one now is, and the old third shows.
    assert renamed not in listed
    assert listed == ["research-ledger/runs/_lockcheck.json"]


def test_list_is_scoped_to_the_prefix_it_is_given():
    ledger, fake = make_store()
    fake.seed("research-ledger/runs/a/one/start.json", b"{}")
    fake.seed("research-ledger/runs/b/two/start.json", b"{}")

    listed = [info.key for info in ledger.list("research-ledger/runs/a/")]

    assert listed == ["research-ledger/runs/a/one/start.json"]


def test_list_of_an_empty_prefix_is_empty():
    ledger, fake = make_store()
    fake.seed("research-ledger/runs/a/one/start.json", b"{}")
    empty = "research-ledger/runs/none/"
    assert "Contents" not in fake.list_objects_v2(Prefix=empty)  # as real S3 omits it

    assert list(ledger.list(empty)) == []


@pytest.mark.parametrize(
    "error",
    [
        client_error(500, "InternalError", "ListObjectsV2"),
        EndpointConnectionError(endpoint_url="https://x"),
    ],
    ids=["500", "network"],
)
def test_a_list_that_fails_raises_unavailable_naming_the_prefix(error):
    ledger, fake = make_store()
    fake.fail_next("list_objects_v2", error)

    with pytest.raises(LedgerUnavailable) as raised:
        list(ledger.list("research-ledger/runs/"))

    assert "research-ledger/runs/" in str(raised.value)
    assert "https://x" not in str(raised.value)


# ── the lock probes ─────────────────────────────────────────────────────────


def test_probe_overwrite_is_locked_on_409_with_the_lock_code():
    ledger, fake = make_store()
    canary = constants.CANARY_KEYS[0]

    assert ledger.probe_overwrite(canary, b"new body") == "locked"

    [(operation, key, kwargs)] = fake.calls
    assert (operation, key) == ("put_object", canary)
    assert "IfNoneMatch" not in kwargs  # a plain PUT, by design
    assert fake.objects[canary].body == rl_store.canary_body(canary)


def test_probe_overwrite_is_unlocked_when_the_overwrite_succeeds():
    ledger, fake = make_store(locked_prefixes=())
    canary = constants.CANARY_KEYS[0]

    assert ledger.probe_overwrite(canary, b"new body") == "unlocked"

    assert fake.objects[canary].body == b"new body"
    assert len(fake.calls) == 1


def test_probe_overwrite_is_unlocked_on_412():
    ledger, fake = make_store()
    fake.fail_next("put_object", client_error(412, "PreconditionFailed", "PutObject"))

    assert ledger.probe_overwrite(constants.CANARY_KEYS[0], b"x") == "unlocked"
    assert len(fake.calls) == 1


def test_probe_overwrite_carries_the_checksum_and_content_type_but_no_if_none_match():
    ledger, fake = make_store()
    canary = constants.CANARY_KEYS[0]
    body = rl_store.canary_body(canary)

    ledger.probe_overwrite(canary, body)

    [(_, _, kwargs)] = fake.calls
    assert kwargs["Metadata"] == {"sha256": hashlib.sha256(body).hexdigest()}
    assert kwargs["ContentType"] == "application/json"
    assert "IfNoneMatch" not in kwargs  # still a plain PUT, by design


@pytest.mark.parametrize("key", constants.CANARY_KEYS)
@pytest.mark.parametrize(
    "locked_prefixes, present",
    [(("research-ledger/",), False), ((), True)],
    ids=["a canary init never wrote", "an unlocked bucket rewrote it"],
)
def test_a_probe_that_writes_a_canary_leaves_what_init_would_write(
    key, locked_prefixes, present
):
    # Without the lock rule a probe really writes the key: it creates a canary
    # that was never written, or rewrites one in place. Either way the object
    # carries init's checksum, so `init` answers "already" and never "conflict".
    ledger, fake = make_store(locked_prefixes=locked_prefixes)
    if not present:
        del fake.objects[key]
    body = rl_store.canary_body(key)

    assert ledger.probe_overwrite(key, body) == "unlocked"

    assert fake.objects[key].metadata == {"sha256": hashlib.sha256(body).hexdigest()}
    assert ledger.put_new(key, body, content_type="application/json") == "already"


def test_probe_counts_409_with_another_code_as_a_failed_try(monkeypatch):
    sleeps: list[float] = []
    monkeypatch.setattr(SLEEP, sleeps.append)
    ledger, fake = make_store()
    fake.fail_next("put_object", client_error(409, "OperationAborted", "PutObject"))

    assert ledger.probe_overwrite(constants.CANARY_KEYS[0], b"x") == "locked"

    assert len(fake.calls) == 2  # the odd 409 was retried, not read as locked
    assert sleeps == [1.0]


@pytest.mark.parametrize(
    "error",
    [
        EndpointConnectionError(endpoint_url="https://x"),
        client_error(500, "InternalError", "PutObject"),
        client_error(409, "OperationAborted", "PutObject"),
        client_error(403, "AccessDenied", "PutObject"),
    ],
    ids=["network", "500", "409-other-code", "403"],
)
def test_probe_tries_three_times_then_raises_unavailable(monkeypatch, error):
    sleeps: list[float] = []
    monkeypatch.setattr(SLEEP, sleeps.append)
    ledger, fake = make_store()
    fake.fail_next("put_object", error, times=3)
    canary = constants.CANARY_KEYS[1]

    with pytest.raises(LedgerUnavailable) as raised:
        ledger.probe_overwrite(canary, b"x")

    assert sleeps == [1.0, 2.0]
    assert [operation for operation, _, _ in fake.calls] == ["put_object"] * 3
    assert canary in str(raised.value)
    assert "https://x" not in str(raised.value)
    assert fake.objects[canary].body == rl_store.canary_body(canary)


def test_probe_succeeds_on_the_third_try_after_two_failures(monkeypatch):
    sleeps: list[float] = []
    monkeypatch.setattr(SLEEP, sleeps.append)
    ledger, fake = make_store()
    fake.fail_next(
        "put_object", EndpointConnectionError(endpoint_url="https://x"), times=2
    )

    assert ledger.probe_overwrite(constants.CANARY_KEYS[0], b"x") == "locked"

    assert sleeps == [1.0, 2.0]
    assert len(fake.calls) == 3


def test_probe_delete_reports_locked_only_for_a_locked_key():
    ledger, fake = make_store()
    canary = constants.CANARY_KEYS[0]
    assert ledger.probe_delete(canary) == "locked"
    assert canary in fake.objects

    ledger, fake = make_store(locked_prefixes=())
    assert ledger.probe_delete(canary) == "unlocked"
    assert canary not in fake.objects


def test_probe_delete_is_unlocked_on_412():
    ledger, fake = make_store()
    fake.fail_next(
        "delete_object", client_error(412, "PreconditionFailed", "DeleteObject")
    )

    assert ledger.probe_delete(constants.CANARY_KEYS[0]) == "unlocked"


@pytest.mark.parametrize(
    "error",
    [
        client_error(409, "OperationAborted", "DeleteObject"),
        client_error(403, "AccessDenied", "DeleteObject"),
        EndpointConnectionError(endpoint_url="https://x"),
    ],
    ids=["409-other-code", "403", "network"],
)
def test_probe_delete_treats_any_other_error_as_a_failed_try(monkeypatch, error):
    sleeps: list[float] = []
    monkeypatch.setattr(SLEEP, sleeps.append)
    ledger, fake = make_store()
    fake.fail_next("delete_object", error, times=3)

    with pytest.raises(LedgerUnavailable):
        ledger.probe_delete(constants.CANARY_KEYS[0])

    assert sleeps == [1.0, 2.0]
    assert [operation for operation, _, _ in fake.calls] == ["delete_object"] * 3
    assert constants.CANARY_KEYS[0] in fake.objects


def test_canary_body_is_the_canonical_json_of_the_key():
    key = constants.CANARY_KEYS[2]

    assert rl_store.canary_body(key) == (
        b'{"canary":"research-ledger lock check","key":"' + key.encode() + b'"}'
    )


def test_check_lock_is_true_only_when_all_three_canaries_are_locked():
    ledger, fake = make_store()

    assert rl_store.check_lock(ledger) is True

    probed = [(operation, key) for operation, key, _ in fake.calls]
    assert probed == [("put_object", key) for key in constants.CANARY_KEYS]
    assert [kwargs["Body"] for _, _, kwargs in fake.calls] == [
        rl_store.canary_body(key) for key in constants.CANARY_KEYS
    ]

    ledger, fake = make_store(locked_prefixes=("research-ledger/runs/",))
    assert rl_store.check_lock(ledger) is False
    assert len(fake.calls) == 3  # every canary is tried, not just the first


def test_check_lock_raises_when_a_probe_cannot_complete(monkeypatch):
    monkeypatch.setattr(SLEEP, lambda seconds: None)
    ledger, fake = make_store()
    fake.fail_next("put_object", EndpointConnectionError(endpoint_url="https://x"), 3)

    with pytest.raises(LedgerUnavailable):
        rl_store.check_lock(ledger)


# ── the client and open_store ───────────────────────────────────────────────


def test_make_client_matches_the_nightly_client(monkeypatch):
    captured: dict[str, object] = {}

    def fake_client(service, **kwargs):
        captured["service"] = service
        captured.update(kwargs)
        return "client"

    monkeypatch.setattr(rl_store.boto3, "client", fake_client)

    assert (
        rl_store.make_client("https://r2.example", "key-id", "key-secret") == "client"
    )

    assert captured["service"] == "s3"
    assert captured["endpoint_url"] == "https://r2.example"
    assert captured["aws_access_key_id"] == "key-id"
    assert captured["aws_secret_access_key"] == "key-secret"
    assert captured["region_name"] == "auto"
    assert captured["verify"] is True
    config = captured["config"]
    assert config.signature_version == "s3v4"
    assert config.retries == {"mode": "standard", "max_attempts": 5}


def leave_the_test_run(monkeypatch):
    """Hide the variable pytest sets, as the tests of `open_store` itself must.

    Pytest sets it again at the start of each phase, so a fixture's delete does
    not last into the test body: each test calls this inside its body.
    """
    monkeypatch.delenv("PYTEST_CURRENT_TEST")


@pytest.fixture
def real_open_store(monkeypatch):
    """The calls open_store makes to make_client, captured, from a clean R2 env."""
    for name in R2_NAMES:
        monkeypatch.delenv(name, raising=False)
    made: list[tuple] = []
    monkeypatch.setattr(
        rl_store, "make_client", lambda *args: made.append(args) or "client"
    )
    return made


def test_open_store_takes_os_environ_over_the_env_files(monkeypatch, real_open_store):
    leave_the_test_run(monkeypatch)
    monkeypatch.setattr(
        envfiles,
        "read_env_files",
        lambda: [
            ("R2_ENDPOINT_URL", "https://file.example"),
            ("R2_ACCESS_KEY_ID", "file-id"),
            ("R2_SECRET_ACCESS_KEY", "file-secret"),
            ("R2_BUCKET_FULLTAPE", "file-bucket"),
            ("R2_ACCESS_KEY_ID", "file-id-later"),
        ],
    )
    monkeypatch.setenv("R2_ENDPOINT_URL", "https://environ.example")
    monkeypatch.setenv("R2_BUCKET_FULLTAPE", "environ-bucket")

    ledger = rl_store.open_store()

    assert real_open_store == [
        ("https://environ.example", "file-id-later", "file-secret")
    ]
    assert ledger.client == "client"
    assert ledger.bucket == "environ-bucket"


def test_open_store_reads_every_value_from_the_env_files_when_the_environment_has_none(
    monkeypatch, real_open_store
):
    leave_the_test_run(monkeypatch)
    monkeypatch.setattr(
        envfiles,
        "read_env_files",
        lambda: [
            ("R2_ENDPOINT_URL", "https://file.example"),
            ("R2_ACCESS_KEY_ID", "file-id"),
            ("R2_SECRET_ACCESS_KEY", "file-secret"),
            ("R2_BUCKET_FULLTAPE", "file-bucket"),
        ],
    )

    ledger = rl_store.open_store()

    assert real_open_store == [("https://file.example", "file-id", "file-secret")]
    assert ledger.bucket == "file-bucket"


def test_open_store_names_missing_variables_and_never_their_values(
    monkeypatch, real_open_store
):
    leave_the_test_run(monkeypatch)
    monkeypatch.setattr(envfiles, "read_env_files", lambda: [])
    monkeypatch.setenv("R2_ENDPOINT_URL", "https://endpoint-value.example")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "access-key-value")

    with pytest.raises(LedgerUnavailable) as raised:
        rl_store.open_store()

    message = str(raised.value)
    assert "R2_SECRET_ACCESS_KEY" in message
    assert "R2_BUCKET_FULLTAPE" in message
    assert "R2_ENDPOINT_URL" not in message
    assert "R2_ACCESS_KEY_ID" not in message
    assert "endpoint-value" not in message
    assert "access-key-value" not in message
    assert real_open_store == []


def test_open_store_treats_an_empty_value_as_missing(monkeypatch, real_open_store):
    leave_the_test_run(monkeypatch)
    monkeypatch.setattr(envfiles, "read_env_files", lambda: [])
    for name in R2_NAMES:
        monkeypatch.setenv(name, "https://x" if name == "R2_ENDPOINT_URL" else "v")
    monkeypatch.setenv("R2_BUCKET_FULLTAPE", "")

    with pytest.raises(LedgerUnavailable, match="R2_BUCKET_FULLTAPE"):
        rl_store.open_store()


def test_open_store_refuses_a_non_https_endpoint(monkeypatch, real_open_store):
    leave_the_test_run(monkeypatch)
    monkeypatch.setattr(envfiles, "read_env_files", lambda: [])
    for name in R2_NAMES:
        monkeypatch.setenv(name, "plain-value")
    monkeypatch.setenv("R2_ENDPOINT_URL", "http://insecure-value.example")

    with pytest.raises(LedgerUnavailable) as raised:
        rl_store.open_store()

    assert "R2_ENDPOINT_URL" in str(raised.value)
    assert "insecure-value" not in str(raised.value)
    assert real_open_store == []


@pytest.mark.parametrize("endpoint", ["https://", "https://bad host.example"])
def test_open_store_refuses_a_malformed_https_endpoint_without_its_value(
    monkeypatch, endpoint
):
    """boto3 raises ValueError("Invalid endpoint: <url>"); the url stays out."""
    leave_the_test_run(monkeypatch)
    monkeypatch.setattr(envfiles, "read_env_files", lambda: [])
    for name in R2_NAMES:
        monkeypatch.setenv(name, "plain-value")
    monkeypatch.setenv("R2_ENDPOINT_URL", endpoint)  # the real make_client runs

    with pytest.raises(LedgerUnavailable) as raised:
        rl_store.open_store()

    assert str(raised.value) == "R2_ENDPOINT_URL is not a valid endpoint"
    assert "bad host" not in str(raised.value)
    assert raised.value.__cause__ is None
    assert raised.value.__suppress_context__  # the ValueError's text stays out


def test_open_store_turns_a_botocore_error_from_the_client_into_unavailable(
    monkeypatch, real_open_store
):
    leave_the_test_run(monkeypatch)
    monkeypatch.setattr(envfiles, "read_env_files", lambda: [])
    for name in R2_NAMES:
        monkeypatch.setenv(name, "https://account-id.example")

    def refuse(*args):
        raise EndpointConnectionError(endpoint_url="https://account-id.example")

    monkeypatch.setattr(rl_store, "make_client", refuse)

    with pytest.raises(LedgerUnavailable) as raised:
        rl_store.open_store()

    assert "account-id" not in str(raised.value)
    assert raised.value.__suppress_context__


def test_open_store_turns_the_unverified_tls_warning_into_an_error(
    monkeypatch, real_open_store
):
    """The store installs the filter itself; pytest's own filters must not pass this."""
    leave_the_test_run(monkeypatch)
    monkeypatch.setattr(envfiles, "read_env_files", lambda: [])
    for name in R2_NAMES:
        monkeypatch.setenv(name, "https://x" if name == "R2_ENDPOINT_URL" else "v")
    insecure = urllib3.exceptions.InsecureRequestWarning

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # a baseline under which the warning is dropped
        warnings.warn("before", insecure, stacklevel=1)  # no raise
        rl_store.open_store()
        with pytest.raises(insecure):
            warnings.warn("probe", insecure, stacklevel=1)


def test_open_store_refuses_inside_a_test_run(monkeypatch):
    assert "PYTEST_CURRENT_TEST" in os.environ  # pytest sets it for this test
    for name in R2_NAMES:
        monkeypatch.setenv(name, "https://x" if name == "R2_ENDPOINT_URL" else "v")
    calls: list[tuple] = []
    monkeypatch.setattr(rl_store, "make_client", lambda *args: calls.append(args))
    reads: list[int] = []
    monkeypatch.setattr(envfiles, "read_env_files", lambda: reads.append(1) or [])

    with pytest.raises(LedgerUnavailable, match="a test may not open the real ledger"):
        rl_store.open_store()

    assert calls == []
    assert reads == []  # refused before any file was read


# ── the env-file reader ─────────────────────────────────────────────────────


@pytest.fixture
def no_git_above(monkeypatch, tmp_path):
    """Keep `git rev-parse` from finding a repository above the test's folders."""
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path.parent))


def test_read_env_files_parses_quotes_export_and_comments(
    monkeypatch, tmp_path, no_git_above
):
    root = tmp_path / "checkout"
    root.mkdir()
    (root / ".env").write_text(
        "# a comment\n"
        "\n"
        "PLAIN=one\n"
        'DOUBLE="two words"\n'
        "SINGLE='three'\n"
        "export EXPORTED=four\n"
        "  SPACED  =  five  \n"
        "EMPTY=\n"
        "EQUALS=a=b=c\n"
        "1LEADING=digit\n"
        "OVERRIDDEN=from-env\n",
        encoding="utf-8",
    )
    (root / ".env.local").write_text("OVERRIDDEN=from-local\n", encoding="utf-8")
    monkeypatch.setattr(constants, "REPO_ROOT", root)

    pairs = envfiles.read_env_files()

    assert dict(pairs) == {
        "PLAIN": "one",
        "DOUBLE": "two words",
        "SINGLE": "three",
        "EXPORTED": "four",
        "SPACED": "five",
        "EMPTY": "",
        "EQUALS": "a=b=c",
        "1LEADING": "digit",
        "OVERRIDDEN": "from-local",
    }
    assert pairs[-1] == ("OVERRIDDEN", "from-local")  # .env.local comes after .env


def test_read_env_files_gives_nothing_for_missing_files(
    monkeypatch, tmp_path, no_git_above
):
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    assert envfiles.read_env_files() == []


def test_read_env_files_reads_a_file_with_a_byte_order_mark(
    monkeypatch, tmp_path, no_git_above
):
    (tmp_path / ".env").write_bytes(b"\xef\xbb\xbfFIRST=one\n")
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    assert envfiles.read_env_files() == [("FIRST", "one")]


def _git(folder: Path, *args: str) -> None:
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "-C",
            str(folder),
            *args,
        ],
        check=True,
        capture_output=True,
    )


@pytest.fixture
def repo_and_worktree(tmp_path, no_git_above):
    main = tmp_path / "main"
    main.mkdir()
    _git(main, "init", "-b", "main")
    _git(main, "commit", "--allow-empty", "-m", "start")
    worktree = tmp_path / "worktree"
    _git(main, "worktree", "add", "-b", "feature", str(worktree))
    return main, worktree


def test_read_env_files_adds_the_main_checkouts_files_in_a_worktree(
    monkeypatch, repo_and_worktree
):
    main, worktree = repo_and_worktree
    (main / ".env").write_text("ONLY_IN_MAIN=1\n", encoding="utf-8")
    (main / ".env.local").write_text("LEDGER_NAME=from-main\n", encoding="utf-8")
    (worktree / ".env.local").write_text(
        "LEDGER_NAME=from-worktree\n", encoding="utf-8"
    )
    monkeypatch.setattr(constants, "REPO_ROOT", worktree)

    pairs = envfiles.read_env_files()

    assert pairs == [
        ("ONLY_IN_MAIN", "1"),
        ("LEDGER_NAME", "from-main"),
        ("LEDGER_NAME", "from-worktree"),
    ]
    assert dict(pairs)["LEDGER_NAME"] == "from-worktree"  # this checkout wins


@pytest.fixture
def git_calls(monkeypatch) -> list[tuple]:
    """Make `git` fail as if it were not installed, and record each attempt."""
    calls: list[tuple] = []

    def no_git(*args, **kwargs):
        calls.append(args)
        raise FileNotFoundError("git")

    monkeypatch.setattr(envfiles.subprocess, "run", no_git)
    return calls


def test_read_env_files_reads_the_main_checkout_once_without_running_git(
    monkeypatch, repo_and_worktree, git_calls
):
    main, _ = repo_and_worktree
    (main / ".env.local").write_text("LEDGER_NAME=from-main\n", encoding="utf-8")
    monkeypatch.setattr(constants, "REPO_ROOT", main)

    # `.git` is a directory here: this is the main checkout, so no git is needed
    # and a git failure changes nothing.
    assert envfiles.read_env_files() == [("LEDGER_NAME", "from-main")]
    assert git_calls == []


def test_read_env_files_reads_only_this_checkout_when_there_is_no_git_entry(
    monkeypatch, tmp_path, no_git_above, git_calls
):
    # The nightly image: no `.git`, no git binary, no env files to find elsewhere.
    (tmp_path / ".env.local").write_text("LEDGER_NAME=here\n", encoding="utf-8")
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    assert envfiles.read_env_files() == [("LEDGER_NAME", "here")]
    assert git_calls == []


_GIT_FAILURES = [
    pytest.param(FileNotFoundError("git"), id="git is missing"),
    pytest.param(subprocess.CalledProcessError(128, ["git"]), id="git exits non-zero"),
    pytest.param(subprocess.TimeoutExpired(["git"], 10), id="git times out"),
]


@pytest.mark.parametrize("failure", _GIT_FAILURES)
def test_read_env_files_raises_when_a_worktrees_main_checkout_cannot_be_found(
    monkeypatch, repo_and_worktree, failure
):
    main, worktree = repo_and_worktree
    (main / ".env.local").write_text("LEDGER_NAME=main-only-value\n", encoding="utf-8")
    (worktree / ".env.local").write_text("LEDGER_NAME=here\n", encoding="utf-8")
    monkeypatch.setattr(constants, "REPO_ROOT", worktree)

    def failing(*args, **kwargs):
        raise failure

    monkeypatch.setattr(envfiles.subprocess, "run", failing)

    with pytest.raises(LedgerUnavailable) as raised:
        envfiles.read_env_files()

    message = str(raised.value)
    assert "main checkout" in message
    assert "env files cannot be read" in message
    # Names the failure, never an env value or a path.
    assert type(failure).__name__ in message
    assert "main-only-value" not in message
    assert str(main) not in message
    assert str(worktree) not in message


def test_read_env_files_raises_for_a_worktree_whose_link_was_pruned(
    monkeypatch, repo_and_worktree
):
    main, worktree = repo_and_worktree
    (main / ".env.local").write_text("LEDGER_NAME=from-main\n", encoding="utf-8")
    shutil.rmtree(main / ".git" / "worktrees")  # what `git worktree prune` leaves
    monkeypatch.setattr(constants, "REPO_ROOT", worktree)

    # Real git, which now refuses: the answer is an error, not this checkout alone.
    with pytest.raises(LedgerUnavailable, match="main checkout"):
        envfiles.read_env_files()


def test_read_env_files_raises_when_git_answers_nothing_in_a_worktree(
    monkeypatch, repo_and_worktree
):
    _, worktree = repo_and_worktree
    (worktree / ".env.local").write_text("LEDGER_NAME=here\n", encoding="utf-8")
    monkeypatch.setattr(constants, "REPO_ROOT", worktree)
    monkeypatch.setattr(
        envfiles.subprocess,
        "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(args, 0, stdout="\n"),
    )

    # An empty answer must not turn into the cwd, or into this checkout alone.
    with pytest.raises(LedgerUnavailable, match="main checkout"):
        envfiles.read_env_files()


def test_open_store_reports_a_worktree_whose_main_checkout_cannot_be_found(
    monkeypatch, repo_and_worktree, real_open_store, git_calls
):
    leave_the_test_run(monkeypatch)
    _, worktree = repo_and_worktree
    monkeypatch.setattr(constants, "REPO_ROOT", worktree)

    # The cause is named, not "R2 is not configured": the credentials may well be
    # in the main checkout's files.
    with pytest.raises(LedgerUnavailable, match="main checkout"):
        rl_store.open_store()
    assert len(git_calls) == 1
    assert real_open_store == []


def test_read_env_files_cuts_an_inline_comment_as_python_dotenv_does(
    monkeypatch, tmp_path, no_git_above
):
    (tmp_path / ".env").write_text(
        "PLAIN=aaaa1111bbbb # trailing note\n"
        'QUOTED="cccc2222dddd" # note\n'
        "SINGLE='iiii5555jjjj'   # note with 'quotes' in it\n"
        "TABBED=kkkk6666llll\t# note\n"
        "NOSPACE=eeee3333#ffff\n"
        'INSIDE="gggg # hhhh"\n'
        "HASH_FIRST=#abc\n"
        "EMPTY_THEN_NOTE= # just a note\n"
        'NO_SPACE_QUOTED="mmmm7777nnnn"#note\n'
        "TRAILING_SPACE=oooo8888pppp   \n",
        encoding="utf-8",
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    assert dict(envfiles.read_env_files()) == {
        "PLAIN": "aaaa1111bbbb",
        "QUOTED": "cccc2222dddd",
        "SINGLE": "iiii5555jjjj",
        "TABBED": "kkkk6666llll",
        "NOSPACE": "eeee3333#ffff",
        "INSIDE": "gggg # hhhh",
        "HASH_FIRST": "#abc",
        # Whitespace after `=` and then `#`: the value is empty, as in 1.2.4.
        "EMPTY_THEN_NOTE": "",
        "NO_SPACE_QUOTED": "mmmm7777nnnn",
        "TRAILING_SPACE": "oooo8888pppp",
    }


@pytest.fixture
def read_env(monkeypatch, tmp_path, no_git_above):
    """Write one env file's text and return the pairs `read_env_files` gives."""
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    def read(text: str, file_name: str = ".env") -> list[tuple[str, str]]:
        (tmp_path / file_name).write_text(text, encoding="utf-8")
        return envfiles.read_env_files()

    return read


# Each case: one line of a file, then the pairs it gives. A quoted value that
# python-dotenv (1.2.4) decodes gives the text as written first, then the decoded
# text, under the same name, so the last pair is what the study's loader holds
# and redaction knows both. Raw strings: every backslash is in the file.
_ESCAPED_LINES = [
    pytest.param(
        r'K="ab\"cd"', [("K", r"ab\"cd"), ("K", 'ab"cd')], id="escaped double quote"
    ),
    pytest.param(
        r'K="line1\nline2"',
        [("K", r"line1\nline2"), ("K", "line1\nline2")],
        id="backslash-n becomes a newline",
    ),
    pytest.param(
        r"K='ab\'cd'", [("K", r"ab\'cd"), ("K", "ab'cd")], id="escaped single quote"
    ),
    pytest.param(
        r'K="ab\\cd"', [("K", r"ab\\cd"), ("K", r"ab\cd")], id="escaped backslash"
    ),
    pytest.param(
        r"K='ab\\cd'", [("K", r"ab\\cd"), ("K", r"ab\cd")], id="single-quoted backslash"
    ),
    pytest.param(
        r'K="ab\'cd"', [("K", r"ab\'cd"), ("K", "ab'cd")], id="double-quoted escaped '"
    ),
    pytest.param(
        r'K="a\tb\ac\bd\fe\rf\vg"',
        [("K", r"a\tb\ac\bd\fe\rf\vg"), ("K", "a\tb\ac\bd\fe\rf\vg")],
        id="the other double-quote escapes",
    ),
    pytest.param(r'K="a\$b"', [("K", r"a\$b")], id="an escape dotenv leaves alone"),
    pytest.param(r"K='ab\ncd'", [("K", r"ab\ncd")], id="single quotes: no \\n"),
    pytest.param(r"K='ab\"cd'", [("K", r"ab\"cd")], id='single quotes: no \\"'),
    pytest.param(r"K=ab\ncd", [("K", r"ab\ncd")], id="unquoted: no decoding"),
    pytest.param(
        r'K="ab\" # xyz"',
        [("K", r"ab\" # xyz"), ("K", 'ab" # xyz')],
        id="an escaped quote does not end the value",
    ),
    pytest.param(
        r"K='ab\' # xyz'",
        [("K", r"ab\' # xyz"), ("K", "ab' # xyz")],
        id="an escaped single quote does not end it either",
    ),
    pytest.param(
        r'K="ab\"cd" # note',
        [("K", r"ab\"cd"), ("K", 'ab"cd')],
        id="a comment after the closing quote",
    ),
]


@pytest.mark.parametrize("line, pairs", _ESCAPED_LINES)
def test_read_env_files_reads_a_quoted_value_as_written_and_as_decoded(
    read_env, line, pairs
):
    assert read_env(line + "\n") == pairs


def test_read_env_files_ends_on_the_decoded_form_so_a_dict_holds_it(read_env):
    pairs = read_env('R2_BUCKET_FULLTAPE="ab\\"cd"\nOTHER=plain-value\n')

    assert dict(pairs)["R2_BUCKET_FULLTAPE"] == 'ab"cd'
    assert pairs[-1] == ("OTHER", "plain-value")


@pytest.mark.parametrize(
    "line",
    [
        pytest.param('SECRET_PIN="abcdwxyz', id="a double quote never closes"),
        pytest.param("SECRET_PIN='abcdwxyz", id="a single quote never closes"),
        pytest.param('SECRET_PIN="abcdwxyz\\"', id="the only closing quote is escaped"),
        pytest.param("SECRET_PIN='abcdwxyz\\'", id="the same in single quotes"),
        pytest.param("SECRET_PIN=\"abcdwxyz'", id="mismatched quotes"),
        pytest.param('SECRET_PIN="', id="a lone quote"),
        pytest.param('SECRET_PIN="abcdwxyz" extra', id="text after the closing quote"),
        pytest.param('SECRET_PIN="abcd"wxyz"', id="a quote inside, unescaped"),
    ],
)
def test_read_env_files_raises_for_a_quoted_value_that_does_not_close(read_env, line):
    # A multi-line value reads as its first line only, and a value that a reader
    # cannot parse is one redaction might miss: refuse, naming no value.
    with pytest.raises(LedgerUnavailable) as raised:
        read_env(f"BEFORE=fine-value\n{line}\n", ".env.local")

    message = str(raised.value)
    assert ".env.local" in message
    assert "line 2" in message
    assert "does not close" in message
    # A key may be pasted text, so the message names the place, not the variable.
    assert "SECRET_PIN" not in message
    assert "abcd" not in message
    assert "wxyz" not in message


def test_read_env_files_raises_for_a_multi_line_quoted_value(read_env):
    with pytest.raises(LedgerUnavailable, match=r"line 1 of \.env\b") as raised:
        read_env('MULTI_LINE="first-line-text\nsecond-line-text"\n')

    assert "MULTI_LINE" not in str(raised.value)
    assert "first-line-text" not in str(raised.value)
    assert "second-line-text" not in str(raised.value)


def test_read_env_files_names_no_key_even_when_the_key_is_a_pasted_url(read_env):
    line = "https://user:pw@host.example/?token=abcdefgh1234\n"

    # Read as a key and a value, as python-dotenv reads it...
    assert read_env(line) == [("https://user:pw@host.example/?token", "abcdefgh1234")]
    # ...and when the value does not close, the key is not in the message.
    with pytest.raises(LedgerUnavailable) as raised:
        read_env('https://user:pw@host.example/?token="abcdefgh1234\n')

    assert "user:pw" not in str(raised.value)
    assert "host.example" not in str(raised.value)


# python-dotenv 1.2.4 interpolates `${NAME}` and `${NAME:-default}` in every value
# it reads (`dotenv/main.py` `resolve_variables`, `dotenv/variables.py`
# `_posix_variable`): double-quoted, single-quoted and unquoted alike, with no
# exemption for single quotes. A value holding one is not the text in the file.
@pytest.mark.parametrize(
    "line",
    [
        pytest.param('D="${NOPE_UNSET:-fallback-secret-bbbb}"', id="a default"),
        pytest.param('P="ab${zz}cd-pw"', id="a name in double quotes"),
        pytest.param("S='ab${zz}cd-pw'", id="single quotes are interpolated too"),
        pytest.param("U=ab${zz}cd-pw", id="unquoted"),
        pytest.param('E="ab\\${zz}cd-pw"', id="a backslash does not protect it"),
        pytest.param("N=${}", id="an empty name"),
        pytest.param("M=${zz:-}", id="an empty default"),
        pytest.param('W="line\\n${zz}"', id="after an escape that decodes"),
        pytest.param("X=aaa${zz}bbb # note", id="before an inline comment"),
    ],
)
def test_read_env_files_raises_for_a_value_python_dotenv_would_interpolate(
    read_env, line
):
    with pytest.raises(LedgerUnavailable) as raised:
        read_env(f"BEFORE=fine-value\n{line}\n", ".env.local")

    message = str(raised.value)
    assert ".env.local" in message
    assert "line 2" in message
    assert "interpolate" in message
    for text in ("fallback-secret-bbbb", "NOPE_UNSET", "zz", "cd-pw", "fine-value"):
        assert text not in message


@pytest.mark.parametrize(
    "line, pairs",
    [
        pytest.param("T=ab$zz-cd", [("T", "ab$zz-cd")], id="a dollar and a name"),
        pytest.param("B=ab${zz", [("B", "ab${zz")], id="a brace that never closes"),
        pytest.param("A=${", [("A", "${")], id="a dollar and a brace"),
        pytest.param("S=a$ {zz}", [("S", "a$ {zz}")], id="a space after the dollar"),
        pytest.param("F=a{zz}", [("F", "a{zz}")], id="braces with no dollar"),
        pytest.param("C=abc # ${zz}", [("C", "abc")], id="in an inline comment"),
        pytest.param(
            'Q="abc" # ${zz}', [("Q", "abc")], id="in a comment after a quote"
        ),
        pytest.param("# G=${zz}", [], id="in a whole-line comment"),
    ],
)
def test_read_env_files_reads_a_value_with_no_interpolation_in_it(
    read_env, line, pairs
):
    assert read_env(line + "\n") == pairs


def test_read_env_files_splits_lines_only_where_python_dotenv_does(read_env):
    # Unicode line separators inside a value are part of it (dotenv splits on
    # \r\n, \n and \r only); `str.splitlines()` would cut the value short.
    value = "abcd efgh\x85ijkl\x0bmnop"

    assert read_env(f"K={value}\nNEXT=after\n") == [("K", value), ("NEXT", "after")]


# Each case: one line of a file, then the pairs it gives. A key is read by
# python-dotenv 1.2.4's grammar: `'quoted key'`, or any run of characters that
# are not `=`, `#` or whitespace, after an optional `export` and horizontal
# whitespace (a tab counts).
_KEY_LINES = [
    pytest.param("FOO.BAR=dot-value", [("FOO.BAR", "dot-value")], id="a dot"),
    pytest.param("FOO-BAR=dash-value", [("FOO-BAR", "dash-value")], id="a dash"),
    pytest.param("1LEADING=digit-value", [("1LEADING", "digit-value")], id="a digit"),
    pytest.param(
        "'QUOTED KEY'=quoted-value",
        [("QUOTED KEY", "quoted-value")],
        id="a single-quoted key",
    ),
    pytest.param(
        "'EQ=KEY'=equals-value",
        [("EQ=KEY", "equals-value")],
        id="a quoted key holds an equals sign",
    ),
    pytest.param(
        "'HASH#KEY'  =  hash-value",
        [("HASH#KEY", "hash-value")],
        id="a quoted key holds a hash and spaces surround the equals sign",
    ),
    pytest.param(
        '"DQ"=double-value',
        [('"DQ"', "double-value")],
        id="a double quote is part of an unquoted key",
    ),
    pytest.param(
        "export\tTAB=tab-value", [("TAB", "tab-value")], id="a tab after export"
    ),
    pytest.param(
        "export   SPACES=spaces-value",
        [("SPACES", "spaces-value")],
        id="several spaces after export",
    ),
    pytest.param(
        "export 'QUOTED EXPORT'=quoted-export-value",
        [("QUOTED EXPORT", "quoted-export-value")],
        id="export before a quoted key",
    ),
    pytest.param(
        "export=plain-value",
        [("export", "plain-value")],
        id="export with no whitespace after it is the key",
    ),
    pytest.param(
        "exportFOO=joined-value",
        [("exportFOO", "joined-value")],
        id="export joined to the key is part of the key",
    ),
    pytest.param("FOO", [], id="a key with no equals sign has no value"),
    pytest.param("FOO \t ", [], id="a bare key then trailing whitespace"),
    pytest.param("FOO   # a note", [], id="a bare key then a comment"),
    pytest.param("FOO#BAR=baz-value", [], id="a hash ends an unquoted key"),
    pytest.param("export FOO", [], id="a bare exported key"),
    pytest.param("export", [], id="export alone is a bare key"),
    pytest.param("export # a note", [], id="export then a comment"),
]


@pytest.mark.parametrize("line, pairs", _KEY_LINES)
def test_read_env_files_reads_keys_as_python_dotenv_does(read_env, line, pairs):
    assert read_env(f"BEFORE=first-value\n{line}\nAFTER=last-value\n") == [
        ("BEFORE", "first-value"),
        *pairs,
        ("AFTER", "last-value"),
    ]


# Lines python-dotenv 1.2.4 cannot read as a binding or a comment. Each holds
# `zqxj`, and the message must not hold it, nor any other word of the line.
@pytest.mark.parametrize(
    "line",
    [
        pytest.param("zqxj some words", id="words with no equals sign"),
        pytest.param("zqxj zqxj=quartz", id="text after a bare key"),
        pytest.param("'zqxj=quartz", id="a quoted key that never closes"),
        pytest.param("''=zqxj", id="an empty quoted key"),
        pytest.param("'zqxj'b=quartz", id="text after a quoted key"),
        pytest.param("export =zqxj", id="export, whitespace, then an equals sign"),
        pytest.param("=zqxj", id="an equals sign with no key"),
        pytest.param("export \t", id="export, whitespace, then nothing"),
    ],
)
def test_read_env_files_raises_for_a_line_python_dotenv_cannot_read(read_env, line):
    with pytest.raises(LedgerUnavailable) as raised:
        read_env(f"BEFORE=fine-value\n{line}\n", ".env.local")

    message = str(raised.value)
    assert ".env.local" in message
    assert "line 2" in message
    assert "not blank, a comment or a binding" in message
    for word in ("zqxj", "quartz", "words", "export", "fine-value"):
        assert word not in message


def test_read_env_files_reads_an_odd_looking_value_that_still_parses(read_env):
    # One key and a value that holds spaces and an equals sign: dotenv reads it.
    assert read_env("zqxj=1 zqxj BAR=quartz\n") == [("zqxj", "1 zqxj BAR=quartz")]


def test_open_store_reads_credentials_that_carry_inline_comments(
    monkeypatch, tmp_path, no_git_above, real_open_store
):
    leave_the_test_run(monkeypatch)
    (tmp_path / ".env.local").write_text(
        "R2_ENDPOINT_URL=https://file.example # the account endpoint\n"
        'R2_ACCESS_KEY_ID="file-id" # the key id\n'
        "R2_SECRET_ACCESS_KEY='file-secret' # the secret\n"
        "R2_BUCKET_FULLTAPE=file-bucket # the private bucket\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    ledger = rl_store.open_store()

    assert real_open_store == [("https://file.example", "file-id", "file-secret")]
    assert ledger.bucket == "file-bucket"


def test_open_store_reads_credentials_under_the_keys_dotenv_reads(
    monkeypatch, tmp_path, no_git_above, real_open_store
):
    leave_the_test_run(monkeypatch)
    (tmp_path / ".env.local").write_text(
        "export\tR2_ENDPOINT_URL=https://file.example\n"
        "'R2_ACCESS_KEY_ID' = 'file-id'\n"
        "export   R2_SECRET_ACCESS_KEY=file-secret\n"
        "'R2_BUCKET_FULLTAPE'=file-bucket\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(constants, "REPO_ROOT", tmp_path)

    ledger = rl_store.open_store()

    assert real_open_store == [("https://file.example", "file-id", "file-secret")]
    assert ledger.bucket == "file-bucket"


# ── the package ─────────────────────────────────────────────────────────────


def test_the_package_refuses_a_second_import_name(monkeypatch):
    monkeypatch.syspath_prepend(str(ML_ROOT))
    monkeypatch.delitem(sys.modules, "src", raising=False)
    importlib.invalidate_caches()

    with pytest.raises(ImportError, match="research_ledger") as raised:
        importlib.import_module("src.research_ledger")

    assert not isinstance(raised.value, ModuleNotFoundError)
    assert "must be imported as research_ledger" in str(raised.value)
    assert "src.research_ledger" not in sys.modules


_IMPORT_PROBE = """
import json, sys
sys.path.insert(0, sys.argv[1])
events = []
def hook(event, args):
    if event in ("socket.connect", "socket.getaddrinfo"):
        events.append(event)
    elif event == "open" and str(args[0]).replace("\\\\", "/").endswith((".env", ".env.local")):
        events.append("open " + str(args[0]))
sys.addaudithook(hook)
import boto3, urllib3, warnings  # these add warning filters of their own, first
filters_before = list(warnings.filters)
import research_ledger.store, research_ledger.envfiles
loaded = [name for name in ("pandas", "polars", "pyarrow") if name in sys.modules]
print(json.dumps({
    "loaded": loaded,
    "events": events,
    "filters_changed": warnings.filters != filters_before,
}))
"""


def test_importing_the_package_does_no_io_and_loads_no_frames():
    env = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith("R2_") and name != "PYTEST_CURRENT_TEST"
    }

    result = subprocess.run(
        [sys.executable, "-I", "-c", _IMPORT_PROBE, str(ML_ROOT / "src")],
        capture_output=True,
        text=True,
        env=env,
        timeout=120,
    )

    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {
        "loaded": [],
        "events": [],
        "filters_changed": False,
    }


# ── the double itself ───────────────────────────────────────────────────────


def test_the_ledger_store_fixture_swaps_open_store_and_the_env_reader(
    ledger_store,  # noqa: F811 (an imported fixture, used as a parameter)
):
    assert rl_store.open_store() is ledger_store
    assert envfiles.read_env_files() == []
    assert isinstance(ledger_store.client, FakeS3)
    assert set(ledger_store.client.objects) == set(constants.CANARY_KEYS)


def test_fake_s3_stamps_each_write_from_its_clock_and_advances_it():
    fake = FakeS3()
    assert fake.now == CLOCK_START
    fake.put_object(Key="research-ledger/a", Body=b"1")
    fake.put_object(Key="research-ledger/b", Body=b"2")
    later = CLOCK_START + timedelta(days=400)
    fake.now = later
    fake.put_object(Key="research-ledger/c", Body=b"3")

    stamps = [fake.objects[f"research-ledger/{name}"].last_modified for name in "abc"]

    assert stamps[0] == CLOCK_START
    assert stamps[1] == CLOCK_START + timedelta(milliseconds=1)
    assert stamps[2] == later
    assert fake.now == later + timedelta(milliseconds=1)


def test_fake_s3_fail_next_matches_a_key_pattern_and_counts_down():
    fake = FakeS3(locked_prefixes=())
    boom = RuntimeError("injected")
    fake.fail_next("put_object", boom, times=2, key="research-ledger/runs/*/start.json")

    fake.put_object(Key="research-ledger/runs/a/finish.json", Body=b"1")  # no match
    for _ in range(2):
        with pytest.raises(RuntimeError, match="injected"):
            fake.put_object(Key="research-ledger/runs/a/start.json", Body=b"1")
    fake.put_object(Key="research-ledger/runs/a/start.json", Body=b"1")  # used up

    assert [key for _, key, _ in fake.calls].count(
        "research-ledger/runs/a/start.json"
    ) == 3
    assert set(fake.objects) == {
        "research-ledger/runs/a/finish.json",
        "research-ledger/runs/a/start.json",
    }


def test_fake_s3_locks_overwrites_and_deletes_only_under_a_locked_prefix():
    fake = FakeS3(locked_prefixes=("research-ledger/",))
    fake.seed("research-ledger/x", b"1")
    fake.seed("elsewhere/x", b"1")

    for call in (
        lambda: fake.put_object(Key="research-ledger/x", Body=b"2"),
        lambda: fake.put_object(Key="research-ledger/x", Body=b"2", IfNoneMatch="*"),
        lambda: fake.delete_object(Key="research-ledger/x"),
    ):
        with pytest.raises(ClientError) as raised:
            call()
        response = raised.value.response
        assert response["ResponseMetadata"]["HTTPStatusCode"] == 409
        assert response["Error"]["Code"] == LOCK_CODE

    with pytest.raises(ClientError) as raised:
        fake.put_object(Key="elsewhere/x", Body=b"2", IfNoneMatch="*")
    assert raised.value.response["ResponseMetadata"]["HTTPStatusCode"] == 412
    fake.put_object(Key="elsewhere/x", Body=b"3")
    fake.delete_object(Key="elsewhere/x")
    assert "elsewhere/x" not in fake.objects
    assert fake.objects["research-ledger/x"].body == b"1"
