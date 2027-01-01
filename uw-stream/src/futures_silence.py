"""Email the owner when a futures root stops getting frames while the CME session is open.

uw-stream is the only live source of futures bars, and nothing else notices a futures socket
that stays connected but stops carrying trades: the trade rules in ``stuck_sockets`` see the
futures socket only through its option channels, and rows can't be the signal, because at
night bars are held and written once an hour. So ``FuturesTradesHandler.enqueue`` stamps each
of the six roots with the monotonic time of its last frame (``last_frame_at``), and this loop
compares each root's silence with its limit every 30 s. It needs no database, so Neon stays
asleep overnight. Spec: docs/superpowers/specs/2026-12-31-futures-silence-alert-design.md.

When it watches: while ``market_calendar.feed_window_start`` gives an open (17:00 CT on D - 1
to 16:00 CT on trade date D, 12:15 CT on a half day), and on a half day only to 12:00 CT
(``watch_open``). A root's silence counts from the latest of its last frame, the window open,
the watcher's start and the root's floor (``silent_roots``), so the 17:00 open and a redeploy
each give every root its full limit. A root is silent at its limit or past it (``over_limit``).

Two clocks. The stamps, the watcher's start and the floors are ``time.monotonic()`` seconds;
the window open is a UTC datetime. Each pass reads both clocks once and moves the open onto
the monotonic clock by the seconds since it. A stamp is never compared with
``window_open.timestamp()``.

Two rules, in this order at each pass (``_check``):

- **Rule 1, the whole feed.** ES and NQ print every minute, so both quiet means the whole feed
  is down or CME halted equities. It starts at the first pass where one of them is silent and
  the other is within one check of its limit (the two share one limit), with one email that
  gives all six roots' silence, and one forced reconnect of the futures socket if it is
  connected and none was tried in the last 30 minutes. While it lasts, rule 2 is off for
  every root with no frame since it started. It ends at the first pass where ES or NQ has had
  a frame since it started; each root with no frame since then starts fresh: its floor is
  that pass, its alarm is armed and any email held for it is dropped.
- **Rule 2, one root.** Each root's alarm is armed or fired. An armed root that is silent
  fires; roots that fire at one pass share one email. A fired root is armed again by its
  first frame after it fired.

Each key (rule 1, or one root) emails at most once per 30 minutes. A fire inside that is held,
not dropped: it emails when the cooldown lifts if it still stands, and is dropped, with an info
line, if it ended first. When the watch ends (the window closes, or the half-day stop), one
summary line goes out and every alarm, floor and held email is reset. The email cooldowns and
the reconnect cooldown carry over, as ``stuck_sockets``' cooldowns carry across incidents.

All state is the loop's own (``_Watch``): seven cooldown keys and six roots, a closed set.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from datetime import time as wall_time
from types import MappingProxyType
from typing import TYPE_CHECKING
from zoneinfo import ZoneInfo

import market_calendar
from logger_setup import log, rate_limited_log
from sentry_setup import capture_message
from state import state

if TYPE_CHECKING:
    from connector import Connector
    from handlers.futures_trades import FuturesTradesHandler

# Each root's limit, in seconds: limit >= 1.5 x (longest empty minute run + 2 minutes),
# rounded up to 5 minutes, from 75 sessions of front-month bars (spec, "Limits"). ES and NQ
# share one: rule 1's one-check margin compares each with its own, so different limits would
# let the lower one send a lone email before rule 1 starts. A test holds the keys equal to
# ``FuturesTradesHandler``'s roots, and ES's limit equal to NQ's.
FUTURES_SILENCE_LIMIT_S: Mapping[str, int] = MappingProxyType(
    {"ES": 300, "NQ": 300, "GC": 600, "CL": 900, "RTY": 1200, "ZN": 1800}
)
# The check period, and rule 1's margin: the second of ES and NQ need only be this close to
# its limit.
FUTURES_SILENCE_CHECK_S = 30.0
# On a half day the watch ends at this CT time on the trade date, before the 12:15 close, so
# a ZN halt at noon can't add to its silence.
FUTURES_SILENCE_HALF_DAY_STOP_CT = wall_time(12, 0)
# Each key emails at most once in this long.
FUTURES_SILENCE_EMAIL_COOLDOWN_S = 1800.0
# At most one forced reconnect in this long, tried only at rule 1's start.
FUTURES_SILENCE_RECONNECT_COOLDOWN_S = 1800.0
# The reason ``Connector.force_reconnect`` puts on the disconnect line (``forced``).
FORCED_REASON = "futures_silent"

_CT = ZoneInfo("America/Chicago")
# The rule 1 key in the cooldown table; the roots are keyed by name.
_FEED_KEY = "feed"
# The two roots whose silence together is rule 1.
_EQUITY = ("ES", "NQ")
_FEED_MESSAGE = "uw-stream futures feed silent: ES and NQ (whole feed or exchange halt)"
_ROOT_MESSAGE = "uw-stream futures feed silent: "
_TAGS = {"component": "stuck_sockets", "alert": "futures_silent"}
_NOTE = "silence can be on the exchange's side (a CME halt)"

# The email's ``reconnect`` field: what rule 1's start did about the socket.
_FORCED = "forced"
_NOT_ACTED = "not acted"
_RAISED = "raised"
_COOLDOWN = "cooldown"
_NOT_CONNECTED = "not connected"


def watch_open(now_wall: datetime) -> datetime | None:
    """The window open from ``feed_window_start``, or None outside it or after the half-day stop.

    ``now_wall`` is timezone-aware. On a trade date D in ``EARLY_CLOSE_DATES`` (D is the
    open's CT date plus one day) the watch ends at ``FUTURES_SILENCE_HALF_DAY_STOP_CT`` on D;
    the evening of D - 1 is watched as on any day.
    """
    opened = market_calendar.feed_window_start(now_wall)
    if opened is None:
        return None
    trade_date = opened.astimezone(_CT).date() + timedelta(days=1)
    if trade_date.isoformat() in market_calendar.EARLY_CLOSE_DATES:
        stop = datetime.combine(trade_date, FUTURES_SILENCE_HALF_DAY_STOP_CT, tzinfo=_CT)
        if now_wall >= stop:
            return None
    return opened


def _on_monotonic(now_mono: float, now_wall: datetime, at: datetime) -> float:
    """The wall-clock instant ``at`` on the monotonic clock: now, less the seconds since it."""
    return now_mono - (now_wall - at).total_seconds()


def silent_roots(
    now_mono: float,
    now_wall: datetime,
    window_open: datetime,
    stamps: Mapping[str, float],
    floors: Mapping[str, float],
    watcher_start: float,
) -> dict[str, float]:
    """Each root's silence in seconds at one pass, pure.

    The silence is ``now_mono - max(last frame, window open, watcher start, the root's floor)``.
    ``stamps``, ``floors`` and ``watcher_start`` are monotonic seconds, ``now_wall`` and
    ``window_open`` UTC-aware datetimes read at the same pass as ``now_mono``. A root with no
    stamp or no floor just leaves that term out.
    """
    since = max(_on_monotonic(now_mono, now_wall, window_open), watcher_start)
    silences: dict[str, float] = {}
    for root in FUTURES_SILENCE_LIMIT_S:
        start = since
        for clock in (stamps.get(root), floors.get(root)):
            if clock is not None and clock > start:
                start = clock
        silences[root] = now_mono - start
    return silences


def over_limit(silences: Mapping[str, float]) -> set[str]:
    """The roots whose silence is at their limit or past it (``>=``, as in ``stuck_sockets``)."""
    return {root for root, limit in FUTURES_SILENCE_LIMIT_S.items() if silences[root] >= limit}


@dataclass
class _Root:
    """One root's state in the session being watched."""

    # Monotonic time rule 1's end started the root fresh; its silence counts from here.
    floor: float | None = None
    # Monotonic time of the pass the root fired at under rule 2; None while armed.
    fired_at: float | None = None
    # A fire inside the cooldown is waiting to email.
    held: bool = False
    # For the session summary: the longest silence seen at a pass, and the fires.
    longest_s: float = 0.0
    fires: int = 0
    # For the "every root seen" line: seconds from the open to the latest frame at the
    # first pass that saw one, so within one check of the root's first frame.
    seen_after_open_s: float | None = None


def _new_roots() -> dict[str, _Root]:
    return {root: _Root() for root in FUTURES_SILENCE_LIMIT_S}


@dataclass
class _Session:
    """What the watch remembers about one session; dropped whole when the watch ends."""

    window_open: datetime
    roots: dict[str, _Root] = field(default_factory=_new_roots)
    # Monotonic time of the pass rule 1 started at; None while it is off.
    feed_started_at: float | None = None
    # What that start did about the socket, for its email, held or not.
    feed_reconnect: str | None = None
    # Rule 1's email is waiting for its cooldown.
    feed_held: bool = False
    # Rule 1 started at least once this session (the summary).
    feed_rule_started: bool = False
    every_root_seen: bool = False


@dataclass
class _Watch:
    """The loop's state between passes."""

    # Monotonic time the loop began, which is about the process start: no root's silence
    # counts from before it.
    started_at: float
    session: _Session | None = None
    # Monotonic time of each key's last email, rule 1 (``_FEED_KEY``) or a root.
    last_emailed_at: dict[str, float] = field(default_factory=dict)
    # Monotonic time of the last reconnect that acted or raised.
    last_reconnect_at: float | None = None


def _printed_since(stamps: Mapping[str, float], roots: Iterable[str], since: float) -> bool:
    """Whether any of ``roots`` has had a frame later than ``since``."""
    for root in roots:
        stamp = stamps.get(root)
        if stamp is not None and stamp > since:
            return True
    return False


def _cooled(watch: _Watch, key: str, now_mono: float) -> bool:
    """Whether ``key`` may email: no email yet, or the last one at least the cooldown ago."""
    last = watch.last_emailed_at.get(key)
    return last is None or now_mono - last >= FUTURES_SILENCE_EMAIL_COOLDOWN_S


def _log_held(watch: _Watch, key: str, now_mono: float, reconnect: str | None = None) -> None:
    """The line for a fire the cooldown holds. A held rule 1 start passes its ``reconnect``
    outcome, so the outcome is on record even if the email is then dropped."""
    extra: dict[str, object] = {
        "key": key,
        "since_last_email_s": round(now_mono - watch.last_emailed_at[key], 1),
    }
    if reconnect is not None:
        extra["reconnect"] = reconnect
    log.info("futures silence email held by the cooldown", extra=extra)


def _log_dropped(key: str, reason: str) -> None:
    log.info("futures silence held email dropped", extra={"key": key, "reason": reason})


def _feed_silent(silences: Mapping[str, float]) -> bool:
    """Rule 1's start: one of ES and NQ silent and the other within one check of its limit."""
    es, nq = silences["ES"], silences["NQ"]
    es_limit, nq_limit = FUTURES_SILENCE_LIMIT_S["ES"], FUTURES_SILENCE_LIMIT_S["NQ"]
    return (es >= es_limit and nq >= nq_limit - FUTURES_SILENCE_CHECK_S) or (
        nq >= nq_limit and es >= es_limit - FUTURES_SILENCE_CHECK_S
    )


def _reconnect(watch: _Watch, connector: Connector, now_mono: float) -> str:
    """Force one reconnect of the futures socket at rule 1's start, if it is due; the outcome.

    Only a connected socket, and at most once per ``FUTURES_SILENCE_RECONNECT_COOLDOWN_S``.
    A call that acted or raised starts the cooldown; one that returned False (the receive loop
    was not running: the connector is already reconnecting) does not, as in
    ``stuck_sockets._force_shard``. One that raises is logged, and the email still goes.
    """
    if not state.connections.get(connector.name, False):
        return _NOT_CONNECTED
    last = watch.last_reconnect_at
    if last is not None and now_mono - last < FUTURES_SILENCE_RECONNECT_COOLDOWN_S:
        return _COOLDOWN
    try:
        acted = connector.force_reconnect(FORCED_REASON)
    except Exception as exc:
        watch.last_reconnect_at = now_mono
        rate_limited_log.error(
            scope="futures_silence",
            kind="reconnect",
            message="futures silence reconnect failed",
            extra={"socket": connector.name, "err_type": type(exc).__name__, "err": str(exc)},
        )
        return _RAISED
    if not acted:
        return _NOT_ACTED
    watch.last_reconnect_at = now_mono
    return _FORCED


def _send(
    watch: _Watch,
    session: _Session,
    connector: Connector,
    message: str,
    rule: str,
    roots: Iterable[str],
    silences: Mapping[str, float],
    now_mono: float,
    reconnect: str | None = None,
) -> None:
    """The email: one Sentry error, routed to the owner by rule 6345235 (``component``)."""
    named = list(roots)
    context: dict[str, object] = {
        "rule": rule,
        "silent_s": {root: round(silences[root], 1) for root in named},
        "limits_s": {root: FUTURES_SILENCE_LIMIT_S[root] for root in named},
        "socket": connector.name,
        "connected": bool(state.connections.get(connector.name, False)),
        "window_open": session.window_open.isoformat(),
        "uptime_s": round(now_mono - watch.started_at, 1),
        "note": _NOTE,
    }
    if reconnect is not None:
        context["reconnect"] = reconnect
    capture_message(message, level="error", tags=_TAGS, context=context)


def _send_feed(
    watch: _Watch,
    session: _Session,
    connector: Connector,
    silences: Mapping[str, float],
    now_mono: float,
) -> None:
    _send(
        watch,
        session,
        connector,
        _FEED_MESSAGE,
        "feed",
        FUTURES_SILENCE_LIMIT_S,
        silences,
        now_mono,
        reconnect=session.feed_reconnect,
    )
    watch.last_emailed_at[_FEED_KEY] = now_mono
    session.feed_held = False


def _end_feed_rule(
    session: _Session, stamps: Mapping[str, float], started: float, now_mono: float
) -> None:
    """End rule 1, which started at ``started``: each root it covered starts fresh."""
    fresh = [
        root for root in FUTURES_SILENCE_LIMIT_S if not _printed_since(stamps, (root,), started)
    ]
    for root in fresh:
        entry = session.roots[root]
        entry.floor = now_mono
        entry.fired_at = None
        if entry.held:
            entry.held = False
            _log_dropped(root, "started fresh")
    if session.feed_held:
        session.feed_held = False
        _log_dropped(_FEED_KEY, "feed rule ended")
    session.feed_started_at = None
    session.feed_reconnect = None
    log.info(
        "futures silence feed rule ended",
        extra={"duration_s": round(now_mono - started, 1), "fresh_roots": fresh},
    )


def _feed_rule(
    watch: _Watch,
    session: _Session,
    stamps: Mapping[str, float],
    silences: Mapping[str, float],
    connector: Connector,
    now_mono: float,
) -> None:
    """Rule 1 at one pass: end it, start it, or send its held email once the cooldown lifts."""
    started = session.feed_started_at
    if started is not None and _printed_since(stamps, _EQUITY, started):
        _end_feed_rule(session, stamps, started, now_mono)
    if session.feed_started_at is None:
        if not _feed_silent(silences):
            return
        session.feed_started_at = now_mono
        session.feed_rule_started = True
        # Tried even when the email is held: the reconnect is the fix, the email the notice.
        session.feed_reconnect = _reconnect(watch, connector, now_mono)
        if _cooled(watch, _FEED_KEY, now_mono):
            _send_feed(watch, session, connector, silences, now_mono)
        else:
            session.feed_held = True
            _log_held(watch, _FEED_KEY, now_mono, reconnect=session.feed_reconnect)
    elif session.feed_held and _cooled(watch, _FEED_KEY, now_mono):
        _send_feed(watch, session, connector, silences, now_mono)


def _root_rule(
    watch: _Watch,
    session: _Session,
    stamps: Mapping[str, float],
    silences: Mapping[str, float],
    connector: Connector,
    now_mono: float,
) -> None:
    """Rule 2 at one pass: re-arm the roots that printed, fire the silent ones, send what is due."""
    for root, entry in session.roots.items():
        if entry.fired_at is not None and _printed_since(stamps, (root,), entry.fired_at):
            entry.fired_at = None
            if entry.held:
                entry.held = False
                _log_dropped(root, "root printed")
    started = session.feed_started_at
    silent = over_limit(silences)
    due: list[str] = []
    for root, entry in session.roots.items():
        # Off while rule 1 lasts for a root with no frame since it started: that email covers it.
        if started is not None and not _printed_since(stamps, (root,), started):
            continue
        if entry.fired_at is None and root in silent:
            entry.fired_at = now_mono
            entry.fires += 1
            if _cooled(watch, root, now_mono):
                due.append(root)
            else:
                entry.held = True
                _log_held(watch, root, now_mono)
        elif entry.held and _cooled(watch, root, now_mono):
            due.append(root)
    if not due:
        return
    due.sort()
    _send(
        watch, session, connector, _ROOT_MESSAGE + ", ".join(due), "root", due, silences, now_mono
    )
    for root in due:
        watch.last_emailed_at[root] = now_mono
        session.roots[root].held = False


def _track(
    watch: _Watch,
    session: _Session,
    stamps: Mapping[str, float],
    silences: Mapping[str, float],
    now_mono: float,
    now_wall: datetime,
) -> None:
    """Keep each root's longest silence, and log "every root seen" once, for the verify-after."""
    for root, entry in session.roots.items():
        entry.longest_s = max(entry.longest_s, silences[root])
    if session.every_root_seen:
        return
    open_mono = _on_monotonic(now_mono, now_wall, session.window_open)
    for root, entry in session.roots.items():
        stamp = stamps.get(root)
        if entry.seen_after_open_s is None and stamp is not None and stamp >= open_mono:
            entry.seen_after_open_s = stamp - open_mono
    if any(entry.seen_after_open_s is None for entry in session.roots.values()):
        return
    session.every_root_seen = True
    log.info(
        "futures silence watch: every root seen",
        extra={
            "window_open": session.window_open.isoformat(),
            "seen_after_open_s": {
                root: round(entry.seen_after_open_s or 0.0, 1)
                for root, entry in session.roots.items()
            },
            "watcher_started_after_open_s": round(max(0.0, watch.started_at - open_mono), 1),
        },
    )


def _summarize(session: _Session) -> None:
    """The line when the watch ends: each root's longest silence and fires, and rule 1."""
    log.info(
        "futures silence watch: session summary",
        extra={
            "window_open": session.window_open.isoformat(),
            "longest_silence_s": {
                root: round(entry.longest_s, 1) for root, entry in session.roots.items()
            },
            "fires": {root: entry.fires for root, entry in session.roots.items()},
            "feed_rule_started": session.feed_rule_started,
        },
    )


def _session_silences(
    watch: _Watch,
    session: _Session,
    stamps: Mapping[str, float],
    now_mono: float,
    now_wall: datetime,
) -> dict[str, float]:
    """``silent_roots`` with the session's open and its roots' current floors."""
    floors = {root: e.floor for root, e in session.roots.items() if e.floor is not None}
    return silent_roots(now_mono, now_wall, session.window_open, stamps, floors, watch.started_at)


def _check(
    watch: _Watch,
    stamps: Mapping[str, float],
    connector: Connector,
    now_mono: float,
    now_wall: datetime,
) -> None:
    """One pass, with both clocks read once: the window, then rule 1, then rule 2.

    A new window open, or none, ends the session being watched: its summary line goes out
    and its state is dropped. Rule 2 reads the silences again after rule 1, because rule 1's
    end moves the floors of the roots it covered: without that, a covered root past its limit
    would fire at the very pass that started it fresh.
    """
    opened = watch_open(now_wall)
    session = watch.session
    if session is not None and session.window_open != opened:
        _summarize(session)
        watch.session = session = None
    if opened is None:
        return
    if session is None:
        session = watch.session = _Session(window_open=opened)
    silences = _session_silences(watch, session, stamps, now_mono, now_wall)
    _track(watch, session, stamps, silences, now_mono, now_wall)
    _feed_rule(watch, session, stamps, silences, connector, now_mono)
    silences = _session_silences(watch, session, stamps, now_mono, now_wall)
    _root_rule(watch, session, stamps, silences, connector, now_mono)


async def run_futures_silence_watch(handler: FuturesTradesHandler, connector: Connector) -> None:
    """Check the futures roots every ``FUTURES_SILENCE_CHECK_S``, forever.

    ``handler`` is the ``FuturesTradesHandler``, read live through ``last_frame_at``.
    ``connector`` is the one whose ``channels`` hold ``futures_trades``: its ``name`` is the
    socket in the email, and it is the one rule 1 reconnects.

    A pass that raises is logged at error level under ``scope="futures_silence"``, at most one
    Sentry event a minute, and the loop goes on. That scope is not ``stuck_sockets``, so a
    broken watcher does not email every minute through rule 6345235. No pass is skipped after
    loop lag, unlike ``run_stuck_socket_watchdog``: the limits are minutes, so a few seconds
    can't cause a false alarm, and a skip would blind the watcher while the lag lasts. The
    guard is ``except Exception``, so a cancel still ends the loop.
    """
    watch = _Watch(started_at=time.monotonic())
    while True:
        await asyncio.sleep(FUTURES_SILENCE_CHECK_S)
        try:
            _check(watch, handler.last_frame_at, connector, time.monotonic(), datetime.now(UTC))
        except Exception as exc:
            rate_limited_log.error(
                scope="futures_silence",
                kind="check",
                message="futures silence check failed",
                extra={"err_type": type(exc).__name__, "err": str(exc)},
            )
