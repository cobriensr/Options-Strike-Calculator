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
from types import SimpleNamespace
from typing import Any
from unittest.mock import create_autospec

import aiohttp
import pytest

import ws_lease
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


async def _no_sleep(_d: float) -> None:
    """Stand-in for ``asyncio.sleep`` so a renewal loop runs without waiting."""
    return None


@pytest.fixture
def lease_wait(monkeypatch):
    """Run ``acquire`` on a fake clock, without waiting.

    ``ws_lease.pause_or_stop`` becomes a recorder: it notes the pause, advances the fake
    clock by it and, like the real one, returns ``stop.is_set()``. Setting
    ``stop_on_pause`` to a 1-based pause count sets ``stop`` inside that pause, as a
    SIGTERM would. ``ws_lease.time`` reads the fake clock, and ``ws_lease.capture_message``
    collects the Sentry events with the clock reading each came at. ``limiter`` stands in for
    ``ws_lease.rate_limited_log``, whose real throttle window outlives a test. It is an
    autospec of the real logger, so a call that does not fit ``RateLimitedLogger.warning``
    (a misspelled keyword, a positional argument, no ``message``) raises ``TypeError`` here
    instead of at boot. ``wait.stop`` is a fresh event to hand to ``acquire``.
    """
    clock = SimpleNamespace(t=1000.0)
    wait = SimpleNamespace(
        stop=asyncio.Event(),
        pauses=[],
        messages=[],
        message_times=[],
        limiter=create_autospec(ws_lease.rate_limited_log),
        stop_on_pause=None,
        elapsed=lambda: clock.t - 1000.0,
    )

    async def _pause(stop: asyncio.Event, seconds: float) -> bool:
        wait.pauses.append(seconds)
        clock.t += seconds
        if len(wait.pauses) == wait.stop_on_pause:
            stop.set()
        return stop.is_set()

    def _capture(message: str, **kwargs: Any) -> None:
        wait.messages.append((message, kwargs))
        wait.message_times.append(clock.t)

    monkeypatch.setattr(ws_lease, "pause_or_stop", _pause)
    monkeypatch.setattr(ws_lease, "time", SimpleNamespace(monotonic=lambda: clock.t))
    monkeypatch.setattr(ws_lease, "capture_message", _capture)
    monkeypatch.setattr(ws_lease, "rate_limited_log", wait.limiter)
    return wait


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


_HELD = {"result": None}
_OK = {"result": "OK"}
_UPSTASH_503 = ({"error": "x"}, 503)
# The two Sentry message texts. Sentry groups these events by text, so each reason has its own
# constant text: no status code and no error text in either, or one group would split in many.
_OUTAGE_MESSAGE = "uw-stream ws lease acquire: Upstash error; waiting"
_AUTH_MESSAGE = "uw-stream ws lease acquire: Upstash rejected the token; waiting for a redeploy"


def _acquired_after_errors(records: list[Any]) -> list[Any]:
    return [r for r in records if r.getMessage() == "ws lease acquired after upstash errors"]


@pytest.mark.asyncio
async def test_acquire_succeeds_first_try(lease_wait, service_log_records) -> None:
    session = FakeSession([_OK])
    lease = _make_lease(session)

    assert await lease.acquire(5, stop=lease_wait.stop) is True
    assert lease.owns() is True
    # Exactly one SET, with the NX PX command and a bearer header.
    assert len(session.sent) == 1
    assert session.sent[0] == ["SET", _KEY, _INSTANCE, "NX", "PX", 30_000]
    assert session.headers_seen[0]["Authorization"] == f"Bearer {_TOKEN}"
    # A clean first poll waits for nothing and says nothing about errors.
    assert lease_wait.pauses == []
    assert lease_wait.messages == []
    assert _acquired_after_errors(service_log_records) == []


@pytest.mark.asyncio
async def test_acquire_contended_then_succeeds(lease_wait) -> None:
    # Held by the old gen for 3 polls, then released → 4th SET acquires.
    session = FakeSession([_HELD, _HELD, _HELD, _OK])
    lease = _make_lease(session)

    assert await lease.acquire(60, stop=lease_wait.stop) is True
    assert lease.owns() is True
    assert len(session.sent) == 4
    # Every poll issued the identical NX SET — no force-steal variant.
    for cmd in session.sent:
        assert cmd == ["SET", _KEY, _INSTANCE, "NX", "PX", 30_000]
    assert lease_wait.pauses == [0.5, 1.0, 2.0]
    # A held lease is the normal handoff, not an Upstash fault: nothing is reported.
    assert lease_wait.messages == []
    assert lease_wait.limiter.warning.call_count == 0


@pytest.mark.asyncio
async def test_held_pauses_stop_doubling_at_two_seconds(lease_wait) -> None:
    session = FakeSession([_HELD] * 6 + [_OK])

    assert await _make_lease(session).acquire(60, stop=lease_wait.stop) is True

    assert lease_wait.pauses == [0.5, 1.0, 2.0, 2.0, 2.0, 2.0]


@pytest.mark.asyncio
async def test_acquire_times_out_returns_false(lease_wait, service_log_records) -> None:
    # Lease stays held forever; acquire must give up at the deadline and
    # report False (caller exits non-zero — never force-steals).
    session = FakeSession([_HELD] * 50)
    lease = _make_lease(session)

    assert await lease.acquire(1.0, stop=lease_wait.stop) is False

    assert lease.owns() is False
    # The last pause is cut to the time left, so the third poll lands exactly on the deadline.
    assert len(session.sent) == 3
    assert lease_wait.pauses == [0.5, 0.5]
    assert lease_wait.elapsed() == 1.0
    messages = [r.getMessage() for r in service_log_records]
    assert "ws lease acquire timed out" in messages
    assert "ws lease acquire stopped" not in messages
    assert lease_wait.messages == []


@pytest.mark.asyncio
async def test_errors_then_ok_acquires(lease_wait, service_log_records) -> None:
    session = FakeSession([_UPSTASH_503] * 3 + [_OK])
    lease = _make_lease(session)

    assert await lease.acquire(60, stop=lease_wait.stop) is True

    assert lease.owns() is True
    assert len(session.sent) == 4
    assert lease_wait.pauses == [0.5, 1.0, 2.0]
    # One event for three errors in a row, filed on the first.
    ((message, kwargs),) = lease_wait.messages
    assert message == _OUTAGE_MESSAGE
    assert kwargs["level"] == "error"
    assert kwargs["tags"] == {"component": "ws_lease", "reason": "acquire_upstash_error"}
    assert kwargs["context"]["key"] == _KEY
    assert kwargs["context"]["error_polls"] == 1
    assert "HTTP 503" in kwargs["context"]["err"]
    (after_errors,) = _acquired_after_errors(service_log_records)
    assert after_errors.error_polls == 3
    assert after_errors.waited_s == 3.5  # the fake clock moved by the three pauses
    # The plain acquired line is still there, with the poll count.
    (acquired,) = [r for r in service_log_records if r.getMessage() == "ws lease acquired"]
    assert acquired.attempts == 4


@pytest.mark.asyncio
async def test_every_error_poll_goes_through_the_rate_limited_logger(lease_wait) -> None:
    session = FakeSession([_UPSTASH_503, ({"error": "y"}, 500), _OK])

    await _make_lease(session).acquire(60, stop=lease_wait.stop)

    calls = [call.kwargs for call in lease_wait.limiter.warning.call_args_list]
    assert [(c["scope"], c["kind"]) for c in calls] == [("ws_lease", "acquire_error")] * 2
    assert [c["extra"]["error_polls"] for c in calls] == [1, 2]
    assert [c["extra"]["retry_in_s"] for c in calls] == [0.5, 1.0]
    assert [c["extra"]["status"] for c in calls] == [503, 500]
    assert all("HTTP" in c["extra"]["err"] for c in calls)
    assert all(c["message"] for c in calls)


@pytest.mark.asyncio
async def test_errors_alone_never_time_out(lease_wait) -> None:
    # 200 errors in a row, with timeout_s a second: the window counts only time the lease was
    # held, so it never starts, and acquire waits the outage out.
    session = FakeSession([_UPSTASH_503] * 200 + [_OK])
    lease = _make_lease(session)

    assert await lease.acquire(1, stop=lease_wait.stop) is True

    assert lease.owns() is True
    assert len(session.sent) == 201
    assert lease_wait.pauses[:5] == [0.5, 1.0, 2.0, 4.0, 5.0]
    assert max(lease_wait.pauses) == 5.0
    assert lease_wait.elapsed() == 987.5
    # One event at the first error and one more once 600 s have passed, none in between.
    assert len(lease_wait.messages) == 2
    first, second = lease_wait.message_times
    assert 600 <= second - first <= 605
    assert [m[1]["context"]["error_polls"] for m in lease_wait.messages] == [1, 124]


@pytest.mark.asyncio
async def test_errors_past_the_held_deadline_do_not_end_the_wait(lease_wait) -> None:
    # held once (the deadline is 3 s on), then errors for 12.5 s, then OK.
    session = FakeSession([_HELD] + [_UPSTASH_503] * 5 + [_OK])
    lease = _make_lease(session)

    assert await lease.acquire(3, stop=lease_wait.stop) is True

    assert lease_wait.elapsed() == 13.0
    assert len(session.sent) == 7


@pytest.mark.asyncio
async def test_the_timeout_counts_from_the_first_held_poll(lease_wait) -> None:
    # held, 503, 503, held, held with a 3 s window: the window opens at the first poll, and the
    # errors in the middle neither reset it nor stretch it.
    session = FakeSession([_HELD, _UPSTASH_503, _UPSTASH_503, _HELD, _HELD, _OK])
    lease = _make_lease(session)

    assert await lease.acquire(3, stop=lease_wait.stop) is False

    assert lease.owns() is False
    assert len(session.sent) == 5
    # 0.5 held, 0.5 and 1.0 error, 1.0 held: each backoff keeps its own count, and the last
    # held pause is the time left to the deadline.
    assert lease_wait.pauses == [0.5, 0.5, 1.0, 1.0]
    assert lease_wait.elapsed() == 3.0


@pytest.mark.asyncio
async def test_the_window_opens_at_the_first_held_poll_not_at_the_start(lease_wait) -> None:
    # Two errors take 1.5 s, longer than the 1 s window. Counted from the start, the first held
    # poll would already be past the deadline. Counted from that poll, the window runs to 2.5 s,
    # and the OK at exactly that moment still gets the lease.
    session = FakeSession([_UPSTASH_503, _UPSTASH_503, _HELD, _HELD, _OK])
    lease = _make_lease(session)

    assert await lease.acquire(1, stop=lease_wait.stop) is True

    assert lease.owns() is True
    assert lease_wait.pauses == [0.5, 1.0, 0.5, 0.5]
    assert lease_wait.elapsed() == 2.5


@pytest.mark.asyncio
async def test_a_200_error_body_is_an_error_poll(lease_wait) -> None:
    # _parse_set_result raises on an "error" key whatever the status, so the parse sits inside
    # the try: a 200 {"error": ...} waits like a 503 instead of escaping acquire.
    session = FakeSession([({"error": "x"}, 200), _OK])
    lease = _make_lease(session)

    assert await lease.acquire(60, stop=lease_wait.stop) is True

    assert lease.owns() is True
    assert lease_wait.pauses == [0.5]
    assert [m[1]["tags"]["reason"] for m in lease_wait.messages] == ["acquire_upstash_error"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_poll",
    [
        pytest.param(({"error": "WRONGPASS"}, 404), id="404"),
        pytest.param(({"error": "busy"}, 429), id="429"),
        pytest.param(_BadBodyResponse(status=200), id="malformed-200-body"),
        pytest.param([1, 2], id="json-list"),
        pytest.param(None, id="json-null"),
    ],
)
async def test_every_other_bad_answer_waits_and_reports_the_error_reason(
    lease_wait, bad_poll
) -> None:
    session = FakeSession([bad_poll, _OK])

    assert await _make_lease(session).acquire(60, stop=lease_wait.stop) is True

    assert lease_wait.pauses == [0.5]
    assert [m[1]["tags"]["reason"] for m in lease_wait.messages] == ["acquire_upstash_error"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "transport_error",
    [aiohttp.ClientError("connection reset"), TimeoutError("timed out")],
    ids=["client-error", "timeout"],
)
async def test_a_transport_fault_waits_and_reports_the_error_reason(
    lease_wait, transport_error
) -> None:
    session = _RaisingSession([transport_error, None], [_OK])

    assert await _make_lease(session).acquire(60, stop=lease_wait.stop) is True

    assert lease_wait.pauses == [0.5]
    ((_, kwargs),) = lease_wait.messages
    assert kwargs["tags"]["reason"] == "acquire_upstash_error"
    assert "transport" in kwargs["context"]["err"]


@pytest.mark.asyncio
async def test_a_401_waits_and_reports_the_auth_reason(lease_wait) -> None:
    # A bad token waits like an outage (a fixed token arrives with a redeploy, which sends
    # SIGTERM), but it is filed under its own reason and its own message text. Sentry groups
    # capture_message events by the text (no fingerprint is set), so a shared text would hide
    # a revoked token inside an outage issue that may already be open.
    session = FakeSession([({"error": "WRONGPASS"}, 401), _OK])
    lease = _make_lease(session)

    assert await lease.acquire(60, stop=lease_wait.stop) is True

    assert lease.owns() is True
    assert lease_wait.pauses == [0.5]
    ((message, kwargs),) = lease_wait.messages
    assert message == _AUTH_MESSAGE
    assert kwargs["tags"] == {"component": "ws_lease", "reason": "acquire_upstash_auth"}
    assert "HTTP 401" in kwargs["context"]["err"]


@pytest.mark.asyncio
async def test_a_403_with_an_undecodable_body_reports_the_auth_reason(lease_wait) -> None:
    # The status survives a body that will not decode (text(errors="replace")), so the auth
    # reason and message do too.
    session = FakeSession([_BadBodyResponse(status=403), _OK])

    assert await _make_lease(session).acquire(60, stop=lease_wait.stop) is True

    assert [m[0] for m in lease_wait.messages] == [_AUTH_MESSAGE]
    assert [m[1]["tags"]["reason"] for m in lease_wait.messages] == ["acquire_upstash_auth"]


@pytest.mark.asyncio
async def test_an_unexpected_exception_still_escapes_acquire(lease_wait) -> None:
    # Only a WsLeaseError is an Upstash fault to wait out. A bug (here aiohttp's closed
    # session, a RuntimeError) must surface, not loop forever.
    session = _RaisingSession([RuntimeError("Session is closed")])

    with pytest.raises(RuntimeError, match="Session is closed"):
        await _make_lease(session).acquire(60, stop=lease_wait.stop)

    assert lease_wait.pauses == []


@pytest.mark.asyncio
async def test_acquire_returns_false_when_stop_is_set_during_the_wait(
    lease_wait, service_log_records
) -> None:
    lease_wait.stop_on_pause = 2
    session = FakeSession([_UPSTASH_503] * 5)
    lease = _make_lease(session)

    assert await lease.acquire(60, stop=lease_wait.stop) is False

    assert lease.owns() is False
    assert len(session.sent) == 2
    assert lease_wait.pauses == [0.5, 1.0]
    messages = [r.getMessage() for r in service_log_records]
    assert "ws lease acquire stopped" in messages
    assert "ws lease acquire timed out" not in messages


@pytest.mark.asyncio
async def test_acquire_returns_false_when_stop_is_set_during_a_held_wait(lease_wait) -> None:
    lease_wait.stop_on_pause = 2
    session = FakeSession([_HELD] * 5)
    lease = _make_lease(session)

    assert await lease.acquire(60, stop=lease_wait.stop) is False

    assert lease.owns() is False
    assert len(session.sent) == 2
    assert lease_wait.messages == []


@pytest.mark.asyncio
async def test_acquire_returns_false_at_once_when_stop_is_already_set(lease_wait) -> None:
    # init_pool can hand back its pool in the same wake as the signal, so acquire gets a stop
    # that is set already. It must not poll, which could take a lease nobody will release.
    lease_wait.stop.set()
    session = FakeSession([_OK])
    lease = _make_lease(session)

    assert await lease.acquire(60, stop=lease_wait.stop) is False

    assert lease.owns() is False
    assert session.sent == []
    assert lease_wait.pauses == []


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

    await lease.acquire(5, stop=asyncio.Event())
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

    await lease.acquire(5, stop=asyncio.Event())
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
@pytest.mark.parametrize("payload", [[1, 2], 7, None], ids=["list", "number", "null"])
async def test_command_turns_a_json_list_or_number_into_ws_lease_error(payload: Any) -> None:
    # Valid JSON that is not an object has no "result" / "error" to read; the parse
    # helpers would die on it with AttributeError or TypeError. null is the case
    # aiohttp's json() returns for an empty 2xx body.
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
    # It goes through the real path: _command returns the dict and renew's parser raises.
    body = FakeSession([{"error": "WRONGPASS"}])
    with pytest.raises(WsLeaseError, match="WRONGPASS") as body_error:
        await _make_lease(body).renew()

    assert body_error.value.status is None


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


# ----------------------------------------------------------------------
# a 2xx object with neither "result" nor "error" (a proxy or gateway body) is a bad body
# ----------------------------------------------------------------------

# Upstash answers {"result": ...} or {"error": ...}. A body with neither, such as the {} a
# gateway can return, is no verdict: read as one, it was "held by another generation" to acquire
# and "ownership lost" to renew.
_NEITHER_KEY = [{}, {"message": "Bad Gateway"}]
_NEITHER_KEY_IDS = ["empty-object", "unrelated-key"]


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", _NEITHER_KEY, ids=_NEITHER_KEY_IDS)
async def test_renew_turns_a_body_with_neither_result_nor_error_into_ws_lease_error(
    payload: dict[str, Any],
) -> None:
    session = FakeSession([_OK, payload])
    lease = _make_lease(session)
    await lease.acquire(5, stop=asyncio.Event())

    with pytest.raises(WsLeaseError, match="bad body") as caught:
        await lease.renew()

    assert caught.value.status is None
    # A fault is no verdict: the local view of ownership is left as it was.
    assert lease.owns() is True


@pytest.mark.asyncio
async def test_renew_still_reads_a_null_result_as_lost_ownership() -> None:
    # The check keys on presence: {"result": null} has the key, so it stays a verdict.
    session = FakeSession([_OK, {"result": None}])
    lease = _make_lease(session)
    await lease.acquire(5, stop=asyncio.Event())

    assert await lease.renew() is False  # did not raise
    assert lease.owns() is False


@pytest.mark.asyncio
async def test_run_renewal_tolerates_one_empty_body_then_keeps_renewing(monkeypatch) -> None:
    # One {} counts as one fault toward the 3. It used to read as ownership lost and fence at
    # once. Three renewals run; the fourth sleep is a graceful-shutdown cancel, which ends the
    # loop without on_lost.
    session = FakeSession([{}, {"result": 1}, {"result": 1}])
    lease = _make_lease(session, renew_ms=10_000)  # max = 30_000 // 10_000 = 3
    sleeps = {"n": 0}

    async def _sleep_then_cancel(delay: float) -> None:
        sleeps["n"] += 1
        if sleeps["n"] > 3:
            raise asyncio.CancelledError
        await _no_sleep(delay)

    monkeypatch.setattr("ws_lease.asyncio.sleep", _sleep_then_cancel)
    reasons = _spy_fences(monkeypatch)

    fired = {"n": 0}

    def _on_lost() -> None:
        fired["n"] += 1

    with pytest.raises(asyncio.CancelledError):
        await lease.run_renewal(_on_lost)

    assert len(session.sent) == 3  # the {} did not end the loop
    assert fired["n"] == 0
    assert reasons == []


@pytest.mark.asyncio
async def test_run_renewal_fences_after_three_empty_bodies_as_unreachable(monkeypatch) -> None:
    # Three {} in a row span the TTL like three 503s: upstash_unreachable, never the
    # ownership_lost an unchecked {} used to give on the first one.
    session = FakeSession([{}, {}, {}, {"result": 1}, {"result": 1}])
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


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", _NEITHER_KEY, ids=_NEITHER_KEY_IDS)
async def test_acquire_waits_on_a_body_with_neither_result_nor_error(
    lease_wait, payload: dict[str, Any]
) -> None:
    # Read as a verdict, {} was "held by another generation": a held poll, with no error line
    # and no Sentry event. It is an error poll now: one warning, one event, and the held
    # deadline stays shut.
    session = FakeSession([payload, _OK])
    lease = _make_lease(session)

    assert await lease.acquire(60, stop=lease_wait.stop) is True

    assert lease.owns() is True
    assert len(session.sent) == 2
    assert lease_wait.pauses == [0.5]
    assert lease_wait.limiter.warning.call_count == 1
    warning = lease_wait.limiter.warning.call_args.kwargs
    assert (warning["scope"], warning["kind"]) == ("ws_lease", "acquire_error")
    assert warning["extra"]["error_polls"] == 1
    assert warning["extra"]["status"] is None
    assert "bad body" in warning["extra"]["err"]
    ((message, kwargs),) = lease_wait.messages
    assert message == _OUTAGE_MESSAGE
    assert kwargs["tags"] == {"component": "ws_lease", "reason": "acquire_upstash_error"}


@pytest.mark.asyncio
async def test_release_returns_false_on_a_body_with_neither_result_nor_error(
    service_log_records,
) -> None:
    session = FakeSession([_OK, {}])
    lease = _make_lease(session)
    await lease.acquire(5, stop=asyncio.Event())

    assert await lease.release() is False  # did not raise

    assert lease.owns() is False
    (failed,) = [
        r for r in service_log_records if r.getMessage().startswith("ws lease release failed")
    ]
    assert "bad body" in failed.err
