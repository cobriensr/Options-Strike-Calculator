"""Tests for takeit_server internals — bundle loading + SHAP explainer cache.

Complements test_takeit_routes.py (which exercises HealthHandler dispatch).
This file targets the bug pair caught on 2026-05-21:

  1. `_fetch_blob` was hitting Vercel private Blob URLs without the
     `Authorization: Bearer <BLOB_READ_WRITE_TOKEN>` header, producing
     recurring `HTTPError 403` and forcing repeated cold-start retries.

  2. `shap.TreeExplainer(model)` was rebuilt on every request inside
     `_explain_rows`, blowing the Railway edge-proxy timeout under
     500-row batches and surfacing as `takeit.shap_fill.sidecar_non_2xx`.

And the 2026-12-20 fix: every row names the model version that scored it, and
the sidecar explains it with that version's bundle, not with whichever bundle it
loaded first.
"""

from __future__ import annotations

import io
import json
import logging
import sys
import threading
import types
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import takeit_server


def _clear_module_state() -> None:
    with takeit_server._bundle_lock:
        takeit_server._bundle_cache.clear()
        takeit_server._failures.clear()
        takeit_server._load_slots.clear()


@pytest.fixture(autouse=True)
def _fresh_bundle_state(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Module state outlives a test: empty it before and after each one. The
    shared secret is set here for every test, so none has to patch it."""
    monkeypatch.setenv("TAKEIT_SIDECAR_SHARED_SECRET", "s")
    _clear_module_state()
    yield
    _clear_module_state()


# ── Fakes for Blob and the ML deps ─────────────────────────────────────


class _Blobs:
    """Vercel Blob and the ML deps, as `takeit_server` reaches them.

    `_list_blob` and `_fetch_blob` are patched where `takeit_server` defines
    them, `joblib` and `shap` in `sys.modules`. A "joblib file" is its own blob
    URL, and loading it gives a bundle whose model is its pathname, so each
    explanation can be traced to the file it came from. `add` registers a file
    with the SHAP contributions (for features f1, f2) its model produces.
    """

    FEATURES = ("f1", "f2")

    def __init__(self) -> None:
        self.contributions: dict[str, tuple[float, float]] = {}
        self.unloadable: set[str] = set()
        self.explain_errors: dict[str, Exception] = {}
        self.holds: dict[str, tuple[threading.Event, threading.Event]] = {}
        self.list_calls: list[str] = []
        self.fetch_calls: list[str] = []
        self.second_list_call = threading.Event()
        self.shap = MagicMock(name="shap")
        self.shap.TreeExplainer.side_effect = self._explainer
        self.joblib = types.SimpleNamespace(load=self._joblib_load)

    @staticmethod
    def path(alert_type: str, version: str) -> str:
        return f"takeit/{alert_type}_joblib_{version}.joblib"

    def add(
        self,
        alert_type: str,
        version: str,
        contributions: tuple[float, float] = (0.5, -0.5),
    ) -> str:
        path = self.path(alert_type, version)
        self.contributions[path] = contributions
        return path

    def hold(self, path: str) -> tuple[threading.Event, threading.Event]:
        """Make the download of `path` wait: (started, release) events."""
        events = (threading.Event(), threading.Event())
        self.holds[path] = events
        return events

    @property
    def blob_calls(self) -> int:
        return len(self.list_calls) + len(self.fetch_calls)

    def list_blob(self, prefix: str, _token: str) -> list[dict]:
        self.list_calls.append(prefix)
        if len(self.list_calls) >= 2:
            self.second_list_call.set()
        return [
            {"pathname": p, "url": f"https://blob.test/{p}"}
            for p in sorted(self.contributions)
            if p.startswith(prefix)
        ]

    def fetch_blob(self, url: str, _token: str) -> bytes:
        self.fetch_calls.append(url)
        path = url.removeprefix("https://blob.test/")
        if path in self.holds:
            started, release = self.holds[path]
            started.set()
            release.wait(10)
        return path.encode()

    def _joblib_load(self, file: io.BytesIO) -> dict:
        path = file.read().decode()
        if path in self.unloadable:
            raise ValueError(f"cannot unpickle {path}")
        return {"feature_cols": list(self.FEATURES), "model": path}

    def _explainer(self, model: str) -> types.SimpleNamespace:
        def shap_values(df: Any) -> np.ndarray:
            if model in self.explain_errors:
                raise self.explain_errors[model]
            return np.tile(np.array(self.contributions[model]), (len(df), 1))

        return types.SimpleNamespace(shap_values=shap_values)


@pytest.fixture
def blobs(monkeypatch: pytest.MonkeyPatch) -> _Blobs:
    fake = _Blobs()
    monkeypatch.setenv("BLOB_READ_WRITE_TOKEN", "tok")
    monkeypatch.setattr(takeit_server, "_list_blob", fake.list_blob)
    monkeypatch.setattr(takeit_server, "_fetch_blob", fake.fetch_blob)
    monkeypatch.setitem(sys.modules, "joblib", fake.joblib)
    monkeypatch.setitem(sys.modules, "shap", fake.shap)
    return fake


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


class _Call(threading.Thread):
    """Runs `fn(*args)` on a thread, keeping its result or its exception."""

    def __init__(self, fn: Callable[..., Any], *args: Any) -> None:
        super().__init__(daemon=True)
        self._fn = fn
        self._args = args
        self.result: Any = None
        self.error: BaseException | None = None

    def run(self) -> None:
        try:
            self.result = self._fn(*self._args)
        except BaseException as exc:  # kept for the test to assert on
            self.error = exc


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
        out = takeit_server._fetch_blob(
            "https://tg5dfikouypvrgdk.private.blob.vercel-storage.com/takeit/lottery_joblib_v1.joblib",
            "vercel_blob_rw_test_token_xxx",
        )

    assert out == b'{"ok": true}'
    # urllib normalizes header names to capitalized form.
    assert (
        captured["headers"].get("Authorization")  # type: ignore[union-attr]
        == "Bearer vercel_blob_rw_test_token_xxx"
    )


# ── _load_bundle ───────────────────────────────────────────────────────


def test_load_bundle_attaches_tree_explainer_once(blobs: _Blobs) -> None:
    """Regression for the per-request TreeExplainer rebuild: the bundle
    must be cached with `bundle['explainer']` populated on first load,
    and the SHAP module's TreeExplainer must be constructed exactly once
    per (alert_type, version)."""
    path = blobs.add("lottery", "v1")

    b1 = takeit_server._load_bundle("lottery", "v1")
    b2 = takeit_server._load_bundle("lottery", "v1")

    assert b1 is b2  # cached
    assert b1["model"] == path
    assert b1["explainer"].shap_values  # the explainer built from that model
    # Constructed exactly once across two _load_bundle calls.
    blobs.shap.TreeExplainer.assert_called_once_with(path)


def test_load_bundle_reads_the_version_it_is_given_and_never_the_manifest(
    blobs: _Blobs,
) -> None:
    """The bundle path comes from the row's version: one list call for that
    exact joblib path, and no read of `takeit/latest.json`."""
    blobs.add("silentboom", "v2026-05-23")

    takeit_server._load_bundle("silentboom", "v2026-05-23")

    assert blobs.list_calls == ["takeit/silentboom_joblib_v2026-05-23.joblib"]
    assert blobs.fetch_calls == [
        "https://blob.test/takeit/silentboom_joblib_v2026-05-23.joblib"
    ]
    assert not hasattr(takeit_server, "MANIFEST_PATH")


def test_load_bundle_keeps_a_bundle_per_alert_type_and_version(
    blobs: _Blobs,
) -> None:
    for alert_type, version in [
        ("lottery", "v1"),
        ("lottery", "v2"),
        ("silentboom", "v1"),
    ]:
        blobs.add(alert_type, version)

    loaded = {
        key: takeit_server._load_bundle(*key)
        for key in [("lottery", "v1"), ("lottery", "v2"), ("silentboom", "v1")]
    }

    assert len({id(b) for b in loaded.values()}) == 3
    assert loaded[("lottery", "v2")]["model"] == "takeit/lottery_joblib_v2.joblib"
    assert loaded[("silentboom", "v1")]["model"] == "takeit/silentboom_joblib_v1.joblib"


@pytest.mark.parametrize(
    "listed",
    [
        [],
        ["takeit/lottery_joblib_v10.joblib"],
        ["takeit/lottery_joblib_v1.joblib.bak"],
        ["takeit/silentboom_joblib_v1.joblib"],
    ],
    ids=["nothing", "longer-version", "longer-suffix", "other-alert-type"],
)
def test_load_bundle_raises_bundle_not_found_without_the_exact_pathname(
    blobs: _Blobs, listed: list[str]
) -> None:
    """The list call matches by prefix, so a longer name can come back with the
    right one missing. Only the exact pathname is the bundle."""
    for path in listed:
        blobs.contributions[path] = (0.1, -0.1)

    with pytest.raises(takeit_server.BundleNotFoundError):
        takeit_server._load_bundle("lottery", "v1")

    assert blobs.fetch_calls == []
    assert len(takeit_server._bundle_cache) == 0


def test_load_bundle_propagates_a_download_failure_and_caches_nothing(
    blobs: _Blobs,
) -> None:
    blobs.add("lottery", "v1")
    with (
        patch.object(takeit_server, "_fetch_blob", side_effect=OSError("503")),
        pytest.raises(OSError, match="503"),
    ):
        takeit_server._load_bundle("lottery", "v1")

    assert len(takeit_server._bundle_cache) == 0


def test_a_fifth_distinct_key_evicts_the_least_recently_used(blobs: _Blobs) -> None:
    """The cache holds 4 bundles. A hit counts as a use, so the one evicted is
    the least recently *used*, not the oldest loaded."""
    for version in ("v1", "v2", "v3", "v4", "v5"):
        blobs.add("lottery", version)
    for version in ("v1", "v2", "v3", "v4"):
        takeit_server._load_bundle("lottery", version)
    takeit_server._load_bundle("lottery", "v1")  # v2 is now the least recent

    takeit_server._load_bundle("lottery", "v5")

    assert len(takeit_server._bundle_cache) == 4
    assert takeit_server.handle_health_payload()["bundles_loaded"] == [
        "lottery@v1",
        "lottery@v3",
        "lottery@v4",
        "lottery@v5",
    ]
    fetched = len(blobs.fetch_calls)
    takeit_server._load_bundle("lottery", "v2")  # evicted: downloaded again
    assert len(blobs.fetch_calls) == fetched + 1


def test_a_load_blocked_on_one_key_blocks_neither_a_hit_nor_another_key(
    blobs: _Blobs,
) -> None:
    """The module lock covers only reads and writes of the cache; a download
    holds just its own key's lock. A slow version must not stall a request for
    a version already loaded, or the load of a different one."""
    blobs.add("silentboom", "v2")
    blobs.add("lottery", "v1")
    slow_path = blobs.add("lottery", "v3")
    takeit_server._load_bundle("silentboom", "v2")  # warm: a later call is a hit
    started, release = blobs.hold(slow_path)
    slow = _Call(takeit_server._load_bundle, "lottery", "v3")
    try:
        slow.start()
        assert started.wait(5), "the slow download never began"

        hit = _Call(takeit_server._load_bundle, "silentboom", "v2")
        other = _Call(takeit_server._load_bundle, "lottery", "v1")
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
    assert slow.result["model"] == slow_path


def test_two_loads_of_the_same_key_download_it_once(blobs: _Blobs) -> None:
    """A per-key lock serializes loads of one key: the second caller waits for
    the first and takes its bundle, instead of downloading it again."""
    path = blobs.add("lottery", "v3")
    started, release = blobs.hold(path)
    first = _Call(takeit_server._load_bundle, "lottery", "v3")
    second = _Call(takeit_server._load_bundle, "lottery", "v3")
    try:
        first.start()
        assert started.wait(5), "the download never began"
        second.start()
        # The second caller must not reach the Blob list while the first holds
        # the key. (A wait that times out on a correct build, and ends early
        # only if the lock is missing.)
        assert not blobs.second_list_call.wait(0.3)
    finally:
        release.set()
        first.join(5)
        second.join(5)

    assert first.error is None
    assert second.error is None
    assert first.result is second.result
    assert blobs.list_calls == [path]
    assert blobs.fetch_calls == [f"https://blob.test/{path}"]
    assert takeit_server._load_slots == {}


def test_a_key_lock_is_released_after_a_load_a_miss_and_a_failure(
    blobs: _Blobs,
) -> None:
    """One lock per key being loaded, none kept afterwards: the dict stays as
    small as the number of loads in flight, whatever versions a caller names."""
    blobs.add("lottery", "v1")
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)

    takeit_server._load_bundle("lottery", "v1")
    assert takeit_server._load_slots == {}
    with pytest.raises(takeit_server.BundleNotFoundError):
        takeit_server._load_bundle("lottery", "v-gone")
    assert takeit_server._load_slots == {}
    with pytest.raises(ValueError, match="cannot unpickle"):
        takeit_server._load_bundle("lottery", "v-bad")
    assert takeit_server._load_slots == {}
    with pytest.raises(takeit_server._CachedFailureError):
        takeit_server._load_bundle("lottery", "v-bad")
    assert takeit_server._load_slots == {}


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

    # Patch `_load_bundle` directly — we want to assert the contract that
    # `_explain_rows` consumes a pre-built explainer off the bundle, not
    # exercise the bundle loader (covered by the tests above).
    with (
        patch.object(takeit_server, "_load_bundle", return_value=cached_bundle),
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
    blobs: _Blobs,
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
    blobs: _Blobs,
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
    blobs: _Blobs, caplog: pytest.LogCaptureFixture, sentry_events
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
    blobs: _Blobs, sentry_events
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
    blobs: _Blobs,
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
        takeit_server, failing_call, MagicMock(side_effect=OSError("blob unreachable"))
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


def test_unexplained_reasons_are_the_two_the_cron_accepts(blobs: _Blobs) -> None:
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
    assert takeit_server.UNKNOWN_VERSION == "unknown_version"
    assert takeit_server.LOAD_FAILED == "load_failed"


class _Clock:
    """A stand-in for the `time` module as `takeit_server` sees it."""

    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now


def test_a_failed_load_is_not_retried_for_30_minutes(
    blobs: _Blobs, sentry_events
) -> None:
    """A joblib that will not unpickle costs one download and one event per 30
    minutes, not one per request: within that time the version's rows go straight
    to `unexplained`, with no Blob call and no new event. At 30 minutes it
    retries."""
    transport = sentry_events()
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)
    clock = _Clock()
    rows = [_row(1, "v-bad")]
    expected = [{"alert_id": 1, "version": "v-bad", "reason": "load_failed"}]

    with patch.object(takeit_server, "time", clock):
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


def test_an_unknown_version_is_not_retried_for_30_minutes_either(
    blobs: _Blobs, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.WARNING, logger="takeit_server")
    clock = _Clock()
    rows = [_row(1, "v-gone")]
    expected = [{"alert_id": 1, "version": "v-gone", "reason": "unknown_version"}]

    with patch.object(takeit_server, "time", clock):
        assert _post("lottery", rows)[1]["unexplained"] == expected
        assert blobs.list_calls == ["takeit/lottery_joblib_v-gone.joblib"]

        clock.now += 1799
        assert _post("lottery", rows)[1]["unexplained"] == expected
        assert len(blobs.list_calls) == 1
        assert len(caplog.records) == 1  # cached: no new log line

        clock.now += 1
        assert _post("lottery", rows)[1]["unexplained"] == expected
        assert len(blobs.list_calls) == 2
        assert len(caplog.records) == 2


def test_a_cached_failure_heals_once_the_version_loads_after_30_minutes(
    blobs: _Blobs,
) -> None:
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)
    clock = _Clock()
    rows = [_row(1, "v-bad")]

    with patch.object(takeit_server, "time", clock):
        assert _post("lottery", rows)[1]["results"] == []
        blobs.unloadable.clear()
        clock.now += 1800
        status, body = _post("lottery", rows)

    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1]
    assert body["unexplained"] == []


def test_failures_are_cached_per_alert_type_and_version(blobs: _Blobs) -> None:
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


def test_the_failure_cache_holds_at_most_8_entries(blobs: _Blobs) -> None:
    """Failures of 9 distinct versions: the oldest entry is forgotten, so its
    version is looked up again, and the other 8 are still remembered."""
    versions = [f"v-gone{i}" for i in range(9)]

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


def test_a_failure_does_not_block_another_versions_load(blobs: _Blobs) -> None:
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


def test_two_requests_for_a_failing_version_at_once_file_one_event(
    blobs: _Blobs, sentry_events
) -> None:
    """The second caller waits on the key, then finds the first's failure
    cached: one download attempt, one event."""
    transport = sentry_events()
    bad = blobs.add("lottery", "v-bad")
    blobs.unloadable.add(bad)
    started, release = blobs.hold(bad)
    first = _Call(_post, "lottery", [_row(1, "v-bad")])
    second = _Call(_post, "lottery", [_row(2, "v-bad")])
    try:
        first.start()
        assert started.wait(5)
        second.start()
        assert not blobs.second_list_call.wait(0.3)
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
    blobs: _Blobs,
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


def test_bundles_loaded_lists_alert_type_at_version_sorted(blobs: _Blobs) -> None:
    for alert_type, version in [
        ("silentboom", "v2"),
        ("lottery", "v9"),
        ("lottery", "v1"),
    ]:
        blobs.add(alert_type, version)
        takeit_server._load_bundle(alert_type, version)

    payload = takeit_server.handle_health_payload()

    assert payload["bundles_loaded"] == [
        "lottery@v1",
        "lottery@v9",
        "silentboom@v2",
    ]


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
                        {"pathname": "takeit/lottery_joblib_v1.joblib", "url": "u1"}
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
        blobs = takeit_server._list_blob("takeit/lottery_joblib_v1.joblib", "tok-123")

    assert blobs == [{"pathname": "takeit/lottery_joblib_v1.joblib", "url": "u1"}]
    assert captured["headers"].get("Authorization") == "Bearer tok-123"  # type: ignore[union-attr]
    url = captured["url"]
    assert isinstance(url, str)
    assert url.startswith("https://blob.vercel-storage.com/?")
    assert "prefix=takeit" in url
    assert "limit=100" in url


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
                "joblib": MagicMock(),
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
                "joblib": MagicMock(),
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


@pytest.mark.parametrize("header", ["Bearer caf\xe9", "Bearer ą"])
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
            side_effect=RuntimeError("bundle gone at takeit/lottery_joblib_v1"),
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
    """The cron never sends one (Task 4), so it is a caller's mistake: the whole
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


def test_handle_explain_400_when_a_row_has_no_version_key(blobs: _Blobs) -> None:
    status, resp = _post("lottery", [_row(1, None)])
    assert status == 400
    assert resp == {"error": "rows[0] needs a version"}
    assert blobs.blob_calls == 0


@pytest.mark.parametrize(
    "version",
    ["v2026-05-23", "v1.2_3-4", "A", "0", "x" * 64, "_", ".", "-"],
)
def test_handle_explain_accepts_every_version_the_cron_may_send(
    blobs: _Blobs, version: str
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
    blobs: _Blobs,
) -> None:
    blobs.add("lottery", "v1")
    status, body = _post(
        "lottery",
        [_row(1, "v1", f1=0, f2=None), _row(2, "v1", f1=-1.5, f2=3), _row(3, "v1")],
    )
    assert status == 200
    assert [r["alert_id"] for r in body["results"]] == [1, 2, 3]
