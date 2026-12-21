"""Tests for health — the sidecar's /health HTTP endpoint.

Exercises the HealthHandler class directly rather than spinning up a
real HTTPServer. The handler's GET path writes status + headers + body
via `self.send_response` / `self.end_headers` / `self.wfile.write`,
which we intercept with a tiny fake wfile so we can assert JSON shape.
"""

from __future__ import annotations

import io
import itertools
import json
import os
import re
import sys
import types
from collections.abc import Mapping
from datetime import UTC
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import psycopg2
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import auth
import db
import health
from health import HealthHandler

SHARED_SECRET = "test-shared-secret"
VALID_BEARER = {"Authorization": f"Bearer {SHARED_SECRET}"}


@pytest.fixture(autouse=True)
def _shared_secret_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every test starts with the bearer secret configured, with the
    once-per-process unset-secret error not yet logged, and with no failed-check
    error yet logged for any surface and reason (that one is throttled to once
    per 10 minutes, so a test that expects it would depend on the test order)."""
    monkeypatch.setenv("TAKEIT_SIDECAR_SHARED_SECRET", SHARED_SECRET)
    monkeypatch.setattr(health, "_unset_secret_logged", False)
    monkeypatch.setattr(
        auth,
        "_last_error_at",
        dict.fromkeys(itertools.product(auth.SURFACES, auth.REASONS)),
    )


def _header_lines(headers: Mapping[str, str] | None) -> str:
    return "".join(f"{k}: {v}\r\n" for k, v in (headers or {}).items())


class _FakeRequest:
    """Minimal request stub BaseHTTPRequestHandler expects."""

    def __init__(self, path: str, headers: Mapping[str, str] | None = None) -> None:
        self.path = path
        # latin-1 on the wire, as http.server decodes it: a header such as
        # "caf\xe9" arrives as the single byte 0xE9.
        self.raw = (
            f"GET {path} HTTP/1.1\r\nHost: localhost\r\n{_header_lines(headers)}\r\n"
        ).encode("latin-1")

    def makefile(self, mode: str, *_args: object) -> io.BytesIO:
        if "r" in mode:
            return io.BytesIO(self.raw)
        return io.BytesIO()


def _run_request(
    path: str = "/health", headers: Mapping[str, str] | None = None
) -> tuple[int, dict]:
    """Drive HealthHandler for one request; return (status, body_obj).

    ``headers=None`` sends the valid bearer, so the archive tests reach their
    handlers; pass ``{}`` to send no headers at all.
    """
    req = _FakeRequest(path=path, headers=VALID_BEARER if headers is None else headers)
    # Write buffer lives on the instance as `wfile` once BaseHTTPRequestHandler
    # runs setup(). We capture everything it writes for later parsing.
    output = io.BytesIO()

    class _H(HealthHandler):
        def setup(self_inner) -> None:  # noqa: N805
            self_inner.rfile = req.makefile("rb")
            self_inner.wfile = output

        def finish(self_inner) -> None:  # noqa: N805
            pass

        def log_message(self_inner, *_a: object, **_kw: object) -> None:  # noqa: N805
            pass

    _H(req, ("127.0.0.1", 0), None)  # type: ignore[arg-type]
    raw = output.getvalue().decode()
    # First line: HTTP/1.x <status> <reason>
    status_line, *_rest = raw.split("\r\n", 1)
    status = int(status_line.split()[1])
    # Body is everything after the empty separator line.
    _, _, body_text = raw.partition("\r\n\r\n")
    if not body_text:
        return status, {}
    try:
        return status, json.loads(body_text)
    except json.JSONDecodeError:
        return status, {"_raw": body_text}


@pytest.fixture
def configure_base_callables() -> None:
    """Install a DB-health reporter that returns OK."""
    HealthHandler.is_db_healthy = staticmethod(lambda: True)


def test_health_returns_200_when_all_ok(configure_base_callables) -> None:
    status, body = _run_request()

    assert status == 200
    # DB is the only check: Databento connectivity + futures data
    # freshness were removed with the Databento ingestion path, and the
    # `theta` block went with the Theta Data Terminal. Exact match so a
    # re-added key fails here.
    assert body == {"status": "ok", "checks": {"db": True}}


def test_health_returns_503_when_db_down(configure_base_callables) -> None:
    HealthHandler.is_db_healthy = staticmethod(lambda: False)
    status, body = _run_request()

    assert status == 503
    assert body == {"status": "degraded", "checks": {"db": False}}


def test_health_returns_404_for_unknown_path(configure_base_callables) -> None:
    status, _body = _run_request(path="/foo")
    assert status == 404


@pytest.mark.parametrize(
    "path",
    [
        "/archive/tbbo-day-microstructure?date=2025-01-15&symbol=ES",
        "/archive/tbbo-ofi-percentile?symbol=ES&value=0.1&window=1h",
    ],
)
def test_removed_tbbo_routes_fall_through_to_404(
    configure_base_callables, path: str
) -> None:
    """The TBBO routes were removed with Databento; they must not dispatch."""
    status, body = _run_request(path=path)
    assert status == 404
    # Plain-text fallthrough 404, not a handler's JSON no-data 404.
    assert body == {"_raw": "Not found"}


@pytest.mark.parametrize(
    "path",
    [
        "/archive/es-range?date=2025-01-15",
        "/archive/analog-days?date=2025-01-15&k=5",
        "/archive/day-summary-prediction?date=2025-01-15",
    ],
)
def test_removed_archive_routes_fall_through_to_404(
    configure_base_callables, path: str
) -> None:
    """Routes with no caller were removed; they must not dispatch.

    `/archive/day-summary-prediction` shares a prefix with the live
    `/archive/day-summary` route, so it also proves routing is by exact
    path: a stale caller gets a 404, not another route's summary.
    """
    with patch("archive_query.day_summary_text") as day_summary:
        status, body = _run_request(path=path)
    assert status == 404
    assert body == {"_raw": "Not found"}
    day_summary.assert_not_called()


@pytest.mark.parametrize(
    "path",
    [
        "/archive/day-summary/?date=2025-01-15",
        "/archive/day-summary-extra?date=2025-01-15",
        "/archive/day-features-batches?from=2025-01-01&to=2025-01-02",
    ],
)
def test_archive_routes_match_the_exact_path(
    configure_base_callables, path: str
) -> None:
    """A path that merely starts with a route's path is not that route."""
    with (
        patch("archive_query.day_summary_text") as day_summary,
        patch("archive_query.day_features_batch") as features_batch,
    ):
        status, _body = _run_request(path=path)
    assert status == 404
    day_summary.assert_not_called()
    features_batch.assert_not_called()


# ---------------------------------------------------------------------------
# Bearer gate — every /archive/* path needs `Bearer <shared secret>`, checked
# before the concurrency slot is taken or DuckDB is imported
# ---------------------------------------------------------------------------

# (path, the archive_query function the route calls, what that call returns)
_ARCHIVE_ROUTE_ROWS = [
    ("/archive/day-summary?date=2024-01-15", "day_summary_text", "text"),
    ("/archive/day-features?date=2024-01-15", "day_features_vector", [0.1]),
    (
        "/archive/day-summary-batch?from=2024-01-01&to=2024-01-02",
        "day_summary_batch",
        [],
    ),
    (
        "/archive/day-features-batch?from=2024-01-01&to=2024-01-02",
        "day_features_batch",
        [],
    ),
    (
        "/archive/day-summary-prediction-batch?from=2024-01-01&to=2024-01-02",
        "day_summary_prediction_batch",
        [],
    ),
]
_ARCHIVE_ROUTE_CASES = [pytest.param(*row, id=row[1]) for row in _ARCHIVE_ROUTE_ROWS]


class TestArchiveBearerGate:
    @pytest.mark.parametrize(("path", "query", "_result"), _ARCHIVE_ROUTE_CASES)
    def test_no_header_is_401_and_never_reaches_duckdb(
        self, path: str, query: str, _result: object
    ) -> None:
        with (
            patch(f"archive_query.{query}") as query_fn,
            patch("health._aq", side_effect=AssertionError("DuckDB must not load")),
        ):
            status, body = _run_request(path, headers={})
        assert status == 401
        assert body == {"error": "unauthorized"}
        query_fn.assert_not_called()

    @pytest.mark.parametrize(("path", "query", "_result"), _ARCHIVE_ROUTE_CASES)
    @pytest.mark.parametrize(
        "authorization",
        [
            "Bearer wrong-secret",
            f"Bearer {SHARED_SECRET}x",
            f"bearer {SHARED_SECRET}",
            SHARED_SECRET,
            "Bearer ",
        ],
    )
    def test_wrong_bearer_is_401_and_never_reaches_duckdb(
        self, path: str, query: str, _result: object, authorization: str
    ) -> None:
        with (
            patch(f"archive_query.{query}") as query_fn,
            patch("health._aq", side_effect=AssertionError("DuckDB must not load")),
        ):
            status, body = _run_request(path, headers={"Authorization": authorization})
        assert status == 401
        assert body == {"error": "unauthorized"}
        query_fn.assert_not_called()

    @pytest.mark.parametrize(("path", "query", "result"), _ARCHIVE_ROUTE_CASES)
    def test_right_bearer_reaches_the_handler(
        self, path: str, query: str, result: object
    ) -> None:
        with patch(f"archive_query.{query}", return_value=result) as query_fn:
            status, _body = _run_request(path, headers=VALID_BEARER)
        assert status == 200
        query_fn.assert_called_once()

    @pytest.mark.parametrize(
        "path",
        [
            "/archive/unknown",
            "/archive/",
            "/archive/day-summary/extra?date=2024-01-15",
            "/archive/es-range?date=2024-01-15",
            "/archive/../health",
            "//archive/day-summary?date=2024-01-15",
        ],
    )
    def test_any_archive_path_is_401_without_the_bearer(self, path: str) -> None:
        """Unknown and removed paths answer 401, not 404, so the gate says
        nothing about which routes exist."""
        status, body = _run_request(path, headers={})
        assert status == 401
        assert body == {"error": "unauthorized"}

    def test_unknown_archive_path_with_the_bearer_is_404(self) -> None:
        status, body = _run_request("/archive/unknown", headers=VALID_BEARER)
        assert status == 404
        assert body == {"_raw": "Not found"}

    def test_absolute_form_target_is_never_dispatched(self) -> None:
        """An absolute-URI request target can't reach a handler around the
        gate: it matches no route."""
        with patch("archive_query.day_summary_text") as day_summary:
            status, _body = _run_request(
                "http://example.test/archive/day-summary?date=2024-01-15",
                headers={},
            )
        assert status == 404
        day_summary.assert_not_called()

    @pytest.mark.parametrize("authorization", ["Bearer caf\xe9", "caf\xe9"])
    def test_non_ascii_authorization_is_401(self, authorization: str) -> None:
        with patch("archive_query.day_summary_text") as day_summary:
            status, body = _run_request(
                "/archive/day-summary?date=2024-01-15",
                headers={"Authorization": authorization},
            )
        assert status == 401
        assert body == {"error": "unauthorized"}
        day_summary.assert_not_called()

    @pytest.mark.parametrize("how", ["unset", "empty"])
    @pytest.mark.parametrize(("path", "query", "_result"), _ARCHIVE_ROUTE_CASES)
    def test_secret_not_configured_is_503_naming_the_variable_in_the_log(
        self,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
        how: str,
        path: str,
        query: str,
        _result: object,
    ) -> None:
        if how == "unset":
            monkeypatch.delenv("TAKEIT_SIDECAR_SHARED_SECRET")
        else:
            monkeypatch.setenv("TAKEIT_SIDECAR_SHARED_SECRET", "")
        with (
            patch(f"archive_query.{query}") as query_fn,
            patch("health._aq", side_effect=AssertionError("DuckDB must not load")),
        ):
            # `Bearer ` with nothing after it must not pass an empty secret.
            status, body = _run_request(path, headers={"Authorization": "Bearer "})
        assert status == 503
        assert body == {"error": "archive unavailable"}
        query_fn.assert_not_called()
        errors = [r for r in caplog.records if r.levelname == "ERROR"]
        assert len(errors) == 1
        assert "TAKEIT_SIDECAR_SHARED_SECRET" in errors[0].getMessage()

    def test_unset_secret_raises_one_error_across_requests(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        """Sentry turns each ERROR log into an event, so a misconfigured
        deploy answering many requests must log the error once; the other
        requests log a warning."""
        monkeypatch.delenv("TAKEIT_SIDECAR_SHARED_SECRET")
        paths = [row[0] for row in _ARCHIVE_ROUTE_ROWS] * 2
        for path in paths:
            status, body = _run_request(path, headers={})
            assert status == 503
            assert body == {"error": "archive unavailable"}
        mentions = [
            r
            for r in caplog.records
            if "TAKEIT_SIDECAR_SHARED_SECRET" in r.getMessage()
        ]
        assert [r.levelname for r in mentions] == ["ERROR"] + ["WARNING"] * (
            len(paths) - 1
        )

    def test_log_tells_a_missing_header_from_a_wrong_bearer(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        path = "/archive/day-summary?date=2024-01-15"
        wrong = "Bearer wrong-secret-value"

        _run_request(path, headers={})
        assert "reason missing" in caplog.text
        assert "reason wrong" not in caplog.text

        caplog.clear()
        _run_request(path, headers={"Authorization": wrong})
        assert "reason wrong" in caplog.text
        assert "reason missing" not in caplog.text

        # Neither the configured secret nor the offered value is logged.
        assert SHARED_SECRET not in caplog.text
        assert "wrong-secret-value" not in caplog.text


class TestArchiveRouteTable:
    def test_every_route_sits_under_the_gated_prefix(self) -> None:
        """`_route_get` gates `/archive/` paths only, so a route outside that
        prefix would be dispatched without the bearer check."""
        assert HealthHandler._ARCHIVE_ROUTES
        assert all(
            route.startswith("/archive/") for route in HealthHandler._ARCHIVE_ROUTES
        )

    def test_every_route_names_a_handler_method(self) -> None:
        for handler_name in HealthHandler._ARCHIVE_ROUTES.values():
            assert callable(getattr(HealthHandler, handler_name))


class TestOpenRoutes:
    def test_health_needs_no_bearer(self, configure_base_callables) -> None:
        status, body = _run_request("/health", headers={})
        assert status == 200
        assert body == {"status": "ok", "checks": {"db": True}}

    def test_takeit_health_needs_no_bearer(self) -> None:
        with patch("takeit_server.is_enabled", return_value=False):
            status, body = _run_request("/takeit/health", headers={})
        assert status == 200
        assert body["status"] == "ok"

    def test_health_stays_open_when_the_secret_is_not_configured(
        self, monkeypatch: pytest.MonkeyPatch, configure_base_callables
    ) -> None:
        monkeypatch.delenv("TAKEIT_SIDECAR_SHARED_SECRET")
        status, _body = _run_request("/health", headers={})
        assert status == 200


# ---------------------------------------------------------------------------
# SIDE-017 — /archive/day-summary and /archive/day-features short-circuit
# today/future dates to avoid memory-expensive DuckDB queries that are
# guaranteed to miss (archive only has past days' partitions)
# ---------------------------------------------------------------------------


class TestArchiveDateGuards:
    def _future_date(self) -> str:
        """Return a date string far in the future — always 'today or future'."""
        from datetime import datetime, timedelta

        return (datetime.now(UTC).date() + timedelta(days=30)).isoformat()

    def _today_utc(self) -> str:
        from datetime import datetime

        return datetime.now(UTC).date().isoformat()

    def _past_date(self) -> str:
        """Return a date 45 days in the past — always a valid archive target."""
        from datetime import datetime, timedelta

        return (datetime.now(UTC).date() - timedelta(days=45)).isoformat()

    def test_day_summary_short_circuits_today(self) -> None:
        """Today's date must 404 immediately without invoking DuckDB."""
        import health

        with (
            patch.object(
                health, "_is_today_or_future_utc", wraps=health._is_today_or_future_utc
            ) as guard_spy,
            patch("archive_query.day_summary_text") as mock_query,
        ):
            status, body = _run_request(
                f"/archive/day-summary?date={self._today_utc()}"
            )

        assert status == 404
        assert body.get("error", "").startswith("date not yet in archive")
        # DuckDB query must not have been called
        mock_query.assert_not_called()
        # Guard must have fired
        guard_spy.assert_called()

    def test_day_summary_short_circuits_future(self) -> None:
        """Future dates must 404 immediately (no DuckDB)."""
        with patch("archive_query.day_summary_text") as mock_query:
            status, body = _run_request(
                f"/archive/day-summary?date={self._future_date()}"
            )
        assert status == 404
        assert body.get("error", "").startswith("date not yet in archive")
        mock_query.assert_not_called()

    def test_day_summary_past_date_hits_duckdb(self) -> None:
        """Past dates must still reach the DuckDB query path (normal flow)."""
        with patch(
            "archive_query.day_summary_text", return_value="sample summary"
        ) as mock_query:
            status, body = _run_request(
                f"/archive/day-summary?date={self._past_date()}"
            )
        assert status == 200
        assert body["summary"] == "sample summary"
        mock_query.assert_called_once()

    def test_day_features_short_circuits_today(self) -> None:
        """Today's date must 404 immediately for /archive/day-features too."""
        with patch("archive_query.day_features_vector") as mock_query:
            status, body = _run_request(
                f"/archive/day-features?date={self._today_utc()}"
            )
        assert status == 404
        assert body.get("error", "").startswith("date not yet in archive")
        mock_query.assert_not_called()

    def test_day_features_past_date_hits_duckdb(self) -> None:
        """Past dates still run the DuckDB feature-vector computation."""
        with patch(
            "archive_query.day_features_vector", return_value=[0.0] * 60
        ) as mock_query:
            status, body = _run_request(
                f"/archive/day-features?date={self._past_date()}"
            )
        assert status == 200
        assert body["dim"] == 60
        mock_query.assert_called_once()

    def test_malformed_date_still_400s_before_date_guard(self) -> None:
        """The malformed-format 400 must fire before the today-guard —
        a caller that sends garbage shouldn't be told 'not yet in archive.'"""
        with patch("archive_query.day_summary_text") as mock_query:
            status, body = _run_request("/archive/day-summary?date=not-a-date")
        assert status == 400
        assert body.get("error", "").startswith("date must be")
        mock_query.assert_not_called()


class TestIsTodayOrFutureUtc:
    """Pure helper — exercised independently from the HTTP layer."""

    def test_today_returns_true(self) -> None:
        from datetime import datetime

        import health

        today = datetime.now(UTC).date().isoformat()
        assert health._is_today_or_future_utc(today) is True

    def test_future_returns_true(self) -> None:
        import health

        assert health._is_today_or_future_utc("2099-12-31") is True

    def test_past_returns_false(self) -> None:
        import health

        assert health._is_today_or_future_utc("2020-01-01") is False


class TestParseHelpers:
    """Phase 5a — parse helpers extracted from the per-handler boilerplate."""

    def test_parse_date_param_accepts_valid(self) -> None:
        import health

        qs = {"date": ["2025-01-15"]}
        assert health._parse_date_param(qs, "date") == "2025-01-15"

    def test_parse_date_param_rejects_garbage(self) -> None:
        import health

        with pytest.raises(health._BadRequestError, match="date must be YYYY-MM-DD"):
            health._parse_date_param({"date": ["nope"]}, "date")

    def test_parse_date_param_rejects_missing(self) -> None:
        import health

        with pytest.raises(health._BadRequestError, match="date must be YYYY-MM-DD"):
            health._parse_date_param({}, "date")

    def test_parse_date_range_happy(self) -> None:
        import health

        qs = {"from": ["2024-01-01"], "to": ["2024-06-30"]}
        assert health._parse_date_range(qs) == ("2024-01-01", "2024-06-30")

    def test_parse_date_range_rejects_bad_format(self) -> None:
        import health

        qs = {"from": ["bad"], "to": ["2024-06-30"]}
        with pytest.raises(health._BadRequestError, match="from/to must be YYYY-MM-DD"):
            health._parse_date_range(qs)

    def test_parse_date_range_rejects_calendar_invalid(self) -> None:
        """Cover lines 113-114 — regex passes but fromisoformat rejects.
        e.g. month 13 / day 45 satisfies \\d{4}-\\d{2}-\\d{2} but is not
        a real calendar date."""
        import health

        qs = {"from": ["2024-13-45"], "to": ["2024-12-31"]}
        with pytest.raises(health._BadRequestError, match="invalid date"):
            health._parse_date_range(qs)

    def test_parse_date_range_rejects_inverted(self) -> None:
        import health

        qs = {"from": ["2024-06-30"], "to": ["2024-01-01"]}
        with pytest.raises(health._BadRequestError, match="to must be >= from"):
            health._parse_date_range(qs)

    def test_parse_date_range_rejects_over_3_year_cap(self) -> None:
        """Locks the _BATCH_RANGE_MAX_DAYS named constant — anything
        past 3 years x 366 days is rejected."""
        import health

        # Pick a span deliberately past the cap.
        qs = {"from": ["2020-01-01"], "to": ["2024-01-01"]}
        with pytest.raises(health._BadRequestError, match="cannot exceed 3 years"):
            health._parse_date_range(qs)

    def test_batch_range_max_days_is_3_years(self) -> None:
        """Lock the named constant against accidental drift."""
        import health

        assert health._BATCH_RANGE_MAX_DAYS == 366 * 3

    def test_aq_returns_archive_query_module(self) -> None:
        """Holder pattern: _aq() lazy-loads archive_query and returns the
        same module object on subsequent calls."""
        import health

        # Reset the module cache so we exercise the lazy path.
        health._archive_query_module = None
        first = health._aq()
        second = health._aq()
        import archive_query

        assert first is archive_query
        assert second is archive_query


# ---------------------------------------------------------------------------
# POST /admin/seed-archive — request driver
# ---------------------------------------------------------------------------


class _FakePostRequest:
    """Minimal POST request stub for /admin/seed-archive tests."""

    def __init__(
        self,
        path: str = "/admin/seed-archive",
        headers: dict[str, str] | None = None,
    ) -> None:
        self.path = path
        header_lines = "Host: localhost\r\n" + _header_lines(headers)
        self.raw = (
            f"POST {path} HTTP/1.1\r\n{header_lines}Content-Length: 0\r\n\r\n"
        ).encode("latin-1")

    def makefile(self, mode: str, *_args: object) -> io.BytesIO:
        if "r" in mode:
            return io.BytesIO(self.raw)
        return io.BytesIO()


def _run_post_request(
    path: str = "/admin/seed-archive",
    headers: dict[str, str] | None = None,
) -> tuple[int, dict]:
    """Drive HealthHandler for one POST request; return (status, body_obj)."""
    req = _FakePostRequest(path=path, headers=headers)
    output = io.BytesIO()

    # Match the same _H subclass pattern as _run_request — pylint S5720
    # warns about self_inner but it's the existing convention in this
    # file used to disambiguate from the outer `self` in test methods.
    class _H(HealthHandler):
        def setup(self_inner) -> None:  # noqa: N805
            self_inner.rfile = req.makefile("rb")
            self_inner.wfile = output

        def finish(self_inner) -> None:  # noqa: N805
            pass

        def log_message(self_inner, *_a: object, **_kw: object) -> None:  # noqa: N805
            pass

    _H(req, ("127.0.0.1", 0), None)  # type: ignore[arg-type]
    raw = output.getvalue().decode()
    status_line, *_ = raw.split("\r\n", 1)
    status = int(status_line.split()[1])
    _, _, body_text = raw.partition("\r\n\r\n")
    if not body_text:
        return status, {}
    try:
        return status, json.loads(body_text)
    except json.JSONDecodeError:
        return status, {"_raw": body_text}


# ---------------------------------------------------------------------------
# POST /admin/seed-archive — full lifecycle
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def reset_seed_handler_state() -> None:
    """Reset seeder callables + env between tests."""
    HealthHandler.seed_archive = None
    HealthHandler.seed_is_busy = None

    os.environ.pop("ARCHIVE_SEED_TOKEN", None)
    yield
    HealthHandler.seed_archive = None
    HealthHandler.seed_is_busy = None
    os.environ.pop("ARCHIVE_SEED_TOKEN", None)


class TestSeedArchivePost:
    def test_post_unknown_path_404(self) -> None:
        status, _body = _run_post_request(path="/some-other")
        assert status == 404

    def test_post_401_when_seed_archive_not_configured(self) -> None:
        """Every admin-auth rejection returns 401 with the same body, so a
        caller can't tell 'disabled' from 'wrong token', which would show
        which admin routes exist. Operators can still tell the two states
        apart via the ``seed endpoint not configured`` server-side log line.
        """
        status, body = _run_post_request()
        assert status == 401
        assert body["error"] == "unauthorized"

    def test_post_401_when_token_missing(self) -> None:
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        # No ARCHIVE_SEED_TOKEN set.
        status, body = _run_post_request(headers={"X-Admin-Token": "nope"})
        assert status == 401
        assert body["error"] == "unauthorized"

    def test_post_401_when_token_mismatched(self) -> None:

        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        os.environ["ARCHIVE_SEED_TOKEN"] = "right"
        status, body = _run_post_request(headers={"X-Admin-Token": "wrong"})
        assert status == 401
        assert body["error"] == "unauthorized"

    def test_post_busy_returns_423(self) -> None:

        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        HealthHandler.seed_is_busy = staticmethod(lambda: True)
        os.environ["ARCHIVE_SEED_TOKEN"] = "tok"
        status, body = _run_post_request(headers={"X-Admin-Token": "tok"})
        assert status == 423
        assert body["error"] == "seed already in progress"

    def test_post_success_returns_200(self) -> None:

        result_payload = {"failed": 0, "synced": 5}
        HealthHandler.seed_archive = staticmethod(lambda: result_payload)
        HealthHandler.seed_is_busy = staticmethod(lambda: False)
        os.environ["ARCHIVE_SEED_TOKEN"] = "tok"
        status, body = _run_post_request(headers={"X-Admin-Token": "tok"})
        assert status == 200
        assert body == result_payload

    def test_post_500_when_result_has_failures(self) -> None:

        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 3, "synced": 1})
        os.environ["ARCHIVE_SEED_TOKEN"] = "tok"
        status, body = _run_post_request(headers={"X-Admin-Token": "tok"})
        assert status == 500
        assert body["failed"] == 3

    def test_post_seed_busy_error_returns_423(self) -> None:

        from archive_seeder import SeedBusyError

        def boom() -> dict:
            raise SeedBusyError("locked")

        HealthHandler.seed_archive = staticmethod(boom)
        os.environ["ARCHIVE_SEED_TOKEN"] = "tok"
        status, body = _run_post_request(headers={"X-Admin-Token": "tok"})
        assert status == 423
        assert body["error"] == "seed already in progress"

    def test_post_unknown_exception_returns_500_with_fixed_text(self) -> None:
        """The exception's text stays in the logs; the caller gets the same
        answer whatever failed."""

        def boom() -> dict:
            raise RuntimeError("disk full")

        HealthHandler.seed_archive = staticmethod(boom)
        os.environ["ARCHIVE_SEED_TOKEN"] = "tok"
        status, body = _run_post_request(headers={"X-Admin-Token": "tok"})
        assert status == 500
        assert body == {"error": "seed failed"}

    @pytest.mark.parametrize("token", ["caf\xe9", "\xff"])
    def test_post_401_on_non_ascii_token(self, token: str) -> None:
        """A non-ASCII X-Admin-Token is rejected, not raised."""
        seed = MagicMock(return_value={"failed": 0})
        HealthHandler.seed_archive = staticmethod(seed)
        os.environ["ARCHIVE_SEED_TOKEN"] = "tok"
        status, body = _run_post_request(headers={"X-Admin-Token": token})
        assert status == 401
        assert body["error"] == "unauthorized"
        seed.assert_not_called()

    def test_post_401_when_token_is_empty_and_none_configured(self) -> None:
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        os.environ["ARCHIVE_SEED_TOKEN"] = ""
        status, body = _run_post_request(headers={"X-Admin-Token": ""})
        assert status == 401
        assert body["error"] == "unauthorized"


# ---------------------------------------------------------------------------
# /archive/day-summary — exception path
# ---------------------------------------------------------------------------


class TestArchiveDaySummaryExceptions:
    def _past_date(self) -> str:
        from datetime import datetime, timedelta

        return (datetime.now(UTC).date() - timedelta(days=45)).isoformat()

    def test_day_summary_404_on_value_error(self, configure_base_callables) -> None:
        with patch(
            "archive_query.day_summary_text",
            side_effect=ValueError("no rows for date"),
        ):
            status, body = _run_request(
                f"/archive/day-summary?date={self._past_date()}"
            )
        assert status == 404
        assert body["error"] == "no rows for date"

    def test_day_summary_500_on_unexpected(self, configure_base_callables) -> None:
        with patch(
            "archive_query.day_summary_text",
            side_effect=RuntimeError("boom"),
        ):
            status, body = _run_request(
                f"/archive/day-summary?date={self._past_date()}"
            )
        assert status == 500
        assert body["error"] == "query failed"

    def test_day_features_400_on_bad_date(self, configure_base_callables) -> None:
        """Cover the _BadRequestError branch (lines 392-394) — bad date 400s
        before the today-or-future guard runs."""
        with patch("archive_query.day_features_vector") as mock_q:
            status, body = _run_request("/archive/day-features?date=nope")
        assert status == 400
        assert "YYYY-MM-DD" in body["error"]
        mock_q.assert_not_called()

    def test_day_features_404_on_value_error(self, configure_base_callables) -> None:
        with patch(
            "archive_query.day_features_vector",
            side_effect=ValueError("no rows"),
        ):
            status, body = _run_request(
                f"/archive/day-features?date={self._past_date()}"
            )
        assert status == 404
        assert body["error"] == "no rows"

    def test_day_features_500_on_unexpected(self, configure_base_callables) -> None:
        with patch(
            "archive_query.day_features_vector",
            side_effect=RuntimeError("boom"),
        ):
            status, body = _run_request(
                f"/archive/day-features?date={self._past_date()}"
            )
        assert status == 500
        assert body["error"] == "query failed"


# ---------------------------------------------------------------------------
# /archive/day-features-batch + /archive/day-summary-batch +
# /archive/day-summary-prediction-batch
# ---------------------------------------------------------------------------


class TestArchiveBatchHandlers:
    def test_features_batch_400_on_bad_range(self, configure_base_callables) -> None:
        status, body = _run_request(
            "/archive/day-features-batch?from=bad&to=2024-01-02"
        )
        assert status == 400
        assert "YYYY-MM-DD" in body["error"]

    def test_features_batch_200(self, configure_base_callables) -> None:
        rows = [{"date": "2024-01-01", "vector": [0.1] * 60}]
        with patch("archive_query.day_features_batch", return_value=rows) as mock_q:
            status, body = _run_request(
                "/archive/day-features-batch?from=2024-01-01&to=2024-01-02"
            )
        assert status == 200
        assert body["from"] == "2024-01-01"
        assert body["to"] == "2024-01-02"
        assert body["rows"] == rows
        mock_q.assert_called_once_with("2024-01-01", "2024-01-02")

    def test_features_batch_500_on_exception(self, configure_base_callables) -> None:
        with patch(
            "archive_query.day_features_batch",
            side_effect=RuntimeError("boom"),
        ):
            status, body = _run_request(
                "/archive/day-features-batch?from=2024-01-01&to=2024-01-02"
            )
        assert status == 500
        assert body["error"] == "query failed"

    def test_summary_batch_400_on_bad_range(self, configure_base_callables) -> None:
        status, _body = _run_request(
            "/archive/day-summary-batch?from=bad&to=2024-01-02"
        )
        assert status == 400

    def test_summary_batch_200(self, configure_base_callables) -> None:
        rows = [{"date": "2024-01-01", "summary": "x"}]
        with patch("archive_query.day_summary_batch", return_value=rows) as mock_q:
            status, body = _run_request(
                "/archive/day-summary-batch?from=2024-01-01&to=2024-01-02"
            )
        assert status == 200
        assert body["rows"] == rows
        mock_q.assert_called_once_with("2024-01-01", "2024-01-02")

    def test_summary_batch_500_on_exception(self, configure_base_callables) -> None:
        with patch(
            "archive_query.day_summary_batch",
            side_effect=RuntimeError("boom"),
        ):
            status, _body = _run_request(
                "/archive/day-summary-batch?from=2024-01-01&to=2024-01-02"
            )
        assert status == 500

    def test_summary_prediction_batch_400(self, configure_base_callables) -> None:
        status, _body = _run_request(
            "/archive/day-summary-prediction-batch?from=bad&to=2024-01-02"
        )
        assert status == 400

    def test_summary_prediction_batch_200(self, configure_base_callables) -> None:
        rows = [{"date": "2024-01-01", "summary": "x"}]
        with patch(
            "archive_query.day_summary_prediction_batch", return_value=rows
        ) as mock_q:
            status, body = _run_request(
                "/archive/day-summary-prediction-batch?from=2024-01-01&to=2024-01-02"
            )
        assert status == 200
        assert body["rows"] == rows
        mock_q.assert_called_once_with("2024-01-01", "2024-01-02")

    def test_summary_prediction_batch_500(self, configure_base_callables) -> None:
        with patch(
            "archive_query.day_summary_prediction_batch",
            side_effect=RuntimeError("boom"),
        ):
            status, _body = _run_request(
                "/archive/day-summary-prediction-batch?from=2024-01-01&to=2024-01-02"
            )
        assert status == 500


# ---------------------------------------------------------------------------
# Health endpoint DB check — the only input to /health's status
# ---------------------------------------------------------------------------


class TestHealthDbCheck:
    """/health through the real probe, `db.is_db_healthy`, with the driver patched.

    The probe reports its own failure, so the route has no handler for it:
    a failed probe is a 503 and one event from the probe, and a probe that
    raises is a fault for the request boundary.
    """

    @pytest.fixture(autouse=True)
    def _real_probe(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(db, "_state", db._ProbeState())
        # raising=False: the class declares the callable but holds none until
        # `start_health_server` or a test installs one.
        monkeypatch.setattr(
            HealthHandler,
            "is_db_healthy",
            staticmethod(db.is_db_healthy),
            raising=False,
        )

    @pytest.fixture
    def connect(self, monkeypatch: pytest.MonkeyPatch) -> MagicMock:
        mock = MagicMock(name="connect")
        monkeypatch.setattr(psycopg2, "connect", mock)
        return mock

    def test_a_failed_probe_answers_503_and_files_one_event(
        self, connect: MagicMock, sentry_events
    ) -> None:
        transport = sentry_events()
        connect.side_effect = ConnectionRefusedError("connection refused")

        status, body = _run_request()

        assert status == 503
        assert body == {"status": "degraded", "checks": {"db": False}}
        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "ConnectionRefusedError"
        assert event["tags"] == {"component": "db", "check": "health_probe"}

    def test_a_good_probe_answers_200(self, connect: MagicMock, sentry_events) -> None:
        transport = sentry_events()

        status, body = _run_request()

        assert status == 200
        assert body == {"status": "ok", "checks": {"db": True}}
        assert transport.events() == []

    def test_a_probe_that_raises_goes_to_the_request_boundary(
        self, monkeypatch: pytest.MonkeyPatch, sentry_events
    ) -> None:
        """No handler in the route swallows it: one 500 and one event, tagged
        by the boundary, with nothing from the probe's own reporting."""
        transport = sentry_events()

        def boom() -> bool:
            raise RuntimeError(_FAULT)

        monkeypatch.setattr(
            HealthHandler, "is_db_healthy", staticmethod(boom), raising=False
        )
        served = _serve_raw(_raw_request("GET", "/health"), via_server=True)

        _assert_filed_once(served, transport, method="GET", route="/health")


# ---------------------------------------------------------------------------
# start_health_server — wiring smoke test
# ---------------------------------------------------------------------------


class TestStartHealthServer:
    def test_wires_class_callables_and_returns_server(self) -> None:
        import health

        db_healthy = lambda: True  # noqa: E731

        # Patch ThreadingHTTPServer to avoid actually binding a port.
        from unittest.mock import MagicMock as _MagicMock

        fake_server = _MagicMock()
        with (
            patch("health._QuietThreadingHTTPServer") as fake_srv_cls,
            patch("health.threading.Thread") as fake_thread,
        ):
            fake_srv_cls.return_value = fake_server
            result = health.start_health_server(0, db_healthy)
        assert result is fake_server
        fake_srv_cls.assert_called_once()
        fake_thread.assert_called_once()
        # Class-level callables must be installed.
        assert health.HealthHandler.is_db_healthy() is True
        # The Databento reporters are gone from the handler contract.
        assert not hasattr(health.HealthHandler, "is_connected")
        assert not hasattr(health.HealthHandler, "last_bar_at")
        # So are the Theta Data Terminal reporters.
        assert not hasattr(health.HealthHandler, "theta_is_running")
        assert not hasattr(health.HealthHandler, "theta_last_ready_at")
        assert not hasattr(health.HealthHandler, "theta_last_error")
        # Seed defaults: not configured → None.
        assert health.HealthHandler.seed_archive is None
        assert health.HealthHandler.seed_is_busy is None

    def test_wires_optional_seed_callables(self) -> None:
        import health

        with (
            patch("health._QuietThreadingHTTPServer") as fake_srv_cls,
            patch("health.threading.Thread"),
        ):
            from unittest.mock import MagicMock as _MagicMock

            fake_srv_cls.return_value = _MagicMock()
            health.start_health_server(
                0,
                lambda: True,
                seed_archive=lambda: {"failed": 0},
                seed_is_busy=lambda: False,
            )
        # Both optional callables must be installed.
        assert health.HealthHandler.seed_archive() == {"failed": 0}
        assert health.HealthHandler.seed_is_busy() is False

    def test_rejects_removed_theta_kwargs(self) -> None:
        """The theta_* reporters are gone from the signature; a stale
        caller must fail loudly rather than be silently ignored."""
        import health

        with pytest.raises(TypeError):
            health.start_health_server(0, lambda: True, theta_is_running=lambda: True)


# ---------------------------------------------------------------------------
# _QuietThreadingHTTPServer — client-disconnect noise suppression
# ---------------------------------------------------------------------------


class TestQuietThreadingHTTPServer:
    """The subclass must swallow BrokenPipe / ConnectionReset only. Every
    other exception reaches Sentry through `capture_exception`, in place of the
    default traceback on stderr, so real bugs are still loud.
    """

    def _make_server(self) -> Any:
        import health

        # Allocate without __init__ — we don't want a real socket.
        return health._QuietThreadingHTTPServer.__new__(
            health._QuietThreadingHTTPServer
        )

    @pytest.mark.parametrize(
        "fault",
        [BrokenPipeError(32, "broken pipe"), ConnectionResetError(104, "reset")],
        ids=["broken-pipe", "connection-reset"],
    )
    def test_swallows_a_client_disconnect(
        self, fault: OSError, sentry_events, capsys: pytest.CaptureFixture[str]
    ) -> None:
        transport = sentry_events()
        server = self._make_server()
        try:
            raise fault
        except OSError:
            server.handle_error(object(), ("127.0.0.1", 0))
        assert transport.events() == []
        # The default `handle_error` prints its traceback to stderr: calling it
        # for a disconnect would show here.
        assert capsys.readouterr().err == ""

    def test_files_an_unrelated_exception_in_place_of_the_default_traceback(
        self, sentry_events, capsys: pytest.CaptureFixture[str]
    ) -> None:
        transport = sentry_events()
        server = self._make_server()
        try:
            raise ValueError("bad input")
        except ValueError:
            server.handle_error(object(), ("127.0.0.1", 0))
        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "ValueError"
        assert event["tags"] == {"component": "http", "where": "handle_error"}
        assert capsys.readouterr().err == ""

    def test_files_nothing_when_no_exception_is_being_handled(
        self, sentry_events
    ) -> None:
        transport = sentry_events()
        self._make_server().handle_error(object(), ("127.0.0.1", 0))
        assert transport.events() == []


# ---------------------------------------------------------------------------
# POST body driver — supports an arbitrary body + Content-Length, and tracks
# whether the handler actually read from rfile (so the 413 over-cap path can
# assert "no body read"). Distinct from _FakePostRequest, which hardwires
# Content-Length: 0 for the seed-archive lifecycle tests.
# ---------------------------------------------------------------------------


class _TrackingRfile(io.BytesIO):
    """BytesIO that records whether read() was called."""

    def __init__(self, data: bytes) -> None:
        super().__init__(data)
        self.read_called = False

    def read(self, *args: object, **kwargs: object) -> bytes:
        self.read_called = True
        return super().read(*args, **kwargs)


def _run_post_with_body(
    path: str,
    body: bytes = b"",
    headers: dict[str, str] | None = None,
    declared_length: int | None = None,
) -> tuple[int, dict, bool]:
    """Drive HealthHandler for one POST; return (status, body_obj, read_called).

    ``declared_length`` overrides the Content-Length header independent of the
    actual body length — used to exercise the over-cap 413 path without
    allocating a giant body.
    """
    length = declared_length if declared_length is not None else len(body)
    header_lines = "Host: localhost\r\n" + _header_lines(headers)
    request_head = (
        f"POST {path} HTTP/1.1\r\n{header_lines}Content-Length: {length}\r\n\r\n"
    ).encode("latin-1")

    output = io.BytesIO()
    rfile = _TrackingRfile(body)

    # Parse the request line + headers from a head-only stream, then swap
    # rfile to the tracking body stream so we can assert read-or-not on the
    # body independently of header parsing.
    class _H(HealthHandler):
        def setup(self_inner) -> None:  # noqa: N805
            self_inner.rfile = io.BytesIO(request_head)
            self_inner.wfile = output

        def parse_request(self_inner) -> bool:  # noqa: N805
            ok = super().parse_request()
            self_inner.rfile = rfile
            return ok

        def finish(self_inner) -> None:  # noqa: N805
            pass

        def log_message(self_inner, *_a: object, **_kw: object) -> None:  # noqa: N805
            pass

    _H(object(), ("127.0.0.1", 0), None)  # type: ignore[arg-type]

    raw = output.getvalue().decode()
    status_line, *_ = raw.split("\r\n", 1)
    status = int(status_line.split()[1])
    _, _, body_text = raw.partition("\r\n\r\n")
    body_obj: dict
    if not body_text:
        body_obj = {}
    else:
        try:
            body_obj = json.loads(body_text)
        except json.JSONDecodeError:
            body_obj = {"_raw": body_text}
    return status, body_obj, rfile.read_called


# ---------------------------------------------------------------------------
# /takeit/* POST tests — isolate TAKEIT_SIDECAR_SHARED_SECRET per test
# ---------------------------------------------------------------------------


@pytest.fixture
def _clear_takeit_secret() -> Any:
    saved = os.environ.pop("TAKEIT_SIDECAR_SHARED_SECRET", None)
    yield
    if saved is not None:
        os.environ["TAKEIT_SIDECAR_SHARED_SECRET"] = saved
    else:
        os.environ.pop("TAKEIT_SIDECAR_SHARED_SECRET", None)


class TestRemovedMultilegClassifyRoute:
    """POST /takeit/multileg-classify was a fallback for the standalone
    classifier/ service and has been removed. A stale caller gets the
    plain-text fallthrough 404, even with a valid bearer, and the body is
    never read (so the polars matcher can't be reached either)."""

    def test_404_with_valid_bearer_without_reading_body(
        self, _clear_takeit_secret
    ) -> None:
        os.environ["TAKEIT_SIDECAR_SHARED_SECRET"] = "s3cret"
        status, body, read_called = _run_post_with_body(
            "/takeit/multileg-classify",
            body=b'{"trades": []}',
            headers={"Authorization": "Bearer s3cret"},
        )
        assert status == 404
        assert body == {"_raw": "Not found"}
        assert read_called is False


# ---------------------------------------------------------------------------
# POST /takeit/explain — body-size cap (auth lives in takeit_server)
# ---------------------------------------------------------------------------


class TestTakeitExplainBodyCap:
    def test_413_over_cap_does_not_read_body(self, _clear_takeit_secret) -> None:
        os.environ["TAKEIT_SIDECAR_SHARED_SECRET"] = "s3cret"
        from health import MAX_BODY_BYTES

        # is_enabled() must return True to reach the cap check. Patch the
        # takeit_server module the handler lazily imports.
        fake = types.ModuleType("takeit_server")
        fake.is_enabled = lambda: True  # type: ignore[attr-defined]
        fake.handle_explain_payload = lambda b, a: (200, {"results": []})  # type: ignore[attr-defined]
        with patch.dict(sys.modules, {"takeit_server": fake}):
            status, body, read_called = _run_post_with_body(
                "/takeit/explain",
                body=b"{}",
                headers={"Authorization": "Bearer s3cret"},
                declared_length=MAX_BODY_BYTES + 1,
            )
        assert status == 413
        assert body["error"] == "payload too large"
        assert read_called is False

    def test_200_under_cap_reads_body(self, _clear_takeit_secret) -> None:
        os.environ["TAKEIT_SIDECAR_SHARED_SECRET"] = "s3cret"
        fake = types.ModuleType("takeit_server")
        fake.is_enabled = lambda: True  # type: ignore[attr-defined]
        fake.handle_explain_payload = lambda b, a: (200, {"results": []})  # type: ignore[attr-defined]
        with patch.dict(sys.modules, {"takeit_server": fake}):
            status, _body, read_called = _run_post_with_body(
                "/takeit/explain",
                body=b'{"alert_type": "lottery", "rows": []}',
                headers={"Authorization": "Bearer s3cret"},
            )
        assert status == 200
        assert read_called is True


# ---------------------------------------------------------------------------
# POST /takeit/explain — the bearer is checked before the body is read
# ---------------------------------------------------------------------------


def _fake_takeit(enabled: bool = True) -> types.ModuleType:
    fake = types.ModuleType("takeit_server")
    fake.is_enabled = lambda: enabled  # type: ignore[attr-defined]
    fake.handle_explain_payload = MagicMock(  # type: ignore[attr-defined]
        return_value=(200, {"results": []})
    )
    return fake


class TestTakeitExplainBearerGate:
    @pytest.mark.parametrize(
        "headers",
        [
            {},
            {"Authorization": "Bearer wrong"},
            {"Authorization": SHARED_SECRET},
            {"Authorization": "Bearer caf\xe9"},
        ],
        ids=["missing", "wrong", "no-scheme", "non-ascii"],
    )
    def test_401_without_reading_the_body(self, headers: dict[str, str]) -> None:
        fake = _fake_takeit()
        with patch.dict(sys.modules, {"takeit_server": fake}):
            status, body, read_called = _run_post_with_body(
                "/takeit/explain", body=b"{}", headers=headers
            )
        assert status == 401
        assert body == {"error": "unauthorized"}
        assert read_called is False
        fake.handle_explain_payload.assert_not_called()

    def test_oversize_declared_length_is_401_before_413(self) -> None:
        from health import MAX_BODY_BYTES

        with patch.dict(sys.modules, {"takeit_server": _fake_takeit()}):
            status, _body, read_called = _run_post_with_body(
                "/takeit/explain",
                body=b"{}",
                headers={},
                declared_length=MAX_BODY_BYTES + 1,
            )
        assert status == 401
        assert read_called is False

    def test_empty_body_is_401_before_400(self) -> None:
        with patch.dict(sys.modules, {"takeit_server": _fake_takeit()}):
            status, _body, _read = _run_post_with_body(
                "/takeit/explain", body=b"", headers={}
            )
        assert status == 401

    def test_valid_bearer_reaches_the_handler_with_the_header(self) -> None:
        fake = _fake_takeit()
        with patch.dict(sys.modules, {"takeit_server": fake}):
            status, _body, read_called = _run_post_with_body(
                "/takeit/explain",
                body=b'{"alert_type": "lottery", "rows": []}',
                headers=VALID_BEARER,
            )
        assert status == 200
        assert read_called is True
        _body_bytes, auth_header = fake.handle_explain_payload.call_args.args
        assert auth_header == f"Bearer {SHARED_SECRET}"

    def test_disabled_server_stays_503_even_without_a_bearer(self) -> None:
        fake = _fake_takeit(enabled=False)
        with patch.dict(sys.modules, {"takeit_server": fake}):
            status, body, read_called = _run_post_with_body(
                "/takeit/explain", body=b"{}", headers={}
            )
        assert status == 503
        assert "disabled" in body["error"]
        assert read_called is False
        fake.handle_explain_payload.assert_not_called()

    def test_missing_secret_rejects_even_a_bearer_with_nothing_after_it(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("TAKEIT_SIDECAR_SHARED_SECRET", "")
        fake = _fake_takeit()
        with patch.dict(sys.modules, {"takeit_server": fake}):
            status, _body, read_called = _run_post_with_body(
                "/takeit/explain",
                body=b"{}",
                headers={"Authorization": "Bearer "},
            )
        assert status == 401
        assert read_called is False
        fake.handle_explain_payload.assert_not_called()


# ---------------------------------------------------------------------------
# Archive 500s reach Sentry (MEDIUM finding)
# ---------------------------------------------------------------------------


class TestArchive500Sentry:
    def test_day_features_batch_500_captures_to_sentry(
        self, configure_base_callables
    ) -> None:
        with (
            patch(
                "archive_query.day_features_batch",
                side_effect=RuntimeError("duckdb crashed"),
            ),
            patch("sentry_setup.capture_exception") as cap,
        ):
            status, body = _run_request(
                "/archive/day-features-batch?from=2024-01-01&to=2024-01-02"
            )
        assert status == 500
        assert body["error"] == "query failed"
        cap.assert_called_once()
        # Route tag carries the endpoint name for Sentry filtering.
        _args, kwargs = cap.call_args
        assert kwargs["tags"]["route"] == "day-features-batch"
        assert kwargs["tags"]["component"] == "archive"
        # Caller-supplied tags (`**tags` in _archive_500) reach Sentry too.
        assert kwargs["tags"]["date"] == "2024-01-01..2024-01-02"

    @pytest.mark.parametrize(
        ("path", "query", "route"),
        [
            ("/archive/day-summary?date=2024-01-15", "day_summary_text", "day-summary"),
            (
                "/archive/day-features?date=2024-01-15",
                "day_features_vector",
                "day-features",
            ),
            (
                "/archive/day-summary-batch?from=2024-01-01&to=2024-01-02",
                "day_summary_batch",
                "day-summary-batch",
            ),
            (
                "/archive/day-features-batch?from=2024-01-01&to=2024-01-02",
                "day_features_batch",
                "day-features-batch",
            ),
            (
                "/archive/day-summary-prediction-batch?from=2024-01-01&to=2024-01-02",
                "day_summary_prediction_batch",
                "day-summary-prediction-batch",
            ),
        ],
    )
    def test_a_failing_query_files_one_event_and_answers_500(
        self,
        configure_base_callables,
        sentry_events,
        path: str,
        query: str,
        route: str,
    ) -> None:
        """One failed route, one Sentry event.

        The SDK's logging integration turns an ERROR log into an event, so the
        route's own line stays below that level (the October DuckDB binder
        failures filed three events each). It still reaches the Railway logs, and
        rides along as a breadcrumb on the exception event.
        """
        transport = sentry_events()

        with patch(
            f"archive_query.{query}", side_effect=RuntimeError("duckdb crashed")
        ):
            status, body = _run_request(path)

        assert status == 500
        assert body == {"error": "query failed"}
        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "RuntimeError"
        assert event["tags"]["route"] == route
        (crumb,) = [
            c for c in event["breadcrumbs"]["values"] if c["category"] == "sidecar"
        ]
        assert crumb["level"] == "warning"
        assert "duckdb crashed" in crumb["message"]


# ---------------------------------------------------------------------------
# Failed secret checks are reported: the surface and the client address
# ---------------------------------------------------------------------------

_ARCHIVE_PATH = "/archive/day-summary?date=2024-01-15"
_UNAUTHORIZED = {"error": "unauthorized"}


class TestClientAddress:
    """The address a failed check reports. It is only logged, never trusted."""

    @staticmethod
    def _reported(headers: dict[str, str]) -> str:
        with patch("health.report_mismatch") as report:
            _run_request(_ARCHIVE_PATH, headers=headers)
        report.assert_called_once()
        return report.call_args.args[1]

    def test_x_real_ip_wins_over_x_forwarded_for(self) -> None:
        reported = self._reported(
            {"X-Real-IP": "203.0.113.7", "X-Forwarded-For": "198.51.100.9, 10.0.0.1"}
        )
        assert reported == "203.0.113.7"

    def test_x_forwarded_for_is_reported_raw_when_there_is_no_x_real_ip(self) -> None:
        """Not split into hops: the client can write every hop but the last."""
        reported = self._reported({"X-Forwarded-For": "198.51.100.9, 10.0.0.1"})
        assert reported == "198.51.100.9, 10.0.0.1"

    def test_the_socket_address_is_the_fallback(self) -> None:
        assert self._reported({}) == "127.0.0.1"

    def test_an_empty_x_real_ip_falls_through_to_x_forwarded_for(self) -> None:
        reported = self._reported({"X-Real-IP": "", "X-Forwarded-For": "198.51.100.9"})
        assert reported == "198.51.100.9"

    def test_two_empty_headers_fall_through_to_the_socket_address(self) -> None:
        assert self._reported({"X-Real-IP": "", "X-Forwarded-For": ""}) == "127.0.0.1"

    def test_the_spaces_around_an_x_real_ip_are_dropped(self) -> None:
        """`http.server` drops the spaces before a header value, not after it."""
        assert self._reported({"X-Real-IP": "203.0.113.7  "}) == "203.0.113.7"

    @pytest.mark.parametrize("header", ["X-Forwarded-For", "X-Real-IP"])
    def test_a_long_value_is_cut_at_200_characters(self, header: str) -> None:
        assert self._reported({header: "9" * 5000}) == "9" * 200

    @pytest.mark.parametrize("header", ["X-Forwarded-For", "X-Real-IP"])
    def test_a_200_character_value_is_kept_whole(self, header: str) -> None:
        assert self._reported({header: "9" * 200}) == "9" * 200


class TestArchiveCheckReports:
    @pytest.mark.parametrize(("path", "query", "_result"), _ARCHIVE_ROUTE_CASES)
    def test_a_wrong_bearer_on_any_archive_route_reports_the_archive_surface(
        self, path: str, query: str, _result: object
    ) -> None:
        with patch("health.report_mismatch") as report:
            status, body = _run_request(
                path, headers={"Authorization": "Bearer wrong-secret"}
            )
        assert status == 401
        assert body == _UNAUTHORIZED
        report.assert_called_once_with("archive", "127.0.0.1", "wrong")

    @pytest.mark.parametrize(
        ("headers", "reason"),
        [
            ({}, "missing"),
            ({"Authorization": ""}, "missing"),
            ({"Authorization": "Bearer "}, "wrong"),
            ({"Authorization": "Bearer caf\xe9"}, "wrong"),
        ],
        ids=["missing", "empty-header", "empty-bearer", "non-ascii"],
    )
    def test_a_missing_or_malformed_header_reports_too(
        self, headers: dict[str, str], reason: str
    ) -> None:
        with patch("health.report_mismatch") as report:
            status, body = _run_request(_ARCHIVE_PATH, headers=headers)
        assert status == 401
        assert body == _UNAUTHORIZED
        report.assert_called_once_with("archive", "127.0.0.1", reason)

    def test_the_report_carries_the_header_address(self) -> None:
        with patch("health.report_mismatch") as report:
            _run_request(
                _ARCHIVE_PATH,
                headers={"Authorization": "Bearer wrong", "X-Real-IP": "203.0.113.7"},
            )
        report.assert_called_once_with("archive", "203.0.113.7", "wrong")

    def test_a_valid_bearer_reports_nothing(self) -> None:
        with (
            patch("health.report_mismatch") as report,
            patch("archive_query.day_summary_text") as day_summary,
        ):
            # A future date answers 404 before any query runs.
            status, _body = _run_request("/archive/day-summary?date=2999-01-01")
        assert status == 404
        day_summary.assert_not_called()
        report.assert_not_called()

    def test_an_unset_secret_is_not_a_mismatch(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("TAKEIT_SIDECAR_SHARED_SECRET")
        with patch("health.report_mismatch") as report:
            status, _body = _run_request(_ARCHIVE_PATH, headers={})
        assert status == 503
        report.assert_not_called()


class TestTakeitExplainCheckReports:
    @pytest.mark.parametrize(
        ("headers", "reason"),
        [
            ({}, "missing"),
            ({"Authorization": "Bearer wrong"}, "wrong"),
            ({"Authorization": "Bearer caf\xe9"}, "wrong"),
        ],
        ids=["missing", "wrong", "non-ascii"],
    )
    def test_a_failed_bearer_reports_the_takeit_explain_surface(
        self, headers: dict[str, str], reason: str
    ) -> None:
        with (
            patch.dict(sys.modules, {"takeit_server": _fake_takeit()}),
            patch("health.report_mismatch") as report,
        ):
            status, body, _read = _run_post_with_body(
                "/takeit/explain", body=b"{}", headers=headers
            )
        assert status == 401
        assert body == _UNAUTHORIZED
        report.assert_called_once_with("takeit-explain", "127.0.0.1", reason)

    def test_a_valid_bearer_reports_nothing(self) -> None:
        with (
            patch.dict(sys.modules, {"takeit_server": _fake_takeit()}),
            patch("health.report_mismatch") as report,
        ):
            status, _body, _read = _run_post_with_body(
                "/takeit/explain", body=b"{}", headers=VALID_BEARER
            )
        assert status == 200
        report.assert_not_called()

    def test_a_disabled_server_reports_nothing(self) -> None:
        with (
            patch.dict(sys.modules, {"takeit_server": _fake_takeit(enabled=False)}),
            patch("health.report_mismatch") as report,
        ):
            status, _body, _read = _run_post_with_body(
                "/takeit/explain", body=b"{}", headers={}
            )
        assert status == 503
        report.assert_not_called()


class TestSeedCheckReports:
    @pytest.mark.parametrize(
        ("headers", "reason"),
        [
            ({}, "missing"),
            ({"X-Admin-Token": ""}, "missing"),
            ({"X-Admin-Token": "wrong"}, "wrong"),
            ({"X-Admin-Token": "caf\xe9"}, "wrong"),
        ],
        ids=["missing", "empty-header", "wrong", "non-ascii"],
    )
    def test_a_failed_token_reports_the_seed_surface(
        self, monkeypatch: pytest.MonkeyPatch, headers: dict[str, str], reason: str
    ) -> None:
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "right")
        with patch("health.report_mismatch") as report:
            status, body = _run_post_request(headers=headers)
        assert status == 401
        assert body == _UNAUTHORIZED
        report.assert_called_once_with("seed", "127.0.0.1", reason)

    def test_a_token_sent_when_none_is_configured_reports(self) -> None:
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        with patch("health.report_mismatch") as report:
            status, _body = _run_post_request(headers={"X-Admin-Token": "anything"})
        assert status == 401
        report.assert_called_once_with("seed", "127.0.0.1", "wrong")

    def test_the_report_carries_the_header_address(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "right")
        with patch("health.report_mismatch") as report:
            _run_post_request(
                headers={"X-Admin-Token": "wrong", "X-Forwarded-For": "198.51.100.9"}
            )
        report.assert_called_once_with("seed", "198.51.100.9", "wrong")

    def test_a_right_token_reports_nothing(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "right")
        with patch("health.report_mismatch") as report:
            status, _body = _run_post_request(headers={"X-Admin-Token": "right"})
        assert status == 200
        report.assert_not_called()

    def test_an_unconfigured_seeder_is_not_a_secret_check(self) -> None:
        with patch("health.report_mismatch") as report:
            status, _body = _run_post_request(headers={"X-Admin-Token": "anything"})
        assert status == 401
        report.assert_not_called()


class TestSecretCheckLogs:
    """The real reporter, end to end: what a failed check writes to the log."""

    @staticmethod
    def _lines(caplog: pytest.LogCaptureFixture, level: str) -> list[str]:
        return [
            r.getMessage()
            for r in caplog.records
            if r.name == "sidecar"
            and r.levelname == level
            and "ecret check failed" in r.getMessage()
        ]

    def test_repeated_failures_log_one_error_and_a_warning_for_each(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        for _ in range(3):
            _run_request(_ARCHIVE_PATH, headers={"Authorization": "Bearer wrong"})
        warnings = self._lines(caplog, "WARNING")
        errors = self._lines(caplog, "ERROR")
        assert len(warnings) == 3
        assert len(errors) == 1
        assert "archive" in errors[0]
        assert "127.0.0.1" in errors[0]

    @pytest.mark.parametrize(
        ("headers", "reason"),
        [({}, "missing"), ({"Authorization": "Bearer wrong"}, "wrong")],
        ids=["missing", "wrong"],
    )
    def test_a_rejected_bearer_logs_one_warning_with_surface_reason_and_client(
        self, headers: dict[str, str], reason: str, caplog: pytest.LogCaptureFixture
    ) -> None:
        _run_request(_ARCHIVE_PATH, headers={**headers, "X-Real-IP": "203.0.113.7"})

        warnings = [
            r.getMessage()
            for r in caplog.records
            if r.name == "sidecar" and r.levelname == "WARNING"
        ]
        assert warnings == [
            f"archive secret check failed (reason {reason}, client 203.0.113.7)"
        ]

    def test_a_rejected_seed_token_logs_one_warning(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "right")

        _run_post_request(headers={"X-Admin-Token": "wrong"})

        warnings = [
            r.getMessage()
            for r in caplog.records
            if r.name == "sidecar" and r.levelname == "WARNING"
        ]
        assert warnings == ["seed secret check failed (reason wrong, client 127.0.0.1)"]

    def test_a_request_with_no_bearer_does_not_hide_a_wrong_one(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        """Each reason has its own 10-minute window on a surface."""
        _run_request(_ARCHIVE_PATH, headers={})
        _run_request(_ARCHIVE_PATH, headers={"Authorization": "Bearer wrong"})
        _run_request(_ARCHIVE_PATH, headers={"Authorization": "Bearer wrong again"})
        _run_request(_ARCHIVE_PATH, headers={})

        assert len(self._lines(caplog, "WARNING")) == 4
        assert len(self._lines(caplog, "ERROR")) == 2

    def test_each_failing_check_logs_its_own_error(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "right")
        with patch.dict(sys.modules, {"takeit_server": _fake_takeit()}):
            _run_request(_ARCHIVE_PATH, headers={})
            _run_post_with_body("/takeit/explain", body=b"{}", headers={})
            _run_post_request(headers={"X-Admin-Token": "wrong"})
        errors = self._lines(caplog, "ERROR")
        assert len(errors) == 3
        for surface in ("archive", "takeit-explain", "seed"):
            assert sum(surface in line for line in errors) == 1

    def test_the_log_holds_no_secret_no_presented_credential_and_no_length(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        shared = "configured-shared-" + "s" * 10  # 28 characters
        seed = "configured-seed-token-" + "t" * 12  # 34 characters
        presented_bearer = "presented-bearer-" + "b" * 24  # 41 characters
        presented_token = "presented-token-" + "p" * 25  # 41 characters
        monkeypatch.setenv("TAKEIT_SIDECAR_SHARED_SECRET", shared)
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", seed)
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        header = {"Authorization": f"Bearer {presented_bearer}"}

        with patch.dict(sys.modules, {"takeit_server": _fake_takeit()}):
            _run_request(_ARCHIVE_PATH, headers=header)
            _run_post_with_body("/takeit/explain", body=b"{}", headers=header)
            _run_post_request(headers={"X-Admin-Token": presented_token})

        logged = "\n".join(r.getMessage() for r in caplog.records)
        assert "ecret check failed" in logged
        for value in (shared, seed, presented_bearer, presented_token):
            assert value not in logged
            assert str(len(value)) not in logged


# ---------------------------------------------------------------------------
# The request boundary: an unexpected exception files one event, answers 500
# ---------------------------------------------------------------------------

# The text of every injected fault. It must reach the logs and Sentry, and never
# a response body.
_FAULT = "detail-that-stays-in-the-logs"


def _raw_request(
    method: str,
    path: str,
    headers: Mapping[str, str] | None = None,
    body: bytes = b"",
    content_length: str | None = None,
) -> bytes:
    """One HTTP/1.1 request as it arrives on the wire.

    A POST carries a Content-Length, the length of ``body`` unless
    ``content_length`` sets the header text itself (a malformed one).
    """
    head = f"{method} {path} HTTP/1.1\r\nHost: localhost\r\n{_header_lines(headers)}"
    if method == "POST":
        head += f"Content-Length: {content_length or len(body)}\r\n"
    return f"{head}\r\n".encode("latin-1") + body


class _Served:
    """What a connection wrote, and whether it was closed after each request."""

    def __init__(self, raw: str, closed_after: list[bool]) -> None:
        self.raw = raw
        self.closed_after = closed_after

    @property
    def statuses(self) -> list[int]:
        """The status code of every response on the connection, in order.

        A body has no newline after it, so the next status line follows it on
        the same line: the pattern cannot anchor on a line start.
        """
        return [
            int(s) for s in re.findall(r"HTTP/1\.[01] (\d{3}) [^\r\n]*\r\n", self.raw)
        ]

    @property
    def body(self) -> dict[str, Any]:
        """The JSON body of the first response, or {} when it has none.

        Whatever follows that body (the next response on the connection) is
        left unread.
        """
        _, _, text = self.raw.partition("\r\n\r\n")
        return json.JSONDecoder().raw_decode(text)[0] if text else {}


def _serve_raw(
    request: bytes,
    *,
    keep_alive: bool = False,
    via_server: bool = False,
    output: io.BytesIO | None = None,
    handler: type[HealthHandler] = HealthHandler,
) -> _Served:
    """Feed ``request`` to a handler as one connection and return what it wrote.

    ``keep_alive`` speaks HTTP/1.1 keep-alive, so the connection stays open
    after a request unless the handler closes it, and ``closed_after`` records
    which it did. ``via_server`` runs the handler as `_QuietThreadingHTTPServer`
    does, under `process_request_thread`, so its `handle_error` sees whatever
    the handler lets escape. Without it an escaping exception reaches the
    caller. ``output`` is where the connection writes, for a test that needs it
    after the handler raised.
    """
    out = io.BytesIO() if output is None else output
    closed_after: list[bool] = []

    class _H(handler):
        protocol_version = "HTTP/1.1" if keep_alive else handler.protocol_version

        def setup(self_inner) -> None:  # noqa: N805
            self_inner.rfile = io.BytesIO(request)
            self_inner.wfile = out

        def finish(self_inner) -> None:  # noqa: N805
            pass

        def log_message(self_inner, *_a: object, **_kw: object) -> None:  # noqa: N805
            pass

        def handle_one_request(self_inner) -> None:  # noqa: N805
            super().handle_one_request()
            closed_after.append(self_inner.close_connection)

    if via_server:
        server = health._QuietThreadingHTTPServer.__new__(
            health._QuietThreadingHTTPServer
        )
        server.RequestHandlerClass = _H
        server.process_request_thread(MagicMock(), ("127.0.0.1", 0))
    else:
        _H(object(), ("127.0.0.1", 0), None)  # type: ignore[arg-type]
    return _Served(out.getvalue().decode(), closed_after)


class _WriterFailingAfterHeaders(io.BytesIO):
    """A connection that takes the response headers, then fails every write.

    `end_headers` sends the status line and headers in one write, so the first
    write that fails is the body's.
    """

    def __init__(self, fault: OSError) -> None:
        super().__init__()
        self._fault = fault
        self._writes = 0

    def write(self, data: Any) -> int:
        self._writes += 1
        if self._writes > 1:
            raise self._fault
        return super().write(data)


def _assert_filed_once(
    served: _Served, transport: Any, *, method: str, route: str
) -> None:
    """The caller got one clean 500 and Sentry got one event for the fault."""
    assert served.statuses == [500]
    assert served.body == {"error": "internal error"}
    assert _FAULT not in served.raw
    (event,) = transport.events()
    assert event["exception"]["values"][0]["value"] == _FAULT
    assert event["tags"] == {"component": "http", "method": method, "route": route}


class TestRequestBoundary:
    """`do_GET` and `do_POST` report a fault of their own and answer 500."""

    def test_an_enabled_check_that_raises_answers_500_and_files_one_event(
        self, sentry_events
    ) -> None:
        transport = sentry_events()
        with patch("takeit_server.is_enabled", side_effect=RuntimeError(_FAULT)):
            served = _serve_raw(
                _raw_request("POST", "/takeit/explain", VALID_BEARER, b"{}"),
                via_server=True,
            )
        _assert_filed_once(served, transport, method="POST", route="/takeit/explain")

    def test_a_busy_probe_that_raises_answers_500_and_files_one_event(
        self, sentry_events, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        transport = sentry_events()
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "tok")

        def boom() -> bool:
            raise RuntimeError(_FAULT)

        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        HealthHandler.seed_is_busy = staticmethod(boom)
        served = _serve_raw(
            _raw_request("POST", "/admin/seed-archive", {"X-Admin-Token": "tok"}),
            via_server=True,
        )
        _assert_filed_once(
            served, transport, method="POST", route="/admin/seed-archive"
        )

    def test_a_concurrency_guard_that_raises_answers_500_and_files_one_event(
        self, sentry_events
    ) -> None:
        """A malformed ARCHIVE_QUERY_CONCURRENCY makes the lazy import of
        `archive_query` raise ValueError. It is patched in here: the variable
        is read when the module loads."""
        transport = sentry_events()
        with patch("health._aq", side_effect=ValueError(_FAULT)):
            served = _serve_raw(
                _raw_request(
                    "GET",
                    "/archive/day-summary-batch?from=2024-01-01&to=2024-01-02",
                    VALID_BEARER,
                ),
                via_server=True,
            )
        _assert_filed_once(
            served, transport, method="GET", route="/archive/day-summary-batch"
        )

    def test_the_events_hold_no_query_string_header_or_body(
        self, sentry_events
    ) -> None:
        transport = sentry_events()
        headers = {**VALID_BEARER, "X-Trace": "header-sentinel"}
        with patch("health._aq", side_effect=ValueError(_FAULT)):
            _serve_raw(
                _raw_request("GET", "/archive/day-summary?date=query-sentinel", headers)
            )
        with patch("takeit_server.is_enabled", side_effect=RuntimeError(_FAULT)):
            _serve_raw(
                _raw_request(
                    "POST", "/takeit/explain", headers, b'{"note": "body-sentinel"}'
                )
            )
        by_method = {e["tags"]["method"]: e for e in transport.events()}
        assert by_method["GET"]["tags"]["route"] == "/archive/day-summary"
        assert by_method["POST"]["tags"]["route"] == "/takeit/explain"
        sent = json.dumps(list(by_method.values()))
        for sentinel in ("query-sentinel", "header-sentinel", "body-sentinel"):
            assert sentinel not in sent
        assert SHARED_SECRET not in sent

    def test_a_fault_after_the_response_started_writes_nothing_more(
        self, sentry_events
    ) -> None:
        """A 200 is already out when the body write fails (not with a client
        disconnect): a 500 on top would be a second status line in the same
        stream."""
        transport = sentry_events()
        served = _serve_raw(
            _raw_request("GET", "/takeit/health"),
            keep_alive=True,
            via_server=True,
            output=_WriterFailingAfterHeaders(OSError(5, "I/O error")),
        )
        assert served.statuses == [200]
        assert served.raw.endswith("\r\n\r\n")  # the headers, then nothing
        assert served.closed_after == [True]
        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "OSError"
        assert event["tags"] == {
            "component": "http",
            "method": "GET",
            "route": "/takeit/health",
        }

    @pytest.mark.parametrize(
        ("method", "path", "patched"),
        [
            ("GET", "/takeit/health", "takeit_server.handle_health_payload"),
            ("POST", "/takeit/explain", "takeit_server.handle_explain_payload"),
        ],
        ids=["takeit-health", "takeit-explain"],
    )
    def test_a_body_that_cannot_be_encoded_is_a_clean_500(
        self, sentry_events, method: str, path: str, patched: str
    ) -> None:
        """The body is built before the status line, so a failure there still
        has a 500 to answer with. Built after, the 200 was already out and the
        500 followed it as a second status line."""
        transport = sentry_events()
        bad = {"bad": object()}
        result = bad if method == "GET" else (200, bad)
        body = b"{}" if method == "POST" else b""
        with (
            patch("takeit_server.is_enabled", return_value=True),
            patch(patched, return_value=result),
        ):
            served = _serve_raw(
                _raw_request(method, path, VALID_BEARER, body), via_server=True
            )
        assert served.statuses == [500]
        assert served.body == {"error": "internal error"}
        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "TypeError"
        assert event["tags"] == {
            "component": "http",
            "method": method,
            "route": path,
        }

    def test_each_request_on_a_connection_starts_with_no_response_sent(
        self, sentry_events, configure_base_callables
    ) -> None:
        """The first request answered 200; the second must still get its 500."""
        transport = sentry_events()
        with patch(
            "takeit_server.handle_health_payload", side_effect=RuntimeError(_FAULT)
        ):
            served = _serve_raw(
                _raw_request("GET", "/health") + _raw_request("GET", "/takeit/health"),
                keep_alive=True,
                via_server=True,
            )
        assert served.statuses == [200, 500]
        assert served.body == {"status": "ok", "checks": {"db": True}}
        (event,) = transport.events()
        assert event["tags"]["route"] == "/takeit/health"

    @pytest.mark.parametrize(
        "fault",
        [BrokenPipeError(32, "broken pipe"), ConnectionResetError(104, "reset")],
        ids=["broken-pipe", "connection-reset"],
    )
    def test_a_client_disconnect_is_left_for_the_server_to_drop(
        self, fault: OSError, sentry_events, capsys: pytest.CaptureFixture[str]
    ) -> None:
        transport = sentry_events()
        request = _raw_request("GET", "/takeit/health")
        output = io.BytesIO()
        with (
            patch("takeit_server.handle_health_payload", side_effect=fault),
            pytest.raises(type(fault)),
        ):
            _serve_raw(request, output=output)
        assert output.getvalue() == b""  # no 500 for a caller that has gone

        with patch("takeit_server.handle_health_payload", side_effect=fault):
            served = _serve_raw(request, via_server=True)
        assert served.raw == ""
        assert transport.events() == []
        assert capsys.readouterr().err == ""

    def test_a_fault_outside_the_do_methods_reaches_the_server_backstop(
        self, sentry_events
    ) -> None:
        """`handle()` can fail before `do_GET` runs; only `handle_error` sees it."""
        transport = sentry_events()

        class _BrokenParse(HealthHandler):
            def parse_request(self_inner) -> bool:  # noqa: N805
                raise RuntimeError(_FAULT)

        served = _serve_raw(
            _raw_request("GET", "/health"), via_server=True, handler=_BrokenParse
        )
        assert served.raw == ""
        (event,) = transport.events()
        assert event["exception"]["values"][0]["value"] == _FAULT
        assert event["tags"] == {"component": "http", "where": "handle_error"}


class TestRoutesStillReportOnce:
    """A route that reports its own failure leaves the boundary nothing to add."""

    def test_a_failed_seed_answers_500_and_files_one_event(
        self, sentry_events, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        transport = sentry_events()
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "tok")

        def boom() -> dict:
            raise RuntimeError("disk full")

        HealthHandler.seed_archive = staticmethod(boom)
        served = _serve_raw(
            _raw_request("POST", "/admin/seed-archive", {"X-Admin-Token": "tok"}),
            via_server=True,
        )
        assert served.statuses == [500]
        assert served.body == {"error": "seed failed"}
        (event,) = transport.events()
        assert event["logentry"]["formatted"] == "Seed request failed: disk full"

    def test_a_seed_result_that_cannot_be_encoded_is_a_clean_500(
        self, sentry_events, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The result is encoded before the status line goes out, so the fault
        reaches the request boundary's 500. Encoded after, the 200 was already
        out and the 500 followed it as a second status line."""
        transport = sentry_events()
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "tok")
        HealthHandler.seed_archive = staticmethod(
            lambda: {"failed": 0, "bad": object()}
        )
        served = _serve_raw(
            _raw_request("POST", "/admin/seed-archive", {"X-Admin-Token": "tok"}),
            via_server=True,
        )
        assert served.statuses == [500]
        assert served.body == {"error": "internal error"}
        (event,) = transport.events()
        assert event["exception"]["values"][0]["type"] == "TypeError"
        assert event["tags"] == {
            "component": "http",
            "method": "POST",
            "route": "/admin/seed-archive",
        }

    def test_a_failing_archive_query_files_one_event(
        self, sentry_events, configure_base_callables
    ) -> None:
        transport = sentry_events()
        with patch("archive_query.day_summary_batch", side_effect=RuntimeError(_FAULT)):
            served = _serve_raw(
                _raw_request(
                    "GET",
                    "/archive/day-summary-batch?from=2024-01-01&to=2024-01-02",
                    VALID_BEARER,
                ),
                via_server=True,
            )
        assert served.statuses == [500]
        assert served.body == {"error": "query failed"}
        (event,) = transport.events()
        assert event["tags"]["component"] == "archive"


_GONE = [BrokenPipeError(32, "broken pipe"), ConnectionResetError(104, "reset")]
_GONE_IDS = ["broken-pipe", "connection-reset"]


class TestAClientThatLeavesIsNotAFailure:
    """A caller that hangs up while a good response is being written has caused
    no fault: nothing is filed or printed, and the server drops the error."""

    @pytest.mark.parametrize("fault", _GONE, ids=_GONE_IDS)
    @pytest.mark.parametrize(
        ("path", "query", "result"),
        [
            ("/archive/day-summary?date=2024-01-15", "day_summary_text", "text"),
            ("/archive/day-features?date=2024-01-15", "day_features_vector", [0.5]),
            (
                "/archive/day-summary-batch?from=2024-01-01&to=2024-01-02",
                "day_summary_batch",
                [],
            ),
            (
                "/archive/day-features-batch?from=2024-01-01&to=2024-01-02",
                "day_features_batch",
                [],
            ),
            (
                "/archive/day-summary-prediction-batch?from=2024-01-01&to=2024-01-02",
                "day_summary_prediction_batch",
                [],
            ),
        ],
        ids=[
            "day-summary",
            "day-features",
            "day-summary-batch",
            "day-features-batch",
            "day-summary-prediction-batch",
        ],
    )
    def test_an_archive_response_to_a_gone_client_files_nothing(
        self,
        configure_base_callables,
        sentry_events,
        capsys: pytest.CaptureFixture[str],
        path: str,
        query: str,
        result: object,
        fault: OSError,
    ) -> None:
        """The write sits in the handler's `try` beside the query. It was filed
        as an archive failure (`_archive_500`): an event for a good query."""
        transport = sentry_events()
        with patch(f"archive_query.{query}", return_value=result):
            served = _serve_raw(
                _raw_request("GET", path, VALID_BEARER),
                via_server=True,
                output=_WriterFailingAfterHeaders(fault),
            )
        assert served.statuses == [200]  # the headers went out, the body did not
        assert transport.events() == []
        assert capsys.readouterr().err == ""

    @pytest.mark.parametrize("fault", _GONE, ids=_GONE_IDS)
    def test_a_seed_response_to_a_gone_client_files_nothing(
        self,
        sentry_events,
        monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
        fault: OSError,
    ) -> None:
        """The write was inside the seed route's `try`: `Seed request failed`
        was logged at ERROR (an event) and a 500 followed the 200 on the wire."""
        transport = sentry_events()
        monkeypatch.setenv("ARCHIVE_SEED_TOKEN", "tok")
        HealthHandler.seed_archive = staticmethod(lambda: {"failed": 0})
        served = _serve_raw(
            _raw_request("POST", "/admin/seed-archive", {"X-Admin-Token": "tok"}),
            via_server=True,
            output=_WriterFailingAfterHeaders(fault),
        )
        assert served.statuses == [200]
        assert transport.events() == []
        assert capsys.readouterr().err == ""


class TestMalformedExplainRequests:
    """Client input that cannot be served is a 400, not a crash."""

    @pytest.fixture(autouse=True)
    def _takeit_enabled(self):
        with patch("takeit_server.is_enabled", return_value=True):
            yield

    @pytest.mark.parametrize(
        "length", ["abc", "12abc", "1.5", "0x10", "-5"], ids=lambda v: f"length={v}"
    )
    def test_a_bad_content_length_is_400_and_files_nothing(
        self, length: str, sentry_events
    ) -> None:
        transport = sentry_events()
        served = _serve_raw(
            _raw_request(
                "POST", "/takeit/explain", VALID_BEARER, b"{}", content_length=length
            ),
            via_server=True,
        )
        assert served.statuses == [400]
        assert "error" in served.body
        assert transport.events() == []

    @pytest.mark.parametrize("length", ["abc", "-1", "-5"], ids=lambda v: f"length={v}")
    def test_a_non_numeric_or_negative_content_length_names_the_header(
        self, length: str
    ) -> None:
        served = _serve_raw(
            _raw_request(
                "POST", "/takeit/explain", VALID_BEARER, b"{}", content_length=length
            )
        )
        assert served.statuses == [400]
        assert served.body == {"error": "invalid Content-Length"}

    @pytest.mark.parametrize("header", ["zero", "missing"])
    def test_a_zero_or_missing_content_length_is_an_empty_body(
        self, header: str
    ) -> None:
        raw = _raw_request("POST", "/takeit/explain", VALID_BEARER, b"")
        if header == "missing":
            raw = raw.replace(b"Content-Length: 0\r\n", b"")
            assert b"Content-Length" not in raw
        served = _serve_raw(raw)
        assert served.statuses == [400]
        assert served.body == {"error": "empty body"}

    @pytest.mark.parametrize(
        "body", [b"[]", b"null", b"3"], ids=["list", "null", "number"]
    )
    def test_a_body_that_is_not_a_json_object_is_400_and_files_nothing(
        self, body: bytes, sentry_events
    ) -> None:
        transport = sentry_events()
        served = _serve_raw(
            _raw_request("POST", "/takeit/explain", VALID_BEARER, body),
            via_server=True,
        )
        assert served.statuses == [400]
        assert served.body == {"error": "body must be a JSON object"}
        assert transport.events() == []

    def test_a_deeply_nested_body_is_400_and_files_nothing(self, sentry_events) -> None:
        transport = sentry_events()
        body = b"[" * 100_000 + b"]" * 100_000
        served = _serve_raw(
            _raw_request("POST", "/takeit/explain", VALID_BEARER, body),
            via_server=True,
        )
        assert served.statuses == [400]
        assert "valid JSON" in served.body["error"]
        assert transport.events() == []
