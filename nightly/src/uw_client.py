"""Download one day of the Unusual Whales options Full Tape, or probe its identity.

The HTTP handling (headers, zip sniff, ``parse_boundary``, ``classify_403``, the
status mapping) is adapted from Unusual Whales' ``uw-options-data-lake`` skill,
https://unusualwhales.com/skills/uw-options-data-lake-skill.md, fetched 2026-10-28,
sha256 a99ecce6361a295d7ded72e804e9ec77e4fbec94cdace1c0b24c02551596f8bb
(script lines 772-980). No license is stated; vendored by owner decision 2026-10-28.

Fixes from the 2026-10-28 review of that code:
- (b2) Retries with backoff. Each attempt asks UW again, so it gets a fresh signed URL.
- (b3) A wall-clock deadline checked after every network read, since httpx's
  timeout is per read and a trickling stream would otherwise never end.
- (b4) A non-zip body is sniffed (SNIFF_MAX_BYTES, plus at most one network read)
  and never echoed: errors carry status codes, header values, UW's error code and
  exception class names, never body text.
- (b5) A 404 from UW or from the storage redirect target is ``not_posted``, not a skip.
- (b7) httpx errors and OSError are caught and typed.
- The body lands in ``<dest>.part``, its size is checked against Content-Length, and
  only then is it renamed to ``dest``. The ``.part`` file never survives a failure.
- Identity encoding is requested and enforced, so the bytes on the wire are the
  bytes Content-Length counts and the bytes written.

Endpoint behavior (probed 2026-10-28): UW answers 302 to a signed
storage.googleapis.com URL. An unposted day is 302 then a storage 404. A day older than
the plan's window is a 403 whose JSON ``code`` is ``historic_data_access_missing``.
httpx drops ``Authorization`` on the cross-origin hop, which is what we want.

UW moved the tape files from Google Cloud Storage to Cloudflare R2 between the 2026-12-05 and
2026-12-08 runs (probed with header-only requests on 2026-12-10). A day with a tape is still a 302,
now to ``<account>.r2.cloudflarestorage.com``, then a 200 with an ETag, Last-Modified and
Content-Length and type ``application/zip``. The first label of that host is UW's account id, so
no log or error text carries it. A closed day (2026-11-26) and a future day (2026-12-11) are a 422
from ``api.unusualwhales.com`` itself, with no redirect: its JSON ``msg`` is "Market was not open
on <day>, cannot generate report for that day" or "Cannot generate report for a trading day which
is in the future". What R2 answers for a past trading day with no tape is not yet seen; a 404 is
assumed, as Google's was.

Only an https host on the explicit list in ``_where`` is ``storage``: a 404 from it marks a day
unavailable for good, so a host that is not listed, or is reached over plain http, must not get there. A 200 from any other host (UW's own, or
one UW moves to next) fails the probe with the host's last two labels in its detail.
"""

from __future__ import annotations

import random
import re
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import date
from itertools import chain
from pathlib import Path
from typing import Literal

import httpx

from constants import DOWNLOAD_DEADLINE_SECONDS, DOWNLOAD_MAX_ATTEMPTS, SNIFF_MAX_BYTES, USER_AGENT

HISTORIC_CODE = "historic_data_access_missing"
# The window boundary in a historic 403, anchored on UW's phrase. ASCII digits only.
_EARLIEST_RE = re.compile(
    r"earliest(?:\s+available)?\s+date[^0-9]{0,60}?([0-9]{4}-[0-9]{2}-[0-9]{2})",
    re.IGNORECASE,
)
ZIP_MAGIC = b"PK\x03\x04"  # zip local-file-header signature

Kind = Literal[
    "not_posted",
    "outside_window",
    "auth",
    "quota_daily",
    "transient",
    "corrupt",
    "timeout",
    "unexpected",
]
# Who sent the failing final response: UW's API (or any host not listed as storage), or the
# storage host it redirects to (Cloudflare R2 now, Google Cloud Storage before December 2026).
Origin = Literal["uw", "storage"]
# The hosts that count as storage, over https only: Google's host and its subdomains, and R2's
# subdomains (an account's own host, `<account>.r2.cloudflarestorage.com`). Each is matched as a
# whole dot-separated suffix, so `notr2.cloudflarestorage.com` and an R2 host with another domain
# after it are not storage.
_GOOGLE_STORAGE = "storage.googleapis.com"
_R2_ACCOUNT_SUFFIX = ".r2.cloudflarestorage.com"


class TapeDownloadError(Exception):
    """A download or probe that did not produce the day's tape.

    ``detail`` is built from status codes, header values, parsed dates, UW's error
    code and exception class names only, and, for a 200 from a host that is not
    listed storage, that host's last two labels, so it is safe for logs and Sentry.
    ``origin`` is set when a final HTTP response was classified (None for transport
    and local errors). ``earliest`` is UW's own first available date, parsed from an
    ``outside_window`` answer when its wording allows; None otherwise.
    """

    def __init__(
        self,
        kind: Kind,
        day: date,
        detail: str,
        *,
        earliest: date | None = None,
        origin: Origin | None = None,
    ) -> None:
        super().__init__(kind, day, detail)
        self.kind = kind
        self.day = day
        self.detail = detail
        self.earliest = earliest
        self.origin = origin

    def __str__(self) -> str:
        return f"{self.kind} {self.day.isoformat()}: {self.detail}"


@dataclass(frozen=True)
class SourceInfo:
    """Identity of the upstream file, from the final (post-redirect) response."""

    etag: str | None
    last_modified: str | None
    bytes: int


class _RetryableError(Exception):
    """An attempt failed in a way a fresh request may fix.

    ``kind`` (and ``origin``) are reported if attempts run out; ``delay`` is a
    server-requested wait.
    """

    def __init__(
        self,
        kind: Kind,
        detail: str,
        delay: float | None = None,
        *,
        origin: Origin | None = None,
    ) -> None:
        super().__init__(detail)
        self.kind = kind
        self.detail = detail
        self.delay = delay
        self.origin = origin


def build_headers(api_key: str) -> dict[str, str]:
    """Request headers. UW 403s a Python-urllib User-Agent, so always send ours."""
    return {
        "Authorization": f"Bearer {api_key}",
        # The zip comes under an octet-stream-ish type; a narrow Accept draws a 406.
        "Accept": "*/*",
        # Overrides httpx's default gzip/deflate, and httpx copies it onto the storage hop.
        "Accept-Encoding": "identity",
        "User-Agent": USER_AGENT,
        "UW-CLIENT-API-ID": "100003",  # UW usage attribution, as the source script sends it
    }


def parse_boundary(message: str) -> tuple[date | None, int | None]:
    """Pull the caller's earliest available date and trading-day lookback out of a
    `historic_data_access_missing` message. Either may be None if the wording moved.

    The boundary is read only from UW's own "earliest date" (or "earliest available
    date") phrase, never as the first date in the text: the same sentence also echoes
    the requested day (live 2026-10-29: "The earliest date currently available to
    this token is 2023-11-30, so 2021-01-04 in query param date will not return
    historical data."). No phrase, no boundary, which leaves the day retried.
    """
    earliest: date | None = None
    m = _EARLIEST_RE.search(message)
    if m:
        try:
            earliest = date.fromisoformat(m.group(1))
        except ValueError:
            earliest = None
    lookback: int | None = None
    m = re.search(r"(\d+)\s+trading\s+days", message)
    if m:
        lookback = int(m.group(1))
    return earliest, lookback


def classify_403(body: str, headers: Mapping[str, str]) -> str:
    """Which of four mutually-exclusive 403s this is. The historic-window boundary
    is checked FIRST: it is a legitimate entitlement response, not a failure, and
    only a real UW body carries its `code`."""
    low = body.lower()
    if HISTORIC_CODE in low:
        return "historic_boundary"
    deny = headers.get("x-deny-reason", "")
    if deny == "host_not_allowed" or any(
        s in low for s in ("not in allowlist", "egress", "host_not_allowed")
    ):
        return "egress"
    if any(s in low for s in ("cloudflare", "1010", "access denied", "bot", "browser integrity")):
        return "cloudflare"
    return "auth"


def download_tape(day: date, dest: Path, api_key: str) -> SourceInfo:
    """Stream `day`'s tape zip to `dest` and return the final response's identity.

    Raises TapeDownloadError on every failure; `dest` exists only on success.
    """
    deadline = time.monotonic() + DOWNLOAD_DEADLINE_SECONDS
    return _with_retries(day, lambda: _download_once(day, dest, api_key, deadline))


def probe_source(day: date, api_key: str) -> SourceInfo:
    """Return `day`'s source identity from the response headers, reading no body.

    Only a 200 served by storage (the signed-URL target, Google or R2) counts: those
    headers belong to the tape object. A 200 from any other host, UW itself included,
    is ``unexpected``, and its detail names the host's last two labels. Non-200
    responses are classified as in download_tape.
    """
    return _with_retries(day, lambda: _probe_once(day, api_key))


def _with_retries[T](day: date, attempt: Callable[[], T]) -> T:
    """Run `attempt` up to DOWNLOAD_MAX_ATTEMPTS times, typing every failure."""
    n = 1
    while True:
        try:
            return attempt()
        except httpx.TransportError as exc:
            failure = _RetryableError("transient", type(exc).__name__)
        except _RetryableError as exc:
            failure = exc
        except httpx.HTTPError as exc:
            raise TapeDownloadError("unexpected", day, type(exc).__name__) from None
        except OSError as exc:
            raise TapeDownloadError(
                "unexpected", day, f"{type(exc).__name__} errno {exc.errno}"
            ) from None
        if n == DOWNLOAD_MAX_ATTEMPTS:
            raise TapeDownloadError(
                failure.kind, day, f"{failure.detail} after {n} attempts", origin=failure.origin
            )
        delay = failure.delay
        if delay is None:
            delay = min(120, 5 * 2 ** (n - 1)) + random.uniform(0, 3)
        time.sleep(delay)
        n += 1


def _open(day: date, api_key: str) -> AbstractContextManager[httpx.Response]:
    return httpx.stream(
        "GET",
        f"https://api.unusualwhales.com/api/option-trades/full-tape/{day.isoformat()}",
        headers=build_headers(api_key),
        # Bounds each connect and read; the wall clock is DOWNLOAD_DEADLINE_SECONDS.
        timeout=60.0,
        follow_redirects=True,
    )


def _download_once(day: date, dest: Path, api_key: str, deadline: float) -> SourceInfo:
    _check_deadline(day, deadline, 0)
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    try:
        with _open(day, api_key) as response:
            if response.status_code != 200:
                raise _classify_failure(response, day, deadline)
            tag = f"{_where(response)}-200"
            encoding = response.headers.get("content-encoding", "").strip().lower()
            if encoding not in ("", "identity"):
                raise TapeDownloadError("unexpected", day, f"{tag} content-encoding {encoding}")
            # One item per network read, undecoded: with identity enforced these are
            # exactly the bytes Content-Length counts.
            reads = response.iter_raw()
            head = _read_head(reads, day, deadline)
            if not head.startswith(ZIP_MAGIC):
                raise _not_a_zip(response, head, day)
            expected = _content_length(response, day)
            written = 0
            with part.open("wb") as f:
                for piece in chain((head,), reads):
                    f.write(piece)
                    written += len(piece)
                    _check_deadline(day, deadline, written)
            # A real truncated connection raises RemoteProtocolError (retried as
            # transient), so `corrupt` means a clean stream whose byte count still
            # differs from Content-Length.
            if written != expected:
                raise _RetryableError("corrupt", f"{tag} got {written} of {expected} bytes")
            info = _source_info(response, written)
        part.replace(dest)
        return info
    finally:
        part.unlink(missing_ok=True)


def _probe_once(day: date, api_key: str) -> SourceInfo:
    # Leaving the block closes the stream, so a 200's body is never read.
    with _open(day, api_key) as response:
        if response.status_code != 200:
            # No wall-clock deadline here: only the per-read timeout bounds a 403 sniff.
            raise _classify_failure(response, day, None)
        if _where(response) != "storage":
            detail = f"uw-200 probe non-storage host {_domain(response)}"
            raise TapeDownloadError("unexpected", day, detail)
        return _source_info(response, _content_length(response, day))


def _read_head(reads: Iterator[bytes], day: date, deadline: float | None) -> bytes:
    """Read until the zip magic is in hand or SNIFF_MAX_BYTES are, whichever is first.

    It stops at the first read that reaches the cap, so it holds less than
    SNIFF_MAX_BYTES plus one network read, and leaves the rest of the body unread.
    Like the download loop, it checks `deadline` (when there is one) after each read,
    so a trickling non-zip or error body can't outlast it either.
    """
    head = b""
    for piece in reads:
        head += piece
        if deadline is not None:
            _check_deadline(day, deadline, len(head))
        if head.startswith(ZIP_MAGIC) or len(head) >= SNIFF_MAX_BYTES:
            break
    return head


def _check_deadline(day: date, deadline: float, received: int) -> None:
    if time.monotonic() > deadline:
        detail = f"deadline {DOWNLOAD_DEADLINE_SECONDS}s passed after {received} bytes"
        raise TapeDownloadError("timeout", day, detail)


def _where(response: httpx.Response) -> Origin:
    """Who sent `response`: `storage` for an https host on the explicit list (_GOOGLE_STORAGE
    and _R2_ACCOUNT_SUFFIX), `uw` for every other. A 404 from storage can mark a day
    unavailable for good, so a host the list does not name, or one reached over plain http,
    must not count as storage."""
    host = response.url.host
    storage = response.url.scheme == "https" and (
        host == _GOOGLE_STORAGE
        or host.endswith("." + _GOOGLE_STORAGE)
        or host.endswith(_R2_ACCOUNT_SUFFIX)
    )
    return "storage" if storage else "uw"


def _domain(response: httpx.Response) -> str:
    """The last two labels of the response's host, for error text. Never the whole host: the
    first label of an R2 host is UW's account id, and these errors reach public-repo logs."""
    return ".".join(response.url.host.split(".")[-2:])


def _source_info(response: httpx.Response, size: int) -> SourceInfo:
    return SourceInfo(
        etag=response.headers.get("etag"),
        last_modified=response.headers.get("last-modified"),
        bytes=size,
    )


def _content_length(response: httpx.Response, day: date) -> int:
    value = response.headers.get("content-length", "")
    if not value.isdecimal():
        raise TapeDownloadError("unexpected", day, f"{_where(response)}-200 no content-length")
    return int(value)


def _not_a_zip(response: httpx.Response, head: bytes, day: date) -> TapeDownloadError:
    tag = f"{_where(response)}-200 non-zip"
    # The documented out-of-window answer is a 403. A 200 carrying the code is an
    # anomaly, so it fails loudly (and is retried next night) rather than becoming
    # `outside_window`, which can mark the day unavailable for good.
    if HISTORIC_CODE in head.decode("utf-8", "replace").lower():
        return TapeDownloadError("unexpected", day, f"{tag} {HISTORIC_CODE}")
    media = response.headers.get("content-type", "none").split(";")[0].strip()
    return TapeDownloadError("unexpected", day, f"{tag} ({media})")


def _classify_failure(
    response: httpx.Response, day: date, deadline: float | None
) -> TapeDownloadError | _RetryableError:
    """Map a non-200 final response to the error the attempt should raise.

    Every error carries the response's `origin`. `deadline` bounds the 403 body
    sniff; probe_source has none and passes None.
    """
    status = response.status_code
    where = _where(response)
    tag = f"{where}-{status}"
    if status == 404:
        return TapeDownloadError("not_posted", day, tag, origin=where)
    if status == 401:
        return TapeDownloadError("auth", day, tag, origin=where)
    # Only UW's own 403s carry its codes; a storage 403 falls through to unexpected.
    if status == 403 and where == "uw":
        body = _read_head(response.iter_bytes(), day, deadline).decode("utf-8", "replace")
        kind = classify_403(body, response.headers)
        if kind == "historic_boundary":
            earliest, lookback = parse_boundary(body)
            detail = (
                f"{tag} historic window: earliest {earliest or 'unknown'}, "
                f"{lookback or 'unknown'} trading days"
            )
            return TapeDownloadError("outside_window", day, detail, earliest=earliest, origin=where)
        if kind == "auth":
            return TapeDownloadError("auth", day, tag, origin=where)
        return TapeDownloadError("unexpected", day, f"{tag} {kind}", origin=where)
    if status == 429:
        count = response.headers.get("x-uw-daily-req-count", "")
        limit = response.headers.get("x-uw-token-req-limit", "")
        if count.isdecimal() and limit.isdecimal() and int(count) >= int(limit):
            detail = f"{tag} daily {count} of {limit}"
            return TapeDownloadError("quota_daily", day, detail, origin=where)
        return _RetryableError("transient", tag, _retry_after(response), origin=where)
    if status >= 500:
        return _RetryableError("transient", tag, origin=where)
    return TapeDownloadError("unexpected", day, tag, origin=where)


def _retry_after(response: httpx.Response) -> float | None:
    """Retry-After in seconds, capped at 300; None when absent or an HTTP-date."""
    value = response.headers.get("retry-after", "").strip()
    return float(min(int(value), 300)) if value.isdecimal() else None
