"""The overnight window, so Neon can suspend while the futures handlers hold rows.

Between 18:00 and 05:00 CT (America/Chicago, DST-aware) the futures handlers keep
what they would write and write it once an hour, at minute 3. The compute wakes
for a moment at each slot and suspends again; between slots nothing touches it.

Mirror: ``api/_lib/futures-night.ts`` holds the same 18:00 start for the snapshot
cron. The two windows differ by design: this one ends at 05:00 CT, the cron's at
05:05, because the 05:00 cron run would race the last night write here, which
comes due at 05:00.

CT's UTC offset is a whole number of hours (-5 or -6), so a CT ``HH:03`` and a UTC
``HH:03`` are the same instant: the slot is the same on either clock.

Callers read the time as ``night_window.now()`` through the module, never
``from night_window import now``: tests monkeypatch it, and a name bound at import
would keep the real clock.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Final
from zoneinfo import ZoneInfo

NIGHT_START_HOUR_CT: Final = 18
NIGHT_END_HOUR_CT: Final = 5
WRITE_MINUTE: Final = 3

_CT: Final = ZoneInfo("America/Chicago")


def now() -> datetime:
    """The current instant, timezone-aware UTC."""
    return datetime.now(UTC)


def is_night(at: datetime) -> bool:
    """True when ``at`` is in [18:00, 05:00) CT. ``at`` must be timezone-aware."""
    hour = at.astimezone(_CT).hour
    return hour >= NIGHT_START_HOUR_CT or hour < NIGHT_END_HOUR_CT


def next_slot_after(at: datetime) -> datetime:
    """The first ``HH:03:00`` strictly after ``at``, in UTC. ``at`` must be timezone-aware.

    On the night DST ends, 01:00-02:00 CT happens twice and every UTC hour still
    has its slot: this answers in UTC, so the second 01:03 is simply the next hour.
    """
    at_utc = at.astimezone(UTC)
    slot = at_utc.replace(minute=WRITE_MINUTE, second=0, microsecond=0)
    if slot <= at_utc:
        slot += timedelta(hours=1)
    return slot
