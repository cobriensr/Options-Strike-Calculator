"""Unit tests for src/health.py — Phase 3.1 (H3) startup grace.

Phase 3 of the uw-stream-hardening spec extended ``/healthz`` so the
container survives a UW outage at deploy time: when no message has ever
arrived AND the process is younger than ``HEALTH_STARTUP_GRACE_S``,
return 200 ``starting`` regardless of ``ws_connected``.

Without this, Railway's container restart-loop can kill the daemon
forever — the first connect never completes during the upstream outage,
``/healthz`` reports 503, the orchestrator restarts, and the cycle
repeats.
"""

from __future__ import annotations

import hmac
import json
import logging
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import patch

import asyncpg.exceptions
import pytest
from aiohttp.test_utils import TestClient, TestServer

import auth
import handlers.base
import memory_stats
import socket_stats
from config import Settings, settings
from health import (
    HEALTH_STARTUP_GRACE_S,
    _client_ip,
    _is_trading_hours,
    build_app,
    healthz,
    metrics,
)
from logger_setup import RateLimitedLogger
from state import state

# What the memory readers return in every test (see ``_isolated_memory``).
_RSS_BYTES = 123_456_789
_CGROUP_BYTES = 300_000_000


@pytest.fixture(autouse=True)
def _isolated_memory(monkeypatch):
    """Fixed memory readings, so no test depends on the host.

    ``memory_stats``'s readers open ``/proc`` and the cgroup, which answer
    differently on Linux and on Windows. Replacing them, at the module
    ``/metrics`` reads them from, pins the ``memory`` object. The readers' own
    behaviour is in test_memory_stats.py. The gauge registry starts empty in
    every test by conftest's autouse fixture.
    """
    monkeypatch.setattr(memory_stats, "read_rss_bytes", lambda: _RSS_BYTES)
    monkeypatch.setattr(memory_stats, "read_cgroup_bytes", lambda: _CGROUP_BYTES)


@pytest.fixture(autouse=True)
def _reset_state():
    """Snapshot + restore the state singleton around each test."""
    snapshot = (
        state.started_at,
        state.ws_connected,
        state.last_message_ts,
    )
    yield
    state.started_at, state.ws_connected, state.last_message_ts = snapshot


async def _read_json(resp) -> dict:
    """Pull the JSON body out of an aiohttp Response without a server."""
    body = resp.body
    if isinstance(body, (bytes, bytearray)):
        return json.loads(body.decode())
    return json.loads(body)


async def test_healthz_returns_200_during_startup_grace():
    """Within HEALTH_STARTUP_GRACE_S of start, no message + no WS → 200."""
    state.started_at = datetime.now(UTC) - timedelta(seconds=60)
    state.ws_connected = False
    state.last_message_ts = None

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body == {"status": "starting"}


async def test_healthz_falls_back_to_503_after_grace_expires():
    """Past HEALTH_STARTUP_GRACE_S with no message and no WS → 503."""
    # 6 minutes ago — well past the 300s grace window.
    state.started_at = datetime.now(UTC) - timedelta(seconds=HEALTH_STARTUP_GRACE_S + 60)
    state.ws_connected = False
    state.last_message_ts = None

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 503
    assert body == {"status": "ws_disconnected"}


async def test_healthz_ws_connected_no_message_during_grace_returns_starting():
    """During grace, a successfully-connected WS that hasn't yielded a
    message yet still reports ``starting`` (not ``ok``) so dashboards
    can distinguish "joined but silent" from "data flowing".
    """
    state.started_at = datetime.now(UTC) - timedelta(seconds=10)
    state.ws_connected = True
    state.last_message_ts = None

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body == {"status": "starting"}


async def test_healthz_ws_connected_no_message_post_grace_is_no_messages(monkeypatch):
    """Past grace, IN TRADING HOURS, WS connected but never received a
    message → 503 with the existing ``no_messages`` status preserved.
    """
    monkeypatch.setattr("health._is_trading_hours", lambda _now: True)
    state.started_at = datetime.now(UTC) - timedelta(seconds=HEALTH_STARTUP_GRACE_S + 60)
    state.ws_connected = True
    state.last_message_ts = None

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 503
    assert body == {"status": "no_messages"}


async def test_healthz_returns_ok_when_recent_message():
    """Steady state: WS connected and a message arrived within
    HEALTH_STALE_AFTER → 200 ``ok``.
    """
    state.started_at = datetime.now(UTC) - timedelta(hours=1)
    state.ws_connected = True
    state.last_message_ts = datetime.now(UTC) - timedelta(seconds=5)

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body == {"status": "ok"}


async def test_healthz_returns_stale_when_message_gap_too_large(monkeypatch):
    """In trading hours: last message older than HEALTH_STALE_AFTER → 503."""
    monkeypatch.setattr("health._is_trading_hours", lambda _now: True)
    state.started_at = datetime.now(UTC) - timedelta(hours=1)
    state.ws_connected = True
    state.last_message_ts = datetime.now(UTC) - timedelta(minutes=10)

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 503
    assert body == {"status": "stale"}


async def test_healthz_market_closed_no_message_is_healthy(monkeypatch):
    """OUTSIDE trading hours, a connected socket with no message is
    healthy — the upstream channels are legitimately silent overnight /
    on weekends, so we must NOT 503 (which would restart-loop the daemon
    if a healthcheckPath were wired up).
    """
    monkeypatch.setattr("health._is_trading_hours", lambda _now: False)
    state.started_at = datetime.now(UTC) - timedelta(seconds=HEALTH_STARTUP_GRACE_S + 60)
    state.ws_connected = True
    state.last_message_ts = None

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body == {"status": "ok_market_closed"}


async def test_healthz_market_closed_stale_is_healthy(monkeypatch):
    """Outside trading hours, a stale last-message gap is expected, not a
    failure → 200.
    """
    monkeypatch.setattr("health._is_trading_hours", lambda _now: False)
    state.started_at = datetime.now(UTC) - timedelta(hours=1)
    state.ws_connected = True
    state.last_message_ts = datetime.now(UTC) - timedelta(minutes=30)

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body == {"status": "ok_market_closed"}


async def test_healthz_disconnected_is_503_even_when_market_closed(monkeypatch):
    """ws_disconnected is always unhealthy — the market-closed allowance
    only relaxes the data-flow checks, never the connection check.
    """
    monkeypatch.setattr("health._is_trading_hours", lambda _now: False)
    state.started_at = datetime.now(UTC) - timedelta(hours=1)
    state.ws_connected = False
    state.last_message_ts = datetime.now(UTC) - timedelta(minutes=30)

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 503
    assert body == {"status": "ws_disconnected"}


async def test_healthz_ok_when_recent_message_even_if_market_closed(monkeypatch):
    """Recent data == healthy regardless of clock; the trading-hours gate
    is only consulted when there's no recent message.
    """
    monkeypatch.setattr("health._is_trading_hours", lambda _now: False)
    state.started_at = datetime.now(UTC) - timedelta(hours=1)
    state.ws_connected = True
    state.last_message_ts = datetime.now(UTC) - timedelta(seconds=5)

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body == {"status": "ok"}


async def test_healthz_partial_outage_one_shard_up_is_200(monkeypatch):
    """Partial outage: one shard down, one up → ws_any_connected True → 200.

    With N sharded sockets a single shard mid-reconnect is routine. /healthz
    gates on ws_any_connected, so it must NOT flap the daemon red while another
    shard is still streaming data.
    """
    monkeypatch.setattr("health._is_trading_hours", lambda _now: True)
    state.started_at = datetime.now(UTC) - timedelta(seconds=HEALTH_STARTUP_GRACE_S + 60)
    state.connections = {}
    state.set_connection("conn0", False)  # one shard mid-reconnect
    state.set_connection("conn1", True)  # the rest still up
    state.last_message_ts = datetime.now(UTC) - timedelta(seconds=5)

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body == {"status": "ok"}


async def test_healthz_all_shards_down_is_503(monkeypatch):
    """Total outage: every shard down → ws_any_connected False → 503.

    Only when NO shard is up does /healthz report ws_disconnected.
    """
    monkeypatch.setattr("health._is_trading_hours", lambda _now: True)
    state.started_at = datetime.now(UTC) - timedelta(seconds=HEALTH_STARTUP_GRACE_S + 60)
    state.connections = {}
    state.set_connection("conn0", False)
    state.set_connection("conn1", False)
    state.last_message_ts = None

    resp = await healthz(None)  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 503
    assert body == {"status": "ws_disconnected"}


# ── _is_trading_hours ────────────────────────────────────────


def test_is_trading_hours_true_midday_weekday():
    # 2026-05-28 is a Thursday. 15:00 UTC → 11:00 ET (EDT) → in RTH.
    assert _is_trading_hours(datetime(2026, 5, 28, 15, 0, tzinfo=UTC)) is True


def test_is_trading_hours_false_overnight_weekday():
    # 2026-05-28 06:00 UTC → 02:00 ET → outside RTH.
    assert _is_trading_hours(datetime(2026, 5, 28, 6, 0, tzinfo=UTC)) is False


def test_is_trading_hours_false_weekend():
    # 2026-05-30 is a Saturday. 15:00 UTC → 11:00 ET but weekend.
    assert _is_trading_hours(datetime(2026, 5, 30, 15, 0, tzinfo=UTC)) is False


def test_is_trading_hours_false_after_close():
    # 2026-05-28 (Thu) 20:30 UTC → 16:30 ET → past the 16:15 close.
    assert _is_trading_hours(datetime(2026, 5, 28, 20, 30, tzinfo=UTC)) is False


# ── /metrics auth gate ───────────────────────────────────────

_TOKEN = "expected-token"
_UNAUTHORIZED = {"error": "unauthorized"}


_PEER = "203.0.113.9"


class _StubRequest:
    """Minimal stand-in for aiohttp.web.Request — `metrics()` only
    consults ``request.headers.get(name, default)`` and ``request.remote``
    (the socket's peer address, or None when the transport has none).
    """

    def __init__(self, headers: dict[str, str] | None = None, remote: str | None = _PEER):
        self.headers = headers or {}
        self.remote = remote


@pytest.fixture
def _restore_metrics_token():
    saved = settings.internal_metrics_token
    yield
    settings.internal_metrics_token = saved


@pytest.fixture(autouse=True)
def _no_metrics_error_reported_yet(monkeypatch):
    """A refused request files an ERROR once per 10 minutes, process-wide; start every
    test with none filed, so no test depends on the order the others ran in."""
    monkeypatch.setattr(auth, "_last_error_at", dict.fromkeys(auth.REASONS))


@pytest.fixture
def metrics_warnings(monkeypatch) -> list[str]:
    """Capture ``health.log.warning`` messages and reset the log-once flag.

    The project logger sets ``propagate=False``, so ``caplog`` never sees
    its records. Patching the bound ``log.warning`` is the direct contract
    check (as in ``test_handlers._record_warnings``).
    """
    import health as health_mod

    captured: list[str] = []

    def _warning(msg, *args, **_kwargs):
        captured.append(msg % args if args else msg)

    monkeypatch.setattr(health_mod.log, "warning", _warning)
    monkeypatch.setattr(health_mod, "_metrics_token_unset_logged", False)
    return captured


async def test_metrics_refuses_when_token_unset(_restore_metrics_token, metrics_warnings):
    """No INTERNAL_METRICS_TOKEN → 401 with the refusal body and none of
    the metrics fields, plus a warning that names the variable.
    """
    settings.internal_metrics_token = ""
    resp = await metrics(_StubRequest())  # type: ignore[arg-type]

    assert resp.status == 401
    assert await _read_json(resp) == _UNAUTHORIZED
    assert len(metrics_warnings) == 1
    assert "INTERNAL_METRICS_TOKEN" in metrics_warnings[0]


async def test_metrics_refuses_empty_header_when_token_unset(
    _restore_metrics_token, metrics_warnings
):
    """An empty X-Metrics-Token header never matches an unset token."""
    settings.internal_metrics_token = ""
    resp = await metrics(
        _StubRequest({"X-Metrics-Token": ""}),  # type: ignore[arg-type]
    )

    assert resp.status == 401
    assert await _read_json(resp) == _UNAUTHORIZED


async def test_metrics_unset_token_warning_logs_once(_restore_metrics_token, metrics_warnings):
    """Repeated requests with the token unset all get 401, but the warning
    is written once per process, not once per request.
    """
    settings.internal_metrics_token = ""
    for _ in range(3):
        resp = await metrics(_StubRequest())  # type: ignore[arg-type]
        assert resp.status == 401

    assert len(metrics_warnings) == 1


async def test_metrics_requires_token_when_configured(_restore_metrics_token, metrics_warnings):
    """With INTERNAL_METRICS_TOKEN set, a request without the
    X-Metrics-Token header is rejected 401, and the one warning says the header
    was missing and who sent the request.
    """
    settings.internal_metrics_token = _TOKEN
    resp = await metrics(_StubRequest())  # type: ignore[arg-type]

    assert resp.status == 401
    assert await _read_json(resp) == _UNAUTHORIZED
    assert len(metrics_warnings) == 1
    assert "missing" in metrics_warnings[0]
    assert _PEER in metrics_warnings[0]


async def test_metrics_rejects_wrong_token(_restore_metrics_token, metrics_warnings):
    """With INTERNAL_METRICS_TOKEN set, a mismatched header is rejected 401, with
    one warning that says the header was wrong and who sent the request."""
    settings.internal_metrics_token = _TOKEN
    resp = await metrics(
        _StubRequest({"X-Metrics-Token": "wrong"}),  # type: ignore[arg-type]
    )

    assert resp.status == 401
    assert await _read_json(resp) == _UNAUTHORIZED
    assert len(metrics_warnings) == 1
    assert "wrong" in metrics_warnings[0]
    assert _PEER in metrics_warnings[0]


async def test_metrics_rejects_non_ascii_token_with_401(_restore_metrics_token, metrics_warnings):
    """aiohttp decodes header bytes as UTF-8 with surrogateescape, so a
    header can carry non-ASCII text. It is a 401 like any other mismatch.
    """
    settings.internal_metrics_token = _TOKEN
    for value in ("tökén", "\udcff"):
        resp = await metrics(
            _StubRequest({"X-Metrics-Token": value}),  # type: ignore[arg-type]
        )
        assert resp.status == 401
        assert await _read_json(resp) == _UNAUTHORIZED


async def test_metrics_accepts_matching_token(_restore_metrics_token, metrics_warnings):
    """With INTERNAL_METRICS_TOKEN set, a matching header gets the JSON."""
    settings.internal_metrics_token = _TOKEN
    resp = await metrics(
        _StubRequest({"X-Metrics-Token": _TOKEN}),  # type: ignore[arg-type]
    )
    body = await _read_json(resp)

    assert resp.status == 200
    assert {"uptime_seconds", "ws_connected", "channels", "handlers", "sockets"} <= body.keys()
    assert metrics_warnings == []


# ── /metrics: reporting a refused request ───────────────────


@pytest.mark.parametrize(
    ("headers", "remote", "expected"),
    [
        ({"X-Real-IP": "198.51.100.4", "X-Forwarded-For": "192.0.2.1"}, _PEER, "198.51.100.4"),
        ({"X-Real-IP": "  198.51.100.4 \t"}, _PEER, "198.51.100.4"),
        ({"X-Real-IP": "   ", "X-Forwarded-For": "192.0.2.1"}, _PEER, "192.0.2.1"),
        ({"X-Real-IP": "", "X-Forwarded-For": "192.0.2.1"}, _PEER, "192.0.2.1"),
        # The whole value, not its first hop: a caller can put anything there.
        (
            {"X-Forwarded-For": "10.9.9.9, 192.0.2.1, 198.51.100.4"},
            _PEER,
            "10.9.9.9, 192.0.2.1, 198.51.100.4",
        ),
        ({"X-Forwarded-For": "   "}, _PEER, _PEER),
        ({}, _PEER, _PEER),
        ({}, None, "unknown"),
        ({"X-Real-IP": " "}, None, "unknown"),
    ],
    ids=[
        "real-ip-wins",
        "real-ip-stripped",
        "blank-real-ip-falls-through",
        "empty-real-ip-falls-through",
        "forwarded-for-whole-value",
        "blank-forwarded-for-falls-through",
        "peer",
        "no-peer",
        "blank-real-ip-no-peer",
    ],
)
def test_client_ip_prefers_real_ip_then_forwarded_for_then_the_peer(headers, remote, expected):
    assert _client_ip(_StubRequest(headers, remote)) == expected  # type: ignore[arg-type]


@pytest.mark.parametrize("header", ["X-Real-IP", "X-Forwarded-For"])
def test_client_ip_is_cut_at_200_characters(header):
    """A caller picks both headers, so neither is logged at any length."""
    assert _client_ip(_StubRequest({header: "9" * 5_000})) == "9" * 200  # type: ignore[arg-type]
    assert _client_ip(_StubRequest({header: "9" * 200})) == "9" * 200  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("headers", "reason"),
    [({}, "missing"), ({"X-Metrics-Token": "wrong"}, "wrong"), ({"X-Metrics-Token": ""}, "wrong")],
    ids=["no-header", "wrong-token", "empty-header"],
)
async def test_a_refused_request_is_reported_with_its_client_and_reason(
    _restore_metrics_token, metrics_warnings, headers, reason
):
    settings.internal_metrics_token = _TOKEN
    with patch("health.report_mismatch") as report:
        resp = await metrics(
            _StubRequest({**headers, "X-Real-IP": "198.51.100.4"}),  # type: ignore[arg-type]
        )

    assert resp.status == 401
    report.assert_called_once_with("198.51.100.4", reason)


async def test_an_accepted_request_is_not_reported(_restore_metrics_token, metrics_warnings):
    settings.internal_metrics_token = _TOKEN
    with patch("health.report_mismatch") as report:
        resp = await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]

    assert resp.status == 200
    report.assert_not_called()


@pytest.mark.parametrize("headers", [{}, {"X-Metrics-Token": ""}, {"X-Metrics-Token": "anything"}])
async def test_an_unset_token_keeps_its_behaviour_and_reports_no_mismatch(
    _restore_metrics_token, metrics_warnings, headers
):
    """Unset: 401 for everyone, one warning per process naming the variable, and no
    failed-check report: there is no token a request could have got wrong."""
    settings.internal_metrics_token = ""
    with patch("health.report_mismatch") as report:
        for _ in range(3):
            resp = await metrics(_StubRequest(headers))  # type: ignore[arg-type]
            assert resp.status == 401

    report.assert_not_called()
    assert len(metrics_warnings) == 1
    assert "INTERNAL_METRICS_TOKEN" in metrics_warnings[0]


@pytest.mark.parametrize(
    ("configured", "headers"),
    [
        ("", {}),
        (_TOKEN, {}),
        (_TOKEN, {"X-Metrics-Token": "wrong"}),
        (_TOKEN, {"X-Metrics-Token": "\udcff"}),
    ],
    ids=["unset", "missing", "wrong", "non-ascii"],
)
async def test_every_refusal_is_the_same_401_bytes(
    _restore_metrics_token, metrics_warnings, configured, headers
):
    """What the caller sees is unchanged by the reporting: status, content type, body."""
    settings.internal_metrics_token = configured

    resp = await metrics(_StubRequest(headers))  # type: ignore[arg-type]

    assert resp.status == 401
    assert resp.content_type == "application/json"
    assert resp.body == b'{"error": "unauthorized"}'


async def test_the_token_is_compared_in_constant_time_on_bytes(
    _restore_metrics_token, metrics_warnings
):
    """A str with non-ASCII characters makes compare_digest raise; bytes do not."""
    settings.internal_metrics_token = _TOKEN
    with patch("health.hmac.compare_digest", wraps=hmac.compare_digest) as compare:
        await metrics(_StubRequest({"X-Metrics-Token": "tökén"}))  # type: ignore[arg-type]

    compare.assert_called_once()
    assert all(isinstance(arg, bytes) for arg in compare.call_args.args)


async def test_a_refusal_logs_no_token_and_no_length(
    _restore_metrics_token, service_log_records, monkeypatch
):
    """Nothing the service writes for a refused request holds the configured token, the
    presented one, or the length of either; the reason and the client address are all it adds."""
    configured = "configured-token-" + "c" * 24  # 41 characters
    presented = "presented-credential-" + "p" * 16  # 37 characters
    settings.internal_metrics_token = configured
    monkeypatch.setattr("sentry_setup._sentry_enabled", False)

    resp = await metrics(
        _StubRequest({"X-Metrics-Token": presented, "X-Real-IP": "198.51.100.4"})  # type: ignore[arg-type]
    )

    assert resp.status == 401
    assert [r.levelno for r in service_log_records] == [logging.WARNING, logging.ERROR]
    for record in service_log_records:
        everything = " ".join(
            [record.getMessage(), str(record.args), str(record.__dict__.get("context", ""))]
        ).replace("198.51.100.4", "")
        assert configured not in everything
        assert presented not in everything
        assert "41" not in everything
        assert "37" not in everything


def test_settings_boot_without_metrics_token(monkeypatch):
    """Settings constructs with INTERNAL_METRICS_TOKEN absent: the token
    defaults empty, so the service boots and only /metrics refuses.
    """
    monkeypatch.delenv("INTERNAL_METRICS_TOKEN", raising=False)
    s = Settings(
        _env_file=None,  # type: ignore[call-arg]
        database_url="postgresql://test",
        uw_api_key="test",
        kv_rest_api_url="https://test.upstash.io",
        kv_rest_api_token="test-token",
    )

    assert s.internal_metrics_token == ""


# ── Routing through build_app() ──────────────────────────────


@pytest.fixture
async def app_client():
    """The real aiohttp app on a loopback test server."""
    async with TestClient(TestServer(build_app())) as client:
        yield client


@pytest.mark.parametrize("token", ["", _TOKEN])
async def test_healthz_route_needs_no_header(app_client, _restore_metrics_token, token):
    """/healthz answers without an X-Metrics-Token header whether or not
    the metrics token is configured.
    """
    settings.internal_metrics_token = token
    state.started_at = datetime.now(UTC) - timedelta(seconds=60)
    state.last_message_ts = None

    resp = await app_client.get("/healthz")

    assert resp.status == 200
    assert await resp.json() == {"status": "starting"}


async def test_metrics_route_requires_header(app_client, _restore_metrics_token, metrics_warnings):
    """Through the app's router: no header → 401, matching header → 200."""
    settings.internal_metrics_token = _TOKEN

    missing = await app_client.get("/metrics")
    assert missing.status == 401
    assert await missing.json() == _UNAUTHORIZED

    ok = await app_client.get("/metrics", headers={"X-Metrics-Token": _TOKEN})
    assert ok.status == 200
    assert "handlers" in await ok.json()


async def test_metrics_route_refuses_when_token_unset(
    app_client, _restore_metrics_token, metrics_warnings
):
    """Through the app's router with the token unset: 401 even for a
    request carrying an empty header.
    """
    settings.internal_metrics_token = ""

    resp = await app_client.get("/metrics", headers={"X-Metrics-Token": ""})

    assert resp.status == 401
    assert await resp.json() == _UNAUTHORIZED
    assert len(metrics_warnings) == 1


# ── /metrics shape: channels vs handlers (E5) ────────────────


@pytest.fixture
def _isolated_channel_handler_state():
    """Run against empty channel/handler maps, then restore the originals."""
    saved_channels = dict(state.channels)
    saved_handlers = dict(state.handlers)
    state.channels.clear()
    state.handlers.clear()
    yield
    state.channels.clear()
    state.channels.update(saved_channels)
    state.handlers.clear()
    state.handlers.update(saved_handlers)


def _net_flow_rows(n: int) -> list[tuple]:
    """``n`` made-up rows as ``NetFlowHandler._flush`` reads them, a second apart.

    The handler groups each row by ticker and millisecond, compares its four amounts and
    takes its ``ts`` for the write mark, so each row is full width with real values.
    """
    from handlers.net_flow import _COLUMNS

    first = datetime(2026, 12, 11, 14, 30, tzinfo=UTC)
    values = {
        "net_call_prem": Decimal("1716.00"),
        "net_call_vol": 6,
        "net_put_prem": Decimal("1990.00"),
        "net_put_vol": 17,
        "raw_payload": {},
    }
    return [
        tuple(
            {"ticker": "SPY", "ts": first + timedelta(seconds=i), **values}[name]
            for name in _COLUMNS
        )
        for i in range(n)
    ]


async def test_metrics_reports_handler_counters_under_handlers(
    monkeypatch, _restore_metrics_token, _isolated_channel_handler_state
):
    """The real shared NetFlowHandler's counters increment through the base
    Handler paths and surface under ``handlers`` keyed by the family name,
    while ``channels`` carries only real channels' subscription fields.
    """
    import db
    from handlers.net_flow import NetFlowHandler

    skipped: list[tuple] = []

    async def _one_conflict_skip(*, rows, **_kwargs) -> set[tuple]:
        skipped.extend(rows[-1:])
        return {(row[0], row[1]) for row in rows[:-1]}

    async def _read_the_skipped_row_back(*_args) -> list[dict]:
        # Stored with equal amounts, so it is a repeat and nothing more is written.
        from handlers.net_flow import _COLUMNS

        return [dict(zip(_COLUMNS, row, strict=True)) for row in skipped]

    monkeypatch.setattr(db, "bulk_insert_returning_keys", _one_conflict_skip)
    monkeypatch.setattr(db, "fetch", _read_the_skipped_row_back)
    monkeypatch.setattr(settings, "ws_queue_size", 1)
    monkeypatch.setattr(settings, "ws_backpressure_policy", "drop_newest")
    # Two flushes, 0.25 s and 1.5 s by the handlers.base clock (only that module's
    # ``time`` name is replaced, so asyncio's clock is untouched).
    ticks = iter([10.0, 10.25, 20.0, 21.5])
    monkeypatch.setattr(handlers.base, "time", SimpleNamespace(monotonic=lambda: next(ticks)))
    settings.internal_metrics_token = _TOKEN

    state.channel("net_flow:TSLA").subscribed = True
    h = NetFlowHandler()
    await h.enqueue({"seq": 1})  # queue_depth 1
    await h.enqueue({"seq": 2})  # queue full → drop_newest → drop_count 1
    await h._safe_flush(_net_flow_rows(3))  # attempted 3, written 2

    async def _statement_cancelled(**_kwargs) -> set[tuple]:
        # 57014, not a TimeoutError: an outage error starts the flush hold on this handler,
        # which keeps the batch and retries it, so nothing would be lost.
        raise asyncpg.exceptions.QueryCanceledError("canceling statement due to statement timeout")

    monkeypatch.setattr(db, "bulk_insert_returning_keys", _statement_cancelled)
    await h._safe_flush(_net_flow_rows(2))  # attempted 5, written 2, lost 2

    resp = await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body["handlers"] == {
        "net_flow": {
            "queue_depth": 1,
            "drop_count": 1,
            "write_attempted": 5,
            "write_count": 2,
            "lost_rows": 2,
            "dupes_dropped": 0,
            "single_copy": 0,
            "mirror_frames_dropped": 0,
            "filtered": 0,
            "bad_stamps": 0,
            "shape_rejects": 0,
            "flushes": 2,  # the successful and the failed flush both count
            "flush_rows": 5,
            "flush_seconds": 1.75,
            "same_ms_kept": 0,
            "same_ms_repeats": 1,  # the skipped row, read back as stored
            "same_ms_lost": 0,
            "interval_flush_max_s": 1.5,
            "interval_batch_max": 3,
            "interval_queue_hwm": 1,
            "held_rows": 0,
            "held_since": None,
            "held_retries": 0,
        },
    }
    assert body["channels"] == {
        "net_flow:TSLA": {"subscribed": True, "last_message_ts": None},
    }
    assert "net_flow" not in body["channels"]


async def test_metrics_reports_the_redundant_socket_dedupe_counters(
    _restore_metrics_token, _isolated_channel_handler_state
):
    """``dupes_dropped`` and ``single_copy`` sit beside the drop counters, per
    handler, and a dropped duplicate does not count as a backpressure drop.
    """
    import copy

    from handlers.option_trades import OptionTradesHandler

    settings.internal_metrics_token = _TOKEN
    h = OptionTradesHandler()
    trade = {"id": "8f8a2c3b-1234-4567-89ab-cdef01234567"}
    await h.enqueue(trade)
    await h.enqueue(copy.deepcopy(trade))
    await h.enqueue(copy.deepcopy(trade))
    state.handler("option_trades").single_copy = 7  # as a retired generation would add

    body = await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )

    row = body["handlers"]["option_trades"]
    assert row["dupes_dropped"] == 2
    assert row["single_copy"] == 7
    assert row["queue_depth"] == 1
    assert row["drop_count"] == 0


async def test_metrics_reports_the_shadow_comparisons_dropped_frames(
    _restore_metrics_token, _isolated_channel_handler_state
):
    """The mirror's frames that a full shadow queue dropped, on ``net_flow``'s row."""
    settings.internal_metrics_token = _TOKEN
    state.handler("net_flow").mirror_frames_dropped = 3  # as the mirror's connector would

    body = await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )

    assert body["handlers"]["net_flow"]["mirror_frames_dropped"] == 3
    assert body["handlers"]["net_flow"]["drop_count"] == 0


async def test_metrics_reports_filtered_beside_the_drop_counters(
    _restore_metrics_token, _isolated_channel_handler_state, monkeypatch
):
    """``filtered`` counts GEX frames discarded before the queue. It shows in
    the handler's row and is not a backpressure drop, so ``drop_count`` stays 0.
    """
    from datetime import date

    from handlers.gex_strike_expiry import GexStrikeExpiryHandler

    monkeypatch.setattr("handlers.gex_strike_expiry._today_et", lambda: date(2026, 5, 1))
    settings.internal_metrics_token = _TOKEN
    h = GexStrikeExpiryHandler()
    await h.enqueue({"ticker": "SPY", "expiry": "2026-05-08"})
    await h.enqueue({"ticker": "SPY", "expiry": "2026-05-15"})
    await h.enqueue({"ticker": "SPY", "expiry": "2026-05-01"})

    body = await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )

    row = body["handlers"]["gex_strike_expiry"]
    assert row["filtered"] == 2
    assert row["queue_depth"] == 1
    assert row["drop_count"] == 0


async def test_metrics_reports_bad_stamps_per_handler_beside_the_other_counters(
    _restore_metrics_token, _isolated_channel_handler_state
):
    """``bad_stamps`` is each handler's own count of rows dropped for a bad timestamp.
    Both rows are non-zero so a row that reads another handler's field, or another
    counter, fails: ``filtered`` and ``drop_count`` are different on purpose.
    """
    from handlers.net_flow import NetFlowHandler
    from handlers.off_lit_trades import OffLitTradesHandler

    settings.internal_metrics_token = _TOKEN
    NetFlowHandler()
    OffLitTradesHandler()
    state.handler("net_flow").bad_stamps = 12
    state.handler("net_flow").filtered = 5
    state.handler("off_lit_trades").bad_stamps = 3
    state.handler("off_lit_trades").drop_count = 8

    body = await _metrics_body()

    net_flow = body["handlers"]["net_flow"]
    off_lit = body["handlers"]["off_lit_trades"]
    assert (net_flow["bad_stamps"], net_flow["filtered"], net_flow["drop_count"]) == (12, 5, 0)
    assert (off_lit["bad_stamps"], off_lit["filtered"], off_lit["drop_count"]) == (3, 0, 8)


async def test_metrics_reports_shape_rejects_per_handler_beside_the_other_counters(
    _restore_metrics_token, _isolated_channel_handler_state
):
    """``shape_rejects`` is each handler's own count of payloads dropped for a field of the
    wrong type. Both rows are non-zero and differ, with ``bad_stamps`` and ``drop_count`` set
    to other numbers, so a row that reads another handler's field, or another counter, fails.
    """
    from handlers.futures_trades import FuturesTradesHandler
    from handlers.off_lit_trades import OffLitTradesHandler

    settings.internal_metrics_token = _TOKEN
    OffLitTradesHandler()
    FuturesTradesHandler()
    state.handler("off_lit_trades").shape_rejects = 4
    state.handler("off_lit_trades").bad_stamps = 9
    state.handler("futures_trades").shape_rejects = 6
    state.handler("futures_trades").drop_count = 2

    body = await _metrics_body()

    off_lit = body["handlers"]["off_lit_trades"]
    futures = body["handlers"]["futures_trades"]
    assert (off_lit["shape_rejects"], off_lit["bad_stamps"], off_lit["drop_count"]) == (4, 9, 0)
    assert (futures["shape_rejects"], futures["bad_stamps"], futures["drop_count"]) == (6, 0, 2)


async def test_metrics_reports_the_same_ms_counters_per_handler(
    _restore_metrics_token, _isolated_channel_handler_state
):
    """``same_ms_kept``, ``same_ms_repeats`` and ``same_ms_lost`` are read from each
    handler's own ``HandlerMetrics``. The three values differ, so a row that reads one
    count under another's name fails, and a second handler shows its own zeros.
    """
    from handlers.net_flow import NetFlowHandler
    from handlers.off_lit_trades import OffLitTradesHandler

    settings.internal_metrics_token = _TOKEN
    NetFlowHandler()
    OffLitTradesHandler()
    counts = state.handler("net_flow")
    counts.same_ms_kept, counts.same_ms_repeats, counts.same_ms_lost = 7, 11, 2

    body = await _metrics_body()

    net_flow = body["handlers"]["net_flow"]
    off_lit = body["handlers"]["off_lit_trades"]
    names = ("same_ms_kept", "same_ms_repeats", "same_ms_lost")
    assert [net_flow[name] for name in names] == [7, 11, 2]
    assert [off_lit[name] for name in names] == [0, 0, 0]


async def test_metrics_reports_the_flush_stats_and_both_queue_high_waters(
    monkeypatch, _restore_metrics_token, _isolated_channel_handler_state
):
    """Each handler row carries the flush stats and its queue high-water, and the
    top level carries the receive-queue high-water. Seconds are rounded to three
    decimals; the high-waters stay at the peak after the queue has drained.
    """
    import db
    from handlers.net_flow import NetFlowHandler

    async def _landed(*, rows, **_kwargs) -> set[tuple]:
        return {(row[0], row[1]) for row in rows}

    monkeypatch.setattr(db, "bulk_insert_returning_keys", _landed)
    ticks = iter([5.0, 5.123456])
    monkeypatch.setattr(handlers.base, "time", SimpleNamespace(monotonic=lambda: next(ticks)))
    monkeypatch.setattr(state, "receive_queue_hwm", 9)
    monkeypatch.setattr(state, "receive_queue_depth", 0)
    settings.internal_metrics_token = _TOKEN

    h = NetFlowHandler()
    for seq in range(4):
        await h.enqueue({"seq": seq})
    while not h.queue.empty():  # the consumer drains it
        h.queue.get_nowait()
        h.queue.task_done()
    await h.enqueue({"seq": 99})
    await h._safe_flush(_net_flow_rows(2))

    body = await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )

    row = body["handlers"]["net_flow"]
    assert row["queue_depth"] == 1
    assert row["interval_queue_hwm"] == 4
    assert row["write_count"] == 2  # the flush landed; a failed one would read 0 here
    assert row["lost_rows"] == 0
    assert row["flushes"] == 1
    assert row["flush_rows"] == 2
    assert row["flush_seconds"] == 0.123
    assert row["interval_flush_max_s"] == 0.123
    assert row["interval_batch_max"] == 2
    assert body["receive_queue_hwm"] == 9
    assert body["receive_queue_depth"] == 0


@pytest.mark.parametrize(
    ("started_ago_s", "connected", "last_msg_ago_s", "expected"),
    [
        (60, False, None, (200, {"status": "starting"})),
        (HEALTH_STARTUP_GRACE_S + 60, False, None, (503, {"status": "ws_disconnected"})),
        (3600, True, 5, (200, {"status": "ok"})),
    ],
)
async def test_healthz_does_not_read_channel_or_handler_state(
    _isolated_channel_handler_state, started_ago_s, connected, last_msg_ago_s, expected
):
    """/healthz output is identical whether the channel/handler maps are empty
    or full of unsubscribed channels, phantom keys, and non-zero counters.
    """
    now = datetime.now(UTC)
    state.started_at = now - timedelta(seconds=started_ago_s)
    state.ws_connected = connected
    state.last_message_ts = (
        None if last_msg_ago_s is None else now - timedelta(seconds=last_msg_ago_s)
    )

    empty_resp = await healthz(None)  # type: ignore[arg-type]
    empty = (empty_resp.status, await _read_json(empty_resp))

    state.channel("net_flow:TSLA").subscribed = False
    state.channel("net_flow").subscribed = False  # legacy phantom shape
    counters = state.handler("net_flow")
    counters.queue_depth, counters.drop_count = 7, 3
    counters.write_attempted, counters.write_count = 100, 90

    populated_resp = await healthz(None)  # type: ignore[arg-type]
    populated = (populated_resp.status, await _read_json(populated_resp))

    assert empty == populated == expected


async def test_metrics_lists_constructed_handler_with_zeroed_counters(
    _restore_metrics_token, _isolated_channel_handler_state
):
    """A handler built at boot shows a zeroed ``handlers`` row before any
    traffic, and constructing it mints no ``channels`` entry.
    """
    from handlers.flow_alerts import FlowAlertsHandler

    settings.internal_metrics_token = _TOKEN
    FlowAlertsHandler()

    body = await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )

    assert body["handlers"] == {
        "flow-alerts": {
            "queue_depth": 0,
            "drop_count": 0,
            "write_attempted": 0,
            "write_count": 0,
            "lost_rows": 0,
            "dupes_dropped": 0,
            "single_copy": 0,
            "mirror_frames_dropped": 0,
            "filtered": 0,
            "bad_stamps": 0,
            "shape_rejects": 0,
            "flushes": 0,
            "flush_rows": 0,
            "flush_seconds": 0.0,
            "same_ms_kept": 0,
            "same_ms_repeats": 0,
            "same_ms_lost": 0,
            "interval_flush_max_s": 0.0,
            "interval_batch_max": 0,
            "interval_queue_hwm": 0,
            "held_rows": 0,
            "held_since": None,
            "held_retries": 0,
        },
    }
    assert body["channels"] == {}


async def test_metrics_reports_held_rows_for_a_holding_handler(
    _restore_metrics_token, _isolated_channel_handler_state
):
    """The three held-row gauges of a ``NightHoldHandler`` show on its row, so rows
    held overnight are never mistaken for rows lost. Another handler's row keeps
    them at their zero values."""
    from handlers.futures_blocks import FuturesBlocksHandler
    from handlers.net_flow import NetFlowHandler

    settings.internal_metrics_token = _TOKEN
    holding = FuturesBlocksHandler()
    NetFlowHandler()
    gauges = state.handler(holding.name)
    gauges.held_rows = 42
    gauges.held_since = "2026-09-10T06:10:00+00:00"
    gauges.held_retries = 3

    body = await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )

    row = body["handlers"]["futures_blocks"]
    assert row["held_rows"] == 42
    assert row["held_since"] == "2026-09-10T06:10:00+00:00"
    assert row["held_retries"] == 3
    other = body["handlers"]["net_flow"]
    assert (other["held_rows"], other["held_since"], other["held_retries"]) == (0, None, 0)


# ── /metrics shape: per-socket counters ──────────────────────


@pytest.fixture
def _isolated_sockets(monkeypatch):
    """Run against an empty socket registry and twin map; monkeypatch restores them."""
    monkeypatch.setattr(socket_stats, "_registry", {})
    monkeypatch.setattr(socket_stats, "_twins", {})


async def test_metrics_reports_each_shards_cumulative_socket_counters_and_twin(
    _restore_metrics_token, _isolated_sockets
):
    """``sockets`` lists every registered shard with its running ``frames``,
    ``trade_frames`` and ``silences`` and the name of its twin, or null for a
    shard with none. The per-minute interval fields stay out of /metrics.
    """
    settings.internal_metrics_token = _TOKEN
    socket_stats.configure([["option_trades:SPY"], ["option_trades:SPY"], ["net_flow:SPY"]])
    for name, frames, trade_frames, silences in (
        ("conn0", 120_000, 100_000, 3),
        ("conn1", 119_000, 99_900, 1),
        ("conn2", 4, 0, 0),
    ):
        stats = socket_stats.get(name)
        stats.frames, stats.trade_frames, stats.silences = frames, trade_frames, silences
        stats.interval_frames = 77  # the minute line's to read and reset

    body = await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )

    assert body["sockets"] == {
        "conn0": {"frames": 120_000, "trade_frames": 100_000, "silences": 3, "twin": "conn1"},
        "conn1": {"frames": 119_000, "trade_frames": 99_900, "silences": 1, "twin": "conn0"},
        "conn2": {"frames": 4, "trade_frames": 0, "silences": 0, "twin": None},
    }


async def test_metrics_sockets_is_empty_until_a_shard_registers(
    _restore_metrics_token, _isolated_sockets
):
    """With no shard registered (before the connectors are built), the block is
    an empty object, not missing and not an error.
    """
    settings.internal_metrics_token = _TOKEN

    body = await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )

    assert body["sockets"] == {}


# ── /metrics shape: memory ───────────────────────────────────


async def _metrics_body() -> dict:
    return await _read_json(
        await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    )


# ── /metrics shape: rollups ──────────────────────────────────


async def test_metrics_body_has_rollups_key(monkeypatch, _restore_metrics_token):
    """``rollups`` maps each pass to the ISO time of its last success; empty before any."""
    settings.internal_metrics_token = _TOKEN
    monkeypatch.setattr(state, "rollup_last_success", {})

    assert (await _metrics_body())["rollups"] == {}

    state.rollup_last_success["net_flow"] = datetime(2026, 12, 14, 15, 1, 5, tzinfo=UTC)
    state.rollup_last_success["trade_volume_evening"] = datetime(2026, 12, 11, 22, 30, tzinfo=UTC)

    assert (await _metrics_body())["rollups"] == {
        "net_flow": "2026-12-14T15:01:05+00:00",
        "trade_volume_evening": "2026-12-11T22:30:00+00:00",
    }


async def test_metrics_reports_memory_in_bytes_with_every_gauge(_restore_metrics_token):
    """``memory`` carries the process and container readings as raw bytes (the
    minute line rounds them to MB) and the gauges that read.
    """
    settings.internal_metrics_token = _TOKEN
    memory_stats.register_gauge("option_trades.dedupe_keys", lambda: 160_000)
    memory_stats.register_gauge("option_trades:SPXW.ticks", lambda: 9_800)

    body = await _metrics_body()

    assert body["memory"] == {
        "rss_bytes": 123_456_789,
        "cgroup_bytes": 300_000_000,
        "gauges": {"option_trades.dedupe_keys": 160_000, "option_trades:SPXW.ticks": 9_800},
    }


async def test_metrics_memory_is_null_not_zero_when_a_reading_is_unavailable(
    monkeypatch, _restore_metrics_token
):
    """Windows, macOS or a container with no cgroup mount: the readers say None,
    and /metrics must not report that as "0 bytes".
    """
    settings.internal_metrics_token = _TOKEN
    monkeypatch.setattr(memory_stats, "read_rss_bytes", lambda: None)
    monkeypatch.setattr(memory_stats, "read_cgroup_bytes", lambda: None)

    body = await _metrics_body()

    assert body["memory"] == {"rss_bytes": None, "cgroup_bytes": None, "gauges": {}}


async def test_metrics_reads_the_memory_gauges_at_request_time(_restore_metrics_token):
    """Each request calls the gauges, so two requests see two sizes (not a value
    cached by the minute reporter).
    """
    settings.internal_metrics_token = _TOKEN
    size = {"keys": 100}
    memory_stats.register_gauge("option_trades.dedupe_keys", lambda: size["keys"])

    first = await _metrics_body()
    size["keys"] = 250
    second = await _metrics_body()

    assert first["memory"]["gauges"] == {"option_trades.dedupe_keys": 100}
    assert second["memory"]["gauges"] == {"option_trades.dedupe_keys": 250}


async def test_a_gauge_that_raises_does_not_fail_the_metrics_request(
    monkeypatch, _restore_metrics_token, service_log_records
):
    """One structure that cannot be sized must not turn /metrics into a 500: the
    gauge is left out and named in one rate-limited warning.
    """
    settings.internal_metrics_token = _TOKEN
    monkeypatch.setattr(memory_stats, "rate_limited_log", RateLimitedLogger())

    def _broken() -> int:
        raise RuntimeError("dict changed size during iteration")

    memory_stats.register_gauge("option_trades:SPY.ticks", _broken)
    memory_stats.register_gauge("option_trades:SPY.chains", lambda: 412)

    resp = await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]
    body = await _read_json(resp)

    assert resp.status == 200
    assert body["memory"]["gauges"] == {"option_trades:SPY.chains": 412}
    assert "handlers" in body  # the rest of the body is whole
    named = [
        r for r in service_log_records if getattr(r, "gauge", None) == "option_trades:SPY.ticks"
    ]
    assert [r.levelname for r in named] == ["WARNING"]


async def test_metrics_route_serves_the_memory_object(
    app_client, _restore_metrics_token, metrics_warnings
):
    """Through the app's router, with the header: the body has ``memory``."""
    settings.internal_metrics_token = _TOKEN
    memory_stats.register_gauge("option_trades.dedupe_keys", lambda: 7)

    resp = await app_client.get("/metrics", headers={"X-Metrics-Token": _TOKEN})

    assert resp.status == 200
    assert (await resp.json())["memory"]["gauges"] == {"option_trades.dedupe_keys": 7}


@pytest.mark.parametrize(
    ("configured", "headers"),
    [(_TOKEN, {}), (_TOKEN, {"X-Metrics-Token": "wrong"}), ("", {"X-Metrics-Token": ""})],
    ids=["no-header", "wrong-token", "token-unset"],
)
async def test_a_refused_metrics_request_reads_no_gauge_and_no_memory_file(
    monkeypatch, _restore_metrics_token, metrics_warnings, configured, headers
):
    """A 401 comes before any memory read: the gauges and both readers are not
    called. The body alone cannot show it (the bare refusal is the same either
    way), so this counts the calls; a snapshot taken above the auth gate would
    still run them for a caller without the token.
    """
    settings.internal_metrics_token = configured
    reads: list[str] = []
    memory_stats.register_gauge("option_trades.dedupe_keys", lambda: reads.append("gauge") or 7)
    monkeypatch.setattr(memory_stats, "read_rss_bytes", lambda: reads.append("rss"))
    monkeypatch.setattr(memory_stats, "read_cgroup_bytes", lambda: reads.append("cgroup"))

    resp = await metrics(_StubRequest(headers))  # type: ignore[arg-type]

    assert resp.status == 401
    assert await _read_json(resp) == _UNAUTHORIZED
    assert reads == []


async def test_an_accepted_metrics_request_reads_the_gauge_and_both_files_once(
    monkeypatch, _restore_metrics_token
):
    """The positive control for the test above: the same counters do move on a 200,
    once each, so the refused case's empty list is not a counter that never counts.
    """
    settings.internal_metrics_token = _TOKEN
    reads: list[str] = []
    memory_stats.register_gauge("option_trades.dedupe_keys", lambda: reads.append("gauge") or 7)
    monkeypatch.setattr(memory_stats, "read_rss_bytes", lambda: reads.append("rss"))
    monkeypatch.setattr(memory_stats, "read_cgroup_bytes", lambda: reads.append("cgroup"))

    resp = await metrics(_StubRequest({"X-Metrics-Token": _TOKEN}))  # type: ignore[arg-type]

    assert resp.status == 200
    assert sorted(reads) == ["cgroup", "gauge", "rss"]
