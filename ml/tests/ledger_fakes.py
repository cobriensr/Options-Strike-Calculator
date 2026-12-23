"""An in-memory S3 that copies R2's lock behaviour, for the research ledger's tests.

`FakeS3` answers the five calls `research_ledger.store.LedgerStore` makes
(put_object, head_object, get_object, list_objects_v2, delete_object) in boto3's
shape. It never reaches botocore's network layer, so the suite's store guard
stays quiet. Real R2 answers, as read on 2026-12-22 and checked live by the
owner's `verify-lock` (Task 2):

- a PUT or a DELETE over an existing key under a lock rule is 409
  `ObjectLockedByBucketPolicy`, with or without `If-None-Match`;
- `If-None-Match: *` over an existing key with no lock rule is 412
  `PreconditionFailed`;
- HEAD and GET of a missing key are 404.

A test that wants a failure calls `fail_next`. A test that wants the ledger
in a module that opens it through `research_ledger.store.open_store` uses the
`ledger_store` fixture. Until Task 7 replaces it with the conftest's autouse
fixture, a test module imports it with
`from ledger_fakes import ledger_store  # noqa: F401`.
"""

from __future__ import annotations

import fnmatch
import hashlib
import io
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from botocore.exceptions import ClientError

from research_ledger import constants, store

BUCKET = "ledger-test-bucket"
LOCK_CODE = "ObjectLockedByBucketPolicy"
CLOCK_START = datetime(2026, 12, 22, tzinfo=UTC)
DEFAULT_MAX_KEYS = 1000


@dataclass
class StoredObject:
    body: bytes
    content_type: str
    metadata: dict[str, str]
    last_modified: datetime


@dataclass
class _Failure:
    operation: str
    error: BaseException
    remaining: int
    key_pattern: str | None


def client_error(status: int, code: str, operation: str) -> ClientError:
    """A botocore ClientError shaped like the one boto3 raises for an S3 answer."""
    return ClientError(
        {
            "Error": {"Code": code, "Message": f"fake {code}"},
            "ResponseMetadata": {"HTTPStatusCode": status},
        },
        operation,
    )


class FakeS3:
    locked_prefixes: tuple[str, ...]
    objects: dict[str, StoredObject]
    calls: list[tuple[str, str, dict]]
    now: datetime

    def __init__(self, locked_prefixes: tuple[str, ...] = ("research-ledger/",)):
        self.locked_prefixes = locked_prefixes
        self.objects = {}
        self.calls = []
        self.now = CLOCK_START
        self._failures: list[_Failure] = []

    def fail_next(
        self,
        operation: str,
        error: BaseException,
        times: int = 1,
        *,
        key: str | None = None,
    ) -> None:
        """Raise `error` from the next `times` matching calls to `operation`.

        `key` is an fnmatch pattern over the call's key (a list call's prefix);
        None matches any key. A failed call is still recorded in `calls`.
        """
        self._failures.append(_Failure(operation, error, times, key))

    def seed(self, key: str, body: bytes, *, sha256: str | None = None) -> None:
        """Put an object in directly: no call is recorded and no lock applies.

        `sha256` defaults to the body's own digest; pass another value to seed
        an object whose metadata does not match its body.
        """
        digest = sha256 if sha256 is not None else hashlib.sha256(body).hexdigest()
        self._write(key, body, "application/json", {"sha256": digest})

    # boto3-shaped operations ------------------------------------------------

    def put_object(self, **kwargs: Any) -> dict[str, Any]:
        key = kwargs["Key"]
        self._enter("put_object", key, kwargs)
        if key in self.objects:
            if self._is_locked(key):
                raise client_error(409, LOCK_CODE, "PutObject")
            if kwargs.get("IfNoneMatch") == "*":
                raise client_error(412, "PreconditionFailed", "PutObject")
        body = kwargs["Body"]
        if not isinstance(body, bytes):
            body = body.read()
        self._write(
            key,
            body,
            kwargs.get("ContentType", "binary/octet-stream"),
            dict(kwargs.get("Metadata", {})),
        )
        return {"ResponseMetadata": {"HTTPStatusCode": 200}}

    def head_object(self, **kwargs: Any) -> dict[str, Any]:
        key = kwargs["Key"]
        self._enter("head_object", key, kwargs)
        if key not in self.objects:
            raise client_error(404, "404", "HeadObject")
        return self._description(self.objects[key])

    def get_object(self, **kwargs: Any) -> dict[str, Any]:
        key = kwargs["Key"]
        self._enter("get_object", key, kwargs)
        if key not in self.objects:
            raise client_error(404, "NoSuchKey", "GetObject")
        stored = self.objects[key]
        return {**self._description(stored), "Body": io.BytesIO(stored.body)}

    def list_objects_v2(self, **kwargs: Any) -> dict[str, Any]:
        prefix = kwargs.get("Prefix", "")
        self._enter("list_objects_v2", prefix, kwargs)
        max_keys = kwargs.get("MaxKeys", DEFAULT_MAX_KEYS)
        keys = sorted(key for key in self.objects if key.startswith(prefix))
        token = kwargs.get("ContinuationToken")
        if token is not None:
            keys = [key for key in keys if key > token]
        page, rest = keys[:max_keys], keys[max_keys:]
        response: dict[str, Any] = {
            "KeyCount": len(page),
            "IsTruncated": bool(rest),
            "ResponseMetadata": {"HTTPStatusCode": 200},
        }
        if page:
            response["Contents"] = [
                {
                    "Key": key,
                    "Size": len(self.objects[key].body),
                    "LastModified": self.objects[key].last_modified,
                }
                for key in page
            ]
        if rest:
            response["NextContinuationToken"] = page[-1]
        return response

    def delete_object(self, **kwargs: Any) -> dict[str, Any]:
        key = kwargs["Key"]
        self._enter("delete_object", key, kwargs)
        if key in self.objects:
            if self._is_locked(key):
                raise client_error(409, LOCK_CODE, "DeleteObject")
            del self.objects[key]
        return {"ResponseMetadata": {"HTTPStatusCode": 204}}

    # internals --------------------------------------------------------------

    def _enter(self, operation: str, key: str, kwargs: dict[str, Any]) -> None:
        """Record the call, then raise the failure queued for it, if any."""
        self.calls.append((operation, key, dict(kwargs)))
        for failure in self._failures:
            if failure.operation != operation or failure.remaining <= 0:
                continue
            if failure.key_pattern is not None and not fnmatch.fnmatchcase(
                key, failure.key_pattern
            ):
                continue
            failure.remaining -= 1
            raise failure.error

    def _is_locked(self, key: str) -> bool:
        return any(key.startswith(prefix) for prefix in self.locked_prefixes)

    def _write(
        self, key: str, body: bytes, content_type: str, metadata: dict[str, str]
    ) -> None:
        """Stamp the object with the clock, then advance the clock by 1 ms."""
        self.objects[key] = StoredObject(body, content_type, metadata, self.now)
        self.now += timedelta(milliseconds=1)

    @staticmethod
    def _description(stored: StoredObject) -> dict[str, Any]:
        return {
            "ContentLength": len(stored.body),
            "ContentType": stored.content_type,
            "LastModified": stored.last_modified,
            "Metadata": dict(stored.metadata),
            "ResponseMetadata": {"HTTPStatusCode": 200},
        }


def make_store(**fake_kwargs: Any) -> tuple[store.LedgerStore, FakeS3]:
    """A LedgerStore over a FakeS3 that already holds the three lock canaries."""
    fake = FakeS3(**fake_kwargs)
    for key in constants.CANARY_KEYS:
        fake.seed(key, store.canary_body(key))
    return store.LedgerStore(fake, BUCKET), fake


@pytest.fixture
def ledger_store(monkeypatch: pytest.MonkeyPatch) -> store.LedgerStore:
    """The in-memory ledger; the fake is `ledger_store.client`.

    It also patches `research_ledger.store.open_store` to return this store and
    `research_ledger.envfiles.read_env_files` to return nothing, so no test
    reads the real .env.local through `secret_values()`. Task 7 replaces it.
    """
    ledger, _ = make_store()
    monkeypatch.setattr("research_ledger.store.open_store", lambda: ledger)
    monkeypatch.setattr("research_ledger.envfiles.read_env_files", lambda: [])
    return ledger
