"""Fakes shared by the Take-It tests (test_takeit_bundles.py, test_takeit_server.py).

`Blobs` stands in for Vercel Blob and, through its `.xgboost` and `.shap`, for
the ML deps, `Call` runs a function on a thread, `Clock` replaces the `time`
module as `takeit_bundles` sees it. The `blob_store` and `blobs` fixtures that
install `Blobs` are in conftest.py.
"""

from __future__ import annotations

import json
import threading
import types
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from unittest.mock import MagicMock

import numpy as np


class FakeBooster:
    """`xgboost.Booster` as `takeit_bundles` uses it: `load_model` and `feature_names`.

    The fake model is the `xgb_model` of a document, shaped
    `{"fake_model": <the document's path>, "feature_names": [...]}`. Loading it
    keeps the bytes it was given in `loaded_from`, and takes `source` (what the
    fake explainer finds its contributions by) and `feature_names` from it.
    """

    def __init__(self, unloadable: set[str]) -> None:
        self._unloadable = unloadable
        self.loaded_from: bytearray | None = None
        self.source: str | None = None
        self.feature_names: list[str] | None = None

    def load_model(self, buf: bytearray) -> None:
        # The real `Booster.load_model` takes a path or a bytearray; anything
        # else is a TypeError, not a model.
        if not isinstance(buf, bytearray):
            raise TypeError(f"expected a bytearray, got {type(buf).__name__}")
        self.loaded_from = buf
        parsed = json.loads(buf)
        if parsed["fake_model"] in self._unloadable:
            raise ValueError(f"cannot load {parsed['fake_model']}")
        self.source = parsed["fake_model"]
        self.feature_names = parsed.get("feature_names")


class Blobs:
    """Vercel Blob and the ML deps, as `takeit_bundles` reaches them.

    `_list_blob` and `_fetch_blob` are patched where `takeit_bundles` defines
    them (the `blob_store` fixture); `xgboost` and `shap` go into `sys.modules`
    (the `blobs` fixture). A classifier file is a JSON document whose model is
    its own pathname, so each explanation can be traced to the file it came
    from. `add` registers a valid document and the SHAP contributions (for
    features f1, f2) its model produces; `put` serves any bytes at a path.
    """

    FEATURES = ("f1", "f2")

    def __init__(self) -> None:
        self.contributions: dict[str, tuple[float, float]] = {}
        # Paths whose fake `Booster.load_model` raises ValueError.
        self.unloadable: set[str] = set()
        self.explain_errors: dict[str, Exception] = {}
        # Served as `json.dumps(value).encode()` for a path, in place of the
        # default document `add` registered.
        self.replaced: dict[str, Any] = {}
        self._documents: dict[str, dict[str, Any]] = {}
        self._raw: dict[str, bytes] = {}
        # Entries the list call returns ahead of the matching ones, as Blob
        # might send a malformed one.
        self.stray_entries: list[dict] = []
        self.holds: dict[str, tuple[threading.Event, threading.Event]] = {}
        self.list_calls: list[str] = []
        self.fetch_calls: list[str] = []
        self.shap = MagicMock(name="shap")
        self.shap.TreeExplainer.side_effect = self._explainer
        self.xgboost = types.SimpleNamespace(Booster=self._booster)

    @staticmethod
    def path(alert_type: str, version: str) -> str:
        return f"takeit/{alert_type}_classifier_{version}.json"

    @classmethod
    def document(cls, alert_type: str, version: str) -> dict[str, Any]:
        """The valid classifier document `add` serves, to build a broken one from."""
        path = cls.path(alert_type, version)
        return {
            "version": version,
            "alert_type": alert_type,
            "xgb_json_schema": "2.1",
            "feature_cols": list(cls.FEATURES),
            "xgb_model": {"fake_model": path, "feature_names": list(cls.FEATURES)},
        }

    def add(
        self,
        alert_type: str,
        version: str,
        contributions: tuple[float, float] = (0.5, -0.5),
    ) -> str:
        path = self.path(alert_type, version)
        self.contributions[path] = contributions
        self._documents[path] = self.document(alert_type, version)
        return path

    def put(self, path: str, body: bytes) -> None:
        """Serve `body` at `path`, ahead of anything `add` or `replaced` gives."""
        self._raw[path] = body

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
        return [
            *self.stray_entries,
            *(
                {"pathname": p, "url": f"https://blob.test/{p}"}
                for p in sorted({*self.contributions, *self._raw})
                if p.startswith(prefix)
            ),
        ]

    def fetch_blob(self, url: str, _token: str) -> bytes:
        self.fetch_calls.append(url)
        path = url.removeprefix("https://blob.test/")
        if path in self.holds:
            started, release = self.holds[path]
            started.set()
            release.wait(10)
        if path in self._raw:
            return self._raw[path]
        if path in self.replaced:
            return json.dumps(self.replaced[path]).encode()
        return json.dumps(self._documents[path]).encode()

    def _booster(self) -> FakeBooster:
        return FakeBooster(self.unloadable)

    def _explainer(self, booster: FakeBooster) -> types.SimpleNamespace:
        def shap_values(df: Any) -> np.ndarray:
            if booster.source in self.explain_errors:
                raise self.explain_errors[booster.source]
            return np.tile(np.array(self.contributions[booster.source]), (len(df), 1))

        return types.SimpleNamespace(shap_values=shap_values)


class WatchedLock:
    """A lock that sets `contended` when a thread comes to it while it is held.

    A test waits for that event to know the second caller is queued on a key,
    instead of sleeping and checking that it has not got through.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.contended = threading.Event()

    def __enter__(self) -> None:
        if self._lock.locked():
            self.contended.set()
        self._lock.acquire()

    def __exit__(self, *_exc: object) -> None:
        self._lock.release()


@dataclass
class WatchedSlot:
    """Stands in for `takeit_bundles._LoadSlot` (see the `watched_slots` fixture)."""

    lock: WatchedLock = field(default_factory=WatchedLock)
    holders: int = 0


class Call(threading.Thread):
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


class Clock:
    """A stand-in for the `time` module as `takeit_bundles` sees it."""

    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now
