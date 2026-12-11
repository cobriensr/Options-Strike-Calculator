"""End to end: one day landed, then re-landed when UW's ETag changes, including the move of
UW's tapes from Google to Cloudflare R2; and what an R2 404 and an unknown host do.

The real uw_client (respx answers every HTTP request), the real convert_zip on a tiny
valid zip, and the real R2Store (moto) run across two run_tape calls. Only the HTTP
boundary, sleep and the calendar's "now" (run_tape's `now_utc`) are stand-ins, plus
three of tape_job's constants: WORK_DIR (a tmp dir), MIN_TAPE_ROWS (the zip has a few
rows, far below the real floor) and MIN_FREE_DISK_BYTES (so a nearly full test disk
can't skip the day). No function of the service is faked.
"""

from __future__ import annotations

import io
import json
import logging
import zipfile
from collections.abc import Iterator
from datetime import UTC, date, datetime
from pathlib import Path
from time import monotonic

import boto3
import httpx
import polars as pl
import pytest
from moto import mock_aws

import tape_job
from config import Settings, load_settings
from constants import RUN_DEADLINE_SECONDS
from r2_store import R2Store, tape_key
from tape_job import RELAND_IDENTICAL, DayOutcome, land_day, rewritten_days, run_tape
from tests.test_tape_convert import _csv_bytes, _row

pytestmark = pytest.mark.respx(assert_all_called=True)

BUCKET = "test-bucket"
# 07:15 UTC Fri 2026-01-09 resolves to the Thu 01-08 session; the tape starts 01-02.
NOW = datetime(2026, 1, 9, 7, 15, tzinfo=UTC)
DAY = date(2026, 1, 8)
EARLIER = [date(2026, 1, 2), date(2026, 1, 5), date(2026, 1, 6), date(2026, 1, 7)]
UW_URL = "https://api.unusualwhales.com/api/option-trades/full-tape/2026-01-08"
GCS_URL = "https://storage.googleapis.com/uw-full-tape/2026-01-08-fulltape.zip"
# The first label of an R2 host is UW's account id: an invented one, never a real id.
ACCOUNT = "acct0123456789"
R2_URL = f"https://{ACCOUNT}.r2.cloudflarestorage.com/uw-full-tape/2026-01-08-fulltape.zip"
LAST_MODIFIED = "Fri, 09 Jan 2026 05:12:00 GMT"


def _deadline() -> float:
    """The tape's deadline for a night with no steps to reserve time for: a whole run away."""
    return monotonic() + RUN_DEADLINE_SECONDS


def _tape_zip(rows: int) -> bytes:
    """A one-CSV zip of `rows` trades, all inside the 01-08 session (09:30 ET on)."""
    trades = [
        _row(
            id=f"trade-{n}",
            executed_at=f"2026-01-08 14:30:{n:02d}.25+00",
            created_at=f"2026-01-08 14:30:{n:02d}.5+00",
        )
        for n in range(rows)
    ]
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("full_tape_20260108.csv", _csv_bytes(trades))
    return buf.getvalue()


@pytest.fixture
def s3() -> Iterator[object]:
    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1")
        client.create_bucket(Bucket=BUCKET)
        yield client


@pytest.fixture
def settings() -> Settings:
    # moto only intercepts AWS hostnames; a custom R2 endpoint would go out to the network.
    return load_settings().model_copy(
        update={"r2_endpoint_url": "https://s3.amazonaws.com", "r2_bucket_fulltape": BUCKET}
    )


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    calls: list[float] = []
    monkeypatch.setattr("uw_client.time.sleep", calls.append)
    return calls


@pytest.fixture(autouse=True)
def _limits(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(tape_job, "WORK_DIR", tmp_path / "work")
    monkeypatch.setattr(tape_job, "MIN_TAPE_ROWS", 1)
    monkeypatch.setattr(tape_job, "MIN_FREE_DISK_BYTES", 0)


def test_a_day_lands_then_relands_when_its_etag_changes(
    s3, settings: Settings, respx_mock, sleeps: list[float]
) -> None:
    for d in EARLIER:  # legacy days: landed, no metadata, never probed
        s3.put_object(Bucket=BUCKET, Key=tape_key(d), Body=b"legacy")
    served = {"etag": '"etag-1"', "body": _tape_zip(3)}
    signed = iter(range(1, 100))
    uw = respx_mock.get(UW_URL).mock(
        side_effect=lambda _request: httpx.Response(
            302, headers={"Location": f"{GCS_URL}?X-Goog-Signature=sig-{next(signed)}"}
        )
    )
    gcs = respx_mock.get(GCS_URL).mock(
        side_effect=lambda _request: httpx.Response(
            200,
            headers={
                "ETag": served["etag"],
                "Last-Modified": LAST_MODIFIED,
                "Content-Type": "application/zip",
                "Content-Length": str(len(served["body"])),
            },
            content=served["body"],
        )
    )

    # Night 1: the day is missing, so it lands.
    reported: list[DayOutcome] = []
    first = run_tape(settings, NOW, on_outcome=reported.append, deadline=_deadline())

    assert [(o.day, o.status, o.detail, o.rows) for o in first] == [(DAY, "landed", "", 3)]
    assert reported == first
    head = s3.head_object(Bucket=BUCKET, Key=tape_key(DAY))
    assert head["Metadata"]["source-etag"] == '"etag-1"'
    assert head["Metadata"]["rows"] == "3"
    assert head["Metadata"]["source-bytes"] == str(len(served["body"]))
    landed_first = s3.get_object(Bucket=BUCKET, Key=tape_key(DAY))["Body"].read()
    assert pl.read_parquet(io.BytesIO(landed_first))["id"].to_list() == [
        "trade-0",
        "trade-1",
        "trade-2",
    ]
    assert (uw.call_count, gcs.call_count) == (1, 1)

    # Night 2: UW serves a changed ETag and different content. The probe sees the new
    # ETag, and the day is re-landed with the old object copied aside first.
    served.update(etag='"etag-2"', body=_tape_zip(4))

    reported.clear()
    second = run_tape(settings, NOW, on_outcome=reported.append, deadline=_deadline())

    assert [(o.day, o.status, o.detail, o.rows, o.warnings) for o in second] == [
        (DAY, "relanded", "", 4, ())
    ]
    assert reported == second
    copy = s3.get_object(Bucket=BUCKET, Key="fulltape/_superseded/2026-01-08-etag-1.parquet")
    assert copy["Body"].read() == landed_first
    assert copy["Metadata"]["source-etag"] == '"etag-1"'
    new = s3.get_object(Bucket=BUCKET, Key=tape_key(DAY))
    assert new["Metadata"]["source-etag"] == '"etag-2"'
    assert new["Metadata"]["rows"] == "4"
    assert pl.read_parquet(io.BytesIO(new["Body"].read())).height == 4
    # One probe and one download, each a UW request redirected to GCS; no retries.
    assert (uw.call_count, gcs.call_count) == (3, 3)
    assert sleeps == []
    assert list((tape_job.WORK_DIR).iterdir()) == []


def _served(etag: str, body: bytes) -> httpx.Response:
    """A storage host's 200 for the tape: the zip with its identity headers."""
    return httpx.Response(
        200,
        headers={
            "ETag": etag,
            "Last-Modified": LAST_MODIFIED,
            "Content-Type": "application/zip",
            "Content-Length": str(len(body)),
        },
        content=body,
    )


def test_a_day_landed_from_google_is_relanded_when_uw_serves_it_from_r2(
    s3, settings: Settings, respx_mock, sleeps: list[float]
) -> None:
    """UW moved its tapes from Google to R2 in December 2026, so a day landed from Google
    carries a Google ETag that R2's never matches. The probe sees the new ETag and the day
    is re-landed, even though the tape is the same bytes: the outcome says so with the
    identical-content warning, and the day is `relanded` all the same."""
    for d in EARLIER:  # legacy days: landed, no metadata, never probed
        s3.put_object(Bucket=BUCKET, Key=tape_key(d), Body=b"legacy")
    body = _tape_zip(3)
    served = {"url": GCS_URL}
    respx_mock.get(UW_URL).mock(
        side_effect=lambda _request: httpx.Response(
            302, headers={"Location": f"{served['url']}?X-Sig=sig"}
        )
    )
    respx_mock.get(GCS_URL).mock(side_effect=lambda _r: _served('"gcs-etag"', body))
    respx_mock.get(R2_URL).mock(side_effect=lambda _r: _served('"r2-etag"', body))

    first = run_tape(settings, NOW, on_outcome=lambda _o: None, deadline=_deadline())
    assert [(o.day, o.status) for o in first] == [(DAY, "landed")]
    landed_first = s3.head_object(Bucket=BUCKET, Key=tape_key(DAY))
    assert landed_first["Metadata"]["source-etag"] == '"gcs-etag"'

    served["url"] = R2_URL
    second = run_tape(settings, NOW, on_outcome=lambda _o: None, deadline=_deadline())

    assert [(o.day, o.status, o.detail, o.rows, o.warnings) for o in second] == [
        (DAY, "relanded", "", 3, (RELAND_IDENTICAL,))
    ]
    copy = s3.head_object(Bucket=BUCKET, Key="fulltape/_superseded/2026-01-08-gcs-etag.parquet")
    assert copy["Metadata"]["source-etag"] == '"gcs-etag"'
    assert s3.head_object(Bucket=BUCKET, Key=tape_key(DAY))["Metadata"]["source-etag"] == (
        '"r2-etag"'
    )
    assert sleeps == []


@pytest.mark.parametrize(
    ("last_session", "status"),
    [
        # Seven sessions after the day (UNAVAILABLE_AGE_TRADING_DAYS is 5): UW never posted it.
        pytest.param(date(2026, 1, 20), "unavailable", id="old-day"),
        pytest.param(date(2026, 1, 9), "not_posted", id="recent-day"),
    ],
)
def test_an_r2_404_marks_an_old_day_unavailable_and_leaves_a_recent_one(
    s3,
    settings: Settings,
    respx_mock,
    sleeps: list[float],
    last_session: date,
    status: str,
) -> None:
    """The reply UW's redirect to R2 gives for a day it never posted. That a 404 is R2's
    answer for a missing tape (as Google's was) is assumed, not yet seen."""
    store = R2Store(settings)
    respx_mock.get(UW_URL).mock(return_value=httpx.Response(302, headers={"Location": R2_URL}))
    respx_mock.get(R2_URL).mock(
        return_value=httpx.Response(404, content=b"<Error><Code>NoSuchKey</Code></Error>")
    )

    outcome = land_day(DAY, store, "test-key", [], last_session=last_session)

    assert (outcome.status, outcome.detail) == (status, "not_posted")
    if status == "unavailable":
        marker = json.loads(
            s3.get_object(Bucket=BUCKET, Key="fulltape/_unavailable/2026-01-08.json")["Body"].read()
        )
        assert marker["reason"] == "not_posted: storage-404"
        assert store.unavailable() == {DAY}
    else:
        assert store.unavailable() == set()
    assert sleeps == []


def test_the_rewrite_check_logs_why_a_probe_failed_and_never_the_url(
    respx_mock, sleeps: list[float], caplog: pytest.LogCaptureFixture
) -> None:
    """A 200 from a host that is not known storage fails the probe. The log says which
    domain (its last two labels), not the host, whose first label is UW's account id,
    and not the signed URL."""
    host = f"{ACCOUNT}.files.example-cdn.net"
    url = f"https://{host}/uw-full-tape/2026-01-08-fulltape.zip"
    respx_mock.get(UW_URL).mock(
        return_value=httpx.Response(302, headers={"Location": f"{url}?X-Sig=SECRET-sig"})
    )
    respx_mock.get(url).mock(return_value=_served('"etag"', b"PK\x03\x04"))

    with caplog.at_level(logging.WARNING, logger="tape_job"):
        changed = rewritten_days(
            {DAY: {"source-etag": '"old"'}}, "test-key", DAY, deadline=_deadline()
        )

    assert changed == []
    assert (
        "rewrite check 2026-01-08 skipped: probe failed"
        " (unexpected: uw-200 probe non-storage host example-cdn.net)"
    ) in caplog.text
    for leaked in (host, ACCOUNT, "SECRET-sig", "https://"):
        assert leaked not in caplog.text
