"""The sidecar's one Neon connection: the /health database probe.

Neon serves no route here (SHAP and the archive don't read it), so the probe is
a liveness signal only. Each probe opens a fresh connection, runs
``SELECT 1`` and closes it. There is no pool: an idle pooled connection that
Neon dropped during a suspend failed the first probe after it, and a pool's
lock was held through a slow connect.

Three bounds keep a bad Neon from becoming a bad sidecar:

- libpq and Postgres time out what they can see: ``connect_timeout`` for the
  handshake, ``tcp_user_timeout`` and keepalives for a peer that stops
  acknowledging, ``statement_timeout`` for the query.
- A wall clock (``PROBE_WALL_S``) covers what those settings cannot: a server
  that accepted the connection and then stopped answering, and
  ``connect_timeout`` applying per resolved address. The probe runs on its own
  thread, and a caller waits for it at most that long.
- One probe runs at a time. Callers that find one in flight wait on it. A probe
  still running past the wall counts as a failure, and no new one starts until
  it ends, so at most one stuck connection exists. While it stays stuck, a
  call that finds it reports it again, at most once per ``REPORT_INTERVAL_S``.

A verdict younger than ``RESULT_TTL_S`` is returned without probing, so
unauthenticated ``/health`` calls cannot flood Neon with connections.
"""

from __future__ import annotations

from dataclasses import dataclass
from threading import Event, Lock, Thread
from time import monotonic

import psycopg2

# The longest a caller waits on a probe.
PROBE_WALL_S = 6.0

# A verdict younger than this is returned without probing.
RESULT_TTL_S = 5.0

# A failure that follows a failure is reported to Sentry at most this often.
# The first failure after a success is always reported.
REPORT_INTERVAL_S = 600.0


class _Probe:
    """One probe: the thread that runs it, and the callers waiting on it."""

    def __init__(self, started: float) -> None:
        self.started = started
        # Set when the thread has ended.
        self.done = Event()
        # The verdict, set once under `_lock`: by the thread when it ends, or
        # by the first caller whose wait ran out, whichever comes first.
        self.ok: bool | None = None
        # The failure still to report, and the extras to file with it. The
        # first caller to see it takes both.
        self.report: Exception | None = None
        self.report_context: dict[str, object] | None = None
        # What the thread raised that is not an Exception. It goes back to the
        # callers unchanged, and no verdict is counted.
        self.fatal: BaseException | None = None


@dataclass
class _ProbeState:
    """What persists between probes. All of it is read and written under `_lock`.

    Bounded by construction: one probe, one verdict, two floats and a flag.
    """

    probe: _Probe | None = None  # in flight, if any
    ok: bool | None = None  # the last verdict
    ok_at: float = 0.0  # when it was reached
    failing: bool = False  # the last verdict was a failure
    reported_at: float = 0.0  # when a failure was last reported


_lock = Lock()
_state = _ProbeState()


def _select_one() -> None:
    """Open a fresh connection, run the probe query in one transaction, close it."""
    from config import settings

    # Without the query string: Neon's transaction pooler rejects startup
    # options, so nothing may ride in the DSN. The statement timeout is set
    # with SET LOCAL below, which works with or without the pooler.
    dsn = settings.database_url.split("?")[0]
    conn = None
    try:
        conn = psycopg2.connect(
            dsn,
            sslmode="require",
            connect_timeout=3,
            # The kernel notices a server-side drop, and a peer that stops
            # acknowledging data (tcp_user_timeout, in milliseconds), before
            # the wall bound has to.
            keepalives=1,
            keepalives_idle=30,
            keepalives_interval=10,
            keepalives_count=5,
            tcp_user_timeout=5000,
        )
        # psycopg2 begins a transaction at the first statement, so SET LOCAL
        # holds for the SELECT and ends with the connection.
        with conn.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout = '2s'")
            cur.execute("SELECT 1")
        # End the transaction on purpose, as the pooled helper this replaced
        # did, so the close below is not a disconnect in the middle of one.
        conn.commit()
    finally:
        if conn is not None:
            conn.close()


def _count(probe: _Probe, error: Exception | None) -> None:
    """Give ``probe`` its verdict, once, and decide whether to report it.

    The caller holds `_lock`.
    """
    if probe.ok is not None:
        return
    now = monotonic()
    probe.ok = error is None
    _state.ok = probe.ok
    _state.ok_at = now
    if error is None:
        _state.failing = False
        return
    if not _state.failing or now - _state.reported_at >= REPORT_INTERVAL_S:
        _state.reported_at = now
        probe.report = error
    _state.failing = True


def _report_if_still_stuck(probe: _Probe) -> None:
    """Report a probe that was counted a timeout and still holds the slot.

    A stuck probe is counted once, and `_count` ignores it after that, while
    a connect that fails fast files an event every `REPORT_INTERVAL_S`. Without
    this the stuck one would go quiet after its first TimeoutError for as long
    as it stays stuck, even after Neon recovered. The same interval applies, so
    a call that finds it stuck reports it at most that often. The report waits
    for such a call: nothing else runs while the probe is stuck.

    The message is fixed and the time stuck rides in the context. The
    exception is built here and never raised, so it has no stack trace and
    Sentry groups on its type and text: a message that held the time would
    open a new issue at every re-report.

    The caller holds `_lock`.
    """
    now = monotonic()
    if now - _state.reported_at < REPORT_INTERVAL_S:
        return
    _state.reported_at = now
    probe.report = TimeoutError("database probe stuck")
    probe.report_context = {"stuck_for_s": round(now - probe.started)}


def _finish(
    probe: _Probe, error: Exception | None, fatal: BaseException | None
) -> None:
    """End a probe: count it, free the slot, wake the callers.

    Counting and freeing the slot happen in one hold of the lock, so a caller
    always finds the probe in flight or its verdict, never neither, and a burst
    of calls cannot start a second connection in the gap.
    """
    with _lock:
        if _state.probe is probe:
            _state.probe = None
        if fatal is not None:
            probe.fatal = fatal
        else:
            _count(probe, error)
    probe.done.set()


def _run(probe: _Probe) -> None:
    """The probe thread."""
    error: Exception | None = None
    fatal: BaseException | None = None
    try:
        _select_one()
    except Exception as exc:
        error = exc
    except BaseException as exc:
        # Not ours to judge or hide: the callers get it back (see
        # `is_db_healthy`), which is how the test suite's no-database guard,
        # a BaseException, still surfaces from this thread.
        fatal = exc
    _finish(probe, error, fatal)


def is_db_healthy() -> bool:
    """Whether Neon answered ``SELECT 1``, within ``PROBE_WALL_S`` at most.

    Returns False for a failed probe, and for one still running at the wall.
    Either way the failure is reported through ``capture_exception``, at most
    once per ``REPORT_INTERVAL_S`` (the first failure after a success always).
    Raises only what is not an ``Exception``, such as the test guard's block.
    """
    with _lock:
        now = monotonic()
        if _state.ok is not None and now - _state.ok_at < RESULT_TTL_S:
            return _state.ok
        probe = _state.probe
        starting = probe is None
        if probe is None:
            probe = _state.probe = _Probe(now)

    if starting:
        try:
            Thread(target=_run, args=(probe,), name="db-probe", daemon=True).start()
        except Exception as exc:  # e.g. RuntimeError: can't start new thread
            _finish(probe, exc, None)

    # A caller that joins a probe waits only for what is left of its bound.
    probe.done.wait(max(0.0, PROBE_WALL_S - (now - probe.started)))

    with _lock:
        if probe.ok is None and probe.fatal is None:
            _count(
                probe,
                TimeoutError(f"database probe still running after {PROBE_WALL_S:g}s"),
            )
        elif _state.probe is probe and probe.ok is False:
            _report_if_still_stuck(probe)
        fatal, ok = probe.fatal, probe.ok
        report, context = probe.report, probe.report_context
        probe.report = probe.report_context = None

    if fatal is not None:
        raise fatal
    if report is not None:
        from sentry_setup import capture_exception

        capture_exception(
            report,
            context=context,
            tags={"component": "db", "check": "health_probe"},
        )
    return bool(ok)
