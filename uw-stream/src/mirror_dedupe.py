"""Drop the second copy of a message that two redundant sockets both deliver.

A channel joined on a second, mirror socket delivers every message twice.
``MirrorDedupe`` keeps the keys it has seen in two generations of dicts and
rotates them lazily, on the first call after the period is up: no timer task.
It counts the second copies it reports (``dupes_dropped``) and, as generations
retire, the keys only one socket delivered (``single_copy``), both on the
handler's ``state`` row, and logs them. The caller builds the key.

``is_duplicate`` counts each key's copies, whichever socket sent them.
``observe`` is told which socket did and drops nothing, for comparing the two.
At each log line an ``on_interval`` callback gets a ``MirrorInterval`` of what
retired since the line before, and adds fields to the line.
"""

from __future__ import annotations

from collections.abc import Callable, Hashable
from dataclasses import dataclass
from time import monotonic

from logger_setup import log, rate_limited_log
from state import state

# A generation's period in seconds. Rotation runs on the first call once it is due,
# never on a timer, so how long a key lasts depends on the calls:
# - a later copy is still matched for at least 60 s, and never 180 s or more after
#   the first (about 120 s at most while calls are steady);
# - a key only one socket delivered is counted when it retires: about 120 s after
#   it at most while calls are steady, under 240 s while each rotation runs less
#   than 60 s late, and otherwise at whatever call finally retires it.
DEDUPE_ROTATE_S = 60.0
# How often the counters go to the log (checked at each rotation, so the real
# cadence is 5-6 minutes under traffic and nothing is logged in a quiet market).
DEDUPE_LOG_INTERVAL_S = 300.0

# The two sources ``observe`` is told of, as the bits of a key's mask: the socket
# whose copies are used, and its mirror.
PRIMARY = 1
MIRROR = 2


@dataclass(frozen=True)
class MirrorInterval:
    """What the generations retired between two log lines held, for ``on_interval``.

    Times are ``monotonic()``. ``started_at`` is the line before (at first, when the
    dedupe was built), ``ended_at`` the rotation writing this one, and ``keys_since``
    when the oldest generation retired in the interval began: no key counted here was
    seen before it. The counts are of keys retired in the interval, except
    ``dupes_dropped``, the second copies reported in it. A key is ``matched`` when both
    sources delivered it (for ``is_duplicate``, when it came twice or more), and one of
    the ``singles`` otherwise; ``primary_only`` and ``mirror_only`` split those by
    source, and stay 0 for ``is_duplicate``.
    """

    started_at: float
    ended_at: float
    keys_since: float
    retired: int
    singles: int
    matched: int
    primary_only: int
    mirror_only: int
    dupes_dropped: int


class MirrorDedupe:
    """The keys of one handler's recent messages, in a current and a previous generation.

    ``name`` is the handler's, for its counters and the log's ``handler`` field;
    ``log_message`` is the text of the interval log line. ``on_interval`` is called
    before each line is written, and the dict it returns is added to the line.

    One instance takes ``is_duplicate`` calls or ``observe`` calls, never both.
    """

    def __init__(
        self,
        name: str,
        log_message: str,
        on_interval: Callable[[MirrorInterval], dict] | None = None,
    ) -> None:
        self._name = name
        self._log_message = log_message
        self._on_interval = on_interval
        # Keys seen in the current / previous generation. For ``is_duplicate`` each
        # maps to the number of copies seen so far (1 = one socket delivered it so
        # far), for ``observe`` to the mask of the sources that delivered it.
        self.current: dict[Hashable, int] = {}
        self.previous: dict[Hashable, int] = {}
        # True from the first ``observe`` call: which of the two a value is.
        self._by_source = False
        now = monotonic()
        # When each generation began.
        self._current_since = now
        self._previous_since = now
        self._rotate_at = now + DEDUPE_ROTATE_S
        self._log_at = now + DEDUPE_LOG_INTERVAL_S
        # What the last log line already reported, for its interval figures.
        self._logged_dupes = 0
        self._logged_singles = 0
        self._logged_at = now
        # The next line's interval: when the oldest generation it can retire began,
        # and what the generations retired so far held.
        self._keys_since = now
        self._retired = 0
        self._matched = 0
        self._primary_only = 0
        self._mirror_only = 0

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

    def observe(self, key: Hashable, source: int) -> None:
        """Record that ``source`` (``PRIMARY`` or ``MIRROR``) delivered ``key``; drop nothing."""
        self._by_source = True
        now = monotonic()
        if now >= self._rotate_at:
            self._rotate(now)

        if key not in self.current and key in self.previous:
            # A lagging copy is marked where the key lives, as in ``is_duplicate``.
            self.previous[key] |= source
        else:
            self.current[key] = self.current.get(key, 0) | source

    def _rotate(self, now: float) -> None:
        """Retire the older generation; the current one becomes the older one.

        Keys of a retired generation that only one socket delivered add to
        ``single_copy``: the other missed that message. A rotation due for a whole
        period or more (no calls for a while) retires the current generation too,
        so nothing from before such a gap is matched against.
        """
        stale = now - self._rotate_at >= DEDUPE_ROTATE_S
        singles = self._retire(self.previous)
        if stale:
            singles += self._retire(self.current)
            self.previous = {}
            self._previous_since = now
        else:
            self.previous = self.current
            self._previous_since = self._current_since
        self.current = {}
        self._current_since = now
        self._rotate_at = now + DEDUPE_ROTATE_S
        state.handler(self._name).single_copy += singles
        if now >= self._log_at:
            self._log(now)

    def _retire(self, generation: dict[Hashable, int]) -> int:
        """Add a retiring generation to the interval; return its one-socket keys."""
        if self._by_source:
            primary_only = sum(1 for mask in generation.values() if mask == PRIMARY)
            mirror_only = sum(1 for mask in generation.values() if mask == MIRROR)
            self._primary_only += primary_only
            self._mirror_only += mirror_only
            singles = primary_only + mirror_only
        else:
            singles = _count_singles(generation)
        self._retired += len(generation)
        self._matched += len(generation) - singles
        return singles

    def _log(self, now: float) -> None:
        """Write the interval's line, with what ``on_interval`` adds to it.

        The books are closed first, so a callback that raises loses only its fields.
        It is reported as an error, which sends a Sentry event: net_flow's callback
        is its copy-mismatch alarm.
        """
        metrics = state.handler(self._name)
        dupes = metrics.dupes_dropped - self._logged_dupes
        extra = {
            "handler": self._name,
            "dupes_dropped": metrics.dupes_dropped,
            "dupes_dropped_interval": dupes,
            "single_copy": metrics.single_copy,
            "single_copy_interval": metrics.single_copy - self._logged_singles,
        }
        interval = MirrorInterval(
            started_at=self._logged_at,
            ended_at=now,
            keys_since=self._keys_since,
            retired=self._retired,
            singles=self._retired - self._matched,
            matched=self._matched,
            primary_only=self._primary_only,
            mirror_only=self._mirror_only,
            dupes_dropped=dupes,
        )
        self._logged_dupes = metrics.dupes_dropped
        self._logged_singles = metrics.single_copy
        self._logged_at = now
        self._log_at = now + DEDUPE_LOG_INTERVAL_S
        # The generation the rotation just kept is the next one to retire.
        self._keys_since = self._previous_since
        self._retired = self._matched = self._primary_only = self._mirror_only = 0

        if self._on_interval is not None:
            try:
                extra.update(self._on_interval(interval))
            except Exception as exc:
                rate_limited_log.error(
                    scope="mirror_dedupe",
                    kind="interval_callback_failed",
                    message="mirror dedupe interval callback failed",
                    extra={"handler": self._name, "err": repr(exc)},
                    key=self._name,
                )
        log.info(self._log_message, extra=extra)


def _count_singles(generation: dict[Hashable, int]) -> int:
    """Keys of a retired ``is_duplicate`` generation that only one socket delivered."""
    return sum(1 for copies in generation.values() if copies == 1)
