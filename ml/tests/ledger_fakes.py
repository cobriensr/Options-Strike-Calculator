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

A test that wants a failure calls `fail_next`. Every test runs against an
in-memory ledger: the conftest's research ledger section (ml/conftest.py and
scripts/conftest.py) loads this module by path, runs the session inside
`offline_ledger` and gives each test a fresh store through its autouse
`ledger_store` fixture. `HOLDER` is what `research_ledger.store.open_store` hands
out. `runs` reads a fake's records back for a study's test, and `the_run` reads the
one run it expects. A test that needs the real `open_store` or `read_env_files`
carries `@pytest.mark.real_ledger_store`. `spy_on_observe_all_history` counts the
calls a study makes to declare its load undated, and `spy_on_observe_dates` lists
the values it observed. A test module takes the fixture as a parameter and never
imports it: an imported one would override the conftest's autouse fixture in that
module.
"""

from __future__ import annotations

import fnmatch
import hashlib
import io
import json
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from botocore.exceptions import ClientError

from research_ledger import constants, envfiles, store
from research_ledger.ledger import Run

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


def runs(
    fake: FakeS3, study: str
) -> list[tuple[dict[str, Any], dict[str, Any] | None]]:
    """Each run of `study` the fake holds: its parsed start and its parsed finish,
    or None when it has no finish, by the start object's LastModified, oldest first.

    A key under a run's `files/` or `notes/`, another study's run and a study whose
    slug only starts with `study` are not runs of it.
    """
    prefix = f"{constants.RUNS_PREFIX}{study}/"
    starts = sorted(
        (stored.last_modified, key)
        for key, stored in fake.objects.items()
        if key.startswith(prefix)
        and key.endswith("/start.json")
        and key.count("/") == prefix.count("/") + 1
    )
    found = []
    for _, key in starts:
        finish = fake.objects.get(key.removesuffix("start.json") + "finish.json")
        found.append(
            (
                json.loads(fake.objects[key].body),
                None if finish is None else json.loads(finish.body),
            )
        )
    return found


def spy_on_observe_all_history(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Count the calls to `Run.observe_all_history`, running the real one each time.

    Returns a list that gains the run id of each call. A study that observes no date
    records a null window with or without the call, so the recorded window cannot
    show that it declared its load undated: only this spy can.
    """
    declared: list[str] = []
    real = Run.observe_all_history

    def spy(self: Run) -> None:
        declared.append(self.run_id)
        real(self)

    monkeypatch.setattr(Run, "observe_all_history", spy)
    return declared


def the_run(
    ledger_store: store.LedgerStore, study: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    """The start and finish records of the one run of `study` this test's ledger holds.

    The test fails when the ledger holds no run of the study, more than one, or one with
    no finish record.
    """
    [(start, finish)] = runs(ledger_store.client, study)
    assert finish is not None
    return start, finish


def spy_on_observe_dates(monkeypatch: pytest.MonkeyPatch) -> list[list[Any]]:
    """The values each `Run.observe_dates` call is given, in call order, running the real one.

    Each call's values come back as a list, as the study passed them (dates, datetimes or
    text). A run that also declares all history records a null window, and the record
    cannot show which days the study observed: only the calls can.
    """
    seen: list[list[Any]] = []
    real = Run.observe_dates

    def spy(self: Run, values: Any) -> None:
        values = list(values)
        seen.append(values)
        real(self, values)

    monkeypatch.setattr(Run, "observe_dates", spy)
    return seen


@dataclass
class Holder:
    """What `research_ledger.store.open_store` hands out, while a session is patched.

    `current` is the store of the running test, or the fallback between tests.
    `fallback` takes everything written outside a test's own fixture, such as a
    module-scoped fixture's run. `originals` keeps the real `open_store` and
    `read_env_files`, for the tests that carry `real_ledger_store`.
    """

    current: store.LedgerStore | None = None
    fallback: store.LedgerStore | None = None
    originals: dict[str, Callable[..., Any]] = field(default_factory=dict)


HOLDER = Holder()


@contextmanager
def offline_ledger(extra_roots: Sequence[Path] = ()) -> Iterator[Holder]:
    """Run the block against an in-memory ledger; everything is restored on exit.

    The conftest wraps the whole session in it, and `capture_pin_goldens.py` wraps
    its scenario loop. Inside it:

    - `store.open_store` returns `HOLDER.current`, and `envfiles.read_env_files`
      returns nothing, so no `.env.local` is read;
    - `constants.ATTACHMENT_ROOTS` is the original roots plus `extra_roots`, for
      a report that lands under a temporary folder;
    - the nightly child variables are gone from `os.environ`, so a run cannot be
      taken for a child that records nothing;
    - `HOLDER.current` and `HOLDER.fallback` are one new store, and
      `HOLDER.originals` holds the `open_store` and `read_env_files` it replaced.
    """
    saved = (HOLDER.current, HOLDER.fallback, HOLDER.originals)
    with pytest.MonkeyPatch.context() as patches:
        originals = {
            "open_store": store.open_store,
            "read_env_files": envfiles.read_env_files,
        }
        patches.setattr(store, "open_store", lambda: HOLDER.current)
        patches.setattr(envfiles, "read_env_files", lambda: [])
        patches.setattr(
            constants,
            "ATTACHMENT_ROOTS",
            (
                *constants.ATTACHMENT_ROOTS,
                *(Path(root).resolve() for root in extra_roots),
            ),
        )
        patches.delenv(constants.PARENT_RUN_ENV, raising=False)
        patches.delenv(constants.CHILD_SUMMARY_ENV, raising=False)
        HOLDER.originals = originals
        HOLDER.current = HOLDER.fallback = make_store()[0]
        try:
            yield HOLDER
        finally:
            HOLDER.current, HOLDER.fallback, HOLDER.originals = saved
