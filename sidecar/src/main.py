"""Railway sidecar entry point.

Starts the HTTP server (port 8080) that serves:

- ``GET /health`` — liveness/readiness (DB reachability).
- ``GET /takeit/health`` + ``POST /takeit/explain`` — take-it SHAP
  explainer used by the ``takeit-fill-shap`` Vercel cron.
- ``GET /archive/*`` — read-only DuckDB queries over the frozen
  historical Parquet archive on the ``/data`` volume.
- ``POST /admin/seed-archive`` — one-shot archive seed from Vercel Blob.

The sidecar previously streamed futures OHLCV-1m bars, top-of-book,
trade ticks, and ES options trades/statistics from Databento. That
subscription was cancelled and the ingestion path was removed on
2026-09-29; futures data now arrives via the ``uw-stream`` Railway
service. The co-resident Theta Data Terminal (never run in production)
and the ``/takeit/multileg-classify`` fallback (which the standalone
``classifier/`` service then served; that service was itself retired on
2026-10-29) were removed on 2026-10-02. The Twilio-backed alert engine was
removed earlier, on 2026-04-08 (SIDE-001).

Runs 24/7 on Railway as a persistent process.
"""

from __future__ import annotations

import os
import signal
import sys
import threading
import time

# Ensure src/ is on the Python path for local imports
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import archive_seeder
import takeit_server
from auth import weak_secret_names
from config import settings
from db import is_db_healthy
from health import start_health_server
from logger_setup import log
from sentry_setup import init_sentry

_shutting_down = False


def shutdown(signum: int, frame: object) -> None:
    """Graceful shutdown handler."""
    global _shutting_down
    if _shutting_down:
        return
    _shutting_down = True

    sig_name = signal.Signals(signum).name
    log.info("Shutting down gracefully (signal: %s)", sig_name)

    # Give in-flight requests a moment to complete. No connection to close:
    # each database probe opens its own and closes it.
    time.sleep(1)
    log.info("Shutdown complete")
    sys.exit(0)


def main() -> None:
    """Main entry point: verify env, start the HTTP server, then probe the DB."""
    log.info("Sidecar starting")

    # Initialize Sentry first so any later failures get reported.
    # No-op locally if SENTRY_DSN is unset. Never raises.
    init_sentry()

    # Verify required env vars BEFORE starting any subsystem, so a
    # misconfigured deploy fails fast with a clear log line.
    required = ["DATABASE_URL"]
    missing = [key for key in required if not os.environ.get(key)]
    if missing:
        log.error(
            "Missing required environment variable(s): %s",
            ", ".join(missing),
        )
        sys.exit(1)

    # A short shared secret is a weak lock, but the sidecar still serves with
    # it: report it (Sentry turns the ERROR into an event) and keep booting.
    # The log names the variables only, never a value or any length.
    weak = weak_secret_names()
    if weak:
        # The Sentry alert rule "Auth: wrong secret, short secret or guest-key
        # limit" matches messages that start with this text; reword it and
        # update the rule.
        log.error("Configured secret shorter than the minimum: %s", ", ".join(weak))

    # Take-It SHAP routes (Phase 3d, spec
    # docs/superpowers/specs/takeit-phase3-production-scoring-2026-05-16.md)
    # are served by the health server on port 8080 — no separate process
    # needed. Enable per-deployment via TAKEIT_SERVER_ENABLED=1 +
    # TAKEIT_SIDECAR_SHARED_SECRET; sidecar/src/takeit_server.is_enabled()
    # short-circuits /takeit/explain when disabled or when ML deps are
    # missing, leaving the rest of the sidecar unaffected.

    # Build the archive seed callable when the required env is present.
    # Absence of either var disables the POST /admin/seed-archive endpoint;
    # the handler returns 401 (see health.do_POST) rather than a confusing 500.
    manifest_url = os.environ.get("ARCHIVE_MANIFEST_URL", "").strip()
    blob_token = os.environ.get("BLOB_READ_WRITE_TOKEN", "").strip()
    archive_root = os.environ.get("ARCHIVE_ROOT", "/data/archive").strip()
    seed_callable = None
    if manifest_url and blob_token:

        def seed_callable() -> dict[str, object]:
            return archive_seeder.seed_from_manifest(
                manifest_url, archive_root, blob_token
            ).as_dict()

        log.info("Archive seed endpoint enabled (root=%s)", archive_root)
    else:
        log.info(
            "Archive seed endpoint disabled "
            "(ARCHIVE_MANIFEST_URL or BLOB_READ_WRITE_TOKEN missing)"
        )

    start_health_server(
        port=settings.port,
        is_db_healthy=is_db_healthy,
        seed_archive=seed_callable,
        seed_is_busy=archive_seeder.is_seeding,
    )

    # Register signal handlers
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    # Load and explain the live Take-It models now, off this thread, so a model
    # that will not load is reported when the image deploys. It makes no Blob call
    # unless TAKEIT_SERVER_ENABLED=1, never raises, and a daemon thread cannot hold
    # the process open at shutdown.
    threading.Thread(
        target=takeit_server.warm_current_versions,
        name="takeit-warm-up",
        daemon=True,
    ).start()

    # Only now touch Neon, and NON-fatally: SHAP (/takeit/*) and the archive
    # (/archive/*) don't use it, so a Neon outage during a restart must not
    # keep them down, and the server and the signal handlers are already in
    # place. The probe is bounded (db.PROBE_WALL_S), so SIGTERM is handled
    # within that long. It has already reported a failure to Sentry, once;
    # /health keeps answering 503 until Neon is reachable, which is the honest
    # readiness signal.
    if is_db_healthy():
        log.info("Database reachable")
    else:
        log.warning("Database unreachable at boot; continuing without it")

    wait_for_shutdown()


def wait_for_shutdown() -> None:
    """Park the main thread until a signal handler ends the process.

    The HTTP server runs on a daemon thread, so returning from main()
    would exit the process immediately. ``time.sleep`` is interrupted by
    signals: ``shutdown()`` runs in this thread and its ``sys.exit(0)``
    raises SystemExit out of the sleep. The flag check covers a
    shutdown that has already begun.
    """
    while not _shutting_down:
        time.sleep(1.0)


if __name__ == "__main__":
    main()
