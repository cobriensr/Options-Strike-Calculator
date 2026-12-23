"""Take-It model bundles: the Blob download, the in-memory cache, the failure memory.

Split out of takeit_server.py, which keeps request validation, grouping by
version, SHAP explaining and the handlers. Spec:
docs/superpowers/specs/2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md

`load_bundle(alert_type, version)` returns the bundle of one version, from the
cache or built from its classifier JSON, downloaded from private Vercel Blob
(`takeit/{alert_type}_classifier_{version}.json`, the file Vercel scores from):
`{"model": xgboost.Booster, "feature_cols": list[str], "explainer":
shap.TreeExplainer}`. It never uses the manifest to choose a row's model and
never substitutes another version. `current_versions()` reads the manifest, and
only so the sidecar can load the live models at boot (takeit_server.py,
`warm_current_versions`).
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.parse
import urllib.request
from collections import OrderedDict
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)

# The two reasons a row can come back in `unexplained`. The cron's Zod schema
# accepts exactly these (api/cron/takeit-fill-shap.ts, `unexplainedSchema`).
UNKNOWN_VERSION = "unknown_version"
LOAD_FAILED = "load_failed"

# Two alert types, two versions each while a retrain is rolling out.
BUNDLE_CACHE_MAX = 4
# The `xgb_json_schema` values of the classifier JSON this module reads. Two
# other files list the same values, so that every reader refuses the same files:
# `SUPPORTED_XGB_JSON_SCHEMA` in ml/src/takeit/export_model.py (the writer) and
# `SUPPORTED_XGB_JSON_SCHEMAS` in api/_lib/takeit-score.ts (Vercel's scorer).
# api/__tests__/takeit-model-sync.test.ts fails when the three lists differ.
SUPPORTED_XGB_JSON_SCHEMAS: frozenset[str] = frozenset({"2.1"})

# The manifest the uploader (scripts/upload_takeit_bundles.mjs) writes and the
# rollback script (scripts/takeit-rollback.mjs) edits: `{"lottery": <path>,
# "silentboom": <path>}`, each path that alert type's classifier JSON, which Vercel
# reads to pick what it scores with. The sidecar reads it only at boot, to warm
# those versions (`current_versions`); a row's model never comes from it.
MANIFEST_PATH = "takeit/latest.json"
# The alert types, the one list: the request check in takeit_server.py and the
# manifest checks below read it.
ALERT_TYPES = ("lottery", "silentboom")
# A model version: 1 to 64 characters from A-Za-z0-9._-, the pattern the cron
# checks before it sends one (`VERSION_PATTERN` in api/cron/takeit-fill-shap.ts).
# takeit_server.py checks a request's version with it, and the manifest check
# below builds on it. Match it with `fullmatch` (`$` would also accept a trailing
# "\n").
VERSION_PATTERN = r"[A-Za-z0-9._-]{1,64}"
# A manifest value: the path of one alert type's classifier JSON.
_MANIFEST_VALUE_RE = re.compile(
    rf"takeit/({'|'.join(map(re.escape, ALERT_TYPES))})_classifier_"
    rf"({VERSION_PATTERN})\.json"
)

# A failed load (Blob unreachable, a file that could not be loaded or parsed, or
# that fails its checks) is remembered this long, so it costs one download and
# one Sentry event per 30 minutes, not one per cron tick (every 2 minutes). The
# 30 minutes count from the failure and are absolute: a lookup does not renew
# them. A missing file (BundleNotFoundError) is not remembered: every request
# asks Blob again, so a file uploaded after the cron sent its version is used by
# the next request.
FAILURE_TTL_S = 30 * 60
FAILURE_CACHE_MAX = 8


class BundleNotFoundError(Exception):
    """Blob holds no file at the exact path asked for: the classifier JSON a row's
    version names, or the manifest."""


class CachedFailureError(Exception):
    """A load of this key failed within the last FAILURE_TTL_S: not tried again.

    The reason is always `LOAD_FAILED`: only failures other than a missing file
    are remembered.
    """


@dataclass
class _LoadSlot:
    """The lock that serializes loads of one key, and who is using it."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    holders: int = 0


# Module state. The sidecar is one long-lived process serving each request on its
# own thread, so every collection here has a bound:
#   _bundle_cache  at most BUNDLE_CACHE_MAX bundles, least recently used evicted
#                  on insert; a hit moves its key to the end.
#   _failures      key -> expiry time, at most FAILURE_CACHE_MAX entries, the oldest
#                  evicted on insert; an entry found expired is dropped when its
#                  key is looked up.
#   _load_slots    one entry per key being loaded right now, removed when its last
#                  user leaves (also on an exception).
# `_bundle_lock` guards reads and writes of all three and is never held across a
# Blob call or a model load. A load holds only its own key's `_LoadSlot.lock`, so a
# slow version never holds up a cache hit or the load of another version.
_bundle_cache: OrderedDict[tuple[str, str], dict] = OrderedDict()
_failures: OrderedDict[tuple[str, str], float] = OrderedDict()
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


def _read_blob(path: str, token: str) -> bytes:
    """The body of the blob at exactly `path`; BundleNotFoundError when Blob has none.

    The list call matches by prefix, so only an exact pathname is the file: the
    prefix of `..._v1.json` also lists `..._v1.json.bak`.
    """
    # `.get`: an entry with no pathname cannot be the file and is skipped; it
    # must not fail the lookup of a match listed after it.
    entry = next(
        (b for b in _list_blob(path, token) if b.get("pathname") == path),
        None,
    )
    if entry is None:
        raise BundleNotFoundError(f"no blob at {path}")
    return _fetch_blob(entry["url"], token)


def _check_document(doc: object, alert_type: str, version: str, path: str) -> None:
    """Raise ValueError, naming `path` and the rule, unless `doc` is the classifier
    JSON of `alert_type` at `version` and holds what the sidecar reads.

    The rules, in order: a dict; `version` and `alert_type` are the ones asked
    for; `xgb_json_schema` is in SUPPORTED_XGB_JSON_SCHEMAS; `feature_cols` is a
    non-empty list of str; `xgb_model` is a dict. A file that fails any of them
    would be cached as good and then fail `_explain_group` on every request, or
    explain another version's model, so it is refused here, before it is cached:
    the load fails like one XGBoost cannot load.
    """
    if not isinstance(doc, dict):
        raise ValueError(f"{path}: the document is not a JSON object")
    if doc.get("version") != version:
        raise ValueError(f"{path}: version is not {version!r}")
    if doc.get("alert_type") != alert_type:
        raise ValueError(f"{path}: alert_type is not {alert_type!r}")
    schema = doc.get("xgb_json_schema")
    # `isinstance`: a list or dict as the schema is unhashable, so `in` would
    # raise TypeError instead of failing the rule.
    if not (isinstance(schema, str) and schema in SUPPORTED_XGB_JSON_SCHEMAS):
        raise ValueError(
            f"{path}: xgb_json_schema is not one of {sorted(SUPPORTED_XGB_JSON_SCHEMAS)}"
        )
    feature_cols = doc.get("feature_cols")
    if not (
        isinstance(feature_cols, list)
        and feature_cols
        and all(isinstance(c, str) for c in feature_cols)
    ):
        raise ValueError(f"{path}: feature_cols is not a non-empty list of str")
    if not isinstance(doc.get("xgb_model"), dict):
        raise ValueError(f"{path}: xgb_model is not a JSON object")


def _download_bundle(alert_type: str, version: str) -> dict:
    """Download the classifier JSON of `version` and build its bundle: the
    Booster loaded from its `xgb_model`, `feature_cols`, and the SHAP explainer.

    Raises BundleNotFoundError when Blob holds no file at the exact path, and
    ValueError when the file is not JSON, fails `_check_document`, cannot be
    loaded by XGBoost, or loads with feature names other than its `feature_cols`.
    """
    token = os.environ["BLOB_READ_WRITE_TOKEN"]
    # The uploader (scripts/upload_takeit_bundles.mjs) puts the classifier JSON
    # at this path, the file Vercel scores from (api/_lib/takeit-bundle-loader.ts).
    path = f"takeit/{alert_type}_classifier_{version}.json"
    doc = json.loads(_read_blob(path, token))
    _check_document(doc, alert_type, version, path)
    # The ML deps are imported lazily so the bundle loader still works when they
    # are missing (the dep check happens earlier in `is_enabled()`).
    import xgboost as xgb

    booster = xgb.Booster()
    booster.load_model(bytearray(json.dumps(doc["xgb_model"]).encode("utf-8")))
    # shap calls XGBoost without validating feature names, so a `feature_cols`
    # in another order than the model's would explain the wrong features without
    # an error. The export trains on a named DataFrame, so a real file carries
    # its names; one without them fails here too.
    if booster.feature_names != doc["feature_cols"]:
        raise ValueError(
            f"{path}: the model's feature names are not feature_cols, in the same order"
        )
    # Build the SHAP TreeExplainer once at bundle load. Reconstructing
    # it per request walked every tree path in the XGBoost ensemble
    # — measurably heavy CPU + transient memory work that compounded
    # at 500 rows/batch and produced the Railway 502s observed on
    # /takeit/explain.
    import shap

    # The bundle keeps neither `doc` nor the bytes it came in (the cache holds up
    # to 4 bundles and the JSON is several MB).
    return {
        "model": booster,
        "feature_cols": list(doc["feature_cols"]),
        "explainer": shap.TreeExplainer(booster),
    }


def current_versions() -> dict[str, str]:
    """The version of each alert type that the manifest at `MANIFEST_PATH` names,
    e.g. `{"lottery": "v1", "silentboom": "v2"}`.

    Raises BundleNotFoundError when Blob has no manifest, and ValueError when the
    body is not JSON or the manifest is not what the uploader writes: a JSON
    object holding `lottery`, `silentboom` or both, each value the path
    `takeit/{alert_type}_classifier_{version}.json` of that alert type. One bad
    value refuses the whole manifest. Other keys are ignored (the rollback script
    adds `rolled_back_at`). Not cached and not remembered: it is read once, at boot.
    """
    manifest = json.loads(
        _read_blob(MANIFEST_PATH, os.environ["BLOB_READ_WRITE_TOKEN"])
    )
    if not isinstance(manifest, dict):
        raise ValueError(f"{MANIFEST_PATH}: the manifest is not a JSON object")
    named = [alert_type for alert_type in ALERT_TYPES if alert_type in manifest]
    if not named:
        raise ValueError(
            f"{MANIFEST_PATH}: the manifest names neither {' nor '.join(ALERT_TYPES)}"
        )
    versions: dict[str, str] = {}
    for alert_type in named:
        path = manifest[alert_type]
        match = _MANIFEST_VALUE_RE.fullmatch(path) if isinstance(path, str) else None
        if match is None or match.group(1) != alert_type:
            raise ValueError(
                f"{MANIFEST_PATH}: {alert_type} is not "
                f"takeit/{alert_type}_classifier_<version>.json"
            )
        versions[alert_type] = match.group(2)
    return versions


def _lookup(key: tuple[str, str]) -> dict | None:
    """The cached bundle of `key`, marked most recently used, or None.

    Raises CachedFailureError while a failed load of `key` is still remembered.
    Call with `_bundle_lock` held.
    """
    bundle = _bundle_cache.get(key)
    if bundle is not None:
        _bundle_cache.move_to_end(key)
        return bundle
    expires = _failures.get(key)
    if expires is not None:
        if time.monotonic() < expires:
            raise CachedFailureError(key)
        del _failures[key]
    return None


def _trim(entries: OrderedDict, cap: int) -> list[tuple[str, str]]:
    """Drop entries from the front until `cap` remain; the keys dropped, in order.

    Call with `_bundle_lock` held, and log the keys after releasing it.
    """
    dropped = []
    while len(entries) > cap:
        key, _ = entries.popitem(last=False)
        dropped.append(key)
    return dropped


def _remember_bundle(key: tuple[str, str], bundle: dict) -> None:
    # `key` is not in the cache: `load_bundle` looked under its slot lock, so
    # the insert lands at the end, the most recently used position.
    with _bundle_lock:
        _bundle_cache[key] = bundle
        evicted = _trim(_bundle_cache, BUNDLE_CACHE_MAX)
    # A WARNING, not an error: no Sentry event. It is the only sign that a
    # fifth version is in use and the cache is churning.
    for alert_type, version in evicted:
        logger.warning("takeit bundle evicted: %s@%s", alert_type, version)


def _remember_failure(key: tuple[str, str]) -> None:
    # Every entry lives FAILURE_TTL_S, so the oldest insert is also the first to
    # expire: evicting it when over the cap drops an expired entry before a live
    # one. `_lookup` drops one it finds expired.
    with _bundle_lock:
        _failures[key] = time.monotonic() + FAILURE_TTL_S
        forgotten = _trim(_failures, FAILURE_CACHE_MAX)
    for alert_type, version in forgotten:
        logger.warning("takeit load failure forgotten: %s@%s", alert_type, version)


def load_bundle(alert_type: str, version: str) -> dict:
    """The bundle of `version` for `alert_type`: from the cache, else built from
    its classifier JSON downloaded from Blob (see `_download_bundle`).

    Raises BundleNotFoundError when Blob has no such file: not remembered, so the
    next call asks Blob again. Any other exception the download, the parse, the
    checks or the model load raised is remembered for FAILURE_TTL_S, and a call
    within that time raises CachedFailureError without a Blob call. Loads of one
    key are serialized, so a second caller waits for the first and takes its
    result (a bundle, or a remembered failure) instead of downloading again;
    after a missing file it asks Blob itself.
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
                raise  # not remembered: see FAILURE_TTL_S
            except Exception:
                _remember_failure(key)
                raise
            _remember_bundle(key, bundle)
            return bundle
    finally:
        with _bundle_lock:
            slot.holders -= 1
            if slot.holders == 0:
                del _load_slots[key]


def loaded_bundle_names() -> list[str]:
    """The cached bundles as `alert_type@version`, sorted."""
    with _bundle_lock:
        return sorted(
            f"{alert_type}@{version}" for alert_type, version in _bundle_cache
        )
