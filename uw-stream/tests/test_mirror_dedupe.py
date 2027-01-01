"""Tests for ``mirror_dedupe.MirrorDedupe``, the two-generation redundant-socket dedupe.

The clock is faked at the module boundary (``mirror_dedupe.monotonic``), not
``time.monotonic``, which asyncio's loop also reads. ``t`` in these tests is
seconds since the dedupe was built. What ``OptionTradesHandler`` keys and drops
through it is tested in ``test_option_trades_dedupe.py``, and what ``NetFlowHandler``
does with it in ``test_net_flow_mirror.py``.
"""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

import mirror_dedupe
from handlers.option_trades import OptionTradesHandler
from mirror_dedupe import MIRROR, PRIMARY, MirrorDedupe, MirrorInterval
from state import state

_NAME = "mirrored"
_MESSAGE = "mirrored redundant-socket dedupe"


@pytest.fixture(autouse=True)
def _reset_state():
    state.handlers.clear()
    yield
    state.handlers.clear()


class _Clock:
    """Starts away from zero, so a deadline not offset from the start shows."""

    _START = 1_000.0

    def __init__(self) -> None:
        self.now = self._START

    def __call__(self) -> float:
        return self.now

    def at(self, t: float) -> None:
        self.now = self._START + t

    def stamp(self, t: float) -> float:
        """What the clock reads at ``t``."""
        return self._START + t


@pytest.fixture
def clock(monkeypatch) -> _Clock:
    fake = _Clock()
    monkeypatch.setattr(mirror_dedupe, "monotonic", fake)
    return fake


@pytest.fixture
def mirror(clock) -> MirrorDedupe:
    return MirrorDedupe(_NAME, _MESSAGE)


@pytest.fixture
def info_logs(monkeypatch) -> list[tuple[str, dict]]:
    """Capture ``log.info``: the project logger sets ``propagate=False``."""
    captured: list[tuple[str, dict]] = []

    def _info(msg, *args, **kwargs):
        captured.append((msg, kwargs.get("extra", {})))

    monkeypatch.setattr(mirror_dedupe.log, "info", _info)
    return captured


def test_second_copy_is_a_duplicate_and_counted(mirror):
    assert mirror.is_duplicate("k") is False
    assert mirror.is_duplicate("k") is True

    assert state.handler(_NAME).dupes_dropped == 1


def test_copy_that_lags_across_a_rotation_is_still_a_duplicate(mirror, clock):
    mirror.is_duplicate("k")
    clock.at(61)  # one rotation: "k" is now in the older generation

    assert mirror.is_duplicate("k") is True

    clock.at(122)
    mirror.is_duplicate("other")  # retires the generation "k" is in
    assert "k" not in mirror.previous
    assert state.handler(_NAME).single_copy == 0


def test_key_seen_once_counts_as_a_single_when_retired(mirror, clock):
    mirror.is_duplicate("k")
    clock.at(61)
    mirror.is_duplicate("second")
    assert state.handler(_NAME).single_copy == 0  # not final until retired

    clock.at(122)
    mirror.is_duplicate("third")

    assert state.handler(_NAME).single_copy == 1


def test_stale_rotation_retires_both_generations(mirror, clock):
    mirror.is_duplicate("old")
    clock.at(130)  # a whole period past due

    assert mirror.is_duplicate("new") is False

    assert list(mirror.current) == ["new"]
    assert mirror.previous == {}
    assert state.handler(_NAME).single_copy == 1


# The two bounds the ``DEDUPE_ROTATE_S`` comment states. Rotation runs on calls, so
# each test times its calls to make a rotation as late as it can be and not stale.


@pytest.mark.parametrize(("second_copy_at", "matched"), [(179.75, True), (180.0, False)])
def test_a_copy_can_match_almost_three_periods_after_the_first(
    mirror, clock, second_copy_at, matched
):
    mirror.is_duplicate("k")
    clock.at(119.875)  # the first rotation, all but a whole period late
    mirror.is_duplicate("other")
    clock.at(second_copy_at)

    assert mirror.is_duplicate("k") is matched


def test_a_single_can_be_counted_almost_four_periods_after_its_message(mirror, clock):
    mirror.is_duplicate("k")
    clock.at(119.875)  # "k" moves to the older generation, almost a period late
    mirror.is_duplicate("a")
    assert state.handler(_NAME).single_copy == 0
    clock.at(239.75)  # and is retired by a rotation that is as late again
    mirror.is_duplicate("b")

    assert state.handler(_NAME).single_copy == 1


def test_logs_its_message_with_the_existing_fields_at_the_log_interval(mirror, clock, info_logs):
    mirror.is_duplicate("paired")
    mirror.is_duplicate("paired")
    mirror.is_duplicate("lone")
    clock.at(61)  # a rotation, but the 300 s are not up
    mirror.is_duplicate("later")
    assert info_logs == []

    clock.at(301)
    mirror.is_duplicate("after")

    assert info_logs == [
        (
            _MESSAGE,
            {
                "handler": _NAME,
                "dupes_dropped": 1,
                "dupes_dropped_interval": 1,
                "single_copy": 2,
                "single_copy_interval": 2,
            },
        )
    ]


def test_the_next_line_waits_a_whole_interval_and_reports_only_that_one(mirror, clock, info_logs):
    mirror.is_duplicate("paired")
    mirror.is_duplicate("paired")
    mirror.is_duplicate("lone")
    clock.at(301)  # the first line
    mirror.is_duplicate("second")
    clock.at(362)  # a rotation, but the next 300 s are not up
    for _ in range(3):
        mirror.is_duplicate("third")
    assert len(info_logs) == 1

    clock.at(602)
    mirror.is_duplicate("fourth")

    assert [
        (extra["dupes_dropped_interval"], extra["single_copy_interval"]) for _, extra in info_logs
    ] == [(1, 1), (2, 1)]


async def test_the_option_trades_handler_keeps_its_log_message(clock, info_logs):
    handler = OptionTradesHandler()

    await handler.enqueue({"id": "first"})
    clock.at(301)
    await handler.enqueue({"id": "second"})

    assert [msg for msg, _ in info_logs] == ["option_trades redundant-socket dedupe"]


def test_key_count_is_both_generations(mirror, clock):
    mirror.is_duplicate("a")
    mirror.is_duplicate("b")
    assert mirror.key_count() == 2

    clock.at(61)
    mirror.is_duplicate("c")

    assert (len(mirror.current), len(mirror.previous)) == (1, 2)
    assert mirror.key_count() == 3


# ----------------------------------------------------------------------
# The interval record, and ``observe`` (comparing two sources, dropping none).
# ----------------------------------------------------------------------


@pytest.fixture
def intervals() -> list[MirrorInterval]:
    return []


@pytest.fixture
def recording(clock, intervals) -> MirrorDedupe:
    """A dedupe whose ``on_interval`` keeps each record and adds no log field."""
    return MirrorDedupe(_NAME, _MESSAGE, on_interval=lambda i: intervals.append(i) or {})


def _counts(i: MirrorInterval) -> tuple[int, int, int, int, int, int]:
    return (i.retired, i.matched, i.singles, i.primary_only, i.mirror_only, i.dupes_dropped)


def test_observe_counts_matched_and_one_sided_keys(recording, clock, intervals):
    recording.observe("a", PRIMARY)
    recording.observe("a", MIRROR)
    for _ in range(2):  # a repeat from one source stays one-sided
        recording.observe("b", PRIMARY)
        recording.observe("c", MIRROR)
    clock.at(301)  # a whole period past due: retires all three, and logs
    recording.observe("d", PRIMARY)

    assert _counts(intervals[0]) == (3, 1, 2, 1, 1, 0)
    assert state.handler(_NAME).single_copy == 2
    assert state.handler(_NAME).dupes_dropped == 0

    clock.at(602)
    recording.observe("e", PRIMARY)

    assert _counts(intervals[1]) == (1, 0, 1, 1, 0, 0)  # "d" alone


def test_observe_counts_a_mirror_copy_that_lags_across_a_rotation_as_matched(
    recording, clock, intervals
):
    recording.observe("k", PRIMARY)
    clock.at(61)  # "k" is now in the older generation
    recording.observe("k", MIRROR)
    clock.at(301)
    recording.observe("next", PRIMARY)

    assert _counts(intervals[0]) == (1, 1, 0, 0, 0, 0)


def test_is_duplicate_interval_counts_repeats_as_matched_and_no_sides(recording, clock, intervals):
    for key, copies in (("pair", 2), ("triple", 3), ("lone", 1)):
        for _ in range(copies):
            recording.is_duplicate(key)
    clock.at(301)
    recording.is_duplicate("next")

    assert _counts(intervals[0]) == (3, 2, 1, 0, 0, 3)

    recording.is_duplicate("next")
    clock.at(602)
    recording.is_duplicate("after")

    assert _counts(intervals[1]) == (1, 1, 0, 0, 0, 1)  # the second line reports only its own


def test_on_interval_gets_the_bounds_and_the_oldest_retired_generation(recording, clock, intervals):
    for t in (0, 61, 122, 183, 244):
        clock.at(t)
        recording.is_duplicate(f"k{t}")
    assert intervals == []
    clock.at(305)
    recording.is_duplicate("k305")

    first = intervals[0]
    assert (first.started_at, first.ended_at) == (clock.stamp(0), clock.stamp(305))
    assert first.keys_since == clock.stamp(0)
    assert first.retired == 4

    for t in (366, 427, 488, 549, 610):
        clock.at(t)
        recording.is_duplicate(f"k{t}")

    second = intervals[1]
    assert (second.started_at, second.ended_at) == (clock.stamp(305), clock.stamp(610))
    # The oldest generation it retired began before the previous line.
    assert second.keys_since == clock.stamp(244)
    assert second.retired == 5


def test_an_idle_gap_starts_the_oldest_generation_afresh(recording, clock, intervals):
    recording.is_duplicate("a")
    clock.at(61)
    recording.is_duplicate("b")  # "a"'s generation is the older one
    clock.at(1_000)
    recording.is_duplicate("c")  # both generations retire, and the line goes out

    assert (intervals[0].keys_since, intervals[0].retired) == (clock.stamp(0), 2)

    clock.at(1_061)
    recording.is_duplicate("d")
    clock.at(1_400)
    recording.is_duplicate("e")

    assert intervals[1].keys_since == clock.stamp(1_000)


def test_on_interval_fields_join_the_log_line(clock, info_logs):
    mirror = MirrorDedupe(_NAME, _MESSAGE, on_interval=lambda _i: {"judged": True})
    mirror.is_duplicate("a")
    clock.at(301)
    mirror.is_duplicate("b")

    assert info_logs == [
        (
            _MESSAGE,
            {
                "handler": _NAME,
                "dupes_dropped": 0,
                "dupes_dropped_interval": 0,
                "single_copy": 1,
                "single_copy_interval": 1,
                "judged": True,
            },
        )
    ]


def test_a_raising_callback_still_logs_and_rotates(clock, info_logs, monkeypatch):
    limiter = MagicMock()
    monkeypatch.setattr(mirror_dedupe, "rate_limited_log", limiter)

    def boom(_interval: MirrorInterval) -> dict:
        raise RuntimeError("made-up failure")

    mirror = MirrorDedupe(_NAME, _MESSAGE, on_interval=boom)
    mirror.is_duplicate("a")
    clock.at(301)

    assert mirror.is_duplicate("b") is False

    assert [sorted(extra) for _, extra in info_logs] == [
        [
            "dupes_dropped",
            "dupes_dropped_interval",
            "handler",
            "single_copy",
            "single_copy_interval",
        ]
    ]
    assert mirror._log_at == clock.stamp(601)
    assert list(mirror.current) == ["b"]
    # An error, which reaches Sentry: in net_flow the callback is the mismatch alarm.
    limiter.error.assert_called_once()
    limiter.warning.assert_not_called()
    error = limiter.error.call_args.kwargs
    assert (error["scope"], error["kind"], error["key"]) == (
        "mirror_dedupe",
        "interval_callback_failed",
        _NAME,
    )
    assert error["message"] == "mirror dedupe interval callback failed"
    assert error["extra"] == {"handler": _NAME, "err": "RuntimeError('made-up failure')"}


async def test_option_trades_log_fields_unchanged_without_a_callback(clock, info_logs):
    handler = OptionTradesHandler()

    await handler.enqueue({"id": "first"})
    clock.at(301)
    await handler.enqueue({"id": "second"})

    assert [sorted(extra) for _, extra in info_logs] == [
        [
            "dupes_dropped",
            "dupes_dropped_interval",
            "handler",
            "single_copy",
            "single_copy_interval",
        ]
    ]
