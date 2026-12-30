"""Drop the second copy of a message that two redundant sockets both deliver.

A channel joined on a second, mirror socket delivers every message twice.
``MirrorDedupe`` keeps the keys it has seen in two generations of dicts and
rotates them lazily, on the first call after the period is up: no timer task.
It counts the second copies it reports (``dupes_dropped``) and, as generations
retire, the keys only one socket delivered (``single_copy``), both on the
handler's ``state`` row, and logs them. The caller builds the key.
"""

from __future__ import annotations

from collections.abc import Hashable
from time import monotonic

from logger_setup import log
from state import state

# A key is remembered for at least this many seconds: at most about twice that
# under steady calls, and just under three times when sparse calls run a
# rotation late.
DEDUPE_ROTATE_S = 60.0
# How often the counters go to the log (checked at each rotation, so the real
# cadence is 5-6 minutes under traffic and nothing is logged in a quiet market).
DEDUPE_LOG_INTERVAL_S = 300.0


class MirrorDedupe:
    """The keys of one handler's recent messages, in a current and a previous generation.

    ``name`` is the handler's, for its counters and the log's ``handler`` field;
    ``log_message`` is the text of the interval log line.
    """

    def __init__(self, name: str, log_message: str) -> None:
        self._name = name
        self._log_message = log_message
        # Keys seen in the current / previous generation, each mapped to the
        # number of copies seen so far (1 = one socket delivered it so far).
        self.current: dict[Hashable, int] = {}
        self.previous: dict[Hashable, int] = {}
        now = monotonic()
        self._rotate_at = now + DEDUPE_ROTATE_S
        self._log_at = now + DEDUPE_LOG_INTERVAL_S
        # What the last log line already reported, for its interval figures.
        self._logged_dupes = 0
        self._logged_singles = 0

    def key_count(self) -> int:
        """Keys held across both generations: what the dedupe costs in memory right now."""
        return len(self.current) + len(self.previous)

    def is_duplicate(self, key: Hashable) -> bool:
        """Record ``key``; True if a copy of it has been seen already."""
        now = monotonic()
        if now >= self._rotate_at:
            self._rotate(now)

        copies = self.current.get(key)
        if copies is not None:
            self.current[key] = copies + 1
        else:
            copies = self.previous.get(key)
            if copies is None:
                self.current[key] = 1
                return False
            # The mirror can lag the first copy across a rotation. Count the
            # copy where the key lives so it is not retired as a single.
            self.previous[key] = copies + 1
        state.handler(self._name).dupes_dropped += 1
        return True

    def _rotate(self, now: float) -> None:
        """Retire the older generation; the current one becomes the older one.

        Keys seen once in a retired generation add to ``single_copy``: one
        socket missed that message. A rotation due for a whole period or more
        (no calls for a while) retires the current generation too, so nothing
        from before such a gap is matched against.
        """
        stale = now - self._rotate_at >= DEDUPE_ROTATE_S
        singles = _count_singles(self.previous)
        if stale:
            singles += _count_singles(self.current)
            self.previous = {}
        else:
            self.previous = self.current
        self.current = {}
        self._rotate_at = now + DEDUPE_ROTATE_S
        metrics = state.handler(self._name)
        metrics.single_copy += singles
        if now >= self._log_at:
            log.info(
                self._log_message,
                extra={
                    "handler": self._name,
                    "dupes_dropped": metrics.dupes_dropped,
                    "dupes_dropped_interval": metrics.dupes_dropped - self._logged_dupes,
                    "single_copy": metrics.single_copy,
                    "single_copy_interval": metrics.single_copy - self._logged_singles,
                },
            )
            self._logged_dupes = metrics.dupes_dropped
            self._logged_singles = metrics.single_copy
            self._log_at = now + DEDUPE_LOG_INTERVAL_S


def _count_singles(generation: dict[Hashable, int]) -> int:
    """Keys of a retired generation that only one socket delivered."""
    return sum(1 for copies in generation.values() if copies == 1)
