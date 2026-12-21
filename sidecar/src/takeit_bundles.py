"""Take-It model bundles: the Blob download, the in-memory cache, the failure memory.

Split out of takeit_server.py, which keeps request validation, grouping by
version, SHAP explaining and the handlers. Spec:
docs/superpowers/specs/2026-12-20-sidecar-shap-version-and-sentry-dedupe-design.md

`load_bundle(alert_type, version)` returns the joblib bundle of one version,
with its SHAP TreeExplainer attached, from the cache or downloaded from private
Vercel Blob (`takeit/{alert_type}_joblib_{version}.joblib`). It reads no
manifest and never substitutes another version.
"""

from __future__ import annotations

import io
import json
import logging
import os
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
# A failed load (Blob unreachable, a file that will not unpickle or is not a
# bundle) is remembered this long, so it costs one download and one Sentry event
# per 30 minutes, not one per cron tick (every 2 minutes). The 30 minutes count
# from the failure and are absolute: a lookup does not renew them. A missing
# file (BundleNotFoundError) is not remembered: every request asks Blob again,
# so a file uploaded after the cron sent its version is used by the next request.
FAILURE_TTL_S = 30 * 60
FAILURE_CACHE_MAX = 8


class BundleNotFoundError(Exception):
    """Blob holds no joblib bundle at the path the row's version names."""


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
# Blob call or an unpickle. A load holds only its own key's `_LoadSlot.lock`, so a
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


def _check_bundle(bundle: object, path: str) -> None:
    """Raise ValueError unless `bundle` is what the explainer reads.

    That is a dict with a `model` and a non-empty list of str `feature_cols`.
    A file that unpickles into anything else would be cached as good and then
    fail `_explain_group` on every request, so it is refused here, before it is
    cached: the load fails like one that will not unpickle.
    """
    if not isinstance(bundle, dict):
        raise ValueError(f"{path}: the joblib is not a dict")
    if bundle.get("model") is None:
        raise ValueError(f"{path}: the bundle has no model")
    feature_cols = bundle.get("feature_cols")
    if not (
        isinstance(feature_cols, list)
        and feature_cols
        and all(isinstance(c, str) for c in feature_cols)
    ):
        raise ValueError(f"{path}: feature_cols is not a non-empty list of str")


def _download_bundle(alert_type: str, version: str) -> dict:
    """Download and joblib.load() the bundle of `version`, with its explainer.

    Raises BundleNotFoundError when Blob holds no file at the exact path, and
    ValueError when the file is not a bundle (see `_check_bundle`).
    """
    token = os.environ["BLOB_READ_WRITE_TOKEN"]
    # The uploader (scripts/upload_takeit_bundles.mjs) puts the joblib at this
    # path next to the JSON bundle, under the same version string. The list call
    # matches by prefix, so only an exact pathname is the bundle: the prefix of
    # `..._v1.joblib` also lists `..._v1.joblib.bak`.
    joblib_path = f"takeit/{alert_type}_joblib_{version}.joblib"
    # `.get`: an entry with no pathname cannot be the bundle and is skipped; it
    # must not fail the lookup of a match listed after it.
    joblib_entry = next(
        (b for b in _list_blob(joblib_path, token) if b.get("pathname") == joblib_path),
        None,
    )
    if joblib_entry is None:
        raise BundleNotFoundError(f"no bundle at {joblib_path}")
    import joblib

    bundle = joblib.load(io.BytesIO(_fetch_blob(joblib_entry["url"], token)))
    _check_bundle(bundle, joblib_path)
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
    """The bundle of `version` for `alert_type`: from the cache, else downloaded.

    Raises BundleNotFoundError when Blob has no such file: not remembered, so the
    next call asks Blob again. Any other exception the download or unpickle
    raised is remembered for FAILURE_TTL_S, and a call within that time raises
    CachedFailureError without a Blob call. Loads of one key are serialized, so a
    second caller waits for the first and takes its result (a bundle, or a
    remembered failure) instead of downloading again; after a missing file it
    asks Blob itself.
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
