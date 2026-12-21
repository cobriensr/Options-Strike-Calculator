"""Tests for the Upstash-backed WS connection lease.

The lease gates UW websocket ownership across daemon generations so a Railway
redeploy can't briefly run old+new at 16 sockets (UW caps the token at 10) and
silently half-subscribe the new process. These tests pin the wire contract and
the fencing behavior WITHOUT touching the network: a fake aiohttp-session seam
records the JSON command arrays the lease POSTs and replays scripted Upstash
REST responses. The response shapes (``{"result": "OK"}`` on a fresh NX set,
``{"result": null}`` when held, ``{"result": 1|0}`` for the EVAL CAS integer)
match the Upstash REST docs verified via Context7.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import aiohttp
import pytest

from ws_lease import (
    _CAS_DEL_SCRIPT,
    _CAS_RENEW_SCRIPT,
    WsLease,
    WsLeaseError,
    _eval_command,
    _parse_eval_result,
    _parse_set_result,
    _set_nx_px_command,
)

_BASE_URL = "https://fake-upstash.example.com"
_TOKEN = "fake-token"
_KEY = "uw-stream:ws-conn-lease"
_INSTANCE = "instance-abc"


class _FakeResponse:
    """Async-context-manager stand-in for an aiohttp response."""

    def __init__(self, payload: dict[str, Any], status: int = 200) -> None:
        self._payload = payload
        self.status = status

    async def __aenter__(self) -> _FakeResponse:
        return self

    async def __aexit__(self, *_exc: object) -> bool:
        return False

    async def json(self) -> dict[str, Any]:
        return self._payload

    async def text(self, errors: str = "strict") -> str:
        return str(self._payload)


class _BadBodyResponse(_FakeResponse):
    """Response whose body will not decode, like a captive-portal page or a truncated reply.

    ``json()`` raises (``json.JSONDecodeError`` unless ``json_error`` says otherwise).
    ``text()`` mirrors aiohttp 3.14.5: a strict decode of a non-UTF-8 body raises
    ``UnicodeDecodeError``, while ``errors="replace"`` returns the text with U+FFFD in place
    of the bad byte.
    """

    def __init__(self, status: int = 200, json_error: ValueError | None = None) -> None:
        super().__init__({}, status=status)
        self._json_error = json_error or json.JSONDecodeError("Expecting value", "<html>", 0)

    async def json(self) -> dict[str, Any]:
        raise self._json_error

    async def text(self, errors: str = "strict") -> str:
        if errors == "strict":
            raise UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte")
        return "bad � body"


class FakeSession:
    """Records every POSTed command array and replays scripted responses.

    ``responses`` is consumed FIFO; each entry is a payload (200), a
    ``(payload, status)`` tuple for an HTTP-error case, or a ready-made
    ``_FakeResponse`` for a body that will not decode. ``sent`` captures the
    JSON body of every call so tests can assert the exact Redis command issued.
    """

    def __init__(self, responses: list[Any]) -> None:
        self._responses = list(responses)
        self.sent: list[list[Any]] = []
        self.headers_seen: list[dict[str, str]] = []

    def post(self, url: str, *, json: list[Any], headers: dict[str, str]) -> _FakeResponse:
        assert url == _BASE_URL
        self.sent.append(json)
        self.headers_seen.append(headers)
        nxt = self._responses.pop(0)
        if isinstance(nxt, _FakeResponse):
            return nxt
        if isinstance(nxt, tuple):
            payload, status = nxt
            return _FakeResponse(payload, status=status)
        return _FakeResponse(nxt)


def _make_lease(session: FakeSession | _RaisingSession, *, renew_ms: int = 9000) -> WsLease:
    return WsLease(
        session=session,
        base_url=_BASE_URL,
        token=_TOKEN,
        key=_KEY,
        instance_id=_INSTANCE,
        ttl_ms=30_000,
        renew_ms=renew_ms,
    )


# ----------------------------------------------------------------------
# Pure helpers — direct input/output assertions, no session.
# ----------------------------------------------------------------------


def test_set_nx_px_command_shape() -> None:
    assert _set_nx_px_command(_KEY, _INSTANCE, 30_000) == [
        "SET",
        _KEY,
        _INSTANCE,
        "NX",
        "PX",
        30_000,
    ]


def test_eval_command_hardcodes_one_key() -> None:
    # numkeys must be 1 (single lease key) and the key precedes the ARGV args.
    assert _eval_command(_CAS_RENEW_SCRIPT, _KEY, _INSTANCE, 30_000) == [
        "EVAL",
        _CAS_RENEW_SCRIPT,
        1,
        _KEY,
        _INSTANCE,
        30_000,
    ]


def test_parse_set_result_ok_vs_null() -> None:
    # Fresh NX set acquires; held key returns null → not acquired.
    assert _parse_set_result({"result": "OK"}) is True
    assert _parse_set_result({"result": None}) is False


def test_parse_eval_result_one_vs_zero() -> None:
    assert _parse_eval_result({"result": 1}) is True
    assert _parse_eval_result({"result": 0}) is False


def test_parse_helpers_raise_on_error_body() -> None:
    # An Upstash error body must raise — NOT be misread as "not acquired" /
    # "lost ownership", which would hang acquire or fake a lost lease.
    with pytest.raises(WsLeaseError, match="WRONGPASS"):
        _parse_set_result({"error": "WRONGPASS invalid password"})
    with pytest.raises(WsLeaseError, match="WRONGPASS"):
        _parse_eval_result({"error": "WRONGPASS invalid password"})


# ----------------------------------------------------------------------
# acquire
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_acquire_succeeds_first_try() -> None:
    session = FakeSession([{"result": "OK"}])
    lease = _make_lease(session)

    assert await lease.acquire(timeout_s=5) is True
    assert lease.owns() is True
    # Exactly one SET, with the NX PX command and a bearer header.
    assert len(session.sent) == 1
    assert session.sent[0] == ["SET", _KEY, _INSTANCE, "NX", "PX", 30_000]
    assert session.headers_seen[0]["Authorization"] == f"Bearer {_TOKEN}"


@pytest.mark.asyncio
async def test_acquire_contended_then_succeeds(monkeypatch) -> None:
    # Held by the old gen for 3 polls, then released → 4th SET acquires.
    session = FakeSession([{"result": None}, {"result": None}, {"result": None}, {"result": "OK"}])
    lease = _make_lease(session)

    # Skip real backoff sleeps so the test doesn't wait on the poll interval.
    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    assert await lease.acquire(timeout_s=60) is True
    assert lease.owns() is True
    assert len(session.sent) == 4
    # Every poll issued the identical NX SET — no force-steal variant.
    for cmd in session.sent:
        assert cmd == ["SET", _KEY, _INSTANCE, "NX", "PX", 30_000]


@pytest.mark.asyncio
async def test_acquire_times_out_returns_false(monkeypatch) -> None:
    # Lease stays held forever; acquire must give up at the deadline and
    # report False (caller exits non-zero — never force-steals).
    session = FakeSession([{"result": None}] * 50)
    lease = _make_lease(session)

    # Drive a monotonic fake clock so the deadline is hit deterministically
    # without real wall-clock waiting. Each loop.time() read advances 0.4s.
    clock = {"t": 0.0}

    class _FakeLoop:
        def time(self) -> float:
            t = clock["t"]
            clock["t"] += 0.4
            return t

    monkeypatch.setattr("ws_lease.asyncio.get_running_loop", lambda: _FakeLoop())

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    assert await lease.acquire(timeout_s=1.0) is False
    assert lease.owns() is False
    # It polled more than once but stopped at the deadline (didn't drain all 50).
    assert 1 < len(session.sent) < 50


# ----------------------------------------------------------------------
# renew
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_renew_when_owned_returns_true_and_issues_pexpire_cas() -> None:
    session = FakeSession([{"result": 1}])
    lease = _make_lease(session)

    assert await lease.renew() is True
    assert lease.owns() is True
    # The renewal is the PEXPIRE CAS EVAL, fenced on our instance id.
    assert session.sent[0] == [
        "EVAL",
        _CAS_RENEW_SCRIPT,
        1,
        _KEY,
        _INSTANCE,
        30_000,
    ]


@pytest.mark.asyncio
async def test_renew_when_not_owned_returns_false() -> None:
    # CAS found someone else's id / vanished key → result 0 → lost ownership.
    session = FakeSession([{"result": 0}])
    lease = _make_lease(session)

    assert await lease.renew() is False
    assert lease.owns() is False


# ----------------------------------------------------------------------
# release
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_release_cas_dels_only_when_owned() -> None:
    session = FakeSession([{"result": "OK"}, {"result": 1}])
    lease = _make_lease(session)

    await lease.acquire(timeout_s=5)
    assert await lease.release() is True
    assert lease.owns() is False
    # Second call is the CAS-DEL EVAL, fenced on our instance id.
    assert session.sent[1] == ["EVAL", _CAS_DEL_SCRIPT, 1, _KEY, _INSTANCE]


@pytest.mark.asyncio
async def test_release_noops_when_not_owned() -> None:
    # Never acquired (or already lost) → release must NOT touch Redis, so it
    # can't delete a lease another generation re-acquired.
    session = FakeSession([])  # any POST would IndexError on pop
    lease = _make_lease(session)

    assert lease.owns() is False
    assert await lease.release() is False
    assert session.sent == []


@pytest.mark.asyncio
async def test_release_tolerates_transport_error_does_not_raise() -> None:
    # Release is best-effort cleanup. If Upstash is unreachable (e.g. releasing
    # right after an unreachable-fence), release must NOT raise out of the
    # shutdown path — the TTL will expire the lease anyway. It clears owns and
    # returns False rather than propagating the WsLeaseError.
    session = FakeSession([{"result": "OK"}, ({"error": "down"}, 503)])
    lease = _make_lease(session)

    await lease.acquire(timeout_s=5)
    assert lease.owns() is True
    assert await lease.release() is False  # did not raise
    assert lease.owns() is False


# ----------------------------------------------------------------------
# run_renewal — fence-on-loss
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_renewal_fires_on_lost_exactly_once_then_stops(
    monkeypatch,
) -> None:
    # Two healthy renewals (result 1), then a lost one (result 0). The loop must
    # invoke on_lost exactly once and return — not keep renewing afterward.
    session = FakeSession([{"result": 1}, {"result": 1}, {"result": 0}])
    lease = _make_lease(session, renew_ms=10)

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    calls = {"n": 0}

    def _on_lost() -> None:
        calls["n"] += 1

    await lease.run_renewal(_on_lost)

    assert calls["n"] == 1
    # Exactly three renewal EVALs were issued (two ok + the lost one), then stop.
    assert len(session.sent) == 3


@pytest.mark.asyncio
async def test_run_renewal_awaits_async_on_lost(monkeypatch) -> None:
    # on_lost may be a coroutine (e.g. wrapping an async shutdown trigger) —
    # the loop must await it, not leave it un-awaited.
    session = FakeSession([{"result": 0}])
    lease = _make_lease(session, renew_ms=10)

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    awaited = {"done": False}

    async def _async_on_lost() -> None:
        awaited["done"] = True

    await lease.run_renewal(_async_on_lost)
    assert awaited["done"] is True


@pytest.mark.asyncio
async def test_run_renewal_tolerates_transient_error_then_fences_on_confirmed_loss(
    monkeypatch,
) -> None:
    # A transient Upstash blip (HTTP 503) mid-loop must NOT fence — the TTL has
    # headroom. The loop logs + continues, and only a CONFIRMED lost result
    # (CAS 0) fires on_lost, exactly once. Sequence: ok, 503, ok, lost.
    session = FakeSession(
        [{"result": 1}, ({"error": "upstream 503"}, 503), {"result": 1}, {"result": 0}]
    )
    lease = _make_lease(session, renew_ms=10)

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    calls = {"n": 0}

    def _on_lost() -> None:
        calls["n"] += 1

    await lease.run_renewal(_on_lost)

    # Fenced exactly once, only on the final confirmed-loss renewal.
    assert calls["n"] == 1
    # All four renewal POSTs were issued (the 503 did not abort the loop).
    assert len(session.sent) == 4


@pytest.mark.asyncio
async def test_run_renewal_fences_after_ttl_worth_of_consecutive_faults(
    monkeypatch,
) -> None:
    # If Upstash is unreachable for a full TTL worth of renewals, the lease has
    # surely lapsed (we couldn't PEXPIRE it) → fence. ttl_ms//renew_ms = 30000//
    # 10000 = 3 consecutive faults trips it. Two faults alone must NOT fence.
    errors = [({"error": "down"}, 503)] * 3
    session = FakeSession(errors)
    lease = _make_lease(session, renew_ms=10_000)  # ttl 30_000 → 3 faults to fence

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    fired = {"n": 0}

    def _on_lost() -> None:
        fired["n"] += 1

    await lease.run_renewal(_on_lost)

    # Fenced exactly once, after the 3rd consecutive fault (not the 1st or 2nd).
    assert fired["n"] == 1
    assert len(session.sent) == 3


@pytest.mark.asyncio
async def test_run_renewal_fault_threshold_clamps_to_one_when_renew_exceeds_ttl(
    monkeypatch,
) -> None:
    # When renew_ms > ttl_ms, ttl_ms // renew_ms == 0; max(1, …) clamps the
    # fault threshold to 1 so a SINGLE transport fault fences (one missed renew
    # already means the lease lapsed). Guards the load-bearing max(1, …) clamp.
    session = FakeSession([({"error": "down"}, 503)])
    lease = _make_lease(session, renew_ms=40_000)  # > ttl_ms (30_000) → max=1

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    fired = {"n": 0}

    def _on_lost() -> None:
        fired["n"] += 1

    await lease.run_renewal(_on_lost)

    assert fired["n"] == 1
    assert len(session.sent) == 1  # fenced on the very first fault


@pytest.mark.asyncio
async def test_run_renewal_successful_renew_resets_fault_accumulation(
    monkeypatch,
) -> None:
    # Faults must be CONSECUTIVE to fence: a successful renew between fault runs
    # resets the counter, so fault,fault,ok,fault,fault never reaches max=3.
    # Only the final confirmed-loss (result 0) fences.
    session = FakeSession(
        [
            ({"error": "down"}, 503),  # fault 1
            ({"error": "down"}, 503),  # fault 2
            {"result": 1},  # ok → reset to 0
            ({"error": "down"}, 503),  # fault 1
            ({"error": "down"}, 503),  # fault 2
            {"result": 0},  # confirmed loss → fence
        ]
    )
    lease = _make_lease(session, renew_ms=10_000)  # max = 30_000 // 10_000 = 3

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    fired = {"n": 0}

    def _on_lost() -> None:
        fired["n"] += 1

    await lease.run_renewal(_on_lost)

    # Never fenced on faults (max consecutive was 2 < 3); fired once on the loss.
    assert fired["n"] == 1
    assert len(session.sent) == 6


@pytest.mark.asyncio
async def test_run_renewal_cancellation_does_not_fire_on_lost() -> None:
    # Graceful shutdown cancels the renewal task. CancelledError must propagate
    # cleanly WITHOUT firing on_lost — losing the lease and being told to shut
    # down are distinct events.
    session = FakeSession([{"result": 1}] * 100)
    lease = _make_lease(session, renew_ms=10_000)  # long sleep so we cancel mid-wait

    fired = {"n": 0}

    def _on_lost() -> None:
        fired["n"] += 1

    task = asyncio.create_task(lease.run_renewal(_on_lost))
    await asyncio.sleep(0)  # let it reach the first sleep
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task

    assert fired["n"] == 0


# ----------------------------------------------------------------------
# transport faults
# ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_http_error_status_raises_ws_lease_error() -> None:
    # A 401 (bad token) must raise, not be swallowed as a contended result that
    # would hang acquire until timeout.
    session = FakeSession([({"error": "WRONGPASS"}, 401)])
    lease = _make_lease(session)

    with pytest.raises(WsLeaseError, match="HTTP 401"):
        await lease.acquire(timeout_s=5)


class _RaisingSession:
    """Session whose ``post`` raises a connection-level exception.

    A real connection-level failure (dropped socket, DNS, timeout) raises
    aiohttp's own exception from inside ``self._session.post(...)`` — NOT an
    HTTP-status body. ``exceptions`` is consumed FIFO; ``None`` entries replay
    the corresponding ``ok_payloads`` entry instead so a test can interleave a
    transport fault with a recovered renew.
    """

    def __init__(
        self,
        exceptions: list[BaseException | None],
        ok_payloads: list[dict[str, Any]] | None = None,
    ) -> None:
        self._exceptions = list(exceptions)
        self._ok_payloads = list(ok_payloads or [])
        self.sent: list[list[Any]] = []

    def post(self, url: str, *, json: list[Any], headers: dict[str, str]) -> _FakeResponse:
        self.sent.append(json)
        exc = self._exceptions.pop(0)
        if exc is not None:
            raise exc
        return _FakeResponse(self._ok_payloads.pop(0))


@pytest.mark.asyncio
async def test_command_wraps_aiohttp_client_error_as_ws_lease_error() -> None:
    # A connection-level aiohttp failure (e.g. ClientConnectorError ⊂
    # ClientError) raised from session.post must surface as WsLeaseError so the
    # renewal loop's existing transient tolerance can engage — not escape
    # uncaught and kill the renewal task.
    session = _RaisingSession([aiohttp.ClientError("connection reset")])
    lease = _make_lease(session)

    with pytest.raises(WsLeaseError, match="transport:"):
        await lease.renew()


@pytest.mark.asyncio
async def test_command_wraps_asyncio_timeout_as_ws_lease_error() -> None:
    # aiohttp's ClientTimeout surfaces as asyncio.TimeoutError; it too must be
    # normalized to WsLeaseError rather than escaping the renewal loop.
    session = _RaisingSession([TimeoutError("timed out")])
    lease = _make_lease(session)

    with pytest.raises(WsLeaseError, match="transport:"):
        await lease.renew()


@pytest.mark.asyncio
async def test_run_renewal_tolerates_connection_level_transport_error_then_recovers(
    monkeypatch,
) -> None:
    # Direct regression for the 2026-06-09 incident: a connection-level
    # transport error (aiohttp.ClientError) on one renew must be tolerated
    # identically to a 503 — the loop logs + retries and recovers on the next
    # ok renew, with NO fence. Sequence: ok, ClientError, ok, lost.
    session = _RaisingSession(
        exceptions=[None, aiohttp.ClientError("reset"), None, None],
        ok_payloads=[{"result": 1}, {"result": 1}, {"result": 0}],
    )
    lease = _make_lease(session, renew_ms=10)

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    calls = {"n": 0}

    def _on_lost() -> None:
        calls["n"] += 1

    await lease.run_renewal(_on_lost)

    # Fenced exactly once, only on the final confirmed-loss renew (result 0) —
    # the transport blip mid-loop did NOT fence.
    assert calls["n"] == 1
    # All four renewal POSTs were issued (the ClientError did not abort the loop).
    assert len(session.sent) == 4


@pytest.mark.asyncio
async def test_run_renewal_fences_on_unexpected_exception(monkeypatch) -> None:
    # Defense in depth: an UNEXPECTED non-transport error from renew() (e.g. a
    # ValueError from a future refactor) must NOT propagate out of the renewal
    # task (where the shutdown gather would swallow it silently). The final
    # except-Exception net fences via _fence(reason="renewal_error") — Sentry
    # captured — then returns.
    session = FakeSession([{"result": 1}] * 5)
    lease = _make_lease(session, renew_ms=10)

    async def _no_sleep(_d: float) -> None:
        return None

    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)

    async def _boom() -> bool:
        raise ValueError("unexpected")

    monkeypatch.setattr(lease, "renew", _boom)

    fired = {"n": 0}

    def _on_lost() -> None:
        fired["n"] += 1

    # Must NOT raise — the unexpected error is fenced, not propagated.
    await lease.run_renewal(_on_lost)

    assert fired["n"] == 1


# ----------------------------------------------------------------------
# bad bodies: a 2xx that will not parse, or an error body that will not decode
# ----------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "json_error",
    [
        json.JSONDecodeError("Expecting value", "<html>", 0),
        UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte"),
    ],
    ids=["malformed-json", "undecodable-bytes"],
)
async def test_command_turns_malformed_json_on_a_200_into_ws_lease_error(
    json_error: ValueError,
) -> None:
    # A 200 whose body is not JSON (a captive-portal page, a truncated reply) used to
    # escape _command as a bare ValueError, which run_renewal fenced on at once.
    session = FakeSession([_BadBodyResponse(status=200, json_error=json_error)])
    lease = _make_lease(session)

    with pytest.raises(WsLeaseError, match="bad body") as caught:
        await lease.renew()

    assert caught.value.__cause__ is json_error
    assert caught.value.status is None


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [[1, 2], 7], ids=["list", "number"])
async def test_command_turns_a_json_list_or_number_into_ws_lease_error(payload: Any) -> None:
    # Valid JSON that is not an object has no "result" / "error" to read; the parse
    # helpers would die on it with AttributeError or TypeError.
    session = FakeSession([payload])
    lease = _make_lease(session)

    with pytest.raises(WsLeaseError, match="bad body") as caught:
        await lease.renew()

    assert caught.value.status is None


@pytest.mark.asyncio
async def test_command_turns_an_undecodable_503_body_into_ws_lease_error() -> None:
    # aiohttp 3.14.5's text() decodes strictly, so a non-UTF-8 error body raised
    # UnicodeDecodeError from the >= 400 path instead of the HTTP error.
    session = FakeSession([_BadBodyResponse(status=503)])
    lease = _make_lease(session)

    with pytest.raises(WsLeaseError, match="HTTP 503") as caught:
        await lease.renew()

    assert caught.value.status == 503


@pytest.mark.asyncio
async def test_command_keeps_the_http_status_on_the_error() -> None:
    # Task 5 reads .status to tell a 401/403 (bad token, never clears) from the rest.
    session = FakeSession([({"error": "WRONGPASS"}, 401)])
    lease = _make_lease(session)

    with pytest.raises(WsLeaseError) as http_error:
        await lease.renew()

    assert http_error.value.status == 401

    transport = _RaisingSession([aiohttp.ClientError("connection reset")])
    with pytest.raises(WsLeaseError) as transport_error:
        await _make_lease(transport).renew()

    assert transport_error.value.status is None
    # A 2xx {"error": ...} body is not an HTTP error, so it carries no status either.
    with pytest.raises(WsLeaseError) as body_error:
        _parse_set_result({"error": "WRONGPASS"})

    assert body_error.value.status is None


async def _no_sleep(_d: float) -> None:
    return None


def _spy_fences(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Record the ``reason`` of every fence so a test can tell which path fenced."""
    reasons: list[str] = []

    def _capture(_message: str, *, context: dict[str, Any], **_kwargs: Any) -> None:
        reasons.append(context["reason"])

    monkeypatch.setattr("ws_lease.capture_message", _capture)
    return reasons


@pytest.mark.asyncio
async def test_run_renewal_tolerates_one_malformed_body_then_recovers(monkeypatch) -> None:
    # One bad body counts as one fault toward the 3, like a 503. It must not fence
    # on its own: the loop goes on, the next renew is good, and only the final
    # confirmed loss (result 0) fires on_lost.
    session = FakeSession([_BadBodyResponse(), {"result": 1}, {"result": 0}])
    lease = _make_lease(session, renew_ms=10_000)  # max = 30_000 // 10_000 = 3
    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)
    reasons = _spy_fences(monkeypatch)

    fired = {"n": 0}

    def _on_lost() -> None:
        fired["n"] += 1

    await lease.run_renewal(_on_lost)

    assert len(session.sent) == 3  # the bad body did not end the loop
    assert fired["n"] == 1
    assert reasons == ["ownership_lost"]  # not "renewal_error", not "upstash_unreachable"


@pytest.mark.asyncio
async def test_run_renewal_fences_after_three_malformed_bodies_in_a_row(monkeypatch) -> None:
    # Three bad bodies in a row span the TTL exactly like three 503s: fence as
    # upstash_unreachable, never as a renewal_error.
    session = FakeSession(
        [_BadBodyResponse(), _BadBodyResponse(), _BadBodyResponse(), {"result": 1}, {"result": 1}]
    )
    lease = _make_lease(session, renew_ms=10_000)
    monkeypatch.setattr("ws_lease.asyncio.sleep", _no_sleep)
    reasons = _spy_fences(monkeypatch)

    fired = {"n": 0}

    def _on_lost() -> None:
        fired["n"] += 1

    await lease.run_renewal(_on_lost)

    assert len(session.sent) == 3  # fenced on the third, did not poll a fourth time
    assert fired["n"] == 1
    assert reasons == ["upstash_unreachable"]
