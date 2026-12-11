"""Tests for the unavailable-day listing the tape-reading steps share.

The steps' own tests patch the client at the module boundary; these run the helper against
moto, so the real `R2Store.unavailable` and its key parsing are behind it once.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from datetime import date
from typing import Any
from unittest.mock import MagicMock, create_autospec

import boto3
import pytest
from botocore.exceptions import EndpointConnectionError
from moto import mock_aws

import tape_unavailable
from config import Settings, load_settings
from r2_store import R2Store
from tape_unavailable import unavailable_days

BUCKET = "test-bucket"
D1 = date(2026, 10, 26)
D2 = date(2026, 10, 27)
D3 = date(2026, 10, 28)


@pytest.fixture(autouse=True)
def _isolated_home(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """boto3 reads ~/.aws and may cache under the home dir; keep it off the real one."""
    home = tmp_path_factory.mktemp("home")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))


@pytest.fixture
def settings() -> Settings:
    # moto only intercepts AWS hostnames; a custom R2 endpoint would go out to the network.
    return load_settings().model_copy(
        update={"r2_endpoint_url": "https://s3.amazonaws.com", "r2_bucket_fulltape": BUCKET}
    )


@pytest.fixture
def s3() -> Iterator[Any]:
    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1")
        client.create_bucket(Bucket=BUCKET)
        yield client


@pytest.fixture
def store_class(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    """The helper's R2Store, patched where the helper looks it up."""
    store = create_autospec(R2Store, instance=True)
    store.unavailable.return_value = {D2}
    mock = create_autospec(R2Store, return_value=store)
    monkeypatch.setattr(tape_unavailable, "R2Store", mock)
    return mock


def test_the_marked_days_come_from_the_stores_listing(s3: Any, settings: Settings) -> None:
    for key in (
        "fulltape/_unavailable/2026-10-27.json",
        "fulltape/_unavailable/2026-10-28.json",
        "fulltape/_unavailable/junk.txt",  # not a marker
        "fulltape/2026-10-26-fulltape.parquet",  # a tape, not a marker
    ):
        s3.put_object(Bucket=BUCKET, Key=key, Body=b"x")

    # D1 has no tape, so the markers are read; D3's marker is returned whether or not the day is
    # in `days`, and the caller decides what to do with it.
    found = unavailable_days(settings, [D1, D2], landed=set(), step="enrich")

    assert found == {D2, D3}


@pytest.mark.parametrize(
    ("days", "landed"),
    [
        pytest.param([], set(), id="no-days"),
        pytest.param([D1, D2], {D1, D2, D3}, id="every-day-landed"),
    ],
)
def test_no_client_is_built_when_no_day_lacks_a_tape(
    store_class: MagicMock, settings: Settings, days: list[date], landed: set[date]
) -> None:
    assert unavailable_days(settings, days, landed, step="enrich") == set()

    store_class.assert_not_called()


def test_the_store_is_built_once_with_the_settings_when_a_day_lacks_a_tape(
    store_class: MagicMock, settings: Settings
) -> None:
    assert unavailable_days(settings, [D1, D2, D3], landed={D1}, step="enrich") == {D2}

    store_class.assert_called_once_with(settings)
    store_class.return_value.unavailable.assert_called_once_with()


@pytest.mark.parametrize("stage", ["client", "listing"])
@pytest.mark.parametrize("step", ["enrich", "interval-ba"])
def test_a_failure_is_logged_by_class_alone_and_gives_an_empty_set(
    store_class: MagicMock,
    settings: Settings,
    caplog: pytest.LogCaptureFixture,
    stage: str,
    step: str,
) -> None:
    # botocore's text carries the endpoint URL, which holds the R2 account id.
    failure = EndpointConnectionError(endpoint_url="https://acct-1234.r2.cloudflarestorage.com")
    if stage == "client":
        store_class.side_effect = failure
    else:
        store_class.return_value.unavailable.side_effect = failure

    with caplog.at_level(logging.DEBUG):
        found = unavailable_days(settings, [D1, D2], landed={D1}, step=step)

    assert found == set()
    assert [(r.name, r.levelno, r.getMessage()) for r in caplog.records] == [
        (
            "tape_unavailable",
            logging.WARNING,
            f"{step} unavailable-day listing failed (EndpointConnectionError)",
        )
    ]
    assert "acct-1234" not in caplog.text
