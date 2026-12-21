"""Tests for takeit_server internals — bundle loading + SHAP explainer cache.

Complements test_takeit_routes.py (which exercises HealthHandler dispatch).
This file targets the bug pair caught on 2026-05-21:

  1. `_fetch_blob` was hitting Vercel private Blob URLs without the
     `Authorization: Bearer <BLOB_READ_WRITE_TOKEN>` header, producing
     recurring `HTTPError 403` and forcing repeated cold-start retries.

  2. `shap.TreeExplainer(model)` was rebuilt on every request inside
     `_explain_rows`, blowing the Railway edge-proxy timeout under
     500-row batches and surfacing as `takeit.shap_fill.sidecar_non_2xx`.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import takeit_server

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
            "https://tg5dfikouypvrgdk.private.blob.vercel-storage.com/takeit/latest.json",
            "vercel_blob_rw_test_token_xxx",
        )

    assert out == b'{"ok": true}'
    # urllib normalizes header names to capitalized form.
    assert (
        captured["headers"].get("Authorization")  # type: ignore[union-attr]
        == "Bearer vercel_blob_rw_test_token_xxx"
    )


# ── _load_bundle caches the TreeExplainer ─────────────────────────────


def test_load_bundle_attaches_tree_explainer_once() -> None:
    """Regression for the per-request TreeExplainer rebuild: the bundle
    must be cached with `bundle['explainer']` populated on first load,
    and the SHAP module's TreeExplainer must be constructed exactly once
    per alert_type."""
    fake_model = object()
    fake_bundle = {"feature_cols": ["a", "b"], "model": fake_model}

    fake_shap = MagicMock()
    fake_explainer = MagicMock(name="TreeExplainer-instance")
    fake_shap.TreeExplainer.return_value = fake_explainer

    # Reset module-level cache so test order doesn't matter.
    takeit_server._bundle_cache.clear()

    with (
        patch.dict("os.environ", {"BLOB_READ_WRITE_TOKEN": "tok"}, clear=False),
        patch.object(
            takeit_server,
            "_list_blob",
            side_effect=[
                [{"pathname": takeit_server.MANIFEST_PATH, "url": "u1"}],
                [{"pathname": "takeit/lottery_joblib_v1.joblib", "url": "u2"}],
            ],
        ),
        patch.object(
            takeit_server,
            "_fetch_blob",
            side_effect=[
                b'{"lottery": "takeit/lottery_classifier_v1.json"}',
                b"<joblib bytes>",
            ],
        ),
        patch.dict(sys.modules, {"joblib": MagicMock(load=lambda _f: fake_bundle)}),
        patch.dict(sys.modules, {"shap": fake_shap}),
    ):
        b1 = takeit_server._load_bundle("lottery")
        b2 = takeit_server._load_bundle("lottery")

    assert b1 is b2  # cached
    assert b1["explainer"] is fake_explainer
    # Constructed exactly once across two _load_bundle calls.
    assert fake_shap.TreeExplainer.call_count == 1
    fake_shap.TreeExplainer.assert_called_once_with(fake_model)


def test_explain_rows_uses_cached_explainer_not_module_global() -> None:
    """`_explain_rows` must read the explainer off the cached bundle and
    must NOT call shap.TreeExplainer again — that was the per-request
    rebuild blowing the Railway proxy timeout."""
    import numpy as np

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
    # exercise the bundle loader (covered by the test above).
    with (
        patch.object(takeit_server, "_load_bundle", return_value=cached_bundle),
        patch.dict(sys.modules, {"shap": fake_shap}),
    ):
        out = takeit_server._explain_rows(
            "lottery", [{"alert_id": 7, "features": {"f1": 1.0, "f2": 0.0}}]
        )

    # Cached explainer used, no new construction.
    fake_explainer.shap_values.assert_called_once()
    fake_shap.TreeExplainer.assert_not_called()
    assert out[0]["alert_id"] == 7


# ── _list_blob ─────────────────────────────────────────────────────────


def test_list_blob_sends_bearer_and_returns_blobs_array() -> None:
    """`_list_blob` calls the Vercel Blob list API with the prefix + limit
    query params and the bearer token, and returns the `blobs` array."""
    captured: dict[str, object] = {}

    class _FakeResp:
        def read(self) -> bytes:
            return json.dumps(
                {"blobs": [{"pathname": "takeit/latest.json", "url": "u1"}]}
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
        blobs = takeit_server._list_blob("takeit/latest.json", "tok-123")

    assert blobs == [{"pathname": "takeit/latest.json", "url": "u1"}]
    assert captured["headers"].get("Authorization") == "Bearer tok-123"  # type: ignore[union-attr]
    url = captured["url"]
    assert isinstance(url, str)
    assert url.startswith("https://blob.vercel-storage.com/?")
    assert "prefix=takeit" in url
    assert "limit=100" in url


# ── _load_bundle error paths ───────────────────────────────────────────


def test_load_bundle_raises_when_manifest_entry_missing() -> None:
    """If the manifest blob list contains no entry whose pathname matches
    MANIFEST_PATH, `_load_bundle` raises RuntimeError (line 93)."""
    takeit_server._bundle_cache.clear()
    with (
        patch.dict("os.environ", {"BLOB_READ_WRITE_TOKEN": "tok"}, clear=False),
        patch.object(
            takeit_server,
            "_list_blob",
            return_value=[{"pathname": "takeit/something-else.json", "url": "x"}],
        ),
        patch.dict(sys.modules, {"joblib": MagicMock()}),
        pytest.raises(RuntimeError, match="manifest not found"),
    ):
        takeit_server._load_bundle("lottery")


def test_load_bundle_raises_when_joblib_entry_missing() -> None:
    """If the joblib blob list has no matching pathname, `_load_bundle`
    raises a RuntimeError describing the missing bundle (line 107)."""
    takeit_server._bundle_cache.clear()
    with (
        patch.dict("os.environ", {"BLOB_READ_WRITE_TOKEN": "tok"}, clear=False),
        patch.object(
            takeit_server,
            "_list_blob",
            side_effect=[
                [{"pathname": takeit_server.MANIFEST_PATH, "url": "u1"}],
                [{"pathname": "takeit/unrelated.joblib", "url": "u2"}],
            ],
        ),
        patch.object(
            takeit_server,
            "_fetch_blob",
            return_value=b'{"lottery": "takeit/lottery_classifier_v1.json"}',
        ),
        patch.dict(sys.modules, {"joblib": MagicMock()}),
        pytest.raises(RuntimeError, match="joblib bundle missing"),
    ):
        takeit_server._load_bundle("lottery")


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


def _bearer(secret: str) -> str:
    return f"Bearer {secret}"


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
    assert body == {"results": []}
    mock_explain.assert_not_called()


def test_handle_explain_200_forwards_explain_results() -> None:
    """Happy path: valid auth + rows → 200 wrapping `_explain_rows` output."""
    rows = [{"alert_id": 9, "features": {"f1": 1.0}}]
    explained = [{"alert_id": 9, "top_positive": [], "top_negative": []}]
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(takeit_server, "_explain_rows", return_value=explained) as m,
    ):
        status, body = takeit_server.handle_explain_payload(
            json.dumps({"alert_type": "lottery", "rows": rows}).encode(),
            _bearer("s"),
        )
    assert status == 200
    assert body == {"results": explained}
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
                {"alert_type": "lottery", "rows": [{"alert_id": 1, "features": {}}]}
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
                {"alert_type": "lottery", "rows": [{"alert_id": 1, "features": {}}]}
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
                {"alert_type": "lottery", "rows": [{"alert_id": 1, "features": {}}]}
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
        ({"features": {}}, "needs an alert_id"),
        ({"alert_id": None, "features": {}}, "needs an alert_id"),
        ({"alert_id": 1}, "needs a features object"),
        ({"alert_id": 1, "features": None}, "needs a features object"),
        ({"alert_id": 1, "features": [1.0]}, "needs a features object"),
        ({"alert_id": 1, "features": "f1"}, "needs a features object"),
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
    good = {"alert_id": 1, "features": {"f1": 1.0}}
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
        {"alert_id": "7", "features": {}},
        {"alert_id": 8, "features": {"f1": None}},
    ]
    with (
        patch.dict("os.environ", {"TAKEIT_SIDECAR_SHARED_SECRET": "s"}, clear=False),
        patch.object(takeit_server, "_explain_rows", return_value=[]) as explain,
    ):
        status, _resp = takeit_server.handle_explain_payload(
            json.dumps({"alert_type": "silentboom", "rows": rows}).encode(),
            _bearer("s"),
        )
    assert status == 200
    explain.assert_called_once_with("silentboom", rows)
