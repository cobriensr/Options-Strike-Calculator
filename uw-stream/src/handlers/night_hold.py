"""A handler that holds its rows overnight and writes them once an hour.

Neon suspends its compute after a few quiet minutes. Between 18:00 and 05:00 CT
(``night_window``) a handler built on this class keeps what it would write and
writes it at minute 3 of each hour, so the compute wakes once an hour instead of
every flush. Spec: ``docs/superpowers/specs/2026-12-07-neon-overnight-sleep-design.md``.

A subclass:

- Calls ``_hold(rows)`` from ``_flush`` instead of writing, while ``_holding()``
  is true, and returns 0. In the day it writes as it always did.
- Implements ``_write_rows(rows)``: one DB write, returning the rows the database
  took. It must raise, not swallow, whatever fails.
- May implement ``_after_held_write()`` for state that is saved on the same
  slot (a tally). It runs after every slot or shutdown write that is not put
  back for a retry, whether or not any row was held. ``_mark_pending()`` makes
  a slot come due with no row held.
- Keeps ``flush_concurrency`` at 1 unless its ``_flush`` is safe beside a held
  write: ``_hold`` is then called from flush tasks while the consumer's write
  awaits. Rows held meanwhile are kept for the next slot.

When it is written, on the consumer task through ``_on_tick`` (so the write runs
inside the tick; the futures volume is low and the queue absorbs the second or
two once an hour):

- At night: at the first tick at or after the slot ``_mark_pending`` set.
- By day: at the first tick after the night ends. A slot still pending at 05:00
  does not wait for 05:03.
- A transient failure keeps the rows and retries 60 s later, day or night, so an
  outage is retried once a minute and not on every 2 s tick. Rows still held 30
  minutes after they first came due send one Sentry warning. There is no age
  cap on held rows: every error is retried (at most once a minute) or dropped.
- Any other failure drops the rows into ``lost_rows`` and reports it. That is a
  ``ValueError`` or ``TypeError``, asyncpg's client-side ``DataError`` (a value the codec
  cannot encode, which no retry fixes: ``asyncpg.exceptions.DataError``, a
  ``PostgresError`` with SQLSTATE 22000 and the encoder's exception as ``__cause__``,
  not transient because it is not in ``db._TRANSIENT_DB_EXC``), a non-DB bug, or a
  server error. The 12:00 UTC ``backfill-futures-gaps`` run repairs a dropped hour.
- At shutdown ``_drain_inner`` writes everything held, day or night, under
  ``db.connection_retry_only()`` because the compute may still be waking.
  A failure there drops the rows: there is no later slot.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Sequence
from datetime import datetime, timedelta
from typing import Final

import db
import night_window
from handlers.base import Handler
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

        A transient failure (never when ``final``) keeps the rows, schedules the
        retry and returns before ``_after_held_write``. Any other failure drops the
        rows. A task that is being cancelled re-raises with nothing counted, as
        ``Handler._safe_flush`` does: what the write raised is the cancel unwinding,
        and the drain deadline event already reported the rows still held.
        """
        rows = list(self._held)
        if rows:
            started = time.monotonic()
            try:
                written = await self._write_rows(rows)
            except Exception as exc:
                if (task := asyncio.current_task()) is not None and task.cancelling():
                    raise
                if not final and _is_transient_write_error(exc):
                    self._retry_held_write(exc, len(rows))
                    return
                self._drop_held(exc, len(rows), final=final)
            else:
                state.handler(self.name).write_count += written
                self._release(len(rows))
                log.info(
                    "held rows written",
                    extra={
                        "channel": self.name,
                        "rows": len(rows),
                        "seconds": round(time.monotonic() - started, 3),
                        # ``_retry_at`` is cleared only after ``_after_held_write``.
                        "after_retry": self._retry_at is not None,
                    },
                )
        try:
            await self._after_held_write()
        finally:
            self._due_at = None
            self._retry_at = None
            self._first_due_at = None
            self._stuck_warned = False
            if self._held:  # rows held while the write awaited
                self._mark_pending()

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
        """Write ``rows`` in one DB call and return how many the database took."""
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
