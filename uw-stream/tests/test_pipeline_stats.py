"""Per-minute pipeline line, event-loop lag and DB pool use (pipeline diagnostics, Task 3).

On 2026-11-13 trades landed 24 to 44 s late at every :x0 and :x5 minute. A slow
Neon write, an exhausted pool and a blocked event loop all look the same from
the outside. ``run_pipeline_stats`` writes one log line a minute that tells them
apart: per-handler flush timing, the receive and handler queue high-waters, the
longest the loop stalled, and how much of the pool was in use.

Two loops share one ``_Sampled`` accumulator. The sampler wakes every
``SAMPLE_INTERVAL_S`` and records loop lag and pool use. The reporter sleeps to
each UTC minute boundary and logs. Each test replaces the clock, the sleep or
the pool at the module boundary (``monkeypatch.setattr(pipeline_stats, ...)``,
``patch("db.get_pool")``), the way test_drop_reporter.py and test_flush_stats.py
do, and ends the loop with a CancelledError from the scripted sleep.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import patch

import pytest

import memory_stats
import pipeline_stats
import socket_stats
from logger_setup import RateLimitedLogger
from pipeline_stats import (
    LOOP_LAG_FLAG_S,
    SAMPLE_INTERVAL_S,
    _next_minute,
    _Reported,
    _run_reporter,
    _run_sampler,
    _Sampled,
    run_pipeline_stats,
)
from state import State

_MESSAGE = "uw-stream pipeline minute"
_SAMPLE_FAILED = "pipeline stats sample failed"
_REPORT_FAILED = "pipeline stats report failed"

# What the memory readers return in every test (see ``_isolated_memory``), and
# the ``memory`` object a line then carries: bytes over 1,048,576, one decimal.
_RSS_BYTES = 123_456_789
_CGROUP_BYTES = 300_000_000
_MEMORY: dict = {"rss_mb": 117.7, "cgroup_mb": 286.1, "gauges": {}}


@pytest.fixture
def fresh(monkeypatch) -> State:
    """A fresh State in place of the module singleton, so no test shares counters."""
    s = State()
    monkeypatch.setattr(pipeline_stats, "state", s)
    return s


@pytest.fixture(autouse=True)
def _isolated_sockets(monkeypatch):
    """An empty socket registry and no twins, so no test sees another suite's shards.

    ``socket_stats`` keeps both as module-level dicts that the connector tests
    and ``main`` fill. Replacing them here keeps the line's ``sockets`` section
    to what each test registers.
    """
    monkeypatch.setattr(socket_stats, "_registry", {})
    monkeypatch.setattr(socket_stats, "_twins", {})


@pytest.fixture(autouse=True)
def _isolated_memory(monkeypatch):
    """Fixed memory readings, so no test depends on the host.

    ``memory_stats``'s readers open ``/proc`` and the cgroup, which answer
    differently on Linux and on Windows. Replacing them (at the module
    ``pipeline_stats`` reads them from) pins the line's ``memory`` object. The
    readers' own behaviour is in test_memory_stats.py. The gauge registry starts
    empty in every test by conftest's autouse fixture.
    """
    monkeypatch.setattr(memory_stats, "read_rss_bytes", lambda: _RSS_BYTES)
    monkeypatch.setattr(memory_stats, "read_cgroup_bytes", lambda: _CGROUP_BYTES)


@pytest.fixture
def lines(monkeypatch) -> list[tuple[str, dict]]:
    """Every ``log.info`` the module makes, as (message, extra).

    The project logger sets ``propagate=False``, so ``caplog`` never sees it.
    """
    out: list[tuple[str, dict]] = []
    monkeypatch.setattr(
        pipeline_stats.log, "info", lambda msg, *_a, **kw: out.append((msg, kw["extra"]))
    )
    return out


@pytest.fixture
def errors(monkeypatch) -> list[tuple[str, dict]]:
    """Every error the module logs through ``rate_limited_log``, as (message, extra).

    A fresh limiter per test: the module-level one keeps its windows for the
    whole process, so an error logged by an earlier test would silence the first
    error of this one.
    """
    out: list[tuple[str, dict]] = []
    monkeypatch.setattr(pipeline_stats, "rate_limited_log", RateLimitedLogger())
    monkeypatch.setattr(
        pipeline_stats.log, "error", lambda msg, *_a, **kw: out.append((msg, kw["extra"]))
    )
    return out


class _FakePool:
    """The two asyncpg.Pool methods the sampler reads."""

    def __init__(self, size: int = 0, idle: int = 0) -> None:
        self.size = size
        self.idle = idle

    def get_size(self) -> int:
        return self.size

    def get_idle_size(self) -> int:
        return self.idle


def _script_sleep(monkeypatch, steps: list[Callable[[], None]]) -> list[float]:
    """Replace asyncio.sleep: call N runs ``steps[N]``; the call after the last raises
    CancelledError, which ends the loop. Returns the requested durations.
    """
    sleeps: list[float] = []

    async def _sleep(seconds: float) -> None:
        sleeps.append(seconds)
        i = len(sleeps) - 1
        if i >= len(steps):
            raise asyncio.CancelledError()
        steps[i]()

    monkeypatch.setattr(pipeline_stats.asyncio, "sleep", _sleep)
    return sleeps


def _script_monotonic(monkeypatch, *ticks: float) -> None:
    """Make pipeline_stats read these monotonic values, one per call.

    Replaces only this module's ``time`` name, so asyncio's own clock is untouched.
    """
    values = iter(ticks)
    monkeypatch.setattr(pipeline_stats, "time", SimpleNamespace(monotonic=lambda: next(values)))


def _script_wall_clock(monkeypatch, *nows: datetime) -> None:
    """Make ``datetime.now(UTC)`` in pipeline_stats return these values, one per call."""
    values = iter(nows)

    class _FakeDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return next(values)

    monkeypatch.setattr(pipeline_stats, "datetime", _FakeDatetime)


def _noop() -> None:
    return None


def _noop_step(_s: State) -> None:
    return None


# ----------------------------------------------------------------------
# Sampler: loop lag
# ----------------------------------------------------------------------


async def test_loop_lag_is_the_elapsed_time_beyond_the_sample_interval(monkeypatch):
    # One (start, end) pair per sample, then the start of the sample the script
    # cancels. Exact binary fractions, so the lag arithmetic has no float noise
    # and the 1.0 s case lands on the flag exactly. Each sample's lag:
    #   0.5 -> 0.25    0.25 -> 0.0    1.25 -> 1.0 (flagged)
    #   0.125 -> woke early, floored at 0
    #   2.25 -> 2.0 (flagged)    1.0 -> 0.75 (just under the flag)
    _script_monotonic(
        monkeypatch,
        0.0,
        0.5,
        0.5,
        0.75,
        0.75,
        2.0,
        2.0,
        2.125,
        2.125,
        4.375,
        4.375,
        5.375,
        5.375,
    )
    sleeps = _script_sleep(monkeypatch, [_noop] * 6)
    sampled = _Sampled()

    with (
        patch("db.get_pool", side_effect=RuntimeError("Pool not initialized")),
        pytest.raises(asyncio.CancelledError),
    ):
        await _run_sampler(sampled)

    assert (SAMPLE_INTERVAL_S, LOOP_LAG_FLAG_S) == (0.25, 1.0)
    assert sleeps == [SAMPLE_INTERVAL_S] * 7
    assert sampled.loop_lag_max_s == 2.0
    assert sampled.loop_lag_over_1s == 2  # 1.0 counts (at or over), 0.75 does not


async def test_an_early_wake_is_not_negative_lag(monkeypatch):
    _script_monotonic(monkeypatch, 0.0, 0.125, 0.125)
    _script_sleep(monkeypatch, [_noop])
    sampled = _Sampled()

    with (
        patch("db.get_pool", side_effect=RuntimeError("Pool not initialized")),
        pytest.raises(asyncio.CancelledError),
    ):
        await _run_sampler(sampled)

    assert sampled.loop_lag_max_s == 0.0
    assert sampled.loop_lag_over_1s == 0


# ----------------------------------------------------------------------
# Sampler: pool use
# ----------------------------------------------------------------------


async def test_pool_size_and_in_use_keep_independent_maxima(monkeypatch):
    pool = _FakePool()

    def _sample(size: int, idle: int) -> Callable[[], None]:
        def _apply() -> None:
            pool.size, pool.idle = size, idle

        return _apply

    # The sampler reads the pool after each sleep: in use is 2, then 4, then 0.
    _script_sleep(monkeypatch, [_sample(10, 8), _sample(4, 0), _sample(6, 6)])
    sampled = _Sampled()

    with patch("db.get_pool", return_value=pool), pytest.raises(asyncio.CancelledError):
        await _run_sampler(sampled)

    assert sampled.pool_size_max == 10  # from the first sample
    assert sampled.pool_size_min == 4  # from the second
    assert sampled.pool_in_use_max == 4  # from the second: size - idle


async def test_a_dip_in_the_pool_size_shows_as_a_min_below_the_max(monkeypatch):
    # asyncpg closes a pool connection idle for 300 s and the next burst opens a
    # new one, so the size dips inside the minute and comes back. The maximum
    # alone hides it; the minimum is what shows the churn.
    pool = _FakePool()

    def _size(size: int) -> Callable[[], None]:
        def _apply() -> None:
            pool.size = size

        return _apply

    _script_sleep(monkeypatch, [_size(10), _size(7), _size(10)])
    sampled = _Sampled()

    with patch("db.get_pool", return_value=pool), pytest.raises(asyncio.CancelledError):
        await _run_sampler(sampled)

    assert (sampled.pool_size_min, sampled.pool_size_max) == (7, 10)


def test_the_pool_size_min_starts_over_after_a_report(fresh, lines):
    pool = _FakePool(size=7)
    sampled = _Sampled()
    with patch("db.get_pool", return_value=pool):
        sampled.record_pool()
        pool.size = 10
        sampled.record_pool()
    assert (sampled.pool_size_min, sampled.pool_size_max) == (7, 10)

    pipeline_stats._report(sampled, _Reported(), datetime(2026, 11, 13, 12, 34, tzinfo=UTC))

    assert (lines[0][1]["pool_size_min"], lines[0][1]["pool_size_max"]) == (7, 10)
    assert (sampled.pool_size_min, sampled.pool_size_max) == (None, None)
    # The next minute's minimum is its own, not the last minute's 7.
    with patch("db.get_pool", return_value=_FakePool(size=9)):
        sampled.record_pool()
    assert (sampled.pool_size_min, sampled.pool_size_max) == (9, 9)


async def test_an_uninitialized_pool_records_nothing_and_never_stops_the_sampler(
    monkeypatch, errors
):
    # db.get_pool raises RuntimeError until init_pool has run. The lag samples
    # must still be taken, and the pool fields must stay None (not 0, which would
    # read as "pool seen, nothing in use"). It is an expected state, not a failed
    # pass, so nothing is logged as an error.
    _script_monotonic(monkeypatch, 0.0, 1.25, 1.25, 1.5, 1.5, 1.75, 1.75)
    sleeps = _script_sleep(monkeypatch, [_noop] * 3)
    sampled = _Sampled()

    with (
        patch(
            "db.get_pool",
            side_effect=RuntimeError("Pool not initialized. Call init_pool() first."),
        ),
        pytest.raises(asyncio.CancelledError),
    ):
        await _run_sampler(sampled)

    assert len(sleeps) == 4  # it kept sampling after the first RuntimeError
    assert sampled.pool_size_max is None
    assert sampled.pool_in_use_max is None
    assert sampled.loop_lag_max_s == 1.0
    assert sampled.loop_lag_over_1s == 1
    assert errors == []


async def test_a_pool_closed_mid_run_keeps_the_earlier_maxima(monkeypatch, errors):
    # Shutdown's close_pool sets the pool back to None: get_pool raises again.
    _script_sleep(monkeypatch, [_noop, _noop])
    sampled = _Sampled()
    pool = _FakePool(size=7, idle=3)

    with (
        patch("db.get_pool", side_effect=[pool, RuntimeError("Pool not initialized")]),
        pytest.raises(asyncio.CancelledError),
    ):
        await _run_sampler(sampled)

    assert (sampled.pool_size_max, sampled.pool_in_use_max) == (7, 4)
    assert errors == []


# ----------------------------------------------------------------------
# Minute alignment
# ----------------------------------------------------------------------


@pytest.mark.parametrize(
    ("now", "boundary"),
    [
        # Mid-minute: the next minute starts in 39.5 s.
        (
            datetime(2026, 11, 13, 12, 34, 20, 500_000, tzinfo=UTC),
            datetime(2026, 11, 13, 12, 35, tzinfo=UTC),
        ),
        # Exactly on a boundary: the next one, a whole minute away, not this one.
        (datetime(2026, 11, 13, 12, 34, tzinfo=UTC), datetime(2026, 11, 13, 12, 35, tzinfo=UTC)),
        # One microsecond before a boundary.
        (
            datetime(2026, 11, 13, 12, 34, 59, 999_999, tzinfo=UTC),
            datetime(2026, 11, 13, 12, 35, tzinfo=UTC),
        ),
        # Across the hour and the day.
        (datetime(2026, 11, 13, 12, 59, 30, tzinfo=UTC), datetime(2026, 11, 13, 13, 0, tzinfo=UTC)),
        (datetime(2026, 11, 13, 23, 59, 30, tzinfo=UTC), datetime(2026, 11, 14, 0, 0, tzinfo=UTC)),
    ],
)
def test_next_minute_is_the_first_boundary_after_now(now, boundary):
    assert _next_minute(now) == boundary


async def _drive_reporter(
    monkeypatch,
    fresh: State,
    steps: list[Callable[[State], None]],
    sampled: _Sampled | None = None,
    reported: _Reported | None = None,
) -> tuple[list[float], _Sampled, _Reported]:
    """Run the reporter through ``len(steps)`` minute boundaries, 12:35 onward.

    It starts at 12:34:30, so the first line reports 12:34. ``steps[i]`` runs
    during the i-th sleep to a boundary, before that boundary's report. After
    each boundary the reporter makes one zero-second sleep (its yield to the
    sampler, see ``_run_reporter``): the script gives it a no-op step, and the
    returned sleeps list shows it as a 0.0. The sleep after the last step raises
    CancelledError.
    """
    nows = [datetime(2026, 11, 13, 12, 34, 30, tzinfo=UTC)] + [
        datetime(2026, 11, 13, 12, 35 + k, 0, 1_000, tzinfo=UTC) for k in range(len(steps))
    ]
    _script_wall_clock(monkeypatch, *nows)
    scripted: list[Callable[[], None]] = []
    for step in steps:
        scripted.append(lambda step=step: step(fresh))
        scripted.append(_noop)
    sleeps = _script_sleep(monkeypatch, scripted)
    sampled = _Sampled() if sampled is None else sampled
    reported = _Reported() if reported is None else reported
    with pytest.raises(asyncio.CancelledError):
        await _run_reporter(sampled, reported)
    return sleeps, sampled, reported


async def test_the_reporter_sleeps_to_each_boundary_and_labels_the_minute_it_ended(
    monkeypatch, fresh, lines
):
    sleeps, _, _ = await _drive_reporter(monkeypatch, fresh, [lambda _s: None, lambda _s: None])

    # 12:34:30 -> 12:35:00 is 30 s. After each boundary comes the reporter's
    # zero-second yield. The next sleep starts at 12:35:00.001 and runs to
    # 12:36:00. The last sleep is the one the script cancels.
    assert sleeps == pytest.approx([30.0, 0.0, 59.999, 0.0, 59.999])
    assert [extra["minute_utc"] for _msg, extra in lines] == [
        "2026-11-13T12:34:00+00:00",
        "2026-11-13T12:35:00+00:00",
    ]
    assert {msg for msg, _extra in lines} == {_MESSAGE}


async def test_waking_before_the_boundary_sleeps_the_remainder_instead_of_reporting_twice(
    monkeypatch, fresh, lines
):
    # asyncio's timers run on the monotonic clock and the boundary is wall
    # clock, so a sleep can end a fraction of a millisecond before it. Reporting
    # on that wake would send a second line for the same minute.
    _script_wall_clock(
        monkeypatch,
        datetime(2026, 11, 13, 12, 34, 20, tzinfo=UTC),
        datetime(2026, 11, 13, 12, 34, 59, 999_600, tzinfo=UTC),  # woke 0.4 ms early
        datetime(2026, 11, 13, 12, 35, 0, 100, tzinfo=UTC),
    )
    sleeps = _script_sleep(monkeypatch, [_noop, _noop, _noop])

    with pytest.raises(asyncio.CancelledError):
        await _run_reporter(_Sampled(), _Reported())

    # The short sleep, then the one zero-second yield before the single report.
    assert sleeps == pytest.approx([40.0, 0.0004, 0.0, 59.9999])
    assert [extra["minute_utc"] for _msg, extra in lines] == ["2026-11-13T12:34:00+00:00"]


@pytest.mark.parametrize(
    ("wakes", "labels"),
    [
        # Blocked past one boundary (12:35): the line is late, no label is missing.
        (
            [
                datetime(2026, 11, 13, 12, 35, 5, tzinfo=UTC),
                datetime(2026, 11, 13, 12, 36, 0, 1_000, tzinfo=UTC),
            ],
            ["12:34", "12:35"],
        ),
        # Blocked past two (12:35 and 12:36): the late line covers more than a
        # minute and the 12:35 label never appears.
        (
            [
                datetime(2026, 11, 13, 12, 36, 5, tzinfo=UTC),
                datetime(2026, 11, 13, 12, 37, 0, 1_000, tzinfo=UTC),
            ],
            ["12:34", "12:36"],
        ),
    ],
    ids=["one-boundary", "two-boundaries"],
)
async def test_a_stall_past_one_boundary_only_delays_a_line_and_past_two_loses_a_label(
    monkeypatch, lines, wakes, labels
):
    _script_wall_clock(monkeypatch, datetime(2026, 11, 13, 12, 34, 30, tzinfo=UTC), *wakes)
    _script_sleep(monkeypatch, [_noop] * 4)

    with pytest.raises(asyncio.CancelledError):
        await _run_reporter(_Sampled(), _Reported())

    assert [extra["minute_utc"][11:16] for _msg, extra in lines] == labels


async def test_the_reporter_yields_once_after_the_boundary_so_the_sampler_runs_first(
    monkeypatch, lines
):
    # When a stall spans a boundary, the reporter's timer and the sampler's both
    # expire, and the reporter can wake first. The sampler's wake-up, which holds
    # the stall's lag, is already queued behind it. One zero-second sleep before
    # the report lets it run: here the sampler records 1.5 s of lag during it.
    _script_wall_clock(
        monkeypatch,
        datetime(2026, 11, 13, 12, 34, 30, tzinfo=UTC),
        datetime(2026, 11, 13, 12, 35, 0, 1_000, tzinfo=UTC),
    )
    sampled = _Sampled()
    sleeps = _script_sleep(monkeypatch, [_noop, lambda: sampled.record_lag(1.75)])

    with pytest.raises(asyncio.CancelledError):
        await _run_reporter(sampled, _Reported())

    assert sleeps == pytest.approx([30.0, 0.0, 59.999])
    assert len(lines) == 1
    assert lines[0][1]["minute_utc"] == "2026-11-13T12:34:00+00:00"
    assert lines[0][1]["loop_lag_max_s"] == 1.5
    assert lines[0][1]["loop_lag_over_1s"] == 1


async def test_a_stall_across_a_boundary_is_attributed_to_the_minute_that_just_ended(
    monkeypatch, fresh, lines
):
    # Real tasks and real timers. Both timers are armed, the reporter's due 20 ms
    # out and the sampler's 50 ms out, and then the loop is blocked for 300 ms, so
    # both expire inside the stall with the reporter's first in line. Without the
    # reporter's yield it logs 12:34 before the sampler can record the stall, and
    # the lag lands on the next minute's line.
    monkeypatch.setattr(pipeline_stats, "SAMPLE_INTERVAL_S", 0.05)
    monkeypatch.setattr(pipeline_stats, "LOOP_LAG_FLAG_S", 0.2)
    _script_wall_clock(
        monkeypatch,
        datetime(2026, 11, 13, 12, 34, 59, 980_000, tzinfo=UTC),
        datetime(2026, 11, 13, 12, 35, 0, 1_000, tzinfo=UTC),
    )
    sampled = _Sampled()
    before = asyncio.all_tasks()

    sampler = asyncio.create_task(_run_sampler(sampled))
    reporter = asyncio.create_task(_run_reporter(sampled, _Reported()))
    await asyncio.sleep(0)  # both tasks start and arm their timers
    time.sleep(0.3)  # the stall: nothing else runs on the loop meanwhile
    async with asyncio.timeout(5):
        while not lines:
            await asyncio.sleep(0.005)
    sampler.cancel()
    reporter.cancel()
    await asyncio.gather(sampler, reporter, return_exceptions=True)

    extra = lines[0][1]
    assert extra["minute_utc"] == "2026-11-13T12:34:00+00:00"
    assert extra["loop_lag_max_s"] >= 0.2  # 300 ms stall minus the 50 ms sleep
    assert extra["loop_lag_over_1s"] == 1  # the flag is 0.2 s in this test
    assert asyncio.all_tasks() == before


# ----------------------------------------------------------------------
# The line: fields, deltas, reset, idle handlers
# ----------------------------------------------------------------------


def _set(name: str, **fields) -> Callable[[State], None]:
    """Set cumulative totals or interval fields on one handler's metrics."""

    def _apply(s: State) -> None:
        metrics = s.handler(name)
        for key, value in fields.items():
            setattr(metrics, key, value)

    return _apply


def _receive(*, hwm: int, drops: int) -> Callable[[State], None]:
    def _apply(s: State) -> None:
        s.receive_queue_hwm = hwm
        s.receive_queue_drops = drops

    return _apply


def _together(*appliers: Callable[[State], None]) -> Callable[[State], None]:
    def _apply(s: State) -> None:
        for applier in appliers:
            applier(s)

    return _apply


_BUSY_MINUTE = _together(
    _set(
        "option_trades",
        flushes=3,
        flush_rows=1_500,
        flush_seconds=1.23456,
        interval_flush_max_s=0.8004,
        interval_batch_max=600,
        interval_queue_hwm=900,
        drop_count=2,
    ),
    _receive(hwm=1_234, drops=5),
)


def _set_socket(name: str, **fields) -> Callable[[State], None]:
    """Set interval or cumulative fields on one shard's ``SocketStats``, registering it."""

    def _apply(_s: State) -> None:
        stats = socket_stats.get(name)
        for key, value in fields.items():
            setattr(stats, key, value)

    return _apply


def _add_socket(name: str, **deltas) -> Callable[[State], None]:
    """Add to interval fields on one shard's ``SocketStats``: read each, then add.

    The way the connector's counters grow, so a later minute builds on what an
    earlier line failed to consume instead of overwriting it.
    """

    def _apply(_s: State) -> None:
        stats = socket_stats.get(name)
        for key, delta in deltas.items():
            setattr(stats, key, getattr(stats, key) + delta)

    return _apply


async def test_the_line_carries_every_documented_field(monkeypatch, fresh, lines):
    sampled = _Sampled(
        loop_lag_max_s=0.31234,
        loop_lag_over_1s=1,
        pool_size_max=10,
        pool_size_min=8,
        pool_in_use_max=7,
    )
    # Three shards, the third idle: every registered shard has an entry.
    socket_stats.configure([["option_trades:SPY"], ["option_trades:SPY"], ["net_flow:SPY"]])
    busy_sockets = _together(
        _BUSY_MINUTE,
        _set_socket(
            "conn0",
            interval_frames=5_400,
            interval_trade_frames=4_900,
            interval_max_trade_gap_s=0.12361,
            interval_silences=2,
        ),
        _set_socket(
            "conn1",
            interval_frames=5_390,
            interval_trade_frames=4_890,
            interval_max_trade_gap_s=0.5,
            interval_silences=1,
        ),
    )

    await _drive_reporter(monkeypatch, fresh, [busy_sockets], sampled=sampled)

    assert lines == [
        (
            _MESSAGE,
            {
                "minute_utc": "2026-11-13T12:34:00+00:00",
                "loop_lag_max_s": 0.312,
                "loop_lag_over_1s": 1,
                "pool_size_max": 10,
                "pool_size_min": 8,
                "pool_in_use_max": 7,
                "receive_queue_hwm": 1_234,
                "receive_queue_dropped": 5,
                "handlers": {
                    "option_trades": {
                        "flushes": 3,
                        "rows": 1_500,
                        "flush_s": 1.235,
                        "flush_max_s": 0.8,
                        "batch_max": 600,
                        "queue_hwm": 900,
                        "dropped": 2,
                        "filtered": 0,
                    }
                },
                "sockets": {
                    "conn0": {
                        "frames": 5_400,
                        "trade_frames": 4_900,
                        "max_trade_gap_s": 0.124,
                        "silences": 2,
                    },
                    "conn1": {
                        "frames": 5_390,
                        "trade_frames": 4_890,
                        "max_trade_gap_s": 0.5,
                        "silences": 1,
                    },
                    "conn2": {
                        "frames": 0,
                        "trade_frames": 0,
                        "max_trade_gap_s": 0.0,
                        "silences": 0,
                    },
                },
                "memory": _MEMORY,
                "rollup_last_success": {},
            },
        )
    ]


async def test_minute_line_has_rollup_last_success(monkeypatch, fresh, lines):
    # Railway's log is where the owner checks that a pass has landed: each pass's last
    # success as an ISO time, and nothing for a pass that has not yet succeeded.
    def _rollups(s: State) -> None:
        s.rollup_last_success["net_flow"] = datetime(2026, 12, 14, 15, 1, 5, tzinfo=UTC)
        s.rollup_last_success["trade_volume_evening"] = datetime(2026, 12, 11, 22, 30, tzinfo=UTC)

    await _drive_reporter(monkeypatch, fresh, [_rollups, _noop_step])

    assert [extra["rollup_last_success"] for _msg, extra in lines] == [
        {
            "net_flow": "2026-12-14T15:01:05+00:00",
            "trade_volume_evening": "2026-12-11T22:30:00+00:00",
        },
        {
            "net_flow": "2026-12-14T15:01:05+00:00",
            "trade_volume_evening": "2026-12-11T22:30:00+00:00",
        },
    ]


async def test_an_unsampled_pool_is_none_in_the_line_not_zero(monkeypatch, fresh, lines):
    await _drive_reporter(monkeypatch, fresh, [_noop_step])

    extra = lines[0][1]
    assert extra["pool_size_max"] is None
    assert extra["pool_size_min"] is None
    assert extra["pool_in_use_max"] is None


async def test_the_second_line_reports_deltas_not_running_totals(monkeypatch, fresh, lines):
    second_minute = _together(
        _set(
            "option_trades",
            flushes=5,
            flush_rows=2_200,
            flush_seconds=1.73456,
            interval_flush_max_s=0.25,
            interval_batch_max=400,
            interval_queue_hwm=120,
            drop_count=3,
            filtered=4,
        ),
        _receive(hwm=77, drops=8),
    )

    await _drive_reporter(monkeypatch, fresh, [_BUSY_MINUTE, second_minute])

    extra = lines[1][1]
    assert extra["receive_queue_hwm"] == 77
    assert extra["receive_queue_dropped"] == 3  # 8 total - 5 already reported
    assert extra["handlers"]["option_trades"] == {
        "flushes": 2,  # 5 - 3
        "rows": 700,  # 2,200 - 1,500
        "flush_s": 0.5,  # 1.73456 - 1.23456
        "flush_max_s": 0.25,
        "batch_max": 400,
        "queue_hwm": 120,
        "dropped": 1,  # 3 - 2
        "filtered": 4,  # 4 - 0
    }


async def test_a_report_resets_every_interval_field_it_read(monkeypatch, fresh, lines):
    sampled = _Sampled(
        loop_lag_max_s=2.5,
        loop_lag_over_1s=3,
        pool_size_max=10,
        pool_size_min=6,
        pool_in_use_max=10,
    )

    _, sampled, _ = await _drive_reporter(
        monkeypatch, fresh, [_BUSY_MINUTE, _noop_step], sampled=sampled
    )

    metrics = fresh.handler("option_trades")
    assert (metrics.interval_flush_max_s, metrics.interval_batch_max) == (0.0, 0)
    assert metrics.interval_queue_hwm == 0
    assert fresh.receive_queue_hwm == 0
    assert sampled == _Sampled()
    # The cumulative counters are not reset: /metrics keeps the running totals.
    assert (metrics.flushes, metrics.flush_rows, metrics.drop_count) == (3, 1_500, 2)
    assert fresh.receive_queue_drops == 5
    # And the line after it starts from zero.
    assert lines[1][1]["loop_lag_max_s"] == 0.0
    assert lines[1][1]["loop_lag_over_1s"] == 0
    assert lines[1][1]["pool_size_max"] is None
    assert lines[1][1]["pool_size_min"] is None
    assert lines[1][1]["receive_queue_hwm"] == 0


async def test_a_quiet_minute_still_emits_a_line_with_no_handlers(monkeypatch, fresh, lines):
    # The line is also the heartbeat: it shows the loop was alive overnight.
    await _drive_reporter(monkeypatch, fresh, [_BUSY_MINUTE, _noop_step, _noop_step])

    assert len(lines) == 3
    for _msg, extra in lines[1:]:
        assert extra["handlers"] == {}
        assert extra["receive_queue_dropped"] == 0
        assert extra["receive_queue_hwm"] == 0


async def test_a_minute_with_nothing_registered_still_reports_the_loop_lag(
    monkeypatch, fresh, lines
):
    # Overnight, with every handler idle, the lag numbers are the whole point of the line.
    sampled = _Sampled(
        loop_lag_max_s=0.4, loop_lag_over_1s=0, pool_size_max=2, pool_size_min=1, pool_in_use_max=0
    )

    await _drive_reporter(monkeypatch, fresh, [_noop_step], sampled=sampled)

    assert len(lines) == 1
    extra = lines[0][1]
    assert extra["handlers"] == {}
    assert extra["loop_lag_max_s"] == 0.4
    assert (extra["pool_size_max"], extra["pool_size_min"], extra["pool_in_use_max"]) == (2, 1, 0)


async def test_only_handlers_with_activity_are_listed(monkeypatch, fresh, lines):
    minute = _together(
        _set("idle"),  # registered, nothing happened
        _set("queue_only", interval_queue_hwm=3),
        _set("drop_only", drop_count=2),
        _set("filtered_only", filtered=6),
        _set("flush_only", flushes=1, flush_rows=10, flush_seconds=0.01, interval_batch_max=10),
    )

    await _drive_reporter(monkeypatch, fresh, [minute, _noop_step])

    assert set(lines[0][1]["handlers"]) == {
        "queue_only",
        "drop_only",
        "filtered_only",
        "flush_only",
    }
    # Their cumulative totals stay above zero, but nothing changed in the next
    # minute, so none of them is listed again.
    assert lines[1][1]["handlers"] == {}


async def test_a_handler_first_seen_after_the_first_report_starts_from_zero(
    monkeypatch, fresh, lines
):
    await _drive_reporter(
        monkeypatch,
        fresh,
        [_noop_step, _set("late", flushes=4, flush_rows=40, drop_count=1)],
    )

    assert lines[0][1]["handlers"] == {}
    assert lines[1][1]["handlers"]["late"]["flushes"] == 4
    assert lines[1][1]["handlers"]["late"]["rows"] == 40
    assert lines[1][1]["handlers"]["late"]["dropped"] == 1


async def test_the_baselines_hold_one_entry_per_handler_however_many_minutes_pass(
    monkeypatch, fresh, lines
):
    steps = [_together(_set("a", flushes=1), _set("b"))] + [
        _set("a", flushes=n) for n in range(2, 8)
    ]

    _, _, reported = await _drive_reporter(monkeypatch, fresh, steps)

    assert len(lines) == 7
    assert set(reported.handlers) == {"a", "b"}


# ----------------------------------------------------------------------
# The line: sockets
# ----------------------------------------------------------------------

# A trade frame is long enough to count as one; a join ack has the same prefix and is not.
_TRADE = '["option_trades:SPY",{"id":"' + "a" * socket_stats.TRADE_FRAME_MIN_LEN + '"}]'
_ACK = '["option_trades:SPXW",{"response":{},"status":"ok"}]'


async def test_a_line_with_no_registered_shard_has_an_empty_sockets_section(
    monkeypatch, fresh, lines
):
    await _drive_reporter(monkeypatch, fresh, [_noop_step])

    assert lines[0][1]["sockets"] == {}


async def test_a_report_resets_the_socket_interval_fields_and_keeps_the_cumulative_ones(
    monkeypatch, fresh, lines
):
    busy = _set_socket(
        "conn0",
        frames=90_000,
        trade_frames=80_000,
        silences=7,
        interval_frames=1_500,
        interval_trade_frames=1_400,
        interval_max_trade_gap_s=0.75,
        interval_silences=2,
    )

    await _drive_reporter(monkeypatch, fresh, [busy, _noop_step])

    stats = socket_stats.get("conn0")
    assert lines[0][1]["sockets"]["conn0"] == {
        "frames": 1_500,
        "trade_frames": 1_400,
        "max_trade_gap_s": 0.75,
        "silences": 2,
    }
    assert (
        stats.interval_frames,
        stats.interval_trade_frames,
        stats.interval_max_trade_gap_s,
        stats.interval_silences,
    ) == (0, 0, 0.0, 0)
    # The cumulative counters are not reset: /metrics keeps the running totals.
    assert (stats.frames, stats.trade_frames, stats.silences) == (90_000, 80_000, 7)
    # And the line after it starts from zero, with the shard still listed.
    assert lines[1][1]["sockets"] == {
        "conn0": {"frames": 0, "trade_frames": 0, "max_trade_gap_s": 0.0, "silences": 0}
    }


async def test_each_minutes_socket_numbers_come_from_the_frames_counted_in_it(
    monkeypatch, fresh, lines
):
    # Real on_frame calls on the shard, not poked fields: the line must read the
    # interval fields the connector's counting writes.
    def _first_minute(_s: State) -> None:
        stats = socket_stats.get("conn0")
        stats.on_frame(_ACK, 1.0)  # a frame, but not a trade frame
        for now in (10.0, 10.1, 10.8):  # three trade frames, 0.7 s apart at the widest
            stats.on_frame(_TRADE, now)

    def _second_minute(_s: State) -> None:
        socket_stats.get("conn0").on_frame(_TRADE, 10.9)

    await _drive_reporter(monkeypatch, fresh, [_first_minute, _second_minute])

    assert lines[0][1]["sockets"] == {
        "conn0": {"frames": 4, "trade_frames": 3, "max_trade_gap_s": 0.7, "silences": 1}
    }
    # The gap is measured from the last trade frame of the first minute (0.1 s);
    # the 0.7 s widest gap does not carry into this minute.
    assert lines[1][1]["sockets"] == {
        "conn0": {"frames": 1, "trade_frames": 1, "max_trade_gap_s": 0.1, "silences": 0}
    }


async def test_a_failure_while_building_the_line_consumes_nothing(
    monkeypatch, fresh, lines, errors
):
    # The pass fails after it has read the handlers, while it reads the sockets:
    # still before it has changed anything. The second pass carries both minutes.
    real_all_stats = socket_stats.all_stats
    calls: list[None] = []

    def _all_stats_that_fails_once() -> dict[str, socket_stats.SocketStats]:
        calls.append(None)
        if len(calls) == 1:
            raise RuntimeError("registry unavailable")
        return real_all_stats()

    monkeypatch.setattr(socket_stats, "all_stats", _all_stats_that_fails_once)
    first_minute = _together(
        _BUSY_MINUTE,
        _set_socket(
            "conn0",
            interval_frames=100,
            interval_trade_frames=60,
            interval_max_trade_gap_s=0.75,
            interval_silences=2,
        ),
    )
    second_minute = _together(
        _set("option_trades", flushes=5),
        # The counters keep adding: 50 more frames and one more silence.
        _add_socket("conn0", interval_frames=50, interval_silences=1),
    )

    await _drive_reporter(monkeypatch, fresh, [first_minute, second_minute])

    assert [(msg, extra["err_type"]) for msg, extra in errors] == [(_REPORT_FAILED, "RuntimeError")]
    assert len(lines) == 1
    extra = lines[0][1]
    assert extra["minute_utc"] == "2026-11-13T12:35:00+00:00"
    assert extra["handlers"]["option_trades"]["flushes"] == 5  # 3 + 2, not 2
    assert extra["handlers"]["option_trades"]["queue_hwm"] == 900
    assert extra["receive_queue_hwm"] == 1_234
    assert extra["sockets"] == {
        "conn0": {"frames": 150, "trade_frames": 60, "max_trade_gap_s": 0.75, "silences": 3}
    }


# ----------------------------------------------------------------------
# The line: memory
# ----------------------------------------------------------------------


async def test_the_memory_object_gives_both_readings_in_megabytes_and_every_gauge(
    monkeypatch, fresh, lines
):
    memory_stats.register_gauge("option_trades.dedupe_keys", lambda: 160_000)
    memory_stats.register_gauge("option_trades:SPXW.chains", lambda: 412)

    await _drive_reporter(monkeypatch, fresh, [_noop_step])

    # Megabytes of 1,048,576 bytes, to one decimal; the gauges are whole numbers.
    assert lines[0][1]["memory"] == {
        "rss_mb": 117.7,
        "cgroup_mb": 286.1,
        "gauges": {"option_trades.dedupe_keys": 160_000, "option_trades:SPXW.chains": 412},
    }


async def test_a_reading_that_cannot_be_taken_is_none_in_the_line_not_zero(
    monkeypatch, fresh, lines
):
    # Windows, macOS, a container with no cgroup mount: the readers say None, and
    # the line must not turn that into "0 MB".
    monkeypatch.setattr(memory_stats, "read_rss_bytes", lambda: None)
    monkeypatch.setattr(memory_stats, "read_cgroup_bytes", lambda: None)

    await _drive_reporter(monkeypatch, fresh, [_noop_step])

    assert lines[0][1]["memory"] == {"rss_mb": None, "cgroup_mb": None, "gauges": {}}


async def test_one_reading_missing_leaves_the_other_in_place(monkeypatch, fresh, lines):
    monkeypatch.setattr(memory_stats, "read_cgroup_bytes", lambda: None)

    await _drive_reporter(monkeypatch, fresh, [_noop_step])

    assert lines[0][1]["memory"] == {"rss_mb": 117.7, "cgroup_mb": None, "gauges": {}}


async def test_every_minute_has_a_memory_object_with_fresh_gauge_values_traffic_or_not(
    monkeypatch, fresh, lines
):
    # Handlers idle, nothing registered, quiet market: the memory numbers are the
    # reason to read an overnight line. Each line reads the gauges again.
    sizes = iter([100, 250, 400])
    memory_stats.register_gauge("option_trades.dedupe_keys", lambda: next(sizes))

    await _drive_reporter(monkeypatch, fresh, [_noop_step] * 3)

    assert [extra["handlers"] for _msg, extra in lines] == [{}, {}, {}]
    assert [extra["memory"]["gauges"] for _msg, extra in lines] == [
        {"option_trades.dedupe_keys": 100},
        {"option_trades.dedupe_keys": 250},
        {"option_trades.dedupe_keys": 400},
    ]
    assert {(extra["memory"]["rss_mb"], extra["memory"]["cgroup_mb"]) for _m, extra in lines} == {
        (117.7, 286.1)
    }


async def test_a_gauge_that_raises_does_not_cost_the_minute_its_line(
    monkeypatch, fresh, lines, errors, service_log_records
):
    # The line is the heartbeat and carries everything else; one structure whose
    # size cannot be read this minute must not take it down. The failure is a
    # rate-limited warning that names the gauge, not a failed pass.
    monkeypatch.setattr(memory_stats, "rate_limited_log", RateLimitedLogger())

    def _broken() -> int:
        raise RuntimeError("dict changed size during iteration")

    memory_stats.register_gauge("option_trades:SPY.ticks", _broken)
    memory_stats.register_gauge("option_trades:SPY.chains", lambda: 412)

    await _drive_reporter(monkeypatch, fresh, [_BUSY_MINUTE, _noop_step])

    assert len(lines) == 2
    assert lines[0][1]["memory"]["gauges"] == {"option_trades:SPY.chains": 412}
    assert lines[0][1]["handlers"]["option_trades"]["flushes"] == 3  # the rest of the line is whole
    assert errors == []  # not a failed report pass
    named = [
        r for r in service_log_records if getattr(r, "gauge", None) == "option_trades:SPY.ticks"
    ]
    assert [r.levelname for r in named] == ["WARNING"]  # one for the two minutes
    # The report consumed what it read: the interval fields are zero again.
    assert fresh.receive_queue_hwm == 0
    assert lines[1][1]["receive_queue_hwm"] == 0


async def test_a_gauge_is_called_once_per_line_and_never_by_the_sampler(monkeypatch, fresh, lines):
    calls: list[None] = []
    memory_stats.register_gauge("net_flow.depth", lambda: calls.append(None) or len(calls))

    # The sampler takes a sample every 0.25 s, four a second: it must not touch the gauges.
    _script_sleep(monkeypatch, [_noop] * 5)
    with (
        patch("db.get_pool", side_effect=RuntimeError("Pool not initialized")),
        pytest.raises(asyncio.CancelledError),
    ):
        await _run_sampler(_Sampled())
    assert calls == []

    await _drive_reporter(monkeypatch, fresh, [_noop_step, _noop_step])

    assert len(calls) == 2
    assert [extra["memory"]["gauges"] for _msg, extra in lines] == [
        {"net_flow.depth": 1},
        {"net_flow.depth": 2},
    ]


async def test_a_failed_line_reads_the_gauges_again_for_the_line_that_follows(
    monkeypatch, fresh, errors
):
    # The failed pass consumed nothing, so the next line is built from scratch,
    # memory included: its numbers are the current ones, not the failed pass's.
    delivered: list[dict] = []
    attempts: list[None] = []

    def _info_that_fails_once(_msg, *_a, **kw) -> None:
        attempts.append(None)
        if len(attempts) == 1:
            raise OSError("stdout closed")
        delivered.append(kw["extra"])

    monkeypatch.setattr(pipeline_stats.log, "info", _info_that_fails_once)
    sizes = iter([10, 20])
    memory_stats.register_gauge("option_trades.dedupe_keys", lambda: next(sizes))

    await _drive_reporter(monkeypatch, fresh, [_noop_step, _noop_step])

    assert [msg for msg, _extra in errors] == [_REPORT_FAILED]
    assert [extra["memory"]["gauges"] for extra in delivered] == [{"option_trades.dedupe_keys": 20}]


# ----------------------------------------------------------------------
# The line: net_flow's same-millisecond counts
# ----------------------------------------------------------------------
#
# NetFlowHandler counts what its same-millisecond rule did with a tick: in
# ``same_ms_kept``, ``same_ms_repeats`` and ``same_ms_lost``, and per ticker as
# ``[kept, repeats, lost]`` in ``same_ms_by_ticker``. The minute line carries the
# minute's change in the three counts; a second line carries the per-ticker
# numbers, and the dict is emptied for the next minute.

_SAME_MS_MESSAGE = "net_flow same-ms"
_SAME_MS_NAMES = ("same_ms_kept", "same_ms_repeats", "same_ms_lost")
_MINUTE = datetime(2026, 11, 13, 12, 34, tzinfo=UTC)

# The interval values that give the entry below: one flush of 10 rows.
_PLAIN_FLUSH = {
    "flush_rows": 10,
    "flush_seconds": 0.1,
    "interval_flush_max_s": 0.1,
    "interval_batch_max": 10,
    "interval_queue_hwm": 3,
}
_PLAIN_ENTRY = {
    "flushes": 1,
    "rows": 10,
    "flush_s": 0.1,
    "flush_max_s": 0.1,
    "batch_max": 10,
    "queue_hwm": 3,
    "dropped": 0,
    "filtered": 0,
}


async def test_the_net_flow_entry_carries_same_ms_deltas_when_non_zero(monkeypatch, fresh, lines):
    first = _set("net_flow", flushes=1, same_ms_kept=3, same_ms_repeats=5, same_ms_lost=2)
    second = _set("net_flow", flushes=2, same_ms_kept=4)

    await _drive_reporter(monkeypatch, fresh, [first, second])

    entries = [extra["handlers"]["net_flow"] for _msg, extra in lines]
    # The change since the last line, and all three names once any of them moved.
    assert [[entry[name] for name in _SAME_MS_NAMES] for entry in entries] == [
        [3, 5, 2],
        [1, 0, 0],
    ]


async def test_an_entry_with_no_same_ms_change_is_unchanged(monkeypatch, fresh, lines):
    # The totals stay above zero after the first minute. A minute that adds nothing to them
    # must give net_flow the same entry as any other handler, with no same_ms name in it.
    first = _set("net_flow", flushes=1, same_ms_kept=3, same_ms_repeats=5, same_ms_lost=2)
    second = _together(
        _set("net_flow", flushes=2, **_PLAIN_FLUSH),
        _set("option_trades", flushes=1, **_PLAIN_FLUSH),
    )

    await _drive_reporter(monkeypatch, fresh, [first, second])

    assert lines[0][1]["handlers"]["net_flow"]["same_ms_kept"] == 3
    assert lines[1][1]["handlers"] == {"net_flow": _PLAIN_ENTRY, "option_trades": _PLAIN_ENTRY}


@pytest.mark.parametrize("name", _SAME_MS_NAMES)
async def test_a_minute_whose_only_change_is_a_same_ms_count_is_logged(
    monkeypatch, fresh, lines, name
):
    # A count can move inside a flush that has not been counted as a flush yet. Were the
    # handler left out then, the baseline would move past the count and no line would give it.
    await _drive_reporter(monkeypatch, fresh, [_set("net_flow", **{name: 2}), _noop_step])

    entry = lines[0][1]["handlers"]["net_flow"]
    assert entry[name] == 2
    assert (entry["flushes"], entry["queue_hwm"], entry["dropped"], entry["filtered"]) == (
        0,
        0,
        0,
        0,
    )
    assert lines[1][1]["handlers"] == {}  # the baseline took it: it is not given twice


async def test_the_per_ticker_line_is_logged_and_its_dict_cleared(monkeypatch, fresh, lines):
    minute = _set(
        "net_flow",
        same_ms_kept=1,
        same_ms_repeats=3,
        same_ms_by_ticker={"SPX": [1, 2, 0], "SPY": [0, 1, 0]},
    )

    await _drive_reporter(monkeypatch, fresh, [minute, _noop_step])

    # After the minute line, never before, and nothing for the minute that added nothing.
    assert [msg for msg, _extra in lines] == [_MESSAGE, _SAME_MS_MESSAGE, _MESSAGE]
    assert lines[1][1] == {
        "minute_utc": "2026-11-13T12:34:00+00:00",
        "tickers": {"SPX": [1, 2, 0], "SPY": [0, 1, 0]},
    }
    assert fresh.handler("net_flow").same_ms_by_ticker == {}


@pytest.mark.parametrize("name", ["net_flow", "option_trades"])
async def test_no_per_ticker_line_when_the_dict_is_empty(monkeypatch, fresh, lines, name):
    await _drive_reporter(monkeypatch, fresh, [_set(name, flushes=1)])

    assert [msg for msg, _extra in lines] == [_MESSAGE]
    # Looking for the dict adds no handler row where no net_flow channel is joined.
    assert set(fresh.handlers) == {name}


def test_a_raising_minute_line_consumes_neither_the_dict_nor_the_baselines(monkeypatch, fresh):
    attempted: list[str] = []
    failing = [_MESSAGE]

    def _info(msg, *_a, **_kw) -> None:
        attempted.append(msg)
        if msg in failing:
            raise OSError("stdout closed")

    monkeypatch.setattr(pipeline_stats.log, "info", _info)
    _set("net_flow", same_ms_kept=1, same_ms_by_ticker={"SPX": [1, 0, 0]})(fresh)
    reported = _Reported()

    with pytest.raises(OSError, match="stdout closed"):
        pipeline_stats._report(_Sampled(), reported, _MINUTE)

    assert attempted == [_MESSAGE]  # no per-ticker line goes out either
    assert fresh.handler("net_flow").same_ms_by_ticker == {"SPX": [1, 0, 0]}
    assert reported.handlers == {}

    # So the next pass has all of it to give.
    failing.clear()
    attempted.clear()
    pipeline_stats._report(_Sampled(), reported, _MINUTE)

    assert attempted == [_MESSAGE, _SAME_MS_MESSAGE]


async def test_a_raising_per_ticker_line_still_applies_step_3(monkeypatch, fresh, errors):
    # The minute line went out, so what it gave is consumed: the next line must not give it
    # again. That minute's per-ticker counts are dropped, never counted twice.
    delivered: list[tuple[str, dict]] = []

    def _info_that_fails_on_the_per_ticker_line(msg, *_a, **kw) -> None:
        if msg == _SAME_MS_MESSAGE:
            raise OSError("stdout closed")
        delivered.append((msg, kw["extra"]))

    monkeypatch.setattr(pipeline_stats.log, "info", _info_that_fails_on_the_per_ticker_line)
    first = _together(
        _BUSY_MINUTE,
        _set_socket(
            "conn0",
            interval_frames=100,
            interval_trade_frames=60,
            interval_max_trade_gap_s=0.75,
            interval_silences=2,
        ),
        _set("net_flow", same_ms_kept=1, same_ms_by_ticker={"SPX": [1, 0, 0]}),
    )

    _, sampled, _ = await _drive_reporter(
        monkeypatch, fresh, [first, _noop_step], sampled=_Sampled(loop_lag_max_s=0.5)
    )

    # The failure reaches the reporter, which logs it as it does a failed minute line.
    assert [(msg, extra["err_type"]) for msg, extra in errors] == [(_REPORT_FAILED, "OSError")]
    assert [msg for msg, _extra in delivered] == [_MESSAGE, _MESSAGE]
    second = delivered[1][1]
    assert second["handlers"] == {}
    assert (second["receive_queue_hwm"], second["receive_queue_dropped"]) == (0, 0)
    assert second["loop_lag_max_s"] == 0.0
    assert second["sockets"] == {
        "conn0": {"frames": 0, "trade_frames": 0, "max_trade_gap_s": 0.0, "silences": 0}
    }
    assert fresh.handler("net_flow").same_ms_by_ticker == {}
    assert sampled == _Sampled()


# ----------------------------------------------------------------------
# run_pipeline_stats: both loops, one accumulator, clean cancel
# ----------------------------------------------------------------------


async def test_run_pipeline_stats_reports_what_the_sampler_saw_and_cancels_cleanly(
    monkeypatch, fresh, lines
):
    # Real tasks and real timers, with the sample period cut to 10 ms and the
    # wall clock pinned 50 ms before a minute boundary, so the first line comes
    # after about five samples. The sampler's first timer is due before the
    # reporter's, so at least one sample is in the accumulator when it reports.
    monkeypatch.setattr(pipeline_stats, "SAMPLE_INTERVAL_S", 0.01)
    _script_wall_clock(
        monkeypatch,
        datetime(2026, 11, 13, 12, 34, 59, 950_000, tzinfo=UTC),
        datetime(2026, 11, 13, 12, 35, 0, 1_000, tzinfo=UTC),
    )
    before = asyncio.all_tasks()

    with patch("db.get_pool", return_value=_FakePool(size=6, idle=2)):
        task = asyncio.create_task(run_pipeline_stats())
        async with asyncio.timeout(5):
            while not lines:
                await asyncio.sleep(0.005)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    extra = lines[0][1]
    assert extra["minute_utc"] == "2026-11-13T12:34:00+00:00"
    assert extra["pool_size_max"] == 6
    assert extra["pool_in_use_max"] == 4
    assert task.cancelled()
    assert asyncio.all_tasks() == before  # the sampler and the reporter went with it


# ----------------------------------------------------------------------
# Failures: a bad pass is logged and the loop carries on; only a cancel ends it
# ----------------------------------------------------------------------
#
# main treats the death of any background task as fatal and restarts the
# container, so a bug in a diagnostics pass must not end its loop.


async def test_a_sample_that_raises_is_logged_and_sampling_continues(monkeypatch, errors):
    pool = _FakePool(size=5, idle=1)
    sleeps = _script_sleep(monkeypatch, [_noop] * 3)
    sampled = _Sampled()

    # An error that is not the expected "pool not initialized" RuntimeError.
    with (
        patch("db.get_pool", side_effect=[ValueError("pool state corrupt"), pool, pool]),
        pytest.raises(asyncio.CancelledError),
    ):
        await _run_sampler(sampled)

    assert errors == [
        (
            _SAMPLE_FAILED,
            {
                "scope": "pipeline_stats",
                "kind": "sample",
                "err_type": "ValueError",
                "err": "pool state corrupt",
            },
        )
    ]
    assert len(sleeps) == 4  # it went on to take the next three samples
    assert (sampled.pool_size_max, sampled.pool_in_use_max) == (5, 4)


async def test_a_sampler_that_keeps_failing_logs_once_per_window_not_four_times_a_second(
    monkeypatch, errors
):
    sleeps = _script_sleep(monkeypatch, [_noop] * 6)

    with (
        patch("db.get_pool", side_effect=ValueError("still broken")),
        pytest.raises(asyncio.CancelledError),
    ):
        await _run_sampler(_Sampled())

    assert len(sleeps) == 7  # six failed samples, and the loop never stopped
    assert [msg for msg, _extra in errors] == [_SAMPLE_FAILED]


async def test_a_report_that_raises_is_logged_and_the_next_minute_still_reports(
    monkeypatch, fresh, errors
):
    delivered: list[dict] = []
    attempts: list[None] = []

    def _info_that_fails_once(_msg, *_a, **kw) -> None:
        attempts.append(None)
        if len(attempts) == 1:
            raise OSError("stdout closed")
        delivered.append(kw["extra"])

    monkeypatch.setattr(pipeline_stats.log, "info", _info_that_fails_once)
    sampled = _Sampled(
        loop_lag_max_s=0.5,
        loop_lag_over_1s=1,
        pool_size_max=10,
        pool_size_min=9,
        pool_in_use_max=6,
    )
    # The second minute adds to the cumulative totals and to the socket interval
    # counts (read, then add) and leaves every maximum alone, so each maximum in
    # the delivered line can only have come from the minute whose line failed.
    first_minute = _together(
        _BUSY_MINUTE,
        _set_socket(
            "conn0",
            interval_frames=100,
            interval_trade_frames=60,
            interval_max_trade_gap_s=0.75,
            interval_silences=2,
        ),
    )
    second_minute = _together(
        _set("option_trades", flushes=5, flush_rows=2_200, flush_seconds=1.73456, drop_count=3),
        lambda s: setattr(s, "receive_queue_drops", 8),
        # The socket counters keep adding: 50 more frames, 30 more trade frames, one more silence.
        _add_socket("conn0", interval_frames=50, interval_trade_frames=30, interval_silences=1),
    )

    sleeps, sampled, _ = await _drive_reporter(
        monkeypatch, fresh, [first_minute, second_minute], sampled=sampled
    )

    assert errors == [
        (
            _REPORT_FAILED,
            {
                "scope": "pipeline_stats",
                "kind": "report",
                "err_type": "OSError",
                "err": "stdout closed",
            },
        )
    ]
    # The failed pass consumed nothing, so the next line carries both minutes:
    # the deltas of the totals (3 + 2 flushes, 5 + 3 receive drops) and the
    # high-waters and maxima the first minute set.
    assert delivered == [
        {
            "minute_utc": "2026-11-13T12:35:00+00:00",
            "loop_lag_max_s": 0.5,
            "loop_lag_over_1s": 1,
            "pool_size_max": 10,
            "pool_size_min": 9,
            "pool_in_use_max": 6,
            "receive_queue_hwm": 1_234,
            "receive_queue_dropped": 8,
            "handlers": {
                "option_trades": {
                    "flushes": 5,
                    "rows": 2_200,
                    "flush_s": 1.735,
                    "flush_max_s": 0.8,
                    "batch_max": 600,
                    "queue_hwm": 900,
                    "dropped": 3,
                    "filtered": 0,
                }
            },
            "sockets": {
                "conn0": {
                    "frames": 150,
                    "trade_frames": 90,
                    "max_trade_gap_s": 0.75,
                    "silences": 3,
                }
            },
            "memory": _MEMORY,
            "rollup_last_success": {},
        }
    ]
    # That line is the one that consumes: the pass after it starts from zero.
    assert sampled == _Sampled()
    assert fresh.handler("option_trades").interval_queue_hwm == 0
    assert fresh.receive_queue_hwm == 0
    stats = socket_stats.get("conn0")
    assert (stats.interval_frames, stats.interval_max_trade_gap_s, stats.interval_silences) == (
        0,
        0.0,
        0,
    )
    assert len(sleeps) == 5  # two boundaries, a yield after each, and the third sleep


async def test_a_reporter_that_keeps_failing_still_reaches_every_boundary(
    monkeypatch, fresh, errors
):
    def _info_always_fails(*_a, **_kw) -> None:
        raise OSError("stdout closed")

    monkeypatch.setattr(pipeline_stats.log, "info", _info_always_fails)

    sleeps, _, _ = await _drive_reporter(monkeypatch, fresh, [_noop_step] * 3)

    # Three failed reports, each after a boundary and its yield, and a sleep to a fourth.
    assert len(sleeps) == 7
    assert [msg for msg, _extra in errors] == [_REPORT_FAILED]  # once per window


async def test_a_cancel_inside_a_sample_ends_the_sampler_instead_of_being_logged(
    monkeypatch, errors
):
    # A cancel is a BaseException, not an Exception: the guard must let it through.
    sleeps = _script_sleep(monkeypatch, [_noop] * 3)

    with (
        patch("db.get_pool", side_effect=asyncio.CancelledError()),
        pytest.raises(asyncio.CancelledError),
    ):
        await _run_sampler(_Sampled())

    assert len(sleeps) == 1  # it ended at the first sample
    assert errors == []


async def test_a_cancel_inside_a_report_ends_the_reporter_instead_of_being_logged(
    monkeypatch, fresh, errors
):
    def _info_is_cancelled(*_a, **_kw) -> None:
        raise asyncio.CancelledError()

    monkeypatch.setattr(pipeline_stats.log, "info", _info_is_cancelled)

    sleeps, _, _ = await _drive_reporter(monkeypatch, fresh, [_noop_step] * 3)

    assert len(sleeps) == 2  # it ended at the first report: the boundary and its yield
    assert errors == []


async def test_a_failing_sampler_does_not_stop_the_reporter_or_the_task(
    monkeypatch, fresh, lines, errors
):
    # Real tasks, as in the test above. The sampler fails on every pass; the
    # TaskGroup must not read that as a crash and cancel the reporter.
    monkeypatch.setattr(pipeline_stats, "SAMPLE_INTERVAL_S", 0.01)
    _script_wall_clock(
        monkeypatch,
        datetime(2026, 11, 13, 12, 34, 59, 950_000, tzinfo=UTC),
        datetime(2026, 11, 13, 12, 35, 0, 1_000, tzinfo=UTC),
    )
    before = asyncio.all_tasks()

    with patch("db.get_pool", side_effect=ValueError("pool state corrupt")):
        task = asyncio.create_task(run_pipeline_stats())
        async with asyncio.timeout(5):
            while not lines:
                await asyncio.sleep(0.005)
        assert not task.done()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    assert lines[0][1]["minute_utc"] == "2026-11-13T12:34:00+00:00"
    assert [msg for msg, _extra in errors] == [_SAMPLE_FAILED]
    assert asyncio.all_tasks() == before
