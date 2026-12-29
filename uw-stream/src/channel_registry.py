"""Single source of truth for channel name → handler class mapping.

Both ``main._build_handlers`` (to instantiate handlers at boot) and
``config.Settings`` (to reject unknown channel names at construction
time) consume this registry. Nothing in main.py or config.py changes
when a channel is added, but this module needs TWO entries plus an
import:

1. the name in ``EXACT_CHANNEL_NAMES`` or ``PREFIX_CHANNEL_NAMES``,
   which is what ``Settings`` validates WS_CHANNELS against;
2. the handler-class import and the name → class entry in the
   ``exact`` or ``prefix`` dict inside ``handler_class_for_channel``,
   which is what ``main._build_handlers`` instantiates.

A name in (1) without (2) passes Settings validation and then crashes
main at boot with a RuntimeError, so add both in the same change, and
deploy the handler before adding the channel to WS_CHANNELS. The test
``test_every_exact_name_has_a_handler`` checks (1) against (2) for
exact names.

Three forms are supported:

- **Exact channel names** (``EXACT_CHANNEL_NAMES``) — full channel name
  as it appears in the UW subscribe frame, e.g. ``"flow-alerts"``.
- **Prefixed channels** (``PREFIX_CHANNEL_NAMES``) — channels of the
  shape ``<prefix><instance>``, e.g. ``"option_trades:TSLA"``. Every
  per-instance channel sharing a prefix uses the SAME handler instance
  in main.py (queue + drain loop are pooled).
- **Shorthand tokens** (``SHORTHAND_CHANNELS``) — env-only sentinels
  that ``Settings.channels`` expands inline to N per-instance channels
  (e.g. ``option_trades_lottery`` → ``option_trades:<TICKER>`` x50).
  These are NOT subscribed to directly; the validator just needs to
  know they're legal in WS_CHANNELS.

Important: ``is_known_channel_token`` is import-cheap (no handler-class
imports) so it can be called from inside Settings field validators
without creating a config → handlers → config import cycle. Handler
class imports are deferred to ``handler_class_for_channel``, which is
only called at boot time from main.py — well after the config module
has finished loading.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from handlers.base import Handler

# Channels that subscribe by exact name, no per-instance fan-out.
EXACT_CHANNEL_NAMES: frozenset[str] = frozenset(
    {
        "flow-alerts",
        "off_lit_trades",
        # Global CME futures firehose. UW also offers a per-contract
        # ``futures:<CONTRACT>`` form (note: a DIFFERENT prefix from the
        # channel name), but we deliberately take the global channel: one
        # subscription instead of six against the 50-channel-per-connection
        # cap, and contract roll (ESU6 → ESZ6) needs no expiry calendar.
        # The handler filters to six product roots client-side.
        "futures_trades",
        # Global CME block-trade channel (all products, plus multi-leg
        # strategies). The per-symbol ``futures_blocks:<SYM>`` form is
        # deliberately unregistered, for the same reasons as above.
        "futures_blocks",
        # UW's live implied-volatility channels, one handler each: the ticker of a
        # row comes from the channel. No prefix, so other tickers stay unknown.
        # ``:SPXW`` is on trial for the daily expiries (handlers.iv_feed).
        "iv_term_structure:SPX",
        "iv_term_structure:SPXW",
        "interpolated_iv:SPX",
    },
)

# Channels of the form ``<prefix><instance>`` (e.g. ``option_trades:TSLA``).
# Entries MUST include the trailing separator so a startswith() check is
# unambiguous (e.g. matching ``option_trades:`` won't accidentally match a
# future ``option_trades_aggregate`` channel).
PREFIX_CHANNEL_NAMES: frozenset[str] = frozenset(
    {
        "option_trades:",
        "gex_strike_expiry:",
        "net_flow:",
        # UW Periscope: ``periscope:SPX`` alone on its own shard (PeriscopeHandler).
        "periscope:",
    },
)

# Env-only shorthand tokens. Settings.channels expands each into N
# per-instance subscriptions (typically the Lottery Finder ticker
# universe). Listed here so the WS_CHANNELS validator accepts them.
SHORTHAND_CHANNELS: frozenset[str] = frozenset(
    {
        "option_trades_lottery",
        "net_flow_lottery",
        "gex_strike_expiry_lottery",
    },
)


def is_known_channel_token(token: str) -> bool:
    """True iff ``token`` is a valid WS_CHANNELS entry.

    Accepts any of:
    - an exact channel name (``flow-alerts``, ``off_lit_trades``)
    - a prefix-matched channel (``option_trades:TSLA``)
    - a shorthand sentinel (``option_trades_lottery``)

    The caller is expected to have already applied alias normalization
    (e.g. ``flow_alerts`` → ``flow-alerts``) before calling.

    Import-cheap: this function does NOT pull in any handler classes,
    so it's safe to call from Settings field validators.
    """
    if token in EXACT_CHANNEL_NAMES:
        return True
    if token in SHORTHAND_CHANNELS:
        return True
    for prefix in PREFIX_CHANNEL_NAMES:
        if token.startswith(prefix) and len(token) > len(prefix):
            return True
    return False


def handler_class_for_channel(channel: str) -> type[Handler]:
    """Look up the handler class for an already-resolved channel name.

    ``channel`` is post-resolution (no shorthand, no aliases) — i.e. the
    strings that appear in ``Settings.channels``.

    Imports of handler classes happen INSIDE this function, not at
    module load, so ``config`` can import ``is_known_channel_token``
    without dragging in the handler module graph (which itself imports
    ``settings`` from config).

    Raises ``KeyError`` if no handler is registered. main.py converts
    that into a startup ``RuntimeError`` with a richer message.
    """
    from handlers.flow_alerts import FlowAlertsHandler
    from handlers.futures_blocks import FuturesBlocksHandler
    from handlers.futures_trades import FuturesTradesHandler
    from handlers.gex_strike_expiry import GexStrikeExpiryHandler
    from handlers.interpolated_iv import SPXInterpolatedIvHandler
    from handlers.interval_ba import (
        QQQIntervalBAHandler,
        SPXWIntervalBAHandler,
        SPYIntervalBAHandler,
    )
    from handlers.iv_term_structure import (
        SPXIvTermStructureHandler,
        SPXWIvTermStructureHandler,
    )
    from handlers.net_flow import NetFlowHandler
    from handlers.off_lit_trades import OffLitTradesHandler
    from handlers.option_trades import OptionTradesHandler
    from handlers.periscope import PeriscopeHandler

    exact: dict[str, type[Handler]] = {
        "flow-alerts": FlowAlertsHandler,
        "off_lit_trades": OffLitTradesHandler,
        "futures_trades": FuturesTradesHandler,
        "futures_blocks": FuturesBlocksHandler,
        # option_trades:{SPY,SPXW,QQQ} each get a dedicated subclass that
        # inherits the raw-tick write path from OptionTradesHandler AND
        # emits Interval B/A ask-side alerts into interval_ba_alerts. See
        # docs/superpowers/specs/interval-ba-ask-alert-2026-05-12.md +
        # docs/superpowers/specs/interval-ba-confluence-2026-05-13.md.
        # Listed exact so the option_trades: prefix below does NOT
        # short-circuit to the base class for these three.
        "option_trades:SPY": SPYIntervalBAHandler,
        "option_trades:SPXW": SPXWIntervalBAHandler,
        "option_trades:QQQ": QQQIntervalBAHandler,
        # One class each, so each channel has its own queue and its own ticker.
        "iv_term_structure:SPX": SPXIvTermStructureHandler,
        "iv_term_structure:SPXW": SPXWIvTermStructureHandler,
        "interpolated_iv:SPX": SPXInterpolatedIvHandler,
    }
    if channel in exact:
        return exact[channel]

    prefix: dict[str, type[Handler]] = {
        "option_trades:": OptionTradesHandler,
        "gex_strike_expiry:": GexStrikeExpiryHandler,
        "net_flow:": NetFlowHandler,
        "periscope:": PeriscopeHandler,
    }
    for p, handler_cls in prefix.items():
        if channel.startswith(p) and len(channel) > len(p):
            return handler_cls
    raise KeyError(channel)
