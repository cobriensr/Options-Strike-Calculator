"""Which of UW's IV feeds have just gone quiet.

The IV channels (``SNAPSHOT_FAMILIES``) ride a socket with other channels, and the socket
rules (``stuck_sockets``) keep one clock a socket, so they cannot tell that one of them has
stopped. The clock here is each channel's rows (``ChannelMetrics.last_row_at``), not
frames: frames whose field UW renamed keep arriving and make none.

A channel is quiet when ``IV_SILENT_S`` has passed since the latest of the session's open,
the process start and the channel's last row. It is judged only from the open to the close
of a trading day (``market_calendar.session_bounds``), and reported once per ET date.
``subscription_watchdog`` calls this from its loop and sends the event.

The record of what has been reported is in memory, one per process: a restart in the
session (a redeploy is one) can report a channel that is still quiet a second time, once
``IV_SILENT_S`` (15 minutes) has passed since the new process started.

No I/O and no clock reads: the caller passes both clocks. The only thing changed is the
caller's ``alerted``.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from datetime import date, datetime
from zoneinfo import ZoneInfo

import market_calendar
from config import SNAPSHOT_FAMILIES
from state import ChannelMetrics

# A channel with no row for this long, inside the session, is quiet.
IV_SILENT_S = 900.0

_ET = ZoneInfo("America/New_York")


def row_stamps(
    configured: Iterable[str], channels: Mapping[str, ChannelMetrics]
) -> dict[str, float | None]:
    """Each configured channel's ``last_row_at``, None if it has made no row.

    Reads ``channels`` without creating entries.
    """
    return {
        channel: None if (metrics := channels.get(channel)) is None else metrics.last_row_at
        for channel in configured
    }


def newly_silent(
    configured: Iterable[str],
    stamps: Mapping[str, float | None],
    *,
    now_utc: datetime,
    now_mono: float,
    started_at: datetime,
    alerted: dict[str, date],
) -> list[tuple[str, float]]:
    """The IV channels that have just gone quiet, as (channel, silent seconds) pairs.

    ``stamps`` holds ``last_row_at`` values, on the same monotonic clock as ``now_mono``.
    ``started_at`` is the process start, UTC-aware. Only ``configured`` channels of a
    ``SNAPSHOT_FAMILIES`` family are judged, in their configured order. Each one returned
    is marked in ``alerted`` with the ET date and not returned again on that date, so
    ``alerted`` stays bounded to the configured channels. Empty outside the session: from
    the open up to, not including, the close.
    """
    day = now_utc.astimezone(_ET).date()
    bounds = market_calendar.session_bounds(day)
    if bounds is None:
        return []
    opens, closes = bounds
    if not opens <= now_utc < closes:
        return []
    since_open_or_start = (now_utc - max(opens, started_at)).total_seconds()

    newly: list[tuple[str, float]] = []
    for channel in configured:
        if channel.split(":", 1)[0] not in SNAPSHOT_FAMILIES or alerted.get(channel) == day:
            continue
        stamp = stamps.get(channel)
        silent_s = since_open_or_start
        if stamp is not None:
            silent_s = min(silent_s, now_mono - stamp)
        if silent_s >= IV_SILENT_S:
            alerted[channel] = day
            newly.append((channel, silent_s))
    return newly
