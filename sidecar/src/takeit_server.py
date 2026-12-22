"""Take-It SHAP explainer — handler functions co-resident with the sidecar.

Spec: docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md
Version contract: docs/superpowers/specs/2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md

Phase 3d: the Vercel cron api/cron/takeit-fill-shap.ts POSTs batches of
feature rows here. Each row names the model version that scored it, and we run
shap.TreeExplainer against the model of that version, loaded from its
classifier JSON (the file Vercel scores from, downloaded from Vercel Blob the
first time a request names it, then kept in memory: see takeit_bundles.py) and
return the top-K positive + top-K negative contributors per row. The sidecar
never explains a row with a version other than the one it was sent: it never
uses the manifest to choose a row's model and has no "latest" to fall back to.
At boot `warm_current_versions` loads the versions the manifest names and
explains one empty row with each, so a model that will not load is reported when
the image deploys, not when the cron first asks for it.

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
           "load_failed" (the model file could not be used: Blob unreachable,
           or the file could not be loaded or parsed, or fails its checks).
           The cron's response schema accepts exactly those two: it must change
           before the sidecar sends any other reason.
    → 400: a body that is not a JSON object, or a row without an alert_id, a
           features object of numbers and nulls, and a well-formed version
    → 401: bad/missing bearer
    → 500: unexpected failure ({"error": "explain failed"})
    → 503: model/explainer failure ({"error": "bundle unavailable"})
"""

from __future__ import annotations

import json
import logging
import math
import os
import re

import takeit_bundles
from auth import bearer_ok, shared_secret
from logger_setup import log

# Failures go through `logger` (the module's own logger), which Sentry captures.
# Its level is the root's, so an INFO line on it would be dropped: the one success
# line of the warm-up goes through `log`, the `sidecar` logger, which keeps INFO
# and writes to the production logs.
logger = logging.getLogger(__name__)

TOP_K = 3

# The only versions the sidecar will load: the pattern the cron checks before it
# sends one. Matched with `fullmatch` (`$` would also accept a trailing "\n").
# takeit_bundles._MANIFEST_VALUE_RE holds the same class: keep the two equal.
_VERSION_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")


def _load_or_reason(alert_type: str, version: str) -> tuple[dict | None, str | None]:
    """(bundle, None) when `version` loads, else (None, the reason it did not).

    A missing bundle is logged at WARNING on every request that names it (the
    cron reports it as an error) and is not remembered: the next request asks
    Blob again. Any other load failure is reported where it first happens and
    never again while it is remembered: once through `logger.exception`, which
    is the Sentry event.
    """
    try:
        return takeit_bundles.load_bundle(alert_type, version), None
    except takeit_bundles.CachedFailureError:
        return None, takeit_bundles.LOAD_FAILED
    except takeit_bundles.BundleNotFoundError:
        logger.warning("takeit bundle not found: %s@%s", alert_type, version)
        return None, takeit_bundles.UNKNOWN_VERSION
    except Exception:
        logger.exception("takeit bundle load failed: %s@%s", alert_type, version)
        return None, takeit_bundles.LOAD_FAILED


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
        import numpy  # noqa: F401
        import pandas  # noqa: F401
        import shap  # noqa: F401
        import xgboost  # noqa: F401
    except ImportError as e:
        logger.warning(
            "takeit_server: missing dep %s; install xgboost/shap in the sidecar venv",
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
    return {
        "status": "ok",
        "enabled": is_enabled(),
        "bundles_loaded": takeit_bundles.loaded_bundle_names(),
    }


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
    if alert_type not in takeit_bundles.ALERT_TYPES:
        return 400, {
            "error": f"alert_type must be {'|'.join(takeit_bundles.ALERT_TYPES)}"
        }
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


def warm_current_versions() -> None:
    """Load the model of each version the manifest names and explain one empty
    row with it, so a file that will not load is reported when the image deploys,
    not when the cron first sends a row. Never raises.

    Run on a daemon thread from `main.main`. It does nothing, and makes no Blob
    call, while the server is disabled. A version that does not load is reported
    once by `_load_or_reason` (and remembered, so the cron's first request for it
    files no second event), and a model that loads but cannot explain is reported
    here; either way the next alert type is still warmed. An unreadable manifest,
    or an `is_enabled` check that raises, is one event (each with its own message)
    and nothing is warmed. The explain step is `_explain_group` itself: it is where
    a model that loads but cannot score fails. Each version that works logs one
    INFO line on the `sidecar` logger.
    """
    try:
        # `is_enabled` catches only ImportError, so a binary that will not load (a
        # ValueError out of numpy, say) would end the thread with a traceback.
        enabled = is_enabled()
    except Exception:
        logger.exception("takeit warm-up: is_enabled check failed")
        return
    if not enabled:
        return
    try:
        versions = takeit_bundles.current_versions()
    except Exception:
        logger.exception("takeit warm-up: manifest unreadable")
        return
    for alert_type, version in sorted(versions.items()):
        bundle, _reason = _load_or_reason(alert_type, version)
        if bundle is None:
            continue  # reported by `_load_or_reason`
        try:
            _explain_group(bundle, [{"alert_id": "warm-up", "features": {}}])
        except Exception:
            logger.exception(
                "takeit warm-up explain failed: %s@%s", alert_type, version
            )
            continue
        log.info("takeit bundle warmed: %s@%s", alert_type, version)
