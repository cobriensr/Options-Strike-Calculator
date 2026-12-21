"""Take-It SHAP explainer — handler functions co-resident with the sidecar.

Spec: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md
Version contract: docs/superpowers/specs/2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md

Phase 3d: the Vercel cron api/cron/takeit-fill-shap.ts POSTs batches of
feature rows here. Each row names the model version that scored it, and we run
shap.TreeExplainer against the joblib bundle of that version (downloaded from
Vercel Blob the first time a request names it, then kept in memory) and return
the top-K positive + top-K negative contributors per row. The sidecar never
explains a row with a version other than the one it was sent: it reads no
manifest and has no "latest" to fall back to.

Architecturally: this module exposes pure handler functions
(`handle_explain_payload`, `handle_health_payload`) that the sidecar's
existing health-server HealthHandler dispatches to. We don't run our own
HTTP server — Railway only forwards one public port (8080, the health
server), so co-resident routes on that handler is the practical path.

Required env vars when enabled (via TAKEIT_SERVER_ENABLED=1):
    - BLOB_READ_WRITE_TOKEN          read access to the takeit/ namespace
    - TAKEIT_SIDECAR_SHARED_SECRET   bearer token the cron sends

Endpoint (wired in sidecar/src/health.py):
    POST /takeit/explain
    Headers: Authorization: Bearer <TAKEIT_SIDECAR_SHARED_SECRET>
    Body: {
      "alert_type": "lottery" | "silentboom",
      "rows": [{
        "alert_id": <int | str>,
        "features": { <feature_name>: <number | null>, ... },
        "version": <str of 1-64 characters from A-Z a-z 0-9 . _ ->
      }, ...]
    }
    → 200: { "results": [...], "unexplained": [...] }, both always present.
           `unexplained` lists each row whose version has no usable bundle, as
           {"alert_id", "version", "reason"}, and the other rows are still
           explained. `reason` is "unknown_version" (no such file in Blob) or
           "load_failed" (the file is there and would not load). The cron's
           response schema accepts exactly those two: it must change before the
           sidecar sends any other reason.
    → 400: a body that is not a JSON object, or a row without an alert_id, a
           features object of numbers and nulls, and a well-formed version
    → 401: bad/missing bearer
    → 500: unexpected failure ({"error": "explain failed"})
    → 503: model/explainer failure ({"error": "bundle unavailable"})
"""

from __future__ import annotations

import io
import json
import logging
import math
import os
import re
import threading
import time
import urllib.parse
import urllib.request
from collections import OrderedDict
from dataclasses import dataclass, field

from auth import bearer_ok, shared_secret

logger = logging.getLogger(__name__)

TOP_K = 3

# The only versions the sidecar will load: the pattern the cron checks before it
# sends one. Matched with `fullmatch` (`$` would also accept a trailing "\n").
_VERSION_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")

# The two reasons a row can come back in `unexplained`. The cron's Zod schema
# accepts exactly these (api/cron/takeit-fill-shap.ts, `unexplainedSchema`).
UNKNOWN_VERSION = "unknown_version"
LOAD_FAILED = "load_failed"

# Two alert types, two versions each while a retrain is rolling out.
BUNDLE_CACHE_MAX = 4
# A failed load is remembered this long, so a joblib that will not unpickle
# costs one download and one Sentry event per 30 minutes, not one per cron tick
# (every 2 minutes). The 30 minutes count from the failure and are absolute: a
# lookup does not renew them.
FAILURE_TTL_S = 30 * 60
FAILURE_CACHE_MAX = 8


class BundleNotFoundError(Exception):
    """Blob holds no joblib bundle at the path the row's version names."""


class _CachedFailureError(Exception):
    """A load of this key failed within the last FAILURE_TTL_S: not tried again."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass
class _LoadSlot:
    """The lock that serializes loads of one key, and who is using it."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    holders: int = 0


# Module state. The sidecar is one long-lived process serving each request on its
# own thread, so every collection here has a bound:
#   _bundle_cache  at most BUNDLE_CACHE_MAX bundles, least recently used evicted
#                  on insert; a hit moves its key to the end.
#   _failures      at most FAILURE_CACHE_MAX entries, the oldest evicted on insert;
#                  an entry found expired is dropped when its key is looked up.
#   _load_slots    one entry per key being loaded right now, removed when its last
#                  user leaves (also on an exception).
# `_bundle_lock` guards reads and writes of all three and is never held across a
# Blob call or an unpickle. A load holds only its own key's `_LoadSlot.lock`, so a
# slow version never holds up a cache hit or the load of another version.
_bundle_cache: OrderedDict[tuple[str, str], dict] = OrderedDict()
_failures: OrderedDict[tuple[str, str], tuple[str, float]] = OrderedDict()
_load_slots: dict[tuple[str, str], _LoadSlot] = {}
_bundle_lock = threading.Lock()


def _list_blob(prefix: str, token: str) -> list[dict]:
    """Call the Vercel Blob list API to resolve a private blob path."""
    url = f"https://blob.vercel-storage.com/?{urllib.parse.urlencode({'prefix': prefix, 'limit': 100})}"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=10) as resp:  # trusted URL (Vercel Blob)
        return json.loads(resp.read())["blobs"]


def _fetch_blob(url: str, token: str) -> bytes:
    # Vercel private Blob URLs (the `.private.blob.vercel-storage.com`
    # subdomain returned by `_list_blob()`) require the same bearer token
    # used to list — without it the GET returns 403. Earlier revisions
    # omitted the header and relied on the URL being public; that produced
    # the recurring `HTTPError 403` on cold start each time the in-process
    # bundle cache was empty.
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=30) as resp:  # trusted URL (Vercel Blob)
        return resp.read()


def _download_bundle(alert_type: str, version: str) -> dict:
    """Download and joblib.load() the bundle of `version`, with its explainer.

    Raises BundleNotFoundError when Blob holds no file at the exact path.
    """
    token = os.environ["BLOB_READ_WRITE_TOKEN"]
    # The uploader (scripts/upload_takeit_bundles.mjs) puts the joblib at this
    # path next to the JSON bundle, under the same version string. The list call
    # matches by prefix, so only an exact pathname is the bundle: the prefix of
    # `..._v1.joblib` also lists `..._v1.joblib.bak`.
    joblib_path = f"takeit/{alert_type}_joblib_{version}.joblib"
    joblib_entry = next(
        (b for b in _list_blob(joblib_path, token) if b["pathname"] == joblib_path),
        None,
    )
    if joblib_entry is None:
        raise BundleNotFoundError(f"no bundle at {joblib_path}")
    import joblib

    bundle = joblib.load(io.BytesIO(_fetch_blob(joblib_entry["url"], token)))
    # Build the SHAP TreeExplainer once at bundle load. Reconstructing
    # it per request walked every tree path in the XGBoost ensemble
    # — measurably heavy CPU + transient memory work that compounded
    # at 500 rows/batch and produced the Railway 502s observed on
    # /takeit/explain. We import shap lazily so the bundle loader
    # still works when ML deps are missing (the dep check happens
    # earlier in `is_enabled()`).
    import shap

    bundle["explainer"] = shap.TreeExplainer(bundle["model"])
    return bundle


def _lookup(key: tuple[str, str]) -> dict | None:
    """The cached bundle of `key`, marked most recently used, or None.

    Raises _CachedFailureError while a failed load of `key` is still remembered.
    Call with `_bundle_lock` held.
    """
    bundle = _bundle_cache.get(key)
    if bundle is not None:
        _bundle_cache.move_to_end(key)
        return bundle
    failure = _failures.get(key)
    if failure is not None:
        reason, expires = failure
        if time.monotonic() < expires:
            raise _CachedFailureError(reason)
        del _failures[key]
    return None


def _remember_bundle(key: tuple[str, str], bundle: dict) -> None:
    # `key` is not in the cache: `_load_bundle` looked under its slot lock, so
    # the insert lands at the end, the most recently used position.
    with _bundle_lock:
        _bundle_cache[key] = bundle
        while len(_bundle_cache) > BUNDLE_CACHE_MAX:
            _bundle_cache.popitem(last=False)


def _remember_failure(key: tuple[str, str], reason: str) -> None:
    # Every entry lives FAILURE_TTL_S, so the oldest insert is also the first to
    # expire: evicting it when over the cap drops an expired entry before a live
    # one. `_lookup` drops one it finds expired.
    with _bundle_lock:
        _failures[key] = (reason, time.monotonic() + FAILURE_TTL_S)
        while len(_failures) > FAILURE_CACHE_MAX:
            _failures.popitem(last=False)


def _load_bundle(alert_type: str, version: str) -> dict:
    """The bundle of `version` for `alert_type`: from the cache, else downloaded.

    Raises BundleNotFoundError when Blob has no such file, or any other exception
    the download or unpickle raised. Either failure is remembered for
    FAILURE_TTL_S, and a call within that time raises _CachedFailureError without
    a Blob call. Loads of one key are serialized, so a second caller waits for
    the first and takes its result (a bundle, or its failure) instead of
    downloading again.
    """
    key = (alert_type, version)
    with _bundle_lock:
        bundle = _lookup(key)
        if bundle is not None:
            return bundle
        slot = _load_slots.setdefault(key, _LoadSlot())
        slot.holders += 1
    try:
        with slot.lock:
            with _bundle_lock:
                # Another caller may have loaded it, or failed, while we waited.
                bundle = _lookup(key)
            if bundle is not None:
                return bundle
            try:
                bundle = _download_bundle(alert_type, version)
            except BundleNotFoundError:
                _remember_failure(key, UNKNOWN_VERSION)
                raise
            except Exception:
                _remember_failure(key, LOAD_FAILED)
                raise
            _remember_bundle(key, bundle)
            return bundle
    finally:
        with _bundle_lock:
            slot.holders -= 1
            if slot.holders == 0:
                del _load_slots[key]


def _load_or_reason(alert_type: str, version: str) -> tuple[dict | None, str | None]:
    """(bundle, None) when `version` loads, else (None, the reason it did not).

    A failure is reported where it first happens and never again while it is
    remembered: a missing bundle once at WARNING (the cron reports it as an
    error), any other load failure once through `logger.exception`, which is
    the Sentry event.
    """
    try:
        return _load_bundle(alert_type, version), None
    except _CachedFailureError as known:
        return None, known.reason
    except BundleNotFoundError:
        logger.warning("takeit bundle not found: %s@%s", alert_type, version)
        return None, UNKNOWN_VERSION
    except Exception:
        logger.exception("takeit bundle load failed: %s@%s", alert_type, version)
        return None, LOAD_FAILED


def _explain_group(bundle: dict, rows: list[dict]) -> list[dict]:
    """Compute SHAP top-K per row with one bundle. JSON-serializable payload."""
    import numpy as np
    import pandas as pd

    feature_cols: list[str] = bundle["feature_cols"]
    explainer = bundle["explainer"]

    # Build the feature matrix in bundle column order.
    matrix = []
    for r in rows:
        feats = r["features"]
        matrix.append([feats.get(c, np.nan) for c in feature_cols])
    features_df = pd.DataFrame(matrix, columns=feature_cols).astype(float)

    shap_values = np.asarray(explainer.shap_values(features_df))

    out = []
    for i, r in enumerate(rows):
        contribs = shap_values[i]
        order_pos = np.argsort(contribs)[::-1][:TOP_K]
        order_neg = np.argsort(contribs)[:TOP_K]
        feature_values = features_df.iloc[i].to_numpy()
        pos = [
            {
                "name": feature_cols[j],
                "shap_value": float(contribs[j]),
                "feature_value": _json_safe(feature_values[j]),
            }
            for j in order_pos
            if contribs[j] > 0
        ]
        neg = [
            {
                "name": feature_cols[j],
                "shap_value": float(contribs[j]),
                "feature_value": _json_safe(feature_values[j]),
            }
            for j in order_neg
            if contribs[j] < 0
        ]
        out.append(
            {"alert_id": r["alert_id"], "top_positive": pos, "top_negative": neg}
        )
    return out


def _explain_rows(alert_type: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """Explain each row with the bundle of the version it names.

    Returns (results, unexplained), both JSON-serializable. Rows are grouped by
    version, and each group is loaded and explained before the next is loaded. A
    group whose bundle cannot be loaded does not fail the others: its rows go to
    `unexplained` with the reason. An exception while explaining a loaded group
    is not caught here and fails the whole request.
    """
    by_version: dict[str, list[dict]] = {}
    for row in rows:
        by_version.setdefault(row["version"], []).append(row)

    results: list[dict] = []
    unexplained: list[dict] = []
    for version, group in by_version.items():
        bundle, reason = _load_or_reason(alert_type, version)
        if bundle is None:
            unexplained.extend(
                {"alert_id": r["alert_id"], "version": version, "reason": reason}
                for r in group
            )
        else:
            results.extend(_explain_group(bundle, group))
    return results, unexplained


def _json_safe(v):
    if v is None:
        return None
    if isinstance(v, float) and not math.isfinite(v):
        return None
    return v


def is_enabled() -> bool:
    """True iff the takeit server is enabled AND all required ML deps are
    importable. Not cached: every call checks the flag, imports the deps (cheap
    once loaded) and reads the shared secret.
    """
    if os.environ.get("TAKEIT_SERVER_ENABLED", "0") != "1":
        return False
    try:
        import joblib  # noqa: F401
        import numpy  # noqa: F401
        import pandas  # noqa: F401
        import shap  # noqa: F401
        import xgboost  # noqa: F401
    except ImportError as e:
        logger.warning(
            "takeit_server: missing dep %s; install xgboost/shap/joblib in sidecar venv",
            e.name,
        )
        return False
    if not shared_secret():
        logger.warning("takeit_server: TAKEIT_SIDECAR_SHARED_SECRET not set")
        return False
    return True


def handle_health_payload() -> dict:
    """GET /takeit/health body. Always returns 200-shaped JSON; the handler
    in health.py wraps this with HTTP status + headers. `bundles_loaded` lists
    each cached bundle as `alert_type@version`, sorted."""
    with _bundle_lock:
        loaded = sorted(
            f"{alert_type}@{version}" for alert_type, version in _bundle_cache
        )
    return {"status": "ok", "enabled": is_enabled(), "bundles_loaded": loaded}


def _is_feature_value(value: object) -> bool:
    """True for None (a feature the alert lacks) or a finite number.

    JSON `true` and `false` arrive as Python bools, which are ints, so they are
    refused by name. NaN and Infinity are refused too: Python's JSON parser lets
    them through, as it does an integer with 400 digits, which no float holds
    (`math.isfinite` raises OverflowError on it).
    """
    if value is None:
        return True
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _row_problem(row: object) -> str | None:
    """Why one request row cannot be explained, or None when it can.

    Every per-row check lives here, so a new required field is one more `if`.
    A row `_explain_rows` cannot read is the caller's mistake: it must answer
    400, not fail in there as a 500 and an event.
    """
    if not isinstance(row, dict):
        return "must be a JSON object"
    if row.get("alert_id") is None:
        return "needs an alert_id"
    features = row.get("features")
    if not isinstance(features, dict):
        return "needs a features object"
    if not all(_is_feature_value(v) for v in features.values()):
        return "needs numbers or null as feature values"
    version = row.get("version")
    if not isinstance(version, str):
        return "needs a version"
    if _VERSION_RE.fullmatch(version) is None:
        return "has an invalid version"
    return None


def handle_explain_payload(body_bytes: bytes, auth_header: str) -> tuple[int, dict]:
    """Parse + dispatch a POST /takeit/explain body. Returns (http_status, body).

    The HealthHandler caller is responsible for writing the response headers
    + body; we just emit the status code and the JSON payload.
    """
    secret = shared_secret()
    if not secret:
        return 503, {"error": "TAKEIT_SIDECAR_SHARED_SECRET not configured"}
    if not bearer_ok(auth_header, secret):
        return 401, {"error": "unauthorized"}

    try:
        payload = json.loads(body_bytes)
    except (ValueError, RecursionError):
        # A body nested past the parser's limit raises RecursionError, which is
        # not a ValueError. Both are the caller's input, not a fault of ours.
        return 400, {"error": "body must be valid JSON"}
    if not isinstance(payload, dict):
        return 400, {"error": "body must be a JSON object"}

    alert_type = payload.get("alert_type")
    if alert_type not in ("lottery", "silentboom"):
        return 400, {"error": "alert_type must be lottery|silentboom"}
    rows = payload.get("rows") or []
    if not isinstance(rows, list):
        return 400, {"error": "rows must be a list"}
    if not rows:
        return 200, {"results": [], "unexplained": []}
    for index, row in enumerate(rows):
        problem = _row_problem(row)
        if problem is not None:
            return 400, {"error": f"rows[{index}] {problem}"}

    # The failures below are logged with their traceback and filed once (the
    # ERROR record is the event). The caller gets fixed text, not the
    # exception's own.
    try:
        results, unexplained = _explain_rows(alert_type, rows)
    except RuntimeError:
        logger.exception("takeit explain failed: bundle/model error")
        return 503, {"error": "bundle unavailable"}
    except Exception:
        logger.exception("takeit explain failed: unexpected")
        return 500, {"error": "explain failed"}
    return 200, {"results": results, "unexplained": unexplained}
