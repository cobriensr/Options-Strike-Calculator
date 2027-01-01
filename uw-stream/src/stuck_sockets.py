"""Alert on, and reconnect, a trade socket that is up but delivers no trades, and every copy of a silent trade feed.

Every ``option_trades:<TICKER>`` channel is joined on two sockets, a twin pair
(``conn0``/``conn7``, ``conn1``/``conn8``), and the dedupe keeps one copy of each
trade. The twin-silence warning (``socket_stats``) is only checked when a trade
frame ends a gap, so a socket that stays connected and never receives another
trade frame raised nothing. The subscription watchdog looks only at a trade socket's
``subscribed`` flags, and ``/healthz`` uses the global ``last_message_ts``, which
the other sockets keep fresh. The only sign was one shard's ``trade_frames: 0`` in
the minute line next to a non-zero twin, and the backup stayed lost until someone
read it. The owner chose alert and reconnect (2026-11-14). The twin is connected
(``find_stuck`` checks) and carries every trade during the reconnect, about 2 s,
so a false alarm costs nothing.

``run_stuck_socket_watchdog`` wakes every ``STUCK_CHECK_INTERVAL_S`` and asks
``socket_stats.find_stuck`` which shards are stuck: connected with a connected
twin, no trade frame for ``STUCK_S`` (from the session start if the session has had
none) while the twin received ``STUCK_TWIN_MIN_FRAMES`` or more in that time. Per
stuck shard it keeps one *incident*, open from the check that first found the
shard stuck until a trade frame arrives:

* **Open.** One Sentry warning, ``uw-stream trade socket stuck``, with the
  numbers measured.
* **Force.** ``Connector.force_reconnect`` drops the socket, and ``run`` reconnects
  and re-joins every channel. It returns whether it acted; only a call that did
  counts (a no-op, with the receive loop not running, leaves no line, no count and
  no cooldown, and the next pass tries again). At most one per shard per
  ``FORCED_RECONNECT_COOLDOWN_S`` (300 s), counted across incidents and shared with
  the silent-feed rule below (``_Watch.last_forced_at``). That is at most 12 an hour
  per stuck shard. The reconnect storm alert fires at 5 per shard
  an hour (45 with 9 shards), only while a futures feed is expected and counting
  nothing from before that feed window opened (``connector._maybe_alert_storm``);
  forced reconnects count towards it like any other.
  Two stuck shards make 24 an hour at most, one from each pair. The four
  trade shards (two pairs) can alternate, a different one of each pair stuck from
  hour to hour, and then forced reconnects alone reach 48 an hour, over the 45: the
  storm alert can fire for them, and it is then telling the truth.
* **Escalate, once.** If the shard is found stuck again at a later check while the
  incident has a forced reconnect on record, one Sentry error, ``uw-stream trade
  socket still stuck after a forced reconnect``. The new session counts its gap
  from its own start, so after a reconnect that took this is 60 s or more later.
  A fresh session that is not stuck yet is not escalated, and nor is an incident
  that has not forced yet (the cooldown from an earlier incident is still
  running): the first event already told the owner.
* **Alert floor.** At most one Sentry event per shard per
  ``FORCED_RECONNECT_COOLDOWN_S``, opening or escalation alike. A socket that
  delivers one trade frame between 60 s silences opens a new incident about every
  65 s, and without the floor each would send a warning: 55 an hour. With it, 12 an
  hour at most. An event the floor holds back logs ``stuck trade socket alert held
  back`` instead, once per incident and event. Either kind stays due: it goes out
  at the first check after the floor lifts at which the shard is stuck, if the
  incident is still open (a silence that opens within 300 s of an earlier alert
  still reaches Sentry; one that ended first sends nothing). The opening event goes
  first, and the escalation waits behind it. So in the usual run the escalation
  follows the opening event by about 5 min, not by about 1 min: the 60 s after a
  reconnect is always inside the floor.
* **End.** When the shard's ``last_trade_at`` is later than the incident's start,
  a trade frame arrived. A line logs the duration (to the check that saw it) and
  the forced reconnects. A later stick opens a new incident.

A pass is skipped when its own sleep overran by ``LOOP_LAG_FLAG_S`` or more. After
a loop stall the first socket to resume drains its backlog before its twin's task
runs, so the twin can look stuck for one pass; the minute line's loop lag covers
the stall itself. ``main._shutdown`` cancels and awaits this task before it
cancels the connectors: cancelled connectors leave ``state.connections`` true and
their last trade frame frozen, which a watchdog still running would read as a
stuck socket.

**Every copy silent (pipeline diagnostics, Tasks 7 and 8).** The twin comparison
cannot see both copies of a feed stop at once (each one's twin then shows no trade
frames), nor a deployment with no twins (``WS_REDUNDANT_OPTION_TRADES=false``). The
same pass also watches each *trade group*: a primary trade shard with its twin, or,
with no twins, a trade shard alone (a trade shard is a connector with an
``option_trades:`` channel). Per group it keeps a high-water mark, the latest
``last_trade_at`` seen on any of its sockets. ``session_start`` clears
``last_trade_at`` at every reconnect, so the mark lives here, and starts at the
group's first pass. It is read once per check, so it is exact to within one check
(5 s). A group is silent when ``market_calendar.in_trade_window`` holds and the
mark is ``GROUP_SILENT_S`` or more old. Then, per incident:

* **Open.** One warning log line and one Sentry error, ``uw-stream option trades
  silent on every copy``, with the group's shards, each one's connected flag, the
  seconds since the last trade, whether the group has a twin and
  ``forced_reconnects``.
* **Force (Task 8).** At every check while the incident is open, the opening pass
  included, each of the group's shards that is connected (``state.connections``) is
  forced to reconnect with reason ``FORCED_REASON_SILENT_FEED``, unless it was forced
  within ``FORCED_RECONNECT_COOLDOWN_S``. That cooldown is per shard and is the
  stuck rule's own (``_Watch.last_forced_at``, ruling R36): one forced reconnect per
  shard per 5 min across both rules. The bookkeeping is ``_force_shard``'s, and the
  same as for a stuck shard: a call that acted stamps the cooldown and is counted
  and logged (``forcing reconnect of a silent trade feed``); one that did nothing
  leaves no trace and is tried again at the next check; one that raised stamps the
  cooldown only, and the group's guard logs the error. A shard that is not connected
  is skipped, since its ``run`` loop is already reconnecting it. Both copies are
  forced in the same pass: the feed is silent on both, so nothing is lost during
  the reconnect, about 2 s. Nothing is forced once the incident has ended or outside
  the window. The cadence is the stuck rule's, with no cap (ruling R35): 24 an hour
  for one silent group, 48 for both, over the storm alert's 45. The event goes out
  before the reconnects of the same pass. There is no kill switch (ruling R7).
* **Escalate, once (Task 8, ruling R37).** If the incident is still open at a check
  ``GROUP_SILENT_S`` or more after its first forced reconnect, one more Sentry
  error, ``uw-stream option trades still silent after a forced reconnect``, with
  the opening's context. The fresh sessions joined and delivered no trade for 60 s,
  so the cause is not on our sockets (a UW-side fault, a market-wide halt, or a
  holiday missing from both calendars). With no forced reconnect yet it waits.
* **Alert floor.** The same floor as the shard events, with its own clock per
  group (``_claim_floor``): at most one Sentry event per group per
  ``FORCED_RECONNECT_COOLDOWN_S``, opening or escalation alike. A feed that leaks one
  trade between 60 s silences would otherwise send one about every 65 s. A
  held-back event logs ``option trades silent alert held back`` once, the incident is
  open all the same, and the event stays due: it goes out at the first check after
  the floor lifts if the feed is still silent. The opening goes first and the
  escalation waits behind it, so with a first force at the opening the escalation
  goes out about 5 min after it, with the second forced reconnects.
* **End.** When the mark moves past the incident's start: ``option trades resumed``,
  with the duration and ``forced_reconnects``.

A change of the trade window ends incidents (``_end_for_window``), each with a log
line. A silent-group incident ends on either change. A stuck-shard incident ends
only when the window opens, and only if it is older than ``STUCK_S``. It ends only
when a trade frame arrives otherwise, so one for a socket that stays stuck through
the close would carry overnight and the next session would start with no new alert:
the open ends it, and the stick alerts afresh. The close must leave it alone. The
twin still streams for 15 minutes after it (the index options trade to 16:15 ET),
so ending it there would find the shard stuck again in the same pass and send a
duplicate pair of events. An incident opened in the minute before 09:31 is younger
than ``STUCK_S`` at the open, belongs to the session and keeps its escalation. The
stuck-shard checks do not depend on the window, and a failure reading it (logged,
``kind="window"``) skips only the group check, so a wrong calendar cannot switch
them off.

**A non-trade socket that goes quiet or stays down (Tier 2b, Phase 3).** The rules
above watch trade sockets only. The shard rule judges every connector with no
``option_trades:`` channel that is not Periscope-only (``_in_scope``, read from the
channels; today the gex_strike_expiry and net_flow sockets, ``conn2`` to ``conn5``).
Periscope-only sockets heal themselves through the handler's own reconnect. It runs
last in a pass, from ``SHARD_WATCH_AFTER_OPEN`` (15 min) after the session's open to
its close (``market_calendar.session_bounds``; this is not the trade window). Each
shard has two alarms, armed or fired for the current outage (``_ShardState``):

* **Silent.** Connected, and ``SHARD_SILENT_S`` or more with no *data frame* on any of
  its channels that counts (``_newest_data``): on a socket that also holds another
  family, the IV channels (``SNAPSHOT_FAMILIES``) don't, since their frames would keep
  its clock fresh after net_flow stopped. Of the channels left, on a socket that also
  holds one no other socket holds, those another socket holds too don't either: the
  stamp is per channel name, so the other socket's copies would keep this clock fresh
  after this socket went quiet. A data frame is one ``Router.dispatch``
  passes on: not a join ack, not an ``{"error": ...}`` payload
  (``ChannelMetrics.last_data_at``, monotonic). The shard's clock is the newest of
  that stamp, the watch start and the session start, so a reconnect restarts it, and
  a shard dead since before the open is judged at the first check inside the window.
  A shard judged silent gets its one forced reconnect (``FORCED_REASON_SILENT_SHARD``,
  under the cooldown ``_force_shard`` shares with the other rules: a cooldown or a
  no-op leaves it for a later check), then one Sentry warning,
  ``uw-stream socket silent: <shards>``, which says whether
  the reconnect acted. Nothing more of either until data frames resume: the alarm
  re-arms when the newest data stamp is later than the check that judged it. The
  floored clock must not decide that. ``session_start`` moves it at every connect,
  the forced reconnect included, so the shard would be emailed and reconnected
  every ``SHARD_SILENT_S`` for as long as UW sent nothing.
* **Down.** Not connected for ``SHARD_DOWN_S``, from the first check that saw it so:
  one Sentry warning, ``uw-stream socket down: <shards>``, and no reconnect (``run``
  is reconnecting it). It re-arms when the shard is connected again. This covers the
  stale ``subscribed`` flags the subscription watchdog cannot see past.

Shards due at one check share one event, named by their sorted names in the message
so that Sentry files a different set as its own issue. The alert floor is one per
shard, shared by both alarms (``_claim_floor``): at most one event per shard per
``FORCED_RECONNECT_COOLDOWN_S``. A shard under its floor is left out of the event,
logs ``socket alert held back`` once per outage and alarm, and stays due. A silent
event stays due until data resumes, connected or not (a down shard delivers none),
so one held back goes out before a down event held back at the same time. The
reconnect does not wait for the email. A new ET date clears the shard state, which
arms both alarms again.

Not covered: a feed that stops outside the window, a holiday listed in neither
calendar (the window treats it as a trading day, so the alert fires once per trade
group, and the trade sockets are reconnected every 5 min all day), and one channel
of a non-trade socket going quiet while the socket's other channels keep sending
(the IV channels have their own alarm for that, on their rows: ``iv_watch``).

That holiday also reaches the non-trade sockets. With no frames on them, the shard rule
judges each of ``conn2`` to ``conn5`` silent at its first check inside its window, 09:45
ET, or 360 s after its last connect if that came after 09:39 ET. The shards due at one
check share one ``socket_silent`` event, once per outage, and each is forced to
reconnect once. The rollups' rows watches send ``rows_stopped`` for ``dark_pool_prints``
and ``ws_gex_strike_expiry``, once each, at 09:45 ET, or at the first pass over 300 s
after the process start if that is later.

Per-shard and per-group state lives in dicts keyed by shard or group name, a
closed set the shard layout fixes at boot. The loop never dies of a failed pass:
``main`` treats the death of any background task as fatal (it restarts the container
and drops every socket), so each pass is guarded, as in ``pipeline_stats``, and only
a cancel ends the loop. Each stuck shard's handling, each group's check and each
shard-rule shard is guarded on its own as well, under its own rate-limit key, so one
failure does not skip the ones after it.
"""

from __future__ import annotations

import asyncio
import time
from collections import Counter
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import market_calendar
import socket_stats
from config import SNAPSHOT_FAMILIES
from connector import Connector
from logger_setup import log, rate_limited_log
from pipeline_stats import LOOP_LAG_FLAG_S
from sentry_setup import capture_message
from state import state

# Check period. ``STUCK_S`` and ``STUCK_TWIN_MIN_FRAMES`` (what makes a shard
# stuck) live in ``socket_stats`` beside the test that uses them.
STUCK_CHECK_INTERVAL_S = 5.0
# At most one forced reconnect per shard per this long, counted across incidents.
FORCED_RECONNECT_COOLDOWN_S = 300.0
# The ``forced`` value on the disconnect line of a drop this module asked for.
FORCED_REASON = "stuck_trade_socket"
# The same, for a drop the silent-feed rule asked for (Task 8).
FORCED_REASON_SILENT_FEED = "silent_trade_feed"
# No trade frame on any copy of a trade feed for this long, inside the trade
# window, opens an incident (see ``_check_group``).
GROUP_SILENT_S = 60.0
# A non-trade shard (``_in_scope``) that is connected and has received no data frame
# for this long, inside the shard window, is silent (``_update_shard``). One value for
# every in-scope shard, from the Phase 0 frame-gap measurement.
SHARD_SILENT_S = 360.0
# A shard that has been down this long, measured from the first check that saw it down.
SHARD_DOWN_S = 120.0
# The shard rule watches from this long after the session's open until its close.
SHARD_WATCH_AFTER_OPEN = timedelta(minutes=15)
# The ``forced`` value on the disconnect line of a drop the silent-shard rule asked for.
FORCED_REASON_SILENT_SHARD = "silent_shard"

_TAGS = {"component": "stuck_sockets"}
_ET = ZoneInfo("America/New_York")
_PERISCOPE_PREFIX = "periscope:"
_GROUP_EVENT = "uw-stream option trades silent on every copy"
_GROUP_STILL_EVENT = "uw-stream option trades still silent after a forced reconnect"


@dataclass
class _Incident:
    """One shard's current stuck spell, from the check that found it."""

    started_at: float
    # Forced reconnects made during this incident: ``force_reconnect`` calls that acted.
    forced: int = 0
    # The opening event went out.
    opening_sent: bool = False
    # The alert floor held the opening event back and the line saying so is logged.
    opening_held: bool = False
    # The escalation event went out.
    escalated: bool = False
    # The alert floor held the escalation back and the line saying so is logged.
    escalation_held: bool = False


@dataclass
class _SilentIncident:
    """One group's current silence, from the check that found it."""

    started_at: float
    # Forced reconnects made during this incident: ``force_reconnect`` calls that acted.
    forced: int = 0
    # Monotonic time of the incident's first forced reconnect; the escalation counts
    # ``GROUP_SILENT_S`` from it. ``None`` until a shard has been forced.
    first_forced_at: float | None = None
    # The opening event went out.
    alerted: bool = False
    # The alert floor held the opening event back and the line saying so is logged.
    held_logged: bool = False
    # The escalation event went out.
    escalated: bool = False
    # The alert floor held the escalation back and the line saying so is logged.
    escalation_held: bool = False


@dataclass
class _ShardState:
    """One in-scope shard's alarms: each is armed, or fired for the current outage."""

    # Monotonic time of the check that judged the shard silent; ``None`` is armed.
    silent_at: float | None = None
    # This outage's one forced reconnect has acted.
    reconnect_forced: bool = False
    # The silent event went out, and the alert floor's held-back line is logged.
    silent_sent: bool = False
    silent_held_logged: bool = False
    # Monotonic time of the first check that saw the shard not connected; ``None``
    # while it is connected.
    down_seen_at: float | None = None
    # The down event went out, and the alert floor's held-back line is logged.
    down_sent: bool = False
    down_held_logged: bool = False


@dataclass
class _Watch:
    """What the loop remembers between passes, keyed by shard name (or group name, where said)."""

    incidents: dict[str, _Incident] = field(default_factory=dict)
    # Monotonic time of each shard's last forced reconnect, or last failed attempt
    # at one (a ``force_reconnect`` that raised); kept across incidents. The stuck
    # rule, the silent-feed rule and the silent-shard rule share it, so a shard is
    # forced at most once per ``FORCED_RECONNECT_COOLDOWN_S`` whichever asked
    # (ruling R36). A call that did nothing leaves it alone (``_force_shard``).
    last_forced_at: dict[str, float] = field(default_factory=dict)
    # Monotonic time of each shard's last Sentry event, of either kind; kept
    # across incidents. The alert floor reads it.
    last_alerted_at: dict[str, float] = field(default_factory=dict)
    # Whether the trade window was open at the last pass. A change ends silent-feed
    # (group) incidents either way, and stuck-socket incidents only at the open, and
    # only those older than ``STUCK_S`` (``_end_for_window``, ruling R31). False
    # before the first pass.
    in_window: bool = False
    # The group rule, keyed by group name (the primary shard's): the monotonic time
    # of the latest trade frame seen on any of its sockets, seeded at the group's
    # first pass and kept across reconnects, which clear ``last_trade_at``.
    high_water: dict[str, float] = field(default_factory=dict)
    # Each group's open silent incident.
    group_incidents: dict[str, _SilentIncident] = field(default_factory=dict)
    # Monotonic time of each group's last Sentry event; the group's alert floor.
    last_group_alerted_at: dict[str, float] = field(default_factory=dict)
    # Monotonic time the loop began, which is the process start. The shard rule floors
    # each shard's clock at it, so a shard that died before the window opened is judged
    # at the first check inside the window, not N after it. ``default_factory`` binds
    # the real clock: a test that scripts ``time`` for the loop does not consume ticks.
    started_at: float = field(default_factory=time.monotonic)
    # The shard rule's state, one entry per in-scope shard (a closed set, fixed by the
    # shard layout at boot). Cleared at each new ET session date.
    shards: dict[str, _ShardState] = field(default_factory=dict)
    # Monotonic time of each shard's last Sentry event of the shard rule, silent and
    # down alike; the shard rule's alert floor.
    last_shard_alerted_at: dict[str, float] = field(default_factory=dict)
    # The ET date of the session the shard rule last ran in; ``None`` before the first
    # check inside the window. A different date clears ``shards``.
    shard_session: date | None = None
    # Channels that two or more connectors join (the mirrors). ``_newest_data`` leaves
    # them out of the silence clock of a socket that also has a channel of its own. Set
    # once, from the shard layout, by ``run_stuck_socket_watchdog``.
    shared_channels: frozenset[str] = frozenset()


@dataclass(frozen=True)
class _Group:
    """The sockets that carry one trade feed: a primary shard and its twin, or a shard alone."""

    # The primary shard's name.
    key: str
    shards: tuple[str, ...]


def _alert(
    message: str,
    level: str,
    found: socket_stats.StuckSocket,
    incident: _Incident,
    now: float,
) -> None:
    """Send one Sentry event for ``found``, with what ``find_stuck`` measured."""
    last = socket_stats.get(found.shard).last_trade_at
    last_trade_utc = None
    if last is not None:
        last_trade_utc = (datetime.now(UTC) - timedelta(seconds=now - last)).isoformat()
    capture_message(
        message,
        level=level,
        tags=_TAGS,
        context={
            "shard": found.shard,
            "twin": found.twin,
            "gap_s": round(found.gap_s, 3),
            "twin_trade_frames": found.twin_trade_frames,
            "last_trade_utc": last_trade_utc,
            "forced_reconnects": incident.forced,
        },
    )


def _claim_floor(last_alerted: dict[str, float], key: str, now: float) -> float | None:
    """Claim the alert floor for ``key``: at most one Sentry event per key per cooldown.

    ``last_alerted`` holds the monotonic time of each key's last event. Returns
    ``None`` when the event may go out, and records ``now`` as its time. Returns the
    seconds since the key's last event when that was within
    ``FORCED_RECONNECT_COOLDOWN_S``: the floor holds this one back and nothing is
    recorded. The floor bounds Sentry at 12 an hour per key however often a degraded
    socket or feed opens a new incident. It is shared by the stuck-shard events
    (``last_alerted_at``), the group event (``last_group_alerted_at``) and the
    shard rule's silent and down events (``last_shard_alerted_at``), each with its
    own dict.
    """
    last = last_alerted.get(key)
    if last is not None and now - last < FORCED_RECONNECT_COOLDOWN_S:
        return now - last
    last_alerted[key] = now
    return None


def _alert_unless_held(
    watch: _Watch,
    message: str,
    level: str,
    found: socket_stats.StuckSocket,
    incident: _Incident,
    now: float,
    *,
    log_hold: bool,
) -> bool:
    """Send the event unless the shard already had one within ``FORCED_RECONNECT_COOLDOWN_S``.

    The alert floor (``_claim_floor``), per shard, opening or escalation alike. An
    event it holds back logs a warning instead, when ``log_hold`` says so. Returns
    whether the event went out.
    """
    since_last = _claim_floor(watch.last_alerted_at, found.shard, now)
    if since_last is not None:
        if log_hold:
            log.warning(
                "stuck trade socket alert held back",
                extra={
                    "shard": found.shard,
                    "twin": found.twin,
                    "event": message,
                    "gap_s": round(found.gap_s, 3),
                    "twin_trade_frames": found.twin_trade_frames,
                    "forced_reconnects": incident.forced,
                    "since_last_alert_s": round(since_last, 3),
                },
            )
        return False
    _alert(message, level, found, incident, now)
    return True


def _force_shard(
    watch: _Watch,
    connectors: Mapping[str, Connector],
    shard: str,
    reason: str,
    now: float,
) -> bool:
    """Force a reconnect of ``shard`` unless one was forced within the cooldown.

    ``Connector.force_reconnect`` returns whether it acted. Only an acted call
    counts as a forced reconnect: this returns True for it alone, and the cooldown
    stamp follows it, and so do the caller's count and line. One that did nothing
    (the receive loop is not running, as in the seconds after a server-started
    close, before ``run`` marks the shard down) leaves no trace, so the next pass
    tries again, and no escalation can follow a reconnect this module never forced.
    A call that raises still counts against the cooldown, so it is not retried every
    pass, but it is no forced reconnect: the error propagates for the pass's guard to
    log, and the caller counts and logs nothing. The cooldown is per shard and
    shared by all three rules (stuck shard, silent feed, silent shard), which pass
    their own ``reason`` for the disconnect line.
    """
    last_forced = watch.last_forced_at.get(shard)
    if last_forced is not None and now - last_forced < FORCED_RECONNECT_COOLDOWN_S:
        return False
    connector = connectors[shard]
    try:
        acted = connector.force_reconnect(reason)
    except Exception:
        watch.last_forced_at[shard] = now
        raise
    if not acted:
        return False
    watch.last_forced_at[shard] = now
    return True


def _force_if_due(
    watch: _Watch,
    connectors: Mapping[str, Connector],
    found: socket_stats.StuckSocket,
    incident: _Incident,
    now: float,
) -> None:
    """Force a reconnect of the stuck shard ``found`` unless it is cooling down (``_force_shard``)."""
    if not _force_shard(watch, connectors, found.shard, FORCED_REASON, now):
        return
    incident.forced += 1
    log.warning(
        "forcing reconnect of a stuck trade socket",
        extra={
            "shard": found.shard,
            "twin": found.twin,
            "gap_s": round(found.gap_s, 3),
            "twin_trade_frames": found.twin_trade_frames,
            "forced_reconnect_number": incident.forced,
        },
    )


def _end_recovered(watch: _Watch, now: float) -> None:
    """End every incident whose shard has received a trade frame since it began."""
    for shard, incident in list(watch.incidents.items()):
        last = socket_stats.get(shard).last_trade_at
        if last is not None and last > incident.started_at:
            del watch.incidents[shard]
            log.info(
                "stuck trade socket recovered",
                extra={
                    "shard": shard,
                    "duration_s": round(now - incident.started_at, 3),
                    "forced_reconnects": incident.forced,
                },
            )


def _handle_stuck(
    watch: _Watch,
    connectors: Mapping[str, Connector],
    found: socket_stats.StuckSocket,
    now: float,
) -> None:
    """Open the shard's incident, send its opening event or escalate it, then force a reconnect if due.

    Both events are due only when ``find_stuck`` found the shard stuck at this check,
    so a fresh session that has not been quiet for ``STUCK_S`` yet is not escalated.
    If the alert floor holds one back it stays due, and goes out at the first later
    check that finds the shard stuck once the floor has lifted (ruling R32 for the
    opening event, R29 for the escalation). The opening event goes first: while it
    is held, the escalation waits behind it.
    """
    incident = watch.incidents.get(found.shard)
    if incident is None:
        incident = watch.incidents[found.shard] = _Incident(started_at=now)
    if not incident.opening_sent:
        if _alert_unless_held(
            watch,
            "uw-stream trade socket stuck",
            "warning",
            found,
            incident,
            now,
            log_hold=not incident.opening_held,
        ):
            incident.opening_sent = True
        else:
            incident.opening_held = True
    elif incident.forced > 0 and not incident.escalated:
        if _alert_unless_held(
            watch,
            "uw-stream trade socket still stuck after a forced reconnect",
            "error",
            found,
            incident,
            now,
            log_hold=not incident.escalation_held,
        ):
            incident.escalated = True
        else:
            incident.escalation_held = True
    _force_if_due(watch, connectors, found, incident, now)


def _end_for_window(watch: _Watch, now: float, in_window: bool) -> None:
    """End the incidents that belong to a trade window that just changed (ruling R31).

    ``in_window`` is the new state. Nothing is alerted or forced here: each incident
    ends with one log line saying which way the window went, and the next pass starts
    afresh, its alerts still limited by the floors.

    * A silent-group incident ends on either change. Group incidents open only inside
      the window, so one open at the close belongs to the session that just ended.
    * A stuck-shard incident ends only when the window opens, and only if it is
      older than ``STUCK_S``. At the close the twin is still streaming (the index
      options trade to 16:15 ET), so the shard would be found stuck again in the
      same pass and a duplicate pair of events sent. At the open, an incident older
      than ``STUCK_S`` is left over from the last session, and would carry on with
      no new alert; a younger one began in the minute before 09:31 and keeps its
      escalation.

    Each incident is dropped after its line is logged, so a failure part way is
    retried by the next pass for the ones left.
    """
    window = "opened" if in_window else "closed"
    if in_window:
        for shard, incident in list(watch.incidents.items()):
            if now - incident.started_at <= socket_stats.STUCK_S:
                continue
            log.info(
                "stuck trade socket incident ended by the trade window",
                extra={
                    "shard": shard,
                    "duration_s": round(now - incident.started_at, 3),
                    "forced_reconnects": incident.forced,
                    "window": window,
                },
            )
            del watch.incidents[shard]
    for key, silent in list(watch.group_incidents.items()):
        log.info(
            "option trades silent incident ended by the trade window",
            extra={
                "group": key,
                "duration_s": round(now - silent.started_at, 3),
                "forced_reconnects": silent.forced,
                "window": window,
            },
        )
        del watch.group_incidents[key]


def _trade_groups(connectors: Mapping[str, Connector]) -> list[_Group]:
    """The trade feeds: each primary trade shard with its twin, else each trade shard alone.

    A trade shard is a connector with any ``option_trades:`` channel. A shard whose
    twin is a trade shard in ``connectors`` forms a group with it, named after the
    one that comes first; the twin is not a group of its own.
    """
    trade = [
        name
        for name, connector in connectors.items()
        if any(
            channel.startswith(socket_stats.TRADE_CHANNEL_PREFIX) for channel in connector.channels
        )
    ]
    grouped: set[str] = set()
    groups: list[_Group] = []
    for name in trade:
        if name in grouped:
            continue
        twin = socket_stats.twin_of(name)
        shards = (name, twin) if twin is not None and twin in trade else (name,)
        grouped.update(shards)
        groups.append(_Group(key=name, shards=shards))
    return groups


def _alert_group_unless_held(
    watch: _Watch,
    group: _Group,
    message: str,
    context: dict[str, object],
    now: float,
    *,
    log_hold: bool,
) -> bool:
    """Send the group's Sentry error unless the floor holds it, in which case log that when asked.

    The group's alert floor (``_claim_floor``), opening or escalation alike. Returns
    whether the event went out.
    """
    since_last = _claim_floor(watch.last_group_alerted_at, group.key, now)
    if since_last is not None:
        if log_hold:
            log.warning(
                "option trades silent alert held back",
                extra={
                    "group": group.key,
                    "shards": context["shards"],
                    "event": message,
                    "since_last_trade_s": context["since_last_trade_s"],
                    "since_last_alert_s": round(since_last, 3),
                },
            )
        return False
    capture_message(message, level="error", tags=_TAGS, context=context)
    return True


def _alert_silent_group(
    watch: _Watch,
    group: _Group,
    incident: _SilentIncident,
    context: dict[str, object],
    now: float,
) -> None:
    """Send the opening event, or else the escalation if it is due, unless the floor holds it.

    Either event stays due while the incident is open: ``_check_group`` calls this at
    every check until it has gone out (ruling R32 for the opening, R29 for the
    escalation, whose held line is logged once). The opening goes first, and the
    escalation waits behind it. The escalation (ruling R37) is due at the first check
    ``GROUP_SILENT_S`` or more after the incident's first forced reconnect: the fresh
    sessions joined and the feed is still silent, so the cause is not on our sockets.
    With no forced reconnect yet (no shard was connected, or each call did nothing)
    it waits.
    """
    if not incident.alerted:
        if _alert_group_unless_held(
            watch, group, _GROUP_EVENT, context, now, log_hold=not incident.held_logged
        ):
            incident.alerted = True
        else:
            incident.held_logged = True
    elif (
        not incident.escalated
        and incident.first_forced_at is not None
        and now - incident.first_forced_at >= GROUP_SILENT_S
    ):
        if _alert_group_unless_held(
            watch, group, _GROUP_STILL_EVENT, context, now, log_hold=not incident.escalation_held
        ):
            incident.escalated = True
        else:
            incident.escalation_held = True


def _force_group(
    watch: _Watch,
    connectors: Mapping[str, Connector],
    group: _Group,
    incident: _SilentIncident,
    since_last_trade_s: float,
    now: float,
) -> None:
    """Force a reconnect of each of the group's connected shards that is not cooling down.

    Both copies of a feed are silent, so nothing is lost during the reconnect of
    either. A shard that is not connected is skipped: its ``run`` loop is already
    reconnecting it. The cooldown, the bookkeeping on a call that did nothing and on
    one that raised are ``_force_shard``'s; a raise propagates to ``_check_groups``'s
    guard, which logs it, and the group's shards after it are tried on the next pass.
    """
    for shard in group.shards:
        if not state.connections.get(shard):
            continue
        if not _force_shard(watch, connectors, shard, FORCED_REASON_SILENT_FEED, now):
            continue
        incident.forced += 1
        if incident.first_forced_at is None:
            incident.first_forced_at = now
        log.warning(
            "forcing reconnect of a silent trade feed",
            extra={
                "group": group.key,
                "shard": shard,
                "since_last_trade_s": since_last_trade_s,
                "forced_reconnect_number": incident.forced,
            },
        )


def _check_group(
    watch: _Watch,
    connectors: Mapping[str, Connector],
    group: _Group,
    now: float,
    in_window: bool,
) -> None:
    """Move the group's high-water mark, end a resumed incident, then handle a silent feed.

    The mark is the latest trade frame seen on any of the group's sockets, and starts
    at ``now`` the first time the group is seen. It lives in ``watch`` because
    ``session_start`` clears ``last_trade_at`` at every reconnect. It is read once per
    check, so it is exact to within one check interval: a trade that arrives and is
    then cleared by a reconnect of every socket of the group before the next check is
    missed, and the alert can come up to that long early.

    While the group is silent inside the window, at every check: open the incident on
    the first, send the event or the escalation if one is due, then force a reconnect
    of each connected shard that is not cooling down. The event goes out before the
    reconnects of the same pass, so its ``forced_reconnects`` counts the earlier ones.
    Nothing is forced once the incident has ended (trades resumed or the window
    changed) or while the window is unknown.
    """
    high_water = watch.high_water.setdefault(group.key, now)
    for shard in group.shards:
        last = socket_stats.get(shard).last_trade_at
        if last is not None and last > high_water:
            high_water = last
    watch.high_water[group.key] = high_water

    incident = watch.group_incidents.get(group.key)
    if incident is not None and high_water > incident.started_at:
        del watch.group_incidents[group.key]
        log.info(
            "option trades resumed",
            extra={
                "group": group.key,
                "shards": list(group.shards),
                "duration_s": round(now - incident.started_at, 3),
                "forced_reconnects": incident.forced,
            },
        )
        incident = None
    if not in_window or now - high_water < GROUP_SILENT_S:
        return
    since_last_trade_s = round(now - high_water, 3)
    context: dict[str, object] = {
        "shards": list(group.shards),
        "connected": {shard: bool(state.connections.get(shard)) for shard in group.shards},
        "since_last_trade_s": since_last_trade_s,
        "twins_enabled": len(group.shards) > 1,
        "forced_reconnects": incident.forced if incident is not None else 0,
    }
    if incident is None:
        incident = watch.group_incidents[group.key] = _SilentIncident(started_at=now)
        log.warning("option trades silent on every copy", extra={"group": group.key, **context})
    _alert_silent_group(watch, group, incident, context, now)
    _force_group(watch, connectors, group, incident, since_last_trade_s, now)


def _check_groups(
    watch: _Watch, connectors: Mapping[str, Connector], now: float, in_window: bool
) -> None:
    """Check every trade group, each on its own: one group's failure leaves the rest checked."""
    for group in _trade_groups(connectors):
        try:
            _check_group(watch, connectors, group, now, in_window)
        except Exception as exc:
            rate_limited_log.error(
                scope="stuck_sockets",
                kind="check",
                key=f"group:{group.key}",
                message="stuck-socket check failed",
                extra={"group": group.key, "err_type": type(exc).__name__, "err": str(exc)},
            )


def _in_scope(connector: Connector) -> bool:
    """Whether the shard rule judges this connector, from its channels alone.

    Not a trade shard (no ``option_trades:`` channel: the stuck and silent-feed
    rules watch those), and not Periscope-only (``main._bind_periscope_reconnect``
    binds those to the handler's own self-heal). A shard that holds Periscope next
    to another family is in scope. Today that is the gex and net_flow shards. The
    test reads the channels, so a new ``WS_CHANNELS`` order moves it with them.
    """
    channels = connector.channels
    if any(channel.startswith(socket_stats.TRADE_CHANNEL_PREFIX) for channel in channels):
        return False
    return not all(channel.startswith(_PERISCOPE_PREFIX) for channel in channels)


def _shared_channels(connectors: Mapping[str, Connector]) -> frozenset[str]:
    """The channels that two or more connectors join."""
    sockets = Counter(
        channel for connector in connectors.values() for channel in set(connector.channels)
    )
    return frozenset(channel for channel, count in sockets.items() if count > 1)


def _newest_data(channels: list[str], shared: frozenset[str]) -> float | None:
    """The newest ``last_data_at`` over the channels that count, or ``None`` if none has one.

    Two filters, in this order, each skipped when it would leave no channel:

    1. The ``SNAPSHOT_FAMILIES`` channels don't count on a socket that also holds another
       family: their frames would keep the socket's clock fresh after net_flow on it
       stopped (``iv_watch`` watches them by their rows).
    2. Of those left, the ``shared`` channels, which another socket joins too, don't count:
       ``last_data_at`` is kept per channel name, so the other socket's copies would keep
       this socket's clock fresh after it went quiet.

    Reads ``state.channels`` without creating entries.
    """
    counted = [c for c in channels if c.split(":", 1)[0] not in SNAPSHOT_FAMILIES] or channels
    counted = [c for c in counted if c not in shared] or counted
    stamps = [
        stamp
        for channel in counted
        if (metrics := state.channels.get(channel)) is not None
        and (stamp := metrics.last_data_at) is not None
    ]
    return max(stamps, default=None)


def _families(channels: list[str]) -> list[str]:
    """The sorted, unique prefixes of ``channels``: the part before the first ``:``, or the whole name."""
    return sorted({channel.split(":", 1)[0] for channel in channels})


def _rearm_silent(st: _ShardState) -> None:
    """Clear the silent alarm: the shard's next silence is a new outage."""
    st.silent_at = None
    st.reconnect_forced = False
    st.silent_sent = False
    st.silent_held_logged = False


def _update_shard(
    watch: _Watch, connectors: Mapping[str, Connector], name: str, now: float
) -> None:
    """Move one in-scope shard's alarms, then force its one reconnect if it is silent.

    In this order:

    1. **Down.** Not connected (``state.connections``): the first check that sees it
       starts the count. Connected: the down alarm is armed again.
    2. **Resumed.** A fired silent alarm re-arms when the newest data frame that
       counts (``_newest_data``) is later than the check that judged it. It is the raw stamp,
       not the floored clock: ``session_start`` moves the floored clock at every
       connect, the forced reconnect included, with no data at all. This runs before
       the connected gate on purpose: a data frame that reaches a shard already
       marked down still ends the silence, so a silent event the alert floor held
       back is dropped, not sent. The ``silent_s`` on the ``data resumed on a silent
       socket`` line counts from the check that judged the shard silent, not from
       its last data frame: a shard judged silent at 360 s whose data came back
       after 400 s logs 45 (from the judging check to the check that saw data),
       not 400.
    3. **Silent, only while connected.** An armed shard whose clock (the raw stamp,
       floored at the watch start and at the session start) is ``SHARD_SILENT_S`` or
       more old is judged silent at this check. A silent shard that has not had its
       reconnect is forced (``_force_shard``): once per outage, the cooldown and a
       no-op leave it for a later check. The event goes out after (``_alert_shards``),
       so it can say whether the reconnect acted.
    """
    st = watch.shards.setdefault(name, _ShardState())
    connected = bool(state.connections.get(name))
    if connected:
        st.down_seen_at = None
        st.down_sent = False
        st.down_held_logged = False
    elif st.down_seen_at is None:
        st.down_seen_at = now

    channels = connectors[name].channels
    raw = _newest_data(channels, watch.shared_channels)
    if st.silent_at is not None and raw is not None and raw > st.silent_at:
        log.info(
            "data resumed on a silent socket",
            extra={"shard": name, "silent_s": round(now - st.silent_at, 3)},
        )
        _rearm_silent(st)
    if not connected:
        return

    if st.silent_at is None:
        clock = max(
            stamp
            for stamp in (raw, watch.started_at, socket_stats.get(name).session_started_at)
            if stamp is not None
        )
        if now - clock >= SHARD_SILENT_S:
            st.silent_at = now
    if (
        st.silent_at is not None
        and not st.reconnect_forced
        and _force_shard(watch, connectors, name, FORCED_REASON_SILENT_SHARD, now)
    ):
        st.reconnect_forced = True
        log.warning(
            "forcing reconnect of a silent socket",
            extra={
                "shard": name,
                "channels": len(channels),
                "since_data_s": None if raw is None else round(now - raw, 3),
            },
        )


def _shard_context(
    watch: _Watch, connectors: Mapping[str, Connector], name: str, silent: bool, now: float
) -> dict[str, object]:
    """One shard's entry in an event's ``shards`` context.

    A silent shard carries the seconds since its newest data frame (``None`` if it
    has had none) and whether this outage's reconnect has acted; a down one, the
    seconds since the first check that saw it down.
    """
    channels = connectors[name].channels
    context: dict[str, object] = {"channels": len(channels), "families": _families(channels)}
    st = watch.shards[name]
    if silent:
        raw = _newest_data(channels, watch.shared_channels)
        context["since_data_s"] = None if raw is None else round(now - raw, 3)
        context["reconnect_forced"] = st.reconnect_forced
    else:
        context["down_s"] = None if st.down_seen_at is None else round(now - st.down_seen_at, 3)
    return context


def _alert_shards(
    watch: _Watch, connectors: Mapping[str, Connector], silent: bool, now: float
) -> None:
    """Send one event for the shards whose alarm is due and whose alert floor is clear.

    Silent: a shard judged silent whose event has not gone out. It stays due until
    data frames resume, connected or not (a down shard delivers no data either).
    Down: a shard not connected for ``SHARD_DOWN_S``. Shards due at the same check
    share one event, named by sorted shard names in the message so that Sentry files
    a different set as its own issue. The names come from a closed set. A shard goes
    in only if ``_claim_floor`` clears for it, one floor per shard shared by both
    alarms; one under its floor is left out, logs ``socket alert held back`` once per
    outage and alarm, and stays due.
    """
    alert = "socket_silent" if silent else "socket_down"
    sending: list[str] = []
    for name in sorted(watch.shards):
        st = watch.shards[name]
        if silent:
            due = st.silent_at is not None and not st.silent_sent
        else:
            due = (
                st.down_seen_at is not None
                and not st.down_sent
                and now - st.down_seen_at >= SHARD_DOWN_S
            )
        if not due:
            continue
        since_last = _claim_floor(watch.last_shard_alerted_at, name, now)
        if since_last is None:
            sending.append(name)
            continue
        logged = st.silent_held_logged if silent else st.down_held_logged
        if not logged:
            log.warning(
                "socket alert held back",
                extra={"shard": name, "alert": alert, "since_last_alert_s": round(since_last, 3)},
            )
            if silent:
                st.silent_held_logged = True
            else:
                st.down_held_logged = True
    if not sending:
        return
    capture_message(
        ("uw-stream socket silent: " if silent else "uw-stream socket down: ") + ", ".join(sending),
        level="warning",
        tags={**_TAGS, "alert": alert},
        context={
            "shards": {
                name: _shard_context(watch, connectors, name, silent, now) for name in sending
            }
        },
    )
    for name in sending:
        if silent:
            watch.shards[name].silent_sent = True
        else:
            watch.shards[name].down_sent = True


def _check_shards(watch: _Watch, connectors: Mapping[str, Connector], now: float) -> None:
    """Judge each in-scope shard, each on its own, then send the silent and down events.

    Does nothing outside the shard window: from ``SHARD_WATCH_AFTER_OPEN`` after the
    session's open to its close (``market_calendar.session_bounds``, which is not the
    trade window), and it keeps no state up to date there, so the first check inside
    judges the clocks as they stand. The first check of a new ET date clears
    ``watch.shards``, which arms both alarms again. A failure of one shard is logged
    under its own rate-limit key and leaves the rest judged.
    """
    wall = datetime.now(UTC)
    day = wall.astimezone(_ET).date()
    bounds = market_calendar.session_bounds(day)
    if bounds is None:
        return
    opens, closes = bounds
    if not (opens + SHARD_WATCH_AFTER_OPEN <= wall < closes):
        return
    if watch.shard_session != day:
        watch.shards.clear()
        watch.shard_session = day
    for name, connector in connectors.items():
        if not _in_scope(connector):
            continue
        try:
            _update_shard(watch, connectors, name, now)
        except Exception as exc:
            rate_limited_log.error(
                scope="stuck_sockets",
                kind="check",
                key=f"shard:{name}",
                message="stuck-socket check failed",
                extra={"shard": name, "err_type": type(exc).__name__, "err": str(exc)},
            )
    _alert_shards(watch, connectors, True, now)
    _alert_shards(watch, connectors, False, now)


def _update_window(watch: _Watch, now: float) -> bool | None:
    """Read the trade window from the wall clock and end the incidents a change ends.

    Returns whether the window is open, or ``None`` if reading it or ending the
    incidents failed. A failure is logged at error level and leaves ``watch.in_window``
    where it was, so the next pass sees the change again. It is guarded on its own so
    that a fault in the window code costs the group rule and nothing else.
    """
    try:
        in_window = market_calendar.in_trade_window(datetime.now(UTC))
        if in_window != watch.in_window:
            _end_for_window(watch, now, in_window)
            watch.in_window = in_window
    except Exception as exc:
        rate_limited_log.error(
            scope="stuck_sockets",
            kind="window",
            message="trade-window check failed",
            extra={"err_type": type(exc).__name__, "err": str(exc)},
        )
        return None
    return in_window


def _check(watch: _Watch, connectors: Mapping[str, Connector], now: float) -> None:
    """One pass at monotonic time ``now``: the trade window, the stuck shards, the silent groups, the shard rule.

    The trade window is read first, and a change ends the incidents it ends. If that
    fails the group check is skipped and the rest goes on. Then recovered shard
    incidents end and each stuck shard is handled, each on its own: a failure for one
    (a connector missing from ``connectors``, a ``force_reconnect`` that raises) is
    logged under its own rate-limit key, and the shards after it are still handled.
    Then each trade group is checked the same way. Last, the shard rule judges the
    non-trade shards (``_check_shards``), which reads its own window and needs none
    of the above.
    """
    in_window = _update_window(watch, now)
    _end_recovered(watch, now)
    for found in socket_stats.find_stuck(now):
        try:
            _handle_stuck(watch, connectors, found, now)
        except Exception as exc:
            rate_limited_log.error(
                scope="stuck_sockets",
                kind="check",
                key=found.shard,
                message="stuck-socket check failed",
                extra={"shard": found.shard, "err_type": type(exc).__name__, "err": str(exc)},
            )
    if in_window is not None:
        _check_groups(watch, connectors, now, in_window)
    _check_shards(watch, connectors, now)


async def run_stuck_socket_watchdog(connectors: Mapping[str, Connector]) -> None:
    """Check for stuck and silent sockets every ``STUCK_CHECK_INTERVAL_S``, forever.

    ``connectors`` are keyed by shard name. A pass that raises is logged, at
    error level and rate limited (one Sentry event a window), and the loop goes
    on. The guard is ``except Exception``, so a cancel (a BaseException) still
    ends the loop; it does not cover the sleep, where a cancel arrives.
    """
    watch = _Watch()
    watch.shared_channels = _shared_channels(connectors)
    while True:
        started = time.monotonic()
        await asyncio.sleep(STUCK_CHECK_INTERVAL_S)
        now = time.monotonic()
        if now - started - STUCK_CHECK_INTERVAL_S >= LOOP_LAG_FLAG_S:
            continue
        try:
            _check(watch, connectors, now)
        except Exception as exc:
            rate_limited_log.error(
                scope="stuck_sockets",
                kind="check",
                message="stuck-socket check failed",
                extra={"err_type": type(exc).__name__, "err": str(exc)},
            )
