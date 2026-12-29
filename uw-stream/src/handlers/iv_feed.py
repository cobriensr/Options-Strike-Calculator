"""The shared half of the handlers for UW's live implied-volatility channels.

Three channels carry it, one handler class each, so a row's ticker comes from the channel:
``iv_term_structure:SPX`` and ``:SPXW`` (the second on trial; ``handlers.iv_term_structure``)
write ``ws_iv_term_structure``, and ``interpolated_iv:SPX`` (``handlers.interpolated_iv``)
writes ``ws_interpolated_iv`` (api migration 219). UW sends an ``iv_term_structure`` frame
for an expiry only when its values change, and an ``interpolated_iv`` frame for every
horizon at each update. Neither carries a timestamp, so a row's minute is the minute the
frame arrived, and the last frame of a minute wins (an upsert on the ticker, the minute and
the expiry or horizon).

``enqueue`` therefore builds the row as the frame arrives. A handler that holds a batch
through a Neon outage (``hold_on_outage``) stops transforming while it holds, so a row built
at the transform would take the minute it left the queue, and a channel that still sends
would look silent by its row clock (``ChannelMetrics.last_row_at``). ``_transform`` only
hands the built row over.

Frames outside the write window (08:00 CT to 30 minutes after the close, on trading days)
are dropped, so nothing overnight wakes Neon. Every dropped frame adds to ``filtered``, and
once a minute the handler logs that minute's counts. Each channel also logs, once, the
field names and value types of its first data frame. Spec:
docs/superpowers/specs/2026-12-11-uw-iv-capture-and-gexbot-strike-reader.md, "Handlers".
"""

from __future__ import annotations

import itertools
import math
from abc import abstractmethod
from datetime import UTC, date, datetime, time, timedelta
from time import monotonic
from typing import Any, ClassVar, Final
from zoneinfo import ZoneInfo

import db
from handlers.base import Handler
from logger_setup import log, rate_limited_log
from market_calendar import session_bounds
from sentry_setup import capture_message
from state import state
from utils import unusable

_ET: Final = ZoneInfo("America/New_York")
_CT: Final = ZoneInfo("America/Chicago")
_WINDOW_START_CT: Final = time(8, 0)
_WINDOW_AFTER_CLOSE: Final = timedelta(minutes=30)

# How many rows in a row may miss a move before Sentry hears of it. A few far expiries
# without one cannot reach it; a renamed field does.
MOVE_MISSING_ROWS: Final = 100

# The first-frame line's two caps: how many field names it carries, and how many characters
# of each. Together they bound the line, whatever a frame sends (the connector takes frames
# of up to 4 MB). UW documents six or seven short names.
_FIRST_FRAME_FIELDS: Final = 40
_FIRST_FRAME_NAME_CHARS: Final = 64

# The counts of the per-minute line.
_COUNT_NAMES: Final = (
    "outside_window",
    "past_expiry",
    "rejected",
    "date_mismatch",
    "missing_move",
)


def _now() -> datetime:
    """Wall-clock UTC, the receive time of a frame. Module-level so tests patch it."""
    return datetime.now(UTC)


def et_date(instant: datetime) -> date:
    """The Eastern date of ``instant``: the trade date of a row received then."""
    return instant.astimezone(_ET).date()


def minute_of(instant: datetime) -> datetime:
    """``instant`` cut to its minute."""
    return instant.replace(second=0, microsecond=0)


def iv_window(day: date) -> tuple[datetime, datetime] | None:
    """The write window of the ET date ``day``: (start, end) in UTC, the end exclusive.

    08:00 CT up to 30 minutes after the close: 15:30 CT, or 12:30 CT on an early close.
    None on a weekend or a holiday. The close is ``market_calendar.session_bounds``'s.
    """
    bounds = session_bounds(day)
    if bounds is None:
        return None
    _open_utc, close_utc = bounds
    start = datetime.combine(day, _WINDOW_START_CT, tzinfo=_CT).astimezone(UTC)
    return start, close_utc + _WINDOW_AFTER_CLOSE


def parse_date(v: Any) -> date | None:
    """An ISO date string as a date, else None."""
    if not isinstance(v, str):
        return None
    try:
        return date.fromisoformat(v)
    except ValueError:
        return None


def as_number(v: Any) -> float | None:
    """A finite float from a number or a numeric string, else None. A bool is not a number."""
    if isinstance(v, bool):
        return None
    try:
        number = float(v)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def _positive(number: float | None) -> float | None:
    """``number`` when it is above 0, else None."""
    return number if number is not None and number > 0 else None


class IvFeedHandler(Handler):
    """One IV channel to its table: one row for each key and receive minute.

    A subclass sets ``TICKER``, ``CHANNEL`` and the table (``_TABLE``, ``_COLUMNS``,
    ``_CONFLICT_COLS``), and says how a frame becomes a row (``_build_row``). The row's
    ticker is ``TICKER``, never the payload's: UW may stamp both the SPX and the SPXW
    channel ``SPX``.
    """

    TICKER: ClassVar[str]
    CHANNEL: ClassVar[str]
    _TABLE: ClassVar[str]
    _COLUMNS: ClassVar[list[str]]
    _CONFLICT_COLS: ClassVar[list[str]]

    # Safe to flush a subset again: ``_flush`` dedupes inside the call, then upserts with the
    # last write winning, so halves in order give the same rows as one batch.
    isolate_bad_rows = True
    # A held batch can run again: ``_flush`` dedupes into a new dict, then upserts.
    hold_on_outage = True

    def __init__(self) -> None:
        super().__init__(name=self.CHANNEL)
        self._first_frame_logged = False
        self._error_frame_reported = False
        self._move_missing_reported = False
        self._rows_without_move = 0
        # The counts since the last minute line, and the minute they were last looked at.
        self._counts = dict.fromkeys(_COUNT_NAMES, 0)
        self._tick_minute = minute_of(_now())

    async def enqueue(self, payload: dict) -> None:
        """Build the frame's row as it arrives and queue it, or drop the frame and count it."""
        if "error" in payload:
            self._reject_error_frame(payload)
            self._drop()
            return
        self._log_first_frame(payload)  # before the window: any hour shows the shape
        now = _now()
        today = et_date(now)
        window = iv_window(today)
        if window is None or not window[0] <= now < window[1]:
            self._drop("outside_window")
            return
        row = self._build_row(payload, now)
        if row is None:
            return  # ``_build_row`` dropped and counted it
        state.channel(self.CHANNEL).last_row_at = monotonic()
        if parse_date(payload.get("date")) != today:
            self._counts["date_mismatch"] += 1  # written all the same, under the ET date
        await super().enqueue({"row": row})

    def _transform(self, payload: dict) -> tuple | None:
        """The row ``enqueue`` built: a queued item is ``{"row": row}``."""
        return payload["row"]

    async def _flush(self, rows: list[tuple]) -> int:
        """Upsert the batch, the last row of each key winning, in key order.

        Postgres rejects one upsert that touches a key twice, and a multi-row upsert takes
        its row locks in list order, so the rows go sorted by key.
        """
        key_at = [self._COLUMNS.index(column) for column in self._CONFLICT_COLS]
        latest = {tuple(row[i] for i in key_at): row for row in rows}
        return await db.bulk_upsert_replace(
            table=self._TABLE,
            columns=self._COLUMNS,
            rows=[latest[key] for key in sorted(latest)],
            conflict_cols=self._CONFLICT_COLS,
        )

    async def _on_tick(self) -> None:
        """Once the minute is over, log the counts since the last line and start again."""
        minute = minute_of(_now())
        if minute == self._tick_minute:
            return
        if any(self._counts.values()):
            log.info("iv feed minute", extra={"channel": self.name, **self._counts})
            self._counts = dict.fromkeys(_COUNT_NAMES, 0)
        self._tick_minute = minute

    def _log_first_frame(self, payload: dict) -> None:
        """Log the shape of this channel's first data frame, once for the process.

        The parsers are written from UW's docs, and without this a renamed field would show at
        most as a count, such as ``rejected``. The line holds the field names and the type
        name of each value, never a value. The router passes on dicts only; anything else is
        left unlogged here.
        """
        if self._first_frame_logged or not isinstance(payload, dict):
            return
        self._first_frame_logged = True
        fields = {
            name[:_FIRST_FRAME_NAME_CHARS]: type(value).__name__
            for name, value in itertools.islice(payload.items(), _FIRST_FRAME_FIELDS)
        }
        log.info("iv feed first frame", extra={"channel": self.name, "fields": fields})

    def _drop(self, count: str | None = None) -> None:
        """Count a frame that never becomes a row: ``filtered``, and ``count`` for the line."""
        state.handler(self.name).filtered += 1
        if count is not None:
            self._counts[count] += 1

    def _reject_error_frame(self, payload: dict) -> None:
        """Warn about an ``{"error": ...}`` frame, and send the first one to Sentry.

        The connector re-sends a refused join every 60 s, so a report for every frame would
        be one a minute.
        """
        error = repr(payload.get("error"))[:500]
        rate_limited_log.warning(
            scope="iv_feed",
            kind="error_frame",
            message="IV channel error frame (join refused?)",
            extra={"channel": self.name, "error": error},
            key=self.name,
        )
        if self._error_frame_reported:
            return
        self._error_frame_reported = True
        capture_message(
            f"uw-stream {self.name} error frame: no rows will arrive",
            level="error",
            tags={"component": "handler", "channel": self.name},
            context={"error": error},
        )

    def _volatility(self, payload: dict) -> float | None:
        """``payload["volatility"]`` as a finite number above 0, else None: no row.

        A zero would overwrite the minute's good value and read as a crash and a spike. The
        column is NOT NULL, so a value UW sent that is not a finite number is this reject's
        own report (``utils.unusable``), under a kind and so a window apart from the
        nullable fields'. A missing, empty, zero or negative one sends nothing.
        """
        raw = payload.get("volatility")
        number = as_number(raw)
        if number is None and unusable.was_sent(raw):
            rate_limited_log.error(
                scope=self.name,
                kind="unusable_numeric_field",
                message=f"{self.name} volatility no column can hold, frame dropped",
                extra={"field": "volatility", "raw": str(raw)[:200]},
            )
        return _positive(number)

    def _nullable_move(self, payload: dict, field: str) -> float | None:
        """``payload[field]``, a move, as a finite number above 0, else None: a NULL.

        A value UW sent that is not a finite number (a NaN, an infinity, other text) is
        reported through ``utils.unusable``; a zero or a negative one sends nothing.
        """
        raw = payload.get(field)
        number = as_number(raw)
        if number is None and unusable.was_sent(raw):
            unusable.report_nulled(self.name, field, raw)
        return _positive(number)

    def _implied_moves(self, payload: dict) -> tuple[float | None, float | None]:
        """The row's ``implied_move`` and ``implied_move_perc``, None for each unusable one.

        Call it once for each row built: it counts a row that misses either move, and the run
        of such rows. After ``MOVE_MISSING_ROWS`` in a row it sends one Sentry error for the
        process: a renamed field would otherwise leave the column NULL with nothing said.
        """
        move = self._nullable_move(payload, "implied_move")
        move_perc = self._nullable_move(payload, "implied_move_perc")
        if move is not None and move_perc is not None:
            self._rows_without_move = 0
            return move, move_perc
        self._counts["missing_move"] += 1
        self._rows_without_move += 1
        if self._rows_without_move >= MOVE_MISSING_ROWS and not self._move_missing_reported:
            self._move_missing_reported = True
            capture_message(
                f"uw-stream {self.name}: no implied move on {MOVE_MISSING_ROWS} rows in a row",
                level="error",
                tags={"component": "stuck_sockets", "alert": "iv_move_missing"},
                context={"channel": self.name},
            )
        return move, move_perc

    @abstractmethod
    def _build_row(self, payload: dict, now: datetime) -> tuple | None:
        """The row of a frame received at ``now``, in ``_COLUMNS`` order.

        For a frame that cannot be one, call ``_drop`` and return None.
        """
