"""Abstract base for per-channel handlers.

Each handler owns:
- A bounded `asyncio.Queue` whose depth is exposed via `state.handlers`
  (keyed by handler name, NOT `state.channels` — a shared handler's name is
  its channel family, e.g. ``net_flow``, which is not a subscribable channel).
- A backpressure policy applied when the queue fills.
- A drain loop that batches and flushes on size OR time threshold. It awaits
  each flush before building the next batch, unless the class sets
  ``flush_concurrency`` above 1, in which case up to that many flushes run
  as tasks at once (see ``Handler.run``).

Subclasses implement two hooks:

    _transform(self, payload: dict) -> tuple | None
        Convert the raw WS payload into a row tuple matching `self.columns`.
        Return None to skip this row (e.g. unparseable).

    async _flush(self, rows: list[tuple]) -> None
        Persist the batch. Subclasses typically call
        ``db.bulk_insert_ignore_conflict`` here.

and may implement two optional ones:

    async _on_tick(self) -> None
        A no-op by default. ``run()`` awaits it on every batch-interval timeout
        (whether or not the batch had rows) and after every size-triggered
        flush, through ``_safe_tick``, which reports an exception it raises
        and goes on.

    _held_row_count(self) -> int
        0 by default. A subclass that holds rows outside ``_batch`` returns how
        many, so the drain deadline event counts them as lost rows too.

and may set three class attributes, each an opt-in that is safe only when calling
``_flush`` again does what the attribute needs (see the attribute's comment):

    flush_concurrency: int = 1
        Flushes in flight at once.
    isolate_bad_rows: bool = False
        A flush that fails on bad rows is split so the rest are written.
    hold_on_outage: bool = False
        A flush that fails because Neon is down or out of connections or memory is held
        and retried, not lost (``_hold_batch``). Its ``_flush`` must leave the same end
        state when it runs again on the same rows.

and may name the columns the rollups' empty-column check judges:

    watched_columns: ClassVar[tuple[tuple[str, int], ...]] = ()
        (column name, index in the row tuple) for each column UW fills on every row.
        ``_mark_written`` keeps a clock for each in ``column_filled_at``.
"""

from __future__ import annotations

import asyncio
import contextlib
import itertools
import time
from abc import ABC, abstractmethod
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import ClassVar, Final, Literal

from bounded import pause_or_stop, run_bounded
from config import settings
from db import is_outage_db_error, is_row_data_error, single_attempt
from logger_setup import log, rate_limited_log
from sentry_setup import capture_exception, capture_message, throttled_capture
from state import state

# Per-handler shutdown deadline. Railway SIGKILLs the old deploy
# RAILWAY_DEPLOYMENT_DRAINING_SECONDS (40, a Railway service variable) after
# SIGTERM. The handlers drain concurrently inside this one bound; every other
# step of main._shutdown has its own in main._SHUTDOWN_STEP_TIMEOUTS_S, and 30 s
# covers one full asyncpg ``command_timeout`` for a final flush.
# tests/test_handlers.py::test_drain_deadline_fits_railway_draining_seconds
# pins the sum of all of them against that 40 (its RAILWAY_DRAINING_SECONDS).
DRAIN_DEADLINE_S = 30.0

# Most rows one steady-state flush takes when the queue is backed up (see
# ``Handler._take_backlog``). Ten default batches: a tenth of the round trips
# when catching up after a slow flush. It stays within Postgres's parameter
# limit: a table db writes with unnest binds one parameter per column, and one
# that stays on ``VALUES`` is chunked at db.MAX_INSERT_PARAMS.
BACKLOG_BATCH_MAX = 5_000

# Maximum time we'll wait when ``ws_backpressure_policy="block"`` and the
# per-channel queue is already full. Must be << the WS ping_timeout (20s)
# so the receive task never blocks long enough to look like a hung TCP.
# 50ms is short enough that a slow handler can't stall the whole pipeline,
# long enough that a transient burst doesn't trigger spurious drops.
BLOCK_PUT_TIMEOUT_S = 0.05

# Shortest gap between two Sentry reports of a failing ``_on_tick``, per handler
# instance (see ``Handler._safe_tick``). The tick runs every batch interval (2 s by
# default), so a tick that fails every time would otherwise send 1,800 events an
# hour. Every failure is still logged; this is only the Sentry rate.
TICK_REPORT_INTERVAL_S = 600.0

# Extra ``_flush`` calls one failed batch may spend finding its bad rows (see
# ``Handler._isolate_bad_rows``; spec 2026-12-16-uw-stream-flush-bad-row-isolation, D3).
# One bad row in N costs about 2·ceil(log2 N): 18 for a 500-row batch, 26 for 5,000, so
# 64 covers two bad rows in the largest batch, and a failure that hits every row costs
# 65 calls instead of 2N - 1. A bound, not a knob.
SPLIT_CALL_BUDGET = 64

# How long ``Handler._isolate_bad_rows`` may go on starting sub-calls, counted from its
# start (D3; owner decision, open question 10). Healthy Neon answers a call in 50-300 ms,
# so the full 65 calls take about 3-20 s and this binds only when Neon is slow: at 5 s a
# call, a split would hold its writer for about 5 minutes while the queue fills and
# drop-oldest evicts. Checked between calls, so a sub-call already running finishes: one
# call can carry a split past this by up to its own retries and ``command_timeout``
# (about 92 s; about 112 s inside ``db.refusal_retry()``, which adds up to 19.5 s of
# refusal sleeps to three 30 s timeouts and their 2 s of sleeps). A bound, not a knob.
SPLIT_TIME_LIMIT_S = 30.0

# After a split that dropped every row, ran out of budget or ran out of time, the handler
# counts its failed flushes lost without splitting them for this long (D3's cooldown). A
# failure that hits every row, or a share of every batch, then costs one full split a
# minute per writer: two on option_trades (``flush_concurrency`` 2), where both flush
# tasks can pass the cooldown check before either split ends and starts it.
SPLIT_COOLDOWN_S = 60.0

# How long a held batch waits before retry n (``Handler._hold_batch``): index
# ``min(n, len - 1)``, so it doubles from 1 s and stays at 30 s, the length of one asyncpg
# ``command_timeout``. A held write retries about twice a minute at the end, light enough
# for a Neon that is waking and prompt enough that the queue behind it is short when it
# lands. The wait ends at once when a drain begins. A bound on the pace, not a knob.
HOLD_BACKOFF_S: Final = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)

# What Neon puts in a 57P03's detail when the project reached its spending limit. Only
# the owner can end that outage, so the hold reports it as an error (``_report_hold``):
# when the hold starts on it, or on the first retry that meets it (``Handler._hold_batch``).
_SPENDING_LIMIT_MARKER: Final = "SPENDING_LIMIT_EXCEEDED"


def _is_spending_limit(exc: BaseException) -> bool:
    """Whether ``exc`` is Neon's spending-limit suspension: a 57P03 naming the marker.

    Neon's docs say "error detail"; the message and the detail are both read. ``detail``
    is None on an error built in code rather than read off the wire.
    """
    detail = getattr(exc, "detail", None) or ""
    return (
        getattr(exc, "sqlstate", None) == "57P03" and _SPENDING_LIMIT_MARKER in f"{exc}\n{detail}"
    )


# Why ``Handler._isolate_bad_rows`` stopped: ``done`` when it reached every row.
SplitStop = Literal["done", "budget", "time", "error", "shutdown"]


@dataclass(slots=True)
class SplitOutcome:
    """What ``Handler._isolate_bad_rows`` did with rows whose write failed.

    ``written`` sums what the sub-calls returned (``len(subset)`` for a None), as
    ``write_count`` counts: a DO NOTHING conflict counts 0. ``dropped`` holds the single
    rows that failed with a row-data error and ``first_dropped_error`` the first of their
    errors, None when the input's one row was dropped without a call (its error is the
    caller's). ``unresolved`` holds the rows it never wrote because it stopped early:
    ``stop_reason`` ``budget`` after ``SPLIT_CALL_BUDGET`` calls, ``time`` once
    ``SPLIT_TIME_LIMIT_S`` had passed since it started, ``error`` on an error that is not
    row data, ``shutdown`` once ``_stopping`` was set. ``stop_error`` is the error that
    stopped it: that error, or for ``budget`` and ``time`` the last row-data error before
    the budget or the time ran out. It is None for ``done`` and ``shutdown``, and for a
    ``time`` stop when no sub-call had failed yet (the slow one wrote its rows); the
    caller then falls back to the first dropped row's error, else to the first call's.
    ``dropped`` and ``unresolved`` keep arrival order.
    """

    written: int = 0
    dropped: list[tuple] = field(default_factory=list)
    first_dropped_error: Exception | None = None
    unresolved: list[tuple] = field(default_factory=list)
    calls: int = 0
    stop_reason: SplitStop = "done"
    stop_error: Exception | None = None


# Sentinel pushed into a handler's queue by ``drain()`` to wake the
# consumer when it's parked in ``wait_for(queue.get())``. The consumer
# checks for object identity (not equality) so any incoming dict from
# the wire can never accidentally match.
_STOP_SENTINEL: object = object()


class Handler(ABC):
    """Per-channel queue + drain loop."""

    name: str

    # Queue capacity in payloads. None takes ``settings.ws_queue_size`` when the
    # handler is built, so a handler that does not set one follows that setting.
    queue_size: int | None = None

    # Flushes in flight at once. 1 awaits each flush before the next batch is
    # built. Above 1, ``run`` starts each flush as a task and builds the next
    # batch while up to this many write, so a subclass may only raise it when its
    # ``_flush`` shares no mutable state between calls and its writes commit in
    # either order (``ON CONFLICT DO NOTHING`` on a source key does).
    flush_concurrency: int = 1

    # Whether a flush that fails on bad rows is split so the rest are written. Then
    # ``_safe_flush`` calls ``_flush`` again on halves of the failed batch, in order, down
    # to single rows, and loses only the rows that still fail (``_isolate_bad_rows``).
    # Same opt-in rule as ``flush_concurrency``: a subclass sets it True only when calling
    # its ``_flush`` again on a subset of the same rows, in order, is safe.
    isolate_bad_rows: bool = False

    # Whether a first write that fails because Neon is down or out of connections or memory
    # (``db.is_outage_db_error``) is held and retried, so the batch survives the outage,
    # instead of counted lost. Then ``_safe_flush`` hands the batch to ``_hold_batch``, which
    # waits (``HOLD_BACKOFF_S``) and calls ``_flush`` again on the same rows until one write
    # lands. A subclass sets it True only when its ``_flush`` can run again on the same rows
    # and leave the same end state: the first attempt may have written part or all of them
    # before it failed. Not for a handler that must keep transforming in real time (the
    # consumer waits inside the hold), nor for one whose write has side effects beyond its
    # rows.
    hold_on_outage: bool = False

    # The columns the rollups' empty-column check judges, each as (name, index in the row tuple
    # ``_transform`` returns). A column belongs here only when UW fills it on every row, so a
    # table whose rows keep landing with it NULL on every row means a field was renamed or
    # dropped and the parser wrote NULL. A subclass builds the list from its ``_COLUMNS``
    # with ``_COLUMNS.index(name)``, so a reorder moves the index with the name. A fixed list
    # per class: the clocks and the watch's fired state hold one entry for each, and no more.
    watched_columns: ClassVar[tuple[tuple[str, int], ...]] = ()

    def __init__(self, name: str) -> None:
        if self.flush_concurrency < 1:
            raise ValueError(f"flush_concurrency must be at least 1, got {self.flush_concurrency}")
        self.name = name
        # Register a zeroed counters row now so /metrics → handlers lists every
        # handler built at boot, not only those that have seen traffic. Bounded:
        # keyed by the closed set of handler names.
        state.handler(name)
        queue_size = settings.ws_queue_size if self.queue_size is None else self.queue_size
        self.queue: asyncio.Queue[dict] = asyncio.Queue(maxsize=queue_size)
        # Resolve once at construction so hot path is allocation-free.
        self._batch_size = settings.ws_batch_size
        self._batch_interval = settings.ws_batch_interval_ms / 1000.0
        self._policy = settings.ws_backpressure_policy
        # Promoted from a local in ``run()`` so ``drain()`` can grab any
        # in-flight rows that haven't crossed the size/time threshold yet.
        # Mutated only on the consumer task — no lock needed.
        self._batch: list[tuple] = []
        # Flipped to True by ``drain()`` so ``run()`` exits its next
        # iteration cleanly instead of being torn down mid-await with a
        # CancelledError that would discard the in-memory batch.
        self._stopping: bool = False
        # Set when ``run()`` actually exits, so ``drain()`` can wait for the
        # consumer to release the queue and the batch before pulling the
        # remaining items itself.
        self._stopped: asyncio.Event = asyncio.Event()
        # Drain bookkeeping, read by ``drain()`` when its deadline hits so the
        # Sentry event names the stage and counts queued rows exactly:
        # ``_sentinel_queued`` is True while the wake-up sentinel sits in the
        # queue (it is not a row), and whoever dequeues it clears the flag.
        self._drain_stage: str = "idle"
        self._sentinel_queued: bool = False
        # The task running ``run()``, so a drain that gives up on the consumer's
        # in-flight flush can cancel it (see ``drain``).
        self._consumer: asyncio.Task | None = None
        # Concurrent flushes only (flush_concurrency > 1). ``_flush_slots`` holds
        # one permit per writer: the consumer takes one before it starts a flush
        # and the flush task's done callback gives it back, so at most
        # ``flush_concurrency`` tasks exist and ``_flush_tasks`` (task → the rows
        # it writes) never grows past that. Both stay untouched at 1.
        self._flush_slots = asyncio.Semaphore(self.flush_concurrency)
        self._flush_tasks: dict[asyncio.Task, list[tuple]] = {}
        # ``_safe_tick``'s Sentry throttle: the monotonic time of the last failure
        # sent (None until the first), and the failures logged but not sent since
        # then. Two scalars, touched only on the consumer task.
        self._tick_last_report: float | None = None
        self._tick_failures_not_sent: int = 0
        # The split's cooldown (``_split_cooldown_active``): the monotonic time until which
        # a failed flush, or a failed night-hold write, is counted lost without a split.
        # None until a split first starts one.
        self._split_cooldown_until: float | None = None
        # The hold (``hold_on_outage``). ``_stop_requested`` is set by ``_drain_inner`` beside
        # ``_stopping`` and wakes a held batch's wait at once. ``_handed_back`` collects the
        # rows given up to the drain (``_hand_back``): a held batch, or the rows a split
        # stopped by shutdown left unresolved. A flat list, at most
        # ``flush_concurrency`` batches of ``BACKLOG_BATCH_MAX`` rows, which the drain
        # moves to the front of its batch and then sets ``_hand_back_closed``, so a write made
        # after that is lost as today (``_takes_hold``). The bound holds because a hand-back
        # only happens once ``_stopping`` is set, and by then at most ``flush_concurrency``
        # flushes can be running or start: above 1, ``_flush_batch`` starts no task once
        # ``_stopping`` is set; at 1 the consumer awaits its one flush. Each hands back once,
        # a whole batch (a hold) or what its split left unresolved (``_flush_split``, a part
        # of the batch). ``_active_holds`` maps each running
        # hold's id (from ``_hold_ids``) to its row count and UTC start, at most one entry per
        # flush in flight, and feeds the ``held_*`` gauges.
        self._stop_requested: asyncio.Event = asyncio.Event()
        self._handed_back: list[tuple] = []
        # How many rows each hand-back added to ``_handed_back``, in order: one entry per
        # hand-back, so at most ``flush_concurrency``. The drain writes each as a slice of
        # its own (``_drain_inner`` 2b), because a hand-back can carry the bad row that
        # started a split, and a slice that fails on row data is lost whole once ``_stopping``
        # is set: newer rows must not share it.
        self._hand_back_sizes: list[int] = []
        self._hand_back_closed: bool = False
        self._active_holds: dict[int, tuple[int, datetime]] = {}
        self._hold_ids = itertools.count()
        # The write clock: the wall-clock time (UTC) a write of this handler last landed. None
        # until the first one, and again after a restart. ``_mark_written`` moves it, and only
        # once the database has taken the rows: a flush that raises leaves it where it was, and
        # one whose rows were all duplicates (ON CONFLICT skipped them) counts, since the
        # channel delivered them. No flush is empty (the consumer flushes only a non-empty
        # batch). Moved by ``_safe_flush`` (a ``_flush`` that returns), ``_hold_batch`` (a
        # retry that lands) and ``_flush_split`` (the rows a split landed), never by
        # ``_isolate_bad_rows``: Interval B/A's alert write and the night hold's held-write split
        # share that helper and are not this clock's writes. A ``NightHoldHandler`` whose
        # ``_flush`` holds its rows in memory returns 0 and moves the clock on that return, so
        # for it the clock is not a database write; no night-hold handler is watched.
        self.last_written_at: datetime | None = None
        # One clock per watched column, the same shape: the time (UTC) a landed write last carried
        # a value there, None until one does and again after a restart. ``_mark_written`` moves
        # them with the write clock, from the rows that write landed (for gex, the rows before
        # its dedupe; see ``_mark_written``). The keys are the fixed ``watched_columns``, so
        # the dict never grows.
        self.column_filled_at: dict[str, datetime | None] = {
            name: None for name, _index in type(self).watched_columns
        }

    # ------------------------------------------------------------------
    # Producer side — called by the router on every payload.
    # ------------------------------------------------------------------
    async def enqueue(self, payload: dict) -> None:
        """Push a payload onto the queue.

        Non-blocking. Drops or blocks per the configured backpressure
        policy when the queue is full. Drop counter is exposed via
        /metrics so we can distinguish "we fell behind" from "the
        server stopped sending".
        """
        try:
            self.queue.put_nowait(payload)
        except asyncio.QueueFull:
            if self._policy == "drop_oldest":
                # Make room by evicting the oldest, then enqueue. The
                # eviction itself is a dropped payload — increment the
                # counter on the success path, not just the (essentially
                # impossible in single-threaded asyncio) double-fail path.
                try:
                    self.queue.get_nowait()
                    self.queue.task_done()
                    state.handler(self.name).drop_count += 1
                except asyncio.QueueEmpty:
                    pass
                try:
                    self.queue.put_nowait(payload)
                except asyncio.QueueFull:
                    state.handler(self.name).drop_count += 1
            elif self._policy == "drop_newest":
                state.handler(self.name).drop_count += 1
            elif self._policy == "block":
                # Bounded await so the WS receive task can never freeze
                # waiting on a slow handler. On timeout, drop the payload
                # and increment the same counter the drop_* policies use
                # so /metrics stays consistent across policies.
                try:
                    await asyncio.wait_for(
                        self.queue.put(payload),
                        timeout=BLOCK_PUT_TIMEOUT_S,
                    )
                except TimeoutError:
                    state.handler(self.name).drop_count += 1
                    log.warning(
                        "block-policy put timed out, dropping payload",
                        extra={
                            "channel": self.name,
                            "timeout_s": BLOCK_PUT_TIMEOUT_S,
                        },
                    )
            else:
                # Defensive — pydantic validates this, but in case.
                state.handler(self.name).drop_count += 1
        finally:
            # Hot path: one state lookup, one compare. The consumer only ever
            # lowers the depth, so the peak is always reached here.
            metrics = state.handler(self.name)
            depth = self.queue.qsize()
            metrics.queue_depth = depth
            if depth > metrics.interval_queue_hwm:
                metrics.interval_queue_hwm = depth

    def _reject_shape(self, field: str, value: object) -> None:
        """Count and report a payload dropped before the queue for a field of the wrong type.

        For a handler whose ``enqueue`` filters the firehose on one field (a set lookup
        raises on a list or dict). Adds 1 to ``shape_rejects``, which is not part of
        ``drop_count``, and logs one ``shape_reject`` warning a minute per handler. The
        handler's name is the key because ``enqueue`` is given no channel, and the handlers
        that call this are named for their channel family. The line carries the value's
        type, never the value: a frame is not ours to copy into a log.
        """
        state.handler(self.name).shape_rejects += 1
        rate_limited_log.warning(
            scope="handler",
            kind="shape_reject",
            message="payload field has the wrong type",
            extra={"channel": self.name, "field": field, "value_type": type(value).__name__},
            key=self.name,
        )

    # ------------------------------------------------------------------
    # Consumer side — runs forever as a background task.
    # ------------------------------------------------------------------
    async def run(self) -> None:
        """Drain the queue, batch by size or time, flush.

        Exits cleanly when ``self._stopping`` is set so ``drain()`` can
        take over the in-memory batch without racing the consumer.

        A batch is flushed by ``_flush_batch``: awaited here when
        ``flush_concurrency`` is 1, started as one of at most that many flush
        tasks otherwise. Exiting does not end those tasks; ``drain()`` waits for
        them. A cancel of this task does end them.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._batch_interval
        self._stopped.clear()
        self._consumer = asyncio.current_task()

        try:
            while not self._stopping:
                timeout = max(0.0, deadline - loop.time())
                timed_out = False
                try:
                    payload = await asyncio.wait_for(self.queue.get(), timeout=timeout)
                except TimeoutError:
                    timed_out = True
                if timed_out:
                    # Time-based flush: drain whatever we have even if small. The
                    # tick follows it, and runs on an idle interval too. This is
                    # outside the ``except`` block on purpose: an exception raised
                    # inside it would carry the TimeoutError as its ``__context__``.
                    if self._batch:
                        await self._flush_batch()
                    await self._safe_tick()
                    deadline = loop.time() + self._batch_interval
                    continue

                # ``drain()`` wakes us by pushing the sentinel. Honor it
                # immediately — leave any remaining queue items for
                # ``drain()`` to collect via get_nowait().
                if payload is _STOP_SENTINEL:
                    self._sentinel_queued = False
                    self.queue.task_done()
                    state.handler(self.name).queue_depth = self.queue.qsize()
                    break

                # None of these raises: _add_row reports a bad payload, _safe_flush
                # a failed write and _safe_tick a failed tick, so the loop survives
                # all three.
                try:
                    self._add_row(payload)
                    if len(self._batch) >= self._batch_size:
                        self._take_backlog()
                        await self._flush_batch()
                        await self._safe_tick()
                        deadline = loop.time() + self._batch_interval
                finally:
                    self.queue.task_done()
                    state.handler(self.name).queue_depth = self.queue.qsize()
        except asyncio.CancelledError:
            # At 1 the cancel reached the flush this task was awaiting. Flush
            # tasks are not awaited here, so cancel them with it: none may
            # outlive the consumer that started it.
            self._cancel_flush_tasks()
            raise
        finally:
            self._stopped.set()

    async def _flush_batch(self) -> None:
        """Write ``self._batch`` and leave it empty, unless a drain has begun (above 1; see below).

        At ``flush_concurrency`` 1 that is ``await _safe_flush`` and a reset,
        exactly as before. Above 1 it waits for a free writer, hands the batch to
        a task running ``_safe_flush`` and returns, so ``run`` builds the next
        batch while the write goes on. While it waits the batch stays in
        ``self._batch``, where a drain deadline counts it. Batches start in the
        order they were built and may finish in either, which the idempotent
        writes allow.

        A drain that began while the batch waited for a writer, or before this call
        (``_stopping``), starts no task: the writer is given back and the rows stay in
        ``self._batch``, which ``run`` then leaves for the drain's final flush. Without
        this, a hold that hands its rows back frees a writer, and a task started for the
        next batch would spend the drain's deadline on its first write against a Neon that
        is down (spec 2026-12-20-uw-stream-lease-acquire-and-flush-hold-design, Part 3.4).
        It applies to every handler above concurrency 1, held or not.
        """
        if self.flush_concurrency == 1:
            await self._safe_flush(self._batch)
            self._batch = []
            return
        await self._flush_slots.acquire()
        if self._stopping:
            self._flush_slots.release()
            return
        batch, self._batch = self._batch, []
        task = asyncio.create_task(self._safe_flush(batch), name=f"flush:{self.name}")
        self._flush_tasks[task] = batch
        task.add_done_callback(self._on_flush_task_done)

    def _on_flush_task_done(self, task: asyncio.Task) -> None:
        """Give the writer back, and collect how the flush task ended.

        Nobody awaits a flush task, and an exception no one retrieves is only
        reported when the task is garbage collected ("Task exception was never
        retrieved"). ``_safe_flush`` swallows what a flush raises, so an
        exception here is a failure of its own bookkeeping: report it. A task
        that was cancelled, or that ended with an exception while being
        cancelled (asyncpg turns a cancel into InterfaceError mid-unwind), is the
        cancel we asked for and was never a failed write.
        """
        self._flush_tasks.pop(task, None)
        self._flush_slots.release()
        if task.cancelled():
            return
        exc = task.exception()
        if exc is None or task.cancelling():
            return
        tags = {"component": "handler", "channel": self.name, "stage": "flush_task"}
        capture_exception(exc, tags=tags)
        log.error("flush task failed", extra={"channel": self.name, "err": str(exc)})

    def _cancel_flush_tasks(self) -> None:
        """Cancel every flush still running; do not wait for them to unwind."""
        for task in list(self._flush_tasks):
            task.cancel()

    def _add_row(self, payload: dict, *, stage: str | None = None) -> None:
        """Transform one payload onto the batch; report a bad one, never raise.

        A payload shape change can fail every frame, so the report is throttled per
        handler: at most 10 events a minute (``ThrottledCapture``), the rest only
        counted. The sample is built as the event is sent, not before, so a payload held
        back never pays for ``str(payload)``.
        """
        try:
            row = self._transform(payload)
            if row is not None:
                self._batch.append(row)
        except Exception as exc:
            tags = {"component": "handler", "channel": self.name}
            if stage is not None:
                tags["stage"] = stage
            throttled_capture.exception(
                exc,
                site="handler",
                handler=self.name,
                tags=tags,
                context=lambda: {"sample": str(payload)[:500]},
            )

    def _take_backlog(self) -> None:
        """Top a full batch up from the queue, to at most BACKLOG_BATCH_MAX rows.

        A full batch with more payloads waiting means a backlog, usually built
        up during a slow flush. Writing it ``batch_size`` rows per round trip
        can fall further behind until the drop-oldest queue starts evicting,
        so take what is already queued (non-blocking) into this one flush.
        db's bulk helpers chunk it under the Postgres parameter limit on a table
        that stays on ``VALUES``; an unnest statement needs no chunks.
        Pulls at most the remaining room, so skipped payloads can't extend it.
        """
        for _ in range(BACKLOG_BATCH_MAX - len(self._batch)):
            try:
                payload = self.queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            try:
                if payload is _STOP_SENTINEL:
                    # drain() queued this: exit, and leave the rest for drain().
                    # At concurrency 1 the batch in hand is flushed first; above 1
                    # _flush_batch leaves it for the drain's final flush.
                    self._sentinel_queued = False
                    self._stopping = True
                    break
                self._add_row(payload)
            finally:
                self.queue.task_done()

    # ------------------------------------------------------------------
    # Shutdown — called from main on SIGTERM / SIGINT.
    # ------------------------------------------------------------------
    async def drain(self, deadline_s: float = DRAIN_DEADLINE_S) -> int:
        """Flush remaining queue + in-memory batch before shutdown.

        Steps:
          1. Signal ``run()`` to stop pulling from the queue.
          2. Wait for it to exit, including any flush it is in the middle
             of, and for every flush task it started (when
             ``flush_concurrency`` is above 1), so none of them writes rows
             the final flush writes too. A batch held through an outage
             (``hold_on_outage``) is handed back here: its backoff wait ends
             at once (``_stop_requested``), and once any retry already in
             flight returns (it may run to its connect timeout plus
             ``command_timeout``, or to the deadline), its rows wait in
             ``_handed_back``. They then go to the front of the in-memory
             batch, ahead of the queued rows, which are newer, and the
             hand-back closes (``_hand_back_closed``).
          3. Drain whatever is still in ``self.queue``.
          4. Append the drained items to the in-memory batch (after
             ``_transform``-ing them — same pipeline as the steady-state
             ``run()`` loop).
          5. Call ``_safe_flush`` with everything we collected, in slices of
             at most ``BACKLOG_BATCH_MAX`` rows, each a single DB attempt
             with no transient retry. Each hand-back is a slice of its own,
             in the order they were handed back, ahead of the rest: it can
             hold the bad row that started a split, and a slice that fails
             on row data is lost whole now, so it must not share one with
             newer rows.

        Capped at ``deadline_s`` total so the drain finishes inside
        Railway's SIGTERM-to-SIGKILL window (see ``DRAIN_DEADLINE_S``). The
        cap is hard: at the deadline the inner drain is cancelled and
        abandoned (``run_bounded``), not awaited, because a flush stuck in a
        DB call can take longer than the deadline to unwind. The rows still
        in memory, in the queue or held by the subclass outside ``_batch``
        (``_held_row_count``) are lost; that is logged and sent to Sentry with
        the counts.

        Returns the number of rows attempted to flush (``_safe_flush``
        swallows DB errors, so a non-zero return does NOT prove the rows
        landed in Postgres — see ``_safe_flush`` for the per-row
        write-count instrumentation).
        """
        try:
            return await run_bounded(self._drain_inner(), deadline_s, name=f"drain:{self.name}")
        except TimeoutError:
            # Either run() or a flush task it started is still inside a slow
            # or stalled flush ("consumer_busy"), or drain's own final flush
            # is ("final_flush"). Either way the rows that were not written
            # are in self._batch (the flush in flight plus, in the final
            # flush, the slices after it) and in the batches of the flush
            # tasks still running (flush_concurrency above 1; a finished task
            # has no rows left to lose), plus whatever a subclass holds outside
            # the batch. The wake-up sentinel is not a row. So are the rows a hold
            # handed back that the drain has not yet moved into ``_batch`` (before
            # that move they are in ``_handed_back``, after it in ``_batch``, where
            # the same reads count them once). A batch still inside a hold is in
            # ``_batch`` (at 1) or its task's batch (above 1), counted there.
            # Nothing awaits between the deadline and these reads, so the
            # cancelled inner drain has not touched the batch or the queue yet.
            in_flight = [rows for task, rows in self._flush_tasks.items() if not task.done()]
            in_memory = (
                len(self._batch) + sum(len(rows) for rows in in_flight) + len(self._handed_back)
            )
            queued = self.queue.qsize() - (1 if self._sentinel_queued else 0)
            # Rows a subclass holds outside ``_batch`` are lost too. Read with the
            # other two counts, before anything awaits.
            held = self._held_row_count()
            context = {
                "deadline_s": deadline_s,
                "in_memory_batch": in_memory,
                "queue_remaining": queued,
                "held_rows": held,
                "lost_rows": in_memory + queued + held,
                "in_flight_flushes": len(in_flight),
            }
            log.warning(
                "drain deadline exceeded; unflushed rows lost",
                extra={"channel": self.name, "stage": self._drain_stage, **context},
            )
            capture_message(
                "uw-stream drain deadline hit; unflushed rows lost",
                level="warning",
                tags={"component": "handler", "channel": self.name, "stage": self._drain_stage},
                context=context,
            )
            # In "consumer_busy" run() is still inside the flush whose rows were
            # just reported lost, or flush tasks are. Cancel them: left running
            # they would write rows the event called lost, or fail later and
            # count the same rows again in lost_rows, which the drop reporter's
            # final pass sends a second time. The consumer may have exited
            # already, leaving only flush tasks, so cancel those on their own.
            if self._drain_stage == "consumer_busy":
                if self._consumer is not None:
                    self._consumer.cancel()
                self._cancel_flush_tasks()
            return 0

    async def _drain_inner(self) -> int:
        """The body of drain(); separated so ``run_bounded`` can wrap it."""
        # 1. Signal the consumer to exit. ``run()`` checks the flag
        #    between iterations and also short-circuits on the sentinel.
        self._stopping = True
        # Wakes a held batch's wait (``_hold_batch``), which hands its rows back.
        self._stop_requested.set()
        self._drain_stage = "consumer_busy"
        # 1a. Wake the consumer if it's parked in ``wait_for(queue.get())``
        #     — otherwise it would sleep up to ``_batch_interval`` (default
        #     2s) before noticing _stopping. ``put_nowait`` may raise
        #     QueueFull under sustained load; in that case the consumer
        #     will see ``_stopping`` after its next item lands or its
        #     batch-interval timeout expires, whichever comes first.
        with contextlib.suppress(asyncio.QueueFull):
            self.queue.put_nowait(_STOP_SENTINEL)  # type: ignore[arg-type]
            self._sentinel_queued = True
        # 2. Wait for the consumer to exit. It may be inside a flush on a
        #    slow or stalled Neon. Touching ``self._batch`` before it exits
        #    would race that flush: both paths could write the same rows,
        #    a duplicate on any table without ON CONFLICT DO NOTHING. So wait,
        #    bounded only by drain()'s deadline, which reports the rows if
        #    the consumer never finishes (or was never started).
        await self._stopped.wait()
        # 2a. Wait for the flush tasks it started, for the same reason: the
        #     final flush below must not write rows one of them still holds.
        #     The consumer has exited, so no new one can start. A task leaves
        #     ``_flush_tasks`` when it finishes, however it ends.
        while self._flush_tasks:
            await asyncio.wait(list(self._flush_tasks))
        self._drain_stage = "final_flush"
        # 2b. Move the rows a hold handed back to the front of the batch: they are older
        #     than every row built after them, which matters to a last-write-wins key
        #     (gex_strike_expiry). No hold can be running: step 2a waited out every flush
        #     task, and at concurrency 1 the consumer has returned. Close the hand-back
        #     here too, so a write made from now on, this method's own final flush or
        #     whatever a subclass writes after ``super()._drain_inner()`` returns (the
        #     night hold's held write, Periscope's writer), is lost as today if it
        #     fails (``_takes_hold``): nothing would collect a hand-back made then. No
        #     ``await`` between these lines, so the deadline handler in ``drain()``
        #     sees each row in ``_handed_back`` or in ``_batch``, never both or neither.
        #     ``hand_back_sizes`` says where each hand-back ends, for the final flush.
        self._batch[:0] = self._handed_back
        self._handed_back = []
        hand_back_sizes, self._hand_back_sizes = self._hand_back_sizes, []
        self._hand_back_closed = True

        # 3. Drain remaining payloads from the queue and run them
        #    through the same _transform path as steady-state. Skip the
        #    sentinel (if present) — it's only there to wake ``run()``.
        while True:
            try:
                payload = self.queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            if payload is _STOP_SENTINEL:
                self._sentinel_queued = False
                self.queue.task_done()
                continue
            try:
                self._add_row(payload, stage="drain_transform")
            finally:
                self.queue.task_done()

        state.handler(self.name).queue_depth = self.queue.qsize()

        # 4 + 5. Final flush of the combined batch, one DB attempt per slice.
        #    A transient retry would add backoff plus another 30 s
        #    command_timeout, which only runs past the deadline. The queue
        #    can hold ``queue_size`` rows (ws_queue_size, 50,000 by default;
        #    200,000 for the shared option-trade handler), so go out in
        #    BACKLOG_BATCH_MAX slices rather than as one write of them all (one
        #    statement that large, or on a table that stays on ``VALUES`` one
        #    transaction of dozens of INSERTs). Rows leave ``self._batch`` only
        #    once their slice returns, so a deadline hit counts the slice in
        #    flight and the slices not yet started as lost, and nothing already
        #    written.
        #    Each hand-back is a slice of its own (cut to BACKLOG_BATCH_MAX only if a
        #    batch ever exceeded it: ``_take_backlog`` stops at the cap, but
        #    ``ws_batch_size`` has no bound), in the order they were handed back, and
        #    the rest follows in BACKLOG_BATCH_MAX slices. A hand-back can hold the bad
        #    row that started a split; with ``_stopping`` set a slice that fails on row
        #    data is lost whole (``_may_split``), so it must not share one with the
        #    newer rows.
        cuts: list[int] = []
        for size in hand_back_sizes:
            full, rest = divmod(size, BACKLOG_BATCH_MAX)
            cuts += [BACKLOG_BATCH_MAX] * full + ([rest] if rest else [])
        slice_lengths = iter(cuts)
        flushed = len(self._batch)
        with single_attempt():
            while self._batch:
                chunk = self._batch[: next(slice_lengths, BACKLOG_BATCH_MAX)]
                await self._safe_flush(chunk)
                del self._batch[: len(chunk)]
        return flushed

    async def _safe_flush(self, rows: list[tuple]) -> None:
        """Flush wrapped so a DB error never kills the drain loop.

        Honest write-count reporting (Phase 3 / M2): ``write_attempted``
        bumps by ``len(rows)`` regardless of outcome, so observers can
        compute a dedup or failure rate. ``write_count`` reflects what
        ``_flush`` returned — the rows the database actually accepted —
        when the subclass returns an int; otherwise it falls back to
        ``len(rows)`` so legacy subclasses without a return value are
        unaffected. A flush that raises adds ``len(rows)`` to
        ``lost_rows``: those rows are not retried after this, unless the split or
        the hold below takes them up (the hold adds to ``lost_rows`` only when a
        retry later fails with an error it can neither hold nor split). The
        exception is a task that is being cancelled: whatever the flush raised
        then is the cancel unwinding, so it is re-raised and nothing is counted.

        The flush stats (``flushes``, ``flush_rows``, ``flush_seconds`` and the
        interval maxima, see ``HandlerMetrics``) time the ``await
        self._flush(rows)`` alone, so retries and backoff inside it count and
        the failure bookkeeping below does not. They are recorded on success and
        on failure, and on neither when the task is being cancelled.

        The write clock (``last_written_at``) moves when ``_flush`` returns, whatever it
        returned (a count of 0 is a write of rows the table already had), and never when it
        raises. The hold and the split below move it for what they land themselves.

        The split (``isolate_bad_rows``; spec
        2026-12-16-uw-stream-flush-bad-row-isolation, D4): when ``_may_split``
        holds (an opted-in handler, more than one row, a row-data error, no
        shutdown, no cooldown), the batch is not lost whole. ``_flush_split``
        writes it again in halves and counts what came of it: ``write_attempted``
        still once, ``write_count`` what the halves wrote, ``lost_rows`` the rows
        dropped or left unresolved, and one flush record timed over the first
        call and the split. It reports one ``flush failed`` line and one capture
        (throttled, see ``_report_lost``) only when it lost rows. Every other failure
        takes the path above. A split that stops on shutdown or on an outage error
        leaves rows unresolved; for a handler that opted in to the hold they are not
        lost but handed back or held (``_flush_split``), and only the rows dropped for
        bad data count lost.

        The hold (``hold_on_outage``; spec
        2026-12-20-uw-stream-lease-acquire-and-flush-hold-design, Part 3): a first
        write that fails with an outage error (``db.is_outage_db_error``) is not lost.
        ``_takes_hold`` decides, before the split, and ``_hold_batch`` runs below the
        ``except`` for the same reason the split does. The first write is counted as
        above (``write_attempted`` once, one flush record). The hold's retries add to
        ``write_count`` and the flush stats but not to ``write_attempted``; a failure
        it leaves for today's path is counted lost or split as above, from the retry's
        error, and a hold sends no per-attempt ``flush failed`` capture. A batch the
        hold hands back to the drain (``_handed_back``) is counted again by the drain's
        final flush, which is a new attempt: ``write_attempted`` counts first attempts
        and drain attempts, not distinct rows.
        """
        flush_s: float | None = None  # set once _flush has returned or raised
        split_after: Exception | None = None  # a row-data error the split takes up
        hold_after: Exception | None = None  # an outage error the hold takes up
        # Read before the try, so the split below can time the first call with it.
        started = time.monotonic()
        try:
            # Inside the try so a hypothetical state.handler() failure
            # is caught by the same except — preserves the "flush wrapped
            # so a DB error never kills the drain loop" contract even if
            # the metrics surface ever grows beyond pure dict access.
            state.handler(self.name).write_attempted += len(rows)
            try:
                inserted = await self._flush(rows)
            finally:
                flush_s = time.monotonic() - started
            # Only here, once ``_flush`` has returned: a raise or a cancel never reaches it,
            # and a flush whose rows all hit DO NOTHING (``inserted`` 0) still counts.
            self._mark_written(rows)
            written = inserted if isinstance(inserted, int) else len(rows)
            state.handler(self.name).write_count += written
            self._record_flush(len(rows), flush_s)
        except Exception as exc:
            # A cancel can reach us as an ordinary exception: unwinding a
            # cancelled query, asyncpg raises InterfaceError when the ROLLBACK
            # cannot run on the terminated connection. That is not a failed
            # flush. Re-raise so a drain abandoned at its deadline stops here
            # instead of flushing the next slice, and so the rows are not counted
            # lost a second time (the deadline event already reported them).
            if (task := asyncio.current_task()) is not None and task.cancelling():
                raise
            if self._takes_hold(exc):
                # Only note the error here. The hold runs below, outside this block,
                # as the split does: its own errors must not carry this one as their
                # ``__context__``. The first write's flush record goes in now.
                if flush_s is not None:
                    self._record_flush(len(rows), flush_s)
                hold_after = exc
            elif self._may_split(rows, exc):
                # Only note the error here. The split runs below, outside this
                # block: an exception raised inside it would carry this batch-wide
                # error as its ``__context__``, which Sentry sends with every event.
                split_after = exc
            else:
                if flush_s is not None:
                    self._record_flush(len(rows), flush_s)
                self._report_lost(rows, exc)
        if hold_after is not None:
            await self._hold_batch(rows, hold_after)
        elif split_after is not None:
            await self._flush_split(rows, split_after, started)

    def _report_lost(self, rows: list[tuple], exc: BaseException) -> None:
        """Count a batch whose write failed lost, and report it: today's lost path.

        ``lost_rows`` by the batch size, one ``stage=flush`` capture and one ``flush
        failed`` log line. Shared by ``_safe_flush`` and the hold, whose retry can fail
        with an error that takes this path.

        A database shape change fails every batch, one every ``batch_interval``, so the
        capture is throttled (``ThrottledCapture``): at most 10 events a minute for this
        handler, shared with ``_report_split_loss``. The line is written for every batch,
        one per batch interval at most, and says in ``sent_to_sentry`` whether this
        batch's event was sent.
        """
        state.handler(self.name).lost_rows += len(rows)
        sent = throttled_capture.exception(
            exc,
            site="flush",
            handler=self.name,
            tags={"component": "handler", "channel": self.name, "stage": "flush"},
            context={"batch_size": len(rows)},
        )
        log.error(
            "flush failed",
            extra={
                "channel": self.name,
                "batch_size": len(rows),
                "err": str(exc),
                "sent_to_sentry": sent,
            },
        )

    def _takes_hold(self, exc: BaseException) -> bool:
        """Whether a failed first write of a batch is held, not lost or split.

        The same rule decides the stop error of a split (``_takes_unresolved``).
        True for a handler that opted in (``hold_on_outage``), an outage error
        (``db.is_outage_db_error``) and a hand-back that is still open. The last
        keeps every write after the drain's move of ``_handed_back`` into its batch
        (``_drain_inner`` 2b) on today's path: the base final flush, which runs with
        ``_stopping`` set and would hand its rows back to a list nothing writes or
        counts, and any write a subclass makes once ``super()._drain_inner()`` returns.
        It keys on ``_hand_back_closed``, not on ``_drain_stage``, which subclasses set
        to stages of their own (the night hold's is ``held_write``).
        """
        return self.hold_on_outage and not self._hand_back_closed and is_outage_db_error(exc)

    async def _hold_batch(
        self,
        rows: list[tuple],
        exc: BaseException,
        *,
        retry_from: int = 0,
        report: bool = True,
    ) -> None:
        """Keep a batch whose write failed on an outage until a write lands, or hand it back.

        ``exc`` is the outage error of the first write, or, when ``_flush_split`` hands
        over the rows a split left unresolved (``rows`` is then those rows, a part of the
        batch), the outage error that stopped the split. The batch is held,
        and written again after each wait of ``HOLD_BACKOFF_S`` (the last repeats), each
        retry a ``_flush`` of the same rows under ``single_attempt()`` so this loop alone
        sets the pace. A retry that fails with an outage error waits and tries again
        (``held_retries``, a rate limited warning). One that fails with anything else
        leaves the hold and takes today's path for that error: the split when
        ``_may_split`` allows, else the batch is lost and reported. One that lands adds
        to ``write_count`` and logs ``flush hold recovered``. Each attempt is recorded
        with ``_record_flush``; none adds to ``write_attempted``. A hold sends a Sentry
        message when it starts with none other running (``_start_hold``), and no
        per-attempt capture. It sends a second, at most one a call, on the first retry
        that fails with the spending limit (``_is_spending_limit``) unless the start's
        message was that report already: a hold that started on a timeout is a warning,
        and the owner is emailed only on the error with ``reason=neon_spending_limit``,
        so the retry that finds the limit sends it (``_report_hold``). Two overlapping
        holds may each send it; Sentry groups them.

        ``retry_from`` and ``report`` carry a chain of rounds. A held retry that fails on
        row data splits (below), and a split that meets the outage again holds what it
        left unresolved, so the hold, the split and a new hold follow one another with
        no limit but the outage's end. The split passes the next backoff step as
        ``retry_from`` (the first wait is ``HOLD_BACKOFF_S[retry_from]``, the last step
        repeating) and ``report=False``, so the chain keeps its backoff and sends its one
        start message, not one a round. A round's retry may still send the spending-limit
        report above, since its start sent none. Any other caller leaves both at their
        defaults.

        Once ``_stopping`` is set, at the start or after a wait, the batch is handed
        back (``_hand_back``) for the drain's final flush, and the hold ends. The wait
        ends at once on ``_stop_requested``, which ``_drain_inner`` sets beside
        ``_stopping``. A cancel (the drain deadline) clears this hold from the gauges
        and passes up; the deadline event counts the rows, which are still in
        ``_batch`` or the flush task's batch.

        A retry that lands moves the write clock (``_mark_written``) with the rows it wrote,
        after the wait: a batch that is held or handed back leaves it where it was.

        The order of the statements is deliberate. The ``_stopping`` check and
        ``_hand_back`` have no ``await`` between them and the return, so the batch
        moves from the consumer's or the task's batch to ``_handed_back`` in one step,
        and the deadline accounting counts it once. The split below runs after the
        ``try``/``finally``, outside the ``except``, so its errors do not chain to
        the retry's, and its one flush record covers this attempt and its sub-calls as
        ``_safe_flush``'s covers a first write.
        """
        if self._stopping:
            self._hand_back(rows)
            return
        hold_id, limit_reported = self._start_hold(rows, exc, report=report)
        failure: Exception | None = None
        retry = 0  # failed outage retries of this hold, so the index below is retry_from + retry
        started = time.monotonic()
        try:
            while True:
                await pause_or_stop(
                    self._stop_requested,
                    HOLD_BACKOFF_S[min(retry_from + retry, len(HOLD_BACKOFF_S) - 1)],
                )
                if self._stopping:
                    self._hand_back(rows)  # no await between this and the return
                    return
                attempt_started = time.monotonic()
                try:
                    with single_attempt():
                        inserted = await self._flush(rows)
                except Exception as err:
                    if (task := asyncio.current_task()) is not None and task.cancelling():
                        raise
                    attempt_s = time.monotonic() - attempt_started
                    if not is_outage_db_error(err):
                        failure = err  # recorded below: once by the split, or once before the loss
                        break
                    self._record_flush(len(rows), attempt_s)
                    state.handler(self.name).held_retries += 1
                    retry += 1
                    if not limit_reported and _is_spending_limit(err):
                        self._report_hold(rows, err)
                        limit_reported = True
                    rate_limited_log.warning(
                        scope="handler",
                        kind="flush_hold_retry",
                        message="held flush failed again; waiting to retry",
                        extra={
                            "channel": self.name,
                            "batch_size": len(rows),
                            "retry": retry,
                            "err_type": type(err).__name__,
                            "err": str(err)[:300],
                        },
                        key=self.name,
                    )
                    continue
                self._mark_written(rows)  # the retry landed
                self._record_flush(len(rows), time.monotonic() - attempt_started)
                state.handler(self.name).write_count += (
                    inserted if isinstance(inserted, int) else len(rows)
                )
                log.info(
                    "flush hold recovered",
                    extra={
                        "channel": self.name,
                        "batch_size": len(rows),
                        "held_s": time.monotonic() - started,
                        "retries": retry + 1,  # the retry that landed counts
                    },
                )
                return
        finally:
            self._end_hold(hold_id)
        # Only a ``break`` leaves the loop, and it sets ``failure``. Outside the
        # ``except`` and the ``finally``, so a split's errors don't chain to this one.
        assert failure is not None
        if self._may_split(rows, failure):
            # The wait that follows a split which meets the outage again is the next step.
            await self._flush_split(
                rows, failure, attempt_started, hold_retry=retry_from + retry + 1
            )
        else:
            self._record_flush(len(rows), attempt_s)
            self._report_lost(rows, failure)

    def _start_hold(
        self, rows: list[tuple], exc: BaseException, *, report: bool = True
    ) -> tuple[int, bool]:
        """Register a hold in the gauges and report when none was running; return its id and a flag.

        The flag says the message sent was the spending-limit report, so ``_hold_batch``
        sends no second one. ``held_rows`` and ``held_since`` follow ``_active_holds``
        (``_sync_hold_gauges``).
        The Sentry message (``_report_hold``) goes out when ``held_rows`` goes from 0 to
        more than 0, so a second hold that overlaps the first (concurrency 2) sends none.
        ``report=False`` sends none either: a hold that continues a chain
        (``_hold_batch``) is registered, so the gauges show its rows, but the chain
        already sent its start message. The flag is False whenever no message went out,
        even if ``exc`` is the spending limit, so ``_hold_batch`` still owes that report
        to the first retry that meets it.
        """
        first = not self._active_holds
        hold_id = next(self._hold_ids)
        self._active_holds[hold_id] = (len(rows), datetime.now(UTC))
        self._sync_hold_gauges()
        sent = first and report
        if sent:
            self._report_hold(rows, exc)
        return hold_id, sent and _is_spending_limit(exc)

    def _end_hold(self, hold_id: int) -> None:
        """Take a hold out of the gauges, however it ended: landed, handed back or cancelled."""
        self._active_holds.pop(hold_id, None)
        self._sync_hold_gauges()

    def _sync_hold_gauges(self) -> None:
        """Set ``held_rows`` to the rows of every running hold, ``held_since`` to the oldest start."""
        metrics = state.handler(self.name)
        metrics.held_rows = sum(count for count, _ in self._active_holds.values())
        oldest = min((start for _, start in self._active_holds.values()), default=None)
        metrics.held_since = None if oldest is None else oldest.isoformat()

    def _report_hold(self, rows: list[tuple], exc: BaseException) -> None:
        """Send a hold's Sentry message: the error's class and SQLSTATE, and the batch size.

        Called when a hold starts with none other running (``_start_hold``), and by
        ``_hold_batch`` on the first retry that meets the spending limit when the start did
        not report it. A warning. When the error is 57P03 and its message or detail names
        ``SPENDING_LIMIT_EXCEEDED`` (``_is_spending_limit``), Neon has suspended the
        project at its spending limit and only the owner can end it, so it is an error with
        ``reason`` ``neon_spending_limit``, which is what emails the owner.
        """
        tags = {"component": "handler", "channel": self.name, "stage": "hold"}
        context = {
            "err_type": type(exc).__name__,
            "sqlstate": getattr(exc, "sqlstate", None),
            "batch_size": len(rows),
        }
        if _is_spending_limit(exc):
            capture_message(
                "uw-stream flush held: Neon spending limit reached",
                level="error",
                tags={**tags, "reason": "neon_spending_limit"},
                context=context,
            )
            return
        capture_message(
            "uw-stream flush held: database unavailable",
            level="warning",
            tags=tags,
            context=context,
        )

    def _hand_back(self, rows: list[tuple]) -> None:
        """Give rows up to the drain, which writes them first (``_drain_inner`` 2b).

        Either a held batch (``_hold_batch``) or the rows a split stopped by shutdown left
        unresolved (``_flush_split``), which were never held. ``extend``, not ``append``,
        so ``_handed_back`` stays a flat list of rows; ``_hand_back_sizes`` keeps where
        each hand-back ends, for the drain's slices. Both in one step, with no ``await``.
        """
        self._handed_back.extend(rows)
        self._hand_back_sizes.append(len(rows))

    def _may_split(self, rows: list[tuple], exc: Exception) -> bool:
        """Whether a failed flush of ``rows`` is split instead of lost whole (D4).

        Only for a handler that opted in (``isolate_bad_rows``), a batch of more than
        one row and a row-data error (``db.is_row_data_error``). Never once shutdown has
        begun (``_stopping``): the drain writes its final slices under
        ``DRAIN_DEADLINE_S``, and up to ``SPLIT_CALL_BUDGET`` more calls, each with its
        own ``command_timeout``, could only push it past and lose the slices after. And
        not during a cooldown. The clock is read last, and only once a split has set one.
        """
        return (
            self.isolate_bad_rows
            and len(rows) > 1
            and is_row_data_error(exc)
            and not self._stopping
            and not self._split_cooldown_active()
        )

    def _split_cooldown_active(self) -> bool:
        """Whether D3's cooldown is running, so a failed write is lost whole, not split.

        The handler's one cooldown, read by ``_may_split`` and by the night hold's held
        write (``NightHoldHandler._write_held``). The clock is read only once a split
        has set one.
        """
        until = self._split_cooldown_until
        return until is not None and time.monotonic() < until

    def _start_split_cooldown_after(
        self, outcome: SplitOutcome, row_count: int, now: float
    ) -> bool:
        """Start D3's cooldown when a split's outcome calls for one; return whether it did.

        ``row_count`` is how many rows the split took and ``now`` the clock reading at its
        end, from which the cooldown runs ``SPLIT_COOLDOWN_S``. It starts when the split
        dropped every row (then no sub-call succeeded, whatever count a success
        returns), ran out of budget or ran out of time (Neon is slow, and another split
        would hold the writer again). A split stopped by an error that is not row data,
        or by shutdown, never starts it: that is the database's state or the process's,
        not the rows'. Such a stop always leaves rows unresolved, so the rule's other
        case cannot hold either.
        """
        if outcome.stop_reason in ("budget", "time") or len(outcome.dropped) == row_count:
            self._split_cooldown_until = now + SPLIT_COOLDOWN_S
            return True
        return False

    def _takes_unresolved(self, outcome: SplitOutcome) -> bool:
        """Whether the rows a split never wrote are taken by the hold, not counted lost.

        True for an opted-in handler (``hold_on_outage``) with an open hand-back and a
        stop that is a shutdown (the drain writes them) or an error that is an outage
        (``_takes_hold``, the rule a failed first write meets). Both stops always leave
        rows unresolved. A ``budget`` or ``time`` stop, or an error that is not an
        outage, loses them as before: that is Neon slow or the rows' fault, and a hold
        would not help.
        """
        if outcome.stop_reason == "shutdown":
            return self.hold_on_outage and not self._hand_back_closed
        return (
            outcome.stop_reason == "error"
            and outcome.stop_error is not None
            and self._takes_hold(outcome.stop_error)
        )

    async def _flush_split(
        self,
        rows: list[tuple],
        first_error: Exception,
        started: float,
        *,
        hold_retry: int | None = None,
    ) -> None:
        """Split a batch whose first write failed on row data, and count the outcome (D4).

        ``first_error`` is that write's error and ``started`` the clock reading taken
        before it, so one flush record covers the first call and the split. The counts
        go in once, before the hand-over below. A cancel during the split passes up from
        ``_isolate_bad_rows`` with nothing counted, as in ``_safe_flush``.

        ``hold_retry`` is set only by ``_hold_batch``, when one of its retries failed on
        row data: the next ``HOLD_BACKOFF_S`` step of that hold. A split that meets the
        outage again then holds what it left unresolved from that step and without a
        second start message (``_hold_batch``'s ``retry_from`` and ``report``), so the
        chain's backoff does not start over each round. ``_safe_flush`` leaves it unset.

        The write clock (``_mark_written``) moves for the rows that landed, the batch less
        the rows dropped or left unresolved, and not at all when none did. A row that all
        hit DO NOTHING landed, so the clock does not follow ``outcome.written``. The rows
        a hold takes move it on their own landing (``_hold_batch``).

        The split may start the cooldown (D3; the rule is in
        ``_start_split_cooldown_after``). One that does adds ``cooldown_s`` to its
        report, so an operator can tell why later batches are lost whole.

        A split that stops on shutdown, or on an outage error, leaves rows unresolved.
        For a handler that opted in to the hold (``_takes_unresolved``) they are not lost:
        ``taken`` is them, and only the rows dropped for bad data count lost and are
        reported, with their own error and sample and a ``held_rows`` count of what was
        taken. ``taken`` goes last, after the counts
        and the report, so a hold that may run for minutes starts with the books in: a
        ``shutdown`` stop hands the rows back for the drain's final flush (``_hand_back``),
        an ``error`` stop holds them (``_hold_batch``, which in turn splits again if the
        held retry fails on row data, so the two methods can call each other). The split
        is recovered only when it wrote every row itself, so a take logs no ``flush split
        recovered`` line.
        """
        outcome = await self._isolate_bad_rows(rows, self._flush)
        ended = time.monotonic()
        taken = outcome.unresolved if self._takes_unresolved(outcome) else []
        lost = len(outcome.dropped) + len(outcome.unresolved) - len(taken)
        metrics = state.handler(self.name)
        metrics.write_count += outcome.written
        metrics.lost_rows += lost
        # The write clock moves for the rows that landed: every row but those the split dropped
        # or left unresolved (taken by the hold or lost; the hold marks its own when they land).
        # Not on ``outcome.written``: rows that all hit DO NOTHING landed and count 0. The set is
        # built once; one built inside the comprehension would be rebuilt per row.
        excluded = {id(row) for row in (*outcome.dropped, *outcome.unresolved)}
        landed = [row for row in rows if id(row) not in excluded]
        if landed:
            self._mark_written(landed)
        self._record_flush(len(rows), ended - started)
        cooldown = self._start_split_cooldown_after(outcome, len(rows), ended)
        if lost > 0:
            self._report_split_loss(
                rows, first_error, outcome, lost, cooldown=cooldown, taken=len(taken)
            )
        elif not taken:
            log.info(
                "flush split recovered",
                extra={"channel": self.name, "batch_size": len(rows), "split_calls": outcome.calls},
            )
        if not taken:
            return
        if outcome.stop_reason == "shutdown":
            self._hand_back(taken)  # no await between this and the return
        else:
            assert outcome.stop_error is not None  # an ``error`` stop always sets it
            await self._hold_batch(
                taken,
                outcome.stop_error,
                retry_from=0 if hold_retry is None else hold_retry,
                report=hold_retry is None,
            )

    def _report_split_loss(
        self,
        rows: list[tuple],
        first_error: Exception,
        outcome: SplitOutcome,
        lost: int,
        *,
        cooldown: bool,
        taken: int,
    ) -> None:
        """Send the one capture and the one ``flush failed`` line of a split that lost rows.

        ``lost`` is above 0: rows were dropped for bad data, or left unresolved and not
        taken. ``taken`` is how many unresolved rows the hold took instead (held, or
        handed back to the drain), which are not in ``lost``. When it is above 0 the event
        carries it as ``held_rows``, so a reader can see where the other rows went.

        The capture shares ``_report_lost``'s throttle key: a shape change that hits some
        rows of each batch splits every batch and would send an event per batch, with no
        cooldown to slow it. The line is written for every split and says in
        ``sent_to_sentry`` whether the event was sent. ``cooldown_s`` is in the context
        either way: in the event when it is the one sent, and in the line always.
        """
        # Report the error that stopped the split, else the first dropped row's, else the
        # first call's: a shutdown stop with nothing dropped, or a time stop before any
        # sub-call failed. When the hold took the unresolved rows the stop error lost
        # nothing, and an outage error would file the loss under the outage's own events
        # (``sentry_setup`` fingerprints a transient database error), so report the first
        # dropped row's: some row was dropped, since ``lost`` is above 0 and the unresolved
        # rows are all taken. The sample is the first row dropped, else the first one
        # left unresolved: lost is above 0 here, so when none was dropped, some row is
        # unresolved. Not the batch's first row, which a sub-call may have written.
        if taken:
            assert outcome.first_dropped_error is not None
            error = outcome.first_dropped_error
        else:
            error = outcome.stop_error or outcome.first_dropped_error or first_error
        sample = outcome.dropped[0] if outcome.dropped else outcome.unresolved[0]
        context: dict[str, int | float | str] = {
            "batch_size": len(rows),
            "lost_rows": lost,
            "split_calls": outcome.calls,
            "stop_reason": outcome.stop_reason,
            "sample": str(sample)[:500],
        }
        if taken:
            context["held_rows"] = taken
        if cooldown:
            # Says the cooldown has begun: the failed batches of the next SPLIT_COOLDOWN_S
            # are lost whole, and their events carry only ``batch_size``. Always in the
            # context, since a split that starts it lost rows: it dropped every row, or the
            # budget or the time ran out with rows left. The event carries it only when it
            # is the one the throttle sends; the ``flush failed`` line always does.
            context["cooldown_s"] = SPLIT_COOLDOWN_S
        sent = throttled_capture.exception(
            error,
            site="flush",
            handler=self.name,
            tags={"component": "handler", "channel": self.name, "stage": "flush"},
            context=context,
        )
        log.error(
            "flush failed",
            extra={"channel": self.name, **context, "err": str(error), "sent_to_sentry": sent},
        )

    async def _isolate_bad_rows(
        self,
        rows: list[tuple],
        write: Callable[[list[tuple]], Awaitable[int | None]],
    ) -> SplitOutcome:
        """Write ``rows`` again in halves, down to single rows, dropping those that fail (D3).

        ``rows`` already failed one ``write`` with a row-data error, and that call is
        not repeated: the split starts with the two halves, and a one-row input is
        dropped at once. It works an explicit stack, depth first, left half before
        right, so the rows it writes go in arrival order, which a last-write-wins
        upsert, the ``futures_blocks`` reported-at tie rule and ``net_flow``'s
        ``flushed_through`` mark rely on. A subset that fails with a row-data error is
        halved again, and a single row that does is dropped. Anything else stops the
        split: an error that is not row data, or one of three checks made before each
        call, in this order: shutdown (``_stopping``, so a split cannot hold a drain past
        its deadline), ``SPLIT_CALL_BUDGET`` calls made, and ``SPLIT_TIME_LIMIT_S`` passed
        since the helper started. The time is read only between calls, so a call already
        running finishes, and can carry the split past the limit by up to its own retries
        and ``command_timeout``. A ``CancelledError``, or any error raised while the task
        is being cancelled, is re-raised at once.

        It does no accounting and leaves the cooldown alone: the caller counts the
        ``SplitOutcome`` and decides. ``_safe_flush`` passes ``self._flush`` as
        ``write``, ``NightHoldHandler._split_held`` its ``_write_rows``, and
        ``IntervalBAHandler._write_alerts_or_split`` a write of the alert insert and push.
        """
        outcome = SplitOutcome()
        if len(rows) == 1:
            outcome.dropped.append(rows[0])
            return outcome
        started = time.monotonic()  # the time limit runs from here
        last_error: Exception | None = None  # the latest row-data error, for a budget/time stop
        half = len(rows) // 2
        stack = [(half, len(rows)), (0, half)]  # (start, end) ranges, leftmost on top
        while stack:
            if self._stopping:
                outcome.stop_reason = "shutdown"
                break
            if outcome.calls >= SPLIT_CALL_BUDGET:
                outcome.stop_reason, outcome.stop_error = "budget", last_error
                break
            if time.monotonic() - started >= SPLIT_TIME_LIMIT_S:
                outcome.stop_reason, outcome.stop_error = "time", last_error
                break
            start, end = stack.pop()
            part = rows[start:end]
            outcome.calls += 1
            try:
                inserted = await write(part)
            except Exception as exc:
                if (task := asyncio.current_task()) is not None and task.cancelling():
                    raise
                if not is_row_data_error(exc):
                    outcome.stop_reason, outcome.stop_error = "error", exc
                    stack.append((start, end))  # not written: unresolved with the rest
                    break
                last_error = exc
                if len(part) == 1:
                    outcome.dropped.append(part[0])
                    if outcome.first_dropped_error is None:
                        outcome.first_dropped_error = exc
                else:
                    middle = (start + end) // 2
                    stack.extend(((middle, end), (start, middle)))
                continue
            outcome.written += inserted if isinstance(inserted, int) else len(part)
        # The ranges left are disjoint, leftmost on top: read from the top, they give
        # the rows in arrival order.
        outcome.unresolved = [row for start, end in reversed(stack) for row in rows[start:end]]
        return outcome

    async def _safe_tick(self) -> None:
        """Run ``_on_tick`` wrapped so a failing tick never kills the consumer.

        An exception is logged every time, and ``run`` goes on. It goes to Sentry
        (stage ``on_tick``) for the first failure of this handler instance and then
        at most once per ``TICK_REPORT_INTERVAL_S``: the tick runs every batch
        interval, so a tick that fails every time would otherwise send an event
        every 2 s. The event's context carries ``failures_not_sent``, the failures
        held back since the report before it, and the log line says whether it was
        sent. A cancel is not a failed tick: ``CancelledError`` is not an
        ``Exception`` and passes through, and anything else raised while the
        consumer is being cancelled is the cancel unwinding (asyncpg raises
        InterfaceError mid-query), so it is re-raised as ``_safe_flush`` does,
        without a log line or a count. The consumer then ends on that exception,
        not on ``CancelledError``, which skips ``run``'s own cleanup, so end the
        flush tasks here.
        """
        try:
            await self._on_tick()
        except Exception as exc:
            if (task := asyncio.current_task()) is not None and task.cancelling():
                self._cancel_flush_tasks()
                raise
            now = time.monotonic()
            send = (
                self._tick_last_report is None
                or now - self._tick_last_report >= TICK_REPORT_INTERVAL_S
            )
            if send:
                capture_exception(
                    exc,
                    tags={"component": "handler", "channel": self.name, "stage": "on_tick"},
                    context={"failures_not_sent": self._tick_failures_not_sent},
                )
                self._tick_last_report = now
                self._tick_failures_not_sent = 0
            else:
                self._tick_failures_not_sent += 1
            log.error(
                "on_tick failed",
                extra={"channel": self.name, "err": str(exc), "sent_to_sentry": send},
            )

    def _record_flush(self, n_rows: int, seconds: float) -> None:
        """Add one finished flush to the cumulative and interval flush stats."""
        metrics = state.handler(self.name)
        metrics.flushes += 1
        metrics.flush_rows += n_rows
        metrics.flush_seconds += seconds
        if seconds > metrics.interval_flush_max_s:
            metrics.interval_flush_max_s = seconds
        if n_rows > metrics.interval_batch_max:
            metrics.interval_batch_max = n_rows

    def _mark_written(self, rows: Sequence[tuple]) -> None:
        """Move the write clock: a write of ``rows`` has landed (``last_written_at``).

        Call it only once the database has taken the rows. ``rows`` are the rows that write
        landed, not the batch: after a split, the batch minus the rows it dropped or left
        unresolved. The write clock does not read them. Each watched column's clock
        (``column_filled_at``) moves to the same time when some row of ``rows`` has a value
        there (not None: zero is a value). The look stops at the first such row, so on
        healthy rows it costs one read a column. A later write with no value leaves the
        column's clock where it was.

        For gex, ``rows`` are the rows handed to ``_flush`` before its per-key dedupe, which
        keeps the last row per key: ``_safe_flush`` passes the batch, ``_hold_batch`` the rows
        it holds and ``_flush_split`` the batch less the rows a split dropped or left
        unresolved. So a superseded row's value counts, even if the table kept a NULL for that
        key. That is harmless for the every-row check, which is about a column empty on every
        row.
        """
        now = datetime.now(UTC)
        self.last_written_at = now
        for name, index in type(self).watched_columns:
            if any(row[index] is not None for row in rows):
                self.column_filled_at[name] = now

    # ------------------------------------------------------------------
    # Subclass hooks.
    # ------------------------------------------------------------------
    # Not abstract, on purpose: most handlers have no tick work, so they inherit this no-op.
    async def _on_tick(self) -> None:  # noqa: B027
        """Hook for work that must run with no payload arriving. Default: nothing.

        Awaited on the consumer task, so it never runs beside ``_transform`` or a
        flush the consumer awaits (at ``flush_concurrency`` above 1, flush tasks
        may still be writing). It runs on every batch-interval timeout, after that
        interval's time-based flush and also when the batch was empty, and after
        every size-triggered flush. A stateful handler uses it to close what the
        quiet channel left open. It must be quick: the consumer takes no payload
        while it runs. ``_safe_tick`` reports an exception it raises and goes on.
        """

    def _held_row_count(self) -> int:
        """The rows this handler holds outside ``self._batch``. Default: none.

        A subclass that keeps rows back from ``_flush`` (a night hold, say) returns
        how many it has not written, so the drain deadline event counts them in
        ``held_rows`` and ``lost_rows`` beside the batch and the queue. Read when
        the deadline hits, with nothing awaited between, so it must be a plain
        count with no I/O.
        """
        return 0

    @abstractmethod
    def _transform(self, payload: dict) -> tuple | None:
        """Map a WS payload to a row tuple. Return None to skip."""

    @abstractmethod
    async def _flush(self, rows: list[tuple]) -> int | None:
        """Persist a batch of row tuples.

        Subclasses SHOULD return the count of rows actually written (the
        upstream ``bulk_insert_*`` helpers return this from asyncpg's
        ``"INSERT 0 N"`` status string). Returning ``None`` is allowed
        for backwards compatibility with legacy in-test handlers —
        ``_safe_flush`` enforces the int-vs-fallback split via
        ``isinstance(inserted, int)`` so the production count stays
        honest regardless of subclass contract.
        """
