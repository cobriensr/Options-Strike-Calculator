"""Tests for Settings.channel_shards — the per-connection channel split.

UW caps channels at 50 PER CONNECTION, so the universe is sharded across N WS
connections. These pin the invariants the connector + main wiring rely on:
every shard <= PER_CONN_MAX, no channel lost or duplicated (the mirrored ones
are joined twice on purpose), deterministic, and family-contiguous (a shard
holds one per-ticker family so a socket drop degrades one family slice, except
the ``SNAPSHOT_FAMILIES`` group and the ``net_flow`` mirror group on a trade
mirror shard).
"""

from __future__ import annotations

from collections import Counter

import pytest
from pydantic import ValidationError

import rollups
from config import NET_FLOW_MIRROR_TICKERS, PER_CONN_MAX, UW_MAX_CONNECTIONS, Settings

FULL_LOTTERY = (
    "flow-alerts,off_lit_trades,option_trades_lottery,net_flow_lottery,gex_strike_expiry_lottery"
)

# Production WS_CHANNELS (Railway, checked 2026-10-29, plus futures_blocks, which is
# in production since 2026-12-07, plus net_flow:SPX, the channel the 2026-12-14 change
# joins, plus gex_strike_expiry:RUT, the channel the 2026-12-16 change joins, which
# carries RUTW's chain under RUT, measured from 2026-12-17; see README "Channels"). It
# is the list WITHOUT periscope:SPX, the channel the Periscope tests add.
PRODUCTION = (
    "flow-alerts,off_lit_trades,option_trades_lottery,gex_strike_expiry:SPY,"
    "gex_strike_expiry:QQQ,gex_strike_expiry:SPX,gex_strike_expiry:NDX,gex_strike_expiry:RUT,"
    "net_flow_lottery,net_flow:SPX,gex_strike_expiry_lottery,futures_trades,futures_blocks"
)

# The three IV channels, and the two left if the SPXW trial is dropped.
IV3 = "iv_term_structure:SPX,iv_term_structure:SPXW,interpolated_iv:SPX"
IV2 = "iv_term_structure:SPX,interpolated_iv:SPX"


def _settings(
    channels_env: str,
    cap: int | None = None,
    *,
    mirrors: bool = False,
    net_flow: str = "off",
) -> Settings:
    """Settings for the shard layout. Mirror shards and the net_flow mirror are off
    unless asked for, so the tests below that predate them keep pinning the base
    layout."""
    kwargs = {
        "database_url": "postgresql://test",
        "uw_api_key": "test",
        "ws_channels": channels_env,
        "ws_redundant_option_trades": mirrors,
        "ws_redundant_net_flow": net_flow,
    }
    if cap is not None:
        kwargs["ws_max_channels_per_conn"] = cap
    return Settings(**kwargs)


class TestChannelShards:
    def test_single_channel_is_one_shard(self):
        shards = _settings("flow-alerts").channel_shards
        assert shards == [["flow-alerts"]]

    def test_globals_only_one_shard(self):
        shards = _settings("flow-alerts,off_lit_trades").channel_shards
        assert len(shards) == 1
        assert sorted(shards[0]) == ["flow-alerts", "off_lit_trades"]

    def test_full_universe_respects_per_conn_cap(self):
        shards = _settings(FULL_LOTTERY).channel_shards
        assert shards, "expected at least one shard"
        assert all(len(s) <= PER_CONN_MAX for s in shards)

    def test_no_channel_lost_or_duplicated(self):
        s = _settings(FULL_LOTTERY)
        flat = [c for shard in s.channel_shards for c in shard]
        assert sorted(flat) == sorted(s.channels)
        assert len(flat) == len(s.channels)  # no duplicates

    def test_deterministic(self):
        # Two independent builds (and a fresh Settings) must shard identically
        # so a reconnect re-subscribes the exact same per-connection set.
        first = _settings(FULL_LOTTERY).channel_shards
        second = _settings(FULL_LOTTERY).channel_shards
        assert first == second

    def test_each_shard_is_family_contiguous(self):
        # A shard's per-ticker channels all share one family prefix, except the
        # ``SNAPSHOT_FAMILIES`` group (globals, which carry no ':', may also ride
        # along on one shard).
        for shard in _settings(FULL_LOTTERY).channel_shards:
            families = {c.split(":", 1)[0] for c in shard if ":" in c}
            assert len(families) <= 1, f"shard mixes families: {families}"

    def test_family_larger_than_cap_chunks_into_multiple_shards(self):
        # option_trades_lottery alone = 86 tickers > PER_CONN_MAX(45), so it
        # must split into ceil(86/45)=2 shards, each <= cap, both same family.
        shards = _settings("option_trades_lottery").channel_shards
        assert len(shards) >= 2
        assert all(len(s) <= PER_CONN_MAX for s in shards)
        assert all({c.split(":", 1)[0] for c in s} == {"option_trades"} for s in shards)
        flat = [c for s in shards for c in s]
        assert len(flat) == len(set(flat))  # no duplicate across chunks

    def test_globals_folded_into_a_shard(self):
        # flow-alerts + off_lit_trades must appear exactly once across shards.
        flat = [c for shard in _settings(FULL_LOTTERY).channel_shards for c in shard]
        assert flat.count("flow-alerts") == 1
        assert flat.count("off_lit_trades") == 1

    def test_configurable_cap_changes_shard_sizes(self):
        # WS_MAX_CHANNELS_PER_CONN lets us retune when UW raises/removes the 50
        # cap. A smaller cap must produce more, smaller shards; a larger one
        # fewer, larger — with no channel lost either way.
        tight = _settings("option_trades_lottery", cap=10).channel_shards
        loose = _settings("option_trades_lottery", cap=200).channel_shards
        assert all(len(s) <= 10 for s in tight)
        assert len(tight) > len(loose)
        # cap=200 > 86 tickers → single shard.
        assert len(loose) == 1
        # No loss under either cap.
        for shards in (tight, loose):
            flat = [c for s in shards for c in s]
            assert len(flat) == len(set(flat)) == 86

    def test_cap_respected_for_full_universe_override(self):
        # 30 keeps the three 86-ticker families at 3 shards each (9 sockets),
        # inside UW's 10-connection cap that Settings() enforces.
        shards = _settings(FULL_LOTTERY, cap=30).channel_shards
        assert all(len(s) <= 30 for s in shards)
        flat = [c for s in shards for c in s]
        assert sorted(flat) == sorted(_settings(FULL_LOTTERY).channels)


def _option_trades_channels(settings: Settings) -> list[str]:
    return [c for c in settings.channels if c.startswith("option_trades:")]


class TestRedundantOptionTradeShards:
    """Mirror shards: every option_trades:<TICKER> channel on a second set of
    sockets, appended after the existing shards (spec
    uw-stream-redundant-trade-sockets-2026-11-13.md)."""

    def test_default_is_on(self):
        s = Settings(database_url="postgresql://test", uw_api_key="test")
        assert s.ws_redundant_option_trades is True

    def test_env_var_is_the_kill_switch(self, monkeypatch):
        monkeypatch.setenv("WS_REDUNDANT_OPTION_TRADES", "false")
        s = Settings(database_url="postgresql://test", uw_api_key="test")
        assert s.ws_redundant_option_trades is False

    def test_off_gives_todays_six_shards_exactly(self):
        shards = _settings(PRODUCTION).channel_shards
        assert [len(s) for s in shards] == [45, 45, 45, 44, 45, 42]
        # conn0-conn5: option_trades 45 + 41 (+ the 4 globals), gex 45 + 44,
        # net_flow 45 + 42 (README, Architecture).
        families = [{c.split(":", 1)[0] for c in s if ":" in c} for s in shards]
        assert families == [
            {"option_trades"},
            {"option_trades"},
            {"gex_strike_expiry"},
            {"gex_strike_expiry"},
            {"net_flow"},
            {"net_flow"},
        ]
        assert {"flow-alerts", "off_lit_trades", "futures_trades", "futures_blocks"} <= set(
            shards[1]
        )
        # RUT joins by name beside SPX and NDX: it carries RUTW's chain under RUT, measured
        # from 2026-12-17.
        assert {"gex_strike_expiry:SPX", "gex_strike_expiry:NDX", "gex_strike_expiry:RUT"} <= set(
            shards[2]
        )

    def test_on_appends_two_mirrors_after_the_unchanged_six(self):
        off = _settings(PRODUCTION).channel_shards
        on = _settings(PRODUCTION, mirrors=True).channel_shards

        assert len(on) == 8
        assert on[:6] == off  # conn0-conn5: same channels, same order
        assert [len(s) for s in on[6:]] == [45, 41]  # conn6, conn7

    def test_periscope_gets_its_own_shard_before_the_mirrors(self):
        without = _settings(PRODUCTION, mirrors=True).channel_shards
        with_periscope = _settings(PRODUCTION + ",periscope:SPX", mirrors=True).channel_shards

        assert len(with_periscope) == 9  # inside UW's 10-connection cap
        assert with_periscope[:6] == without[:6]  # conn0-conn5 unchanged
        assert with_periscope[6] == ["periscope:SPX"]  # conn6, alone
        assert with_periscope[7:] == without[6:]  # the mirrors move to conn7 and conn8

    def test_mirrors_hold_only_per_ticker_option_trades_and_no_globals(self):
        on = _settings(PRODUCTION, mirrors=True)
        mirrors = on.channel_shards[6:]

        assert mirrors
        for shard in mirrors:
            assert all(c.startswith("option_trades:") for c in shard)

    def test_mirrors_cover_every_option_trades_channel_once_in_order(self):
        on = _settings(PRODUCTION, mirrors=True)
        mirrored = [c for shard in on.channel_shards[6:] for c in shard]

        assert mirrored == _option_trades_channels(on)
        assert len(mirrored) == 86

    def test_mirrors_are_chunked_at_the_per_connection_cap(self):
        s = _settings("option_trades_lottery", cap=30, mirrors=True)
        mirrors = s.channel_shards[3:]  # 3 primary shards of 30 + 30 + 26

        assert [len(m) for m in mirrors] == [30, 30, 26]

    def test_mirrors_are_deterministic(self):
        first = _settings(PRODUCTION, mirrors=True).channel_shards
        second = _settings(PRODUCTION, mirrors=True).channel_shards
        assert first == second

    def test_mirror_lists_are_separate_from_the_primary_lists(self):
        on = _settings(PRODUCTION, mirrors=True).channel_shards
        assert all(on[6] is not shard and on[7] is not shard for shard in on[:6])
        on[6].clear()
        assert len(on[0]) == 45

    def test_channels_property_is_unchanged_by_mirrors(self):
        # Handlers, join bookkeeping and the subscription watchdog key off
        # `channels`; a mirror joins the same channel names a second time.
        assert (
            _settings(PRODUCTION, mirrors=True).channels
            == _settings(PRODUCTION, mirrors=False).channels
        )

    @pytest.mark.parametrize(
        "channels_env",
        ["flow-alerts", "net_flow_lottery", "gex_strike_expiry_lottery", "futures_trades"],
    )
    def test_no_option_trades_channels_means_no_mirrors(self, channels_env):
        assert (
            _settings(channels_env, mirrors=True).channel_shards
            == _settings(channels_env).channel_shards
        )

    def test_interval_ba_channels_are_mirrored(self):
        # SPY, SPXW and QQQ feed the Interval B/A handlers, which aggregate in
        # memory; their dedupe is what makes mirroring them safe.
        on = _settings(PRODUCTION, mirrors=True)
        mirrored = {c for shard in on.channel_shards[6:] for c in shard}
        assert {"option_trades:SPY", "option_trades:SPXW", "option_trades:QQQ"} <= mirrored

    def test_production_layout_stays_within_uw_connection_cap(self):
        assert len(_settings(PRODUCTION, mirrors=True).channel_shards) <= UW_MAX_CONNECTIONS

    def test_exactly_the_cap_is_allowed(self):
        # 5 primary + 5 mirror shards of 18, 18, 18, 18, 14.
        s = _settings("option_trades_lottery", cap=18, mirrors=True)
        assert len(s.channel_shards) == UW_MAX_CONNECTIONS

    def test_over_the_cap_fails_at_construction_with_mirrors(self):
        # 6 primary + 6 mirror shards would be 12 sockets against UW's 10.
        with pytest.raises(ValidationError, match=r"12 .*10"):
            _settings("option_trades_lottery", cap=17, mirrors=True)

    def test_mirrors_off_would_have_fit_the_same_config(self):
        assert len(_settings("option_trades_lottery", cap=17).channel_shards) == 6

    def test_cap_error_names_the_ways_out(self):
        with pytest.raises(ValidationError) as excinfo:
            _settings("option_trades_lottery", cap=10, mirrors=True)
        text = str(excinfo.value)
        assert "WS_REDUNDANT_OPTION_TRADES" in text
        assert "WS_MAX_CHANNELS_PER_CONN" in text

    def test_cap_applies_without_mirrors_too(self):
        # 13 shards of 7 channels: over the cap whatever the switch says.
        with pytest.raises(ValidationError, match="10"):
            _settings("option_trades_lottery", cap=7)


class TestIvChannelFold:
    """The IV channels (``SNAPSHOT_FAMILIES``) ride a socket that another family
    already opens: a socket for each of the two families would make 11 against
    UW's 10."""

    @pytest.mark.parametrize(("iv", "size"), [(IV3, 45), (IV2, 44)])
    def test_iv_channels_fold_onto_conn5_and_move_nothing_else(self, iv, size):
        before = _settings(PRODUCTION + ",periscope:SPX", mirrors=True).channel_shards
        after = _settings(PRODUCTION + ",periscope:SPX," + iv, mirrors=True).channel_shards
        assert len(after) == 9
        assert after[:5] == before[:5]
        assert after[6:] == before[6:]
        assert sorted(after[5]) == sorted(before[5] + iv.split(","))
        assert len(after[5]) == size

    def test_iv_channels_never_join_periscope(self):
        shards = _settings("periscope:SPX," + IV3).channel_shards
        assert shards == [["periscope:SPX"], IV3.split(",")]

    def test_iv_channels_pass_over_periscope_to_the_next_family_shard(self):
        shards = _settings("periscope:SPX,net_flow:SPY," + IV3).channel_shards
        assert shards == [["periscope:SPX"], ["net_flow:SPY", *IV3.split(",")]]

    def test_one_more_net_flow_channel_moves_the_iv_channels_to_a_tenth_socket(self):
        # conn5 is full with all three, so 43 net_flow channels leave room for two
        # only. The group is not split, and the mirrors still come last.
        before = _settings(PRODUCTION + ",periscope:SPX", mirrors=True).channel_shards
        after = _settings(
            PRODUCTION + ",periscope:SPX," + IV3 + ",net_flow:DIA", mirrors=True
        ).channel_shards
        assert len(after) == 10
        assert after[5] == [*before[5], "net_flow:DIA"]
        assert after[7] == IV3.split(",")
        assert after[8:] == before[7:]

    def test_iv_channels_never_ride_the_globals_own_shard(self):
        # The net_flow shard is full, so the globals get a shard of their own. It
        # has room for one more, but only a family shard may take the IV channels.
        shards = _settings(
            "net_flow:SPY,net_flow:QQQ,net_flow:IWM,flow-alerts,off_lit_trades,interpolated_iv:SPX",
            cap=3,
        ).channel_shards
        assert shards == [
            ["net_flow:SPY", "net_flow:QQQ", "net_flow:IWM"],
            ["flow-alerts", "off_lit_trades"],
            ["interpolated_iv:SPX"],
        ]

    def test_iv_channels_that_fit_no_family_shard_are_chunked_at_the_cap(self):
        # The net_flow shard has room for one, not for all three: none joins it.
        shards = _settings("net_flow:SPY," + IV3, cap=2).channel_shards
        assert shards == [
            ["net_flow:SPY"],
            ["iv_term_structure:SPX", "iv_term_structure:SPXW"],
            ["interpolated_iv:SPX"],
        ]


# The four flow_data tickers' net_flow channels, in the order the group is appended.
NET_FLOW_FOUR = ["net_flow:QQQ", "net_flow:SPX", "net_flow:SPXW", "net_flow:SPY"]
# Production as it runs with Periscope and the IV feeds switched on.
FULL_PRODUCTION = PRODUCTION + ",periscope:SPX," + IV3
# Five trade channels (one primary and one mirror shard) beside the four, so a cap
# sets how many free slots the mirror shard has.
FIVE_TRADES_AND_FOUR = (
    "option_trades:SPY,option_trades:QQQ,option_trades:IWM,option_trades:TSLA,"
    "option_trades:NVDA,net_flow:SPY,net_flow:QQQ,net_flow:SPX,net_flow:SPXW"
)


class TestNetFlowMirror:
    """The second join of the four flow_data ``net_flow`` channels, folded onto a
    trade mirror shard (spec 2026-12-29-net-flow-mirror-socket-design.md §2)."""

    def test_mirror_tickers_match_the_flow_data_sources(self):
        # config can't import rollups, so the constant is literal and this pins it:
        # a new flow_data source can't be added without its mirror.
        assert set(NET_FLOW_MIRROR_TICKERS) == set().union(*rollups.NET_FLOW_SOURCES.values())

    def test_switch_defaults_to_shadow(self, monkeypatch):
        monkeypatch.delenv("WS_REDUNDANT_NET_FLOW", raising=False)
        s = Settings(database_url="postgresql://test", uw_api_key="test")
        assert s.ws_redundant_net_flow == "shadow"
        assert s.net_flow_mirror_mode == "shadow"

    def test_env_var_sets_the_switch(self, monkeypatch):
        # Not the default, so the variable is what set it.
        monkeypatch.setenv("WS_REDUNDANT_NET_FLOW", "live")
        s = Settings(database_url="postgresql://test", uw_api_key="test")
        assert s.net_flow_mirror_mode == "live"

    def test_off_mirrors_nothing(self):
        off = _settings(FULL_PRODUCTION, mirrors=True)

        assert off.net_flow_mirror_wanted == {"QQQ", "SPX", "SPXW", "SPY"}
        assert off.net_flow_mirror_tickers == frozenset()
        assert off.net_flow_mirror_shard is None
        assert off.net_flow_mirror_shards == ()

    def test_production_layout_puts_the_four_on_conn8(self):
        off = _settings(FULL_PRODUCTION, mirrors=True).channel_shards
        on = _settings(FULL_PRODUCTION, mirrors=True, net_flow="shadow")
        shards = on.channel_shards

        assert len(shards) == 9
        assert len(off[8]) == 41 and all(c.startswith("option_trades:") for c in off[8])
        assert shards[8] == [*off[8], *NET_FLOW_FOUR]
        assert shards[:8] == off[:8]
        assert on.net_flow_mirror_tickers == {"QQQ", "SPX", "SPXW", "SPY"}
        assert on.net_flow_mirror_shard == 8
        assert on.net_flow_mirror_shards == (5, 8)  # the primary, then the mirror

    def test_live_gives_the_same_layout_as_shadow(self):
        shadow = _settings(FULL_PRODUCTION, mirrors=True, net_flow="shadow")
        live = _settings(FULL_PRODUCTION, mirrors=True, net_flow="live")

        assert live.channel_shards == shadow.channel_shards
        assert live.net_flow_mirror_tickers == shadow.net_flow_mirror_tickers

    def test_no_trade_mirror_means_no_net_flow_mirror(self):
        off = _settings(FULL_PRODUCTION)
        on = _settings(FULL_PRODUCTION, net_flow="shadow")

        assert on.channel_shards == off.channel_shards
        assert on.net_flow_mirror_tickers == frozenset()
        assert on.net_flow_mirror_shard is None
        assert on.net_flow_mirror_shards == ()
        assert on.net_flow_mirror_wanted == {"QQQ", "SPX", "SPXW", "SPY"}

    def test_group_joins_a_mirror_shard_with_exactly_enough_room(self):
        # The mirror shard holds five of nine: four slots for the four.
        s = _settings(FIVE_TRADES_AND_FOUR, cap=9, mirrors=True, net_flow="shadow")

        assert s.net_flow_mirror_shard == 2
        assert s.channel_shards[2][5:] == NET_FLOW_FOUR
        assert len(s.channel_shards[2]) == 9

    def test_group_left_out_when_no_mirror_shard_has_room(self):
        # One slot short: the group is not split, and gets no shard of its own.
        off = _settings(FIVE_TRADES_AND_FOUR, cap=8, mirrors=True)
        on = _settings(FIVE_TRADES_AND_FOUR, cap=8, mirrors=True, net_flow="shadow")

        assert on.channel_shards == off.channel_shards
        assert on.net_flow_mirror_tickers == frozenset()
        assert on.net_flow_mirror_shard is None
        assert on.net_flow_mirror_shards == ()

    def test_channels_without_the_four_mirror_nothing(self):
        s = _settings("flow-alerts", mirrors=True, net_flow="shadow")

        assert s.net_flow_mirror_wanted == frozenset()
        assert s.net_flow_mirror_tickers == frozenset()

    def test_only_the_joined_channels_of_the_four_are_mirrored(self):
        s = _settings(
            "option_trades:SPY,net_flow:SPY,net_flow:TSLA", mirrors=True, net_flow="shadow"
        )

        assert s.channel_shards == [
            ["option_trades:SPY"],
            ["net_flow:SPY", "net_flow:TSLA"],
            ["option_trades:SPY", "net_flow:SPY"],
        ]
        assert s.net_flow_mirror_wanted == {"SPY"}
        assert s.net_flow_mirror_tickers == {"SPY"}

    @pytest.mark.parametrize(
        ("raw", "mode", "understood"),
        [
            ("LIVE", "live", True),
            (" shadow ", "shadow", True),
            ("off", "off", True),
            ("false", "off", False),
            ("bogus", "off", False),
            ("", "off", False),
        ],
    )
    def test_switch_values(self, raw, mode, understood):
        s = _settings(FULL_PRODUCTION, mirrors=True, net_flow=raw)

        assert s.net_flow_mirror_mode == mode
        assert s.net_flow_mirror_setting_understood is understood
        if mode == "off":
            assert s.channel_shards == _settings(FULL_PRODUCTION, mirrors=True).channel_shards

    def test_no_channel_lost_or_duplicated_with_the_net_flow_mirror(self):
        s = _settings(FULL_PRODUCTION, mirrors=True, net_flow="shadow")
        joins = Counter(c for shard in s.channel_shards for c in shard)
        trades = {c for c in s.channels if c.startswith("option_trades:")}

        assert set(joins) == set(s.channels)
        assert max(joins.values()) == 2
        assert {c for c, n in joins.items() if n == 2} == trades | set(NET_FLOW_FOUR)
        assert all(len(shard) <= PER_CONN_MAX for shard in s.channel_shards)
