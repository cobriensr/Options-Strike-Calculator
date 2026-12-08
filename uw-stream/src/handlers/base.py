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
"""

from __future__ import annotations

import asyncio
import contextlib
import time
from abc import ABC, abstractmethod

from bounded import run_bounded
from config import settings
from db import single_attempt
from logger_setup import log
from sentry_setup import capture_exception, capture_message
from state import state

# Per-handler shutdown deadline. Railway SIGKILLs the old deploy
# ``drainingSeconds`` (40, in railway.toml) after SIGTERM. The handlers drain
# concurrently inside this one bound; every other step of main._shutdown has
# its own in main._SHUTDOWN_STEP_TIMEOUTS_S, and 30 s covers one full asyncpg
# ``command_timeout`` for a final flush.
# tests/test_handlers.py::test_drain_deadline_fits_railway_draining_seconds
# pins the sum of all of them against railway.toml.
DRAIN_DEADLINE_S = 30.0

# Most rows one steady-state flush takes when the queue is backed up (see
# ``Handler._take_backlog``). Ten default batches: a tenth of the round trips
# when catching up after a slow flush. db.MAX_INSERT_PARAMS chunking keeps it
# legal: one transaction of 2-7 INSERTs at 5,000 rows (7 for flow-alerts'
# 41 columns, 3 for option_trades' 16).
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
        """Write ``self._batch`` and leave ``self._batch`` empty.

        At ``flush_concurrency`` 1 that is ``await _safe_flush`` and a reset,
        exactly as before. Above 1 it waits for a free writer, hands the batch to
        a task running ``_safe_flush`` and returns, so ``run`` builds the next
        batch while the write goes on. While it waits the batch stays in
        ``self._batch``, where a drain deadline counts it. Batches start in the
        order they were built and may finish in either, which the idempotent
        writes allow.
        """
        if self.flush_concurrency == 1:
            await self._safe_flush(self._batch)
            self._batch = []
            return
        await self._flush_slots.acquire()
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
        """Transform one payload onto the batch; report a bad one, never raise."""
        try:
            row = self._transform(payload)
            if row is not None:
                self._batch.append(row)
        except Exception as exc:
            tags = {"component": "handler", "channel": self.name}
            if stage is not None:
                tags["stage"] = stage
            capture_exception(exc, tags=tags, context={"sample": str(payload)[:500]})

    def _take_backlog(self) -> None:
        """Top a full batch up from the queue, to at most BACKLOG_BATCH_MAX rows.

        A full batch with more payloads waiting means a backlog, usually built
        up during a slow flush. Writing it ``batch_size`` rows per round trip
        can fall further behind until the drop-oldest queue starts evicting,
        so take what is already queued (non-blocking) into this one flush.
        The bulk_insert_* helpers chunk it under the Postgres parameter limit.
        Pulls at most the remaining room, so skipped payloads can't extend it.
        """
        for _ in range(BACKLOG_BATCH_MAX - len(self._batch)):
            try:
                payload = self.queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            try:
                if payload is _STOP_SENTINEL:
                    # drain() queued this; honor it as run() does: flush
                    # what we have, exit, and leave the rest for drain().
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
             the final flush writes too.
          3. Drain whatever is still in ``self.queue``.
          4. Append the drained items to the in-memory batch (after
             ``_transform``-ing them — same pipeline as the steady-state
             ``run()`` loop).
          5. Call ``_safe_flush`` with everything we collected, in slices of
             at most ``BACKLOG_BATCH_MAX`` rows, each a single DB attempt
             with no transient retry.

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
            # the batch. The wake-up sentinel is not a row.
            # Nothing awaits between the deadline and these reads, so the
            # cancelled inner drain has not touched the batch or the queue yet.
            in_flight = [rows for task, rows in self._flush_tasks.items() if not task.done()]
            in_memory = len(self._batch) + sum(len(rows) for rows in in_flight)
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
        #    BACKLOG_BATCH_MAX slices rather than one transaction of dozens
        #    of INSERTs. Rows leave ``self._batch`` only once their slice
        #    returns, so a deadline hit counts the slice in flight and the
        #    slices not yet started as lost, and nothing already written.
        flushed = len(self._batch)
        with single_attempt():
            while self._batch:
                chunk = self._batch[:BACKLOG_BATCH_MAX]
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
        ``lost_rows``: those rows are not retried after this. The exception is
        a task that is being cancelled: whatever the flush raised then is the
        cancel unwinding, so it is re-raised and nothing is counted.

        The flush stats (``flushes``, ``flush_rows``, ``flush_seconds`` and the
        interval maxima, see ``HandlerMetrics``) time the ``await
        self._flush(rows)`` alone, so retries and backoff inside it count and
        the failure bookkeeping below does not. They are recorded on success and
        on failure, and on neither when the task is being cancelled.
        """
        flush_s: float | None = None  # set once _flush has returned or raised
        try:
            # Inside the try so a hypothetical state.handler() failure
            # is caught by the same except — preserves the "flush wrapped
            # so a DB error never kills the drain loop" contract even if
            # the metrics surface ever grows beyond pure dict access.
            state.handler(self.name).write_attempted += len(rows)
            started = time.monotonic()
            try:
                inserted = await self._flush(rows)
            finally:
                flush_s = time.monotonic() - started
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
            if flush_s is not None:
                self._record_flush(len(rows), flush_s)
            state.handler(self.name).lost_rows += len(rows)
            capture_exception(
                exc,
                tags={"component": "handler", "channel": self.name, "stage": "flush"},
                context={"batch_size": len(rows)},
            )
            log.error(
                "flush failed",
                extra={"channel": self.name, "batch_size": len(rows), "err": str(exc)},
            )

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
