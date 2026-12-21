"""HTTP server on port 8080 — health check + admin endpoints.

Serves `GET /health` for liveness/readiness monitoring (DB
reachability), the take-it SHAP routes under `/takeit/*`,
read-only DuckDB queries under `/archive/*`, and
`POST /admin/seed-archive` for one-shot seeding of the persistent
volume from Vercel Blob. Every `/archive/*` path and `POST /takeit/explain`
need `Authorization: Bearer <TAKEIT_SIDECAR_SHARED_SECRET>`; `/health` and
`/takeit/health` are open. The admin endpoint is gated on a shared token
and is safe to leave deployed — subsequent calls are cheap (SHA-based
resume) and guarded by a single-flight lock in `archive_seeder`.
"""

from __future__ import annotations

import json
import os
import re
import sys
import threading
from collections.abc import Callable
from datetime import UTC, date, datetime
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from typing import Any, ClassVar
from urllib.parse import parse_qs, urlparse

from archive_seeder import SeedBusyError
from auth import (
    SHARED_SECRET_ENV,
    Surface,
    bearer_ok,
    mismatch_reason,
    report_mismatch,
    seed_token,
    shared_secret,
    token_ok,
)
from logger_setup import log

# 3-year window cap on /archive/*-batch range queries. A 3-year range
# is ~750 trading dates x ~370k instruments — well within the 8 vCPU
# budget on Railway. Anything larger should paginate client-side.
# Used by 3 batch handlers (day-features-batch, day-summary-batch,
# day-summary-prediction-batch).
_BATCH_RANGE_MAX_DAYS = 366 * 3

# Compiled once — every archive handler reuses this.
_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")

# The error for an unset bearer secret is logged once per process. Sentry
# turns every ERROR log into an event, and the check runs on every
# /archive/* request, so a misconfigured deploy would otherwise raise one
# event per request. Later requests log a warning.
_unset_secret_lock = threading.Lock()
_unset_secret_logged = False


def _log_unset_secret() -> None:
    """Log that the bearer secret is unset: ERROR the first time, then WARNING."""
    global _unset_secret_logged
    with _unset_secret_lock:
        first = not _unset_secret_logged
        _unset_secret_logged = True
    level = log.error if first else log.warning
    level("%s is not set; /archive/* is unavailable", SHARED_SECRET_ENV)


# Longest client address written to a log line, so one request can't bloat it.
_MAX_LOGGED_CLIENT_LEN = 200

# Upper bound on POST /takeit/explain request bodies.
# The server binds 0.0.0.0, so an unbounded `rfile.read(content_length)`
# is a remote-OOM vector. We reject by *declared* Content-Length before
# allocating, which is sufficient to prevent the allocation. Configurable
# via env; default 1 MiB.
MAX_BODY_BYTES = int(os.environ.get("TAKEIT_MAX_BODY_BYTES", str(1 * 1024 * 1024)))


def _is_today_or_future_utc(date_str: str) -> bool:
    """Return True when date_str (YYYY-MM-DD) is >= today in UTC.

    SIDE-017: used by /archive/day-summary and /archive/day-features
    to short-circuit queries for dates that cannot possibly be in the
    archive yet. The (since removed, 2026-10-01) refresh-current-snapshot
    Vercel cron used to poll for today's summary+features every 5 min
    during RTH, but the archive only gets today's partitions after the
    EOD ETL. Before this guard, each doomed call ran a 3-7s DuckDB
    query against 3.9 GB of Parquet just to discover the date had
    no rows — ~96 wasted queries per session, each contributing
    memory pressure on an already-strained Railway tier.
    """
    today_utc = datetime.now(UTC).date().isoformat()
    return date_str >= today_utc


class _BadRequestError(Exception):
    """Raised by parse helpers when an input is missing/malformed.

    Internal sentinel — caught by the route dispatch and converted to
    HTTP 400. Never escapes the module.
    """


def _parse_date_param(qs: dict[str, list[str]], name: str) -> str:
    """Return ``qs[name]`` validated as YYYY-MM-DD, or raise _BadRequestError.

    Centralizes the regex check that was inlined in 10+ handlers. The
    error message mirrors the one each handler used so test assertions
    that grep for "YYYY-MM-DD" continue to pass.
    """
    raw = (qs.get(name) or [""])[0]
    if not _DATE_RE.fullmatch(raw):
        raise _BadRequestError(f"{name} must be YYYY-MM-DD")
    return raw


def _parse_date_range(
    qs: dict[str, list[str]],
) -> tuple[str, str]:
    """Parse from/to YYYY-MM-DD pair + apply the 3-year cap.

    Returns ``(start, end)`` strings; raises _BadRequestError with the
    handler's pre-existing message on any violation. Centralizes the
    block duplicated across 3 batch handlers.
    """
    start = (qs.get("from") or [""])[0]
    end = (qs.get("to") or [""])[0]
    for v in (start, end):
        if not _DATE_RE.fullmatch(v):
            raise _BadRequestError("from/to must be YYYY-MM-DD")
    try:
        d0 = date.fromisoformat(start)
        d1 = date.fromisoformat(end)
    except ValueError:
        raise _BadRequestError("invalid date") from None
    if d1 < d0:
        raise _BadRequestError("to must be >= from")
    if (d1 - d0).days > _BATCH_RANGE_MAX_DAYS:
        raise _BadRequestError("range cannot exceed 3 years")
    return start, end


# Lazy-loaded reference to the `archive_query` module. DuckDB import
# cost (~12 MB) is real, so we defer until the first archive request
# rather than paying it at sidecar startup. The holder pattern (vs.
# importing inside each handler) means we pay the import once and the
# module attribute lookup on every call after — same cheap dict probe
# the per-handler `import` already devolves to after Python's import
# cache warms.
#
# Tests that patch `archive_query.X` continue to work: `_aq()` returns
# the same module object the test patches, so the attribute lookup
# resolves to the patched callable.
_archive_query_module: Any = None


def _aq() -> Any:
    """Return the lazy-loaded `archive_query` module."""
    global _archive_query_module
    if _archive_query_module is None:
        import archive_query

        _archive_query_module = archive_query
    return _archive_query_module


# A caller that has hung up while we write to it. Not a fault of ours: the
# request boundary re-raises these, the archive handlers let them through, and
# `_QuietThreadingHTTPServer.handle_error` drops them without a word.
_CLIENT_GONE = (BrokenPipeError, ConnectionResetError)


class _QuietThreadingHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer that swallows client-disconnect errors.

    When a client (Vercel Function caller) disconnects mid-response —
    most commonly because Railway's edge proxy hit its upstream-response
    timeout and returned a 502 before our handler finished — the next
    ``wfile.write`` raises ``BrokenPipeError`` / ``ConnectionResetError``
    inside ``socketserver.process_request_thread``. socketserver's
    default ``handle_error`` then dumps a full stack trace to stderr.

    Those tracebacks are alert-grade log noise (one per slow archive
    query under contention) but carry no signal — the caller already
    knows the request failed (it saw the 502) and records the failure
    on the Vercel side.

    Every other exception goes to Sentry through ``capture_exception``, in
    place of the default traceback. ``HealthHandler`` reports a fault in
    ``do_GET`` / ``do_POST`` itself, so this backstop sees only what is
    raised in ``handle()`` outside them.
    """

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc = sys.exception()
        if exc is None or isinstance(exc, _CLIENT_GONE):
            return

        from sentry_setup import capture_exception

        capture_exception(exc, tags={"component": "http", "where": "handle_error"})


class HealthHandler(BaseHTTPRequestHandler):
    """Handle GET /health + POST /admin/seed-archive requests."""

    # DB check — always required. The only input to /health's status. It
    # answers False for a failure and reports it itself, so it raises no
    # `Exception`. It raises a non-`Exception` only as the test guard's block,
    # and nothing here catches that: `_serve` and the server catch `Exception`
    # only, so it ends the request thread, the socket closes with no response,
    # and threading's excepthook prints it.
    is_db_healthy: Callable[[], bool]

    # Archive seeder — optional. When set, enables POST /admin/seed-archive.
    # The callable returns a dict suitable for JSON serialization.
    seed_archive: Callable[[], dict[str, Any]] | None = None
    seed_is_busy: Callable[[], bool] | None = None

    # Archive route path → bound, heavy DuckDB handler. Matched on the exact
    # path with the query string removed, never on a prefix: a prefix match
    # would hand `/archive/day-summary-prediction` to the `/archive/day-summary`
    # handler. Every entry runs a DuckDB query, so the whole group is gated
    # behind the bearer check and then `archive_query_slot()` in `_route_get`
    # (AUD-M25 concurrency bound).
    _ARCHIVE_ROUTES: ClassVar[dict[str, str]] = {
        "/archive/day-summary-prediction-batch": (
            "_handle_archive_day_summary_prediction_batch"
        ),
        "/archive/day-summary-batch": "_handle_archive_day_summary_batch",
        "/archive/day-summary": "_handle_archive_day_summary",
        "/archive/day-features-batch": "_handle_archive_day_features_batch",
        "/archive/day-features": "_handle_archive_day_features",
    }

    # True once `send_response` has run for the request being served: its status
    # line is then in the headers buffer or on the wire, and a second one would
    # corrupt the stream. `_serve` clears it at the start of every request.
    _response_started: bool = False

    def send_response(self, code: int, message: str | None = None) -> None:
        """Start a response, and note that one has started.

        `BaseHTTPRequestHandler` has no public flag for "headers already sent".
        Every status line goes through here, `send_error` included.
        """
        super().send_response(code, message)
        self._response_started = True

    def do_GET(self) -> None:  # http.server naming convention
        """Dispatch GET requests."""
        self._serve("GET", self._route_get)

    def do_POST(self) -> None:  # http.server naming convention
        """Dispatch POST requests."""
        self._serve("POST", self._route_post)

    def _serve(self, method: str, route: Callable[[], None]) -> None:
        """Run ``route``, and report any fault it lets escape to Sentry once.

        Without this, an exception out of a route reaches socketserver, which
        prints a traceback to stderr and closes the socket: the caller gets no
        response and Sentry gets nothing. A client that has gone is not a fault:
        `BrokenPipeError` and `ConnectionResetError` go on up to
        `_QuietThreadingHTTPServer.handle_error`, which drops them. For any other
        `Exception` the event carries the method and the path without its query
        string, never the body, the headers or the query. The caller gets a 500
        with a fixed body, never the exception's text. When a response has
        already started there is no honest way to change it, so the connection
        is closed and nothing more is written.

        A route that reports its own failure (`_archive_500`, the Take-It
        explain route, the seed route) catches it before it gets here, so it
        still files one event.
        """
        self._response_started = False
        try:
            route()
        except _CLIENT_GONE:
            raise
        except Exception as exc:
            from sentry_setup import capture_exception

            capture_exception(
                exc,
                tags={
                    "component": "http",
                    "method": method,
                    "route": self.path.partition("?")[0],
                },
            )
            if self._response_started:
                self.close_connection = True
            else:
                self._send_json(500, {"error": "internal error"})

    def _route_get(self) -> None:
        # Every /archive/* path needs the shared bearer, known routes or not,
        # and the check runs before a concurrency slot is taken or DuckDB is
        # imported. The gate and the route lookup read the same `route`, so a
        # request target can't pass one and be dispatched by the other.
        route = self.path.partition("?")[0]
        if route.startswith("/archive/") and not self._archive_authorized():
            return

        # /archive/* routes all run heavy, unbounded-memory DuckDB queries.
        # Bound their concurrency so N concurrent requests can't each
        # spawn a 500 MB + ~2 GB-temp DuckDB connection and OOM the box
        # (AUD-M25). When the cap is saturated, return 503 instead of
        # piling on another connection. The slot wraps the FULL handler so
        # the bound also covers the query the handler dispatches; cheap
        # input validation inside the handler runs under the slot too, but
        # that cost is negligible next to the DuckDB scan it protects.
        handler_name = self._ARCHIVE_ROUTES.get(route)
        if handler_name is not None:
            self._dispatch_bounded_archive(handler_name)
            return

        if self.path == "/takeit/health":
            self._handle_takeit_health()
            return
        if self.path != "/health":
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b"Not found")
            return

        # The probe reports its own failure and answers False (see
        # db.is_db_healthy), so there is nothing to catch here. A probe that
        # broke that with an `Exception` would be a fault for `_serve` to
        # report as a 500. A non-`Exception` is not caught by `_serve` or by
        # the server (see the comment on `is_db_healthy`).
        checks = {"db": self.is_db_healthy()}

        healthy = all(checks.values())
        status = 200 if healthy else 503
        body = json.dumps(
            {
                "status": "ok" if healthy else "degraded",
                "checks": checks,
            }
        )

        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body.encode())

    def _route_post(self) -> None:
        if self.path == "/takeit/explain":
            self._handle_takeit_explain()
            return
        if self.path != "/admin/seed-archive":
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b"Not found")
            return

        # Answer 401 on every auth rejection so a caller can't tell "endpoint
        # disabled" from "wrong token", which would show which admin routes
        # exist. Operators can still tell the two states apart via server logs.
        if self.seed_archive is None:
            log.warning("seed endpoint not configured (seed_archive is None)")
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": "unauthorized"}).encode())
            return

        # Auth gate — single-owner token from env, compared in constant time
        # (see auth.token_ok) so it can't be guessed from response timing.
        token = self.headers.get("X-Admin-Token")
        if not token_ok(token, seed_token()):
            report_mismatch("seed", self._client_ip(), mismatch_reason(token))
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": "unauthorized"}).encode())
            return

        # Busy gate — the `seed_is_busy` probe is advisory (it can race
        # with a concurrent handler); the authoritative single-flight
        # check is the seeder's own lock, surfaced as SeedBusyError.
        if self.seed_is_busy is not None and self.seed_is_busy():
            self._send_busy_response()
            return

        try:
            result = self.seed_archive()
        except SeedBusyError:
            # Lost the race against another in-flight seed — return 423.
            self._send_busy_response()
            return
        except Exception as exc:
            # The text is logged, not answered: the caller gets the same body
            # whatever failed.
            log.error("Seed request failed: %s", exc)
            self._send_json(500, {"error": "seed failed"})
            return

        # Outside the `try`: encoding or writing the result is not a seed
        # failure. A client that has gone is dropped by the server, and any
        # other fault reaches the request boundary's 500.
        has_failures = bool(result.get("failed", 0))
        self._send_json(500 if has_failures else 200, result)

    def _handle_takeit_health(self) -> None:
        """GET /takeit/health — cheap liveness + readiness probe for the
        take-it SHAP explainer. Wraps takeit_server.handle_health_payload."""
        import takeit_server  # heavy imports stay lazy

        self._send_json(200, takeit_server.handle_health_payload())

    def _handle_takeit_explain(self) -> None:
        """POST /takeit/explain — Phase 3d SHAP top-K explainer. Wraps
        takeit_server.handle_explain_payload."""
        import takeit_server

        if not takeit_server.is_enabled():
            self.send_response(503)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps(
                    {"error": "takeit server disabled or missing ML deps"}
                ).encode()
            )
            return

        if not self._require_bearer(shared_secret(), "takeit-explain"):
            return

        try:
            content_length = int(self.headers.get("Content-Length", "0") or 0)
        except ValueError:
            self._send_json(400, {"error": "invalid Content-Length"})
            return
        if content_length < 0:
            self._send_json(400, {"error": "invalid Content-Length"})
            return
        if content_length == 0:
            self.send_response(400)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": "empty body"}).encode())
            return
        if content_length > MAX_BODY_BYTES:
            # Reject by declared length before allocating — guards the
            # `rfile.read` OOM vector. Do NOT read the body.
            self.send_response(413)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": "payload too large"}).encode())
            return

        body_bytes = self.rfile.read(content_length)
        auth_header = self.headers.get("Authorization", "")
        # handle_explain_payload checks the bearer again: it is the payload
        # boundary and stays safe to call from anywhere.
        status, body = takeit_server.handle_explain_payload(body_bytes, auth_header)
        self._send_json(status, body)

    def _client_ip(self) -> str:
        """The client address to log with a failed secret check.

        `X-Real-IP` if it has text, else the raw `X-Forwarded-For`, else the
        socket's peer address. A client can send either header, so the result
        is only logged, never trusted, and it is cut at
        `_MAX_LOGGED_CLIENT_LEN` characters.
        """
        address = (
            (self.headers.get("X-Real-IP") or "").strip()
            or self.headers.get("X-Forwarded-For")
            or self.client_address[0]
        )
        return address[:_MAX_LOGGED_CLIENT_LEN]

    def _require_bearer(self, secret: str, surface: Surface) -> bool:
        """Return True when the request carries `Bearer <secret>`.

        Otherwise report the failed check for `surface`, answer 401 and return
        False. The report's one log line says whether the header was missing or
        wrong, and never the value of either.
        """
        header = self.headers.get("Authorization")
        if bearer_ok(header, secret):
            return True
        report_mismatch(surface, self._client_ip(), mismatch_reason(header))
        self._send_json(401, {"error": "unauthorized"})
        return False

    def _archive_authorized(self) -> bool:
        """Gate for every /archive/* path; True means carry on.

        With no secret configured the routes are unavailable (503, generic
        body), whatever the request carries.
        """
        secret = shared_secret()
        if not secret:
            _log_unset_secret()
            self._send_json(503, {"error": "archive unavailable"})
            return False
        return self._require_bearer(secret, "archive")

    def _dispatch_bounded_archive(self, handler_name: str) -> None:
        """Run an /archive/* handler under the concurrency-bound slot.

        Acquires a slot from `archive_query.archive_query_slot()` (a
        non-blocking semaphore, cap `_ARCHIVE_QUERY_CONCURRENCY`). If the
        cap is saturated, returns 503 with a Retry-After hint instead of
        spawning another heavy DuckDB connection (AUD-M25). The slot is
        held for the whole handler so it covers the DuckDB query the
        handler runs, and released even if the handler raises.
        """
        try:
            with _aq().archive_query_slot():
                getattr(self, handler_name)()
        except _aq().ArchiveBusyError:
            # Cap saturated — shed load. 503 + Retry-After tells the Vercel
            # caller to back off rather than treating it as a hard failure.
            self.send_response(503)
            self.send_header("Content-Type", "application/json")
            self.send_header("Retry-After", "1")
            self.end_headers()
            self.wfile.write(
                json.dumps({"error": "archive busy, retry shortly"}).encode()
            )

    def _handle_archive_day_summary(self) -> None:
        """GET /archive/day-summary?date=YYYY-MM-DD → deterministic text.

        Output is `{summary: "..."}` — deliberately narrow so the Vercel
        caller can't accidentally depend on OHLCV details outside the
        summary. The summary text is the ONLY input to the embedding
        pipeline; changing its format invalidates stored embeddings.
        """
        qs = parse_qs(urlparse(self.path).query)
        try:
            d = _parse_date_param(qs, "date")
        except _BadRequestError as exc:
            self._send_json(400, {"error": str(exc)})
            return

        # SIDE-017: short-circuit today/future — archive never has
        # those partitions during RTH. Avoids a 3-7s DuckDB query that
        # is guaranteed to miss and consume memory each time.
        if _is_today_or_future_utc(d):
            self._send_json(404, {"error": "date not yet in archive (today or future)"})
            return

        try:
            text = _aq().day_summary_text(d)
            self._send_json(200, {"date": d, "summary": text})
        except ValueError as exc:
            self._send_json(404, {"error": str(exc)})
        except Exception as exc:
            self._archive_500(
                "day-summary",
                exc,
                "day-summary query failed for %s: %s",
                d,
                exc,
                date=d,
            )

    def _handle_archive_day_features(self) -> None:
        """GET /archive/day-features?date=YYYY-MM-DD → 60-dim vector.

        Numeric feature vector for the engineered-embedding code path
        (Phase C). Intentionally narrow response — just the vector —
        so the Vercel caller stays decoupled from how the vector is
        computed. Changing the feature set requires a coordinated
        migration + re-backfill and should bump the response shape.
        """
        qs = parse_qs(urlparse(self.path).query)
        try:
            d = _parse_date_param(qs, "date")
        except _BadRequestError as exc:
            self._send_json(400, {"error": str(exc)})
            return

        # SIDE-017: short-circuit today/future — same rationale as
        # _handle_archive_day_summary (analyze still asks for today's
        # date on live runs).
        if _is_today_or_future_utc(d):
            self._send_json(404, {"error": "date not yet in archive (today or future)"})
            return

        try:
            vector = _aq().day_features_vector(d)
            self._send_json(
                200,
                {"date": d, "dim": len(vector), "vector": vector},
            )
        except ValueError as exc:
            self._send_json(404, {"error": str(exc)})
        except Exception as exc:
            self._archive_500(
                "day-features",
                exc,
                "day-features query failed for %s: %s",
                d,
                exc,
                date=d,
            )

    def _handle_archive_day_features_batch(self) -> None:
        """GET /archive/day-features-batch?from=YYYY-MM-DD&to=YYYY-MM-DD

        Returns `{from, to, rows: [{date, symbol, vector}]}`. Single
        DuckDB query covering the whole range — 40x cheaper than N
        calls to /archive/day-features for bulk backfills. Capped at
        3 years per request to bound query cost (a 3-year range is
        ~750 dates x ~370k instruments = well within 8 vCPU budget).
        """
        qs = parse_qs(urlparse(self.path).query)
        try:
            start, end = _parse_date_range(qs)
        except _BadRequestError as exc:
            self._send_json(400, {"error": str(exc)})
            return

        try:
            rows = _aq().day_features_batch(start, end)
            self._send_json(200, {"from": start, "to": end, "rows": rows})
        except Exception as exc:
            self._archive_500(
                "day-features-batch",
                exc,
                "day-features-batch failed for %s..%s: %s",
                start,
                end,
                exc,
                date=f"{start}..{end}",
            )

    def _handle_archive_day_summary_batch(self) -> None:
        """GET /archive/day-summary-batch?from=YYYY-MM-DD&to=YYYY-MM-DD"""
        qs = parse_qs(urlparse(self.path).query)
        try:
            start, end = _parse_date_range(qs)
        except _BadRequestError as exc:
            self._send_json(400, {"error": str(exc)})
            return

        try:
            rows = _aq().day_summary_batch(start, end)
            self._send_json(200, {"from": start, "to": end, "rows": rows})
        except Exception as exc:
            self._archive_500(
                "day-summary-batch",
                exc,
                "day-summary-batch failed for %s..%s: %s",
                start,
                end,
                exc,
                date=f"{start}..{end}",
            )

    def _handle_archive_day_summary_prediction_batch(self) -> None:
        """GET /archive/day-summary-prediction-batch?from=Y-M-D&to=Y-M-D"""
        qs = parse_qs(urlparse(self.path).query)
        try:
            start, end = _parse_date_range(qs)
        except _BadRequestError as exc:
            self._send_json(400, {"error": str(exc)})
            return

        try:
            rows = _aq().day_summary_prediction_batch(start, end)
            self._send_json(200, {"from": start, "to": end, "rows": rows})
        except Exception as exc:
            self._archive_500(
                "day-summary-prediction-batch",
                exc,
                "day-summary-prediction-batch failed %s..%s: %s",
                start,
                end,
                exc,
                date=f"{start}..{end}",
            )

    def _archive_500(
        self,
        route: str,
        exc: Exception,
        log_msg: str,
        *log_args: object,
        **tags: object,
    ) -> None:
        """Log + Sentry-capture an archive query failure, then 500.

        DRY helper for the archive read handlers. Mirrors the /health
        DB probe's use of `capture_exception`, so archive 500s surface in
        Sentry instead of dying in logs only.
        The route's own line is a WARNING: an ERROR would be a second Sentry
        event for the same failure, because `capture_exception` files the
        exception's event. The line stays in the Railway logs and rides along
        as a breadcrumb on that event. The 500 JSON response shape is unchanged.

        A client that hung up while the handler wrote a good response lands
        here too, because the handlers write inside the `try` that guards the
        query. That is no archive failure: it is raised again, unlogged and
        unreported, for the server to drop.
        """
        if isinstance(exc, _CLIENT_GONE):
            raise exc
        log.warning(log_msg, *log_args)
        from sentry_setup import capture_exception

        capture_exception(
            exc,
            tags={"component": "archive", "route": route, **tags},
        )
        self._send_json(500, {"error": "query failed"})

    def _send_json(self, status: int, body: dict[str, object]) -> None:
        """Answer with ``body`` as JSON.

        The body is encoded before the status line goes out: a body that can't
        be encoded then fails while a clean 500 is still possible, instead of
        after a 200 that is already on the wire.
        """
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(payload)

    def _send_busy_response(self) -> None:
        self.send_response(423)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"error": "seed already in progress"}).encode())

    def log_message(self, format: str, *args: object) -> None:
        """Suppress default stderr logging from BaseHTTPRequestHandler."""
        pass


def start_health_server(
    port: int,
    is_db_healthy: Callable[[], bool],
    *,
    seed_archive: Callable[[], dict[str, Any]] | None = None,
    seed_is_busy: Callable[[], bool] | None = None,
) -> HTTPServer:
    """Start the HTTP server in a background thread.

    Optional callables `seed_archive` / `seed_is_busy` enable
    POST /admin/seed-archive. Omit them to disable the admin endpoint
    (returns 401 if hit).

    Class-level state is reset between calls so tests that spin up
    multiple servers in one process don't bleed state across runs.
    """
    HealthHandler.is_db_healthy = staticmethod(is_db_healthy)  # type: ignore[assignment]

    HealthHandler.seed_archive = (
        staticmethod(seed_archive) if seed_archive is not None else None  # type: ignore[assignment]
    )
    HealthHandler.seed_is_busy = (
        staticmethod(seed_is_busy) if seed_is_busy is not None else None  # type: ignore[assignment]
    )

    # ThreadingHTTPServer spawns a new thread per request so /archive/*
    # queries don't block the /health probe (and vice versa). Was
    # HTTPServer (single-threaded) previously, which bottlenecked the
    # backfill at 1 req/sec.
    #
    # _QuietThreadingHTTPServer subclass swallows BrokenPipe/
    # ConnectionReset on response write — those happen when Vercel's
    # client (or Railway's edge proxy on its behalf) closes the upstream
    # connection before we finish writing. Vercel already records the
    # real failure; the Python traceback is just noise.
    server = _QuietThreadingHTTPServer(("0.0.0.0", port), HealthHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    log.info("Health server listening on port %d (threaded)", port)
    return server
