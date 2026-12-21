"""Fakes shared by the Take-It tests (test_takeit_bundles.py, test_takeit_server.py).

`Blobs` stands in for Vercel Blob and the ML deps, `Call` runs a function on a
thread, `Clock` replaces the `time` module as `takeit_bundles` sees it. The
`blobs` fixture that installs `Blobs` is in conftest.py.
"""

from __future__ import annotations

import io
import threading
import types
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from unittest.mock import MagicMock

import numpy as np


class Blobs:
    """Vercel Blob and the ML deps, as `takeit_bundles` reaches them.

    `_list_blob` and `_fetch_blob` are patched where `takeit_bundles` defines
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
        # What `joblib.load` returns for a path in place of the default bundle.
        self.replaced: dict[str, Any] = {}
        # Entries the list call returns ahead of the matching ones, as Blob
        # might send a malformed one.
        self.stray_entries: list[dict] = []
        self.holds: dict[str, tuple[threading.Event, threading.Event]] = {}
        self.list_calls: list[str] = []
        self.fetch_calls: list[str] = []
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
        return [
            *self.stray_entries,
            *(
                {"pathname": p, "url": f"https://blob.test/{p}"}
                for p in sorted(self.contributions)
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
        return path.encode()

    def _joblib_load(self, file: io.BytesIO) -> dict:
        path = file.read().decode()
        if path in self.unloadable:
            raise ValueError(f"cannot unpickle {path}")
        if path in self.replaced:
            return self.replaced[path]
        return {"feature_cols": list(self.FEATURES), "model": path}

    def _explainer(self, model: str) -> types.SimpleNamespace:
        def shap_values(df: Any) -> np.ndarray:
            if model in self.explain_errors:
                raise self.explain_errors[model]
            return np.tile(np.array(self.contributions[model]), (len(df), 1))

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
