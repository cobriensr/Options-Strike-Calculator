"""Tests for ``mirror_dedupe.MirrorDedupe``, the two-generation redundant-socket dedupe.

The clock is faked at the module boundary (``mirror_dedupe.monotonic``), not
``time.monotonic``, which asyncio's loop also reads. ``t`` in these tests is
seconds since the dedupe was built. What ``OptionTradesHandler`` keys and drops
through it is tested in ``test_option_trades_dedupe.py``.
"""

from __future__ import annotations

import pytest

import mirror_dedupe
from handlers.option_trades import OptionTradesHandler
from mirror_dedupe import MirrorDedupe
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
