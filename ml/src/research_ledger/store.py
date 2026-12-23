"""A write-once view of the `research-ledger/` prefix of the private R2 bucket.

`LedgerStore` wraps one boto3 client. Every ledger write is a PUT with
`If-None-Match: *` and a `sha256` metadata value, so a key is written once. The
bucket's lock rule on the prefix is what makes that final: it refuses any
overwrite or delete of an existing key with 409 `ObjectLockedByBucketPolicy`
(Cloudflare's S3 API pages, read 2026-12-22). Two probes, `probe_overwrite` and
`probe_delete`, ask the bucket whether the rule still holds, and `check_lock`
runs the first over the three canary keys.

The store uses its client only from the thread that opened it: one boto3
client per thread, because a client shared across threads once sent half its R2
calls without TLS verification (r2-storage skill).

Errors name keys, variable names and error codes, never a body or a value. A
boto3 error is not chained to the one raised here (`from None`), because a
network error's own text carries the endpoint URL, which holds the R2 account
id; a traceback would print it.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
import warnings
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from . import constants, envfiles

_LOCK_CODE = "ObjectLockedByBucketPolicy"
# Every segment after the prefix: the characters the study slug, run id and
# attachment name patterns allow, and nothing else. `.` and `..` are refused
# by name, so a key cannot climb out of the prefix.
_SEGMENT_RE = re.compile(r"[A-Za-z0-9._=+-]+")
_R2_VARIABLES = (
    "R2_ENDPOINT_URL",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET_FULLTAPE",
)


class LedgerError(Exception):
    """Base of every error the ledger raises."""


class LedgerUnavailable(LedgerError):
    """R2 is unreachable, credentials are missing, or a check could not complete."""


class LedgerConflict(LedgerError):
    """The key holds a different body."""


class LedgerKeyError(LedgerError, ValueError):
    """A key outside the ledger prefix, or with a segment the ledger refuses."""


class LedgerIntegrityError(LedgerError):
    """A body that does not match its sha256 metadata."""


@dataclass(frozen=True)
class ObjectInfo:
    key: str
    size: int
    last_modified: datetime  # tz-aware UTC, as R2 set it
    sha256: str | None  # None from list(), which returns no metadata


def _check_key(key: str, *, prefix: bool = False) -> None:
    """Refuse a key that is not under the ledger prefix with clean segments.

    With `prefix=True` the key may end in `/` or in a part of a segment, as a
    listing prefix does.
    """
    if not key.startswith(constants.LEDGER_PREFIX):
        raise LedgerKeyError(f"{key[:120]!r} is not under {constants.LEDGER_PREFIX}")
    parts = key[len(constants.LEDGER_PREFIX) :].split("/")
    if prefix and parts[-1] == "":
        parts.pop()
    for part in parts:
        if part in (".", "..") or not _SEGMENT_RE.fullmatch(part):
            raise LedgerKeyError(f"{key[:120]!r} has a segment the ledger refuses")


def _status_and_code(error: ClientError) -> tuple[int | None, str]:
    response = error.response
    status = response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    return status, response.get("Error", {}).get("Code", "")


def _reason(error: BaseException) -> str:
    """The error code and status, or the class name: never the error's own text."""
    if isinstance(error, ClientError):
        status, code = _status_and_code(error)
        return f"{code or 'error'}, HTTP {status}"
    return type(error).__name__


def _unavailable(action: str, where: str, error: BaseException) -> LedgerUnavailable:
    return LedgerUnavailable(f"R2 {action} of {where} failed: {_reason(error)}")


def _utc(moment: datetime) -> datetime:
    if moment.tzinfo is None:
        return moment.replace(tzinfo=UTC)
    return moment.astimezone(UTC)


def _metadata_sha256(response: dict[str, Any]) -> str | None:
    return response.get("Metadata", {}).get("sha256")


class LedgerStore:
    client: Any  # public: the test fixture reads .client
    bucket: str

    def __init__(self, client: Any, bucket: str) -> None:
        self.client = client
        self.bucket = bucket

    def put_new(
        self, key: str, body: bytes, *, content_type: str
    ) -> Literal["written", "already"]:
        """Write `body` at `key` once.

        "already" when the key holds a body with the same sha256, so a retry
        after a lost answer is safe. An object with a different sha256, or with
        none, is a `LedgerConflict`. A refusal (409 or 412) after which the key
        is not there is `LedgerUnavailable`: a race that a retry settles.
        """
        _check_key(key)
        digest = hashlib.sha256(body).hexdigest()
        refusal = ""
        try:
            self.client.put_object(
                Bucket=self.bucket,
                Key=key,
                Body=body,
                ContentType=content_type,
                Metadata={"sha256": digest},
                IfNoneMatch="*",
            )
        except ClientError as error:
            status, _ = _status_and_code(error)
            if status not in (409, 412):
                raise _unavailable("write", key, error) from None
            refusal = _reason(error)
        except BotoCoreError as error:
            raise _unavailable("write", key, error) from None
        else:
            return "written"
        # 409 (locked) or 412 (the key exists): the same body is a repeat.
        existing = self.head(key)
        if existing is None:
            # A race (R2 refused, then the key was not there): a retry finds the
            # object and answers "already", or writes it.
            raise LedgerUnavailable(
                f"R2 refused the write of {key} ({refusal}) but the key is not there"
            )
        if existing.sha256 == digest:
            return "already"
        raise LedgerConflict(f"{key} already holds a different body")

    def head(self, key: str) -> ObjectInfo | None:
        """The object's size, time and sha256 metadata; None when it is missing."""
        _check_key(key)
        try:
            response = self.client.head_object(Bucket=self.bucket, Key=key)
        except ClientError as error:
            status, _ = _status_and_code(error)
            if status == 404:
                return None
            raise _unavailable("lookup", key, error) from None
        except BotoCoreError as error:
            raise _unavailable("lookup", key, error) from None
        return ObjectInfo(
            key=key,
            size=int(response["ContentLength"]),
            last_modified=_utc(response["LastModified"]),
            sha256=_metadata_sha256(response),
        )

    def get(self, key: str) -> bytes:
        """The body at `key`, checked against its sha256 metadata.

        A missing key raises `LedgerUnavailable`: the caller asked for a record
        that should be there and the read could not complete.
        """
        _check_key(key)
        try:
            response = self.client.get_object(Bucket=self.bucket, Key=key)
            stream = response["Body"]
            try:
                body = stream.read()
            finally:
                stream.close()
        except ClientError as error:
            raise _unavailable("read", key, error) from None
        except BotoCoreError as error:
            raise _unavailable("read", key, error) from None
        expected = _metadata_sha256(response)
        if expected is None:
            raise LedgerIntegrityError(f"{key} carries no sha256 metadata")
        if hashlib.sha256(body).hexdigest() != expected:
            raise LedgerIntegrityError(f"{key} does not match its sha256 metadata")
        return body

    def list(self, prefix: str) -> Iterator[ObjectInfo]:
        """Every object under `prefix`, a page at a time.

        The three lock canaries (`constants.CANARY_KEYS`, read at each call) are
        skipped, and nothing else is: a key the helper never writes, even one that
        looks like a canary, comes back so the caller can see it. The prefix is
        checked now, not on the first `next`.
        """
        _check_key(prefix, prefix=True)
        return self._pages(prefix)

    def _pages(self, prefix: str) -> Iterator[ObjectInfo]:
        token: str | None = None
        while True:
            request: dict[str, Any] = {"Bucket": self.bucket, "Prefix": prefix}
            if token is not None:
                request["ContinuationToken"] = token
            try:
                response = self.client.list_objects_v2(**request)
            except (ClientError, BotoCoreError) as error:
                raise _unavailable("listing", prefix, error) from None
            for item in response.get("Contents", ()):
                key = item["Key"]
                if key in constants.CANARY_KEYS:
                    continue
                yield ObjectInfo(
                    key=key,
                    size=int(item["Size"]),
                    last_modified=_utc(item["LastModified"]),
                    sha256=None,
                )
            if not response.get("IsTruncated"):
                return
            token = response["NextContinuationToken"]

    def probe_overwrite(self, key: str, body: bytes) -> Literal["locked", "unlocked"]:
        """Try a plain PUT (no `If-None-Match`) over an existing key.

        "locked" on 409 `ObjectLockedByBucketPolicy`; "unlocked" when the PUT
        succeeds or answers 412, which are real signs the lock is gone. Any
        other answer, and any network error, is a failed try. After the last
        try `LedgerUnavailable` is raised, so a transient error never records
        "unlocked".

        Without the lock rule the PUT is a real write: it creates the key if it
        is not there, or rewrites it. It therefore carries the same
        `sha256` metadata and content type `put_new` sends, so that when `body`
        is the canary's body the object it leaves equals what `init` writes,
        and a later `put_new` answers "already", never `LedgerConflict`.
        """
        _check_key(key)
        digest = hashlib.sha256(body).hexdigest()
        return self._probe(
            key,
            lambda: self.client.put_object(
                Bucket=self.bucket,
                Key=key,
                Body=body,
                ContentType="application/json",
                Metadata={"sha256": digest},
            ),
        )

    def probe_delete(self, key: str) -> Literal["locked", "unlocked"]:
        """Try a plain DELETE of an existing key.

        "locked" only on 409 `ObjectLockedByBucketPolicy`; "unlocked" when the
        delete succeeds (the key is gone). Any other error is classified as
        `probe_overwrite` classifies it: a 412 reads as "unlocked" (the check
        then fails closed) and the rest are failed tries, so a wrong status
        from real R2 is never read as "locked".
        """
        _check_key(key)
        return self._probe(
            key, lambda: self.client.delete_object(Bucket=self.bucket, Key=key)
        )

    def _probe(
        self, key: str, attempt: Callable[[], object]
    ) -> Literal["locked", "unlocked"]:
        tries = constants.CANARY_TRIES
        reason = ""
        for number in range(tries):
            if number > 0:
                time.sleep(constants.CANARY_BACKOFF_SECONDS[number - 1])
            try:
                attempt()
            except ClientError as error:
                status, code = _status_and_code(error)
                if status == 409 and code == _LOCK_CODE:
                    return "locked"
                if status == 412:
                    return "unlocked"
                reason = _reason(error)
            except BotoCoreError as error:
                reason = _reason(error)
            else:
                return "unlocked"
        raise LedgerUnavailable(
            f"the lock check on {key} did not complete in {tries} tries: {reason}"
        )


def canary_body(key: str) -> bytes:
    """The fixed body of a canary: canonical JSON naming the canary's own key."""
    record = {"canary": "research-ledger lock check", "key": key}
    return json.dumps(
        record,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def check_lock(store: LedgerStore) -> bool:
    """True only when an overwrite of each of the three canaries is locked.

    All three are tried, in order, so each run sees the whole prefix. A probe
    that cannot complete raises `LedgerUnavailable` rather than answering False.
    Each probe is `probe_overwrite` with the canary's own body, so a bucket
    without the lock rule has the canary rewritten with the same bytes and
    checksum that `init` wrote.
    """
    results = [
        store.probe_overwrite(key, canary_body(key)) for key in constants.CANARY_KEYS
    ]
    return all(result == "locked" for result in results)


def make_client(endpoint_url: str, access_key_id: str, secret_access_key: str) -> Any:
    """A boto3 S3 client for the R2 bucket, configured as nightly's is.

    `nightly/src/r2_store.py` `make_client` is the model: `verify=True` is set
    explicitly, and the retries are botocore's standard mode with 5 attempts.
    """
    return boto3.client(
        "s3",
        endpoint_url=endpoint_url,
        aws_access_key_id=access_key_id,
        aws_secret_access_key=secret_access_key,
        region_name="auto",
        verify=True,
        config=Config(
            signature_version="s3v4",
            retries={"mode": "standard", "max_attempts": 5},
        ),
    )


def open_store() -> LedgerStore:
    """The store for the real bucket, from `os.environ` and then the env files.

    Refuses inside a pytest run: pytest sets `PYTEST_CURRENT_TEST` and a child
    process inherits it, so even a test that starts a study in a subprocess,
    where the in-process fake does not reach, cannot write to the real ledger.
    Errors name the missing variables, never a value. It also turns urllib3's
    `InsecureRequestWarning` into an error for the process (see below).
    """
    if "PYTEST_CURRENT_TEST" in os.environ:
        raise LedgerUnavailable("a test may not open the real ledger store")
    from_files = dict(envfiles.read_env_files())
    values = {
        name: os.environ.get(name) or from_files.get(name) or ""
        for name in _R2_VARIABLES
    }
    missing = [name for name in _R2_VARIABLES if not values[name]]
    if missing:
        raise LedgerUnavailable(f"R2 is not configured: missing {', '.join(missing)}")
    if not values["R2_ENDPOINT_URL"].startswith("https://"):
        raise LedgerUnavailable("R2_ENDPOINT_URL must start with https://")
    # urllib3 warns before it sends an unverified HTTPS request, so turning the
    # warning into an error stops one from going out (botocore wraps it as an
    # HTTPClientError, which a store call reports as LedgerUnavailable). The
    # filter is installed here and not at import, so importing the package
    # changes no warning filter (a test checks it). nightly's `ResearchStore`
    # does the same when it is built.
    import urllib3.exceptions

    warnings.filterwarnings("error", category=urllib3.exceptions.InsecureRequestWarning)
    try:
        client = make_client(
            values["R2_ENDPOINT_URL"],
            values["R2_ACCESS_KEY_ID"],
            values["R2_SECRET_ACCESS_KEY"],
        )
    except (BotoCoreError, ValueError):
        # boto3 raises ValueError("Invalid endpoint: <url>") for a malformed
        # URL that still starts with https://; its text would carry the value.
        raise LedgerUnavailable("R2_ENDPOINT_URL is not a valid endpoint") from None
    return LedgerStore(client, values["R2_BUCKET_FULLTAPE"])
