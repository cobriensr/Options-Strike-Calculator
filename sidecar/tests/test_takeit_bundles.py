"""Tests for takeit_bundles: the Blob download, the bundle cache, the failure memory.

The first of the bug pair caught on 2026-05-21: `_fetch_blob` was hitting Vercel
private Blob URLs without the `Authorization: Bearer <BLOB_READ_WRITE_TOKEN>`
header, producing recurring `HTTPError 403` and forcing repeated cold-start
retries.

And the 2026-12-20 fix: a bundle is loaded for the version a row names, kept in
an LRU of 4, loaded under a per-key lock, and a failed load is remembered for 30
minutes. The request-level behavior (what a failed load does to a response) is
tested in test_takeit_server.py.

A bundle is built from the classifier JSON that Vercel scores from, with the
XGBoost and SHAP modules faked (`Blobs.xgboost`, `Blobs.shap`).
"""

from __future__ import annotations

import json
import logging
import sys
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import takeit_bundles
from tests.takeit_fakes import Blobs, Call

pytestmark = pytest.mark.usefixtures("fresh_bundle_state")


# ── _fetch_blob ────────────────────────────────────────────────────────


def test_fetch_blob_sends_authorization_bearer_header() -> None:
    """Regression for the 403-on-cold-start bug: private Blob URLs require
    `Authorization: Bearer <token>`. Earlier code passed no header and
    relied on the URL being public."""
    captured: dict[str, object] = {}

    class _FakeResp:
        def read(self) -> bytes:
            return b'{"ok": true}'

        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *_a: object) -> None:
            # No-op: the fake response holds no resources to release.
            return None

    def _capture_urlopen(req: object, **_kwargs: object) -> _FakeResp:
        captured["headers"] = dict(req.headers)  # type: ignore[attr-defined]
        captured["url"] = req.full_url  # type: ignore[attr-defined]
        return _FakeResp()

    with patch("urllib.request.urlopen", side_effect=_capture_urlopen):
        out = takeit_bundles._fetch_blob(
            "https://tg5dfikouypvrgdk.private.blob.vercel-storage.com/takeit/lottery_classifier_v1.json",
            "vercel_blob_rw_test_token_xxx",
        )

    assert out == b'{"ok": true}'
    # urllib normalizes header names to capitalized form.
    assert (
        captured["headers"].get("Authorization")  # type: ignore[union-attr]
        == "Bearer vercel_blob_rw_test_token_xxx"
    )


# ── load_bundle ───────────────────────────────────────────────────────


def test_load_bundle_attaches_tree_explainer_once(blobs: Blobs) -> None:
    """Regression for the per-request TreeExplainer rebuild: the bundle
    must be cached with `bundle['explainer']` populated on first load,
    and the SHAP module's TreeExplainer must be constructed exactly once
    per (alert_type, version)."""
    path = blobs.add("lottery", "v1")

    b1 = takeit_bundles.load_bundle("lottery", "v1")
    b2 = takeit_bundles.load_bundle("lottery", "v1")

    assert b1 is b2  # cached
    assert b1["model"].source == path
    assert b1["explainer"].shap_values  # the explainer built from that model
    # Constructed exactly once across two load_bundle calls, from that model.
    blobs.shap.TreeExplainer.assert_called_once()
    (built_from,) = blobs.shap.TreeExplainer.call_args.args
    assert built_from is b1["model"]
    assert built_from.source == path


def test_load_bundle_reads_the_version_it_is_given_and_never_the_manifest(
    blobs: Blobs,
) -> None:
    """The bundle path comes from the row's version: one list call for that
    exact classifier path, and no read of `takeit/latest.json`."""
    blobs.add("silentboom", "v2026-05-23")

    takeit_bundles.load_bundle("silentboom", "v2026-05-23")

    assert blobs.list_calls == ["takeit/silentboom_classifier_v2026-05-23.json"]
    assert blobs.fetch_calls == [
        "https://blob.test/takeit/silentboom_classifier_v2026-05-23.json"
    ]
    assert not hasattr(takeit_bundles, "MANIFEST_PATH")


def test_load_bundle_fetches_the_classifier_json_at_the_exact_path(
    blobs: Blobs,
) -> None:
    """The file is `takeit/{alert_type}_classifier_{version}.json`, the one Vercel
    scores from, and nothing else is listed or fetched."""
    blobs.add("silentboom", "v2026-05-23")

    takeit_bundles.load_bundle("silentboom", "v2026-05-23")

    assert blobs.list_calls == ["takeit/silentboom_classifier_v2026-05-23.json"]
    assert blobs.fetch_calls == [
        "https://blob.test/takeit/silentboom_classifier_v2026-05-23.json"
    ]


def test_load_bundle_loads_the_booster_from_the_documents_xgb_model(
    blobs: Blobs,
) -> None:
    """XGBoost is handed the document's `xgb_model` as JSON bytes, and nothing
    else of the document is kept: the bundle holds the Booster, the feature
    columns and the explainer."""
    path = blobs.add("lottery", "v1")

    bundle = takeit_bundles.load_bundle("lottery", "v1")

    expected = {"fake_model": path, "feature_names": ["f1", "f2"]}
    assert bundle["model"].loaded_from == bytearray(
        json.dumps(expected).encode("utf-8")
    )
    assert set(bundle) == {"model", "feature_cols", "explainer"}
    assert bundle["feature_cols"] == ["f1", "f2"]


# Each document is the valid one for ("lottery", "v1") with one thing wrong, and
# the text its error must carry: the rule that failed. A document that breaks two
# rules would pass a test for either while only one guard held.
_VALID = Blobs.document("lottery", "v1")


def _with(**changes: Any) -> dict[str, Any]:
    return {**_VALID, **changes}


def _without(key: str) -> dict[str, Any]:
    return {k: v for k, v in _VALID.items() if k != key}


_BROKEN: dict[str, tuple[Any, str]] = {
    "not-a-dict": (["not", "a", "document"], "document is not a JSON object"),
    "version-mismatch": (_with(version="v2"), "version is not 'v1'"),
    "alert-type-mismatch": (
        _with(alert_type="silentboom"),
        "alert_type is not 'lottery'",
    ),
    "schema-2.2": (_with(xgb_json_schema="2.2"), "xgb_json_schema is not one of"),
    "schema-not-a-str": (
        _with(xgb_json_schema=["2.1"]),
        "xgb_json_schema is not one of",
    ),
    "schema-missing": (_without("xgb_json_schema"), "xgb_json_schema is not one of"),
    "feature-cols-empty": (_with(feature_cols=[]), "feature_cols is not"),
    "feature-cols-not-str": (_with(feature_cols=["f1", 2]), "feature_cols is not"),
    "feature-cols-a-str": (_with(feature_cols="f1f2"), "feature_cols is not"),
    "feature-cols-missing": (_without("feature_cols"), "feature_cols is not"),
    "xgb-model-not-a-dict": (
        _with(xgb_model="not a model"),
        "xgb_model is not a JSON object",
    ),
    "xgb-model-missing": (_without("xgb_model"), "xgb_model is not a JSON object"),
    "names-reordered": (
        _with(xgb_model={**_VALID["xgb_model"], "feature_names": ["f2", "f1"]}),
        "feature names are not feature_cols",
    ),
    "names-missing": (
        _with(xgb_model={"fake_model": _VALID["xgb_model"]["fake_model"]}),
        "feature names are not feature_cols",
    ),
}


@pytest.mark.parametrize("case", ["not-json", *_BROKEN])
def test_a_malformed_document_is_refused_and_remembered(
    blobs: Blobs, case: str
) -> None:
    """Each rule a document must meet before it is cached. A refused file fails
    like one XGBoost cannot load: remembered, so the next call makes no Blob call,
    and never cached. Every check runs before the explainer is built."""
    path = blobs.add("lottery", "v1")
    rule = ""
    if case == "not-json":
        blobs.put(path, b'{"version": ')
    else:
        blobs.replaced[path], rule = _BROKEN[case]

    with pytest.raises(ValueError) as refused:
        takeit_bundles.load_bundle("lottery", "v1")
    if rule:
        assert path in str(refused.value)
        assert rule in str(refused.value)
    calls = blobs.blob_calls
    with pytest.raises(takeit_bundles.CachedFailureError):
        takeit_bundles.load_bundle("lottery", "v1")

    assert blobs.blob_calls == calls
    assert takeit_bundles.loaded_bundle_names() == []
    blobs.shap.TreeExplainer.assert_not_called()


def test_load_bundle_keeps_a_bundle_per_alert_type_and_version(
    blobs: Blobs,
) -> None:
    for alert_type, version in [
        ("lottery", "v1"),
        ("lottery", "v2"),
        ("silentboom", "v1"),
    ]:
        blobs.add(alert_type, version)

    loaded = {
        key: takeit_bundles.load_bundle(*key)
        for key in [("lottery", "v1"), ("lottery", "v2"), ("silentboom", "v1")]
    }

    assert len({id(b) for b in loaded.values()}) == 3
    assert (
        loaded[("lottery", "v2")]["model"].source == "takeit/lottery_classifier_v2.json"
    )
    assert (
        loaded[("silentboom", "v1")]["model"].source
        == "takeit/silentboom_classifier_v1.json"
    )


@pytest.mark.parametrize(
    "listed",
    [
        [],
        ["takeit/lottery_classifier_v10.json"],
        ["takeit/lottery_classifier_v1.json.bak"],
        ["takeit/silentboom_classifier_v1.json"],
    ],
    ids=["nothing", "longer-version", "longer-suffix", "other-alert-type"],
)
def test_load_bundle_raises_bundle_not_found_without_the_exact_pathname(
    blobs: Blobs, listed: list[str]
) -> None:
    """The list call matches by prefix, so a longer name can come back with the
    right one missing. Only the exact pathname is the bundle."""
    for path in listed:
        blobs.put(path, b"{}")

    with pytest.raises(takeit_bundles.BundleNotFoundError):
        takeit_bundles.load_bundle("lottery", "v1")

    assert blobs.fetch_calls == []
    assert len(takeit_bundles._bundle_cache) == 0


def test_a_missing_bundle_is_not_remembered_and_is_found_once_uploaded(
    blobs: Blobs,
) -> None:
    """`BundleNotFoundError` leaves no entry in the failure memory: every call
    asks Blob again (a `CachedFailureError` here would mean it was remembered),
    and a file uploaded in between is loaded by the next call."""
    for call_number in (1, 2):
        with pytest.raises(takeit_bundles.BundleNotFoundError):
            takeit_bundles.load_bundle("lottery", "v1")
        assert len(blobs.list_calls) == call_number
        assert takeit_bundles._failures == {}

    blobs.add("lottery", "v1")

    assert takeit_bundles.load_bundle("lottery", "v1")["model"].source == blobs.path(
        "lottery", "v1"
    )
    assert takeit_bundles.loaded_bundle_names() == ["lottery@v1"]


def test_load_bundle_propagates_a_download_failure_and_caches_nothing(
    blobs: Blobs,
) -> None:
    blobs.add("lottery", "v1")
    with (
        patch.object(takeit_bundles, "_fetch_blob", side_effect=OSError("503")),
        pytest.raises(OSError, match="503"),
    ):
        takeit_bundles.load_bundle("lottery", "v1")

    assert len(takeit_bundles._bundle_cache) == 0


def test_a_fifth_distinct_key_evicts_the_least_recently_used(blobs: Blobs) -> None:
    """The cache holds 4 bundles. A hit counts as a use, so the one evicted is
    the least recently *used*, not the oldest loaded."""
    for version in ("v1", "v2", "v3", "v4", "v5"):
        blobs.add("lottery", version)
    for version in ("v1", "v2", "v3", "v4"):
        takeit_bundles.load_bundle("lottery", version)
    takeit_bundles.load_bundle("lottery", "v1")  # v2 is now the least recent

    takeit_bundles.load_bundle("lottery", "v5")

    assert len(takeit_bundles._bundle_cache) == 4
    assert takeit_bundles.loaded_bundle_names() == [
        "lottery@v1",
        "lottery@v3",
        "lottery@v4",
        "lottery@v5",
    ]
    fetched = len(blobs.fetch_calls)
    takeit_bundles.load_bundle("lottery", "v2")  # evicted: downloaded again
    assert len(blobs.fetch_calls) == fetched + 1


def _eviction_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [r for r in caplog.records if r.name == "takeit_bundles"]


def test_evicting_a_bundle_logs_one_warning_naming_it_and_files_no_event(
    blobs: Blobs, caplog: pytest.LogCaptureFixture, sentry_events
) -> None:
    """A bundle dropped from the cache of 4 leaves one WARNING that names the
    `alert_type@version` that went, so a version that keeps coming back shows in
    the logs. Nothing is logged while the cache has room, and the line files no
    Sentry event."""
    transport = sentry_events()
    caplog.set_level(logging.WARNING, logger="takeit_bundles")
    for version in ("v1", "v2", "v3", "v4", "v5"):
        blobs.add("lottery", version)
    for version in ("v1", "v2", "v3", "v4"):
        takeit_bundles.load_bundle("lottery", version)
    takeit_bundles.load_bundle("lottery", "v1")  # v2 is now the least recent
    assert _eviction_records(caplog) == []

    takeit_bundles.load_bundle("lottery", "v5")

    (record,) = _eviction_records(caplog)
    assert record.levelno == logging.WARNING
    assert record.getMessage() == "takeit bundle evicted: lottery@v2"
    assert transport.events() == []


def test_forgetting_a_failure_logs_one_warning_naming_it_and_files_no_event(
    blobs: Blobs, caplog: pytest.LogCaptureFixture, sentry_events
) -> None:
    """The ninth remembered failure pushes out the oldest, and the sidecar says
    which one it forgot: that version is looked up again on its next request."""
    transport = sentry_events()
    caplog.set_level(logging.WARNING, logger="takeit_bundles")
    versions = [f"v-bad{i}" for i in range(9)]
    for version in versions:
        blobs.unloadable.add(blobs.add("lottery", version))
    for version in versions[:8]:
        with pytest.raises(ValueError, match="cannot load"):
            takeit_bundles.load_bundle("lottery", version)
    assert _eviction_records(caplog) == []

    with pytest.raises(ValueError, match="cannot load"):
        takeit_bundles.load_bundle("lottery", versions[8])

    (record,) = _eviction_records(caplog)
    assert record.levelno == logging.WARNING
    assert record.getMessage() == "takeit load failure forgotten: lottery@v-bad0"
    assert transport.events() == []


def test_a_load_blocked_on_one_key_blocks_neither_a_hit_nor_another_key(
    blobs: Blobs,
) -> None:
    """The module lock covers only reads and writes of the cache; a download
    holds just its own key's lock. A slow version must not stall a request for
    a version already loaded, or the load of a different one."""
    blobs.add("silentboom", "v2")
    blobs.add("lottery", "v1")
    slow_path = blobs.add("lottery", "v3")
    takeit_bundles.load_bundle("silentboom", "v2")  # warm: a later call is a hit
    started, release = blobs.hold(slow_path)
    slow = Call(takeit_bundles.load_bundle, "lottery", "v3")
    try:
        slow.start()
        assert started.wait(5), "the slow download never began"

        hit = Call(takeit_bundles.load_bundle, "silentboom", "v2")
        other = Call(takeit_bundles.load_bundle, "lottery", "v1")
        hit.start()
        other.start()
        hit.join(2)
        other.join(2)

        assert not hit.is_alive(), "a cache hit waited on another key's load"
        assert not other.is_alive(), "a load waited on another key's load"
        assert hit.error is None
        assert other.error is None
        assert slow.is_alive()  # still blocked the whole time
    finally:
        release.set()
        slow.join(5)
    assert slow.error is None
    assert slow.result["model"].source == slow_path


@pytest.mark.usefixtures("watched_slots")
def test_two_loads_of_the_same_key_download_it_once(blobs: Blobs) -> None:
    """A per-key lock serializes loads of one key: the second caller waits for
    the first and takes its bundle, instead of downloading it again."""
    path = blobs.add("lottery", "v3")
    started, release = blobs.hold(path)
    first = Call(takeit_bundles.load_bundle, "lottery", "v3")
    second = Call(takeit_bundles.load_bundle, "lottery", "v3")
    try:
        first.start()
        assert started.wait(5), "the download never began"
        contended = takeit_bundles._load_slots[("lottery", "v3")].lock.contended
        second.start()
        # The first caller holds the key's lock inside the download, so the
        # second queues on it. A build without the lock never does.
        assert contended.wait(5), "the second caller never queued on the key"
    finally:
        release.set()
        first.join(5)
        second.join(5)

    assert first.error is None
    assert second.error is None
    assert first.result is second.result
    assert blobs.list_calls == [path]
    assert blobs.fetch_calls == [f"https://blob.test/{path}"]
    assert takeit_bundles._load_slots == {}


def test_a_key_lock_is_released_after_a_load_a_miss_and_a_failure(
    blobs: Blobs,
) -> None:
    """One lock per key being loaded, none kept afterwards: the dict stays as
    small as the number of loads in flight, whatever versions a caller names."""
    blobs.add("lottery", "v1")
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)

    takeit_bundles.load_bundle("lottery", "v1")
    assert takeit_bundles._load_slots == {}
    with pytest.raises(takeit_bundles.BundleNotFoundError):
        takeit_bundles.load_bundle("lottery", "v-gone")
    assert takeit_bundles._load_slots == {}
    with pytest.raises(ValueError, match="cannot load"):
        takeit_bundles.load_bundle("lottery", "v-bad")
    assert takeit_bundles._load_slots == {}
    with pytest.raises(takeit_bundles.CachedFailureError):
        takeit_bundles.load_bundle("lottery", "v-bad")
    assert takeit_bundles._load_slots == {}


# ── _list_blob ─────────────────────────────────────────────────────────


def test_list_blob_sends_bearer_and_returns_blobs_array() -> None:
    """`_list_blob` calls the Vercel Blob list API with the prefix + limit
    query params and the bearer token, and returns the `blobs` array."""
    captured: dict[str, object] = {}

    class _FakeResp:
        def read(self) -> bytes:
            return json.dumps(
                {
                    "blobs": [
                        {"pathname": "takeit/lottery_classifier_v1.json", "url": "u1"}
                    ]
                }
            ).encode()

        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *_a: object) -> None:
            return None

    def _capture_urlopen(req: object, **_kwargs: object) -> _FakeResp:
        captured["headers"] = dict(req.headers)  # type: ignore[attr-defined]
        captured["url"] = req.full_url  # type: ignore[attr-defined]
        return _FakeResp()

    with patch("urllib.request.urlopen", side_effect=_capture_urlopen):
        blobs = takeit_bundles._list_blob(
            "takeit/lottery_classifier_v1.json", "tok-123"
        )

    assert blobs == [{"pathname": "takeit/lottery_classifier_v1.json", "url": "u1"}]
    assert captured["headers"].get("Authorization") == "Bearer tok-123"  # type: ignore[union-attr]
    url = captured["url"]
    assert isinstance(url, str)
    assert url.startswith("https://blob.vercel-storage.com/?")
    assert "prefix=takeit" in url
    assert "limit=100" in url
