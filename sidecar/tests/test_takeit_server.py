"""Tests for takeit_server: the explain handler, the version each row names and the
rows it cannot explain.

Complements test_takeit_routes.py (which exercises HealthHandler dispatch) and
test_takeit_bundles.py (the Blob download, the bundle cache, the failure memory).
This file keeps the second of the bug pair caught on 2026-05-21:

  `shap.TreeExplainer(model)` was rebuilt on every request inside
  `_explain_rows`, blowing the Railway edge-proxy timeout under 500-row
  batches and surfacing as `takeit.shap_fill.sidecar_non_2xx`.

And the 2026-12-20 fix: every row names the model version that scored it, and
the sidecar explains it with that version's bundle, not with whichever bundle it
loaded first.
"""

from __future__ import annotations

import json
import logging
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import takeit_bundles
import takeit_server
from tests.takeit_fakes import Blobs, Call, Clock

pytestmark = pytest.mark.usefixtures("fresh_bundle_state")


@pytest.fixture(autouse=True)
def _shared_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    """The secret `_post` sends, set for every test, so none has to patch the
    environment (a thread must not)."""
    monkeypatch.setenv("TAKEIT_SIDECAR_SHARED_SECRET", "s")


def _bearer(secret: str) -> str:
    return f"Bearer {secret}"


def _row(alert_id: int, version: str | None, **features: float | None) -> dict:
    row: dict[str, Any] = {
        "alert_id": alert_id,
        "features": features or {"f1": 1.0, "f2": 2.0},
    }
    if version is not None:
        row["version"] = version
    return row


def _post(alert_type: str, rows: list[dict]) -> tuple[int, dict]:
    """POST /takeit/explain as the cron would. The secret comes from an autouse
    fixture: a thread that calls this must not patch the environment itself."""
    return takeit_server.handle_explain_payload(
        json.dumps({"alert_type": alert_type, "rows": rows}).encode(),
        _bearer("s"),
    )


# ── _explain_rows ──────────────────────────────────────────────────────


def test_explain_rows_uses_cached_explainer_not_module_global() -> None:
    """`_explain_rows` must read the explainer off the cached bundle and
    must NOT call shap.TreeExplainer again — that was the per-request
    rebuild blowing the Railway proxy timeout."""
    fake_explainer = MagicMock(name="cached-explainer")
    fake_explainer.shap_values.return_value = np.array([[0.4, -0.2]])
    cached_bundle = {
        "feature_cols": ["f1", "f2"],
        "model": object(),
        "explainer": fake_explainer,
    }

    fake_shap = MagicMock()

    # Patch `load_bundle` directly — we want to assert the contract that
    # `_explain_rows` consumes a pre-built explainer off the bundle, not
    # exercise the bundle loader (covered in test_takeit_bundles.py).
    with (
        patch.object(takeit_bundles, "load_bundle", return_value=cached_bundle),
        patch.dict(sys.modules, {"shap": fake_shap}),
    ):
        results, unexplained = takeit_server._explain_rows(
            "lottery", [_row(7, "v1", f1=1.0, f2=0.0)]
        )

    # Cached explainer used, no new construction.
    fake_explainer.shap_values.assert_called_once()
    fake_shap.TreeExplainer.assert_not_called()
    assert results[0]["alert_id"] == 7
    assert unexplained == []


def test_each_row_is_explained_by_the_bundle_of_its_own_version(
    blobs: Blobs,
) -> None:
    """Two versions in one request load two bundles, and every row's SHAP comes
    from the bundle of the version it names (the fakes' contributions differ)."""
    path_1 = blobs.add("lottery", "v1", (0.5, -0.5))
    path_2 = blobs.add("lottery", "v2", (-0.1, 0.9))

    status, body = _post("lottery", [_row(1, "v1"), _row(2, "v2"), _row(3, "v1")])

    assert status == 200
    assert body["unexplained"] == []
    by_id = {r["alert_id"]: r for r in body["results"]}
    assert sorted(by_id) == [1, 2, 3]
    for alert_id in (1, 3):  # explained by v1: f1 pushes up, f2 down
        assert [
            (c["name"], c["shap_value"]) for c in by_id[alert_id]["top_positive"]
        ] == [("f1", 0.5)]
        assert [
            (c["name"], c["shap_value"]) for c in by_id[alert_id]["top_negative"]
        ] == [("f2", -0.5)]
    # explained by v2: the other way round, with other values
    assert [(c["name"], c["shap_value"]) for c in by_id[2]["top_positive"]] == [
        ("f2", 0.9)
    ]
    assert [(c["name"], c["shap_value"]) for c in by_id[2]["top_negative"]] == [
        ("f1", -0.1)
    ]
    assert by_id[2]["top_positive"][0]["feature_value"] == 2.0
    assert blobs.list_calls == [path_1, path_2]  # one load per version


def test_a_second_request_for_a_cached_version_makes_no_blob_call(
    blobs: Blobs,
) -> None:
    blobs.add("lottery", "v1")
    assert _post("lottery", [_row(1, "v1")])[0] == 200
    calls = blobs.blob_calls
    assert calls == 2  # one list, one download

    status, body = _post("lottery", [_row(2, "v1")])

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [2]
    assert blobs.blob_calls == calls


def test_a_request_without_rows_answers_both_keys_empty() -> None:
    status, body = _post("lottery", [])
    assert status == 200
    assert body == {"results": [], "unexplained": []}


def test_an_unknown_version_is_unexplained_while_the_others_are_explained(
    blobs: Blobs, caplog: pytest.LogCaptureFixture, sentry_events
) -> None:
    """A version with no bundle in Blob does not fail the request: its rows are
    listed as `unknown_version` (the cron reports them), the rest are explained,
    and the sidecar logs it once at WARNING and files no Sentry event."""
    transport = sentry_events()
    blobs.add("lottery", "v1")
    caplog.set_level(logging.WARNING, logger="takeit_server")

    status, body = _post(
        "lottery", [_row(1, "v1"), _row(2, "v-gone"), _row(3, "v-gone")]
    )

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]
    assert body["unexplained"] == [
        {"alert_id": 2, "version": "v-gone", "reason": "unknown_version"},
        {"alert_id": 3, "version": "v-gone", "reason": "unknown_version"},
    ]
    (record,) = [r for r in caplog.records if r.name == "takeit_server"]
    assert record.levelno == logging.WARNING
    assert record.getMessage() == "takeit bundle not found: lottery@v-gone"
    assert transport.events() == []


def test_a_version_that_will_not_load_is_unexplained_and_files_one_event(
    blobs: Blobs, sentry_events
) -> None:
    transport = sentry_events()
    blobs.add("lottery", "v1")
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)

    status, body = _post("lottery", [_row(1, "v1"), _row(2, "v-bad"), _row(3, "v-bad")])

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]
    assert body["unexplained"] == [
        {"alert_id": 2, "version": "v-bad", "reason": "load_failed"},
        {"alert_id": 3, "version": "v-bad", "reason": "load_failed"},
    ]
    (event,) = transport.events()
    assert event["logentry"]["formatted"] == "takeit bundle load failed: lottery@v-bad"
    assert event["exception"]["values"][-1]["type"] == "ValueError"


@pytest.mark.parametrize("failing_call", ["_list_blob", "_fetch_blob"])
def test_a_blob_outage_is_load_failed_with_one_event_and_no_raise(
    blobs: Blobs,
    sentry_events,
    monkeypatch: pytest.MonkeyPatch,
    failing_call: str,
) -> None:
    """Blob down or refusing (list or download): the request still answers 200,
    the rows are `load_failed` for the cron to retry, and the cause is filed once
    as an event. It was a 500 and an event per cron run."""
    transport = sentry_events()
    blobs.add("lottery", "v1")
    monkeypatch.setattr(
        takeit_bundles, failing_call, MagicMock(side_effect=OSError("blob unreachable"))
    )

    status, body = _post("lottery", [_row(1, "v1")])

    assert status == 200
    assert body == {
        "results": [],
        "unexplained": [{"alert_id": 1, "version": "v1", "reason": "load_failed"}],
    }
    (event,) = transport.events()
    assert event["exception"]["values"][-1]["type"] == "OSError"
    assert takeit_server.handle_health_payload()["bundles_loaded"] == []


@pytest.mark.parametrize(
    ("body", "error_type", "error_text"),
    [
        (b"<html>502 Bad Gateway</html>", "JSONDecodeError", "Expecting value"),
        (b'{"cursor": null, "hasMore": false}', "KeyError", "blobs"),
        (
            b'{"blobs": [{"pathname": "takeit/lottery_classifier_v1.json"}]}',
            "KeyError",
            "url",
        ),
    ],
    ids=["not-json", "no-blobs-key", "match-without-url"],
)
def test_a_malformed_blob_list_answer_is_load_failed_with_one_event(
    sentry_events,
    monkeypatch: pytest.MonkeyPatch,
    body: bytes,
    error_type: str,
    error_text: str,
) -> None:
    """The real `_list_blob` and `_download_bundle`, with only the HTTP call
    answered by Blob's reply: a body that is not JSON, JSON with no `blobs`, or
    the matching entry with no `url` is a failed load, not a 500. The request
    answers 200, the row is `load_failed`, the cause is filed once and nothing is
    cached."""
    transport = sentry_events()
    monkeypatch.setenv("BLOB_READ_WRITE_TOKEN", "tok")
    reply = MagicMock()
    reply.read.return_value = body
    reply.__enter__.return_value = reply

    with patch("urllib.request.urlopen", return_value=reply):
        status, response = _post("lottery", [_row(1, "v1")])

    assert status == 200
    assert response == {
        "results": [],
        "unexplained": [{"alert_id": 1, "version": "v1", "reason": "load_failed"}],
    }
    (event,) = transport.events()
    last = event["exception"]["values"][-1]
    assert last["type"] == error_type
    assert error_text in last["value"]
    assert takeit_server.handle_health_payload()["bundles_loaded"] == []


def _with_document(**changes: Any) -> dict[str, Any]:
    """The valid document for ("lottery", "v-bad"), with `changes` applied."""
    return {**Blobs.document("lottery", "v-bad"), **changes}


@pytest.mark.parametrize(
    ("document", "error_text"),
    [
        (_with_document(version="v1"), "version"),
        (_with_document(xgb_json_schema="2.2"), "xgb_json_schema"),
        (_with_document(feature_cols=[]), "feature_cols"),
    ],
    ids=["version-mismatch", "unsupported-schema", "feature-cols-empty"],
)
def test_a_document_that_fails_its_checks_is_load_failed_and_never_cached(
    blobs: Blobs, sentry_events, document: Any, error_text: str
) -> None:
    """A classifier file that parses but is not what the row's version names
    (another version's file, a schema the sidecar does not read, no usable
    `feature_cols`) would be cached as good and then fail in the explainer on
    every request, a 500 and an event each cron run that also failed the other
    versions' rows. It is `load_failed` like a file XGBoost cannot load:
    remembered, never cached, one event, and the other version's rows are still
    explained."""
    transport = sentry_events()
    blobs.add("lottery", "v1")
    bad = blobs.add("lottery", "v-bad")
    blobs.replaced[bad] = document

    status, body = _post("lottery", [_row(1, "v1"), _row(2, "v-bad")])

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]
    assert body["unexplained"] == [
        {"alert_id": 2, "version": "v-bad", "reason": "load_failed"}
    ]
    (event,) = transport.events()
    last = event["exception"]["values"][-1]
    assert last["type"] == "ValueError"
    assert error_text in last["value"]
    assert bad in last["value"]
    assert takeit_server.handle_health_payload()["bundles_loaded"] == ["lottery@v1"]
    assert blobs.shap.TreeExplainer.call_count == 1  # only v1 got an explainer

    # Remembered like any failed load: no second download, no second event.
    calls = blobs.blob_calls
    assert _post("lottery", [_row(3, "v-bad")])[1]["unexplained"][0]["reason"] == (
        "load_failed"
    )
    assert blobs.blob_calls == calls
    assert len(transport.events()) == 1


@pytest.mark.parametrize(
    ("served", "error_type", "error_text"),
    [
        (b'{"version": ', "JSONDecodeError", "Expecting value"),
        (
            _with_document(
                xgb_model={
                    **Blobs.document("lottery", "v-bad")["xgb_model"],
                    "feature_names": list(reversed(Blobs.FEATURES)),
                }
            ),
            "ValueError",
            "feature names are not feature_cols",
        ),
    ],
    ids=["body-is-not-json", "feature-names-reordered"],
)
def test_a_file_that_will_not_parse_or_match_its_names_is_load_failed_once(
    blobs: Blobs, sentry_events, served: Any, error_type: str, error_text: str
) -> None:
    """Two more ways a downloaded file fails, end to end through the request: a
    body that is not JSON, and a model whose feature names are not the document's
    `feature_cols` in the same order (shap would explain the wrong features without
    an error). Each is `load_failed` with one event, never cached, the other
    version's rows are still explained, and a second request makes no Blob call."""
    transport = sentry_events()
    blobs.add("lottery", "v1")
    bad = blobs.add("lottery", "v-bad")
    if isinstance(served, bytes):
        blobs.put(bad, served)
    else:
        blobs.replaced[bad] = served

    status, body = _post("lottery", [_row(1, "v1"), _row(2, "v-bad")])

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]
    assert body["unexplained"] == [
        {"alert_id": 2, "version": "v-bad", "reason": "load_failed"}
    ]
    (event,) = transport.events()
    last = event["exception"]["values"][-1]
    assert last["type"] == error_type
    assert error_text in last["value"]
    assert takeit_server.handle_health_payload()["bundles_loaded"] == ["lottery@v1"]

    calls = blobs.blob_calls
    again = _post("lottery", [_row(3, "v-bad")])[1]
    assert again["unexplained"][0]["reason"] == "load_failed"
    assert blobs.blob_calls == calls
    assert len(transport.events()) == 1


def test_a_listed_entry_without_a_pathname_never_matches(
    blobs: Blobs, caplog: pytest.LogCaptureFixture, sentry_events
) -> None:
    """Blob lists an entry that carries no `pathname` beside no matching file:
    it cannot be the bundle, and it does not make the lookup fail. The version is
    `unknown_version`, a WARNING and no event, as with any missing file."""
    transport = sentry_events()
    blobs.stray_entries.append({"url": "https://blob.test/stray"})
    caplog.set_level(logging.WARNING, logger="takeit_server")

    status, body = _post("lottery", [_row(1, "v-gone")])

    assert status == 200
    assert body == {
        "results": [],
        "unexplained": [
            {"alert_id": 1, "version": "v-gone", "reason": "unknown_version"}
        ],
    }
    assert [r.getMessage() for r in caplog.records if r.name == "takeit_server"] == [
        "takeit bundle not found: lottery@v-gone"
    ]
    assert transport.events() == []


def test_a_listed_entry_without_a_pathname_does_not_hide_the_matching_one(
    blobs: Blobs,
) -> None:
    """The stray entry comes first in the list; the real file after it is still
    found and explains the row."""
    blobs.add("lottery", "v1")
    blobs.stray_entries.append({"url": "https://blob.test/stray"})

    status, body = _post("lottery", [_row(1, "v1")])

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]
    assert body["unexplained"] == []


def test_unexplained_reasons_are_the_two_the_cron_accepts(blobs: Blobs) -> None:
    """The cron's schema takes exactly `unknown_version` and `load_failed`; any
    other string makes it treat the whole response as malformed. Pin the exact
    strings and the entry's keys. The cron must change before the sidecar sends a
    new reason."""
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)

    _status, body = _post("lottery", [_row(1, "v-gone"), _row(2, "v-bad")])

    assert body["unexplained"] == [
        {"alert_id": 1, "version": "v-gone", "reason": "unknown_version"},
        {"alert_id": 2, "version": "v-bad", "reason": "load_failed"},
    ]
    assert takeit_bundles.UNKNOWN_VERSION == "unknown_version"
    assert takeit_bundles.LOAD_FAILED == "load_failed"


def test_a_failed_load_is_not_retried_for_30_minutes(
    blobs: Blobs, sentry_events
) -> None:
    """A model file XGBoost cannot load costs one download and one event per 30
    minutes, not one per request: within that time the version's rows go straight
    to `unexplained`, with no Blob call and no new event. At 30 minutes it
    retries."""
    transport = sentry_events()
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)
    clock = Clock()
    rows = [_row(1, "v-bad")]
    expected = [{"alert_id": 1, "version": "v-bad", "reason": "load_failed"}]

    with patch.object(takeit_bundles, "time", clock):
        assert _post("lottery", rows)[1]["unexplained"] == expected
        assert blobs.blob_calls == 2
        assert len(transport.events()) == 1

        clock.now += 1799  # a second before the 30 minutes are up
        assert _post("lottery", rows)[1]["unexplained"] == expected
        assert blobs.blob_calls == 2
        assert len(transport.events()) == 1

        clock.now += 1  # exactly 30 minutes after the failure: retried
        assert _post("lottery", rows)[1]["unexplained"] == expected
        assert blobs.blob_calls == 4
        assert len(transport.events()) == 2


def test_an_unknown_version_is_looked_up_again_on_every_request(
    blobs: Blobs, caplog: pytest.LogCaptureFixture, sentry_events
) -> None:
    """A version with no file in Blob is not remembered: each request asks Blob
    again, so the next request after an upload finds the file. Each request
    logs one WARNING for the version (the cron reports the rows as an error)
    and files no event."""
    transport = sentry_events()
    caplog.set_level(logging.WARNING, logger="takeit_server")
    rows = [_row(1, "v-gone"), _row(2, "v-gone")]
    expected = [
        {"alert_id": 1, "version": "v-gone", "reason": "unknown_version"},
        {"alert_id": 2, "version": "v-gone", "reason": "unknown_version"},
    ]

    for request_number in (1, 2, 3):
        assert _post("lottery", rows)[1]["unexplained"] == expected
        # One list call and one WARNING per request, however many rows name it.
        assert (
            blobs.list_calls
            == ["takeit/lottery_classifier_v-gone.json"] * request_number
        )
        assert [
            r.getMessage() for r in caplog.records if r.name == "takeit_server"
        ] == ["takeit bundle not found: lottery@v-gone"] * request_number
    assert blobs.fetch_calls == []
    assert transport.events() == []


def test_a_model_file_uploaded_between_two_requests_is_used_by_the_second(
    blobs: Blobs,
) -> None:
    """The cron sends a version before its classifier JSON is uploaded: the first
    request reports the row `unknown_version`, the next request, with no wait,
    finds the file and explains it."""
    rows = [_row(1, "v-new")]
    assert _post("lottery", rows)[1]["unexplained"] == [
        {"alert_id": 1, "version": "v-new", "reason": "unknown_version"}
    ]

    blobs.add("lottery", "v-new")
    status, body = _post("lottery", rows)

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]
    assert body["unexplained"] == []


def test_a_cached_failure_heals_once_the_version_loads_after_30_minutes(
    blobs: Blobs,
) -> None:
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)
    clock = Clock()
    rows = [_row(1, "v-bad")]

    with patch.object(takeit_bundles, "time", clock):
        assert _post("lottery", rows)[1]["results"] == []
        blobs.unloadable.clear()
        clock.now += 1800
        status, body = _post("lottery", rows)

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]
    assert body["unexplained"] == []


def test_failures_are_cached_per_alert_type_and_version(blobs: Blobs) -> None:
    """A failure of lottery@v1 says nothing about silentboom@v1 or lottery@v2."""
    bad = blobs.add("lottery", "v1")
    blobs.unloadable.add(bad)
    blobs.add("silentboom", "v1")
    blobs.add("lottery", "v2")

    assert _post("lottery", [_row(1, "v1")])[1]["unexplained"][0]["reason"] == (
        "load_failed"
    )
    assert _post("silentboom", [_row(2, "v1")])[1]["unexplained"] == []
    assert _post("lottery", [_row(3, "v2")])[1]["unexplained"] == []


def test_the_failure_cache_holds_at_most_8_entries(blobs: Blobs) -> None:
    """Failures of 9 distinct versions: the oldest entry is forgotten, so its
    version is looked up again, and the other 8 are still remembered."""
    versions = [f"v-bad{i}" for i in range(9)]
    for version in versions:
        blobs.unloadable.add(blobs.add("lottery", version))

    def request(selected: list[str]) -> int:
        before = len(blobs.list_calls)
        _post("lottery", [_row(i, v) for i, v in enumerate(selected)])
        return len(blobs.list_calls) - before

    assert request(versions[:8]) == 8
    assert request(versions[:8]) == 0  # all 8 remembered
    assert request(versions[8:]) == 1  # the 9th evicts the first
    assert request(versions[8:]) == 0
    assert request(versions[:1]) == 1  # the first is looked up again
    assert request(versions[2:]) == 0  # the rest are still remembered


def test_a_failure_does_not_block_another_versions_load(blobs: Blobs) -> None:
    """Failed versions stay out of the bundle cache, and a later good version
    loads normally."""
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)
    blobs.add("lottery", "v-good")

    _post("lottery", [_row(1, "v-bad")])
    status, body = _post("lottery", [_row(2, "v-good")])

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [2]
    assert takeit_server.handle_health_payload()["bundles_loaded"] == ["lottery@v-good"]


@pytest.mark.usefixtures("watched_slots")
def test_two_requests_for_a_failing_version_at_once_file_one_event(
    blobs: Blobs, sentry_events
) -> None:
    """The second caller waits on the key, then finds the first's failure
    cached: one download attempt, one event."""
    transport = sentry_events()
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)
    started, release = blobs.hold(bad)
    first = Call(_post, "lottery", [_row(1, "v-bad")])
    second = Call(_post, "lottery", [_row(2, "v-bad")])
    try:
        first.start()
        assert started.wait(5)
        contended = takeit_bundles._load_slots[("lottery", "v-bad")].lock.contended
        second.start()
        assert contended.wait(5), "the second request never queued on the key"
    finally:
        release.set()
        first.join(5)
        second.join(5)

    assert first.error is None
    assert second.error is None
    assert first.result[1]["unexplained"][0]["reason"] == "load_failed"
    assert second.result[1]["unexplained"][0]["reason"] == "load_failed"
    assert blobs.list_calls == [bad]
    assert len(transport.events()) == 1


@pytest.mark.parametrize(
    ("error", "status", "body", "message"),
    [
        (
            RuntimeError("shap broke"),
            503,
            {"error": "bundle unavailable"},
            "takeit explain failed: bundle/model error",
        ),
        (
            ValueError("bad column"),
            500,
            {"error": "explain failed"},
            "takeit explain failed: unexpected",
        ),
    ],
    ids=["runtime-error", "other-error"],
)
def test_an_error_while_explaining_a_loaded_group_fails_the_whole_request(
    blobs: Blobs,
    sentry_events,
    error: Exception,
    status: int,
    body: dict,
    message: str,
) -> None:
    """Only a bundle that cannot be *loaded* is per-version. A failure inside
    SHAP for a loaded group still fails the request as before, with fixed text
    for the caller and one event."""
    transport = sentry_events()
    blobs.add("lottery", "v1")
    broken = blobs.add("lottery", "v2")
    blobs.explain_errors[broken] = error

    got_status, got_body = _post("lottery", [_row(1, "v1"), _row(2, "v2")])

    assert (got_status, got_body) == (status, body)
    (event,) = transport.events()
    assert event["logentry"]["formatted"] == message


def test_bundles_loaded_lists_alert_type_at_version_sorted(blobs: Blobs) -> None:
    for alert_type, version in [
        ("silentboom", "v2"),
        ("lottery", "v9"),
        ("lottery", "v1"),
    ]:
        blobs.add(alert_type, version)
        takeit_bundles.load_bundle(alert_type, version)

    payload = takeit_server.handle_health_payload()

    assert payload["bundles_loaded"] == [
        "lottery@v1",
        "lottery@v9",
        "silentboom@v2",
    ]


# ── warm_current_versions ──────────────────────────────────────────────


@pytest.fixture
def takeit_enabled(monkeypatch: pytest.MonkeyPatch) -> None:
    """The server switched on. The secret is set for every test, and `blobs` puts
    the module fakes in place for the dependency check of `is_enabled`."""
    monkeypatch.setenv("TAKEIT_SERVER_ENABLED", "1")


@pytest.fixture
def sidecar_records() -> Iterator[list[logging.LogRecord]]:
    """Every record the `sidecar` logger emits, which a handler on that logger
    collects. No level is changed: a test that lowered the logger's level would
    pass on a line production drops."""

    class Collect(logging.Handler):
        def __init__(self) -> None:
            super().__init__()
            self.records: list[logging.LogRecord] = []

        def emit(self, record: logging.LogRecord) -> None:
            self.records.append(record)

    handler = Collect()
    logger = logging.getLogger("sidecar")
    logger.addHandler(handler)
    try:
        yield handler.records
    finally:
        logger.removeHandler(handler)


def _warmed(records: list[logging.LogRecord]) -> list[tuple[int, str]]:
    """(level, message) of each `takeit bundle warmed` record."""
    return [
        (r.levelno, r.getMessage())
        for r in records
        if r.getMessage().startswith("takeit bundle warmed")
    ]


def _serve_current_versions(blobs: Blobs) -> tuple[str, str]:
    """Bundles for lottery@v1 and silentboom@v2 and a manifest naming them, with
    the keys in reverse order. Returns the two bundle paths."""
    lottery = blobs.add("lottery", "v1")
    silentboom = blobs.add("silentboom", "v2")
    blobs.put(
        takeit_bundles.MANIFEST_PATH,
        json.dumps({"silentboom": silentboom, "lottery": lottery}).encode(),
    )
    return lottery, silentboom


@pytest.mark.usefixtures("takeit_enabled")
def test_warm_up_loads_and_explains_each_manifest_version(
    blobs: Blobs, sentry_events, sidecar_records: list[logging.LogRecord]
) -> None:
    """Each version the manifest names is loaded and explains one empty row, in
    alert-type order whatever the manifest's key order, with no event. The
    success line is INFO on the `sidecar` logger, the one production keeps:
    `takeit_server`'s own logger has no level, so its INFO lines are dropped."""
    transport = sentry_events()
    lottery, silentboom = _serve_current_versions(blobs)

    with patch.object(
        takeit_server, "_explain_group", wraps=takeit_server._explain_group
    ) as explain:
        takeit_server.warm_current_versions()

    assert takeit_bundles.loaded_bundle_names() == ["lottery@v1", "silentboom@v2"]
    assert [c.args[0]["model"].source for c in explain.call_args_list] == [
        lottery,
        silentboom,
    ]
    assert [c.args[1] for c in explain.call_args_list] == [
        [{"alert_id": "warm-up", "features": {}}]
    ] * 2
    assert _warmed(sidecar_records) == [
        (logging.INFO, "takeit bundle warmed: lottery@v1"),
        (logging.INFO, "takeit bundle warmed: silentboom@v2"),
    ]
    assert transport.events() == []


@pytest.mark.usefixtures("takeit_enabled")
def test_warm_up_goes_through_the_versions_in_sorted_order(
    blobs: Blobs, sidecar_records: list[logging.LogRecord]
) -> None:
    """The order of the log lines does not depend on the order `current_versions`
    returns the alert types in."""
    _serve_current_versions(blobs)

    with patch.object(
        takeit_bundles,
        "current_versions",
        return_value={"silentboom": "v2", "lottery": "v1"},
    ):
        takeit_server.warm_current_versions()

    assert [message for _level, message in _warmed(sidecar_records)] == [
        "takeit bundle warmed: lottery@v1",
        "takeit bundle warmed: silentboom@v2",
    ]


@pytest.mark.usefixtures("takeit_enabled")
def test_warm_up_reports_a_load_failure_once_and_warms_the_rest(
    blobs: Blobs, sentry_events, sidecar_records: list[logging.LogRecord]
) -> None:
    """A model file that will not load is one event at boot, naming the version,
    and the other alert type is still warmed. The failure is the remembered one:
    the cron's first request for that version makes no Blob call and files no
    second event."""
    transport = sentry_events()
    lottery, _silentboom = _serve_current_versions(blobs)
    blobs.unloadable.add(lottery)

    takeit_server.warm_current_versions()

    (event,) = transport.events()
    assert event["logentry"]["formatted"] == "takeit bundle load failed: lottery@v1"
    assert event["exception"]["values"][-1]["type"] == "ValueError"
    assert takeit_bundles.loaded_bundle_names() == ["silentboom@v2"]
    assert _warmed(sidecar_records) == [
        (logging.INFO, "takeit bundle warmed: silentboom@v2")
    ]

    calls = blobs.blob_calls
    _status, body = _post("lottery", [_row(1, "v1")])
    assert body["unexplained"] == [
        {"alert_id": 1, "version": "v1", "reason": "load_failed"}
    ]
    assert blobs.blob_calls == calls
    assert len(transport.events()) == 1


@pytest.mark.usefixtures("takeit_enabled")
def test_warm_up_warns_about_a_manifest_version_with_no_file_and_warms_the_rest(
    blobs: Blobs,
    caplog: pytest.LogCaptureFixture,
    sidecar_records: list[logging.LogRecord],
) -> None:
    """A manifest that names a file Blob does not hold is the same WARNING a
    request for it logs (the cron reports such rows as an error); the warm-up
    goes on to the next alert type."""
    lottery, _silentboom = _serve_current_versions(blobs)
    del blobs.contributions[lottery]  # the manifest still names it; Blob has no file
    caplog.set_level(logging.WARNING, logger="takeit_server")

    takeit_server.warm_current_versions()

    assert [r.getMessage() for r in caplog.records if r.name == "takeit_server"] == [
        "takeit bundle not found: lottery@v1"
    ]
    assert takeit_bundles.loaded_bundle_names() == ["silentboom@v2"]
    assert _warmed(sidecar_records) == [
        (logging.INFO, "takeit bundle warmed: silentboom@v2")
    ]


def _no_manifest(_blobs: Blobs, _monkeypatch: pytest.MonkeyPatch) -> None:
    """Nothing to do: `blobs` holds no manifest until one is put."""


def _malformed_manifest(blobs: Blobs, _monkeypatch: pytest.MonkeyPatch) -> None:
    blobs.put(takeit_bundles.MANIFEST_PATH, b'{"lottery": 5}')


def _blob_outage(_blobs: Blobs, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        takeit_bundles, "_list_blob", MagicMock(side_effect=OSError("blob unreachable"))
    )


@pytest.mark.usefixtures("takeit_enabled")
@pytest.mark.parametrize(
    ("break_manifest", "error_type"),
    [
        (_no_manifest, "BundleNotFoundError"),
        (_malformed_manifest, "ValueError"),
        (_blob_outage, "OSError"),
    ],
    ids=["no-manifest", "malformed-manifest", "blob-outage"],
)
def test_warm_up_reports_an_unreadable_manifest_once(
    blobs: Blobs,
    sentry_events,
    sidecar_records: list[logging.LogRecord],
    monkeypatch: pytest.MonkeyPatch,
    break_manifest: Callable[[Blobs, pytest.MonkeyPatch], None],
    error_type: str,
) -> None:
    """No manifest, one that is not what a manifest is, or Blob down: one event,
    no bundle loaded, nothing raised (a raised exception would end the thread
    with a traceback instead)."""
    transport = sentry_events()
    blobs.add("lottery", "v1")
    break_manifest(blobs, monkeypatch)

    takeit_server.warm_current_versions()

    (event,) = transport.events()
    assert event["logentry"]["formatted"] == "takeit warm-up: manifest unreadable"
    assert event["exception"]["values"][-1]["type"] == error_type
    assert takeit_bundles.loaded_bundle_names() == []
    assert _warmed(sidecar_records) == []


@pytest.mark.usefixtures("takeit_enabled")
def test_warm_up_reports_an_explain_failure_once(
    blobs: Blobs, sentry_events, sidecar_records: list[logging.LogRecord]
) -> None:
    """A model that loads but cannot explain a row is one event naming the
    version and no `warmed` line for it, and the next alert type is still warmed."""
    transport = sentry_events()
    lottery, _silentboom = _serve_current_versions(blobs)
    blobs.explain_errors[lottery] = ValueError("bad column")

    takeit_server.warm_current_versions()

    (event,) = transport.events()
    assert event["logentry"]["formatted"] == "takeit warm-up explain failed: lottery@v1"
    assert event["exception"]["values"][-1]["type"] == "ValueError"
    assert _warmed(sidecar_records) == [
        (logging.INFO, "takeit bundle warmed: silentboom@v2")
    ]


@pytest.mark.usefixtures("takeit_enabled")
def test_warm_up_reports_a_dependency_that_will_not_import_once_and_never_raises(
    blobs: Blobs, sentry_events
) -> None:
    """`is_enabled` catches only ImportError, so a binary that is imported but
    broken (here a ValueError out of `import shap`, as a numpy ABI mismatch
    raises) would end the thread with a traceback. It is one event, nothing is
    loaded and no Blob call is made."""
    transport = sentry_events()
    _serve_current_versions(blobs)
    real_import = __import__

    def broken_shap(name: str, *args: object, **kwargs: object):
        if name == "shap":
            raise ValueError("numpy.dtype size changed, may indicate incompatibility")
        return real_import(name, *args, **kwargs)

    with patch("builtins.__import__", side_effect=broken_shap):
        takeit_server.warm_current_versions()

    (event,) = transport.events()
    assert event["logentry"]["formatted"] == "takeit warm-up: is_enabled check failed"
    assert event["exception"]["values"][-1]["type"] == "ValueError"
    assert "size changed" in event["exception"]["values"][-1]["value"]
    assert blobs.blob_calls == 0
    assert takeit_bundles.loaded_bundle_names() == []


def test_warm_up_does_nothing_when_disabled(
    blobs: Blobs, monkeypatch: pytest.MonkeyPatch, sentry_events
) -> None:
    """With the server off, boot makes no Blob call (nothing may reach Blob that
    `/takeit/explain` would not) and files no event."""
    transport = sentry_events()
    monkeypatch.delenv("TAKEIT_SERVER_ENABLED", raising=False)
    _serve_current_versions(blobs)

    takeit_server.warm_current_versions()

    assert blobs.blob_calls == 0
    assert takeit_bundles.loaded_bundle_names() == []
    assert transport.events() == []


# ── _json_safe ─────────────────────────────────────────────────────────


def test_json_safe_passes_through_none() -> None:
    assert takeit_server._json_safe(None) is None


def test_json_safe_coerces_non_finite_floats_to_none() -> None:
    assert takeit_server._json_safe(float("nan")) is None
    assert takeit_server._json_safe(float("inf")) is None
    assert takeit_server._json_safe(float("-inf")) is None


def test_json_safe_returns_finite_values_unchanged() -> None:
    assert takeit_server._json_safe(3.5) == pytest.approx(3.5)
    assert takeit_server._json_safe(0) == 0


# ── is_enabled ─────────────────────────────────────────────────────────


def test_is_enabled_false_when_flag_unset() -> None:
    """Default-off: without TAKEIT_SERVER_ENABLED=1 the gate is closed and
    the dep probe is never attempted."""
    with patch.dict("os.environ", {"TAKEIT_SERVER_ENABLED": "0"}, clear=False):
        assert takeit_server.is_enabled() is False


def test_is_enabled_false_when_dep_missing() -> None:
    """A missing ML dep makes the import probe raise ImportError → gate
    returns False and logs a warning naming the dep."""
    real_import = __import__

    def _fake_import(name: str, *args: object, **kwargs: object):
        if name == "shap":
            raise ImportError("No module named 'shap'", name="shap")
        return real_import(name, *args, **kwargs)

    with (
        patch.dict(
            "os.environ",
            {
                "TAKEIT_SERVER_ENABLED": "1",
                "TAKEIT_SIDECAR_SHARED_SECRET": "s",
            },
            clear=False,
        ),
        patch("builtins.__import__", side_effect=_fake_import),
    ):
        assert takeit_server.is_enabled() is False


def test_is_enabled_false_when_shared_secret_missing() -> None:
    """Deps present but TAKEIT_SIDECAR_SHARED_SECRET empty → gate closed."""
    with (
        patch.dict(
            "os.environ",
            {"TAKEIT_SERVER_ENABLED": "1", "TAKEIT_SIDECAR_SHARED_SECRET": ""},
            clear=False,
        ),
        patch.dict(
            sys.modules,
            {
                "numpy": MagicMock(),
                "pandas": MagicMock(),
                "shap": MagicMock(),
                "xgboost": MagicMock(),
            },
        ),
    ):
        assert takeit_server.is_enabled() is False


def test_is_enabled_true_when_flag_deps_and_secret_present() -> None:
    """All three conditions met → gate open."""
    with (
        patch.dict(
            "os.environ",
            {"TAKEIT_SERVER_ENABLED": "1", "TAKEIT_SIDECAR_SHARED_SECRET": "s"},
            clear=False,
        ),
        patch.dict(
            sys.modules,
            {
                "numpy": MagicMock(),
                "pandas": MagicMock(),
                "shap": MagicMock(),
                "xgboost": MagicMock(),
            },
        ),
    ):
        assert takeit_server.is_enabled() is True


def test_is_enabled_needs_no_joblib() -> None:
    """The sidecar loads the classifier JSON, not a pickle: a venv without joblib
    still opens the gate. The module fakes keep this independent of test order:
    real shap imports joblib, so a real shap in `sys.modules` would hide the
    dependency, and `None` makes `import joblib` raise ImportError."""
    with (
        patch.dict(
            "os.environ",
            {"TAKEIT_SERVER_ENABLED": "1", "TAKEIT_SIDECAR_SHARED_SECRET": "s"},
            clear=False,
        ),
        patch.dict(
            sys.modules,
            {
                "joblib": None,
                "numpy": MagicMock(),
                "pandas": MagicMock(),
                "shap": MagicMock(),
                "xgboost": MagicMock(),
            },
        ),
    ):
        assert takeit_server.is_enabled() is True


# ── handle_explain_payload ─────────────────────────────────────────────


def test_handle_explain_503_when_secret_not_configured() -> None:
    with patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": ""}, clear=False):
        status, body = takeit_server.handle_explain_payload(b"{}", _bearer("x"))
    assert status == 503
    assert "TAKEIT_SIDECAR_SHARED_SECRET" in body["error"]


def test_handle_explain_401_on_bad_bearer() -> None:
    with patch.dict(
        "os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "right"}, clear=False
    ):
        status, body = takeit_server.handle_explain_payload(b"{}", _bearer("wrong"))
    assert status == 401
    assert body == {"error": "unauthorized"}


def test_handle_explain_401_on_missing_bearer() -> None:
    with patch.dict(
        "os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "right"}, clear=False
    ):
        status, body = takeit_server.handle_explain_payload(b"{}", "")
    assert status == 401
    assert body == {"error": "unauthorized"}


@pytest.mark.parametrize("header", ["Bearer caf\xe9", "Bearer \u0105"])
def test_handle_explain_401_on_non_ascii_bearer(header: str) -> None:
    """http.server hands the handler header bytes decoded as latin-1; a
    non-ASCII value must be rejected, not raise out of the comparison."""
    with patch.dict(
        "os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "right"}, clear=False
    ):
        status, body = takeit_server.handle_explain_payload(b"{}", header)
    assert status == 401
    assert body == {"error": "unauthorized"}


def test_handle_explain_delegates_the_bearer_check_to_auth() -> None:
    """The comparison lives in `auth.bearer_ok`, not in a block of its own."""
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch("takeit_server.bearer_ok", return_value=False) as bearer_ok,
    ):
        status, body = takeit_server.handle_explain_payload(b"{}", _bearer("s"))
    assert status == 401
    assert body == {"error": "unauthorized"}
    bearer_ok.assert_called_once_with(_bearer("s"), "s")


def test_handle_explain_400_on_invalid_json() -> None:
    with patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False):
        status, body = takeit_server.handle_explain_payload(b"not json{", _bearer("s"))
    assert status == 400
    assert "valid JSON" in body["error"]


def test_handle_explain_400_on_bad_alert_type() -> None:
    with patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False):
        status, body = takeit_server.handle_explain_payload(
            json.dumps({"alert_type": "bogus", "rows": []}).encode(), _bearer("s")
        )
    assert status == 400
    assert "lottery|silentboom" in body["error"]


def test_handle_explain_400_when_rows_not_a_list() -> None:
    with patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False):
        status, body = takeit_server.handle_explain_payload(
            json.dumps({"alert_type": "lottery", "rows": {"a": 1}}).encode(),
            _bearer("s"),
        )
    assert status == 400
    assert "rows must be a list" in body["error"]


def test_handle_explain_200_empty_results_when_no_rows() -> None:
    """An empty/absent rows list short-circuits to 200 with empty results,
    never invoking the (expensive) SHAP path."""
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(takeit_server, "_explain_rows") as mock_explain,
    ):
        status, body = takeit_server.handle_explain_payload(
            json.dumps({"alert_type": "silentboom", "rows": []}).encode(),
            _bearer("s"),
        )
    assert status == 200
    assert body == {"results": [], "unexplained": []}
    mock_explain.assert_not_called()


def test_handle_explain_200_forwards_explain_results() -> None:
    """Happy path: valid auth + rows → 200 wrapping `_explain_rows` output,
    results and unexplained both, always present."""
    rows = [_row(9, "v1", f1=1.0)]
    explained = [{"alert_id": 9, "top_positive": [], "top_negative": []}]
    unexplained = [{"alert_id": 10, "version": "v0", "reason": "unknown_version"}]
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(
            takeit_server, "_explain_rows", return_value=(explained, unexplained)
        ) as m,
    ):
        status, body = takeit_server.handle_explain_payload(
            json.dumps({"alert_type": "lottery", "rows": rows}).encode(),
            _bearer("s"),
        )
    assert status == 200
    assert body == {"results": explained, "unexplained": unexplained}
    m.assert_called_once_with("lottery", rows)


def test_handle_explain_503_on_runtime_error() -> None:
    """A RuntimeError from `_explain_rows` (bundle/model unreachable) maps to
    a 503 with fixed text: the exception's own text stays in the logs."""
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(
            takeit_server,
            "_explain_rows",
            side_effect=RuntimeError(
                "bundle gone at takeit/lottery_classifier_v1.json"
            ),
        ),
    ):
        status, body = takeit_server.handle_explain_payload(
            json.dumps(
                {"alert_type": "lottery", "rows": [_row(1, "v1", f1=1.0)]}
            ).encode(),
            _bearer("s"),
        )
    assert status == 503
    assert body == {"error": "bundle unavailable"}


def test_handle_explain_500_on_unexpected_error() -> None:
    """Any non-RuntimeError exception maps to a 500 with fixed text."""
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(
            takeit_server, "_explain_rows", side_effect=ValueError("boom in column x")
        ),
    ):
        status, body = takeit_server.handle_explain_payload(
            json.dumps(
                {"alert_type": "lottery", "rows": [_row(1, "v1", f1=1.0)]}
            ).encode(),
            _bearer("s"),
        )
    assert status == 500
    assert body == {"error": "explain failed"}


@pytest.mark.parametrize(
    "body",
    [b"[]", b"null", b"3", b'"lottery"', b"true"],
    ids=["list", "null", "number", "string", "bool"],
)
def test_handle_explain_400_when_the_body_is_not_a_json_object(
    body: bytes, sentry_events
) -> None:
    """Valid JSON that is not an object is a client error: a 400 and no Sentry
    event, not an AttributeError out of `payload.get`."""
    transport = sentry_events()
    with patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False):
        status, resp = takeit_server.handle_explain_payload(body, _bearer("s"))
    assert status == 400
    assert resp == {"error": "body must be a JSON object"}
    assert transport.events() == []


def test_handle_explain_400_when_the_body_is_nested_too_deep(sentry_events) -> None:
    """A body nested past the parser's recursion limit raises RecursionError,
    which is not a ValueError: it must answer like any other invalid JSON."""
    transport = sentry_events()
    body = b"[" * 100_000 + b"]" * 100_000
    with patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False):
        status, resp = takeit_server.handle_explain_payload(body, _bearer("s"))
    assert status == 400
    assert "valid JSON" in resp["error"]
    assert transport.events() == []


def test_an_unexpected_explain_error_still_files_exactly_one_event(
    sentry_events,
) -> None:
    """The route reports its own failure (`logger.exception`), so the request
    boundary must find nothing left to report: one event, as before."""
    transport = sentry_events()
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(takeit_server, "_explain_rows", side_effect=ValueError("boom")),
    ):
        status, _body = takeit_server.handle_explain_payload(
            json.dumps(
                {"alert_type": "lottery", "rows": [_row(1, "v1", f1=1.0)]}
            ).encode(),
            _bearer("s"),
        )
    assert status == 500
    (event,) = transport.events()
    assert event["logentry"]["formatted"] == "takeit explain failed: unexpected"


@pytest.mark.parametrize(
    ("row", "problem"),
    [
        (3, "must be a JSON object"),
        (None, "must be a JSON object"),
        ("alert", "must be a JSON object"),
        ([1, 2], "must be a JSON object"),
        ({"features": {}, "version": "v1"}, "needs an alert_id"),
        ({"alert_id": None, "features": {}, "version": "v1"}, "needs an alert_id"),
        ({"alert_id": 1, "version": "v1"}, "needs a features object"),
        (
            {"alert_id": 1, "features": None, "version": "v1"},
            "needs a features object",
        ),
        (
            {"alert_id": 1, "features": [1.0], "version": "v1"},
            "needs a features object",
        ),
        (
            {"alert_id": 1, "features": "f1", "version": "v1"},
            "needs a features object",
        ),
    ],
    ids=[
        "number",
        "null",
        "string",
        "list",
        "no-alert-id",
        "null-alert-id",
        "no-features",
        "null-features",
        "list-features",
        "string-features",
    ],
)
def test_handle_explain_400_when_a_row_cannot_be_explained(
    row: object, problem: str, sentry_events
) -> None:
    """A row that is not an object with an alert_id and a features object is a
    client error: a 400 naming the row, no event, and no SHAP work. It was an
    AttributeError, KeyError or TypeError inside `_explain_rows`: a 500 and an
    event for the caller's mistake."""
    transport = sentry_events()
    good = _row(1, "v1", f1=1.0)
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(takeit_server, "_explain_rows") as explain,
    ):
        status, resp = takeit_server.handle_explain_payload(
            json.dumps({"alert_type": "lottery", "rows": [good, row]}).encode(),
            _bearer("s"),
        )
    assert status == 400
    assert resp == {"error": f"rows[1] {problem}"}
    explain.assert_not_called()
    assert transport.events() == []


def test_handle_explain_accepts_string_and_number_alert_ids() -> None:
    """The cron sends the id as a string or a number (`AlertId`)."""
    rows = [
        {"alert_id": "7", "features": {}, "version": "v1"},
        {"alert_id": 8, "features": {"f1": None}, "version": "v1"},
    ]
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(takeit_server, "_explain_rows", return_value=([], [])) as explain,
    ):
        status, _resp = takeit_server.handle_explain_payload(
            json.dumps({"alert_type": "silentboom", "rows": rows}).encode(),
            _bearer("s"),
        )
    assert status == 200
    explain.assert_called_once_with("silentboom", rows)


# ── the version of each row ────────────────────────────────────────────


@pytest.mark.parametrize(
    ("version", "problem"),
    [
        (None, "needs a version"),
        (5, "needs a version"),
        (["v1"], "needs a version"),
        ({"v": "v1"}, "needs a version"),
        (True, "needs a version"),
        ("", "has an invalid version"),
        ("v1\n", "has an invalid version"),
        ("\nv1", "has an invalid version"),
        ("v 1", "has an invalid version"),
        ("v1/../x", "has an invalid version"),
        ("v1+backfill", "has an invalid version"),
        ("vé1", "has an invalid version"),
        ("v" * 65, "has an invalid version"),
    ],
    ids=[
        "null",
        "number",
        "list",
        "object",
        "bool",
        "empty",
        "trailing-newline",
        "leading-newline",
        "space",
        "path",
        "plus",
        "non-ascii",
        "65-chars",
    ],
)
def test_handle_explain_400_when_a_row_has_a_missing_or_malformed_version(
    version: object, problem: str, sentry_events
) -> None:
    """The cron never sends one (it checks `VERSION_PATTERN` in
    api/cron/takeit-fill-shap.ts first), so it is a caller's mistake: the whole
    request is a 400, nothing is loaded, and no event is filed. `"v1\\n"` is the
    one a Python `$` would let through and the cron's JavaScript rejects: the two
    sides must agree."""
    transport = sentry_events()
    bad = {"alert_id": 2, "features": {"f1": 1.0}, "version": version}
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(takeit_server, "_explain_rows") as explain,
    ):
        status, resp = takeit_server.handle_explain_payload(
            json.dumps(
                {"alert_type": "lottery", "rows": [_row(1, "v1"), bad]}
            ).encode(),
            _bearer("s"),
        )
    assert status == 400
    assert resp == {"error": f"rows[1] {problem}"}
    explain.assert_not_called()
    assert transport.events() == []


def test_handle_explain_400_when_a_row_has_no_version_key(blobs: Blobs) -> None:
    status, resp = _post("lottery", [_row(1, None)])
    assert status == 400
    assert resp == {"error": "rows[0] needs a version"}
    assert blobs.blob_calls == 0


@pytest.mark.parametrize(
    "version",
    ["v2026-05-23", "v1.2_3-4", "A", "0", "x" * 64, "_", ".", "-"],
)
def test_handle_explain_accepts_every_version_the_cron_may_send(
    blobs: Blobs, version: str
) -> None:
    """A-Z a-z 0-9 . _ -, from 1 to 64 characters: the pattern the cron checks."""
    blobs.add("lottery", version)
    status, body = _post("lottery", [_row(1, version)])
    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]


# ── feature values ─────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "value",
    [
        "1.0",
        "NaN",
        True,
        False,
        [1.0],
        {"a": 1},
        float("nan"),
        float("inf"),
        float("-inf"),
        10**400,
    ],
    ids=[
        "string",
        "string-nan",
        "true",
        "false",
        "list",
        "object",
        "nan",
        "inf",
        "-inf",
        "huge-int",
    ],
)
def test_handle_explain_400_when_a_feature_value_is_not_a_finite_number_or_null(
    value: object, sentry_events
) -> None:
    """A feature that is neither a number nor null was a 500 and an event, from
    `astype(float)` inside the explain step. JSON `true` arrives as a Python bool
    (an int), NaN and Infinity as floats the parser lets through, and a 400-digit
    integer cannot become a float at all."""
    transport = sentry_events()
    bad = {"alert_id": 2, "features": {"f1": 1.0, "f2": value}, "version": "v1"}
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(takeit_server, "_explain_rows") as explain,
    ):
        status, resp = takeit_server.handle_explain_payload(
            json.dumps(
                {"alert_type": "lottery", "rows": [_row(1, "v1"), bad]}
            ).encode(),
            _bearer("s"),
        )
    assert status == 400
    assert resp == {"error": "rows[1] needs numbers or null as feature values"}
    explain.assert_not_called()
    assert transport.events() == []


def test_handle_explain_accepts_numbers_and_null_as_feature_values(
    blobs: Blobs,
) -> None:
    blobs.add("lottery", "v1")
    status, body = _post(
        "lottery",
        [_row(1, "v1", f1=0, f2=None), _row(2, "v1", f1=-1.5, f2=3), _row(3, "v1")],
    )
    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1, 2, 3]
