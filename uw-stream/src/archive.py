"""Periscope R2 archive: every finalized ``periscope:SPX`` snapshot, kept as one object.

The Periscope handler hands this module each snapshot it finalizes (all expiries, any
hour, complete or not) as the frame payloads it received, one orjson line per frame.
A single worker thread gzips the lines, puts them in R2 and checks what landed. The
Neon slice keeps only the front two expiries inside the session window; this is the
lossless copy, because UW cannot replay the channel.

Key (write-once, under the ``periscope/`` prefix only, never under ``fulltape/``)::

    periscope/raw/{YYYY-MM-DD}/SPX/{snapshot_ms}-{writer_id}-{n}.jsonl.gz

The date is the UTC date of ``snapshot_ms``: a snapshot at 18:30 CT is 00:30 UTC the
next day and lands under that date. ``writer_id`` is the boot time in epoch ms plus
four random hex digits, fixed per process, and ``n`` counts ``submit`` calls from 0, so
a version finalized after a restart or after a snapshot re-opened never lands on an
earlier object. The only key ever written twice is a retry's own, with identical bytes:
each item is gzipped once, with ``mtime=0`` (gzip would otherwise stamp the time into
its header), and that exact body is re-put. Nothing here deletes or overwrites an
object.

One thread owns the boto3 client. A boto3 client shared across threads sent half of a
test's requests without certificate verification (r2-storage skill, 2026-10-28), so the
client is built inside the worker and no other thread touches it, and ``start`` also
turns urllib3's ``InsecureRequestWarning`` into an error for the process: urllib3 warns
before it sends, so a request that would go out unverified is refused instead. The
worker is a daemon thread and the client's timeouts are short (connect 5 s, read 15 s),
so a put in progress at SIGTERM cannot hold the interpreter past Railway's 40 s
``RAILWAY_DEPLOYMENT_DRAINING_SECONDS`` (a Railway service variable).

The queue holds at most ``ARCHIVE_QUEUE_MAX`` snapshots, the one being uploaded
included, and that one stays at the head until it lands. After every put the worker
heads the object and compares ``ContentLength`` and the ETag with the body's size and
MD5. A failed attempt is one of two kinds:

* transient (no response from R2, a TLS handshake that fails included, or an HTTP 5xx,
  408 or 429, or one of a few S3 codes): retried with no count limit, waiting 1 s, 2 s,
  4 s ... up to 60 s through the stop event, until it lands, ``stop`` is called, or a
  full queue evicts it. An outage fills the queue and loses nothing until the queue is
  full.
* anything else (another 4xx, a verify mismatch, an unexpected exception): retried
  ``ARCHIVE_RETRIES`` times, then dropped and counted in ``upload_drops``.

A ``submit`` that finds the queue full evicts the oldest item, the head even when it is
mid-upload: that sets its ``evicted`` flag, counts ``overflow_drops``, and the worker,
which checks the flag before each attempt, moves on. A put that lands after its item
was evicted still counts as ``uploaded``.

Either drop logs a WARNING naming the key, and sends one Sentry warning per kind per
``DROP_ALERT_WINDOW_S`` (tag ``alert=periscope_archive_drop``, which the owner's
Sentry rule emails). An exception while building or putting one item (outside the
retry loop, such as a line that is not bytes) drops that item as an upload drop and the
worker goes on. If the client cannot be built, or the worker loop itself fails, the
archive is dead: one Sentry error (tag ``alert=periscope_archive_dead``), what is queued
is dropped and counted, and later submits are refused (silently: the dead archive has
already reported itself, and a refusal after ``stop`` is a shutdown). A snapshot that is
unusable, because its ``snapshot_ms`` is outside the range of dates or an entry of its
``lines`` has no length, is refused and counted in ``refused``, and goes through the
same alert as a third kind, ``refused``, with its ``snapshot_ms``, the reason and the
exception class (never the exception's text or the lines). ``refused`` is a backstop:
the Periscope handler cannot trigger it today, because its ``_transform`` runs
``timestamps.parse_timestamp``, which rejects an implausible timestamp (a change in UW's
timestamp unit included) before the archive sees the snapshot, and its lines are always
bytes.

The archive must never stop or slow the Neon capture: ``submit`` never blocks on R2
and holds its lock only for list bookkeeping. Logs and Sentry events carry variable
names, keys and counts, never a credential or row data.

Spec: docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md, "Phase 2: the
raw board in R2".
"""

from __future__ import annotations

import gzip
import hashlib
import secrets
import threading
import time
import warnings
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from typing import Any

import boto3
import urllib3.exceptions
from botocore.config import Config
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    ConnectionClosedError,
    ConnectTimeoutError,
    EndpointConnectionError,
    ReadTimeoutError,
    SSLError,
)

from logger_setup import log
from sentry_setup import capture_exception, capture_message

# Snapshots queued, the one being uploaded included: 20 minutes of R2 outage, about
# 60 MB of serialized JSON at in-session size.
ARCHIVE_QUEUE_MAX = 20
# Retries of a failure that is not transient, before the item is dropped.
ARCHIVE_RETRIES = 3
# The wait before the first retry, doubled each time up to the cap.
_BACKOFF_FIRST_S = 1.0
_BACKOFF_CAP_S = 60.0
# At most one Sentry warning per drop kind in this window.
DROP_ALERT_WINDOW_S = 900
CONNECT_TIMEOUT_S = 5
READ_TIMEOUT_S = 15
GZIP_LEVEL = 6

# The four variables the archive reads, set together on the uw-stream service. The
# bucket is the one private bucket nightly also uses, under its own prefix.
R2_VARIABLES = (
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_ENDPOINT_URL",
    "R2_BUCKET_FULLTAPE",
)

_ENDPOINT_VARIABLE = "R2_ENDPOINT_URL"

# Failures that mean "try again, R2 is not answering properly": no response at all,
# or one of these statuses and S3 codes. ``SSLError`` is a peer that closed or alerted
# during the TLS handshake: no response either. ``HTTPClientError`` itself stays out:
# the InsecureRequestWarning guard that ``start`` installs surfaces wrapped in it, and
# an unverified connection must not be retried for ever.
_NO_RESPONSE_ERRORS = (
    EndpointConnectionError,
    ConnectTimeoutError,
    ReadTimeoutError,
    ConnectionClosedError,
    SSLError,
)
_TRANSIENT_STATUSES = frozenset({408, 429})
_TRANSIENT_CODES = frozenset({"SlowDown", "RequestTimeout", "InternalError", "ServiceUnavailable"})


@dataclass(frozen=True, slots=True)
class ArchiveConfig:
    """The R2 connection values. Both halves of the key pair are kept out of ``repr``."""

    access_key_id: str = field(repr=False)
    secret_access_key: str = field(repr=False)
    endpoint_url: str
    bucket: str


def archive_config(values: Mapping[str, str]) -> tuple[ArchiveConfig | None, list[str]]:
    """Read the four R2 values (keyed by ``R2_VARIABLES``) into a config.

    Returns ``(config, [])`` when all four are set and the endpoint is https,
    ``(None, [])`` when none is set (the archive is simply off), and otherwise
    ``(None, problems)``: the blank names in ``R2_VARIABLES`` order, then
    ``R2_ENDPOINT_URL`` when it is set but does not start with ``https://``. Names only:
    a value never appears in the result.
    """
    stripped = {name: values.get(name, "").strip() for name in R2_VARIABLES}
    blank = [name for name in R2_VARIABLES if not stripped[name]]
    if len(blank) == len(R2_VARIABLES):
        return None, []
    problems = list(blank)
    endpoint = stripped[_ENDPOINT_VARIABLE]
    if endpoint and not endpoint.startswith("https://"):
        problems.append(_ENDPOINT_VARIABLE)
    if problems:
        return None, problems
    config = ArchiveConfig(
        access_key_id=stripped["R2_ACCESS_KEY_ID"],
        secret_access_key=stripped["R2_SECRET_ACCESS_KEY"],
        endpoint_url=endpoint,
        bucket=stripped["R2_BUCKET_FULLTAPE"],
    )
    return config, []


@dataclass(frozen=True, slots=True)
class ArchiveSnapshot:
    """One finalized snapshot: the frame payloads as orjson lines, and its header facts.

    ``lines`` is a tuple, frozen at finalize, so a snapshot that is later re-opened
    cannot change what is already queued. ``metadata`` is all ASCII strings and does not
    carry ``writer-id``: the archive adds it.
    """

    ticker: str
    snapshot_ms: int
    lines: tuple[bytes, ...]
    metadata: dict[str, str]


@dataclass(slots=True)
class _Queued:
    """A snapshot in the queue. Mutable: ``evicted`` is set by ``submit`` mid-upload."""

    key: str
    snap: ArchiveSnapshot
    size: int  # bytes of line data, for the memory gauge
    evicted: bool = False


class _VerifyMismatchError(Exception):
    """The object R2 reports after a put does not match the body that was sent."""


def archive_key(ticker: str, snapshot_ms: int, writer_id: str, n: int) -> str:
    """The object key for one finalized version; the date is the UTC date of the snapshot."""
    day = datetime.fromtimestamp(snapshot_ms // 1000, UTC).strftime("%Y-%m-%d")
    return f"periscope/raw/{day}/{ticker}/{snapshot_ms}-{writer_id}-{n}.jsonl.gz"


def _is_transient(exc: BaseException) -> bool:
    """True when ``exc`` means R2 did not answer properly, so the same put may yet land."""
    if isinstance(exc, _NO_RESPONSE_ERRORS):
        return True
    if isinstance(exc, ClientError):
        code = exc.response.get("Error", {}).get("Code")
        status = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
        if code in _TRANSIENT_CODES:
            return True
        # 501 NotImplemented is a permanent answer, not an outage: retrying it forever
        # would hold the head of the queue and fill the queue for nothing.
        return isinstance(status, int) and (
            (status >= 500 and status != 501) or status in _TRANSIENT_STATUSES
        )
    return False


def _describe(exc: BaseException) -> str:
    """The exception's class, plus a ClientError's status and code. Never its message."""
    if isinstance(exc, ClientError):
        code = exc.response.get("Error", {}).get("Code")
        status = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
        return f"ClientError {status} {code}"
    return type(exc).__name__


class PeriscopeArchive:
    """Queue, worker thread and counters for the R2 archive. Call ``start`` once."""

    def __init__(self, config: ArchiveConfig) -> None:
        self._config = config
        self.writer_id = f"{int(time.time() * 1000)}_{secrets.token_hex(2)}"
        # Counters: ints, changed only under ``_cond``.
        self.uploaded = 0
        self.upload_drops = 0
        self.overflow_drops = 0
        self.refused = 0
        # ``_cond`` guards everything below. ``_queue`` never holds more than
        # ARCHIVE_QUEUE_MAX items, ``_last_alert`` has one entry per alert kind (three:
        # overflow, upload, refused).
        self._cond = threading.Condition()
        self._queue: deque[_Queued] = deque()
        self._current: _Queued | None = None  # the item the worker is uploading
        self._next_n = 0
        self._dead = False
        self._last_alert: dict[str, float] = {}
        # Set by ``stop``; waited on by the worker's backoff, so a stop ends it at once.
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        """Refuse unverified TLS for the process and start the worker thread, once.

        A second call does nothing: a second worker would put every item twice.
        """
        if self._thread is not None:
            return
        warnings.simplefilter("error", urllib3.exceptions.InsecureRequestWarning)
        self._thread = threading.Thread(target=self._run, name="periscope-archive", daemon=True)
        self._thread.start()

    def submit(self, snap: ArchiveSnapshot) -> str | None:
        """Queue a snapshot and return its key, or None when it was refused.

        Refused (counted in ``refused``; nothing is queued, evicted or numbered):

        * the archive is stopped or dead. This is silent: a shutdown is expected, and a
          dead archive has already sent its own error.
        * the snapshot is unusable: its ``snapshot_ms`` is outside the range of dates, or
          an entry of its ``lines`` has no length. Both mean a bug upstream, so each goes
          through the drop alert as kind ``refused``: one log line, and one Sentry warning
          per ``DROP_ALERT_WINDOW_S``, with ``snapshot_ms``, the reason and the exception
          class, never the exception's text or the lines. A backstop: the Periscope
          handler cannot trigger it today, since ``timestamps.parse_timestamp`` has
          already rejected an implausible timestamp in its ``_transform``.

        Never blocks on R2 and never raises for any of these. A full queue evicts the
        oldest item first.

        The queued item holds its own copy of ``metadata``, so a caller that changes
        its dict afterwards cannot change what the worker puts. ``lines`` is already
        a tuple.
        """
        queued_snap = replace(snap, metadata=dict(snap.metadata))
        # Sized before the lock, so a bad entry is refused before the queue is touched.
        try:
            size = sum(len(line) for line in snap.lines)
        except TypeError as exc:
            with self._cond:
                self.refused += 1
            self._report_refused("lines have no length", snap.snapshot_ms, type(exc).__name__)
            return None
        key: str | None = None
        key_error = ""
        evicted = None
        with self._cond:
            if self._dead or self._stop_event.is_set():
                self.refused += 1
                return None
            try:
                key = archive_key(snap.ticker, snap.snapshot_ms, self.writer_id, self._next_n)
            except (OverflowError, OSError, ValueError) as exc:
                self.refused += 1
                key_error = type(exc).__name__
            else:
                self._next_n += 1
                if len(self._queue) >= ARCHIVE_QUEUE_MAX:
                    evicted = self._queue.popleft()
                    evicted.evicted = True
                    self.overflow_drops += 1
                self._queue.append(_Queued(key, queued_snap, size))
                self._cond.notify()
        if key is None:
            self._report_refused("timestamp out of range", snap.snapshot_ms, key_error)
            return None
        if evicted is not None:
            self._report_drop("overflow", evicted.key)
        return key

    def stop(self) -> int:
        """Stop the worker and drop what is queued; return how many were dropped.

        Returns at once, whatever the worker is doing. The item whose put is in
        progress is not counted as dropped: it lands (``uploaded``) or the worker
        abandons it when it sees the stop flag. A second call returns 0 and logs nothing.
        """
        with self._cond:
            if self._stop_event.is_set():
                return 0
            self._stop_event.set()
            kept = [item for item in self._queue if item is self._current]
            dropped = len(self._queue) - len(kept)
            self._queue.clear()
            self._queue.extend(kept)
            self._cond.notify_all()
            counts = self._counts()
        log.info("periscope archive stopped", extra={"dropped_queued": dropped, **counts})
        return dropped

    def queued_bytes(self) -> int:
        """Line bytes held in the queue, the one being uploaded included."""
        with self._cond:
            return sum(item.size for item in self._queue)

    def _counts(self) -> dict[str, int]:
        """The counters, for a log line or an event. Call with ``_cond`` held."""
        return {
            "uploaded": self.uploaded,
            "upload_drops": self.upload_drops,
            "overflow_drops": self.overflow_drops,
            "refused": self.refused,
        }

    def _run(self) -> None:
        """The worker thread: build the client here, then upload until stopped."""
        try:
            client = boto3.client(
                "s3",
                endpoint_url=self._config.endpoint_url,
                aws_access_key_id=self._config.access_key_id,
                aws_secret_access_key=self._config.secret_access_key,
                region_name="auto",
                verify=True,
                config=Config(
                    signature_version="s3v4",
                    connect_timeout=CONNECT_TIMEOUT_S,
                    read_timeout=READ_TIMEOUT_S,
                    retries={"mode": "standard"},
                    # R2 does not accept the SDK's default CRC32 trailer checksums
                    # (same settings as api/_lib/r2.ts).
                    request_checksum_calculation="when_required",
                    response_checksum_validation="when_required",
                ),
            )
        except Exception as exc:
            self._die(exc, "client")
            return
        try:
            self._work(client)
        except Exception as exc:
            self._die(exc, "worker")

    def _work(self, client: Any) -> None:
        """Upload the head of the queue, one item at a time, until stopped."""
        while True:
            with self._cond:
                while not self._queue and not self._stop_event.is_set():
                    self._cond.wait()
                if self._stop_event.is_set():
                    return
                item = self._queue[0]
                self._current = item
            try:
                landed = self._upload(client, item)
            except Exception as exc:
                # What _upload's own retry loop does not cover, such as a snapshot whose
                # body cannot be built: that one item is dropped and counted, never the
                # archive. The log names the class only, as the retry loop's lines do.
                log.warning(
                    "periscope archive could not build or upload a snapshot: %s",
                    type(exc).__name__,
                    extra={"key": item.key},
                )
                landed = False
            gave_up = False
            abandoned = False
            with self._cond:
                # An evicted item is no longer at the head: submit popped it.
                if self._queue and self._queue[0] is item:
                    self._queue.popleft()
                self._current = None
                if landed:
                    self.uploaded += 1
                elif item.evicted:
                    pass  # submit counted it as an overflow drop
                elif self._stop_event.is_set():
                    abandoned = True
                else:
                    self.upload_drops += 1
                    gave_up = True
            if abandoned:
                # Counted nowhere: stop's line was written before this item was left.
                log.info("periscope archive left a snapshot at stop", extra={"key": item.key})
            if gave_up:
                self._report_drop("upload", item.key)

    def _upload(self, client: Any, item: _Queued) -> bool:
        """Put the item, head it and verify it, retrying per the module docstring.

        True on a verified upload. False when it gives up, when the item was evicted
        before an attempt, or when the archive was stopped. The body is built once and
        every attempt puts those exact bytes under the same key.
        """
        body = gzip.compress(
            b"".join(line + b"\n" for line in item.snap.lines),
            compresslevel=GZIP_LEVEL,
            mtime=0,
        )
        md5 = hashlib.md5(body, usedforsecurity=False).hexdigest()
        metadata = {**item.snap.metadata, "writer-id": self.writer_id}
        delay = _BACKOFF_FIRST_S
        other_failures = 0
        while True:
            if item.evicted or self._stop_event.is_set():
                return False
            try:
                self._put_and_verify(client, item.key, body, md5, metadata)
                return True
            except Exception as exc:
                transient = _is_transient(exc)
                unexpected = not isinstance(exc, BotoCoreError | ClientError | _VerifyMismatchError)
                log.warning(
                    "periscope archive upload failed: %s (%s)",
                    _describe(exc),
                    "transient, retrying" if transient else "retrying, then dropped",
                    extra={"key": item.key},
                    exc_info=exc if unexpected else None,
                )
                if not transient:
                    other_failures += 1
                    if other_failures > ARCHIVE_RETRIES:
                        return False
                if self._stop_event.wait(delay):
                    return False
                delay = min(delay * 2, _BACKOFF_CAP_S)

    def _put_and_verify(
        self, client: Any, key: str, body: bytes, md5: str, metadata: dict[str, str]
    ) -> None:
        """One put and one head; raise ``_VerifyMismatchError`` if R2 holds something else."""
        bucket = self._config.bucket
        client.put_object(
            Bucket=bucket,
            Key=key,
            Body=body,
            ContentType="application/gzip",
            Metadata=metadata,
        )
        head = client.head_object(Bucket=bucket, Key=key)
        if head["ContentLength"] != len(body):
            raise _VerifyMismatchError(f"size {head['ContentLength']} is not {len(body)}")
        if str(head["ETag"]).strip('"') != md5:
            raise _VerifyMismatchError("the ETag is not the body's MD5")

    def _report_drop(self, kind: str, key: str) -> None:
        """Log a drop by key, and send a Sentry warning at most once per window per kind."""
        due, counts = self._claim_alert(kind)
        if due:
            self._send_drop_alert(kind, {"key": key, "counts": counts})
        else:
            log.warning("periscope archive dropped a snapshot (%s): %s", kind, key)

    def _report_refused(self, reason: str, snapshot_ms: int, error: str) -> None:
        """Alert a refused snapshot: one log line, one Sentry warning per window.

        Called outside the lock. ``error`` is an exception class name, never its text.
        """
        due, counts = self._claim_alert("refused")
        if due:
            self._send_drop_alert(
                "refused",
                {"snapshot_ms": snapshot_ms, "reason": reason, "error": error, "counts": counts},
            )
        else:
            log.warning(
                "periscope archive dropped a snapshot (refused): %s, snapshot_ms=%s, error=%s",
                reason,
                snapshot_ms,
                error,
            )

    def _claim_alert(self, kind: str) -> tuple[bool, dict[str, int]]:
        """Whether a Sentry warning of this kind is due (at most one per window), and the counts."""
        now = time.monotonic()
        with self._cond:
            last = self._last_alert.get(kind)
            due = last is None or now - last >= DROP_ALERT_WINDOW_S
            if due:
                self._last_alert[kind] = now
            return due, self._counts()

    def _send_drop_alert(self, kind: str, context: dict[str, Any]) -> None:
        """The Sentry warning for a drop of ``kind``. capture_message writes the log line too."""
        capture_message(
            f"uw-stream periscope archive dropped a snapshot ({kind})",
            level="warning",
            tags={"component": "archive", "alert": "periscope_archive_drop", "kind": kind},
            context=context,
        )

    def _die(self, exc: BaseException, stage: str) -> None:
        """The worker cannot go on: report it once, drop what is queued, refuse the rest.

        The ``alert`` tag is the one the owner's Sentry rule matches, so every
        occurrence emails.
        """
        capture_exception(
            exc,
            tags={"component": "archive", "stage": stage, "alert": "periscope_archive_dead"},
        )
        with self._cond:
            self._dead = True
            dropped = len(self._queue)
            self.upload_drops += dropped
            self._queue.clear()
        log.warning("periscope archive is dead: %d queued snapshots dropped", dropped)
