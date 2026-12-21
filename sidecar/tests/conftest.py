"""Fixtures for tests that need a real Sentry client, and for the Take-It tests.

The client is built from `init_sentry`'s own options but sends over an
in-memory transport, so nothing leaves the process and a test can read the bytes
the SDK would have put on the wire. The SDK is the real package: see the end of
the root `conftest.py`.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from typing import Any
from unittest.mock import patch

import pytest
import sentry_sdk
from sentry_sdk.envelope import Envelope
from sentry_sdk.transport import Transport

import sentry_setup
import takeit_bundles
from tests.takeit_fakes import Blobs, WatchedSlot

# A throwaway DSN on a reserved TLD, never a credential.
FAKE_DSN = "https://public@sentry.example.invalid/1"


class MemoryTransport(Transport):
    """Keeps each envelope item's wire bytes instead of sending them."""

    def __init__(self, options: dict[str, Any] | None = None) -> None:
        super().__init__(options)
        self.payloads: list[bytes] = []

    def capture_envelope(self, envelope: Envelope) -> None:
        self.payloads.extend(item.get_bytes() for item in envelope.items)

    def events(self) -> list[dict[str, Any]]:
        """Every event the client sent (sessions and check-ins carry no level)."""
        sentry_sdk.get_client().flush(timeout=5)
        return [e for e in map(json.loads, self.payloads) if "level" in e]


@pytest.fixture
def sentry_events(
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[Callable[..., MemoryTransport]]:
    """A function that binds a real client to the test and returns its transport.

    The client takes `init_sentry`'s options, as captured from a patched
    `sentry_sdk.init`, with the default integrations on as in production.
    `without` names options to leave out, to show what the SDK sends without
    them. `init_sentry` also leaves `sentry_setup`'s enabled flag set for the
    test. The client is bound to its own isolation scope and closed afterwards.
    """
    monkeypatch.setenv("SENTRY_DSN", FAKE_DSN)
    monkeypatch.setattr(sentry_setup, "_sentry_enabled", False)
    with patch.object(sentry_sdk, "init", autospec=True) as init:
        sentry_setup.init_sentry()
    init_options = dict(init.call_args.kwargs)

    with ExitStack() as stack:

        def bind(*, without: tuple[str, ...] = ()) -> MemoryTransport:
            options = {k: v for k, v in init_options.items() if k not in without}
            client = sentry_sdk.Client(transport=MemoryTransport, **options)
            stack.callback(client.close)
            scope = stack.enter_context(sentry_sdk.isolation_scope())
            scope.set_client(client)
            transport = client.transport
            assert isinstance(transport, MemoryTransport)
            return transport

        yield bind


@pytest.fixture
def fresh_bundle_state() -> Iterator[None]:
    """Empty `takeit_bundles`' module state before and after a test (a test file
    asks for it with `pytestmark`): the cache, the failure memory and the slots
    outlive a test otherwise."""

    def clear() -> None:
        with takeit_bundles._bundle_lock:
            takeit_bundles._bundle_cache.clear()
            takeit_bundles._failures.clear()
            takeit_bundles._load_slots.clear()

    clear()
    yield
    clear()


@pytest.fixture
def watched_slots(monkeypatch: pytest.MonkeyPatch) -> None:
    """Each key's load lock reports a second caller queued on it, as
    `takeit_bundles._load_slots[key].lock.contended` (an Event)."""
    monkeypatch.setattr(takeit_bundles, "_LoadSlot", WatchedSlot)


@pytest.fixture
def blob_store(monkeypatch: pytest.MonkeyPatch) -> Blobs:
    """Vercel Blob replaced by `Blobs`, as `takeit_bundles` calls it: its two Blob
    functions and the token. The ML deps stay real (see `blobs` for the fakes)."""
    fake = Blobs()
    monkeypatch.setenv("BLOB_READ_WRITE_TOKEN", "tok")
    monkeypatch.setattr(takeit_bundles, "_list_blob", fake.list_blob)
    monkeypatch.setattr(takeit_bundles, "_fetch_blob", fake.fetch_blob)
    return fake


@pytest.fixture
def blobs(blob_store: Blobs, monkeypatch: pytest.MonkeyPatch) -> Blobs:
    """`blob_store`, and `xgboost` and `shap` in `sys.modules` replaced by the
    fakes `Blobs` carries. `joblib` is not faked: nothing here imports it."""
    monkeypatch.setitem(sys.modules, "xgboost", blob_store.xgboost)
    monkeypatch.setitem(sys.modules, "shap", blob_store.shap)
    return blob_store
