"""Tests for futures_silence: the email when a futures root stops getting frames.

Spec: docs/superpowers/specs/2026-12-31-futures-silence-alert-design.md. The pure parts
(``watch_open``, ``silent_roots``, ``over_limit``) are tested on their own. The alarm state,
both rules, the email cooldown and the reconnect are tested through ``_check``, one pass at
a time, on a made-up feed: each root's frames are CT wall times, and the handler's stamps at
a pass are the latest frame of each root at or before it (``_Feed.stamps_at``). Passes run
every 30 s, as the loop's do, and every pass reads both clocks from one wall time
(``_mono``), so the monotonic clock stays far from the epoch, as in production.

The loop tests replace the module's ``asyncio.sleep``, ``time`` and ``datetime``, as the
stuck-socket loop tests do, and end the loop with a CancelledError from the scripted sleep.
"""

from __future__ import annotations

import asyncio
from bisect import bisect_right
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock
from zoneinfo import ZoneInfo

import pytest

import futures_silence as fs
from connector import Connector
from futures_silence import (
    FUTURES_SILENCE_CHECK_S,
    FUTURES_SILENCE_EMAIL_COOLDOWN_S,
    FUTURES_SILENCE_HALF_DAY_STOP_CT,
    FUTURES_SILENCE_LIMIT_S,
    FUTURES_SILENCE_RECONNECT_COOLDOWN_S,
    over_limit,
    run_futures_silence_watch,
    silent_roots,
    watch_open,
)
from handlers.futures_trades import _TARGET_PRODUCTS
from logger_setup import RateLimitedLogger
from state import state

_CT = ZoneInfo("America/Chicago")
_ROOTS = ("ES", "NQ", "RTY", "ZN", "CL", "GC")

# The session most tests run in: trade date Wednesday 2027-01-06, open Tuesday 01-05 at
# 17:00 CST (23:00 UTC).
_OPEN = datetime(2027, 1, 5, 17, 0, tzinfo=_CT)
# The monotonic clock at that open: seconds of uptime, nowhere near the epoch.
_MONO_AT_OPEN = 20_000.5

_FEED = "uw-stream futures feed silent: ES and NQ (whole feed or exchange halt)"
_SEEN = "futures silence watch: every root seen"
_SUMMARY = "futures silence watch: session summary"
_ENDED = "futures silence feed rule ended"
_HELD = "futures silence email held by the cooldown"
_DROPPED = "futures silence held email dropped"
_CHECK_FAILED = "futures silence check failed"
_RECONNECT_FAILED = "futures silence reconnect failed"


def _root_message(*roots: str) -> str:
    return "uw-stream futures feed silent: " + ", ".join(roots)


def _at(hh: int, mm: int = 0, ss: int = 0, *, day: int = 6) -> datetime:
    """A CT wall time in January 2027; the 6th unless ``day`` says otherwise."""
    return datetime(2027, 1, day, hh, mm, ss, tzinfo=_CT)


def _mono(wall: datetime) -> float:
    """The monotonic clock at ``wall``, on the tests' one timeline."""
    return _MONO_AT_OPEN + (wall - _OPEN).total_seconds()


class _Feed:
    """Each root's frames on the tests' timeline, and the handler's stamps at a pass."""

    def __init__(self) -> None:
        self._frames: dict[str, list[float]] = {root: [] for root in _ROOTS}

    def trade(
        self, roots: Iterable[str], start: datetime, end: datetime, every_s: int = 10
    ) -> _Feed:
        """Frames every ``every_s`` seconds from ``start`` to ``end``, both included."""
        for root in roots:
            at = start
            while at <= end:
                self._frames[root].append(_mono(at))
                at += timedelta(seconds=every_s)
            self._frames[root].sort()
        return self

    def frame(self, root: str, at: datetime) -> _Feed:
        self._frames[root].append(_mono(at))
        self._frames[root].sort()
        return self

    def stop(self, root: str, at: datetime) -> _Feed:
        """Drop the root's frames after ``at``: its last frame is at or before it."""
        self._frames[root] = [t for t in self._frames[root] if t <= _mono(at)]
        return self

    def stamps_at(self, wall: datetime) -> dict[str, float]:
        """``FuturesTradesHandler.last_frame_at`` at ``wall``: each root's latest frame."""
        now = _mono(wall)
        stamps: dict[str, float] = {}
        for root, frames in self._frames.items():
            i = bisect_right(frames, now)
            if i:
                stamps[root] = frames[i - 1]
        return stamps


class _Run:
    """Drives ``_check`` over a ``_Feed`` every 30 s and records each email with its pass."""

    def __init__(
        self,
        monkeypatch,
        feed: _Feed,
        *,
        connected: bool = True,
        started: datetime = _OPEN - timedelta(hours=1),
    ) -> None:
        self.feed = feed
        self.watch = fs._Watch(started_at=_mono(started))
        self.connector = MagicMock(spec=Connector)
        self.connector.name = "conn1"
        self.connector.channels = ["futures_trades", "flow-alerts", "option_trades:SPY"]
        self.connector.force_reconnect.return_value = True
        self.now: datetime | None = None
        self.sent: list[tuple[datetime, str, dict]] = []
        monkeypatch.setattr(fs, "capture_message", self._capture)
        state.set_connection("conn1", connected)

    def _capture(self, message: str, **kwargs) -> None:
        assert self.now is not None
        self.sent.append((self.now, message, kwargs))

    def until(self, start: datetime, end: datetime) -> _Run:
        at = start
        while at <= end:
            self.now = at
            fs._check(
                self.watch, self.feed.stamps_at(at), self.connector, _mono(at), at.astimezone(UTC)
            )
            at += timedelta(seconds=FUTURES_SILENCE_CHECK_S)
        return self

    @property
    def emails(self) -> list[tuple[str, str]]:
        """Each email as (CT pass time, message)."""
        return [(at.strftime("%H:%M:%S"), message) for at, message, _kwargs in self.sent]

    def context(self, i: int) -> dict:
        return self.sent[i][2]["context"]

    def root(self, name: str) -> fs._Root:
        assert self.watch.session is not None
        return self.watch.session.roots[name]


@pytest.fixture(autouse=True)
def _isolated(monkeypatch):
    """No connection flags from another test."""
    monkeypatch.setattr(state, "connections", {})


@pytest.fixture
def logs(monkeypatch) -> dict[str, list[tuple[str, dict]]]:
    """Every ``log.info`` and ``log.warning`` the module makes, as (message, extra).

    The project logger sets ``propagate=False``, so ``caplog`` never sees it.
    """
    out: dict[str, list[tuple[str, dict]]] = {"info": [], "warning": []}
    for level, sink in out.items():
        monkeypatch.setattr(
            fs.log,
            level,
            lambda msg, *_a, _sink=sink, **kw: _sink.append((msg, kw.get("extra", {}))),
        )
    return out


@pytest.fixture
def errors(monkeypatch) -> list[tuple[str, dict]]:
    """Every error logged through ``rate_limited_log``, as (message, extra), on a fresh limiter.

    Its Sentry event goes through ``sentry_setup.capture_message``, replaced here, so no test
    sends one.
    """
    out: list[tuple[str, dict]] = []
    monkeypatch.setattr(fs, "rate_limited_log", RateLimitedLogger())
    monkeypatch.setattr(fs.log, "error", lambda msg, *_a, **kw: out.append((msg, kw["extra"])))
    monkeypatch.setattr("sentry_setup.capture_message", MagicMock())
    return out


def _messages(lines: list[tuple[str, dict]], message: str) -> list[dict]:
    return [extra for msg, extra in lines if msg == message]


# --- the constants ---------------------------------------------------------------------


def test_the_constants_are_the_spec_values():
    assert dict(FUTURES_SILENCE_LIMIT_S) == {
        "ES": 300,
        "NQ": 300,
        "GC": 600,
        "CL": 900,
        "RTY": 1200,
        "ZN": 1800,
    }
    assert FUTURES_SILENCE_CHECK_S == 30.0
    assert datetime(2027, 1, 1, 12, 0).time() == FUTURES_SILENCE_HALF_DAY_STOP_CT
    assert FUTURES_SILENCE_EMAIL_COOLDOWN_S == 1800.0
    assert FUTURES_SILENCE_RECONNECT_COOLDOWN_S == 1800.0


def test_the_limits_cover_exactly_the_handlers_roots():
    assert set(FUTURES_SILENCE_LIMIT_S) == _TARGET_PRODUCTS


def test_es_and_nq_share_one_limit():
    """Rule 1's one-check margin works only while the two limits are equal."""
    assert FUTURES_SILENCE_LIMIT_S["ES"] == FUTURES_SILENCE_LIMIT_S["NQ"]


# --- watch_open ------------------------------------------------------------------------


def _utc(wall: datetime) -> datetime:
    return wall.astimezone(UTC)


@pytest.mark.parametrize(
    "wall",
    [
        _at(16, 0),  # the daily break starts at 16:00 CT on the trade date
        _at(16, 59, 59),
        datetime(2027, 1, 9, 12, 0, tzinfo=_CT),  # Saturday
        datetime(2027, 1, 10, 16, 59, tzinfo=_CT),  # Sunday, a minute before the open
        datetime(2027, 1, 17, 20, 0, tzinfo=_CT),  # Sunday night before MLK Day (closed)
        datetime(2026, 12, 24, 20, 0, tzinfo=_CT),  # the evening before Christmas (closed)
    ],
    ids=["break-start", "break-end", "saturday", "sunday-before-open", "mlk-eve", "christmas-eve"],
)
def test_watch_open_is_none_in_the_break_on_a_weekend_and_before_a_closed_date(wall):
    assert watch_open(_utc(wall)) is None


def test_watch_open_is_the_session_open_in_utc_through_the_session():
    expected = datetime(2027, 1, 5, 23, 0, tzinfo=UTC)
    for wall in (_at(17, 0, day=5), _at(2, 0), _at(12, 0), _at(15, 59, 59)):
        assert watch_open(_utc(wall)) == expected


@pytest.mark.parametrize("day", [datetime(2026, 11, 27), datetime(2026, 12, 24)], ids=str)
def test_on_a_half_day_the_watch_stops_at_noon_ct(day):
    def ct(hh, mm, ss=0):
        return datetime(day.year, day.month, day.day, hh, mm, ss, tzinfo=_CT)

    opened = datetime(day.year, day.month, day.day - 1, 17, 0, tzinfo=_CT).astimezone(UTC)
    assert watch_open(_utc(ct(11, 59, 30))) == opened
    assert watch_open(_utc(ct(12, 0))) is None
    # The feed window itself runs on to 12:15 CT.
    assert fs.market_calendar.feed_window_start(_utc(ct(12, 0))) == opened


@pytest.mark.parametrize(
    "evening",
    [datetime(2026, 11, 26, 20, 0, tzinfo=_CT), datetime(2026, 12, 23, 20, 0, tzinfo=_CT)],
    ids=["thanksgiving-evening", "christmas-eve-eve"],
)
def test_the_evening_before_a_half_day_is_watched(evening):
    opened = evening.replace(hour=17).astimezone(UTC)
    assert watch_open(_utc(evening)) == opened


# --- silent_roots and over_limit ------------------------------------------------------------

_NOW_MONO = 10_000.5
_NOW_WALL = datetime(2027, 1, 6, 8, 0, tzinfo=UTC)  # 02:00 CT


def _silences(stamps, *, floors=None, watcher_start=0.5, window_open=None):
    return silent_roots(
        _NOW_MONO,
        _NOW_WALL,
        window_open or (_NOW_WALL - timedelta(hours=9)),
        stamps,
        floors or {},
        watcher_start,
    )


def test_silent_roots_gives_every_root_its_seconds_since_its_last_frame():
    stamps = {root: _NOW_MONO - 10.0 * (i + 1) for i, root in enumerate(_ROOTS)}

    assert _silences(stamps) == {root: 10.0 * (i + 1) for i, root in enumerate(_ROOTS)}


@pytest.mark.parametrize("root", _ROOTS)
def test_a_root_is_over_its_limit_at_the_limit_and_past_it_not_under_it(root):
    limit = FUTURES_SILENCE_LIMIT_S[root]
    fresh = dict.fromkeys(_ROOTS, 0.0)

    assert over_limit({**fresh, root: limit - 0.5}) == set()
    assert over_limit({**fresh, root: float(limit)}) == {root}
    assert over_limit({**fresh, root: limit + 0.5}) == {root}


def test_silence_counts_from_the_window_open_when_the_last_frame_is_older():
    stamps = dict.fromkeys(_ROOTS, _NOW_MONO - 40000.0)
    # Opened 600 s ago; the watcher started long before.
    silences = _silences(stamps, window_open=_NOW_WALL - timedelta(seconds=600))

    assert set(silences.values()) == {600.0}


def test_silence_counts_from_the_watcher_start_after_a_redeploy():
    # Opened 9 h ago; the watcher started 120 s ago; no frame yet, or only old ones.
    silences = _silences({"ES": _NOW_MONO - 5_000.0}, watcher_start=_NOW_MONO - 120.0)

    assert set(silences.values()) == {120.0}


def test_silence_counts_from_a_roots_floor_when_it_is_the_latest():
    stamps = dict.fromkeys(_ROOTS, _NOW_MONO - 1000.0)
    silences = _silences(stamps, floors={"ZN": _NOW_MONO - 30.0})

    assert silences["ZN"] == 30.0
    assert silences["ES"] == 1_000.0


def test_silent_roots_keeps_the_two_clocks_apart():
    """Production's monotonic clock is uptime, a few thousand seconds; the wall clock is the
    epoch, about 1.8e9 s. The open is moved onto the monotonic clock by the seconds since it,
    never compared with a stamp through ``window_open.timestamp()``."""
    now_mono = 1_234.5
    now_wall = datetime(2027, 1, 6, 8, 0, tzinfo=UTC)
    window_open = now_wall - timedelta(hours=1)

    silences = silent_roots(
        now_mono,
        now_wall,
        window_open,
        {"ES": now_mono - 10.0, "NQ": now_mono - 4_000.0},
        {},
        now_mono - 7_200.0,
    )

    assert silences["ES"] == 10.0
    # NQ's last frame is before the open, and no other root has one: the open's 3600 s.
    assert {root: silences[root] for root in ("NQ", "RTY", "ZN", "CL", "GC")} == dict.fromkeys(
        ("NQ", "RTY", "ZN", "CL", "GC"), 3_600.0
    )


# --- the alarm state: the spec's examples --------------------------------------------------


@pytest.mark.parametrize("nq_behind_s", [4, 25], ids=["4s-apart", "25s-apart"])
def test_example_1_a_dead_feed_sends_one_rule_1_email_and_resets_the_quiet_roots(
    monkeypatch, nq_behind_s
):
    """ES dies at 02:00:00 and NQ a few seconds later; ZN has been quiet since 01:58. The
    thin roots pass their limits in the outage and send nothing. The feed (ZN aside) returns
    at 02:40, and ZN, which had no frame in it, counts afresh from that pass."""
    feed = _Feed().trade(("ES", "NQ", "RTY", "CL", "GC"), _at(1, 50), _at(2, 0))
    feed.trade(("ZN",), _at(1, 50), _at(1, 58))
    feed.frame("NQ", _at(2, 0, nq_behind_s))
    feed.trade(("ES", "NQ", "RTY", "CL", "GC"), _at(2, 40), _at(3, 20))
    run = _Run(monkeypatch, feed).until(_at(1, 50), _at(2, 40))

    assert run.emails == [("02:05:00", _FEED)]
    assert run.root("ZN").floor == _mono(_at(2, 40))
    assert run.root("ZN").fired_at is None
    for root in ("ES", "NQ", "RTY", "CL", "GC"):
        assert run.root(root).floor is None, root

    run.until(_at(2, 40, 30), _at(3, 10))

    assert run.emails == [("02:05:00", _FEED), ("03:10:00", _root_message("ZN"))]


def test_es_and_nq_dying_more_than_one_check_apart_send_es_first(monkeypatch):
    """The margin is one check: NQ 35 s behind ES is outside it, so ES fires alone first."""
    feed = _Feed().trade(_ROOTS, _at(1, 50), _at(2, 0))
    feed.frame("NQ", _at(2, 0, 35))
    run = _Run(monkeypatch, feed).until(_at(1, 50), _at(2, 10))

    assert run.emails == [("02:05:00", _root_message("ES")), ("02:05:30", _FEED)]


def test_example_2_a_short_outage_sends_no_email_for_a_thin_root_afterwards(monkeypatch):
    """ZN's last frame was at 01:58. After a 02:00-02:20 outage its floor is 02:20, so an
    ordinary 9 minutes of quiet after the outage (to 02:29) sends nothing, though ZN has then
    been 31 minutes without a frame."""
    feed = _Feed().trade(("ES", "NQ", "RTY", "CL", "GC"), _at(1, 50), _at(2, 0))
    feed.trade(("ZN",), _at(1, 50), _at(1, 58))
    feed.trade(("ES", "NQ", "RTY", "CL", "GC"), _at(2, 20), _at(2, 45))
    feed.trade(("ZN",), _at(2, 29), _at(2, 45))
    run = _Run(monkeypatch, feed).until(_at(1, 50), _at(2, 45))

    assert run.emails == [("02:05:00", _FEED)]


def test_example_3_zn_then_gc_then_the_whole_feed_send_three_emails(monkeypatch):
    feed = _Feed().trade(("ES", "NQ", "RTY", "CL"), _at(0, 50), _at(3, 0))
    feed.trade(("ZN",), _at(0, 50), _at(1, 0))
    feed.trade(("GC",), _at(0, 50), _at(1, 26))
    run = _Run(monkeypatch, feed).until(_at(0, 50), _at(3, 15))

    assert run.emails == [
        ("01:30:00", _root_message("ZN")),
        ("01:36:00", _root_message("GC")),
        ("03:05:00", _FEED),
    ]


def test_example_4_a_thin_root_near_its_limit_fires_before_rule_1(monkeypatch):
    """GC, quiet since 01:54, passes 10 minutes a pass before ES and NQ pass 5."""
    feed = _Feed().trade(("ES", "NQ", "RTY", "ZN", "CL"), _at(1, 50), _at(2, 0))
    feed.trade(("GC",), _at(1, 50), _at(1, 54))
    run = _Run(monkeypatch, feed).until(_at(1, 50), _at(2, 15))

    assert run.emails == [("02:04:00", _root_message("GC")), ("02:05:00", _FEED)]


def test_example_5_a_root_that_traded_through_rule_1_emails_on_its_own(monkeypatch):
    """An equity-only halt at 08:00: ES, NQ and RTY stop, CL, GC and ZN trade on. CL stops at
    08:20 while the halt goes on. RTY, with no frame since rule 1 started, passes its 20
    minutes at 08:20 and sends nothing."""
    feed = _Feed().trade(_ROOTS, _at(7, 50), _at(8, 0))
    feed.trade(("GC", "ZN"), _at(8, 0), _at(9, 10))
    feed.trade(("CL",), _at(8, 0), _at(8, 20))
    feed.trade(("ES", "NQ", "RTY"), _at(9, 0), _at(9, 10))
    run = _Run(monkeypatch, feed).until(_at(7, 50), _at(9, 10))

    assert run.emails == [("08:05:00", _FEED), ("08:35:00", _root_message("CL"))]
    silent = run.context(0)["silent_s"]
    assert set(silent) == set(_ROOTS)
    assert silent["ES"] == 300.0
    assert max(silent["CL"], silent["GC"], silent["ZN"]) < FUTURES_SILENCE_CHECK_S


def test_example_6_a_trickle_emails_once_per_cooldown_and_a_held_email_goes_when_it_lifts(
    monkeypatch, logs
):
    """ES and the thin roots die at 02:00; NQ trickles one frame every 6 minutes until 02:48,
    then dies for good. Rule 1 starts 5 minutes after each NQ frame and ends at the next one.
    Each start inside the cooldown is held, then dropped when NQ's next frame ends it. The
    start at 02:53 is held, and goes out when the cooldown from the 02:35 email lifts at
    03:05."""
    feed = _Feed().trade(_ROOTS, _at(1, 50), _at(2, 0))
    for minute in range(6, 49, 6):
        feed.frame("NQ", _at(2, minute))
    run = _Run(monkeypatch, feed).until(_at(1, 50), _at(3, 30))

    assert run.emails == [("02:05:00", _FEED), ("02:35:00", _FEED), ("03:05:00", _FEED)]
    # Held: the starts at 02:11, 02:17, 02:23, 02:29, 02:41, 02:47 and 02:53.
    held = _messages(logs["info"], _HELD)
    assert [extra["key"] for extra in held] == ["feed"] * 7
    # Dropped: all of them but the last, each by the NQ frame a minute later.
    dropped = _messages(logs["info"], _DROPPED)
    assert [(extra["key"], extra["reason"]) for extra in dropped] == [
        ("feed", "feed rule ended")
    ] * 6


# --- the alarm state: more cases -------------------------------------------------------


def test_nq_resumes_and_es_does_not_es_emails_after_a_fresh_five_minutes(monkeypatch, logs):
    feed = _Feed().trade(_ROOTS, _at(1, 50), _at(2, 0))
    feed.trade(("NQ", "RTY", "ZN", "CL", "GC"), _at(2, 20), _at(2, 35))
    run = _Run(monkeypatch, feed).until(_at(1, 50), _at(2, 35))

    assert run.emails == [("02:05:00", _FEED), ("02:25:00", _root_message("ES"))]
    (ended,) = _messages(logs["info"], _ENDED)
    assert ended["fresh_roots"] == ["ES"]
    assert ended["duration_s"] == 900.0


def test_rule_1_ending_resets_only_the_roots_it_covered(monkeypatch, logs):
    """GC emails at 01:00, prints once at 01:05 and fires again at 01:15, inside its cooldown:
    held. ES, NQ, RTY and ZN stop at 01:20 and rule 1 starts at 01:25; CL trades on to 01:35.
    At 01:30 GC's cooldown lifts, but rule 1 covers it. ES and NQ return at 01:40 and rule 1
    ends: RTY, ZN and GC start fresh, GC's held email is dropped, and CL, which traded
    through, keeps its own clock and fires at 01:50, 15 minutes after its last frame."""
    feed = _Feed().trade(_ROOTS, _at(0, 40), _at(0, 50))
    feed.trade(("ES", "NQ", "RTY", "ZN", "CL"), _at(0, 50), _at(1, 20))
    feed.frame("GC", _at(1, 5))
    feed.trade(("CL",), _at(1, 20), _at(1, 35))
    feed.trade(("ES", "NQ"), _at(1, 40), _at(1, 55))
    feed.trade(("GC",), _at(1, 45), _at(1, 55))
    run = _Run(monkeypatch, feed).until(_at(0, 40), _at(1, 40))

    for root in ("RTY", "ZN", "GC"):
        assert run.root(root).floor == _mono(_at(1, 40)), root
        assert run.root(root).fired_at is None, root
        assert run.root(root).held is False, root
    for root in ("ES", "NQ", "CL"):
        assert run.root(root).floor is None, root
    assert [(e["key"], e["reason"]) for e in _messages(logs["info"], _DROPPED)] == [
        ("GC", "started fresh")
    ]

    run.until(_at(1, 40, 30), _at(1, 55))

    assert run.emails == [
        ("01:00:00", _root_message("GC")),
        ("01:25:00", _FEED),
        ("01:50:00", _root_message("CL")),
    ]


def test_a_fired_root_stays_quiet_then_is_armed_by_a_frame_and_emails_again(monkeypatch):
    feed = _Feed().trade(_ROOTS, _at(0, 50), _at(2, 10)).stop("CL", _at(1, 0))
    feed.frame("CL", _at(1, 40))
    run = _Run(monkeypatch, feed).until(_at(0, 50), _at(2, 10))

    # Silent from 01:00 to 01:40 sends one email, not one a pass; the frame at 01:40 arms CL
    # and the next 15 minutes of quiet, 40 minutes after the first email, send another.
    assert run.emails == [("01:15:00", _root_message("CL")), ("01:55:00", _root_message("CL"))]


def _cl_fires_inside_its_cooldown() -> _Feed:
    """CL stops at 01:00 (email at 01:15), prints once at 01:20 and fires again at 01:35, ten
    minutes before its cooldown lifts at 01:45."""
    feed = _Feed().trade(("ES", "NQ", "RTY", "ZN", "GC"), _at(0, 50), _at(2, 0))
    feed.trade(("CL",), _at(0, 50), _at(1, 0))
    feed.frame("CL", _at(1, 20))
    return feed


def test_a_held_root_email_goes_when_the_cooldown_lifts_with_the_roots_firing_then(
    monkeypatch, logs
):
    feed = _cl_fires_inside_its_cooldown().stop("GC", _at(1, 35))
    run = _Run(monkeypatch, feed).until(_at(0, 50), _at(2, 0))

    # GC stops at 01:35 and fires at 01:45, the pass CL's cooldown lifts: one email for both.
    assert run.emails == [
        ("01:15:00", _root_message("CL")),
        ("01:45:00", _root_message("CL", "GC")),
    ]
    assert run.context(1)["silent_s"] == {"CL": 1_500.0, "GC": 600.0}
    (held,) = _messages(logs["info"], _HELD)
    assert held == {"key": "CL", "since_last_email_s": 1_200.0}


def test_a_held_root_email_is_dropped_when_the_root_prints_first(monkeypatch, logs):
    feed = _cl_fires_inside_its_cooldown()
    feed.trade(("CL",), _at(1, 40), _at(2, 0))
    run = _Run(monkeypatch, feed).until(_at(0, 50), _at(2, 0))

    assert run.emails == [("01:15:00", _root_message("CL"))]
    assert [(e["key"], e["reason"]) for e in _messages(logs["info"], _DROPPED)] == [
        ("CL", "root printed")
    ]


def test_everything_resets_when_the_watch_ends_after_the_summary_line(monkeypatch, logs):
    """The afternoon of trade date 01-06: rule 1 from 15:05 to 15:10 leaves ZN a floor (ZN
    emails at 15:40); CL emails at 15:35, prints once at 15:40 and fires again at 15:55,
    held. At 16:00 the window closes: one summary line for the session, then a clean slate.
    The next session opens at 17:00 with CL still quiet, and CL's held email is not sent."""
    feed = _Feed().trade(_ROOTS, _at(14, 50), _at(15, 0))
    feed.trade(("CL",), _at(15, 0), _at(15, 20))
    feed.frame("CL", _at(15, 40))
    feed.trade(("ES", "NQ", "RTY", "GC"), _at(15, 10), _at(16, 0))
    feed.trade(("ES", "NQ", "RTY", "ZN", "GC"), _at(17, 0), _at(17, 10))
    run = _Run(monkeypatch, feed).until(_at(14, 50), _at(15, 59, 30))

    assert run.root("CL").held is True
    assert _messages(logs["info"], _SUMMARY) == []

    run.until(_at(16, 0), _at(17, 10))

    assert run.emails == [
        ("15:05:00", _FEED),
        ("15:35:00", _root_message("CL")),
        ("15:40:00", _root_message("ZN")),
    ]
    (summary,) = _messages(logs["info"], _SUMMARY)
    assert summary["window_open"] == "2027-01-05T23:00:00+00:00"
    assert summary["fires"] == {"ES": 0, "NQ": 0, "RTY": 0, "ZN": 1, "CL": 2, "GC": 0}
    assert summary["feed_rule_started"] is True
    assert summary["longest_silence_s"]["ZN"] == 2_970.0  # 15:10 floor to the 15:59:30 pass
    assert summary["longest_silence_s"]["CL"] == 1_170.0  # 15:20 to the 15:39:30 pass
    assert summary["longest_silence_s"]["ES"] == 570.0  # 15:00 to the 15:09:30 pass
    # The new session: its own open, and nothing carried over.
    assert run.watch.session is not None
    assert run.watch.session.window_open == datetime(2027, 1, 6, 23, 0, tzinfo=UTC)
    assert run.root("ZN").floor is None
    assert run.root("CL").fired_at is None
    assert run.root("CL").held is False


def test_the_every_root_seen_line_logs_once_when_the_sixth_root_arrives(monkeypatch, logs):
    feed = _Feed()
    for root, at in (
        ("ES", _at(17, 0, 0, day=5)),
        ("NQ", _at(17, 0, 1, day=5)),
        ("RTY", _at(17, 0, 12, day=5)),
        ("CL", _at(17, 0, 40, day=5)),
        ("GC", _at(17, 1, 5, day=5)),
        ("ZN", _at(17, 3, 10, day=5)),
    ):
        feed.frame(root, at)
    feed.trade(_ROOTS, _at(17, 3, 40, day=5), _at(17, 10, day=5))
    run = _Run(monkeypatch, feed).until(_at(16, 59, 30, day=5), _at(17, 3, day=5))

    assert _messages(logs["info"], _SEEN) == []

    run.until(_at(17, 3, 30, day=5), _at(17, 10, day=5))

    (seen,) = _messages(logs["info"], _SEEN)
    assert seen["window_open"] == "2027-01-05T23:00:00+00:00"
    assert seen["seen_after_open_s"] == {
        "ES": 0.0,
        "NQ": 1.0,
        "RTY": 12.0,
        "ZN": 190.0,
        "CL": 40.0,
        "GC": 65.0,
    }
    assert seen["watcher_started_after_open_s"] == 0.0
    assert run.emails == []


def test_nothing_is_watched_outside_the_window(monkeypatch):
    # Nothing trades on a Saturday; a whole day of passes sends nothing and opens no session.
    run = _Run(monkeypatch, _Feed())
    run.until(datetime(2027, 1, 9, 0, 0, tzinfo=_CT), datetime(2027, 1, 9, 2, 0, tzinfo=_CT))

    assert run.emails == []
    assert run.watch.session is None


# --- the email ---------------------------------------------------------------------------


def _cl_and_gc_fire_at_0115() -> _Feed:
    feed = _Feed().trade(("ES", "NQ", "RTY", "ZN"), _at(0, 50), _at(1, 20))
    feed.trade(("CL",), _at(0, 50), _at(1, 0))
    feed.trade(("GC",), _at(0, 50), _at(1, 5))
    return feed


def test_the_rule_2_email_by_name(monkeypatch):
    run = _Run(monkeypatch, _cl_and_gc_fire_at_0115()).until(_at(0, 50), _at(1, 20))

    ((at, message, kwargs),) = run.sent
    assert at == _at(1, 15)
    assert message == "uw-stream futures feed silent: CL, GC"
    assert kwargs["level"] == "error"
    assert kwargs["tags"] == {"component": "stuck_sockets", "alert": "futures_silent"}
    assert kwargs["context"] == {
        "rule": "root",
        "silent_s": {"CL": 900.0, "GC": 600.0},
        "limits_s": {"CL": 900, "GC": 600},
        "socket": "conn1",
        "connected": True,
        "window_open": "2027-01-05T23:00:00+00:00",
        "uptime_s": 33_300.0,  # the watcher started at 16:00 CT the day before
        "note": "silence can be on the exchange's side (a CME halt)",
    }
    # Rule 2 never reconnects.
    run.connector.force_reconnect.assert_not_called()


def test_the_email_says_not_connected_when_the_socket_is_down(monkeypatch):
    run = _Run(monkeypatch, _cl_and_gc_fire_at_0115(), connected=False)
    run.until(_at(0, 50), _at(1, 20))

    assert run.context(0)["connected"] is False


def _whole_feed_dies_at_0200() -> _Feed:
    return _Feed().trade(_ROOTS, _at(1, 50), _at(2, 0))


def test_the_rule_1_email_by_name(monkeypatch):
    run = _Run(monkeypatch, _whole_feed_dies_at_0200()).until(_at(1, 50), _at(2, 5))

    ((_at_pass, message, kwargs),) = run.sent
    assert message == _FEED
    assert kwargs["level"] == "error"
    assert kwargs["tags"] == {"component": "stuck_sockets", "alert": "futures_silent"}
    context = kwargs["context"]
    assert set(context) == {
        "rule",
        "silent_s",
        "limits_s",
        "socket",
        "connected",
        "window_open",
        "uptime_s",
        "note",
        "reconnect",
    }
    assert context["rule"] == "feed"
    assert context["silent_s"] == dict.fromkeys(_ROOTS, 300.0)
    assert context["limits_s"] == dict(FUTURES_SILENCE_LIMIT_S)
    assert (context["socket"], context["connected"]) == ("conn1", True)


# --- the reconnect ---------------------------------------------------------------------------


def test_rule_1_forces_one_reconnect_of_a_connected_socket(monkeypatch):
    run = _Run(monkeypatch, _whole_feed_dies_at_0200()).until(_at(1, 50), _at(2, 30))

    run.connector.force_reconnect.assert_called_once_with("futures_silent")
    assert run.context(0)["reconnect"] == "forced"


def test_rule_1_does_not_reconnect_a_socket_that_is_down(monkeypatch):
    run = _Run(monkeypatch, _whole_feed_dies_at_0200(), connected=False)
    run.until(_at(1, 50), _at(2, 10))

    run.connector.force_reconnect.assert_not_called()
    assert run.context(0)["reconnect"] == "not connected"
    assert run.context(0)["connected"] is False


def _dies_twice() -> _Feed:
    """The feed dies at 02:00 (rule 1 at 02:05), every root prints once at 02:10 (rule 1
    ends), and the feed dies again (rule 1 at 02:15, its email held until 02:35)."""
    feed = _whole_feed_dies_at_0200()
    for root in _ROOTS:
        feed.frame(root, _at(2, 10))
    return feed


def test_a_second_rule_1_start_inside_the_reconnect_cooldown_does_not_reconnect(monkeypatch):
    run = _Run(monkeypatch, _dies_twice()).until(_at(1, 50), _at(2, 40))

    assert run.emails == [("02:05:00", _FEED), ("02:35:00", _FEED)]
    run.connector.force_reconnect.assert_called_once_with("futures_silent")
    # The held email reports the outcome from when its rule 1 started, at 02:15.
    assert [run.context(i)["reconnect"] for i in (0, 1)] == ["forced", "cooldown"]


def test_a_reconnect_that_did_nothing_is_not_acted_and_starts_no_cooldown(monkeypatch):
    """The second start's email is held until 02:35, and its reconnect is still tried at the
    start, 02:15: the reconnect never waits for the email."""
    run = _Run(monkeypatch, _dies_twice())
    run.connector.force_reconnect.side_effect = [False, True]
    run.until(_at(1, 50), _at(2, 15))

    assert run.emails == [("02:05:00", _FEED)]
    assert run.connector.force_reconnect.call_count == 2

    run.until(_at(2, 15, 30), _at(2, 40))

    assert [run.context(i)["reconnect"] for i in (0, 1)] == ["not acted", "forced"]


def test_a_held_rule_1_start_logs_its_reconnect_outcome_on_the_held_line(monkeypatch, logs):
    """The second start (02:15) forces a reconnect, which fixes the feed: ES and NQ are back
    at 02:20, before the cooldown lifts, so its email is dropped. The held line is then the
    only record of that start's reconnect."""
    feed = _dies_twice().trade(("ES", "NQ"), _at(2, 20), _at(2, 25))
    run = _Run(monkeypatch, feed)
    run.connector.force_reconnect.side_effect = [False, True]
    run.until(_at(1, 50), _at(2, 25))

    assert run.emails == [("02:05:00", _FEED)]
    assert run.context(0)["reconnect"] == "not acted"
    held = [extra for message, extra in logs["info"] if message == _HELD]
    assert held == [{"key": "feed", "since_last_email_s": 600.0, "reconnect": "forced"}]
    assert (_DROPPED, {"key": "feed", "reason": "feed rule ended"}) in logs["info"]


def test_a_reconnect_that_raises_is_logged_the_email_goes_and_the_cooldown_starts(
    monkeypatch, errors
):
    run = _Run(monkeypatch, _dies_twice())
    run.connector.force_reconnect.side_effect = RuntimeError("abort failed")
    run.until(_at(1, 50), _at(2, 40))

    assert run.emails == [("02:05:00", _FEED), ("02:35:00", _FEED)]
    assert [run.context(i)["reconnect"] for i in (0, 1)] == ["raised", "cooldown"]
    run.connector.force_reconnect.assert_called_once()
    ((message, extra),) = errors
    assert message == _RECONNECT_FAILED
    assert (extra["scope"], extra["kind"]) == ("futures_silence", "reconnect")
    assert (extra["socket"], extra["err_type"], extra["err"]) == (
        "conn1",
        "RuntimeError",
        "abort failed",
    )


# --- the loop ----------------------------------------------------------------------------------


def _script_sleep(monkeypatch, passes: int) -> list[float]:
    """Replace asyncio.sleep: the first ``passes`` calls return, the next raises
    CancelledError, which ends the loop. Returns the requested durations."""
    sleeps: list[float] = []

    async def _sleep(seconds: float) -> None:
        sleeps.append(seconds)
        if len(sleeps) > passes:
            raise asyncio.CancelledError()

    monkeypatch.setattr(fs.asyncio, "sleep", _sleep)
    return sleeps


def _script_clocks(monkeypatch, monotonic: list[float], wall: list[datetime]) -> None:
    """Make the module read these monotonic and wall-clock values, one per call.

    Replaces only this module's ``time`` and ``datetime`` names, so asyncio's own clock is
    untouched. The wall clock is a ``datetime`` subclass, so the module's other uses of the
    class (``combine``) still work.
    """
    ticks = iter(monotonic)
    walls = iter(wall)
    monkeypatch.setattr(fs, "time", SimpleNamespace(monotonic=lambda: next(ticks)))

    class _Wall(datetime):
        @classmethod
        def now(cls, tz=None):
            return next(walls)

    monkeypatch.setattr(fs, "datetime", _Wall)


def _loop_args(stamp: float) -> tuple[SimpleNamespace, MagicMock]:
    handler = SimpleNamespace(last_frame_at=dict.fromkeys(_ROOTS, stamp))
    connector = MagicMock(spec=Connector)
    connector.name = "conn1"
    connector.force_reconnect.return_value = True
    state.set_connection("conn1", True)
    return handler, connector


@pytest.mark.asyncio
async def test_the_loop_checks_every_30_s_with_both_clocks_and_counts_from_its_start(monkeypatch):
    """The watcher's start is the monotonic clock when the loop begins: every root's last
    frame is before it, so the first pass (30 s on) finds nothing, and the second (330 s on)
    finds ES and NQ silent for 330 s, counted from the start."""
    sent = MagicMock()
    monkeypatch.setattr(fs, "capture_message", sent)
    sleeps = _script_sleep(monkeypatch, 2)
    wall = _at(2, 0).astimezone(UTC)
    _script_clocks(monkeypatch, [1_000.5, 1_030.5, 1_330.5], [wall, wall + timedelta(seconds=300)])
    handler, connector = _loop_args(999.5)

    with pytest.raises(asyncio.CancelledError):
        await run_futures_silence_watch(handler, connector)

    assert sleeps == [FUTURES_SILENCE_CHECK_S] * 3
    sent.assert_called_once()
    assert sent.call_args.args[0] == _FEED
    assert sent.call_args.kwargs["context"]["silent_s"]["ES"] == 330.0
    assert sent.call_args.kwargs["context"]["uptime_s"] == 330.0


@pytest.mark.asyncio
async def test_a_pass_after_a_long_loop_stall_still_checks(monkeypatch):
    """Unlike the stuck-socket loop, no pass is skipped for lag: the limits are minutes."""
    sent = MagicMock()
    monkeypatch.setattr(fs, "capture_message", sent)
    _script_sleep(monkeypatch, 1)
    _script_clocks(monkeypatch, [1_000.5, 1_400.5], [_at(2, 0).astimezone(UTC)])
    handler, connector = _loop_args(999.5)

    with pytest.raises(asyncio.CancelledError):
        await run_futures_silence_watch(handler, connector)

    sent.assert_called_once()
    assert sent.call_args.kwargs["context"]["silent_s"]["ES"] == 400.0


@pytest.mark.asyncio
async def test_a_failing_pass_is_logged_under_its_own_scope_and_the_next_pass_runs(
    monkeypatch, errors
):
    _script_sleep(monkeypatch, 2)
    wall = _at(2, 0).astimezone(UTC)
    _script_clocks(monkeypatch, [1_000.5, 1_030.5, 1_060.5], [wall, wall])
    window = MagicMock(side_effect=[RuntimeError("boom"), None])
    monkeypatch.setattr(fs.market_calendar, "feed_window_start", window)
    handler, connector = _loop_args(999.5)

    with pytest.raises(asyncio.CancelledError):
        await run_futures_silence_watch(handler, connector)

    assert window.call_count == 2
    ((message, extra),) = errors
    assert message == _CHECK_FAILED
    assert (extra["scope"], extra["kind"]) == ("futures_silence", "check")
    assert (extra["err_type"], extra["err"]) == ("RuntimeError", "boom")


@pytest.mark.asyncio
async def test_a_failing_pass_sends_its_sentry_event_outside_the_stuck_sockets_email_rule(
    monkeypatch, errors
):
    sentry = MagicMock()
    monkeypatch.setattr("sentry_setup.capture_message", sentry)
    _script_sleep(monkeypatch, 1)
    _script_clocks(monkeypatch, [1_000.5, 1_030.5], [_at(2, 0).astimezone(UTC)])
    monkeypatch.setattr(
        fs.market_calendar, "feed_window_start", MagicMock(side_effect=RuntimeError("boom"))
    )
    handler, connector = _loop_args(999.5)

    with pytest.raises(asyncio.CancelledError):
        await run_futures_silence_watch(handler, connector)

    sentry.assert_called_once()
    assert sentry.call_args.kwargs["tags"] == {"component": "futures_silence", "kind": "check"}


@pytest.mark.asyncio
async def test_cancelling_the_task_ends_it():
    handler, connector = _loop_args(0.0)
    task = asyncio.create_task(run_futures_silence_watch(handler, connector))
    await asyncio.sleep(0)  # into the first sleep

    task.cancel()
    await asyncio.wait({task}, timeout=1.0)

    assert task.cancelled()
