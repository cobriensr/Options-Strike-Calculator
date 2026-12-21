"""A handler that holds its rows overnight and writes them once an hour.

Neon suspends its compute after a few quiet minutes. Between 18:00 and 05:00 CT
(``night_window``) a handler built on this class keeps what it would write and
writes it at minute 3 of each hour, so the compute wakes once an hour instead of
every flush. Spec: ``docs/superpowers/specs/2026-12-07-neon-overnight-sleep-design.md``.

A subclass:

- Calls ``_hold(rows)`` from ``_flush`` instead of writing, while ``_holding()``
  is true, and returns 0. In the day it writes as it always did.
- Implements ``_write_rows(rows)``: one DB write, returning the rows the database
  took. It must raise, not swallow, whatever fails, and it must be safe to call again
  on a subset of the same rows, in order: a held write that fails on row data is split
  into such calls (below).
- May implement ``_after_held_write()`` for state that is saved on the same
  slot (a tally). It runs after every slot or shutdown write that is not put
  back for a retry, whether or not any row was held. ``_mark_pending()`` makes
  a slot come due with no row held.
- Keeps ``flush_concurrency`` at 1 unless its ``_flush`` is safe beside a held
  write: ``_hold`` is then called from flush tasks while the consumer's write
  awaits. Rows held meanwhile are kept for the next slot.

When it is written, on the consumer task through ``_on_tick`` (so the write runs
inside the tick; the futures volume is low and the queue absorbs the second or
two once an hour, and up to about 20 s a try while Neon refuses, because
``_write_rows`` runs inside ``db.refusal_retry()``):

- At night: at the first tick at or after the slot ``_mark_pending`` set.
- By day: at the first tick after the night ends. A slot still pending at 05:00
  does not wait for 05:03.
- A transient failure keeps the rows and retries 60 s later, day or night, so an
  outage is retried once a minute and not on every 2 s tick. Rows still held 30
  minutes after they first came due send one Sentry warning. There is no age
  cap on held rows: every error is retried (at most once a minute) or dropped.
- A row-data failure (``db.is_row_data_error``: one bad row, say a value the codec
  cannot encode, which raises ``asyncpg.exceptions.DataError``, a ``PostgresError`` with
  SQLSTATE 22000 and the encoder's exception as ``__cause__``) of more than one row,
  before shutdown has begun and out of the split's cooldown, is split before anything
  is dropped (spec
  ``2026-12-16-uw-stream-flush-bad-row-isolation``, D5): ``Handler._isolate_bad_rows``
  writes the rows again in halves, in order, and only the rows that still fail are
  dropped into ``lost_rows`` and reported. A split that a transient error stops keeps
  the rows it did not reach for the retry above. One stopped by the call budget, the
  time limit, shutdown or any other error drops them too.
- Any other failure drops the rows into ``lost_rows`` and reports it. That is a
  ``ValueError`` or ``TypeError``, a row-data failure of one row, after shutdown has
  begun or during the cooldown (no retry fixes it, and ``DataError`` is not transient
  because it is not in
  ``db._TRANSIENT_DB_EXC``), a non-DB bug, or a server error. The 12:00 UTC
  ``backfill-futures-gaps`` run repairs a dropped hour.
- At shutdown ``_drain_inner`` writes everything held, day or night, under
  ``db.connection_retry_only()`` because the compute may still be waking.
  A failure there drops the rows, with no split: there is no later slot, and a split
  could push the drain past its deadline.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Sequence
from datetime import datetime, timedelta
from typing import Final

import db
import night_window
from handlers.base import SPLIT_COOLDOWN_S, Handler
from logger_setup import log, rate_limited_log
from sentry_setup import capture_exception, capture_message
from state import state

# Seconds a held write that failed with a transient error waits before its retry.
TRANSIENT_RETRY_S: Final = 60.0
# Seconds after rows first came due before one Sentry warning says they are stuck.
STUCK_WARNING_S: Final = 1800.0


def _is_transient_write_error(exc: Exception) -> bool:
    """True for a failure a retry in a minute can fix.

    ``ValueError`` and ``TypeError`` come first: a ``ValueError`` that is also an
    ``InterfaceError`` (``asyncpg.exceptions._base.DataError``, which asyncpg 0.32
    never raises) is transient to ``is_transient_db_error`` by class, yet a bad value
    fails the same way every time. asyncpg 0.32's bind-encode failure is
    ``asyncpg.exceptions.DataError`` instead: a ``PostgresError`` (SQLSTATE 22000, the
    encoder's exception as ``__cause__``) that is not in ``_TRANSIENT_DB_EXC``, so
    ``is_transient_db_error`` already calls it non-transient.
    """
    if isinstance(exc, (ValueError, TypeError)):
        return False
    return db.is_transient_db_error(exc)


class NightHoldHandler(Handler):
    """A ``Handler`` that holds rows from 18:00 to 05:00 CT and writes them hourly.

    ``_held`` has no size or age cap (R1): the clock bounds it. It grows only at
    night, by what ``_flush`` holds (about 360 bars an hour for ``futures_trades``:
    six roots, one bar a minute), and each hourly write, or the first tick after
    05:00, empties it. A cap is left out by design (the spec's author's call):
    every failed write is retried once a minute, or dropped and counted, so a cap
    would only discard rows a retry could still write. An outage that keeps the
    rows from landing lets the list grow past an hour; the 30-minute stuck warning
    (``STUCK_WARNING_S``) reports that.
    """

    def __init__(self, name: str) -> None:
        super().__init__(name)
        # The rows held, oldest first. Only ``_hold`` appends; a write removes the
        # rows it took, so rows held while it awaited stay.
        self._held: list[tuple] = []
        # The slot the pending write waits for: set by ``_mark_pending`` when the
        # first row (or other state) is held after a write, cleared by the write.
        self._due_at: datetime | None = None
        # Set only after a transient failure: the earliest the retry may run.
        self._retry_at: datetime | None = None
        # When the pending write first ran (the earlier of its slot and that
        # tick), the start of the 30 minute stuck clock.
        self._first_due_at: datetime | None = None
        # True once the stuck warning went out for this pending write.
        self._stuck_warned: bool = False

    def _holding(self) -> bool:
        """True while ``_flush`` should hold its rows, not write them."""
        return night_window.is_night(night_window.now())

    def _hold(self, rows: Sequence[tuple]) -> None:
        """Keep ``rows`` for the next slot. A subclass calls this from ``_flush``."""
        self._held.extend(rows)
        if rows:
            self._mark_pending()
        self._update_gauges()

    def _mark_pending(self) -> None:
        """Make a write come due at the next slot, unless one is already pending."""
        if self._due_at is None:
            self._due_at = night_window.next_slot_after(night_window.now())

    def _update_gauges(self) -> None:
        """Set ``held_rows`` and ``held_since`` from ``_held``."""
        metrics = state.handler(self.name)
        metrics.held_rows = len(self._held)
        if not self._held:
            metrics.held_since = None
        elif metrics.held_since is None:
            metrics.held_since = night_window.now().isoformat()

    async def _on_tick(self) -> None:
        """Write what is pending when it is due. See the module docstring."""
        now = night_window.now()
        due_at = self._due_at
        if self._retry_at is not None:
            # A retry waits its 60 s whatever the hour.
            if now < self._retry_at:
                return
        elif due_at is None or (night_window.is_night(now) and now < due_at):
            # Nothing pending, or a night slot not reached yet. By day a pending
            # slot is written at once: the 05:00 crossing pulls it forward.
            return
        if self._first_due_at is None:
            self._first_due_at = now if due_at is None else min(due_at, now)
        await self._write_held()

    async def _write_held(self, *, final: bool = False) -> None:
        """Write the held rows, then run ``_after_held_write``.

        A failed write is judged in D5's order (spec
        2026-12-16-uw-stream-flush-bad-row-isolation):

        1. A task that is being cancelled re-raises with nothing counted, as
           ``Handler._safe_flush`` does: what the write raised is the cancel unwinding,
           and the drain deadline event already reported the rows still held.
        2. A row-data error (``db.is_row_data_error``) on more than one row is split
           (``_split_held``), unless the write is ``final``, shutdown has begun
           (``_stopping``, as in ``Handler._may_split``: ``_take_backlog`` or the drain
           (``_drain_inner`` step 1) can set it before this write fails) or the
           handler's split cooldown is
           running. A split already running when shutdown begins stops at its next
           call. The split does not read ``isolate_bad_rows``: that flag is about
           calling ``_flush`` again, and ``_write_rows`` has its own contract.
        3. A transient failure (never when ``final``) keeps the rows, schedules the
           retry and returns before ``_after_held_write``.
        4. Any other failure drops the rows.
        """
        rows = list(self._held)
        if rows:
            started = time.monotonic()
            split_after: Exception | None = None  # a row-data error the split takes up
            try:
                written = await self._write_rows(rows)
            except Exception as exc:
                if (task := asyncio.current_task()) is not None and task.cancelling():
                    raise
                if (
                    not final
                    and len(rows) > 1
                    and db.is_row_data_error(exc)
                    and not self._stopping
                    and not self._split_cooldown_active()
                ):
                    # Only note the error here. The split runs below, outside this block,
                    # as in ``Handler._safe_flush``: an exception raised inside it would
                    # carry this error as its ``__context__``, which Sentry sends with
                    # every event.
                    split_after = exc
                elif not final and _is_transient_write_error(exc):
                    self._retry_held_write(exc, len(rows))
                    return
                else:
                    self._drop_held(exc, len(rows), final=final)
            else:
                state.handler(self.name).write_count += written
                self._release(len(rows))
                self._log_held_written(len(rows), time.monotonic() - started)
            if split_after is not None and not await self._split_held(rows, split_after, started):
                return  # a transient error stopped the split: the rest wait for the retry
        try:
            await self._after_held_write()
        finally:
            self._due_at = None
            self._retry_at = None
            self._first_due_at = None
            self._stuck_warned = False
            if self._held:  # rows held while the write awaited
                self._mark_pending()

    async def _split_held(self, rows: list[tuple], first_error: Exception, started: float) -> bool:
        """Split a held write that failed on row data, and count the outcome (D5).

        ``rows`` are the held rows the write took and ``first_error`` its error;
        ``started`` is the clock reading taken before it. Written rows go to
        ``write_count`` and dropped rows to ``lost_rows``. The rows the split did not
        reach depend on why it stopped:

        - A transient error (``_is_transient_write_error``): they stay held, in front of
          any rows held while the write awaited, for ``_retry_held_write``. Returns
          False, so ``_write_held`` returns before ``_after_held_write``, as on its own
          transient path.
        - The budget, the time limit, shutdown, or an error that is neither transient
          nor row data: they are dropped into ``lost_rows`` too.

        Otherwise every row was written or dropped. Every case but the transient stop
        forgets ``rows`` and keeps the rows held meanwhile, and returns True.

        The split shares ``Handler._safe_flush``'s cooldown: it may start it
        (``_start_split_cooldown_after``), never on a transient or shutdown stop. Rows
        lost make one capture (``stage=held_write``) and one error line, with D4's
        error and sample: the error that stopped the split, else the first dropped
        row's, else the first call's; the first row dropped, else the first left
        unresolved. A transient stop loses only the rows already dropped, so its report
        covers those alone, with the first dropped row's error, and with none dropped
        the retry's warning is the only report. Nothing lost logs ``held rows
        written`` with ``split_calls``. A cancel passes up from ``_isolate_bad_rows``
        with nothing counted and the rows still held, as in ``_write_held``.
        """
        outcome = await self._isolate_bad_rows(rows, self._write_rows)
        ended = time.monotonic()
        stop_error = outcome.stop_error
        retry_error = (
            stop_error
            if outcome.stop_reason == "error"
            and stop_error is not None
            and _is_transient_write_error(stop_error)
            else None
        )
        lost = outcome.dropped if retry_error is not None else outcome.dropped + outcome.unresolved
        metrics = state.handler(self.name)
        metrics.write_count += outcome.written
        metrics.lost_rows += len(lost)
        cooldown = self._start_split_cooldown_after(outcome, len(rows), ended)
        if retry_error is not None:
            # The first len(rows) held rows are this write's; rows held while it awaited
            # come after them and stay behind the ones kept.
            self._held[: len(rows)] = outcome.unresolved
            self._update_gauges()
            error = outcome.first_dropped_error or first_error
        else:
            self._release(len(rows))
            error = stop_error or outcome.first_dropped_error or first_error
        if lost:
            context: dict[str, int | float | str | bool] = {
                "held_rows": len(rows),
                "lost_rows": len(lost),
                "split_calls": outcome.calls,
                "stop_reason": outcome.stop_reason,
                # The first row dropped, else the first left unresolved: ``lost`` lists
                # the dropped rows first.
                "sample": str(lost[0])[:500],
                "final": False,
            }
            if cooldown:
                # As in ``Handler._flush_split``: the failed writes of the next
                # SPLIT_COOLDOWN_S are dropped whole, and only this report says why.
                context["cooldown_s"] = SPLIT_COOLDOWN_S
            capture_exception(
                error,
                tags={"component": "handler", "channel": self.name, "stage": "held_write"},
                context=context,
            )
            log.error(
                "held write failed; rows dropped",
                extra={"channel": self.name, **context, "err": str(error)},
            )
        if retry_error is not None:
            self._retry_held_write(retry_error, len(outcome.unresolved))
            return False
        if not lost:
            self._log_held_written(len(rows), ended - started, split_calls=outcome.calls)
        return True

    def _log_held_written(
        self, row_count: int, seconds: float, *, split_calls: int | None = None
    ) -> None:
        """Log the ``held rows written`` line, with ``split_calls`` when a split wrote them."""
        extra: dict[str, str | int | float | bool] = {
            "channel": self.name,
            "rows": row_count,
            "seconds": round(seconds, 3),
            # ``_retry_at`` is cleared only after ``_after_held_write``.
            "after_retry": self._retry_at is not None,
        }
        if split_calls is not None:
            extra["split_calls"] = split_calls
        log.info("held rows written", extra=extra)

    def _release(self, count: int) -> None:
        """Forget the first ``count`` held rows, which were written or dropped."""
        del self._held[:count]
        state.handler(self.name).held_since = None
        self._update_gauges()

    def _retry_held_write(self, exc: Exception, row_count: int) -> None:
        """Keep the rows, retry in ``TRANSIENT_RETRY_S``, warn once when stuck 30 min."""
        now = night_window.now()
        self._retry_at = now + timedelta(seconds=TRANSIENT_RETRY_S)
        state.handler(self.name).held_retries += 1
        rate_limited_log.warning(
            scope=self.name,
            kind="held_write_retry",
            message="held rows not written; retrying",
            extra={
                "channel": self.name,
                "rows": row_count,
                "err": str(exc),
                "retry_at": self._retry_at.isoformat(),
            },
        )
        if (
            not self._stuck_warned
            and self._first_due_at is not None
            and (now - self._first_due_at).total_seconds() >= STUCK_WARNING_S
        ):
            self._stuck_warned = True
            capture_message(
                "uw-stream held rows not written for 30 min",
                level="warning",
                tags={"component": "handler", "channel": self.name, "stage": "held_write"},
                context={
                    "held_rows": len(self._held),
                    "first_due_at": self._first_due_at.isoformat(),
                },
            )

    def _drop_held(self, exc: Exception, row_count: int, *, final: bool) -> None:
        """Count the rows lost, report the failure and forget them."""
        state.handler(self.name).lost_rows += row_count
        capture_exception(
            exc,
            tags={"component": "handler", "channel": self.name, "stage": "held_write"},
            context={"held_rows": row_count, "final": final},
        )
        log.error(
            "held write failed; rows dropped",
            extra={"channel": self.name, "rows": row_count, "final": final, "err": str(exc)},
        )
        self._release(row_count)

    async def _write_rows(self, rows: list[tuple]) -> int:
        """Write ``rows`` in one DB call and return how many the database took.

        It must raise, not swallow, whatever fails, and it must be safe to call again on
        a subset of the same rows, in order: a held write that fails on row data is
        split into such calls (``_split_held``). An idempotent write (``ON CONFLICT DO
        NOTHING``, or an upsert keyed on the source) is. A subclass that joins
        ``NightHoldHandler`` is checked against this before it joins the list in
        tests/test_flush_isolation.py.
        """
        raise NotImplementedError

    async def _after_held_write(self) -> None:
        """Hook run after every held write that is not put back for a retry. Default: nothing."""

    def _held_row_count(self) -> int:
        # The drain deadline reads this unguarded, with nothing awaited, so it
        # stays a plain count: no I/O, no raise.
        return len(self._held)

    async def _drain_inner(self) -> int:
        """The base drain, then every held row written (day or night).

        At night the base's final flush goes through ``_flush``, which holds, so
        this write sends those rows too. The connection-only retry wraps this write
        and nothing else: the ContextVar reaches every task created inside the block.
        """
        flushed = await super()._drain_inner()
        # The base left its stage at "final_flush"; a deadline event from here on
        # says the held write was running (a Neon that is still waking), not a
        # slow final flush.
        self._drain_stage = "held_write"
        with db.connection_retry_only():
            await self._write_held(final=True)
        return flushed
