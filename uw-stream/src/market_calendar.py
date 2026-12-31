"""The trading session, the window in which option trades must be flowing, and the
window in which a futures feed is expected.

``session_bounds`` gives the regular session of one date: the 09:30 ET open and the
close, as UTC instants, or None on a weekend or a closure. The close is 16:00 ET, or
13:00 ET on an early-close day. It is the one place the regular session's rules live,
and it is for the rollups that sum a day's ticks, which need to know where a session
begins and ends.

``stuck_sockets`` alerts when every copy of a trade feed has gone silent (pipeline
diagnostics, Task 7). That is only an alarm inside the hours when trades arrive, so
it asks ``in_trade_window``, which is the session with a margin at each end: from
one minute after the open (09:31 ET) up to, but not including, one minute before the
close. Both margins are deliberate: the minute after the open lets trading start, and
the minute before the close stays clear of the equity options' 16:00 close, after
which the shard that carries them has no trades.

The reconnect storm alert (``connector``) asks ``feed_window_start``, so it pages only
while the CME equity futures session is on, and counts only reconnects since that
session opened. The session of a trade date runs from 17:00 CT on the evening before
it to 16:00 CT on it, 12:15 CT on a date in ``EARLY_CLOSE_DATES``. A date in
``MARKET_CLOSED_DATES`` has none, though CME runs a short session on some NYSE
holidays (MLK Day, for one): a storm then is logged and pages nobody. The design
accepts that.

The two collections are a copy of ``src/data/marketHours.ts`` (the daemon has no
other calendar and no way to read the TypeScript at runtime).
``tests/test_market_calendar.py`` reads that file and fails when the copies
differ, so an edit to one has to go to the other. A holiday that is in neither
list reads as a trading day, and the silent-feed alert would fire once for it: the TS
file's own test forces a yearly update, and the parity test carries it here.

Pure: no I/O, no state. A date in both lists counts as closed, as ``isHalfDay``
treats it in TypeScript.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, date, datetime, time, timedelta
from types import MappingProxyType
from zoneinfo import ZoneInfo

_ET = ZoneInfo("America/New_York")
_CT = ZoneInfo("America/Chicago")

# The futures session of a trade date, in CT wall clock time: it opens on the evening
# before, and closes on the date itself, earlier on a half day.
_FUTURES_OPEN_CT = time(17, 0)
_FUTURES_CLOSE_CT = time(16, 0)
_FUTURES_EARLY_CLOSE_CT = time(12, 15)
# A session opens at 17:00 CT, so seven hours on puts all of it on its trade date.
_TRADE_DATE_OFFSET = timedelta(hours=7)

# The regular session opens at this ET time.
_SESSION_OPEN_ET = time(9, 30)
# The trade window starts this long after the open: the minute lets trading start.
_OPEN_LEAD = timedelta(minutes=1)
# The window ends this long before the close.
_CLOSE_MARGIN = timedelta(minutes=1)
_FULL_DAY_CLOSE_HOUR_ET = 16

# NYSE full-day closures, as ISO dates. Copied from MARKET_CLOSED_DATES in
# src/data/marketHours.ts.
MARKET_CLOSED_DATES: frozenset[str] = frozenset(
    {
        # 2025
        "2025-04-18",  # Good Friday
        "2025-05-26",  # Memorial Day
        "2025-06-19",  # Juneteenth
        "2025-07-04",  # Independence Day
        "2025-09-01",  # Labor Day
        "2025-11-27",  # Thanksgiving
        "2025-12-25",  # Christmas
        # 2026
        "2026-01-01",  # New Year's Day
        "2026-01-19",  # MLK Day
        "2026-02-16",  # Presidents Day
        "2026-04-03",  # Good Friday
        "2026-05-25",  # Memorial Day
        "2026-06-19",  # Juneteenth
        "2026-07-03",  # Independence Day (observed)
        "2026-09-07",  # Labor Day
        "2026-11-26",  # Thanksgiving
        "2026-12-25",  # Christmas
        # 2027
        "2027-01-01",  # New Year's Day
        "2027-01-18",  # MLK Day
        "2027-02-15",  # Washington's Birthday
        "2027-03-26",  # Good Friday
        "2027-05-31",  # Memorial Day
        "2027-06-18",  # Juneteenth (observed)
        "2027-07-05",  # Independence Day (observed)
        "2027-09-06",  # Labor Day
        "2027-11-25",  # Thanksgiving
        "2027-12-24",  # Christmas (observed)
        # 2028
        "2028-01-17",  # MLK Day
        "2028-02-21",  # Washington's Birthday
        "2028-04-14",  # Good Friday
        "2028-05-29",  # Memorial Day
        "2028-06-19",  # Juneteenth
        "2028-07-04",  # Independence Day
        "2028-09-04",  # Labor Day
        "2028-11-23",  # Thanksgiving
        "2028-12-25",  # Christmas
    }
)

# NYSE early-close days: ISO date -> close hour in ET (24 h). Copied from
# EARLY_CLOSE_DATES in src/data/marketHours.ts.
EARLY_CLOSE_DATES: Mapping[str, int] = MappingProxyType(
    {
        "2025-07-03": 13,  # Day before July 4th
        "2025-11-28": 13,  # Black Friday
        "2025-12-24": 13,  # Christmas Eve
        "2026-11-27": 13,  # Black Friday
        "2026-12-24": 13,  # Christmas Eve
        "2027-11-26": 13,  # Black Friday
        "2028-07-03": 13,  # Day before Independence Day
        "2028-11-24": 13,  # Black Friday
    }
)


def session_bounds(day: date) -> tuple[datetime, datetime] | None:
    """The regular session of ``day``, an ET calendar date, as (open, close) in UTC.

    The open is 09:30 ET and the close 16:00 ET, or the hour in
    ``EARLY_CLOSE_DATES`` on a half day. None on a weekend or a date in
    ``MARKET_CLOSED_DATES``; a date in both lists counts as closed. Both instants
    are UTC-aware, built from Eastern wall clock times, so daylight saving needs no
    handling here.

    ``day`` must be a plain date: a ``datetime`` raises ``TypeError``. A datetime is
    a ``date`` too, but its ISO form is a timestamp that misses every table lookup,
    so a holiday would get bounds. Pass ``.date()`` of the Eastern time.
    """
    if isinstance(day, datetime):
        raise TypeError(f"session_bounds takes a date, not a datetime: pass .date() ({day!r})")
    iso = day.isoformat()
    if day.weekday() >= 5 or iso in MARKET_CLOSED_DATES:
        return None
    close_hour = EARLY_CLOSE_DATES.get(iso, _FULL_DAY_CLOSE_HOUR_ET)
    open_et = datetime.combine(day, _SESSION_OPEN_ET, tzinfo=_ET)
    close_et = datetime.combine(day, time(close_hour), tzinfo=_ET)
    return open_et.astimezone(UTC), close_et.astimezone(UTC)


def in_trade_window(now_utc: datetime) -> bool:
    """Whether ``now_utc`` (a UTC-aware instant) is inside the trade window.

    True on a trading day from one minute after the open (09:31 ET) up to, not
    including, one minute before the close (15:59 ET, or 12:59 ET on an early-close
    day). The session itself, and so every calendar rule, comes from
    ``session_bounds``.
    """
    et = now_utc.astimezone(_ET)  # the same instant; the date on it is the Eastern date
    bounds = session_bounds(et.date())
    if bounds is None:
        return False
    open_utc, close_utc = bounds
    return open_utc + _OPEN_LEAD <= et < close_utc - _CLOSE_MARGIN


def _trade_date(now_utc: datetime) -> date:
    """The CME trade date of ``now_utc``: the CT date of the instant plus seven hours.

    The same rule as ``futures_front_month.trade_date``, which this module cannot
    import: scripts load it by path, so it stays standard library only. A test holds
    the two equal.
    """
    return (now_utc.astimezone(UTC) + _TRADE_DATE_OFFSET).astimezone(_CT).date()


def feed_window_start(now_utc: datetime) -> datetime | None:
    """When the futures session around ``now_utc`` opened, or None when none is on.

    The session of trade date D runs from 17:00 CT on D - 1 up to, not including,
    16:00 CT on D, or 12:15 CT when D is in ``EARLY_CLOSE_DATES``. None between
    sessions (the daily break, the weekend) and for a D that is a weekend day or in
    ``MARKET_CLOSED_DATES``. The open is UTC-aware, built from the Chicago wall
    clock, so daylight saving needs no handling here.

    Raises ValueError for a naive datetime, which would otherwise be read as the
    machine's local time.
    """
    if now_utc.tzinfo is None:
        raise ValueError(f"feed_window_start needs a timezone-aware datetime, got {now_utc!r}")
    day = _trade_date(now_utc)
    iso = day.isoformat()
    if day.weekday() >= 5 or iso in MARKET_CLOSED_DATES:
        return None
    close = _FUTURES_EARLY_CLOSE_CT if iso in EARLY_CLOSE_DATES else _FUTURES_CLOSE_CT
    open_ct = datetime.combine(day - timedelta(days=1), _FUTURES_OPEN_CT, tzinfo=_CT)
    close_ct = datetime.combine(day, close, tzinfo=_CT)
    if not open_ct <= now_utc < close_ct:
        return None
    return open_ct.astimezone(UTC)
