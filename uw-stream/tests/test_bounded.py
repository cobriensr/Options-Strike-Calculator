"""Tests for the helpers in bounded: run_bounded and pause_or_stop.

``asyncio.wait_for`` cancels the inner awaitable at its deadline and then waits
for it to finish unwinding, so work that will not unwind (a flush parked in a DB
call, a websocket mid close handshake) holds the caller past Railway's SIGKILL
window. ``run_bounded`` returns at the deadline whether or not the work has
unwound. These tests make the work refuse to unwind until the test lets it.

``pause_or_stop`` is the stop-aware pause the boot and outage waits sleep with:
it ends early when the stop event is set, so a SIGTERM never waits out a pause.
"""

from __future__ import annotations

import asyncio
import time

import pytest

import bounded
from bounded import run_bounded


@pytest.fixture(autouse=True)
async def _every_abandoned_task_finishes():
    yield
    if bounded._unwinding:
        await asyncio.wait(set(bounded._unwinding), timeout=1.0)
    assert not bounded._unwinding, f"test left tasks unwinding: {bounded._unwinding}"


async def _stuck_until(release: asyncio.Event, *, then: BaseException | None = None) -> None:
    """Block forever; once cancelled, keep unwinding until ``release`` is set."""
    try:
        await asyncio.sleep(3600)
    except asyncio.CancelledError:
        await release.wait()
        if then is not None:
            raise then from None
        raise


async def _finish_unwinding(release: asyncio.Event) -> None:
    (task,) = bounded._unwinding
    release.set()
    await asyncio.wait({task}, timeout=2.0)


async def test_returns_the_result_when_the_work_finishes_in_time():
    async def _work() -> str:
        await asyncio.sleep(0)
        return "done"

    assert await run_bounded(_work(), 1.0, name="quick") == "done"
    assert not bounded._unwinding


async def test_propagates_an_exception_from_the_work():
    async def _work() -> None:
        raise RuntimeError("flush blew up")

    with pytest.raises(RuntimeError, match="flush blew up"):
        await run_bounded(_work(), 1.0, name="boom")


async def test_raises_timeout_at_the_deadline_even_if_the_work_will_not_unwind():
    release = asyncio.Event()
    loop = asyncio.get_running_loop()
    started = loop.time()

    with pytest.raises(TimeoutError, match="stuck"):
        await run_bounded(_stuck_until(release), 0.1, name="stuck")

    # wait_for would still be waiting here: the work refuses to unwind.
    assert loop.time() - started < 1.0
    await _finish_unwinding(release)


async def test_cancels_the_work_at_the_deadline():
    cancelled = asyncio.Event()

    async def _work() -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    with pytest.raises(TimeoutError):
        await run_bounded(_work(), 0.05, name="cancelled")

    await asyncio.wait_for(cancelled.wait(), timeout=1.0)


async def test_keeps_a_task_that_is_still_unwinding_until_it_finishes():
    # The loop holds tasks only weakly; run_bounded must hold this one.
    release = asyncio.Event()

    with pytest.raises(TimeoutError):
        await run_bounded(_stuck_until(release), 0.05, name="held")

    assert len(bounded._unwinding) == 1
    await _finish_unwinding(release)
    assert not bounded._unwinding


async def test_logs_a_failure_raised_while_unwinding_instead_of_losing_it(monkeypatch):
    warnings: list[tuple[str, dict]] = []
    monkeypatch.setattr(
        bounded.log, "warning", lambda msg, *a, **kw: warnings.append((msg, kw.get("extra") or {}))
    )
    release = asyncio.Event()

    with pytest.raises(TimeoutError):
        await run_bounded(
            _stuck_until(release, then=RuntimeError("cleanup failed")), 0.05, name="late-fail"
        )
    await _finish_unwinding(release)

    assert len(warnings) == 1
    assert warnings[0][1] == {"task": "late-fail", "err": "cleanup failed"}


async def test_does_not_log_the_cancellation_of_an_abandoned_gather(monkeypatch):
    # A cancelled asyncio.gather future ends with a CancelledError *exception*
    # rather than as cancelled. That is the cancel we asked for, not a failure.
    warnings: list[str] = []
    monkeypatch.setattr(bounded.log, "warning", lambda msg, *a, **kw: warnings.append(msg))
    release = asyncio.Event()
    child = asyncio.create_task(_stuck_until(release))

    with pytest.raises(TimeoutError):
        await run_bounded(asyncio.gather(child, return_exceptions=True), 0.05, name="gathered")
    await _finish_unwinding(release)

    assert warnings == []


async def test_cancelling_the_caller_cancels_the_work():
    cancelled = asyncio.Event()

    async def _work() -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    caller = asyncio.create_task(run_bounded(_work(), 30.0, name="outer"))
    await asyncio.sleep(0.02)
    caller.cancel()

    with pytest.raises(asyncio.CancelledError):
        await caller
    await asyncio.wait_for(cancelled.wait(), timeout=1.0)


def _no_task_left_behind() -> None:
    # The autouse fixture above only drains bounded._unwinding, which pause_or_stop never
    # touches. This is the check that its inner stop.wait() really is gone.
    assert asyncio.all_tasks() == {asyncio.current_task()}


async def test_pause_or_stop_waits_the_time_when_stop_stays_clear():
    started = time.monotonic()

    assert await bounded.pause_or_stop(asyncio.Event(), 0.05) is False
    # Not a no-op: the whole pause elapsed. A little under 0.05 s allows for clock granularity.
    assert time.monotonic() - started >= 0.04
    _no_task_left_behind()


async def test_pause_or_stop_returns_true_as_soon_as_stop_is_set():
    stop = asyncio.Event()
    asyncio.get_running_loop().call_later(0.01, stop.set)
    started = time.monotonic()

    assert await bounded.pause_or_stop(stop, 10.0) is True
    assert time.monotonic() - started < 1.0


async def test_pause_or_stop_returns_true_at_once_when_stop_is_already_set():
    stop = asyncio.Event()
    stop.set()
    started = time.monotonic()

    assert await bounded.pause_or_stop(stop, 10.0) is True
    assert time.monotonic() - started < 1.0


async def test_pause_or_stop_does_not_swallow_the_callers_cancellation():
    # Only the pause's own timeout is suppressed; a cancel must still reach the caller.
    caller = asyncio.create_task(bounded.pause_or_stop(asyncio.Event(), 30.0))
    await asyncio.sleep(0.02)
    caller.cancel()

    with pytest.raises(asyncio.CancelledError):
        await caller
    _no_task_left_behind()


@pytest.mark.parametrize("stop_is_set", [False, True])
@pytest.mark.parametrize("seconds", [0.0, -1.0])
async def test_pause_or_stop_with_no_time_left_returns_the_stop_state_at_once(
    seconds: float, stop_is_set: bool
):
    # Later callers pass a computed remainder that can reach zero or go negative.
    stop = asyncio.Event()
    if stop_is_set:
        stop.set()
    started = time.monotonic()

    assert await bounded.pause_or_stop(stop, seconds) is stop_is_set
    assert time.monotonic() - started < 1.0
    _no_task_left_behind()
