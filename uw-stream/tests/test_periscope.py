"""Unit tests for PeriscopeHandler (UW ``periscope:SPX`` channel).

Spec: docs/superpowers/specs/2026-12-07-uw-periscope-capture-design.md, "Phase 1c".

The database write is mocked at its module boundary (``db.upsert_periscope_snapshot``,
whose SQL has its own tests in test_db_bulk.py), the clock through the module's
``_now`` and the timestamp plausibility bound through ``utils.timestamps._now_ms``.
The write runs on the handler's writer task, so a test that reaches a finalize through
``_flush``, ``_on_tick`` or the reaper waits for it with ``_feed`` or ``_settle`` before it
asserts on the patched helper. The R2 archive (src/archive.py, tested in test_archive.py)
is a recording fake that main would bind to ``handler.archive``; these tests cover what
the handler hands it.
Frames are built by hand in the documented shape:

    ["periscope:SPX", {"ticker": "SPX", "timestamp": <ms>, "total_rows": N,
                       "has_more": bool, "rows": [{"strike": "5200",
                       "expiry": "2026-12-18", "gamma": 1.5, "charm": -2, "vanna": 0}]}]

Dates: 2026-12-08 is a Tuesday on CST, 2026-06-09 a Tuesday on CDT, 2026-12-11 a
Friday, 2026-12-12 a Saturday, 2026-12-24 an early close and 2026-12-25 a holiday.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import logging
import time
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from zoneinfo import ZoneInfo

import orjson
import pytest

import db
import memory_stats
from archive import ArchiveSnapshot
from channel_registry import handler_class_for_channel, is_known_channel_token
from conftest import retry_policy
from handlers import periscope
from handlers.periscope import PeriscopeHandler, in_neon_window
from market_calendar import EARLY_CLOSE_DATES, MARKET_CLOSED_DATES
from state import state
from utils import timestamps

_CT = ZoneInfo("America/Chicago")


def _ct(year: int, month: int, day: int, hour: int, minute: int, second: int = 0) -> datetime:
    return datetime(year, month, day, hour, minute, second, tzinfo=_CT)


def _ms(moment: datetime) -> int:
    return int(moment.timestamp() * 1000)


_T0 = _ct(2026, 12, 8, 8, 31, 11)  # the wall clock a test starts at
_SNAP = _ct(2026, 12, 8, 8, 30)  # the snapshot the tests deliver
TS = _ms(_SNAP)
TS1 = TS + 60_000
TS2 = TS + 120_000


class _Clock:
    """The patched ``_now``: a callable returning ``now``, moved by the test."""

    def __init__(self, now: datetime) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += timedelta(seconds=seconds)


@pytest.fixture(autouse=True)
def _fresh_handler_state():
    state.handlers.clear()
    yield
    state.handlers.clear()


@pytest.fixture
def clock(monkeypatch) -> _Clock:
    c = _Clock(_T0)
    monkeypatch.setattr(periscope, "_now", c)
    # parse_timestamp rejects a stamp more than 5 minutes ahead of its own clock.
    monkeypatch.setattr(timestamps, "_now_ms", lambda: int(c.now.timestamp() * 1000))
    return c


@pytest.fixture
def upsert(monkeypatch) -> AsyncMock:
    mock = AsyncMock(return_value=True)
    monkeypatch.setattr(db, "upsert_periscope_snapshot", mock)
    return mock


@pytest.fixture
def sentry(monkeypatch) -> SimpleNamespace:
    message = MagicMock()
    exception = MagicMock()
    monkeypatch.setattr(periscope, "capture_message", message)
    monkeypatch.setattr(periscope, "capture_exception", exception)
    return SimpleNamespace(message=message, exception=exception)


@pytest.fixture
def handler(clock, upsert, sentry) -> PeriscopeHandler:
    return PeriscopeHandler()


class _FakeArchive:
    """Stands in for the ``PeriscopeArchive`` main binds: records every snapshot handed to
    ``submit`` and answers with the key ``key-<n>``. ``error`` makes ``submit`` raise."""

    def __init__(self) -> None:
        self.submitted: list[ArchiveSnapshot] = []
        self.error: Exception | None = None

    def submit(self, snap: ArchiveSnapshot) -> str | None:
        if self.error is not None:
            raise self.error
        self.submitted.append(snap)
        return f"key-{len(self.submitted) - 1}"


@pytest.fixture
def archive(handler) -> _FakeArchive:
    """The handler with an archive bound, as main does after it starts one."""
    fake = _FakeArchive()
    handler.archive = fake  # type: ignore[assignment]
    return fake


# ----------------------------------------------------------------------
# Fixtures built by hand
# ----------------------------------------------------------------------


def _row(expiry: str, strike, gamma=1.0, charm=2.0, vanna=3.0) -> dict:
    return {"strike": strike, "expiry": expiry, "gamma": gamma, "charm": charm, "vanna": vanna}


def _board(day: date, offsets: tuple[int, ...] = (0, 1, 10)) -> list[dict]:
    """12 strikes (5000..5055) for each expiry ``day + offset``; every third one all zero.

    With the default offsets: 36 rows, 12 of them zero, 24 non-zero (8 per expiry).
    """
    rows = []
    for offset in offsets:
        expiry = (day + timedelta(days=offset)).isoformat()
        for i in range(12):
            strike = str(5000 + 5 * i)
            if i % 3 == 0:
                rows.append(_row(expiry, strike, 0, 0, 0))
            else:
                rows.append(_row(expiry, strike, i + offset + 1, -(i + 1), 0.5 * (i + 1)))
    return rows


_TUESDAY_BOARD = _board(date(2026, 12, 8))[::-1]  # unsorted, as UW sends them


def _payload(ts_ms: int, rows: list, total: int, has_more: bool) -> dict:
    return {
        "ticker": "SPX",
        "timestamp": ts_ms,
        "total_rows": total,
        "has_more": has_more,
        "rows": rows,
    }


def _split(rows: list, n: int) -> list[list]:
    base, extra = divmod(len(rows), n)
    chunks, start = [], 0
    for i in range(n):
        size = base + (1 if i < extra else 0)
        chunks.append(rows[start : start + size])
        start += size
    return chunks


def _delivery(ts_ms: int, rows: list, n_frames: int = 17, total: int | None = None) -> list[dict]:
    """The frames of one snapshot: ``rows`` in ``n_frames`` payloads, the last one closing it."""
    total = len(rows) if total is None else total
    chunks = _split(rows, n_frames)
    return [_payload(ts_ms, chunk, total, i < n_frames - 1) for i, chunk in enumerate(chunks)]


def _taken(h: PeriscopeHandler, payloads: list[dict]) -> list[tuple]:
    """Run payloads through ``_transform`` at the current clock, as the consumer does."""
    frames = []
    for payload in payloads:
        frame = h._transform(payload)
        assert frame is not None, payload
        frames.append(frame)
    return frames


# A write that has not finished by now never will: a failed test, not a slow one.
_SETTLE_TIMEOUT_S = 5.0


async def _settle(h: PeriscopeHandler) -> None:
    """Wait until the writer has finished every job queued so far.

    For a test that reaches ``_finalize`` through ``_on_tick`` or the reaper, whose callers
    queue the write and return.
    """
    await asyncio.wait_for(h._writes.join(), timeout=_SETTLE_TIMEOUT_S)


async def _feed(h: PeriscopeHandler, payloads: list[dict]) -> int:
    """Fold the payloads as one flush, wait for the writer, and return the snapshots it wrote."""
    before = state.handler(h.name).write_count
    await h._flush(_taken(h, payloads))
    await _settle(h)
    return state.handler(h.name).write_count - before


def _header(call) -> dict:
    return dict(zip(db.PERISCOPE_HEADER_COLUMNS, call.args[0], strict=True))


def _expiry_rows(call) -> list[dict]:
    return [dict(zip(db.PERISCOPE_EXPIRY_COLUMNS, r, strict=True)) for r in call.args[1]]


def _finalized_lines(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.getMessage() == "periscope snapshot finalized"]


def _written_lines(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    """The writer's line, one for each job it finished."""
    return [r for r in records if r.getMessage() == "periscope snapshot written"]


def _alerts(sentry: SimpleNamespace, alert: str) -> list:
    return [c for c in sentry.message.call_args_list if c.kwargs["tags"].get("alert") == alert]


async def _cancel(task: asyncio.Task) -> None:
    if not task.done():
        task.cancel()
        with contextlib.suppress(BaseException):
            await task


# ----------------------------------------------------------------------
# Assembly and write
# ----------------------------------------------------------------------


async def test_complete_snapshot_written_with_front_two_sorted_arrays(handler, clock, upsert):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    frames = []
    for payload in payloads:
        frames.append(handler._transform(payload))
        clock.advance(0.01)
    last_received = frames[-1][5]
    assert last_received == _T0 + timedelta(seconds=0.16)

    assert await handler._flush(frames) == 0  # the writer task writes it, and counts it
    await _settle(handler)

    assert state.handler(handler.name).write_count == 1
    upsert.assert_awaited_once()
    call = upsert.await_args_list[0]
    assert _header(call) == {
        "ticker": "SPX",
        "snapshot_ts": _SNAP,
        "total_rows": 36,
        "received_rows": 36,
        "invalid_rows": 0,
        "repeated_rows": 0,
        "nonzero_rows": 24,
        "stored_rows": 16,
        "expiries_total": 3,
        "frames": 17,
        "complete": True,
        "finalize_reason": "closed",
        "first_frame_at": _T0,
        "received_at": last_received,
    }
    rows = _expiry_rows(call)
    assert [r["expiry"] for r in rows] == [date(2026, 12, 8), date(2026, 12, 9)]
    assert all(r["ticker"] == "SPX" and r["snapshot_ts"] == _SNAP for r in rows)
    zero_day = rows[0]
    # Zero rows (i = 0, 3, 6, 9) are absent; the rest sorted by strike though sent reversed.
    assert zero_day["strikes"] == [5005.0, 5010.0, 5020.0, 5025.0, 5035.0, 5040.0, 5050.0, 5055.0]
    assert zero_day["gamma"] == [2.0, 3.0, 5.0, 6.0, 8.0, 9.0, 11.0, 12.0]
    assert zero_day["charm"] == [-2.0, -3.0, -5.0, -6.0, -8.0, -9.0, -11.0, -12.0]
    assert zero_day["vanna"] == [1.0, 1.5, 2.5, 3.0, 4.0, 4.5, 5.5, 6.0]
    for r in rows:
        assert len(r["strikes"]) == len(r["gamma"]) == len(r["charm"]) == len(r["vanna"]) == 8
        assert r["strikes"] == sorted(r["strikes"])
    assert rows[1]["gamma"] == [3.0, 4.0, 6.0, 7.0, 9.0, 10.0, 12.0, 13.0]


async def test_written_values_are_plain_python_types_for_the_helper(handler, upsert):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))

    header, expiry_rows = upsert.await_args_list[0].args
    assert type(header[db.PERISCOPE_HEADER_COLUMNS.index("complete")]) is bool
    assert all(
        type(header[i]) is int
        for i, c in enumerate(db.PERISCOPE_HEADER_COLUMNS)
        if c.endswith("_rows") or c in {"frames", "expiries_total"}
    )
    for _ticker, ts, expiry, strikes, gamma, charm, vanna in expiry_rows:
        assert ts.tzinfo is not None
        assert type(expiry) is date
        assert all(type(v) is float for v in (*strikes, *gamma, *charm, *vanna))


async def test_snapshot_split_across_two_flushes_finalizes_once(handler, upsert):
    # Review focus 1: the 2 s timer fires mid-snapshot.
    frames = _taken(handler, _delivery(TS, _TUESDAY_BOARD, 17))

    assert await handler._flush(frames[:8]) == 0
    await _settle(handler)
    upsert.assert_not_awaited()
    assert await handler._flush(frames[8:]) == 0
    await _settle(handler)

    upsert.assert_awaited_once()
    header = _header(upsert.await_args_list[0])
    assert header["complete"] is True
    assert header["frames"] == 17
    assert header["received_rows"] == 36
    assert header["finalize_reason"] == "closed"


async def test_newer_timestamp_supersedes_older_in_flight(handler, upsert):
    t_frames = _delivery(TS, _TUESDAY_BOARD, 17)
    t1_frames = _delivery(TS1, _TUESDAY_BOARD, 17)

    assert await _feed(handler, t_frames[:5] + t1_frames[:1]) == 1

    upsert.assert_awaited_once()
    header = _header(upsert.await_args_list[0])
    assert header["snapshot_ts"] == _SNAP
    assert header["complete"] is False
    assert header["finalize_reason"] == "superseded"
    assert header["frames"] == 5
    assert header["received_rows"] == 12  # 2 frames of 3 rows and 3 of 2
    assert list(handler._tickers["SPX"].inflight) == [TS1]


async def test_reaper_finalizes_stale_on_tick(handler, clock, upsert):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    upsert.assert_not_awaited()

    clock.advance(181)
    await handler._on_tick()
    await _settle(handler)

    upsert.assert_awaited_once()
    header = _header(upsert.await_args_list[0])
    assert header["finalize_reason"] == "stale"
    assert header["complete"] is False
    assert state.handler(handler.name).write_count == 1
    assert handler._tickers["SPX"].inflight == {}


async def test_every_row_but_no_closing_frame_is_incomplete(handler, clock, upsert):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    payloads[-1]["has_more"] = True  # all 36 rows arrive, but UW never says the snapshot is done
    await _feed(handler, payloads)
    clock.advance(181)

    await handler._on_tick()
    await _settle(handler)

    header = _header(upsert.await_args_list[0])
    assert header["received_rows"] == header["total_rows"] == 36
    assert header["finalize_reason"] == "stale"
    assert header["complete"] is False


async def test_reaper_leaves_a_fresh_snapshot_alone(handler, clock, upsert):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])

    clock.advance(180)  # the threshold is "longer than"
    await handler._on_tick()

    upsert.assert_not_awaited()
    assert list(handler._tickers["SPX"].inflight) == [TS]


async def test_reaper_runs_at_the_start_of_every_flush(handler, clock, upsert):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    clock.advance(181)

    # A frame of an unrelated, older key: nothing to add, but the reaper still runs.
    await handler._flush([])
    await _settle(handler)

    upsert.assert_awaited_once()
    assert _header(upsert.await_args_list[0])["finalize_reason"] == "stale"


async def test_replay_of_complete_snapshot_is_dropped(handler, upsert):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, payloads)

    assert await _feed(handler, payloads) == 0

    upsert.assert_awaited_once()
    assert state.handler(handler.name).dupes_dropped == 17
    assert handler._tickers["SPX"].inflight == {}


async def test_replay_of_incomplete_newest_snapshot_merges_and_writes_again(handler, upsert):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    lossy = payloads[:4] + payloads[5:]  # frame 5 (2 rows) never arrived
    await _feed(handler, lossy)
    first = _header(upsert.await_args_list[0])
    assert first["complete"] is False
    assert first["received_rows"] == 34
    assert first["finalize_reason"] == "closed"

    assert await _feed(handler, payloads) == 1  # the rejoin replays the whole snapshot

    assert upsert.await_count == 2
    second = _header(upsert.await_args_list[1])
    assert second["complete"] is True
    assert second["finalize_reason"] == "closed"
    assert second["received_rows"] == 36
    assert second["repeated_rows"] == 34  # every row it already held arrived again
    assert second["frames"] == 16 + 17
    assert second["first_frame_at"] == first["first_frame_at"]


async def test_a_newer_snapshot_releases_the_rows_kept_for_the_older_one(handler, upsert):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, payloads[:4] + payloads[5:])  # closes incomplete: rows kept for a replay
    assert handler._tickers["SPX"].recent[TS].kept is not None

    await _feed(handler, _delivery(TS1, _TUESDAY_BOARD, 17)[:1])

    assert handler._tickers["SPX"].recent[TS].kept is None  # no replay of TS can come back


async def test_reaper_cut_replay_then_tail_completes_by_merge(handler, clock, upsert):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, payloads[:10])
    clock.advance(181)
    await handler._on_tick()
    await _settle(handler)
    cut = _header(upsert.await_args_list[0])
    assert cut["finalize_reason"] == "stale"
    assert cut["complete"] is False
    assert cut["received_rows"] == 22

    assert await _feed(handler, payloads[10:]) == 1

    assert upsert.await_count == 2
    merged = _header(upsert.await_args_list[1])
    assert merged["complete"] is True
    assert merged["finalize_reason"] == "closed"
    assert merged["received_rows"] == 36
    assert merged["repeated_rows"] == 0
    assert merged["frames"] == 17
    assert [r["expiry"] for r in _expiry_rows(upsert.await_args_list[1])] == [
        date(2026, 12, 8),
        date(2026, 12, 9),
    ]


async def test_reopened_snapshot_is_not_reaped_by_its_original_age(handler, clock, upsert):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, payloads[:10])
    clock.advance(181)
    await handler._on_tick()  # finalized stale

    # The tail arrives in two flushes. The snapshot's first frame is 181 s old, but
    # it was re-opened just now: the second flush's reaper must leave it alone.
    await _feed(handler, payloads[10:14])
    clock.advance(1)
    assert await _feed(handler, payloads[14:]) == 1

    assert upsert.await_count == 2
    assert _header(upsert.await_args_list[1])["complete"] is True
    assert _header(upsert.await_args_list[1])["finalize_reason"] == "closed"


async def test_late_frames_of_superseded_snapshot_are_dropped(handler, upsert):
    # Review focus 2: a reconnect at the turn of the minute.
    t = _delivery(TS, _TUESDAY_BOARD, 17)
    t1 = _delivery(TS1, _TUESDAY_BOARD, 17)

    await _feed(handler, t[:5] + t1[:3] + t[5:8] + t1[3:])

    assert upsert.await_count == 2
    first, second = (_header(c) for c in upsert.await_args_list)
    assert (first["snapshot_ts"], first["finalize_reason"], first["complete"]) == (
        _SNAP,
        "superseded",
        False,
    )
    assert (second["snapshot_ts"], second["finalize_reason"], second["complete"]) == (
        _SNAP + timedelta(minutes=1),
        "closed",
        True,
    )
    assert state.handler(handler.name).dupes_dropped == 3


async def test_rejoin_mid_snapshot_is_complete(handler, upsert):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)

    # Frames 1-6, then the server restarts the snapshot after a rejoin: 1-17 again.
    await _feed(handler, payloads[:6] + payloads)

    upsert.assert_awaited_once()
    header = _header(upsert.await_args_list[0])
    assert header["complete"] is True
    assert header["repeated_rows"] == 14  # the rows of frames 1-6 (2 x 3 + 4 x 2)
    assert header["received_rows"] == 36
    assert header["frames"] == 6 + 17


async def test_genuine_duplicate_key_is_incomplete_and_counted(handler, upsert):
    duplicate = _row("2026-12-08", "5005", gamma=99.0, charm=-99.0, vanna=99.0)
    rows = [*_TUESDAY_BOARD, duplicate]

    await _feed(handler, _delivery(TS, rows, 17))  # total_rows counts the duplicate: 37

    header = _header(upsert.await_args_list[0])
    assert header["total_rows"] == 37
    assert header["received_rows"] == 36
    assert header["repeated_rows"] == 1
    assert header["complete"] is False
    stored = _expiry_rows(upsert.await_args_list[0])[0]
    assert stored["gamma"][stored["strikes"].index(5005.0)] == 99.0  # the last one wins


_INVALID_ROWS = [
    _row("2026-12-08", "5200", gamma=None),
    _row("2026-12-08", "5201", gamma=float("nan")),
    _row("2026-12-08", "5202", charm="abc"),
    _row("2026-12-08", "5203", vanna=float("inf")),
    _row("2026-12-08", "5204", gamma=True),
    _row("2026-12-08", "5205", gamma=1e39),  # past REAL's range: would fail the whole insert
    _row("2026-12-08", "x"),
    _row("2026-12-08", None),
    _row("not-a-date", "5206"),
    _row("20261208", "5207"),
    {"strike": "5208", "gamma": 1.0, "charm": 1.0, "vanna": 1.0},
    "oops",
    None,
]


async def test_invalid_greeks_skipped_and_counted(handler, upsert):
    rows = [*_TUESDAY_BOARD, *_INVALID_ROWS]

    await _feed(handler, _delivery(TS, rows, 17))

    header = _header(upsert.await_args_list[0])
    assert header["invalid_rows"] == len(_INVALID_ROWS)
    assert header["received_rows"] == 36
    assert header["complete"] is False  # never complete with a row skipped
    assert header["total_rows"] == 36 + len(_INVALID_ROWS)
    stored = _expiry_rows(upsert.await_args_list[0])
    assert [len(r["strikes"]) for r in stored] == [8, 8]  # the good rows are all there


async def test_string_and_number_values_parse(handler, upsert):
    as_numbers = [_row("2026-12-08", 5200, 1.5, -2.5, 3)]
    as_strings = [_row("2026-12-08", "5200", "1.5", "-2.5", "3")]
    results = []
    for ts_ms, rows in ((TS, as_numbers), (TS1, as_strings)):
        await _feed(handler, _delivery(ts_ms, rows, 1))
    for call in upsert.await_args_list:
        (row,) = _expiry_rows(call)
        results.append((row["strikes"], row["gamma"], row["charm"], row["vanna"]))

    assert results == [([5200.0], [1.5], [-2.5], [3.0])] * 2


async def test_total_rows_mismatch_between_frames_keeps_first(handler, upsert, service_log_records):
    # Review focus 3.
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    payloads[16]["total_rows"] = 37

    await _feed(handler, payloads)

    header = _header(upsert.await_args_list[0])
    assert header["total_rows"] == 36
    assert header["complete"] is True
    (line,) = _finalized_lines(service_log_records)
    assert line.frame_problems == 1


async def test_finalized_snapshot_logs_one_line_with_the_counts(
    handler, upsert, service_log_records
):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))

    (line,) = _finalized_lines(service_log_records)
    assert line.levelno == logging.INFO
    assert (line.ticker, line.reason, line.complete, line.written) == (
        "SPX",
        "closed",
        True,
        "queued",
    )
    assert (line.total, line.received, line.invalid, line.repeated) == (36, 36, 0, 0)
    assert (line.nonzero, line.stored, line.expiries, line.frames) == (24, 16, 3, 17)
    assert line.frame_problems == 0
    assert line.lag_s == pytest.approx((_T0 - _SNAP).total_seconds())


async def test_guard_rejection_counts_nothing_and_says_so(handler, upsert, service_log_records):
    upsert.return_value = False  # the stored version won the guard

    assert await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)) == 0

    (line,) = _written_lines(service_log_records)
    assert line.outcome == "no (guard)"
    assert state.handler(handler.name).lost_rows == 0


# ----------------------------------------------------------------------
# The Neon gate
# ----------------------------------------------------------------------


def _edge_cases() -> list[tuple[str, datetime, bool]]:
    return [
        ("cst 07:59", _ct(2026, 12, 8, 7, 59), False),
        ("cst 08:00", _ct(2026, 12, 8, 8, 0), True),
        ("cst 08:30", _ct(2026, 12, 8, 8, 30), True),
        ("cst 15:15", _ct(2026, 12, 8, 15, 15), True),
        ("cst 15:16", _ct(2026, 12, 8, 15, 16), False),
        ("cdt 07:59", _ct(2026, 6, 9, 7, 59), False),
        ("cdt 08:00", _ct(2026, 6, 9, 8, 0), True),
        ("cdt 15:15", _ct(2026, 6, 9, 15, 15), True),
        ("cdt 15:16", _ct(2026, 6, 9, 15, 16), False),
        ("saturday 10:00", _ct(2026, 12, 12, 10, 0), False),
        ("sunday 10:00", _ct(2026, 12, 13, 10, 0), False),
        ("holiday 10:00", _ct(2026, 12, 25, 10, 0), False),
        ("holiday 08:00", _ct(2026, 12, 25, 8, 0), False),
        ("early close 07:59", _ct(2026, 12, 24, 7, 59), False),
        ("early close 08:00", _ct(2026, 12, 24, 8, 0), True),
        ("early close 12:15", _ct(2026, 12, 24, 12, 15), True),
        ("early close 12:16", _ct(2026, 12, 24, 12, 16), False),
        ("early close 15:00", _ct(2026, 12, 24, 15, 0), False),
    ]


def test_window_edges_cst_cdt_holiday_and_early_close():
    # Review focus 4. The calendar facts the cases lean on.
    assert "2026-12-25" in MARKET_CLOSED_DATES
    assert EARLY_CLOSE_DATES["2026-12-24"] == 13
    for label, moment, expected in _edge_cases():
        # The function gets a UTC instant, as the handler has one: the CT conversion is its own.
        assert in_neon_window(moment.astimezone(UTC)) is expected, label


async def test_outside_window_makes_no_db_call(handler, upsert, service_log_records):
    early = _ms(_ct(2026, 12, 8, 7, 59))

    assert await _feed(handler, _delivery(early, _TUESDAY_BOARD, 17)) == 0

    upsert.assert_not_awaited()
    (line,) = _finalized_lines(service_log_records)
    assert line.written == "outside"
    assert line.complete is True
    assert handler._writes.empty()
    assert _written_lines(service_log_records) == []
    assert state.handler(handler.name).write_count == 0


async def test_holiday_snapshot_makes_no_db_call(handler, clock, upsert):
    clock.now = _ct(2026, 12, 25, 10, 2)
    christmas = _ms(_ct(2026, 12, 25, 10, 0))

    await _feed(handler, _delivery(christmas, _board(date(2026, 12, 25)), 4))

    upsert.assert_not_awaited()


async def test_front_two_on_friday_and_with_stale_expiry(handler, clock, upsert):
    # Review focus 5. A stale listing (before the CT date) never takes a slot, but it
    # still counts in the expiries total.
    stale_rows = _board(date(2026, 12, 8), offsets=(-1, 0, 1, 10))  # 7 (stale), 8, 9, 18
    await _feed(handler, _delivery(TS, stale_rows, 4))
    header = _header(upsert.await_args_list[0])
    assert header["expiries_total"] == 4
    assert [r["expiry"] for r in _expiry_rows(upsert.await_args_list[0])] == [
        date(2026, 12, 8),
        date(2026, 12, 9),
    ]

    # Friday: the expiry after the 0DTE is Monday.
    clock.now = _ct(2026, 12, 11, 8, 31, 11)
    friday = _ms(_ct(2026, 12, 11, 8, 30))
    rows = _board(date(2026, 12, 11), offsets=(0, 3, 5))  # Fri 11, Mon 14, Wed 16
    await _feed(handler, _delivery(friday, rows, 4))
    assert [r["expiry"] for r in _expiry_rows(upsert.await_args_list[1])] == [
        date(2026, 12, 11),
        date(2026, 12, 14),
    ]


async def test_expiry_with_only_zero_rows_writes_no_expiry_row(handler, upsert):
    rows = [
        _row("2026-12-08", "5000", 0, 0, 0),
        _row("2026-12-08", "5005", -0.0, 0.0, 0),
        _row("2026-12-09", "5000", 1, 1, 1),
        _row("2026-12-10", "5000", 2, 2, 2),
    ]

    await _feed(handler, _delivery(TS, rows, 1))

    # The front two expiries are the 8th (all zero) and the 9th; only the 9th stores rows.
    header = _header(upsert.await_args_list[0])
    assert (header["nonzero_rows"], header["stored_rows"], header["expiries_total"]) == (2, 1, 3)
    assert [r["expiry"] for r in _expiry_rows(upsert.await_args_list[0])] == [date(2026, 12, 9)]


async def test_snapshot_without_any_expiry_rows_still_writes_its_header(handler, upsert):
    await _feed(handler, _delivery(TS, [_row("2026-12-08", "5000", 0, 0, 0)], 1))

    header, expiry_rows = upsert.await_args_list[0].args
    assert header[0] == "SPX"
    assert expiry_rows == []


# ----------------------------------------------------------------------
# Drain
# ----------------------------------------------------------------------


async def test_drain_flushes_queue_then_writes_in_flight_without_alert(handler, upsert, sentry):
    t = _delivery(TS, _TUESDAY_BOARD, 17)
    t1 = _delivery(TS1, _TUESDAY_BOARD, 17)
    await _feed(handler, t[:5])  # T in flight when the SIGTERM comes
    for payload in [*t[5:], *t1[:3]]:  # the rest of T and the head of T+1 sit in the queue
        handler.queue.put_nowait(payload)
    handler._stopped.set()  # run() was never started in this test
    single_attempt: list[bool] = []

    async def _record(header, expiry_rows):
        single_attempt.append(db._single_attempt.get())
        return True

    upsert.side_effect = _record

    flushed = await handler.drain()

    assert flushed == 12 + 3  # the queued frames: 12 of T and 3 of T+1
    assert upsert.await_count == 2
    first, second = (_header(c) for c in upsert.await_args_list)
    assert (first["snapshot_ts"], first["finalize_reason"], first["complete"]) == (
        _SNAP,
        "closed",
        True,
    )
    assert (second["snapshot_ts"], second["finalize_reason"], second["complete"]) == (
        _SNAP + timedelta(minutes=1),
        "drain",
        False,
    )
    assert single_attempt == [True, True]  # no transient retry past the deadline
    assert handler._tickers["SPX"].inflight == {}
    assert state.handler(handler.name).write_count == 2
    assert _alerts(sentry, "periscope_incomplete") == []


async def test_the_snapshot_write_runs_inside_refusal_retry(handler, upsert):
    seen: list[tuple[bool, bool, bool]] = []

    async def _record(header, expiry_rows):
        seen.append(retry_policy())
        return True

    upsert.side_effect = _record

    assert await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)) == 1

    assert seen == [(True, False, False)]
    assert db._refusal_retry.get() is False  # the block ends with the write


async def test_the_reaper_write_runs_inside_refusal_retry(handler, clock, upsert):
    """Every path to the write goes through the writer's ``_write_job``, so the reaper's does too."""
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    seen: list[tuple[bool, bool, bool]] = []

    async def _record(header, expiry_rows):
        seen.append(retry_policy())
        return True

    upsert.side_effect = _record
    clock.advance(181)

    await handler._on_tick()
    await _settle(handler)

    assert seen == [(True, False, False)]


async def test_the_drain_write_is_still_one_attempt_inside_refusal_retry(handler, upsert):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    handler._stopped.set()
    seen: list[tuple[bool, bool, bool]] = []

    async def _record(header, expiry_rows):
        seen.append(retry_policy())
        return True

    upsert.side_effect = _record

    await handler.drain()

    # Both are set, and ``single_attempt()`` wins in ``db._with_db_retry``: the two tests
    # below run the real helper to show it.
    assert seen == [(True, False, True)]


def _refusing_pool() -> MagicMock:
    pool = MagicMock()
    pool.acquire.side_effect = ConnectionRefusedError("neon is restarting")
    return pool


async def test_a_refused_connection_is_retried_for_about_20_s_before_the_snapshot_is_lost(
    clock, sentry, monkeypatch
):
    """Through the real helper and ``_with_db_retry``: only ``db.get_pool`` and the sleep
    are replaced. The eighth refusal ends the call, and the snapshot is lost as before."""
    h = PeriscopeHandler()
    await _feed(h, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    pool = _refusing_pool()
    sleep = AsyncMock()
    monkeypatch.setattr(db, "get_pool", lambda: pool)
    monkeypatch.setattr(db.asyncio, "sleep", sleep)
    clock.advance(181)

    await h._on_tick()  # the reaper queues the snapshot that went quiet; nothing raises
    await _settle(h)  # the writer makes the attempts

    assert pool.acquire.call_count == 8
    assert [call.args[0] for call in sleep.await_args_list] == [0.5, 1.0, 2.0, 4.0, 4.0, 4.0, 4.0]
    sentry.exception.assert_called_once()
    assert isinstance(sentry.exception.call_args.args[0], ConnectionRefusedError)
    assert state.handler(h.name).lost_rows == 1


async def test_a_drain_makes_one_attempt_on_a_refused_connection(clock, sentry, monkeypatch):
    h = PeriscopeHandler()
    await _feed(h, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    h._stopped.set()
    pool = _refusing_pool()
    sleep = AsyncMock()
    monkeypatch.setattr(db, "get_pool", lambda: pool)
    monkeypatch.setattr(db.asyncio, "sleep", sleep)

    await h.drain()

    assert pool.acquire.call_count == 1
    sleep.assert_not_awaited()
    assert state.handler(h.name).lost_rows == 1


async def test_drain_logs_how_many_snapshots_were_in_flight(handler, upsert, service_log_records):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    handler._stopped.set()

    await handler.drain()

    lines = [r for r in service_log_records if r.getMessage() == "periscope drain"]
    (line,) = lines
    assert line.inflight_snapshots == 1
    assert line.queued_jobs == 0


# ----------------------------------------------------------------------
# The writer task
# ----------------------------------------------------------------------


def _hang_writes(upsert: AsyncMock) -> tuple[asyncio.Event, asyncio.Event]:
    """Make the patched write wait for ``release``: ``(entered, release)``.

    ``entered`` is set when a write begins, so a test can wait until the writer holds its
    first job. Once ``release`` is set every write, queued or not, returns at once.
    """
    entered, release = asyncio.Event(), asyncio.Event()

    async def _hang(header, expiry_rows):
        entered.set()
        await release.wait()
        return True

    upsert.side_effect = _hang
    return entered, release


def _record_retry_policy(upsert: AsyncMock) -> list[tuple[bool, bool, bool]]:
    """Make the patched write record ``(refusal, connection_only, single)`` on each call."""
    seen: list[tuple[bool, bool, bool]] = []

    async def _record(header, expiry_rows):
        seen.append(retry_policy())
        return True

    upsert.side_effect = _record
    return seen


def _minutes(h: PeriscopeHandler, clock: _Clock, first: int, count: int) -> list[tuple]:
    """The frames of ``count`` complete snapshots, stamped ``first``, ``first + 1``, ... minutes
    after ``_SNAP``, 17 frames each. Moves the clock past the last stamp, so none is rejected as
    stamped in the future."""
    clock.now = _T0 + timedelta(minutes=first + count)
    payloads: list[dict] = []
    for minute in range(first, first + count):
        payloads += _delivery(TS + minute * 60_000, _TUESDAY_BOARD, 17)
    return _taken(h, payloads)


def _minute_ts(minute: int) -> datetime:
    return _SNAP + timedelta(minutes=minute)


async def _until(predicate: Callable[[], bool], what: str) -> None:
    """Yield to the loop until ``predicate`` holds. Bounded, so a failure reads as one."""
    for _ in range(1000):
        if predicate():
            return
        await asyncio.sleep(0)
    pytest.fail(f"never became true: {what}")


async def _finished(task: asyncio.Task) -> None:
    """Wait for a task to end, without cancelling it or raising what it raised.

    Bounded, so a task that does not end (a cancel swallowed, a writer not cancelled) is a
    failed assertion and not a test that never returns.
    """
    _done, pending = await asyncio.wait({task}, timeout=_SETTLE_TIMEOUT_S)
    assert not pending, f"{task.get_name()} is still running"


async def _flush_bounded(h: PeriscopeHandler, frames: list[tuple]) -> None:
    """``_flush`` that fails after 2 s, for a test whose write may hang: a fold held up by
    the write is the failure the writer task removes."""
    await asyncio.wait_for(h._flush(frames), timeout=2.0)


async def test_hung_write_does_not_stop_the_fold(handler, archive, clock, upsert):
    entered, release = _hang_writes(upsert)
    try:
        # A write that never returns used to hold ``_flush`` with it: three snapshots'
        # frames could not be folded, and the archive saw none of them.
        await _flush_bounded(handler, _minutes(handler, clock, 0, 3))
        await asyncio.wait_for(entered.wait(), timeout=2.0)

        assert [s.metadata["complete"] for s in archive.submitted] == ["true"] * 3
        assert handler._tickers["SPX"].inflight == {}
        assert upsert.await_count == 1  # job 1 is in its write
        assert handler._writes.qsize() == 2  # jobs 2 and 3 wait behind it
    finally:
        release.set()
    await _settle(handler)

    assert upsert.await_count == 3
    assert state.handler(handler.name).write_count == 3


async def test_jobs_are_written_in_queue_order(handler, clock, upsert):
    entered, release = _hang_writes(upsert)
    first, second, third = (
        _delivery(TS + minute * 60_000, _TUESDAY_BOARD, 17) for minute in range(3)
    )
    try:
        await _flush_bounded(handler, _taken(handler, [*first, *second, *third[:5]]))
        await asyncio.wait_for(entered.wait(), timeout=2.0)  # job 1 holds the writer
        clock.advance(181)
        await asyncio.wait_for(
            handler._on_tick(), timeout=2.0
        )  # the third, cut short, finalizes stale: job 3
        await _flush_bounded(
            handler, _taken(handler, third)
        )  # the replay re-opens and closes it: job 4
        assert handler._writes.qsize() == 3  # jobs 2, 3 and 4 wait behind job 1
    finally:
        release.set()
    await _settle(handler)

    headers = [_header(c) for c in upsert.await_args_list]
    assert [h["snapshot_ts"] for h in headers] == [
        _minute_ts(0),
        _minute_ts(1),
        _minute_ts(2),
        _minute_ts(2),
    ]
    assert [h["finalize_reason"] for h in headers] == ["closed", "closed", "stale", "closed"]
    assert [h["complete"] for h in headers] == [True, True, False, True]


async def test_full_queue_drops_the_oldest_job(handler, clock, upsert, sentry, monkeypatch):
    limiter = MagicMock()
    monkeypatch.setattr(periscope, "rate_limited_log", limiter)
    entered, release = _hang_writes(upsert)
    try:
        await _flush_bounded(handler, _minutes(handler, clock, 0, 1))
        await asyncio.wait_for(entered.wait(), timeout=2.0)  # job 1 holds the writer
        await _flush_bounded(handler, _minutes(handler, clock, 1, 10))  # 8 fit, so 2 are dropped
        assert handler._writes.qsize() == periscope.PERISCOPE_WRITE_QUEUE_SIZE == 8
    finally:
        release.set()
    await _settle(handler)

    # The oldest two queued (minutes 1 and 2) were never written; job 1 and the newest 8 were.
    written = [_header(c)["snapshot_ts"] for c in upsert.await_args_list]
    assert written == [_minute_ts(m) for m in (0, *range(3, 11))]
    assert state.handler(handler.name).lost_rows == 2
    dropped = [
        c for c in limiter.warning.call_args_list if c.kwargs["kind"] == "periscope_write_dropped"
    ]
    assert [c.kwargs["scope"] for c in dropped] == ["periscope", "periscope"]
    assert [c.kwargs["extra"]["snapshot_ts"] for c in dropped] == [
        _minute_ts(m).astimezone(UTC).isoformat() for m in (1, 2)
    ]
    # No event of its own: the backpressure event, sent when ``lost_rows`` rises, is the one.
    sentry.exception.assert_not_called()
    sentry.message.assert_not_called()


async def test_writer_ignores_the_retry_mode_of_the_code_that_queued_it(handler, upsert):
    seen = _record_retry_policy(upsert)

    with db.single_attempt():  # as in a drain's final flush
        await handler._flush(_taken(handler, _delivery(TS, _TUESDAY_BOARD, 17)))
    await _settle(handler)

    assert seen == [(True, False, False)]  # refusal_retry only: the writer's context is its own


async def test_writer_uses_single_attempt_once_final(handler, upsert):
    seen = _record_retry_policy(upsert)
    handler._writes_final = True

    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))

    assert seen == [(True, False, True)]  # both set; ``single_attempt()`` wins in the helper


async def test_writer_sees_context_set_before_construction(clock, upsert, sentry):
    # Stands in for Sentry's isolation scope, which ``init_sentry`` sets before the handler
    # is built: an empty context would send the writer's events untagged.
    marker = contextvars.ContextVar("periscope_writer_marker", default="empty")
    seen: list[str] = []

    async def _record(header, expiry_rows):
        seen.append(marker.get())
        return True

    upsert.side_effect = _record
    before = marker.set("set before construction")
    try:
        h = PeriscopeHandler()
        marker.set("set by the code that queued the job")
        await _feed(h, _delivery(TS, _TUESDAY_BOARD, 17))
    finally:
        marker.reset(before)

    assert seen == ["set before construction"]


async def test_failed_write_counts_lost_and_the_next_job_is_written(
    handler, upsert, sentry, service_log_records
):
    upsert.side_effect = [RuntimeError("neon down"), True]
    both = _delivery(TS, _TUESDAY_BOARD, 17) + _delivery(TS1, _TUESDAY_BOARD, 17)

    await handler._safe_flush(_taken(handler, both))
    await _settle(handler)

    assert upsert.await_count == 2  # the failure did not stop the second job
    sentry.exception.assert_called_once()
    assert isinstance(sentry.exception.call_args.args[0], RuntimeError)
    assert sentry.exception.call_args.kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "stage": "periscope_write",
    }
    metrics = state.handler(handler.name)
    assert metrics.lost_rows == 1
    assert metrics.write_count == 1  # only the one that landed
    assert [r.outcome for r in _written_lines(service_log_records)] == ["no (db error)", "yes"]


async def test_a_bug_in_one_job_is_reported_and_the_writer_goes_on(
    handler, upsert, sentry, monkeypatch
):
    real = handler._write_job
    attempts: list[datetime] = []

    async def _fails_once(job):
        attempts.append(job.snapshot_ts)
        if len(attempts) == 1:
            raise ValueError("a bug outside the database call")
        await real(job)

    monkeypatch.setattr(handler, "_write_job", _fails_once)
    both = _delivery(TS, _TUESDAY_BOARD, 17) + _delivery(TS1, _TUESDAY_BOARD, 17)

    await handler._flush(_taken(handler, both))
    await _settle(handler)

    sentry.exception.assert_called_once()
    assert isinstance(sentry.exception.call_args.args[0], ValueError)
    assert sentry.exception.call_args.kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "stage": "periscope_writer",
    }
    assert _header(upsert.await_args_list[0])["snapshot_ts"] == _minute_ts(1)  # job 2 was written
    assert handler._writer is not None
    assert not handler._writer.done()  # the same writer, still taking jobs


async def test_a_dead_writer_is_replaced_by_the_next_job(handler, upsert):
    assert await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)) == 1
    dead = handler._writer
    assert dead is not None
    dead.cancel()
    await _finished(dead)
    assert dead.cancelled()

    assert await _feed(handler, _delivery(TS1, _TUESDAY_BOARD, 17)) == 1

    assert handler._writer is not dead
    assert [_header(c)["snapshot_ts"] for c in upsert.await_args_list] == [
        _minute_ts(0),
        _minute_ts(1),
    ]


async def test_writer_that_died_with_an_exception_is_reported(handler, sentry):
    async def _dies() -> None:
        raise RuntimeError("the loop broke")

    died = asyncio.ensure_future(_dies())
    await asyncio.wait({died})

    handler._on_writer_done(died)

    sentry.exception.assert_called_once()
    assert sentry.exception.call_args.args[0] is died.exception()
    assert sentry.exception.call_args.kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "stage": "periscope_writer_died",
    }

    sentry.exception.reset_mock()
    cancelled = asyncio.ensure_future(asyncio.sleep(3600))
    cancelled.cancel()
    await asyncio.wait({cancelled})

    handler._on_writer_done(cancelled)

    sentry.exception.assert_not_called()


async def test_finalize_says_queued_and_the_writer_says_written(
    handler, upsert, service_log_records
):
    early = _ms(_ct(2026, 12, 8, 7, 59))  # outside the Neon window

    await _feed(handler, _delivery(early, _TUESDAY_BOARD, 17))
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))

    outside, queued = _finalized_lines(service_log_records)
    assert (outside.written, queued.written) == ("outside", "queued")
    (line,) = _written_lines(service_log_records)  # only the in-window snapshot is written
    assert line.levelno == logging.INFO
    assert (line.ticker, line.snapshot_ts, line.outcome) == (
        "SPX",
        _SNAP.astimezone(UTC).isoformat(),
        "yes",
    )
    assert line.seconds >= 0
    assert line.waited_s >= 0


async def test_the_written_line_gives_the_seconds_in_the_queue(
    handler, upsert, service_log_records
):
    header = tuple(object() for _ in db.PERISCOPE_HEADER_COLUMNS)
    job = periscope._WriteJob("SPX", _SNAP, header, [], time.monotonic() - 5.0)

    await handler._write_job(job)

    (line,) = _written_lines(service_log_records)
    assert 5.0 <= line.waited_s < 60.0
    upsert.assert_awaited_once_with(header, [])


# ----------------------------------------------------------------------
# Drain and the writer
# ----------------------------------------------------------------------


async def test_drain_writes_queued_jobs_and_in_flight_snapshots_then_stops_the_writer(
    handler, clock, upsert
):
    entered, release = _hang_writes(upsert)
    drain: asyncio.Task | None = None
    try:
        await _flush_bounded(
            handler, _minutes(handler, clock, 0, 3)
        )  # job 1 in its write, 2 and 3 queued
        await asyncio.wait_for(entered.wait(), timeout=2.0)
        await _flush_bounded(
            handler, _taken(handler, _delivery(TS + 3 * 60_000, _TUESDAY_BOARD, 17)[:5])
        )
        handler._stopped.set()  # run() was never started in this test
        drain = asyncio.create_task(handler.drain())
        await _until(lambda: handler._writes.qsize() == 3, "the drain queued the in-flight one")
    finally:
        release.set()
    assert drain is not None
    await asyncio.wait_for(drain, timeout=5.0)

    headers = [_header(c) for c in upsert.await_args_list]
    assert [(h["snapshot_ts"], h["finalize_reason"]) for h in headers] == [
        (_minute_ts(0), "closed"),
        (_minute_ts(1), "closed"),
        (_minute_ts(2), "closed"),
        (_minute_ts(3), "drain"),
    ]
    assert state.handler(handler.name).write_count == 4
    assert handler._tickers["SPX"].inflight == {}
    assert handler._writes.qsize() == 0
    assert handler._writer is not None
    assert handler._writer.done()  # no writer is left running


async def test_jobs_from_the_drain_flush_run_as_single_attempts(handler, upsert):
    seen = _record_retry_policy(upsert)
    t = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, t[:5])  # in flight; the writer has not started
    for payload in t[5:]:  # the rest sit in the queue: the base drain's flush closes it
        handler.queue.put_nowait(payload)
    handler._stopped.set()

    await handler.drain()

    assert _header(upsert.await_args_list[0])["finalize_reason"] == "closed"
    assert seen == [(True, False, True)]


async def test_drain_restarts_a_dead_writer_before_waiting(handler, clock, upsert):
    await handler._flush(_minutes(handler, clock, 0, 2))  # two jobs queued, the writer not yet run
    writer = handler._writer
    assert writer is not None
    writer.cancel()
    await _finished(writer)
    assert writer.cancelled()
    assert handler._writes.qsize() == 2
    handler._stopped.set()

    await handler.drain(deadline_s=2.0)

    assert [_header(c)["snapshot_ts"] for c in upsert.await_args_list] == [
        _minute_ts(0),
        _minute_ts(1),
    ]
    assert handler._writer is not writer
    assert handler._writer is not None
    assert handler._writer.done()
    assert state.handler(handler.name).lost_rows == 0


async def test_drain_with_a_full_queue_and_a_hung_write_ends_at_the_deadline(
    handler, clock, upsert, service_log_records
):
    entered, release = _hang_writes(upsert)
    try:
        await _flush_bounded(handler, _minutes(handler, clock, 0, 1))
        await asyncio.wait_for(entered.wait(), timeout=2.0)  # job 1 is hung in its write
        await _flush_bounded(
            handler, _minutes(handler, clock, 1, 8)
        )  # the queue is full: 8 waiting
        assert handler._writes.qsize() == periscope.PERISCOPE_WRITE_QUEUE_SIZE
        writer = handler._writer
        assert writer is not None
        handler._stopped.set()

        flushed = await asyncio.wait_for(handler.drain(deadline_s=0.2), timeout=5.0)

        assert flushed == 0
        await _finished(writer)
        assert writer.cancelled()
    finally:
        release.set()
    (line,) = [
        r
        for r in service_log_records
        if r.getMessage() == "periscope writes abandoned at drain deadline"
    ]
    assert line.levelno == logging.WARNING
    assert line.jobs == 9  # 8 queued, and the one being written
    assert state.handler(handler.name).lost_rows == 9


async def test_a_drain_deadline_with_an_idle_writer_abandons_no_job(
    handler, upsert, service_log_records
):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))  # written: the writer is idle
    writer = handler._writer
    assert writer is not None and not writer.done()
    # ``_stopped`` is never set (run() was never started), so the base drain waits on it
    # until its deadline, with nothing queued and nothing being written.

    assert await handler.drain(deadline_s=0.1) == 0

    await _finished(writer)
    assert writer.cancelled()  # the writer is stopped all the same
    abandoned = [r for r in service_log_records if "abandoned" in r.getMessage()]
    assert abandoned == []
    assert state.handler(handler.name).lost_rows == 0


async def test_a_drain_deadline_counts_the_jobs_a_dead_writer_left_queued(
    handler, clock, upsert, service_log_records
):
    await handler._flush(_minutes(handler, clock, 0, 2))  # two jobs queued, the writer not yet run
    writer = handler._writer
    assert writer is not None
    writer.cancel()
    await _finished(writer)
    assert writer.cancelled()
    assert handler._writes.qsize() == 2
    # ``_stopped`` is never set (run() was never started), so the base drain waits on it until
    # the deadline, before ``_drain_inner`` reaches the point where it restarts the writer.

    assert await asyncio.wait_for(handler.drain(deadline_s=0.1), timeout=5.0) == 0

    upsert.assert_not_awaited()  # nothing was written: the writer was never started again
    (line,) = [
        r
        for r in service_log_records
        if r.getMessage() == "periscope writes abandoned at drain deadline"
    ]
    assert line.levelno == logging.WARNING
    assert line.jobs == 2
    assert state.handler(handler.name).lost_rows == 2


async def test_drain_inner_returns_with_the_writer_ended(handler, upsert):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))  # written: the writer is idle
    assert handler._writer is not None and not handler._writer.done()
    handler._stopped.set()  # the consumer is done, so the base drain does not wait

    await asyncio.wait_for(handler._drain_inner(), timeout=5.0)

    # Awaited, not only asked to stop: the cancel has been delivered when the drain returns.
    assert handler._writer is not None
    assert handler._writer.done()


async def test_drain_line_reports_jobs_queued_when_it_began(
    handler, clock, upsert, service_log_records
):
    entered, release = _hang_writes(upsert)
    drain: asyncio.Task | None = None
    try:
        await _flush_bounded(
            handler, _minutes(handler, clock, 0, 3)
        )  # job 1 in its write, 2 and 3 queued
        await asyncio.wait_for(entered.wait(), timeout=2.0)
        # One more snapshot closes in the base drain's flush: queued after the drain began.
        for payload in _delivery(TS + 3 * 60_000, _TUESDAY_BOARD, 17):
            handler.queue.put_nowait(payload)
        handler._stopped.set()
        drain = asyncio.create_task(handler.drain())
        await _until(lambda: handler._writes.qsize() == 3, "the base flush queued its job")
    finally:
        release.set()
    assert drain is not None
    await asyncio.wait_for(drain, timeout=5.0)

    (line,) = [r for r in service_log_records if r.getMessage() == "periscope drain"]
    assert (line.queued_jobs, line.inflight_snapshots) == (2, 0)


# ----------------------------------------------------------------------
# Alerts and self-heal
# ----------------------------------------------------------------------


def _lossy(ts_ms: int) -> list[dict]:
    """A snapshot that closes with one frame missing: incomplete, closed."""
    payloads = _delivery(ts_ms, _TUESDAY_BOARD, 17)
    return payloads[:4] + payloads[5:]


async def test_incomplete_alert_rate_limited(handler, clock, sentry):
    await _feed(handler, _lossy(TS))
    clock.advance(60)
    await _feed(handler, _lossy(TS1))

    (alert,) = _alerts(sentry, "periscope_incomplete")
    assert alert.kwargs["level"] == "error"
    assert alert.kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "alert": "periscope_incomplete",
    }

    clock.advance(900)  # past the 900 s window since the first alert
    await _feed(handler, _lossy(TS2))
    assert len(_alerts(sentry, "periscope_incomplete")) == 2


async def test_incomplete_alert_skips_drain_and_ungated_snapshots(handler, sentry):
    early = _ms(_ct(2026, 12, 8, 7, 0))
    await _feed(handler, _lossy(early))  # incomplete but outside the Neon window
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    handler._stopped.set()
    await handler.drain()  # incomplete, gated, but reason drain

    assert _alerts(sentry, "periscope_incomplete") == []


async def test_complete_snapshot_raises_no_alert(handler, sentry):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))

    sentry.message.assert_not_called()


async def test_gated_snapshot_with_no_rows_raises_one_incomplete_alert(handler, upsert, sentry):
    """total_rows 0 and no rows is complete by definition, yet it stores nothing."""
    await _feed(handler, _delivery(TS, [], 1, total=0))

    upsert.assert_awaited_once()  # the header is still written
    header = _header(upsert.await_args_list[0])
    assert (header["complete"], header["stored_rows"]) == (True, 0)
    (alert,) = _alerts(sentry, "periscope_incomplete")
    assert alert.kwargs["level"] == "error"
    assert alert.kwargs["context"] == {
        "ticker": "SPX",
        "snapshot_ts": _SNAP.astimezone(UTC).isoformat(),
        "reason": "closed",
        "complete": True,
        "total_rows": 0,
        "received_rows": 0,
        "invalid_rows": 0,
        "repeated_rows": 0,
        "frames": 1,
        "frame_problems": 0,
        "stored_rows": 0,
        "nonzero_rows": 0,
    }


async def test_gated_snapshot_whose_front_two_expiries_are_all_zero_raises_one_alert(
    handler, upsert, sentry
):
    rows = [
        _row("2026-12-08", "5000", 0, 0, 0),
        _row("2026-12-09", "5000", 0, 0, 0),
        _row("2026-12-10", "5000", 2, 2, 2),  # non-zero, but past the front two
    ]

    await _feed(handler, _delivery(TS, rows, 1))

    header = _header(upsert.await_args_list[0])
    assert (header["complete"], header["nonzero_rows"], header["stored_rows"]) == (True, 1, 0)
    (alert,) = _alerts(sentry, "periscope_incomplete")
    assert alert.kwargs["context"]["complete"] is True
    assert (alert.kwargs["context"]["stored_rows"], alert.kwargs["context"]["nonzero_rows"]) == (
        0,
        1,
    )


async def test_a_drained_empty_snapshot_raises_no_alert(handler, upsert, sentry):
    await _feed(handler, [_payload(TS, [], 0, True)])  # in flight, empty, never closed
    handler._stopped.set()

    await handler.drain()

    assert _header(upsert.await_args_list[0])["finalize_reason"] == "drain"
    assert _alerts(sentry, "periscope_incomplete") == []


async def test_an_empty_snapshot_outside_the_window_raises_no_alert(handler, upsert, sentry):
    await _feed(handler, _delivery(_ms(_ct(2026, 12, 8, 7, 0)), [], 1, total=0))

    upsert.assert_not_awaited()
    assert _alerts(sentry, "periscope_incomplete") == []


async def test_empty_and_incomplete_alerts_share_one_rate_limit(handler, clock, sentry):
    await _feed(handler, _delivery(TS, [], 1, total=0))
    clock.advance(60)
    await _feed(handler, _lossy(TS1))  # incomplete, inside the 900 s window of the empty one

    assert len(_alerts(sentry, "periscope_incomplete")) == 1


def _stale_cases():
    # (label, day, built at, ticked at, fires)
    return [
        ("five minutes in", (2026, 12, 8), (7, 30), (7, 35), True),
        ("one second short of five", (2026, 12, 8), (7, 30), (7, 34, 59), False),
        ("06:59 is before the hours", (2026, 12, 8), (6, 50), (6, 59), False),
        ("07:00 is the first minute", (2026, 12, 8), (6, 50), (7, 0), True),
        ("15:20 is the last minute", (2026, 12, 8), (15, 10), (15, 20), True),
        ("15:21 is past it", (2026, 12, 8), (15, 10), (15, 21), False),
        ("cdt 07:35", (2026, 6, 9), (7, 30), (7, 35), True),
        ("cdt 06:59", (2026, 6, 9), (6, 50), (6, 59), False),
        ("saturday", (2026, 12, 12), (9, 50), (10, 0), False),
        ("holiday", (2026, 12, 25), (9, 50), (10, 0), False),
        ("early close 12:20", (2026, 12, 24), (12, 10), (12, 20), True),
        ("early close 12:21", (2026, 12, 24), (12, 10), (12, 21), False),
    ]


@pytest.mark.parametrize(
    ("label", "day", "built", "ticked", "fires"),
    _stale_cases(),
    ids=[c[0] for c in _stale_cases()],
)
async def test_stale_alert_hours(label, day, built, ticked, fires, clock, upsert, sentry):
    clock.now = _ct(*day, *built)
    h = PeriscopeHandler()
    clock.now = _ct(*day, *ticked)

    await h._on_tick()

    assert len(_alerts(sentry, "periscope_stale")) == (1 if fires else 0), label


async def test_stale_alert_hours_baseline_and_repeat(clock, upsert, sentry):
    clock.now = _ct(2026, 12, 8, 7, 30)
    h = PeriscopeHandler()

    await h._on_tick()  # built just now: the baseline is construction, not zero
    assert _alerts(sentry, "periscope_stale") == []

    clock.now = _ct(2026, 12, 8, 7, 35)
    await h._on_tick()
    (alert,) = _alerts(sentry, "periscope_stale")
    assert alert.args == ("uw-stream periscope stale",)
    assert alert.kwargs["level"] == "error"
    assert alert.kwargs["tags"] == {
        "component": "handler",
        "channel": h.name,
        "alert": "periscope_stale",
    }

    clock.now = _ct(2026, 12, 8, 8, 4, 59)  # 29 min 59 s later: still inside the repeat window
    await h._on_tick()
    assert len(_alerts(sentry, "periscope_stale")) == 1

    clock.now = _ct(2026, 12, 8, 8, 5)  # 30 min
    await h._on_tick()
    assert len(_alerts(sentry, "periscope_stale")) == 2


async def test_closed_snapshot_resets_the_stale_baseline(clock, upsert, sentry):
    clock.now = _ct(2026, 12, 8, 8, 0)
    h = PeriscopeHandler()
    clock.now = _ct(2026, 12, 8, 8, 4)
    minute_0803 = _ms(_ct(2026, 12, 8, 8, 3))
    await _feed(h, _delivery(minute_0803, _TUESDAY_BOARD, 17))  # a snapshot closes at 08:04

    clock.now = _ct(2026, 12, 8, 8, 8, 59)  # 4 min 59 s after it, 9 after construction
    await h._on_tick()
    assert _alerts(sentry, "periscope_stale") == []

    clock.now = _ct(2026, 12, 8, 8, 9)
    await h._on_tick()
    assert len(_alerts(sentry, "periscope_stale")) == 1


async def test_flowing_but_incomplete_feed_is_not_stale(handler, clock, sentry):
    for minute in range(8):
        clock.advance(60)
        await _feed(handler, _lossy(TS + minute * 60_000))
        await handler._on_tick()

    assert _alerts(sentry, "periscope_stale") == []
    assert len(_alerts(sentry, "periscope_incomplete")) == 1  # one per 900 s window


async def test_self_heal_reconnects_once_per_cooldown(clock, upsert, sentry, service_log_records):
    clock.now = _ct(2026, 12, 12, 3, 0)  # a Saturday, 03:00 CT: around the clock
    h = PeriscopeHandler()
    h.reconnect = MagicMock(return_value=True)
    built = clock.now

    clock.now = built + timedelta(minutes=4, seconds=59)
    await h._on_tick()
    h.reconnect.assert_not_called()

    clock.now = built + timedelta(minutes=5)
    await h._on_tick()
    h.reconnect.assert_called_once_with("periscope_silent")
    (line,) = [r for r in service_log_records if r.getMessage() == "periscope silent: reconnect"]
    assert line.reconnected is True

    clock.now = built + timedelta(minutes=5, seconds=899)
    await h._on_tick()
    assert h.reconnect.call_count == 1  # the cooldown, though 5 silent minutes have passed

    clock.now = built + timedelta(minutes=5, seconds=900)
    await h._on_tick()
    assert h.reconnect.call_count == 2
    assert _alerts(sentry, "periscope_stale") == []  # Saturday: no alert, still a heal


async def test_self_heal_logs_a_false_return(clock, upsert, sentry, service_log_records):
    h = PeriscopeHandler()
    h.reconnect = MagicMock(return_value=False)  # no live socket to drop

    clock.advance(300)
    await h._on_tick()

    (line,) = [r for r in service_log_records if r.getMessage() == "periscope silent: reconnect"]
    assert line.reconnected is False


async def test_self_heal_unbound_logs_once_and_does_not_call(
    clock, upsert, sentry, service_log_records
):
    h = PeriscopeHandler()
    assert h.reconnect is None

    for _ in range(3):
        clock.advance(600)
        await h._on_tick()  # nothing raises

    lines = [
        r for r in service_log_records if r.getMessage() == "periscope silent: no reconnect bound"
    ]
    assert len(lines) == 1


async def test_closed_snapshot_resets_the_self_heal_baseline(clock, upsert, sentry):
    h = PeriscopeHandler()
    h.reconnect = MagicMock(return_value=True)

    clock.advance(4 * 60)
    await _feed(h, _delivery(TS, _TUESDAY_BOARD, 17))  # closes 4 min after construction
    clock.advance(4 * 60)  # 8 min since construction, 4 since the close
    await h._on_tick()
    h.reconnect.assert_not_called()

    clock.advance(60)  # 5 min since the close
    await h._on_tick()
    h.reconnect.assert_called_once_with("periscope_silent")


async def test_reconnect_raising_is_not_retried_every_tick(clock, upsert, sentry):
    h = PeriscopeHandler()
    h.reconnect = MagicMock(side_effect=RuntimeError("abort failed"))

    clock.advance(300)
    with pytest.raises(RuntimeError, match="abort failed"):
        await h._on_tick()  # _safe_tick reports it in production
    clock.advance(2)
    await h._on_tick()  # the baseline and cooldown were taken first

    assert h.reconnect.call_count == 1


# ----------------------------------------------------------------------
# Frames before the queue and out of _transform
# ----------------------------------------------------------------------


async def test_non_spx_ticker_filtered_before_queue(handler, monkeypatch):
    log = MagicMock()
    monkeypatch.setattr(periscope, "rate_limited_log", log)

    await handler.enqueue({**_payload(TS, [], 0, False), "ticker": "$SPX"})

    assert state.handler(handler.name).filtered == 1
    assert handler.queue.qsize() == 0
    log.warning.assert_called_once()
    assert log.warning.call_args.kwargs["extra"]["ticker"] == "$SPX"


@pytest.mark.parametrize(
    "payload",
    [
        _payload(TS, [], 0, False),
        {"error": "periscope is not available on your plan"},
        {"rows": []},
        {"ticker": 5, "rows": []},
        {"ticker": None, "rows": []},
    ],
    ids=["spx", "error", "no-ticker", "numeric-ticker", "null-ticker"],
)
async def test_everything_but_a_foreign_ticker_string_is_queued(handler, payload):
    await handler.enqueue(payload)

    assert handler.queue.qsize() == 1
    assert state.handler(handler.name).filtered == 0


async def test_transform_returns_the_frame_tuple(handler, clock):
    rows = [_row("2026-12-08", "5200")]

    frame = handler._transform(_payload(TS, rows, 36, True))

    # The last element is the frame's orjson line for the archive: None with none bound.
    assert frame == ("SPX", TS, 36, True, rows, _T0, None)


async def test_transform_keeps_the_payload_as_an_orjson_line_when_an_archive_is_bound(
    handler, archive, clock
):
    payload = _payload(TS, [_row("2026-12-08", "5200")], 36, True)

    frame = handler._transform(payload)

    assert frame == ("SPX", TS, 36, True, payload["rows"], _T0, orjson.dumps(payload))


@pytest.mark.parametrize(
    "mutation",
    [
        {"ticker": "VIX"},
        {"ticker": None},
        {"ticker": 7},
        {"timestamp": None},
        {"timestamp": "yesterday"},
        {"timestamp": 1_726_670_396},  # epoch SECONDS read as ms: 1970
        {"timestamp": True},
        {"total_rows": "36"},
        {"total_rows": True},
        {"total_rows": 36.5},
        {"total_rows": -1},
        {"total_rows": 2**31},
        {"total_rows": None},
        {"has_more": "false"},
        {"has_more": None},
        {"has_more": 0},
        {"rows": None},
        {"rows": {"strike": "5200"}},
    ],
    ids=lambda m: str(m),
)
async def test_transform_rejects_a_bad_frame_with_a_log_line(handler, monkeypatch, mutation):
    log = MagicMock()
    monkeypatch.setattr(periscope, "rate_limited_log", log)
    payload = {**_payload(TS, [_row("2026-12-08", "5200")], 1, False), **mutation}

    assert handler._transform(payload) is None

    log.warning.assert_called_once()


async def test_transform_accepts_a_zero_total_and_an_empty_rows_list(handler):
    assert handler._transform(_payload(TS, [], 0, False)) is not None


async def test_error_payload_reported_once_per_process(handler, upsert, sentry):
    task = asyncio.create_task(handler.run())
    try:
        await handler.enqueue({"error": "periscope is not available on your plan"})
        await handler.enqueue({"error": "still refused"})
        await asyncio.wait_for(handler.queue.join(), timeout=5.0)
    finally:
        await _cancel(task)

    sentry.message.assert_called_once()
    assert sentry.message.call_args.kwargs["level"] == "error"
    assert sentry.message.call_args.kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "stage": "error_frame",
    }
    assert state.handler(handler.name).filtered == 0
    upsert.assert_not_awaited()


async def test_implausible_timestamp_rejected(handler, clock, upsert, monkeypatch):
    log = MagicMock()
    monkeypatch.setattr(periscope, "rate_limited_log", log)
    two_days_ahead = _ms(clock.now + timedelta(days=2))

    assert (
        handler._transform(_payload(two_days_ahead, [_row("2026-12-08", "5200")], 1, False)) is None
    )
    log.warning.assert_called_once()

    # The next real snapshot is still assembled and written: the far key was never seen.
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))
    upsert.assert_awaited_once()
    assert _header(upsert.await_args_list[0])["complete"] is True


# ----------------------------------------------------------------------
# bad_stamps: a frame rejected for its timestamp
# ----------------------------------------------------------------------


def _bad_stamps(handler: PeriscopeHandler) -> int:
    return state.handler(handler.name).bad_stamps


@pytest.mark.parametrize(
    "stamp",
    [None, "yesterday", 1_726_670_396, True, "2026-12-08T08:30:00", float("inf"), -1],
    ids=repr,
)
async def test_a_frame_with_an_unusable_timestamp_adds_one_bad_stamp(handler, clock, stamp):
    handler._add_row({**_payload(TS, [_row("2026-12-08", "5200")], 1, False), "timestamp": stamp})

    assert handler._batch == []
    assert _bad_stamps(handler) == 1


async def test_a_frame_with_no_timestamp_adds_one_bad_stamp(handler, clock):
    payload = _payload(TS, [_row("2026-12-08", "5200")], 1, False)
    del payload["timestamp"]

    handler._add_row(payload)

    assert _bad_stamps(handler) == 1


async def test_a_timestamp_past_the_clock_skew_adds_one_bad_stamp(handler, clock):
    two_days_ahead = _ms(clock.now + timedelta(days=2))

    handler._add_row(_payload(two_days_ahead, [_row("2026-12-08", "5200")], 1, False))

    assert _bad_stamps(handler) == 1


async def test_one_bad_snapshot_counts_once_per_frame(handler, clock):
    """Every frame of a snapshot shares one timestamp, so a snapshot of 17 frames counts 17."""
    two_days_ahead = _ms(clock.now + timedelta(days=2))
    for payload in _delivery(two_days_ahead, _TUESDAY_BOARD, 17):
        handler._add_row(payload)

    assert handler._batch == []
    assert _bad_stamps(handler) == 17


async def test_a_good_frame_adds_no_bad_stamp(handler, clock):
    handler._add_row(_payload(TS, [_row("2026-12-08", "5200")], 1, False))

    assert len(handler._batch) == 1
    assert _bad_stamps(handler) == 0


@pytest.mark.parametrize(
    "mutation",
    [
        {"ticker": "VIX"},
        {"ticker": None},
        {"total_rows": "36"},
        {"total_rows": -1},
        {"has_more": "false"},
        {"rows": None},
    ],
    ids=lambda m: str(m),
)
async def test_a_frame_rejected_for_another_field_adds_no_bad_stamp(handler, clock, mutation):
    handler._add_row({**_payload(TS, [_row("2026-12-08", "5200")], 1, False), **mutation})

    assert handler._batch == []
    assert _bad_stamps(handler) == 0


async def test_an_error_frame_and_a_foreign_ticker_add_no_bad_stamp(handler, clock, sentry):
    handler._add_row({"error": "periscope is not available on your plan"})
    await handler.enqueue({**_payload(TS, [], 0, False), "ticker": "$SPX"})

    assert _bad_stamps(handler) == 0
    assert state.handler(handler.name).filtered == 1


# ----------------------------------------------------------------------
# One snapshot in flight
# ----------------------------------------------------------------------


def _sequences() -> dict[str, list[dict]]:
    t = _delivery(TS, _TUESDAY_BOARD, 17)
    t1 = _delivery(TS1, _TUESDAY_BOARD, 17)
    t2 = _delivery(TS2, _TUESDAY_BOARD, 17)
    lossy = t[:4] + t[5:]
    return {
        "interleaved": t[:5] + t1[:3] + t[5:8] + t1[3:],
        "three keys": t[:3] + t1[:3] + t2[:3] + t[3:] + t1[3:] + t2[3:],
        "lossy then replays": lossy + t + t + lossy,
        "rejoin storm": t[:10] + t[:10] + t[:6] + t1[:4] + t[:10] + t1,
    }


@pytest.mark.parametrize("name", list(_sequences()))
async def test_at_most_one_snapshot_in_flight(handler, name):
    for payload in _sequences()[name]:
        await _feed(handler, [payload])
        assert len(handler._tickers["SPX"].inflight) <= 1


# ----------------------------------------------------------------------
# Failure modes (R4)
# ----------------------------------------------------------------------


async def test_flush_returns_zero_and_the_writer_counts_the_snapshots_written(handler, upsert):
    upsert.side_effect = [RuntimeError("neon down"), True]
    both = _delivery(TS, _TUESDAY_BOARD, 17) + _delivery(TS1, _TUESDAY_BOARD, 17)

    assert await handler._flush(_taken(handler, both)) == 0
    assert state.handler(handler.name).write_count == 0  # queued, not yet written
    await _settle(handler)

    assert state.handler(handler.name).write_count == 1


async def test_db_failure_while_cancelling_reraises(handler, upsert, sentry):
    in_write = asyncio.Event()

    async def _write_that_turns_a_cancel_into_an_error(header, expiry_rows):
        in_write.set()
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            raise RuntimeError("connection is closed") from None  # as asyncpg unwinds

    upsert.side_effect = _write_that_turns_a_cancel_into_an_error
    await _flush_bounded(handler, _taken(handler, _delivery(TS, _TUESDAY_BOARD, 17)))
    await asyncio.wait_for(in_write.wait(), timeout=5.0)
    writer = handler._writer
    assert writer is not None

    writer.cancel()
    await _finished(writer)
    with pytest.raises(RuntimeError, match="connection is closed"):
        writer.result()  # the cancel unwound as an error, and the writer ended with it

    # Neither the write nor the writer's done callback reports the cancel as a failure.
    sentry.exception.assert_not_called()
    assert state.handler(handler.name).lost_rows == 0


async def test_reaper_write_failure_is_reported_not_raised(handler, clock, upsert, sentry):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])
    upsert.side_effect = RuntimeError("neon down")
    clock.advance(181)

    await handler._on_tick()  # does not raise
    await _settle(handler)

    sentry.exception.assert_called_once()
    assert sentry.exception.call_args.kwargs["tags"]["stage"] == "periscope_write"
    metrics = state.handler(handler.name)
    assert (metrics.lost_rows, metrics.write_count) == (1, 0)


# ----------------------------------------------------------------------
# The R2 archive
# ----------------------------------------------------------------------


def _lines(payloads: list[dict]) -> tuple[bytes, ...]:
    return tuple(orjson.dumps(p) for p in payloads)


async def test_every_finalized_snapshot_is_archived_inside_and_outside_the_window(
    handler, archive, clock, upsert
):
    # 03:00 CT is outside the Neon window: nothing is written to Neon, the board is
    # archived all the same. The clock is UTC-aware, as ``datetime.now(UTC)`` is.
    clock.now = _ct(2026, 12, 8, 3, 1, 11).astimezone(UTC)
    early = _ms(_ct(2026, 12, 8, 3, 0))
    payloads = _delivery(early, _TUESDAY_BOARD, 17)
    frames = []
    for payload in payloads:
        frames.append(handler._transform(payload))
        clock.advance(0.01)
    last_received = frames[-1][5]

    assert await handler._flush(frames) == 0

    upsert.assert_not_awaited()
    (closed,) = archive.submitted
    assert (closed.ticker, closed.snapshot_ms) == ("SPX", early)
    assert closed.lines == _lines(payloads)
    assert closed.metadata == {
        "ticker": "SPX",
        "snapshot-ms": str(early),
        "total-rows": "36",
        "received-rows": "36",
        "invalid-rows": "0",
        "repeated-rows": "0",
        "frames": "17",
        "complete": "true",
        "finalize-reason": "closed",
        "received-at": last_received.isoformat(),
    }  # the ten keys; the archive adds ``writer-id``
    assert closed.metadata["received-at"].endswith("+00:00")
    assert all(v.isascii() for v in closed.metadata.values())

    # A stale snapshot inside the window: archived as incomplete, and still written to Neon.
    clock.now = _T0
    cut = _delivery(TS, _TUESDAY_BOARD, 17)[:5]
    await _feed(handler, cut)
    clock.advance(181)
    await handler._on_tick()
    await _settle(handler)

    stale = archive.submitted[1]
    assert stale.lines == _lines(cut)
    assert stale.metadata == {
        "ticker": "SPX",
        "snapshot-ms": str(TS),
        "total-rows": "36",
        "received-rows": "12",
        "invalid-rows": "0",
        "repeated-rows": "0",
        "frames": "5",
        "complete": "false",
        "finalize-reason": "stale",
        "received-at": _T0.isoformat(),
    }
    upsert.assert_awaited_once()
    assert _header(upsert.await_args_list[0])["finalize_reason"] == "stale"


async def test_reopened_snapshot_does_not_change_the_queued_version(handler, archive):
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    lossy = payloads[:4] + payloads[5:]  # frame 5 never arrived: closes incomplete
    await _feed(handler, lossy)
    (first,) = archive.submitted
    assert first.metadata["complete"] == "false"

    await _feed(handler, payloads)  # the rejoin replays the whole snapshot: re-opened and closed

    second = archive.submitted[1]
    # What was queued at the first finalize is untouched by the re-open (a tuple, copied
    # from the list that the re-open went on appending to) ...
    assert isinstance(first.lines, tuple)
    assert first.lines == _lines(lossy)
    # ... and the second version holds the first's lines followed by the replayed ones.
    assert second.lines == _lines(lossy) + _lines(payloads)
    assert (first.metadata["frames"], second.metadata["frames"]) == ("16", "33")
    assert (first.metadata["complete"], second.metadata["complete"]) == ("false", "true")
    assert (first.metadata["repeated-rows"], second.metadata["repeated-rows"]) == ("0", "34")


async def test_snapshot_reopened_after_a_stale_finalize_keeps_the_queued_version(
    handler, archive, clock
):
    # The reaper cuts a half-delivered snapshot short (stale); the rejoin's replay then
    # re-opens it (rule 3) and closes it. The first version was queued with 5 lines.
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, payloads[:5])
    clock.advance(181)
    await handler._on_tick()
    (first,) = archive.submitted
    assert first.metadata["finalize-reason"] == "stale"
    assert first.metadata["complete"] == "false"
    assert first.lines == _lines(payloads[:5])

    await _feed(handler, payloads)  # the replay of the whole snapshot

    assert len(archive.submitted) == 2
    second = archive.submitted[1]
    # What was queued at the stale finalize is untouched by the re-open ...
    assert isinstance(first.lines, tuple)
    assert len(first.lines) == 5
    assert first.lines == _lines(payloads[:5])
    # ... and the closing version holds the first's lines followed by the replayed ones.
    assert second.lines == first.lines + _lines(payloads)
    assert len(second.lines) == 5 + 17
    assert second.metadata["finalize-reason"] == "closed"
    assert second.metadata["complete"] == "true"
    assert (first.metadata["frames"], second.metadata["frames"]) == ("5", "22")


async def test_a_board_that_never_completes_keeps_only_its_newest_lines(
    handler, archive, monkeypatch
):
    # One row of every delivery is unusable, so the board never reaches its total_rows
    # and closes incomplete each time: every replay of a rejoin re-opens it (rule 3) and
    # appends a whole delivery to the same snapshot. ``rows`` is a dict and stays flat;
    # the lines are what would grow until an out-of-memory kill.
    limiter = MagicMock()
    monkeypatch.setattr(periscope, "rate_limited_log", limiter)
    cap = 256  # the ruling: about 15 deliveries of 17 frames
    unusable = _row("2026-12-08", "not-a-strike")

    def delivery(replay: int) -> list[dict]:
        # The charm differs per replay, so every line is its own and their order shows.
        rows = [{**row, "charm": row["charm"] + replay} for row in _TUESDAY_BOARD]
        return _delivery(TS, [*rows, unusable], 17)

    deliveries = [delivery(replay) for replay in range(20)]
    every_line = [line for payloads in deliveries for line in _lines(payloads)]
    assert len(every_line) == 20 * 17 > cap

    for payloads in deliveries:
        await _feed(handler, payloads)

    assert len(archive.submitted) == 20  # one version per replay, each closed incomplete
    for replay, submitted in enumerate(archive.submitted, start=1):
        assert isinstance(submitted.lines, tuple)
        assert len(submitted.lines) <= cap
        assert submitted.metadata["complete"] == "false"
        # The newest lines seen so far, in arrival order: what was queued at that finalize.
        assert submitted.lines == tuple(every_line[: 17 * replay][-cap:])
    last = archive.submitted[-1]
    assert len(last.lines) == cap
    assert last.lines[-17:] == _lines(deliveries[-1])  # the final replay, whole
    # The frames counter still counts every frame: it is how a short object shows it lost some.
    assert last.metadata["frames"] == str(20 * 17)

    # One warning for each append that pushed a line out, none while the cap had room, and
    # only ticker and snapshot time with it.
    assert len(limiter.warning.call_args_list) == len(every_line) - cap
    for call in limiter.warning.call_args_list:
        assert call.kwargs["scope"] == "periscope"
        assert call.kwargs["kind"] == "archive_lines_capped"
        assert call.kwargs["extra"] == {
            "ticker": "SPX",
            "snapshot_ts": _SNAP.astimezone(UTC).isoformat(),
        }

    # The kept snapshot's lines are what the gauge counts, and they are bounded too.
    kept = handler._tickers["SPX"].recent[TS].kept
    assert kept is not None
    assert len(kept.lines) == cap
    expected_bytes = sum(len(line) for line in last.lines)
    assert memory_stats.read_gauges()["periscope.inflight_frame_bytes"] == expected_bytes


async def test_a_snapshot_under_the_line_cap_warns_of_nothing(handler, archive, monkeypatch):
    limiter = MagicMock()
    monkeypatch.setattr(periscope, "rate_limited_log", limiter)
    payloads = _delivery(TS, _TUESDAY_BOARD, 17)

    await _feed(handler, payloads)

    (submitted,) = archive.submitted
    assert submitted.lines == _lines(payloads)
    limiter.warning.assert_not_called()


async def test_dropped_frames_are_not_archived(handler, archive):
    t = _delivery(TS, _TUESDAY_BOARD, 17)
    t1 = _delivery(TS1, _TUESDAY_BOARD, 17)

    # Late frames of TS arrive between those of TS+1, which superseded it (rule 4).
    await _feed(handler, t[:5] + t1[:3] + t[5:8] + t1[3:])

    superseded, newest = archive.submitted
    assert superseded.metadata["finalize-reason"] == "superseded"
    assert superseded.lines == _lines(t[:5])  # none of t[5:8]
    assert newest.metadata["finalize-reason"] == "closed"
    assert newest.lines == _lines(t1)
    assert state.handler(handler.name).dupes_dropped == 3

    # A replay of a complete snapshot is dropped whole: nothing more is archived.
    await _feed(handler, t1)
    assert len(archive.submitted) == 2
    assert state.handler(handler.name).dupes_dropped == 3 + 17


async def test_drain_archives_what_is_in_flight(handler, archive):
    t = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, t[:5])  # in flight when the SIGTERM comes
    for payload in t[5:8]:  # three more frames still in the queue
        handler.queue.put_nowait(payload)
    handler._stopped.set()  # run() was never started in this test

    await handler.drain()

    (drained,) = archive.submitted
    assert drained.metadata["finalize-reason"] == "drain"
    assert drained.metadata["complete"] == "false"
    assert drained.metadata["frames"] == "8"
    assert drained.lines == _lines(t[:8])  # the queued frames went through _transform too


async def test_archive_error_never_blocks_the_neon_write(
    handler, archive, upsert, sentry, service_log_records
):
    archive.error = RuntimeError("archive exploded")

    assert await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)) == 1

    upsert.assert_awaited_once()
    sentry.exception.assert_called_once()
    assert sentry.exception.call_args.args[0] is archive.error
    assert sentry.exception.call_args.kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "stage": "periscope_archive",
    }
    (line,) = _finalized_lines(service_log_records)
    assert (line.archive_key, line.written) == (None, "queued")
    assert state.handler(handler.name).lost_rows == 0  # an archive failure loses no Neon row

    # The next snapshot is archived as usual.
    archive.error = None
    await _feed(handler, _delivery(TS1, _TUESDAY_BOARD, 17))
    assert [s.snapshot_ms for s in archive.submitted] == [TS1]


async def test_a_refused_snapshot_has_a_null_key_and_blocks_nothing(
    handler, upsert, sentry, service_log_records
):
    refusing = MagicMock()
    refusing.submit.return_value = None  # a stopped or dead archive, or an unusable snapshot
    handler.archive = refusing

    assert await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)) == 1

    refusing.submit.assert_called_once()
    upsert.assert_awaited_once()
    sentry.exception.assert_not_called()
    (line,) = _finalized_lines(service_log_records)
    assert line.archive_key is None


async def test_no_archive_bound_holds_no_frame_bytes(handler, upsert, sentry, service_log_records):
    assert handler.archive is None
    assert handler._transform(_payload(TS, [_row("2026-12-08", "5200")], 36, True))[6] is None

    t = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, t[:5])
    assert len(handler._tickers["SPX"].inflight[TS].lines) == 0
    assert memory_stats.read_gauges()["periscope.inflight_frame_bytes"] == 0

    # Finalizing works as in phase 1: written to Neon, no key, nothing reported.
    assert await _feed(handler, t[5:]) == 1
    upsert.assert_awaited_once()
    (line,) = _finalized_lines(service_log_records)
    assert (line.written, line.archive_key) == ("queued", None)
    sentry.exception.assert_not_called()
    sentry.message.assert_not_called()


async def test_finalized_line_names_the_archive_key(handler, archive, service_log_records):
    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))
    await _feed(handler, _delivery(TS1, _TUESDAY_BOARD, 17))

    first, second = _finalized_lines(service_log_records)
    assert (first.archive_key, second.archive_key) == ("key-0", "key-1")


async def test_submit_comes_before_the_neon_write(handler, archive, upsert):
    seen: list[int] = []

    async def _write(header, expiry_rows):
        seen.append(len(archive.submitted))  # snapshots handed to the archive by now
        return True

    upsert.side_effect = _write

    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17))

    assert seen == [1]


async def test_a_cancelled_neon_write_still_leaves_the_snapshot_archived(handler, archive, upsert):
    # The hand-off to the archive is in ``_finalize``, before the write job is queued, so a
    # write cancelled on the writer task (the drain deadline) cannot skip it.
    in_write = asyncio.Event()

    async def _write_that_turns_a_cancel_into_an_error(header, expiry_rows):
        in_write.set()
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            raise RuntimeError("connection is closed") from None  # as asyncpg unwinds

    upsert.side_effect = _write_that_turns_a_cancel_into_an_error
    await _flush_bounded(handler, _taken(handler, _delivery(TS, _TUESDAY_BOARD, 17)))
    await asyncio.wait_for(in_write.wait(), timeout=5.0)
    writer = handler._writer
    assert writer is not None

    writer.cancel()
    await _finished(writer)
    with pytest.raises(RuntimeError, match="connection is closed"):
        writer.result()

    assert len(archive.submitted) == 1


# ----------------------------------------------------------------------
# Wiring
# ----------------------------------------------------------------------


async def test_inflight_rows_gauge_registered(handler):
    # No archive is bound, so no frame lines are kept and the byte gauge reads 0 throughout.
    assert memory_stats.read_gauges() == {
        "periscope.inflight_rows": 0,
        "periscope.inflight_frame_bytes": 0,
    }

    await _feed(handler, _delivery(TS, _TUESDAY_BOARD, 17)[:5])

    assert memory_stats.read_gauges() == {
        "periscope.inflight_rows": 12,
        "periscope.inflight_frame_bytes": 0,
    }

    # A newer key supersedes it, and that one closes incomplete (its 5th frame, two
    # rows, never arrived): nothing is in flight, yet its 34 rows are still held as
    # the newest key's kept snapshot, and the gauge counts them.
    await _feed(handler, _lossy(TS1))
    assert handler._tickers["SPX"].inflight == {}
    assert handler._tickers["SPX"].recent[TS1].kept is not None
    assert memory_stats.read_gauges() == {
        "periscope.inflight_rows": 34,
        "periscope.inflight_frame_bytes": 0,
    }

    # A replay re-opens it: its rows move from kept to in flight, never counted twice.
    await _feed(handler, _delivery(TS1, _TUESDAY_BOARD, 17)[:1])
    assert handler._tickers["SPX"].recent.get(TS1) is None
    assert memory_stats.read_gauges() == {
        "periscope.inflight_rows": 34,
        "periscope.inflight_frame_bytes": 0,
    }


async def test_inflight_frame_bytes_gauge_counts_in_flight_and_kept_lines(handler, archive):
    def held(payloads: list[dict]) -> int:
        return sum(len(orjson.dumps(p)) for p in payloads)

    def gauge() -> int:
        return memory_stats.read_gauges()["periscope.inflight_frame_bytes"]

    assert gauge() == 0
    t = _delivery(TS, _TUESDAY_BOARD, 17)
    await _feed(handler, t[:5])
    assert gauge() == held(t[:5])  # lines in flight

    # TS1 supersedes it (its lines go to the archive and are released here) and closes
    # incomplete: its 16 lines are the newest key's kept snapshot, and still counted.
    lossy = _lossy(TS1)
    await _feed(handler, lossy)
    assert handler._tickers["SPX"].inflight == {}
    assert gauge() == held(lossy)

    # A replay re-opens it: its lines move from kept to in flight, never counted twice.
    replay = _delivery(TS1, _TUESDAY_BOARD, 17)[:1]
    await _feed(handler, replay)
    assert gauge() == held([*lossy, *replay])

    # Closed complete, nothing is kept for a replay and nothing is held.
    await _feed(handler, _delivery(TS1, _TUESDAY_BOARD, 17)[1:])
    assert handler._tickers["SPX"].recent[TS1].complete is True
    assert gauge() == 0


def test_registry_resolves_periscope_spx():
    assert is_known_channel_token("periscope:SPX")
    assert not is_known_channel_token("periscope:")
    assert handler_class_for_channel("periscope:SPX") is PeriscopeHandler


def test_handler_queue_is_a_memory_bound(handler):
    assert handler.queue.maxsize == periscope.PERISCOPE_QUEUE_SIZE == 64
    assert handler.flush_concurrency == 1


def test_write_queue_is_a_bound_of_8_jobs_and_starts_with_no_writer(handler):
    assert handler._writes.maxsize == periscope.PERISCOPE_WRITE_QUEUE_SIZE == 8
    assert handler._writer is None  # the first job starts it
    assert handler._writes_final is False


def test_constants_match_the_spec_table():
    assert set(periscope.PERISCOPE_TICKERS) == {"SPX"}
    assert periscope.FRONT_EXPIRY_RANKS == 2
    assert periscope.INFLIGHT_STALE_S == 180
    assert periscope.RECENT_FINALIZED_PER_TICKER == 4
    assert periscope.MAX_ARCHIVE_LINES == 256
    assert periscope.STALE_ALERT_MIN == 5
    assert periscope.RECONNECT_COOLDOWN_S == 900
    assert periscope.STALE_ALERT_REPEAT_S == 1800
    assert periscope.INCOMPLETE_ALERT_WINDOW_S == 900
