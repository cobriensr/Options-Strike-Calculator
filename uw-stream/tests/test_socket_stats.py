"""Tests for socket_stats: per-socket frame counters and the twin-silence warning.

Every option_trades:<TICKER> channel is joined on two sockets (conn0 and conn6,
conn1 and conn7), so a socket that goes quiet while its twin keeps receiving has
missed frames the twin did not. These pin the counting, the twin map, and the
ring arithmetic the warning depends on: the strictly-inside window, the
absolute-bucket stamps that stop an old slot from aliasing into a new window,
and the ring wrap.

Times are monotonic-style seconds. ``_B`` is a bucket boundary (0.1 s buckets),
so ``_B + 0.05`` is the middle of a bucket and no test sits on a rounding edge.
"""

from __future__ import annotations

from datetime import UTC, datetime
from unittest.mock import MagicMock, patch

import pytest

import socket_stats
from config import Settings
from socket_stats import (
    BUCKETS_PER_S,
    RING_BUCKETS,
    SILENCE_S,
    TRADE_FRAME_MIN_LEN,
    TWIN_MIN_FRAMES,
    SocketStats,
    twin_map,
)
from state import state

_B = 1000.0

# A real option_trades frame, compact JSON as UW sends it: about 340 characters.
TRADE = (
    '["option_trades:SPY",{"id":"8f8a2c3b-1234-4567-89ab-cdef01234567","underlying_symbol":"SPY",'
    '"option_chain":"SPY261113C00600000","executed_at":1777663500000,"price":"0.55","size":25,'
    '"underlying_price":"600.85","implied_volatility":"0.412","delta":"0.182","open_interest":1450,'
    '"canceled":false,"exchange":"BATS","tags":["ask_side","bullish"]}]'
)
TRADE_BYTES = TRADE.encode()
# The server's join ack for the same channel family: 52 characters, same prefix.
ACK = '["option_trades:SPXW",{"response":{},"status":"ok"}]'
OTHER = '["flow-alerts",{"id":"b"}]'

# The production WS_CHANNELS (README "Channels") before ``futures_blocks`` and
# ``periscope:SPX`` joined it, so the layout test sees the shards, mirrors
# included, without them. The Periscope layout test below adds both.
PRODUCTION = (
    "flow-alerts,off_lit_trades,option_trades_lottery,gex_strike_expiry:SPY,"
    "gex_strike_expiry:QQQ,gex_strike_expiry:SPX,gex_strike_expiry:NDX,"
    "net_flow_lottery,gex_strike_expiry_lottery,futures_trades"
)


@pytest.fixture(autouse=True)
def _fresh_registry(monkeypatch):
    """Every test starts with an empty registry and no twins."""
    monkeypatch.setattr(socket_stats, "_registry", {})
    monkeypatch.setattr(socket_stats, "_twins", {})


@pytest.fixture(autouse=True)
def _fresh_connections(monkeypatch):
    """The stuck test reads ``state.connections``; every test starts with it empty."""
    monkeypatch.setattr(state, "connections", {})


@pytest.fixture
def pair() -> tuple[SocketStats, SocketStats]:
    """conn0 and its twin conn1, registered and linked."""
    socket_stats.set_twins({"conn0": "conn1", "conn1": "conn0"})
    return socket_stats.get("conn0"), socket_stats.get("conn1")


def _feed(stats: SocketStats, times: list[float], raw: str | bytes = TRADE) -> None:
    for t in times:
        stats.on_frame(raw, t)


def _spread(first: float, n: int, buckets: int = 5) -> list[float]:
    """n times spread over ``buckets`` consecutive 0.1 s buckets from ``first``."""
    return [first + 0.1 * (i % buckets) for i in range(n)]


def _warnings(rl: MagicMock) -> list[dict]:
    return [c.kwargs for c in rl.warning.call_args_list if c.kwargs["kind"] == "twin_silence"]


# --- twin_map --------------------------------------------------------------


class TestTwinMap:
    def test_todays_layout_pairs_conn0_with_conn6_and_conn1_with_conn7(self):
        shards = Settings(
            database_url="postgresql://test",
            uw_api_key="test",
            ws_channels=PRODUCTION,
            ws_redundant_option_trades=True,
        ).channel_shards

        assert twin_map(shards) == {
            "conn0": "conn6",
            "conn6": "conn0",
            "conn1": "conn7",
            "conn7": "conn1",
        }

    def test_the_periscope_shard_sits_before_the_mirrors_and_has_no_twin(self):
        """Production's list plus ``futures_blocks`` and ``periscope:SPX``: the mirrors
        move from conn6 and conn7 to conn7 and conn8, and conn6 is Periscope alone."""
        shards = Settings(
            database_url="postgresql://test",
            uw_api_key="test",
            ws_channels=f"{PRODUCTION},futures_blocks,periscope:SPX",
            ws_redundant_option_trades=True,
        ).channel_shards

        assert shards[6] == ["periscope:SPX"]
        assert len(shards) == 9
        assert twin_map(shards) == {
            "conn0": "conn7",
            "conn7": "conn0",
            "conn1": "conn8",
            "conn8": "conn1",
        }

    def test_mirrors_off_leaves_every_shard_without_a_twin(self):
        shards = Settings(
            database_url="postgresql://test",
            uw_api_key="test",
            ws_channels=PRODUCTION,
            ws_redundant_option_trades=False,
        ).channel_shards

        assert twin_map(shards) == {}

    def test_globals_folded_into_a_primary_do_not_break_the_pairing(self):
        shards = [
            ["flow-alerts", "off_lit_trades", "option_trades:SPY", "option_trades:QQQ"],
            ["gex_strike_expiry:SPY"],
            ["option_trades:QQQ", "option_trades:SPY"],
        ]

        assert twin_map(shards) == {"conn0": "conn2", "conn2": "conn0"}

    def test_a_shard_whose_option_trades_have_no_match_has_no_twin(self):
        shards = [
            ["option_trades:SPY", "option_trades:QQQ"],
            ["option_trades:AAPL"],
            ["option_trades:SPY", "option_trades:QQQ"],
        ]

        assert twin_map(shards) == {"conn0": "conn2", "conn2": "conn0"}

    def test_three_shards_with_one_channel_set_are_not_twins(self):
        shards = [["option_trades:SPY"]] * 3

        assert twin_map(shards) == {}

    def test_no_shards_gives_an_empty_map(self):
        assert twin_map([]) == {}


# --- registry ---------------------------------------------------------------


class TestRegistry:
    def test_get_creates_once_and_returns_the_same_object(self):
        first = socket_stats.get("conn3")

        assert socket_stats.get("conn3") is first
        assert first.name == "conn3"

    def test_all_stats_lists_every_registered_shard(self):
        a = socket_stats.get("conn0")
        b = socket_stats.get("conn1")

        assert socket_stats.all_stats() == {"conn0": a, "conn1": b}

    def test_all_stats_is_a_copy(self):
        socket_stats.get("conn0")

        socket_stats.all_stats().clear()

        assert list(socket_stats.all_stats()) == ["conn0"]

    def test_configure_registers_every_shard_and_sets_the_twins(self):
        shards = [["option_trades:SPY"], ["gex_strike_expiry:SPY"], ["option_trades:SPY"]]

        socket_stats.configure(shards)

        assert list(socket_stats.all_stats()) == ["conn0", "conn1", "conn2"]
        assert socket_stats.twin_of("conn0") == "conn2"
        assert socket_stats.twin_of("conn2") == "conn0"
        assert socket_stats.twin_of("conn1") is None

    def test_configure_replaces_the_previous_twins(self):
        socket_stats.set_twins({"conn0": "conn1", "conn1": "conn0"})

        socket_stats.configure([["flow-alerts"]])

        assert socket_stats.twin_of("conn0") is None


# --- frame counting ---------------------------------------------------------


class TestFrameCounting:
    def test_a_str_trade_frame_counts_as_a_trade_frame(self):
        s = SocketStats("conn0")

        s.on_frame(TRADE, _B)

        assert (s.frames, s.trade_frames) == (1, 1)
        assert (s.interval_frames, s.interval_trade_frames) == (1, 1)

    def test_a_bytes_trade_frame_counts_as_a_trade_frame(self):
        s = SocketStats("conn0")

        s.on_frame(TRADE_BYTES, _B)

        assert (s.frames, s.trade_frames) == (1, 1)

    @pytest.mark.parametrize("raw", [OTHER, OTHER.encode()])
    def test_a_non_trade_frame_counts_as_a_frame_only(self, raw):
        s = SocketStats("conn0")

        s.on_frame(raw, _B)

        assert (s.frames, s.trade_frames) == (1, 0)
        assert (s.interval_frames, s.interval_trade_frames) == (1, 0)
        assert s.last_trade_at is None

    def test_the_length_floor_sits_between_a_join_ack_and_a_trade_frame(self):
        assert len(ACK) < TRADE_FRAME_MIN_LEN <= len(TRADE)
        assert TRADE_FRAME_MIN_LEN == 100

    @pytest.mark.parametrize("raw", [ACK, ACK.encode()], ids=["str", "bytes"])
    def test_a_join_ack_counts_as_a_frame_but_not_a_trade_frame(self, raw):
        s = SocketStats("conn0")

        s.on_frame(raw, _B)

        assert (s.frames, s.trade_frames) == (1, 0)
        assert (s.interval_frames, s.interval_trade_frames) == (1, 0)
        assert s.last_trade_at is None

    @pytest.mark.parametrize("ack", [ACK, ACK.encode()], ids=["str", "bytes"])
    def test_a_join_ack_does_not_move_last_trade_at_or_end_a_gap(self, ack):
        s = SocketStats("conn0")
        s.on_frame(TRADE, _B + 0.25)

        s.on_frame(ack, _B + 0.95)

        assert s.last_trade_at == _B + 0.25
        assert s.interval_max_trade_gap_s == 0.0
        assert s.silences == 0

    @pytest.mark.parametrize("as_bytes", [False, True])
    def test_a_frame_at_the_length_floor_is_a_trade_frame_and_one_below_is_not(self, as_bytes):
        head, tail = '["option_trades:SPY",{"x":"', '"}]'
        at_floor = head + "a" * (TRADE_FRAME_MIN_LEN - len(head) - len(tail)) + tail
        below_floor = at_floor[:-4] + tail
        assert (len(at_floor), len(below_floor)) == (TRADE_FRAME_MIN_LEN, TRADE_FRAME_MIN_LEN - 1)
        s = SocketStats("conn0")

        for raw in (below_floor, at_floor):
            s.on_frame(raw.encode() if as_bytes else raw, _B)

        assert (s.frames, s.trade_frames) == (2, 1)

    def test_a_non_trade_frame_does_not_start_or_end_a_gap(self):
        s = SocketStats("conn0")
        s.on_frame(TRADE, _B + 0.05)

        s.on_frame(OTHER, _B + 0.95)
        s.on_frame(TRADE, _B + 1.05)

        assert s.interval_max_trade_gap_s == pytest.approx(1.0)

    def test_a_trade_frame_sets_last_trade_at(self):
        s = SocketStats("conn0")

        s.on_frame(TRADE, _B + 0.25)

        assert s.last_trade_at == _B + 0.25

    def test_a_new_stats_object_starts_empty(self):
        s = SocketStats("conn0")

        assert (s.frames, s.trade_frames, s.silences) == (0, 0, 0)
        assert (s.interval_frames, s.interval_trade_frames, s.interval_silences) == (0, 0, 0)
        assert s.interval_max_trade_gap_s == 0.0
        assert s.last_trade_at is None


# --- gaps and silences ------------------------------------------------------


class TestGaps:
    def test_the_interval_max_gap_is_the_longest_gap_between_trade_frames(self):
        s = SocketStats("conn0")

        _feed(s, [_B + 0.05, _B + 0.15, _B + 0.45, _B + 0.55])

        assert s.interval_max_trade_gap_s == pytest.approx(0.3)

    def test_no_gap_is_measured_across_session_start(self):
        s = SocketStats("conn0")
        s.on_frame(TRADE, _B + 0.05)

        s.session_start(_B + 30.0)
        s.on_frame(TRADE, _B + 60.05)

        assert s.interval_max_trade_gap_s == 0.0
        assert s.silences == 0
        assert s.last_trade_at == _B + 60.05

    def test_session_start_clears_last_trade_at(self):
        s = SocketStats("conn0")
        s.on_frame(TRADE, _B)

        s.session_start(_B + 1.0)

        assert s.last_trade_at is None

    def test_session_start_stamps_the_session_start_time(self):
        s = SocketStats("conn0")
        assert s.session_started_at is None

        s.session_start(_B + 1.0)
        assert s.session_started_at == _B + 1.0

        s.session_start(_B + 7.5)
        assert s.session_started_at == _B + 7.5

    def test_session_start_keeps_the_counters_and_the_ring(self, pair):
        a, b = pair
        _feed(b, _spread(_B + 0.15, 15))

        b.session_start(_B + 0.2)
        a.on_frame(TRADE, _B + 0.05)
        with patch.object(socket_stats, "rate_limited_log") as rl:
            a.on_frame(TRADE, _B + 0.65)

        assert b.trade_frames == 15
        assert len(_warnings(rl)) == 1

    def test_join_acks_before_the_first_trade_of_a_reconnect_do_not_read_as_a_silence(self, pair):
        a, b = pair
        # The twin streams through the 0.6 s between the acks and the first trade.
        _feed(b, _spread(_B + 0.15, 15))

        a.session_start(_B)
        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.06, _B + 0.07], raw=ACK)
            a.on_frame(TRADE, _B + 0.65)

        rl.warning.assert_not_called()
        assert a.silences == 0
        assert a.interval_max_trade_gap_s == 0.0
        assert a.last_trade_at == _B + 0.65

    def test_a_gap_just_under_the_threshold_is_not_a_silence(self):
        s = SocketStats("conn0")

        s.on_frame(TRADE, _B + 0.05)
        s.on_frame(TRADE, _B + 0.05 + SILENCE_S - 0.01)

        assert (s.silences, s.interval_silences) == (0, 0)

    def test_a_gap_at_the_threshold_is_a_silence(self):
        s = SocketStats("conn0")

        # 0.25 and 0.75 are exact in binary, so the gap is exactly SILENCE_S.
        s.on_frame(TRADE, _B + 0.25)
        s.on_frame(TRADE, _B + 0.75)

        assert (s.silences, s.interval_silences) == (1, 1)

    def test_silences_count_with_no_twin_and_log_nothing(self):
        s = socket_stats.get("conn0")

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(s, [_B + 0.05, _B + 5.05])

        assert s.silences == 1
        rl.warning.assert_not_called()


# --- the twin-silence warning ------------------------------------------------


class TestTwinWarning:
    def test_a_silence_with_15_twin_frames_inside_it_warns(self, pair):
        a, b = pair
        _feed(b, _spread(_B + 0.15, 15))
        end = datetime(2026, 11, 13, 15, 0, 0, tzinfo=UTC)

        with (
            patch.object(socket_stats, "rate_limited_log") as rl,
            patch.object(socket_stats, "datetime") as dt,
        ):
            dt.now.return_value = end
            _feed(a, [_B + 0.05, _B + 0.65])

        (kwargs,) = _warnings(rl)
        assert kwargs["scope"] == "socket_stats"
        assert kwargs["key"] == "conn0"
        assert kwargs["message"] == "trade socket went quiet while its twin kept receiving"
        assert kwargs["extra"] == {
            "shard": "conn0",
            "twin": "conn1",
            "gap_s": 0.6,
            "twin_trade_frames": 15,
            "silence_start_utc": "2026-11-13T14:59:59.400000+00:00",
            "silence_end_utc": "2026-11-13T15:00:00+00:00",
            "twin_window_clipped": False,
            "twin_also_silent": False,
        }
        dt.now.assert_called_once_with(UTC)

    def test_a_silence_with_5_twin_frames_inside_it_does_not_warn(self, pair):
        a, b = pair
        _feed(b, _spread(_B + 0.15, 5))

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])

        assert a.silences == 1
        rl.warning.assert_not_called()

    def test_the_thresholds_are_the_agreed_values(self):
        assert SILENCE_S == 0.5
        assert TWIN_MIN_FRAMES == 10
        assert RING_BUCKETS == 1_200
        assert BUCKETS_PER_S == 10

    @pytest.mark.parametrize(
        ("twin_frames", "warns"), [(TWIN_MIN_FRAMES - 1, False), (TWIN_MIN_FRAMES, True)]
    )
    def test_the_twin_frame_threshold_is_at_least_the_minimum(self, pair, twin_frames, warns):
        a, b = pair
        _feed(b, _spread(_B + 0.15, twin_frames))

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])

        assert len(_warnings(rl)) == (1 if warns else 0)

    def test_a_silence_with_no_twin_does_not_warn(self):
        a = socket_stats.get("conn0")
        b = socket_stats.get("conn1")  # registered, but not linked to conn0
        _feed(b, _spread(_B + 0.15, 15))

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])

        assert a.silences == 1
        rl.warning.assert_not_called()

    def test_a_twin_that_was_never_registered_does_not_warn_or_raise(self):
        socket_stats.set_twins({"conn0": "conn9"})
        a = socket_stats.get("conn0")

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])

        rl.warning.assert_not_called()
        assert "conn9" not in socket_stats.all_stats()

    def test_twin_frames_only_in_the_edge_buckets_do_not_count(self, pair):
        a, b = pair
        # 0.05 is the start bucket of the silence and 0.65 the end bucket: the
        # twin's buffered frames land there when both sockets resume after a
        # loop stall, so neither may count.
        _feed(b, [_B + 0.07] * 15)
        _feed(b, [_B + 0.68] * 15)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])

        rl.warning.assert_not_called()

    def test_a_twin_frame_in_the_first_bucket_after_the_start_edge_counts(self, pair):
        a, b = pair
        _feed(b, [_B + 0.15] * 10)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])

        assert [w["extra"]["twin_trade_frames"] for w in _warnings(rl)] == [10]

    def test_a_twin_frame_in_the_last_bucket_before_the_end_edge_counts(self, pair):
        a, b = pair
        _feed(b, [_B + 0.55] * 10)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])

        assert [w["extra"]["twin_trade_frames"] for w in _warnings(rl)] == [10]

    def test_twin_frames_one_ring_span_before_the_window_do_not_alias_into_it(self, pair):
        a, b = pair
        # The silence runs from bucket 11200 to 11206; the twin's frames sit in
        # bucket 10003, exactly 1,200 buckets (one ring span) before bucket
        # 11203, so they share its slot. Only the absolute bucket number tells
        # them apart.
        start = _B + 120.05
        _feed(b, [_B + 0.35] * 15)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [start, start + 0.6])

        rl.warning.assert_not_called()

    def test_the_ring_wraps_without_carrying_old_counts_into_a_reused_slot(self, pair):
        a, b = pair
        # 130 s of twin frames, three to a bucket, then a 0.6 s silence whose five
        # inside buckets reuse slots first written 120 s earlier. Their old counts
        # must have been replaced, not added to: 5 buckets x 3 frames.
        for bucket in range(RING_BUCKETS + 100):
            _feed(b, [_B + bucket * 0.1 + 0.05] * 3)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 127.05, _B + 127.65])

        assert [w["extra"]["twin_trade_frames"] for w in _warnings(rl)] == [15]

    def test_a_gap_longer_than_the_ring_is_flagged_clipped_and_counts_the_ring_only(self, pair):
        a, b = pair
        _feed(b, [_B + 10.05] * 20)  # older than the ring at the end of the silence
        _feed(b, [_B + 150.05] * 12)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 200.05])

        (kwargs,) = _warnings(rl)
        assert kwargs["extra"]["twin_window_clipped"] is True
        assert kwargs["extra"]["twin_trade_frames"] == 12
        assert kwargs["extra"]["gap_s"] == 200.0

    def test_a_gap_of_exactly_the_ring_span_is_not_clipped(self, pair):
        a, b = pair
        _feed(b, [_B + 60.05] * 12)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.25, _B + 120.25])

        (kwargs,) = _warnings(rl)
        assert kwargs["extra"]["twin_window_clipped"] is False
        assert kwargs["extra"]["twin_trade_frames"] == 12

    def test_each_warning_is_keyed_by_the_shard_that_went_quiet(self):
        # Both sockets of a pair can go quiet in turn. The rate limiter keeps a
        # window per key, so keying on the shard stops one hiding the other.
        socket_stats.set_twins({"conn0": "conn1", "conn1": "conn0"})
        a, b = socket_stats.get("conn0"), socket_stats.get("conn1")
        _feed(a, _spread(_B + 0.15, 15))
        _feed(b, _spread(_B + 0.15, 15))

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])
            _feed(b, [_B + 0.05, _B + 0.65])

        assert [w["key"] for w in _warnings(rl)] == ["conn0", "conn1"]

    def test_a_failing_silence_check_is_logged_and_does_not_reach_the_receive_loop(self, pair):
        a, b = pair
        _feed(b, _spread(_B + 0.15, 15))

        with patch.object(socket_stats, "rate_limited_log") as rl:
            rl.warning.side_effect = RuntimeError("log sink down")
            _feed(a, [_B + 0.05, _B + 0.65])

        # The failed check is logged at error level, not warning: a diagnostics bug
        # is a Sentry signal (ruling R8, as in pipeline_stats), where a warning
        # only reaches the log.
        assert [c.kwargs["kind"] for c in rl.warning.call_args_list] == ["twin_silence"]
        rl.error.assert_called_once()
        failed = rl.error.call_args.kwargs
        assert failed["scope"] == "socket_stats"
        assert failed["kind"] == "silence_check_failed"
        assert failed["key"] == "conn0"
        assert failed["extra"]["shard"] == "conn0"
        assert "log sink down" in failed["extra"]["err"]
        # The socket's own state is intact: the silence is counted, the next gap
        # is measured from this frame.
        assert a.silences == 1
        assert a.last_trade_at == _B + 0.65


# --- twin_also_silent --------------------------------------------------------


class TestTwinAlsoSilent:
    """A warning says whether the twin was silent too, which makes it a loop stall.

    Leaving the two edge buckets out protects against a stall only when both
    sockets resume in the same 0.1 s bucket. They do not: the first socket's task
    drains its buffered frames before the other's runs, and a bucket edge inside
    that drain puts the first socket's frames strictly inside the second's gap.
    The warning still fires; ``twin_also_silent`` tells the reader why.
    """

    def test_both_sockets_stalled_and_the_drain_crosses_a_bucket_edge_is_flagged(self, pair):
        a, b = pair
        # Both stream every 5 ms until a 4 s loop stall that starts at 96.0.
        for i in range(200):
            a.on_frame(TRADE, 95.0 + i * 0.005)
            b.on_frame(TRADE, 95.0001 + i * 0.005)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            # The stall ends at 100.099. conn0's task runs first and drains its
            # buffer across the 100.1 bucket edge; conn1's task runs right after.
            _feed(a, [100.099 + i * 0.0001 for i in range(10)])  # bucket 1000
            _feed(a, [100.1005 + i * 0.0001 for i in range(10)])  # bucket 1001
            # conn1 holds no frames inside conn0's gap, so conn0 raises nothing.
            assert _warnings(rl) == []
            b.on_frame(TRADE, 100.102)

        (kwargs,) = _warnings(rl)
        assert kwargs["key"] == "conn1"
        assert kwargs["extra"]["twin"] == "conn0"
        # The 10 drained frames in bucket 1000 are strictly inside conn1's gap.
        assert kwargs["extra"]["twin_trade_frames"] == 10
        assert kwargs["extra"]["gap_s"] == pytest.approx(4.107, abs=0.001)
        assert kwargs["extra"]["twin_also_silent"] is True

    def test_a_one_sided_silence_with_the_twin_streaming_throughout_is_not_flagged(self, pair):
        a, b = pair
        _feed(b, _spread(_B + 0.15, 15))
        b.on_frame(TRADE, _B + 0.62)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 0.65])

        (kwargs,) = _warnings(rl)
        assert kwargs["extra"]["twin_trade_frames"] == 15
        assert kwargs["extra"]["twin_also_silent"] is False

    def test_a_twin_whose_own_gap_is_still_open_is_flagged(self, pair):
        a, b = pair
        # The twin's last trade frame is at _B + 0.55, 1.1 s before this gap ends,
        # and it has not received one since: it is silent now, with no span of its
        # own recorded yet.
        _feed(b, _spread(_B + 0.15, 15))

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.05, _B + 1.65])

        (kwargs,) = _warnings(rl)
        assert b.last_silence_start is None
        assert kwargs["extra"]["twin_also_silent"] is True

    @pytest.mark.parametrize(
        ("twin_last", "flagged"),
        [
            (_B + 0.75, True),  # 1.25 - 0.75 = SILENCE_S exactly: open
            (_B + 0.875, False),  # 0.375 s: a normal pause
        ],
    )
    def test_the_twins_open_gap_counts_from_silence_s_before_this_gaps_end(
        self, pair, twin_last, flagged
    ):
        a, b = pair
        # 0.5 and 0.75 are exact in binary, so the comparison sits on SILENCE_S.
        _feed(b, [_B + 0.55] * 10)
        b.on_frame(TRADE, twin_last)

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B, _B + 1.25])

        (kwargs,) = _warnings(rl)
        assert kwargs["extra"]["twin_also_silent"] is flagged

    def test_a_twin_silence_that_ended_before_this_gap_began_is_not_flagged(self, pair):
        a, b = pair
        # The twin was silent from _B + 0.05 to _B + 1.05, then streamed on without
        # a pause until just before this gap ends. Its silence is long over.
        _feed(b, [_B + 0.05, _B + 1.05])
        _feed(b, [_B + 1.02 + 0.05 * i for i in range(1, 93)])  # to _B + 5.62

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 5.05, _B + 5.65])

        (kwargs,) = _warnings(rl)
        assert (b.last_silence_start, b.last_silence_end) == (_B + 0.05, _B + 1.05)
        assert kwargs["extra"]["twin_trade_frames"] == 10
        assert kwargs["extra"]["twin_also_silent"] is False

    def test_a_twin_silence_that_ends_after_this_gap_began_is_flagged(self, pair):
        a, b = pair
        # The twin was silent from _B + 0.05 until _B + 0.95, then resumed with
        # frames inside this gap (_B + 0.45 to _B + 1.55). The spans overlap.
        _feed(b, [_B + 0.05, _B + 0.95])
        _feed(b, [_B + 1.02 + 0.05 * i for i in range(11)])  # _B + 1.02 .. _B + 1.52

        with patch.object(socket_stats, "rate_limited_log") as rl:
            _feed(a, [_B + 0.45, _B + 1.55])

        (kwargs,) = _warnings(rl)
        assert (b.last_silence_start, b.last_silence_end) == (_B + 0.05, _B + 0.95)
        assert kwargs["extra"]["twin_also_silent"] is True

    def test_a_silence_records_its_span_and_a_shorter_pause_does_not(self):
        s = SocketStats("conn0")
        assert (s.last_silence_start, s.last_silence_end) == (None, None)

        _feed(s, [_B + 0.05, _B + 0.25])  # 0.2 s: not a silence
        assert (s.last_silence_start, s.last_silence_end) == (None, None)

        _feed(s, [_B + 5.25])
        assert (s.last_silence_start, s.last_silence_end) == (_B + 0.25, _B + 5.25)

        _feed(s, [_B + 5.45, _B + 9.45])  # a later silence replaces the span
        assert (s.last_silence_start, s.last_silence_end) == (_B + 5.45, _B + 9.45)

    def test_session_start_keeps_the_recorded_span(self):
        s = SocketStats("conn0")
        _feed(s, [_B + 0.25, _B + 5.25])

        s.session_start(_B + 6.0)

        assert (s.last_silence_start, s.last_silence_end) == (_B + 0.25, _B + 5.25)


# --- the stuck-socket test ----------------------------------------------------

# 1100.5, 1040.5 and the offsets below are exact in binary, so a gap of 60.0 is
# exactly STUCK_S and no comparison sits on a rounding edge. 1100.5 is also the
# middle of a 0.1 s bucket.
_NOW = 1_100.5


def _stuck_pair(
    *,
    gap: float = 60.0,
    twin_frames: int = 100,
    twin_at: float = 30.25,
    connected: bool | None = True,
    twin_connected: bool | None = True,
) -> tuple[SocketStats, SocketStats]:
    """conn0 whose last trade frame came ``gap`` s before ``_NOW``, and its twin conn1.

    The twin got ``twin_frames`` trade frames ``twin_at`` s before ``_NOW``.
    ``connected`` and ``twin_connected`` are the two flags in ``state.connections``
    (None: not recorded at all).
    """
    socket_stats.set_twins({"conn0": "conn1", "conn1": "conn0"})
    quiet, twin = socket_stats.get("conn0"), socket_stats.get("conn1")
    quiet.on_frame(TRADE, _NOW - gap)
    _feed(twin, [_NOW - twin_at] * twin_frames)
    if connected is not None:
        state.set_connection("conn0", connected)
    if twin_connected is not None:
        state.set_connection("conn1", twin_connected)
    return quiet, twin


class TestFindStuck:
    """``find_stuck(now)``: a connected trade socket quiet for STUCK_S while its twin kept receiving."""

    def test_the_thresholds_are_the_spec_values(self):
        assert socket_stats.STUCK_S == 60.0
        assert socket_stats.STUCK_TWIN_MIN_FRAMES == 100

    def test_a_connected_socket_with_a_quiet_gap_and_a_busy_twin_is_stuck(self):
        _stuck_pair(gap=60.0, twin_frames=100)

        assert socket_stats.find_stuck(_NOW) == [
            socket_stats.StuckSocket(shard="conn0", twin="conn1", gap_s=60.0, twin_trade_frames=100)
        ]

    def test_it_reports_the_gap_and_the_twin_count_it_measured(self):
        _stuck_pair(gap=75.5, twin_frames=240)

        (found,) = socket_stats.find_stuck(_NOW)

        assert (found.gap_s, found.twin_trade_frames) == (75.5, 240)

    def test_a_gap_just_under_stuck_s_is_not_stuck(self):
        _stuck_pair(gap=59.5)

        assert socket_stats.find_stuck(_NOW) == []

    def test_a_twin_count_just_under_the_minimum_is_not_stuck(self):
        _stuck_pair(twin_frames=99)

        assert socket_stats.find_stuck(_NOW) == []

    def test_twin_frames_older_than_stuck_s_do_not_count(self):
        # 500 frames, but all 61.25 s ago: outside the last STUCK_S.
        _stuck_pair(gap=70.0, twin_frames=500, twin_at=61.25)

        assert socket_stats.find_stuck(_NOW) == []

    def test_a_socket_with_no_twin_is_never_stuck(self):
        _stuck_pair()
        socket_stats.set_twins({})

        assert socket_stats.find_stuck(_NOW) == []

    def test_a_twin_with_no_stats_object_is_never_stuck(self):
        _stuck_pair()
        socket_stats.set_twins({"conn0": "conn9"})

        assert socket_stats.find_stuck(_NOW) == []

    def test_a_socket_that_is_not_connected_is_never_stuck(self):
        _stuck_pair(connected=False)

        assert socket_stats.find_stuck(_NOW) == []

    def test_a_socket_with_no_connection_record_is_never_stuck(self):
        _stuck_pair(connected=None)

        assert socket_stats.find_stuck(_NOW) == []

    def test_a_twin_that_is_not_connected_is_never_stuck(self):
        # The twin's ring still holds its last frames, but it is down: it is not
        # carrying the trades while this socket reconnects.
        _stuck_pair(twin_connected=False)

        assert socket_stats.find_stuck(_NOW) == []

    def test_a_twin_with_no_connection_record_is_never_stuck(self):
        _stuck_pair(twin_connected=None)

        assert socket_stats.find_stuck(_NOW) == []

    def test_the_gap_counts_from_the_session_start_when_no_trade_has_arrived(self):
        quiet, _twin = _stuck_pair()
        quiet.session_start(_NOW - 60.0)  # a new session: no trade frame yet

        (found,) = socket_stats.find_stuck(_NOW)

        assert found.gap_s == 60.0

    def test_a_session_start_just_under_stuck_s_ago_is_not_stuck(self):
        quiet, _twin = _stuck_pair()
        quiet.session_start(_NOW - 59.5)

        assert socket_stats.find_stuck(_NOW) == []

    def test_the_gap_counts_from_the_last_trade_once_one_has_arrived(self):
        quiet, _twin = _stuck_pair()
        quiet.session_start(_NOW - 3_600.0)
        quiet.on_frame(TRADE, _NOW - 1.5)

        assert socket_stats.find_stuck(_NOW) == []

    def test_a_shard_that_has_neither_a_trade_nor_a_session_is_not_stuck(self):
        socket_stats.set_twins({"conn0": "conn1", "conn1": "conn0"})
        socket_stats.get("conn0")
        _feed(socket_stats.get("conn1"), [_NOW - 30.25] * 100)
        state.set_connection("conn0", True)
        state.set_connection("conn1", True)

        assert socket_stats.find_stuck(_NOW) == []

    def test_two_quiet_twins_are_not_reported(self):
        # The case this test cannot see: both sockets quiet, so neither has a twin
        # that kept receiving. Each one's twin count is 0 in the last STUCK_S.
        quiet, twin = _stuck_pair(gap=70.0, twin_frames=500, twin_at=70.25)
        assert twin.last_trade_at == _NOW - 70.25
        assert quiet.last_trade_at == _NOW - 70.0

        assert socket_stats.find_stuck(_NOW) == []

    def test_only_the_stuck_shard_of_two_pairs_is_reported(self):
        socket_stats.set_twins(
            {"conn0": "conn1", "conn1": "conn0", "conn2": "conn3", "conn3": "conn2"}
        )
        stats = {name: socket_stats.get(name) for name in ("conn0", "conn1", "conn2", "conn3")}
        for name in stats:
            state.set_connection(name, True)
        # Pair 0/1: both streaming. Pair 2/3: conn3 went quiet, conn2 kept receiving.
        _feed(stats["conn0"], [_NOW - 1.25] * 150)
        _feed(stats["conn1"], [_NOW - 1.25] * 150)
        _feed(stats["conn2"], [_NOW - 1.25] * 150)
        stats["conn3"].on_frame(TRADE, _NOW - 90.0)

        found = socket_stats.find_stuck(_NOW)

        assert [(s.shard, s.twin) for s in found] == [("conn3", "conn2")]
