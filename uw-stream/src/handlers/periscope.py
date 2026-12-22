"""periscope:SPX channel handler.

Assembles UW's Market Maker Periscope snapshots (gamma, charm and vanna per
strike and expiry) from the frames of each delivery and writes the front two
expiries of the snapshots inside the Neon window to ``ws_periscope_snapshots``
and ``ws_periscope_expiries`` (API migration #217). Spec:
docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md, "Phase 1c".

When main binds an R2 archive (``self.archive``, phase 2), each accepted frame is
also kept as its orjson line, and every finalize hands the snapshot to the archive,
whatever the reason, the hour or the Neon window: the lossless copy of the whole board
(``archive.py``). The lines are copied into a tuple at the finalize, so a snapshot
re-opened by rule 3 below never changes what is already queued. A snapshot keeps at
most its newest ``MAX_ARCHIVE_LINES`` lines: a board that never completes is re-opened
by every replay, which appends a whole delivery each time. With no archive bound, no
line is kept.

Frame shape (UW docs; UW's example repo ``ws-stream-periscope-greek-exposure``):

    ["periscope:SPX", {"ticker": "SPX", "timestamp": 1726670396000,
                       "total_rows": 16386, "has_more": true,
                       "rows": [{"strike": "5200", "expiry": "2026-12-18",
                                 "gamma": 1234.5, "charm": -12.3, "vanna": 4.5}, ...]}]

One snapshot per minute arrives as up to ~30 frames of at most 1,024 rows,
all within about 0.1 s and sharing one ``timestamp``; the last has
``has_more = false``. After a fresh join UW restarts the current snapshot, so
rows already received arrive again.

How a frame is folded in, per ticker (``_fold``):

1. Its snapshot is in flight: add the rows.
2. Its key is newer than the newest seen: start a new snapshot and finalize
   every older one in flight as ``superseded``.
3. Its key equals the newest, which was finalized incomplete and not
   re-opened: re-open it with the rows it already held (a replay after a
   rejoin, or the tail of a replay the reaper cut short) and add the frame.
4. Anything else is dropped and counted in ``dupes_dropped``: without this,
   late frames of an old snapshot interleaved with a newer one would re-open
   it again and again and write a string of partial versions. A dropped frame is
   not archived either.

A snapshot is finalized when its last frame arrives (``closed``), when a newer
one starts (``superseded``), when it has been in flight longer than
``INFLIGHT_STALE_S`` (``stale``, from the reaper in ``_on_tick`` and at the
start of every ``_flush``) or at shutdown (``drain``). The age of a snapshot
re-opened by rule 3 counts from the frame that re-opened it, not from its
first frame: the first frame is minutes old by then, and measured from it the
reaper would cut every replayed tail short.

The Neon write is not made by the code that finalizes (spec
docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md, "Phase 2: S1"). A finalize
inside the Neon window builds the header and the front expiry rows and queues one
``_WriteJob`` on ``_writes``, a queue of ``PERISCOPE_WRITE_QUEUE_SIZE`` jobs, then goes on:
a Neon that accepts the connection and never answers cannot hold the fold, the reaper or
the archive hand-off. One writer task takes the jobs in order (``_write_loop``), so a
snapshot re-opened by rule 3 is written after its first version. It starts with the first
job, in a context saved at construction (``_writer_context``) so no retry mode of the
code that queued the job leaks into it, and the next job starts it again if it ended.
With the queue full the oldest job is dropped: the newest minute matters most to a live
reader, and R2 has every snapshot. The drop adds 1 to ``lost_rows``, which the drop
reporter sends as the backpressure event, and logs ``periscope_write_dropped``.

A failed write is not retried beyond ``db.refusal_retry()``: the next minute's snapshot is
independent, and a gap shows in the header table. ``flush_concurrency`` stays 1, so
``_flush``, ``_on_tick`` and the drain run one at a time and the assembly state needs no
lock; the writer touches only the job it holds and the handler's counters. At shutdown
``drain`` (``_drain_inner``) has the writer write every queued job, as single attempts,
then stops it, and at the deadline cancels it and counts the jobs it abandons.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import math
import re
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import orjson

import db
import memory_stats
from archive import ArchiveSnapshot, PeriscopeArchive
from handlers.base import DRAIN_DEADLINE_S, Handler
from logger_setup import log, rate_limited_log
from market_calendar import EARLY_CLOSE_DATES, MARKET_CLOSED_DATES
from sentry_setup import capture_exception, capture_message
from state import state
from utils import timestamps

# The tickers captured (owner, 2026-10-02: SPX only). Adding one is a
# WS_CHANNELS entry plus a name here.
PERISCOPE_TICKERS: frozenset[str] = frozenset({"SPX"})

# Expiries written to Neon per snapshot: the 0DTE and the next (87% of |charm|).
FRONT_EXPIRY_RANKS = 2

# Frames the queue holds. A parsed 1,024-row frame is ~0.37 MB, so this is also a
# memory bound (~24 MB); the service's backpressure policy applies when it fills.
PERISCOPE_QUEUE_SIZE = 64

# A snapshot's frames land within ~0.1 s; three missed minutes is a lost tail.
INFLIGHT_STALE_S = 180

# Write jobs the writer's queue holds. A job is the header and the two front expiries'
# arrays, a few tens of KB, so the queue is a memory bound too. Eight is a stall of about
# eight minutes at a snapshot a minute, after which those minutes are written as soon as
# Neon answers; past it the oldest job is dropped (``_queue_write``).
PERISCOPE_WRITE_QUEUE_SIZE: int = 8

# Finalized keys remembered per ticker, for rules 3 and 4.
RECENT_FINALIZED_PER_TICKER = 4

# Frame lines one snapshot keeps for the archive: about 15 deliveries of 17 frames. A
# line is one frame, ~86 KB at 1,024 rows, so the cap is ~22 MB per snapshot. A board
# that never completes is re-opened by rule 3 on every replay and appends a whole
# delivery each time, while its ``rows`` dict stays flat; this bounds the lines. The
# newest are kept, not the oldest: a replay is a whole delivery, so a board that finally
# completes still has its complete delivery.
MAX_ARCHIVE_LINES = 256

# No snapshot closed for this long: self-heal (always) and the stale alert (in its hours).
STALE_ALERT_MIN = 5
# At most one forced reconnect per this many seconds.
RECONNECT_COOLDOWN_S = 900
# At most one stale alert, and one incomplete alert, per this many seconds.
STALE_ALERT_REPEAT_S = 1800
INCOMPLETE_ALERT_WINDOW_S = 900

_CT = ZoneInfo("America/Chicago")
_ET = ZoneInfo("America/New_York")

# The Neon window runs from 08:00 CT to 15 minutes after the close (15:15 CT, or
# 12:15 CT on an early-close day), on trading days, by the snapshot's timestamp.
_NEON_WINDOW_START_MIN = 8 * 60
_NEON_WINDOW_AFTER_CLOSE_MIN = 15
_FULL_DAY_CLOSE_HOUR_ET = 16

# The stale alert runs from 07:00 CT to 5 minutes past the window's end.
_STALE_ALERT_START_MIN = 7 * 60
_STALE_ALERT_AFTER_WINDOW_MIN = 5

# float4's range: asyncpg refuses a larger value, which would fail the whole snapshot.
_FLOAT4_MAX = 3.4028234663852886e38
_INT32_MAX = 2**31 - 1
_ISO_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_ONE_MS = timedelta(milliseconds=1)

# The reason handed to ``reconnect``; the connector's disconnect line carries it.
_RECONNECT_REASON = "periscope_silent"

# What the finalized line says about the write: queued for the writer, or outside the Neon
# window and never queued.
_QUEUED = "queued"
_OUTSIDE = "outside"

# What the writer's ``periscope snapshot written`` line says about the write.
_WRITTEN = "yes"
_GUARD = "no (guard)"
_FAILED = "no (db error)"

_Values = tuple[float, float, float]


def _now() -> datetime:
    """Wall-clock UTC. Module-level so tests patch it (receipt times, ages, alert hours)."""
    return datetime.now(UTC)


def _window_minutes(day: date) -> tuple[int, int] | None:
    """(first, last) minute of the day, in CT, of the Neon window on ``day``.

    None when ``day`` is not a trading day: a weekend or a NYSE closure. The end is
    15 minutes after the close, the close read in ET and converted so that daylight
    saving needs no handling here.
    """
    iso = day.isoformat()
    if day.weekday() >= 5 or iso in MARKET_CLOSED_DATES:
        return None
    close_hour = EARLY_CLOSE_DATES.get(iso, _FULL_DAY_CLOSE_HOUR_ET)
    close = datetime(day.year, day.month, day.day, close_hour, tzinfo=_ET).astimezone(_CT)
    return _NEON_WINDOW_START_MIN, close.hour * 60 + close.minute + _NEON_WINDOW_AFTER_CLOSE_MIN


def in_neon_window(snapshot_ts: datetime) -> bool:
    """Whether a snapshot stamped ``snapshot_ts`` (an aware instant) is written to Neon.

    08:00 CT to 15:15 CT inclusive on a trading day, to 12:15 CT on an early close.
    """
    ct = snapshot_ts.astimezone(_CT)
    bounds = _window_minutes(ct.date())
    if bounds is None:
        return False
    return bounds[0] <= ct.hour * 60 + ct.minute <= bounds[1]


def _in_stale_alert_hours(now: datetime) -> bool:
    ct = now.astimezone(_CT)
    bounds = _window_minutes(ct.date())
    if bounds is None:
        return False
    last = bounds[1] + _STALE_ALERT_AFTER_WINDOW_MIN
    return _STALE_ALERT_START_MIN <= ct.hour * 60 + ct.minute <= last


def _to_ms(moment: datetime) -> int:
    return (moment - _EPOCH) // _ONE_MS


def _from_ms(ms: int) -> datetime:
    return _EPOCH + timedelta(milliseconds=ms)


@dataclass(slots=True)
class _Snapshot:
    """One snapshot being assembled: its rows keyed by (expiry, strike)."""

    ticker: str
    snapshot_ms: int
    snapshot_ts: datetime
    total_rows: int  # the first frame's value; a later frame's is a frame problem
    first_frame_at: datetime  # receipt of the first frame: kept across a re-open
    received_at: datetime  # receipt of the latest frame: "known at"
    inflight_since: datetime  # the reaper's clock: the first frame, or the re-open
    rows: dict[tuple[date, float], _Values] = field(default_factory=dict)
    # The orjson line of each frame folded in, in arrival order, for the archive; empty
    # while none is bound. At most the newest ``MAX_ARCHIVE_LINES``: an append to a full
    # deque pushes the oldest out. The finalize copies it into a tuple, and a re-open goes
    # on appending to this deque.
    lines: deque[bytes] = field(default_factory=lambda: deque(maxlen=MAX_ARCHIVE_LINES))
    frames: int = 0
    invalid_rows: int = 0
    repeated_rows: int = 0
    frame_problems: int = 0
    last_frame_seen: bool = False


@dataclass(slots=True)
class _Finalized:
    """A recent finalized key. ``kept`` holds the rows of the newest key when it was
    finalized incomplete, so rule 3 can re-open it; None for every other key."""

    complete: bool
    kept: _Snapshot | None


@dataclass(slots=True)
class _TickerState:
    newest_ms: int | None = None
    inflight: dict[int, _Snapshot] = field(default_factory=dict)
    recent: dict[int, _Finalized] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class _WriteJob:
    """One snapshot's Neon write, built at its finalize and queued for the writer.

    ``header`` and ``expiry_rows`` are built fresh from the snapshot's rows, so a snapshot
    that rule 3 re-opens afterwards changes nothing in a job already queued.
    ``queued_at`` is ``time.monotonic()`` when it was queued, for the written line's wait.
    """

    ticker: str
    snapshot_ts: datetime
    header: tuple
    expiry_rows: list[tuple]
    queued_at: float


class PeriscopeHandler(Handler):
    """periscope:SPX → ws_periscope_snapshots / ws_periscope_expiries."""

    queue_size = PERISCOPE_QUEUE_SIZE

    def __init__(self) -> None:
        super().__init__(name="periscope")
        self._tickers: dict[str, _TickerState] = {}
        self._error_frame_reported = False
        # Bound by main to the force_reconnect of the connector whose shard holds
        # this handler's channel; None until then.
        self.reconnect: Callable[[str], bool] | None = None
        # Bound by main to the R2 archive when one is configured; None until then, and
        # with None no frame line is kept.
        self.archive: PeriscopeArchive | None = None
        # The last time an SPX snapshot closed (its has_more=false frame arrived);
        # construction time until the first one, so a boot inside the alert hours
        # waits STALE_ALERT_MIN. One timestamp each: all of this is bounded.
        self._last_closed_at: datetime = _now()
        self._last_heal_at: datetime | None = None
        self._last_stale_alert_at: datetime | None = None
        self._last_incomplete_alert_at: datetime | None = None
        self._unbound_logged = False
        # The writer (see the module docstring). ``_writes`` holds at most
        # ``PERISCOPE_WRITE_QUEUE_SIZE`` jobs, so the handler's memory stays bounded. The writer
        # task is created by the first job, not here: a handler built outside a running loop
        # has none, and ``_ensure_writer`` starts it again after it ends. It runs in a copy of
        # the context saved now, so a ContextVar set before construction (Sentry's isolation
        # scope, which carries the service tag) is visible to it, and one set later by the code
        # that queues the first job (a drain's ``single_attempt()``) is not.
        self._writes: asyncio.Queue[_WriteJob] = asyncio.Queue(maxsize=PERISCOPE_WRITE_QUEUE_SIZE)
        self._writer: asyncio.Task | None = None
        self._writer_context: contextvars.Context = contextvars.copy_context()
        # Set first thing in a drain: every job the writer starts from then on makes one
        # attempt, as the drain's writes always did.
        self._writes_final = False
        # True while the writer is inside ``_write_job``: a drain deadline then abandons that
        # job as well as the queued ones.
        self._writing = False
        memory_stats.register_gauge(f"{self.name}.inflight_rows", self._inflight_rows)
        memory_stats.register_gauge(f"{self.name}.inflight_frame_bytes", self._inflight_frame_bytes)

    def _inflight_rows(self) -> int:
        """Rows held for assembly: in flight, plus the newest incomplete snapshot kept for rule 3.

        A key is in flight or kept, never both (``_reopen`` moves it out of ``recent``),
        so nothing counts twice.
        """
        held = 0
        for t in self._tickers.values():
            held += sum(len(s.rows) for s in t.inflight.values())
            held += sum(len(f.kept.rows) for f in t.recent.values() if f.kept is not None)
        return held

    def _inflight_frame_bytes(self) -> int:
        """Bytes of the frame lines held for the archive: in flight, plus the newest
        incomplete snapshot kept for rule 3, as ``_inflight_rows`` counts rows.

        0 with no archive bound, since no line is kept then. A kept snapshot's lines are
        also queued in the archive (the same objects), so this gauge and the archive's
        ``queued_bytes`` overlap by that much; they are not added together.
        """
        held = 0
        for t in self._tickers.values():
            held += sum(len(line) for s in t.inflight.values() for line in s.lines)
            held += sum(
                len(line) for f in t.recent.values() if f.kept is not None for line in f.kept.lines
            )
        return held

    # ------------------------------------------------------------------
    # Before the queue, and per frame
    # ------------------------------------------------------------------
    async def enqueue(self, payload: dict) -> None:
        """Queue a payload unless its ticker is a string outside ``PERISCOPE_TICKERS``.

        Only a value that parses and differs is filtered, so a payload with an
        ``error`` key or with no ``ticker`` (UW's refused join is
        ``["periscope:SPX", {"error": ...}]``) still reaches ``_transform``, which
        reports it. A foreign ticker is counted in ``filtered`` (not backpressure) and
        named in a rate-limited line, so a ``$SPX``-style surprise shows at enable time.
        """
        ticker = payload.get("ticker")
        if isinstance(ticker, str) and ticker not in PERISCOPE_TICKERS:
            state.handler(self.name).filtered += 1
            rate_limited_log.warning(
                scope="periscope",
                kind="foreign_ticker",
                message="periscope payload for a ticker outside the captured set, filtered",
                extra={"ticker": ticker[:40]},
            )
            return
        await super().enqueue(payload)

    def _transform(self, payload: dict) -> tuple | None:
        """Validate the frame envelope; the rows are parsed in ``_flush``.

        Returns ``(ticker, snapshot_ms, total_rows, has_more, rows, received_at, line)``,
        where ``received_at`` is when the frame came off the queue and ``line`` is the
        payload re-serialized with orjson for the archive (None with no archive bound). A
        bad row must never reject its frame, so rows are only checked to be a list here.
        A payload that parsed from JSON always serializes again.
        """
        if "error" in payload:
            self._reject_error_frame(payload)
            return None
        ticker = payload.get("ticker")
        if not isinstance(ticker, str) or ticker not in PERISCOPE_TICKERS:
            self._reject_frame("bad_ticker", "ticker missing or outside the captured set", payload)
            return None
        # One far-future key would become the newest and make rule 4 drop every real
        # frame until a restart, so the stamp goes through the shared plausibility window.
        stamp = timestamps.parse_timestamp(payload.get("timestamp"))
        if stamp is None:
            self._reject_frame("bad_timestamp", "timestamp missing or implausible", payload)
            state.handler(self.name).bad_stamps += 1
            return None
        total_rows = payload.get("total_rows")
        if (
            not isinstance(total_rows, int)
            or isinstance(total_rows, bool)
            or not 0 <= total_rows <= _INT32_MAX
        ):
            self._reject_frame("bad_total_rows", "total_rows is not a valid count", payload)
            return None
        has_more = payload.get("has_more")
        if not isinstance(has_more, bool):
            self._reject_frame("bad_has_more", "has_more is not a boolean", payload)
            return None
        rows = payload.get("rows")
        if not isinstance(rows, list):
            self._reject_frame("bad_rows", "rows is not a list", payload)
            return None
        line = orjson.dumps(payload) if self.archive is not None else None
        return (ticker, _to_ms(stamp), total_rows, has_more, rows, _now(), line)

    def _reject_frame(self, kind: str, what: str, payload: dict) -> None:
        sample = {k: payload.get(k) for k in ("ticker", "timestamp", "total_rows", "has_more")}
        rate_limited_log.warning(
            scope="periscope",
            kind=kind,
            message=f"periscope frame rejected: {what}",
            extra={"sample": repr(sample)[:200], "rows_type": type(payload.get("rows")).__name__},
        )

    def _reject_error_frame(self, payload: dict) -> None:
        """Log error frames (rate-limited); send one Sentry event per process.

        The once-per-process event is the ``futures_blocks`` pattern.
        """
        error = repr(payload.get("error"))[:200]
        rate_limited_log.warning(
            scope="periscope",
            kind="error_frame",
            message="periscope error frame (join refused: not available on this plan?)",
            extra={"error": error},
        )
        if self._error_frame_reported:
            return
        self._error_frame_reported = True
        capture_message(
            "uw-stream periscope error frame: no snapshots will arrive",
            level="error",
            tags={"component": "handler", "channel": self.name, "stage": "error_frame"},
            context={"error": error},
        )

    # ------------------------------------------------------------------
    # Assembly
    # ------------------------------------------------------------------
    async def _flush(self, frames: list[tuple]) -> int:
        """Fold the frames in order. Returns 0: no snapshot is written here.

        A finalize queues its Neon write for the writer task, which counts what lands in
        ``write_count`` itself, so the base's count of rows written adds nothing for it.
        """
        self._reap()
        for frame in frames:
            self._fold(frame)
        return 0

    def _fold(self, frame: tuple) -> None:
        ticker, snapshot_ms, total_rows, has_more, rows, received_at, line = frame
        tk = self._tickers.setdefault(ticker, _TickerState())
        snap = tk.inflight.get(snapshot_ms)  # rule 1
        if snap is None:
            if tk.newest_ms is None or snapshot_ms > tk.newest_ms:  # rule 2
                older = list(tk.inflight.values())
                tk.newest_ms = snapshot_ms
                for finalized in tk.recent.values():
                    finalized.kept = None  # only the newest key's rows are worth keeping
                for old in older:
                    self._finalize(tk, old, "superseded")
                snap = _Snapshot(
                    ticker=ticker,
                    snapshot_ms=snapshot_ms,
                    snapshot_ts=_from_ms(snapshot_ms),
                    total_rows=total_rows,
                    first_frame_at=received_at,
                    received_at=received_at,
                    inflight_since=received_at,
                )
                tk.inflight[snapshot_ms] = snap
            else:
                snap = self._reopen(tk, snapshot_ms, received_at)  # rule 3
                if snap is None:  # rule 4
                    state.handler(self.name).dupes_dropped += 1
                    rate_limited_log.warning(
                        scope="periscope",
                        kind="frame_dropped",
                        message="periscope frame dropped: snapshot already finalized or superseded",
                        extra={"ticker": ticker, "snapshot_ts": _from_ms(snapshot_ms).isoformat()},
                    )
                    return

        snap.frames += 1
        snap.received_at = received_at
        if line is not None:  # a frame rule 4 dropped never gets here
            if len(snap.lines) == MAX_ARCHIVE_LINES:
                self._warn_lines_capped(snap)  # this append pushes the oldest line out
            snap.lines.append(line)
        if total_rows != snap.total_rows:
            snap.frame_problems += 1
        self._add_rows(snap, rows)
        if not has_more:
            snap.last_frame_seen = True
            self._last_closed_at = received_at
            self._finalize(tk, snap, "closed")

    @staticmethod
    def _warn_lines_capped(snap: _Snapshot) -> None:
        """Say that a snapshot's oldest frame line was just dropped to keep it at the cap.

        Called on every append that evicts one, so it relies on the rate limit: one line
        per window. The ticker and the snapshot time only, never a line.
        """
        rate_limited_log.warning(
            scope="periscope",
            kind="archive_lines_capped",
            message="periscope snapshot hit its frame-line cap: oldest lines dropped",
            extra={"ticker": snap.ticker, "snapshot_ts": snap.snapshot_ts.isoformat()},
        )

    @staticmethod
    def _reopen(tk: _TickerState, snapshot_ms: int, received_at: datetime) -> _Snapshot | None:
        """Rule 3: the newest key, finalized incomplete, back in flight with its rows."""
        finalized = tk.recent.get(snapshot_ms)
        if (
            snapshot_ms != tk.newest_ms
            or finalized is None
            or finalized.complete
            or finalized.kept is None
        ):
            return None
        del tk.recent[snapshot_ms]
        snap = finalized.kept
        snap.last_frame_seen = False
        snap.inflight_since = received_at
        tk.inflight[snapshot_ms] = snap
        return snap

    @staticmethod
    def _add_rows(snap: _Snapshot, rows: list) -> None:
        """Parse a frame's rows into the snapshot. A bad row is counted and skipped.

        A row whose (expiry, strike) is already held replaces it (the last one wins)
        and counts as repeated: that is normal after a rejoin, which restarts the
        snapshot, so on its own it does not make the snapshot incomplete.
        """
        held = snap.rows
        expiries: dict[str, date | None] = {}
        invalid = repeated = 0
        for row in rows:
            parsed = _parse_row(row, expiries)
            if parsed is None:
                invalid += 1
                continue
            key, values = parsed
            if key in held:
                repeated += 1
            held[key] = values
        snap.invalid_rows += invalid
        snap.repeated_rows += repeated

    # ------------------------------------------------------------------
    # Finalizing and writing
    # ------------------------------------------------------------------
    def _reap(self) -> None:
        """Finalize every snapshot in flight longer than ``INFLIGHT_STALE_S`` as ``stale``."""
        now = _now()
        for tk in self._tickers.values():
            for snap in list(tk.inflight.values()):
                if (now - snap.inflight_since).total_seconds() > INFLIGHT_STALE_S:
                    self._finalize(tk, snap, "stale")

    def _finalize(self, tk: _TickerState, snap: _Snapshot, reason: str) -> None:
        """Close a snapshot: archive it, queue its Neon write when gated, alert, log it.

        Nothing here waits on Neon: the write is queued for the writer task. The archive
        gets every snapshot, in any window and for any reason, before the job is queued.
        """
        tk.inflight.pop(snap.snapshot_ms, None)
        complete = snap.last_frame_seen and len(snap.rows) == snap.total_rows
        expiries, nonzero = _summarize(snap.rows)
        archive_key = self._archive_snapshot(snap, complete, reason)
        gated = in_neon_window(snap.snapshot_ts)
        stored = 0
        outcome = _OUTSIDE
        if gated:
            expiry_rows, stored = _front_expiry_rows(snap, expiries)
            header = _header_tuple(snap, complete, reason, nonzero, stored, len(expiries))
            self._queue_write(
                _WriteJob(snap.ticker, snap.snapshot_ts, header, expiry_rows, time.monotonic())
            )
            outcome = _QUEUED
            # A snapshot with nothing stored is as useless as an incomplete one, and
            # "complete" can hold for it (total_rows 0, or the front two expiries all
            # zero), so it alerts too without ``complete`` changing meaning.
            if reason != "drain" and (not complete or stored == 0):
                self._alert_incomplete(snap, reason, complete, stored, nonzero)
        log.info(
            "periscope snapshot finalized",
            extra={
                "channel": self.name,
                "ticker": snap.ticker,
                "snapshot_ts": snap.snapshot_ts.isoformat(),
                "reason": reason,
                "total": snap.total_rows,
                "received": len(snap.rows),
                "invalid": snap.invalid_rows,
                "repeated": snap.repeated_rows,
                "nonzero": nonzero,
                "stored": stored,
                "expiries": len(expiries),
                "frames": snap.frames,
                "complete": complete,
                "frame_problems": snap.frame_problems,
                "lag_s": round((snap.received_at - snap.snapshot_ts).total_seconds(), 1),
                "written": outcome,
                "archive_key": archive_key,
            },
        )
        keep = snap if not complete and snap.snapshot_ms == tk.newest_ms else None
        tk.recent[snap.snapshot_ms] = _Finalized(complete=complete, kept=keep)
        while len(tk.recent) > RECENT_FINALIZED_PER_TICKER:
            del tk.recent[next(iter(tk.recent))]

    def _archive_snapshot(self, snap: _Snapshot, complete: bool, reason: str) -> str | None:
        """Hand a finalized snapshot to the R2 archive; returns its key, or None.

        None when no archive is bound, when the archive refuses the snapshot (it says so
        itself), or when ``submit`` raises: it is built never to, and a failure here is
        reported to Sentry and goes no further, because the archive must never stop or
        slow the Neon write. ``tuple(snap.lines)`` copies the deque, so a re-open of this
        snapshot (rule 3) cannot change what is already queued.
        """
        if self.archive is None:
            return None
        metadata = {
            "ticker": snap.ticker,
            "snapshot-ms": str(snap.snapshot_ms),
            "total-rows": str(snap.total_rows),
            "received-rows": str(len(snap.rows)),
            "invalid-rows": str(snap.invalid_rows),
            "repeated-rows": str(snap.repeated_rows),
            "frames": str(snap.frames),
            "complete": "true" if complete else "false",
            "finalize-reason": reason,
            "received-at": snap.received_at.isoformat(),
        }
        try:
            return self.archive.submit(
                ArchiveSnapshot(snap.ticker, snap.snapshot_ms, tuple(snap.lines), metadata)
            )
        except Exception as exc:
            capture_exception(
                exc,
                tags={"component": "handler", "channel": self.name, "stage": "periscope_archive"},
                context={"ticker": snap.ticker, "snapshot_ts": snap.snapshot_ts.isoformat()},
            )
            return None

    # ------------------------------------------------------------------
    # The writer task
    # ------------------------------------------------------------------
    def _queue_write(self, job: _WriteJob) -> None:
        """Hand a job to the writer, and start the writer if it is not running.

        With the queue full, the oldest job goes first: the newest minute matters most to
        a live reader, and R2 already has every snapshot. The drop adds 1 to ``lost_rows``
        (Periscope counts snapshots there) and logs ``periscope_write_dropped``, rate
        limited, naming the dropped snapshot. It sends no Sentry event of its own: the
        drop reporter sends ``component=backpressure`` in the minute ``lost_rows`` rises,
        and a second event would email twice. ``task_done()`` for the dropped job keeps
        ``_writes.join()`` honest.
        """
        if self._writes.full():
            dropped = self._writes.get_nowait()
            self._writes.task_done()
            state.handler(self.name).lost_rows += 1
            rate_limited_log.warning(
                scope="periscope",
                kind="periscope_write_dropped",
                message="periscope write queue full: the oldest queued snapshot's Neon write dropped",
                extra={
                    "ticker": dropped.ticker,
                    "snapshot_ts": dropped.snapshot_ts.isoformat(),
                    "queue_size": self._writes.maxsize,
                },
            )
        self._writes.put_nowait(job)
        self._ensure_writer()

    def _ensure_writer(self) -> None:
        """Start the writer task when none is running: the first job, or after one ended.

        Created in a copy of the context saved at construction, not the caller's: whatever
        retry mode the code that queued the job is in (a drain's ``single_attempt()``) must
        not decide how the writer writes every later job. ``self._writer`` holds the task,
        as the loop keeps only a weak reference.
        """
        writer = self._writer
        if writer is not None and not writer.done():
            return
        writer = asyncio.create_task(
            self._write_loop(), name="periscope-writer", context=self._writer_context.copy()
        )
        writer.add_done_callback(self._on_writer_done)
        self._writer = writer

    def _on_writer_done(self, task: asyncio.Task) -> None:
        """Report a writer that ended on an exception; nobody awaits it.

        ``_write_loop`` catches every ``Exception`` a job raises, so this is a failure of the
        loop itself, and the next job starts a new writer. A task that was cancelled, or that
        ended with an exception while being cancelled (asyncpg turns a cancel into
        InterfaceError mid-unwind), is the cancel we asked for, not a failure, as in
        ``Handler._on_flush_task_done``.
        """
        if task.cancelled():
            return
        exc = task.exception()
        if exc is None or task.cancelling():
            return
        capture_exception(
            exc,
            tags={"component": "handler", "channel": self.name, "stage": "periscope_writer_died"},
        )
        log.error("periscope writer died", extra={"channel": self.name, "err": str(exc)})

    async def _write_loop(self) -> None:
        """Write the queued jobs in order, forever; one job's failure never ends the loop.

        ``_write_job`` reports a failed write itself. What escapes it is a bug, reported here
        as ``stage=periscope_writer``, except in a task being cancelled, where it is the
        cancel unwinding (asyncpg raises InterfaceError mid-query) and is re-raised. Every job
        gets its ``task_done()``, so ``_writes.join()`` counts it however it ended.
        """
        while True:
            job = await self._writes.get()
            self._writing = True
            try:
                await self._write_job(job)
            except Exception as exc:
                if (task := asyncio.current_task()) is not None and task.cancelling():
                    raise
                capture_exception(
                    exc,
                    tags={
                        "component": "handler",
                        "channel": self.name,
                        "stage": "periscope_writer",
                    },
                    context={"ticker": job.ticker, "snapshot_ts": job.snapshot_ts.isoformat()},
                )
            finally:
                self._writing = False
                self._writes.task_done()

    async def _write_job(self, job: _WriteJob) -> None:
        """The one write path: write one queued snapshot to Neon, and log how it went.

        Runs inside ``db.refusal_retry()``: a snapshot cannot wait out an outage (nothing
        holds it), so a refused connection gets the longer retry instead. Once
        ``_writes_final`` is set it also runs inside ``db.single_attempt()``, which wins:
        the drain has a fixed deadline. ``write_count`` rises by 1 when the snapshot is
        written, and not when the helper's guard kept the stored version. A failure is
        reported to Sentry and counted in ``lost_rows``, never raised, so one failed
        snapshot cannot stop the jobs behind it; the exception is a task being cancelled,
        where whatever the write raised is the cancel unwinding, so it is re-raised.
        """
        started = time.monotonic()
        mode = db.single_attempt() if self._writes_final else contextlib.nullcontext()
        try:
            with db.refusal_retry(), mode:
                stored = await db.upsert_periscope_snapshot(job.header, job.expiry_rows)
        except Exception as exc:
            if (task := asyncio.current_task()) is not None and task.cancelling():
                raise
            state.handler(self.name).lost_rows += 1
            capture_exception(
                exc,
                tags={"component": "handler", "channel": self.name, "stage": "periscope_write"},
                context={"ticker": job.ticker, "snapshot_ts": job.snapshot_ts.isoformat()},
            )
            outcome = _FAILED
        else:
            outcome = _WRITTEN if stored else _GUARD
            if stored:
                state.handler(self.name).write_count += 1
        log.info(
            "periscope snapshot written",
            extra={
                "channel": self.name,
                "ticker": job.ticker,
                "snapshot_ts": job.snapshot_ts.isoformat(),
                "outcome": outcome,
                "seconds": round(time.monotonic() - started, 3),
                "waited_s": round(started - job.queued_at, 3),
            },
        )

    # ------------------------------------------------------------------
    # The tick: reaper, self-heal, stale alert
    # ------------------------------------------------------------------
    async def _on_tick(self) -> None:
        self._reap()
        now = _now()
        self._alert_if_stale(now)
        self._heal_if_silent(now)

    def _alert_if_stale(self, now: datetime) -> None:
        """Error event when no SPX snapshot has closed for ``STALE_ALERT_MIN``, in its hours.

        Keyed on "closed", not "complete": a feed that flows but never completes
        raises the incomplete alert instead. At most one per ``STALE_ALERT_REPEAT_S``.
        """
        if not _in_stale_alert_hours(now):
            return
        silent_s = (now - self._last_closed_at).total_seconds()
        if silent_s < STALE_ALERT_MIN * 60:
            return
        last = self._last_stale_alert_at
        if last is not None and (now - last).total_seconds() < STALE_ALERT_REPEAT_S:
            return
        self._last_stale_alert_at = now
        capture_message(
            "uw-stream periscope stale",
            level="error",
            tags={"component": "handler", "channel": self.name, "alert": "periscope_stale"},
            context={
                "silent_s": round(silent_s),
                "last_closed_at": self._last_closed_at.isoformat(),
            },
        )

    def _heal_if_silent(self, now: datetime) -> None:
        """Force the shard to reconnect when no snapshot has closed for ``STALE_ALERT_MIN``.

        Around the clock: UW publishes one snapshot a minute at any hour, and a
        rejoin restarts the current one, so a connected but silent socket costs a few
        minutes. The silence is measured from the later of construction, the last
        closed snapshot and the last attempt; at most one attempt per
        ``RECONNECT_COOLDOWN_S``. The attempt's time is taken before the call, so a
        ``reconnect`` that raises is not retried on every tick.
        """
        baseline = max(self._last_closed_at, self._last_heal_at or self._last_closed_at)
        silent_s = (now - baseline).total_seconds()
        if silent_s < STALE_ALERT_MIN * 60:
            return
        if (
            self._last_heal_at is not None
            and (now - self._last_heal_at).total_seconds() < RECONNECT_COOLDOWN_S
        ):
            return
        if self.reconnect is None:
            if not self._unbound_logged:
                self._unbound_logged = True
                log.warning(
                    "periscope silent: no reconnect bound",
                    extra={"channel": self.name, "silent_s": round(silent_s)},
                )
            return
        self._last_heal_at = now
        reconnected = self.reconnect(_RECONNECT_REASON)
        log.warning(
            "periscope silent: reconnect",
            extra={
                "channel": self.name,
                "reason": _RECONNECT_REASON,
                "silent_s": round(silent_s),
                "reconnected": reconnected,
            },
        )

    def _alert_incomplete(
        self, snap: _Snapshot, reason: str, complete: bool, stored: int, nonzero: int
    ) -> None:
        """Error event for a gated snapshot that finalized incomplete or stored no rows.

        At most one per ``INCOMPLETE_ALERT_WINDOW_S``, shared by both causes.
        ``drain`` is excluded by the caller: every after-hours deploy before 15:16 CT
        would otherwise fire it.
        """
        now = _now()
        last = self._last_incomplete_alert_at
        if last is not None and (now - last).total_seconds() < INCOMPLETE_ALERT_WINDOW_S:
            return
        self._last_incomplete_alert_at = now
        capture_message(
            "uw-stream periscope snapshot incomplete",
            level="error",
            tags={"component": "handler", "channel": self.name, "alert": "periscope_incomplete"},
            context={
                "ticker": snap.ticker,
                "snapshot_ts": snap.snapshot_ts.isoformat(),
                "reason": reason,
                "complete": complete,
                "total_rows": snap.total_rows,
                "received_rows": len(snap.rows),
                "invalid_rows": snap.invalid_rows,
                "repeated_rows": snap.repeated_rows,
                "frames": snap.frames,
                "frame_problems": snap.frame_problems,
                "stored_rows": stored,
                "nonzero_rows": nonzero,
            },
        )

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------
    async def _drain_inner(self) -> int:
        """Flush the queue as the base does, then have the writer write every job.

        ``drain`` below keeps the base class's ``run_bounded`` deadline over all of it, and
        no write can race the consumer, which the base has stopped by then. First
        ``_writes_final`` is set, so every job the writer starts from then on, among them
        the ones the base's flush queues, makes one DB attempt: a retry only pushes the
        write past the deadline. Then the base's flush, then each in-flight snapshot is
        finalized with reason ``drain``; both only queue jobs. The counts are logged
        first, the jobs already queued when the drain began and the snapshots in flight:
        if the deadline hits, the base class's event counts frames, not jobs, so this line
        and the one ``drain`` logs are what show the jobs lost. A writer that died with jobs
        queued is started again (``_ensure_writer``), then ``_writes.join()`` waits for every
        job, with no stop marker on the queue, so a full queue never blocks or drops here.
        The writer is idle after that and is cancelled and awaited.
        """
        self._writes_final = True
        queued_jobs = self._writes.qsize()
        flushed = await super()._drain_inner()
        pending = [(tk, s) for tk in self._tickers.values() for s in list(tk.inflight.values())]
        log.info(
            "periscope drain",
            extra={
                "channel": self.name,
                "inflight_snapshots": len(pending),
                "queued_jobs": queued_jobs,
            },
        )
        for tk, snap in pending:
            self._finalize(tk, snap, "drain")
        if not self._writes.empty():
            self._ensure_writer()
        await self._writes.join()
        writer = self._writer
        if writer is not None and not writer.done():
            writer.cancel()
            await asyncio.wait({writer})
        return flushed

    async def drain(self, deadline_s: float = DRAIN_DEADLINE_S) -> int:
        """The base drain, then count the jobs it left and stop a writer it left running.

        A normal drain leaves nothing: ``_drain_inner`` joined the queue and stopped the
        writer. A job is left only when the deadline hit (or ``_drain_inner`` raised): the
        base abandons the inner drain there and does not await it. Those jobs, the queued
        ones and the one being written, are counted in ``lost_rows`` and logged, whatever
        the writer's state: a writer that died with jobs queued, before ``_drain_inner``
        reached the point where it starts it again, loses them just the same. A writer still
        running is then cancelled, not awaited: a write stuck in asyncpg can take longer
        than the deadline to unwind, and ``close_pool`` is bounded at 1 s as it is for a
        flush the base abandons. The base's own "drain deadline hit" event counts frames, so
        it shows ``lost_rows: 0`` for Periscope; read this line beside it.
        """
        try:
            return await super().drain(deadline_s)
        finally:
            abandoned = self._writes.qsize() + (1 if self._writing else 0)
            if abandoned:
                state.handler(self.name).lost_rows += abandoned
                log.warning(
                    "periscope writes abandoned at drain deadline",
                    extra={"channel": self.name, "jobs": abandoned},
                )
            writer = self._writer
            if writer is not None and not writer.done():
                writer.cancel()


# ----------------------------------------------------------------------
# Rows and snapshots (pure)
# ----------------------------------------------------------------------


def _to_float(v: Any) -> float | None:
    """A finite float inside float4's range, from a number or a decimal string.

    None for anything else: None, a bool, NaN, an infinity, unparseable text, and a
    magnitude asyncpg could not encode as REAL (one such row would fail the whole
    snapshot's write).
    """
    if v is None or isinstance(v, bool):
        return None
    try:
        f = float(v) if isinstance(v, int | float | str) else None
    except (ValueError, OverflowError):
        return None
    if f is None or not math.isfinite(f) or abs(f) > _FLOAT4_MAX:
        return None
    return f


def _parse_row(
    row: Any, expiries: dict[str, date | None]
) -> tuple[tuple[date, float], _Values] | None:
    """One UW row as ``((expiry, strike), (gamma, charm, vanna))``; None when invalid.

    ``expiries`` caches the ISO strings of one frame: a frame holds a few hundred
    distinct expiries at most, over a thousand rows.
    """
    if not isinstance(row, dict):
        return None
    raw_expiry = row.get("expiry")
    if not isinstance(raw_expiry, str):
        return None
    if raw_expiry in expiries:
        expiry = expiries[raw_expiry]
    else:
        expiry = None
        if _ISO_DATE.fullmatch(raw_expiry):
            try:
                expiry = date.fromisoformat(raw_expiry)
            except ValueError:
                expiry = None
        expiries[raw_expiry] = expiry
    strike = _to_float(row.get("strike"))
    gamma = _to_float(row.get("gamma"))
    charm = _to_float(row.get("charm"))
    vanna = _to_float(row.get("vanna"))
    if expiry is None or strike is None or gamma is None or charm is None or vanna is None:
        return None
    return (expiry, strike), (gamma, charm, vanna)


def _summarize(rows: dict[tuple[date, float], _Values]) -> tuple[set[date], int]:
    """The distinct expiries of a snapshot and how many of its rows are not all zero."""
    expiries: set[date] = set()
    nonzero = 0
    for (expiry, _strike), values in rows.items():
        expiries.add(expiry)
        if any(values):
            nonzero += 1
    return expiries, nonzero


def _front_expiry_rows(snap: _Snapshot, expiries: set[date]) -> tuple[list[tuple], int]:
    """The expiry rows to write and the non-zero rows in them.

    The first ``FRONT_EXPIRY_RANKS`` expiries on or after the snapshot's CT date (an
    earlier one is a stale listing and never takes a slot), each as four arrays sorted
    by strike from its non-zero rows. An expiry with no non-zero row writes nothing.
    """
    ct_date = snap.snapshot_ts.astimezone(_CT).date()
    front = sorted(e for e in expiries if e >= ct_date)[:FRONT_EXPIRY_RANKS]
    buckets: dict[date, list[tuple[float, float, float, float]]] = {e: [] for e in front}
    for (expiry, strike), values in snap.rows.items():
        bucket = buckets.get(expiry)
        if bucket is not None and any(values):
            bucket.append((strike, *values))
    out: list[tuple] = []
    stored = 0
    for expiry in front:
        bucket = buckets[expiry]
        if not bucket:
            continue
        bucket.sort()
        stored += len(bucket)
        columns = {
            "ticker": snap.ticker,
            "snapshot_ts": snap.snapshot_ts,
            "expiry": expiry,
            "strikes": [r[0] for r in bucket],
            "gamma": [r[1] for r in bucket],
            "charm": [r[2] for r in bucket],
            "vanna": [r[3] for r in bucket],
        }
        out.append(tuple(columns[c] for c in db.PERISCOPE_EXPIRY_COLUMNS))
    return out, stored


def _header_tuple(
    snap: _Snapshot, complete: bool, reason: str, nonzero: int, stored: int, expiries_total: int
) -> tuple:
    values = {
        "ticker": snap.ticker,
        "snapshot_ts": snap.snapshot_ts,
        "total_rows": snap.total_rows,
        "received_rows": len(snap.rows),
        "invalid_rows": snap.invalid_rows,
        "repeated_rows": snap.repeated_rows,
        "nonzero_rows": nonzero,
        "stored_rows": stored,
        "expiries_total": expiries_total,
        "frames": snap.frames,
        "complete": complete,
        "finalize_reason": reason,
        "first_frame_at": snap.first_frame_at,
        "received_at": snap.received_at,
    }
    return tuple(values[c] for c in db.PERISCOPE_HEADER_COLUMNS)
