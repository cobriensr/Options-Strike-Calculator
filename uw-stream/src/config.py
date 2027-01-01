"""Configuration loaded from environment variables via pydantic-settings.

Mirrors the sidecar's `config.py` pattern. All env var names are
documented in `README.md`. Defaults are tuned for production; local
development can override via `.env`.
"""

from __future__ import annotations

from collections import Counter
from typing import Literal, get_args

from pydantic import SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings

from channel_registry import is_known_channel_token

# Forgiving canonicalization for WS_CHANNELS env vars. UW's flow-alerts
# channel uses a HYPHEN even though the URL path and most other channel
# names use underscores — almost everyone (including ourselves on
# Railway 2026-05-03) types `flow_alerts` and gets an empty handler
# table. Map the underscore form back to the canonical hyphen form so
# either env-var spelling boots cleanly.
_CHANNEL_ALIASES: dict[str, str] = {
    "flow_alerts": "flow-alerts",
}

# Lottery Finder universe — V3 (Mode A 0DTE intraday list) plus EXTENDED
# (Mode B DTE 1-3 trend list). Mirrors LOTTERY_V3_TICKERS +
# LOTTERY_EXTENDED_TICKERS in api/_lib/lottery-finder.ts; if either side
# changes, both lists need updating. Kept verbatim as a Python frozenset
# so the WS subscription set is stable regardless of dict iteration
# order in older Pythons.
_LOTTERY_TICKERS: frozenset[str] = frozenset(
    {
        # V3 (Mode A 0DTE intraday)
        "USAR",
        "WMT",
        "STX",
        "SOUN",
        "RIVN",
        "TSM",
        "SNDK",
        "XOM",
        "WDC",
        "SQQQ",
        "NDXP",
        "USO",
        "TNA",
        "RDDT",
        "SMCI",
        "TSLL",
        "SNOW",
        "TEAM",
        "RKLB",
        "SOFI",
        "RUTW",
        "TSLA",
        "SOXS",
        "WULF",
        "SLV",
        "SMH",
        "UBER",
        "MSTR",
        "TQQQ",
        "RIOT",
        "SOXL",
        "UNH",
        "QQQ",
        "RBLX",
        "SPY",
        "IWM",
        "SPXW",  # Added 2026-05-07 — primary 0DTE traded chain. See spec
        # docs/superpowers/specs/spxw-backfill-2026-05-07.md.
        # Added 2026-05-07 from ticker discovery audit. V3 (Mode A) batch:
        # AI / speculative / crypto-adjacent that surfaced as top
        # 0DTE candidates. See docs/tmp/ticker-discovery-audit-2026-05-06.md
        "CRWV",
        "IBIT",
        "ARM",
        "OKLO",
        "APLD",
        "IONQ",
        "HIMS",
        "CAR",
        "IREN",
        "ASTS",
        "NBIS",
        "CRCL",
        "LITE",
        "NVTS",
        # EXTENDED (Mode B DTE 1-3 trend; SPY/IWM dedupe via set)
        "MU",
        "META",
        "AMD",
        "NVDA",
        "INTC",
        "MSFT",
        "AMZN",
        "PLTR",
        "AVGO",
        "GOOGL",
        "GOOG",
        "COIN",
        "HOOD",
        "MRVL",
        "ORCL",
        "AAPL",
        # Added 2026-05-07 from ticker discovery audit. EXTENDED (Mode B)
        # batch: mega-cap peer-class oversights.
        "QCOM",
        "NFLX",
        "LLY",
        "BABA",
        "NOW",
        "CRWD",
        # Added 2026-05-15 from second-round discovery audit (24-day
        # parquet window). See docs/tmp/ticker-discovery-audit-2026-05-14.md.
        # V3 (Mode A 0DTE) — cleared the >450-qualifying-fire bar:
        "BE",
        "AAOI",
        "SHOP",
        "BA",
        "APP",
        "POET",
        "DELL",
        "CVNA",
        "RGTI",
        "IBM",
        "CSCO",
        # EXTENDED (Mode B 1-3 DTE) — high-volume rate / meme names
        # whose flow concentrates on multi-day chains:
        "GME",
        "TLT",
    },
)

# Shorthand sentinels for the lottery universe — typing one of these
# tokens in WS_CHANNELS expands to one per-ticker subscription per
# token, saving 50+ channel names in env config. Same ticker set across
# all three so the daemon can subscribe to per-tick option flow,
# per-tick net premium aggregates, AND per-strike Greek exposures on
# the same universe — keeping the alert ↔ flow ↔ Greek triple aligned
# for the Greek Heatmap section (see
# docs/superpowers/specs/per-ticker-greek-heatmap-2026-05-15.md).
_OPTION_TRADES_LOTTERY = "option_trades_lottery"
_NET_FLOW_LOTTERY = "net_flow_lottery"
_GEX_STRIKE_EXPIRY_LOTTERY = "gex_strike_expiry_lottery"

# UW caps channel subscriptions at 50 PER CONNECTION (confirmed 2026-06-03 —
# a single socket joining the full ~260-channel universe hit the cap and left
# net_flow + gex_strike_expiry silently unsubscribed for ~20h). We shard the
# channel list across N connections, each ≤ PER_CONN_MAX, with margin under 50
# for the 2 global channels + future ticker additions. See
# docs/superpowers/specs/uw-stream-ml-feature-capture-2026-06-03.md.
PER_CONN_MAX = 45

# UW caps one API token at 10 websocket connections (see ws_lease.py). The
# shard count, mirrors included, must stay at or under it: a connection past
# the cap has its joins refused and the daemon runs half-subscribed. UW answers
# with an error frame rather than silence (see Router._report_error_frame).
UW_MAX_CONNECTIONS = 10

_OPTION_TRADES_PREFIX = "option_trades:"
_NET_FLOW_PREFIX = "net_flow:"

# The tickers whose ``net_flow:`` channel ``channel_shards`` joins a second time, on a
# trade mirror shard: the ones ``flow_data`` is summed from. Literal because this module
# can't import rollups (rollups imports db, which imports config); a test pins it to the
# union of ``rollups.NET_FLOW_SOURCES``. Spec:
# docs/superpowers/specs/2026-12-29-net-flow-mirror-socket-design.md.
NET_FLOW_MIRROR_TICKERS: tuple[str, ...] = ("QQQ", "SPX", "SPXW", "SPY")

# The values ``WS_REDUNDANT_NET_FLOW`` is understood as (``Settings.net_flow_mirror_mode``).
_NetFlowMirrorMode = Literal["off", "shadow", "live"]

# The families of UW's live IV feeds: a few channels, each updated at most every ~5 s.
# ``iv_term_structure`` sends an expiry only when its values change, ``interpolated_iv``
# every horizon at each update. They open no socket per family: ``channel_shards`` folds
# them together onto a family's socket where one has room, since two more sockets would
# pass the cap above.
SNAPSHOT_FAMILIES: frozenset[str] = frozenset({"iv_term_structure", "interpolated_iv"})


class Settings(BaseSettings):
    """All environment variables required by uw-stream."""

    # Required.
    database_url: str
    uw_api_key: str

    # Optional infrastructure.
    sentry_dsn: str = ""
    port: int = 8080
    log_level: str = "INFO"

    # Channel selection. Comma-separated string parsed into a list via
    # `channels` property. Defaults to flow-alerts only (Phase 1 scope).
    ws_channels: str = "flow-alerts"

    # Max channels per WS connection (UW's per-connection cap, with margin).
    # Env-overridable (WS_MAX_CHANNELS_PER_CONN) because UW stated the 50 cap
    # is a temporary perf patch they'll raise/remove — so we can retune the
    # shard size without a redeploy. ``channel_shards`` splits on this.
    ws_max_channels_per_conn: int = PER_CONN_MAX

    # Join every per-ticker option_trades:<TICKER> channel on a second set of
    # sockets (the mirror shards ``channel_shards`` appends after the normal
    # ones: conn7 and conn8 in production, after the Periscope shard conn6), so
    # a drop on one socket loses no trades while the other is up.
    # OptionTradesHandler.enqueue drops the second copy of each trade by id. UW
    # does not replay after a drop and drops 70-120 times a weekday, so each
    # drop used to lose its gap for good.
    #
    # Deploy-free kill switch (WS_REDUNDANT_OPTION_TRADES=false): if the
    # doubled trade frames make the daemon fall behind, turning this off
    # restores the pre-mirror shards and leaves the dedupe idle, with no code
    # change. Spec: docs/superpowers/specs/uw-stream-redundant-trade-sockets-2026-11-13.md.
    ws_redundant_option_trades: bool = True

    # Join the ``net_flow:`` channels of NET_FLOW_MIRROR_TICKERS a second time, on a
    # trade mirror shard, so a drop of their one socket has a second copy. Read through
    # ``net_flow_mirror_mode``: ``off`` (no second join), ``shadow`` or ``live``. Any
    # other value reads as ``off`` and main reports it, so a typo never stops the feeds
    # booting.
    #
    # Deploy-free knob (WS_REDUNDANT_NET_FLOW): the mirror is promoted, or undone, by
    # setting a Railway variable with no code change, if UW handles a net_flow channel
    # joined on two sockets differently from an option_trades one. Spec §2 of
    # docs/superpowers/specs/2026-12-29-net-flow-mirror-socket-design.md.
    ws_redundant_net_flow: str = "shadow"

    # Backpressure tuning.
    ws_queue_size: int = 50_000
    ws_batch_size: int = 500
    ws_batch_interval_ms: int = 2_000
    ws_backpressure_policy: Literal["drop_oldest", "drop_newest", "block"] = "drop_oldest"

    # Diagnostics.
    ws_log_sample_rate: float = 0.001

    # Interval B/A alert thresholds (SPXW handler — see
    # docs/superpowers/specs/interval-ba-ask-alert-2026-05-12.md).
    # Defaults are tuned for SPXW 0DTE specifically: a ≥75% ask-side
    # 5-min bucket on $250K+ premium is the structural-anomaly band
    # given SPX's mid-fill-dominated tape.
    #
    # Threshold raised 2026-05-12 from 0.70 → 0.75 after the empirical
    # edge analysis (12,313-alert backfill against 89 trading days,
    # docs/tmp/interval-ba-analysis-20260512-214350.md): the 70-75%
    # ratio band has hit-rate only +0.0pp over baseline at EOD on
    # CALLs, while the 75-85% band delivers +4pp edge with 26% fewer
    # alerts. 70% was below saturation.
    #
    # ``interval_ba_enabled`` defaults False so Phase 1 (handler ships)
    # can run in production accumulating state and emitting "would
    # have fired" log lines without writing to the not-yet-existing
    # ``interval_ba_alerts`` table. Phase 2 (DB migration) flips this
    # to True via the env var.
    interval_ba_enabled: bool = False
    interval_ba_ratio_threshold: float = 0.75
    interval_ba_premium_floor: int = 250_000
    interval_ba_window_sec: int = 300
    # Reject the alert when the multi-leg share of the bucket's premium
    # is at or above this threshold. Mirrors the silent-boom detector's
    # ``multiLegShareMax`` (see api/_lib/silent-boom.ts and migration
    # #146): UW's ``trade_code`` field carries the OPRA multi-leg sale
    # condition codes (mlat/mlet/mlft/masl/mesl/mfsl/mlct/cbmo/mctp; the
    # list lives in api/_lib/multileg-codes.ts), and spread-leg-dominated
    # buckets carry no directional thesis. A single large ``mlet``
    # print is 100% ask and 100% multi-leg and would otherwise fire;
    # this gate rejects that case.
    # Distribution of ML share across surviving fires is bimodal at ~0%
    # and ~100%, so 0.5 is a clean separator.
    interval_ba_multi_leg_share_max: float = 0.5

    # Per-ticker opt-in. Each handler (SPY/SPXW/QQQ) gates its DB+push
    # path on its ticker being present here. Defaults to all three;
    # operator can silence one (e.g. drop "QQQ") via the env var
    # INTERVAL_BA_TICKERS_CSV=SPY,SPXW without a code change. Stored as
    # a comma-separated string + parsed via the ``interval_ba_tickers``
    # property so the env shape matches ws_channels' convention.
    interval_ba_tickers_csv: str = "SPY,SPXW,QQQ"

    # Push-notification gating (Phase 4 of cross-symbol confluence spec,
    # docs/superpowers/specs/interval-ba-confluence-2026-05-13.md). When
    # True (default), only alerts whose confluence_tickers list is
    # non-empty fire a Web Push notification — solo SPY/SPXW/QQQ alerts
    # still write to interval_ba_alerts and surface in the in-app feed,
    # but they don't ping the phone. Suppresses the ~205-alerts/day fire
    # hose to ~30-50/day. Set INTERVAL_BA_PUSH_CONFLUENCE_ONLY=false to
    # restore the old "every alert pushes" behavior.
    interval_ba_push_confluence_only: bool = True

    # Web Push v2 (see docs/superpowers/specs/interval-ba-push-v2-2026-05-12.md).
    # Both default empty → notify_alert no-ops, mirroring the Phase 1
    # interval_ba_enabled pattern. Activate by setting both env vars on
    # Railway after the Vercel /api/push/* endpoints + VAPID keys are
    # in place. INTERNAL_NOTIFY_SECRET must match the Vercel-side value
    # byte-for-byte; the Vercel endpoint compares it via timing-safe
    # equal.
    vercel_notify_url: str = ""
    internal_notify_secret: str = ""

    # Token for /metrics: requests must send it in the X-Metrics-Token
    # header, or get 401. Defaults empty so the service still boots
    # without it; while it is unset, /metrics answers 401 to every
    # request (see health.metrics).
    internal_metrics_token: str = ""

    # WS connection lease (deploy-overlap guard — see
    # docs/superpowers/specs/uw-stream-ws-connection-lease-2026-06-03.md).
    # A single Upstash-backed TTL'd key gates every WS socket open so only
    # one daemon generation holds UW connections at a time, preventing the
    # Railway deploy-handoff overlap that would exceed UW's 10-connection
    # cap. ``ws_lease_enabled`` is the kill switch for local dev / incident
    # bypass; the KV_* vars point at the same Upstash store the main app
    # uses. When enabled, both KV vars MUST be set (validated below) so the
    # daemon never boots thinking it's protected when it isn't.
    ws_lease_enabled: bool = True
    kv_rest_api_url: str = ""
    kv_rest_api_token: str = ""
    ws_lease_ttl_ms: int = 30_000
    ws_lease_renew_ms: int = 10_000
    ws_lease_acquire_timeout_s: int = 60
    ws_lease_key: str = "uw-stream:ws-conn-lease"

    # Cloudflare R2 for the Periscope archive (src/archive.py): the same four
    # variables nightly reads, set on this service as Railway references to
    # nightly's copies. All optional and deliberately unvalidated: with none set the
    # archive is off, and a partial or malformed set is judged by
    # ``archive.archive_config``, which main reports to Sentry, so a bad R2 setup
    # never keeps the service from booting. The two keys are SecretStr, so neither
    # reaches a repr or a log line.
    r2_access_key_id: SecretStr = SecretStr("")
    r2_secret_access_key: SecretStr = SecretStr("")
    r2_endpoint_url: str = ""
    r2_bucket_fulltape: str = ""

    model_config = {"env_file": ".env", "extra": "ignore", "hide_input_in_errors": True}

    @field_validator("ws_log_sample_rate")
    @classmethod
    def _validate_sample_rate(cls, v: float) -> float:
        if not 0.0 <= v <= 1.0:
            raise ValueError("ws_log_sample_rate must be in [0.0, 1.0]")
        return v

    @field_validator("interval_ba_ratio_threshold")
    @classmethod
    def _validate_ratio_threshold(cls, v: float) -> float:
        if not 0.0 < v <= 1.0:
            raise ValueError("interval_ba_ratio_threshold must be in (0.0, 1.0]")
        return v

    @field_validator("interval_ba_premium_floor")
    @classmethod
    def _validate_premium_floor(cls, v: int) -> int:
        if v < 0:
            raise ValueError("interval_ba_premium_floor must be >= 0")
        return v

    @field_validator("interval_ba_window_sec")
    @classmethod
    def _validate_window_sec(cls, v: int) -> int:
        if v <= 0:
            raise ValueError("interval_ba_window_sec must be > 0")
        return v

    @field_validator("interval_ba_multi_leg_share_max")
    @classmethod
    def _validate_multi_leg_share_max(cls, v: float) -> float:
        if not 0.0 < v <= 1.0:
            raise ValueError("interval_ba_multi_leg_share_max must be in (0.0, 1.0]")
        return v

    @field_validator("ws_channels")
    @classmethod
    def _validate_channels_known(cls, v: str) -> str:
        """Reject unknown channel names at Settings() construction.

        Each comma-separated token in ``ws_channels`` is alias-resolved
        and then checked against the channel registry. A typo in
        WS_CHANNELS would otherwise silently boot the daemon with an
        unsubscribed channel; surfacing it here means the operator sees
        a clear error at startup instead of an empty handler table.
        """
        for raw in v.split(","):
            tok = raw.strip()
            if not tok:
                continue
            tok = _CHANNEL_ALIASES.get(tok, tok)
            if not is_known_channel_token(tok):
                raise ValueError(
                    f"WS_CHANNELS contains unknown channel {tok!r}. "
                    "Expected an exact channel name (e.g. 'flow-alerts', "
                    "'off_lit_trades'), a prefixed channel (e.g. "
                    "'option_trades:TSLA'), or a shorthand "
                    "('option_trades_lottery', 'net_flow_lottery', "
                    "'gex_strike_expiry_lottery'). "
                    "See channel_registry.py for the full list."
                )
        return v

    @model_validator(mode="after")
    def _validate_channels_non_empty(self) -> Settings:
        """Fail at Settings() construction (not at first .channels read)
        when WS_CHANNELS resolves to an empty list."""
        if not self.channels:
            raise ValueError(
                "WS_CHANNELS resolved to an empty list (check the WS_CHANNELS env var)"
            )
        return self

    @model_validator(mode="after")
    def _validate_shard_count(self) -> Settings:
        """Fail at Settings() construction when the sockets would exceed UW's cap.

        ``channel_shards`` includes the mirror shards, so a too-small
        ``WS_MAX_CHANNELS_PER_CONN`` that the old layout survived can push the
        total past ``UW_MAX_CONNECTIONS`` once mirrors are on. Checked with the
        switch off too: an over-cap layout is as broken without mirrors.
        """
        count = len(self.channel_shards)
        if count > UW_MAX_CONNECTIONS:
            mirrors = "with" if self.ws_redundant_option_trades else "without"
            raise ValueError(
                f"WS_CHANNELS would open {count} websocket connections {mirrors} the "
                f"redundant option_trades sockets, over UW's cap of {UW_MAX_CONNECTIONS} "
                "per token. Raise WS_MAX_CHANNELS_PER_CONN (UW allows 50 channels per "
                "connection), drop channels from WS_CHANNELS, or set "
                "WS_REDUNDANT_OPTION_TRADES=false to drop the mirror sockets."
            )
        return self

    @model_validator(mode="after")
    def _validate_ws_lease(self) -> Settings:
        """Fail fast on a misconfigured WS connection lease.

        The lease is a safety mechanism; a daemon that boots with the
        lease *enabled* but unreachable (blank KV creds) would believe it
        is protected against the deploy-overlap while actually never
        acquiring anything — the worst failure mode (silent false
        confidence). So when ``ws_lease_enabled`` is True we require BOTH
        Upstash REST vars, and we require ``ws_lease_renew_ms`` to be
        strictly tighter than ``ws_lease_ttl_ms`` (otherwise the renewal
        interval never extends the TTL before it lapses, fencing the
        process on the first renew tick). When the lease is disabled the
        KV vars are irrelevant, so we don't require them.
        """
        if not self.ws_lease_enabled:
            return self
        if not self.kv_rest_api_url.strip() or not self.kv_rest_api_token.strip():
            raise ValueError(
                "WS_LEASE_ENABLED is true but KV_REST_API_URL and/or "
                "KV_REST_API_TOKEN is blank. The WS connection lease needs "
                "both Upstash REST credentials to acquire the lease; refusing "
                "to boot a daemon that thinks it's protected but isn't. Set "
                "both vars, or set WS_LEASE_ENABLED=false to bypass the lease."
            )
        if self.ws_lease_renew_ms >= self.ws_lease_ttl_ms:
            raise ValueError(
                "WS_LEASE_RENEW_MS must be strictly less than WS_LEASE_TTL_MS "
                f"(got renew={self.ws_lease_renew_ms}ms, "
                f"ttl={self.ws_lease_ttl_ms}ms). The renewal interval must be "
                "tighter than the TTL so the lease is extended before it "
                "lapses (convention: renew = ttl / 3)."
            )
        return self

    @property
    def channels(self) -> list[str]:
        """Parse WS_CHANNELS into a deduped, trimmed list.

        Applies the known-aliases map so common typos like
        ``flow_alerts`` (URL-path style) get mapped to the canonical
        WS channel name ``flow-alerts``.

        Three shorthands expand inline to per-ticker channels:
        - ``option_trades_lottery`` → ``option_trades:<TICKER>`` per
          ticker in the Lottery Finder universe.
        - ``net_flow_lottery`` → ``net_flow:<TICKER>`` per ticker in
          the same universe (per-tick net call/put premium aggregates).
        - ``gex_strike_expiry_lottery`` → ``gex_strike_expiry:<TICKER>``
          per ticker in the same universe (per-strike-per-expiry Greek
          exposures — feeds the Greek Heatmap section).
        Same ticker set across all three so option-tape + net-flow +
        Greek exposures stay aligned for cross-channel analysis.
        """
        seen: set[str] = set()
        out: list[str] = []
        # Map shorthand → expansion-prefix. Sorted ticker list inside
        # so the channel order in /metrics + logs is stable across
        # daemon restarts.
        shorthand_prefix: dict[str, str] = {
            _OPTION_TRADES_LOTTERY: _OPTION_TRADES_PREFIX,
            _NET_FLOW_LOTTERY: _NET_FLOW_PREFIX,
            _GEX_STRIKE_EXPIRY_LOTTERY: "gex_strike_expiry:",
        }
        for raw in self.ws_channels.split(","):
            ch = raw.strip()
            ch = _CHANNEL_ALIASES.get(ch, ch)
            if not ch:
                continue
            prefix = shorthand_prefix.get(ch)
            if prefix is not None:
                for ticker in sorted(_LOTTERY_TICKERS):
                    expanded = f"{prefix}{ticker}"
                    if expanded not in seen:
                        seen.add(expanded)
                        out.append(expanded)
                continue
            if ch not in seen:
                seen.add(ch)
                out.append(ch)
        return out

    @property
    def channel_shards(self) -> list[list[str]]:
        """Split ``channels`` into per-connection groups of ≤ ``ws_max_channels_per_conn``.

        UW caps channels at 50 per CONNECTION, so we open one WS connection per
        shard rather than joining everything on one socket. Partitioning is:

        - **family-contiguous** — a shard holds channels from a single
          per-ticker family (``option_trades:``/``net_flow:``/...), so a socket
          drop degrades one family's ticker-slice, not "whichever sorts first"
          (the ``SNAPSHOT_FAMILIES`` group and the ``net_flow:`` mirror group,
          below, are the exceptions);
        - **deterministic** — derived from the already-sorted ``channels``, so a
          reconnect re-subscribes the exact same set and ops can map a shard to
          a known channel range;
        - global exact channels (``flow-alerts``, ``off_lit_trades``) fold into
          the first shard with room; if they don't all fit anywhere they are
          chunked onto their own shard(s) — never an over-cap shard;
        - then the ``SNAPSHOT_FAMILIES`` channels, as one group: onto the first
          family shard that fits them all and holds no ``periscope:`` channel
          (that handler forces a reconnect of its socket, which it may only do
          while no other family is on it), else onto their own shard(s), chunked
          at the cap. A shard the globals opened is not a candidate. So adding
          these channels moves no other channel to another shard, though a
          shard of their own moves the mirrors' ``conn`` numbers up.

        With ``ws_redundant_option_trades`` on (the default), mirror shards are
        APPENDED after all of the above: the per-ticker ``option_trades:``
        channels again, chunked at the same cap, with no globals. Appending
        keeps every other shard's index and channel set unchanged, so
        ``conn0``-``conn5`` still mean what the README says, and the mirrors
        come after every other shard. In production that is ``conn7`` and
        ``conn8``: ``periscope:SPX`` is the last family in ``WS_CHANNELS`` with a
        shard of its own, so its shard is ``conn6``, between the six and the
        mirrors (see
        ``test_periscope_gets_its_own_shard_before_the_mirrors``). Each
        mirrored channel is joined on two sockets, so the router sees every
        trade twice; ``OptionTradesHandler.enqueue`` drops the second copy.

        Unless ``net_flow_mirror_mode`` is ``off``, the ``net_flow:`` channels of
        ``NET_FLOW_MIRROR_TICKERS`` are then joined a second time: as one group,
        in that order, onto the first mirror shard with room for all of them
        (``conn8`` in production). With no trade mirror, or no room, they are left
        out. They get no shard of their own: it would hold only channels that
        another socket holds too, whose copies would keep its silence clock fresh
        after it went quiet (``stuck_sockets``). No other shard changes.

        ``channels`` is validated non-empty at construction, so this always
        returns at least one shard.
        """
        cap = self.ws_max_channels_per_conn
        chans = self.channels
        globals_ = [c for c in chans if ":" not in c]
        per_ticker = [c for c in chans if ":" in c]

        # Group per-ticker channels by family, preserving channels' order. The
        # snapshot channels are set aside: their families get no shard.
        families: dict[str, list[str]] = {}
        snapshot: list[str] = []
        for c in per_ticker:
            family = c.split(":", 1)[0]
            if family in SNAPSHOT_FAMILIES:
                snapshot.append(c)
            else:
                families.setdefault(family, []).append(c)

        shards: list[list[str]] = []
        for fam_channels in families.values():
            for i in range(0, len(fam_channels), cap):
                shards.append(fam_channels[i : i + cap])
        # The family shards alone: the globals may open more below.
        family_shards = list(shards)

        # Fold globals into the first family shard that fits them all; else
        # chunk them onto their own shard(s) so no shard ever exceeds the cap.
        if globals_:
            for shard in shards:
                if len(shard) + len(globals_) <= cap:
                    shard[:0] = globals_
                    break
            else:
                for i in range(0, len(globals_), cap):
                    shards.append(globals_[i : i + cap])

        # Then the snapshot channels, all on one family shard that is not
        # Periscope's; else chunked onto their own shard(s).
        if snapshot:
            for shard in family_shards:
                if len(shard) + len(snapshot) <= cap and not any(
                    c.startswith("periscope:") for c in shard
                ):
                    shard.extend(snapshot)
                    break
            else:
                for i in range(0, len(snapshot), cap):
                    shards.append(snapshot[i : i + cap])

        if self.ws_redundant_option_trades:
            mirrored = [c for c in per_ticker if c.startswith(_OPTION_TRADES_PREFIX)]
            mirrors = [mirrored[i : i + cap] for i in range(0, len(mirrored), cap)]
            if self.net_flow_mirror_mode != "off":
                self._join_net_flow_mirror(mirrors)
            shards.extend(mirrors)

        return shards

    def _join_net_flow_mirror(self, mirrors: list[list[str]]) -> None:
        """Add the wanted ``net_flow:`` channels to the first mirror shard they all fit."""
        wanted = self.net_flow_mirror_wanted
        group = [f"{_NET_FLOW_PREFIX}{t}" for t in NET_FLOW_MIRROR_TICKERS if t in wanted]
        for shard in mirrors:
            if len(shard) + len(group) <= self.ws_max_channels_per_conn:
                shard.extend(group)
                return

    @property
    def _net_flow_switch(self) -> _NetFlowMirrorMode | None:
        """``ws_redundant_net_flow``, stripped and lowercased, as a mode; ``None`` if it is none."""
        value = self.ws_redundant_net_flow.strip().lower()
        return next((mode for mode in get_args(_NetFlowMirrorMode) if mode == value), None)

    @property
    def net_flow_mirror_mode(self) -> _NetFlowMirrorMode:
        """The switch as a mode; ``off`` for a value that is none of the three."""
        return self._net_flow_switch or "off"

    @property
    def net_flow_mirror_setting_understood(self) -> bool:
        """Whether the switch's value is one of the three modes."""
        return self._net_flow_switch is not None

    @property
    def net_flow_mirror_wanted(self) -> frozenset[str]:
        """The ``NET_FLOW_MIRROR_TICKERS`` whose ``net_flow:`` channel is in ``channels``."""
        channels = set(self.channels)
        return frozenset(t for t in NET_FLOW_MIRROR_TICKERS if f"{_NET_FLOW_PREFIX}{t}" in channels)

    @property
    def net_flow_mirror_tickers(self) -> frozenset[str]:
        """The tickers whose ``net_flow:`` channel ``channel_shards`` put on two shards."""
        joins = Counter(c for shard in self.channel_shards for c in shard)
        return frozenset(
            t for t in self.net_flow_mirror_wanted if joins[f"{_NET_FLOW_PREFIX}{t}"] > 1
        )

    @property
    def net_flow_mirror_shards(self) -> tuple[int, ...]:
        """Every shard holding a mirrored channel, primaries and the mirror, ascending."""
        mirrored = {f"{_NET_FLOW_PREFIX}{t}" for t in self.net_flow_mirror_tickers}
        return tuple(
            i for i, shard in enumerate(self.channel_shards) if mirrored.intersection(shard)
        )

    @property
    def net_flow_mirror_shard(self) -> int | None:
        """The shard the ``net_flow:`` group was folded onto, or ``None`` if none was.

        The mirror shards come after every other shard, so it is the last one holding a
        mirrored channel.
        """
        shards = self.net_flow_mirror_shards
        return shards[-1] if shards else None

    @property
    def interval_ba_tickers(self) -> frozenset[str]:
        """Parse interval_ba_tickers_csv into a deduped, trimmed set.

        Each handler subclass checks membership at construction; an
        empty / malformed env var silences every handler instance (the
        master ``interval_ba_enabled`` switch is the explicit kill).
        """
        return frozenset(
            t.strip().upper() for t in self.interval_ba_tickers_csv.split(",") if t.strip()
        )

    @property
    def ws_url(self) -> str:
        """Full websocket URL with token query param baked in.

        ``checkCompression=true`` makes UW's server refuse a handshake that does
        not offer permessage-deflate. UW refuses those on every connection from
        2026-12-20 00:00 New York time anyway; enforcing it on our sockets now
        means a regression in the offer shows up at deploy, not at the cutover.
        After the cutover it is redundant but harmless.

        ``logger_setup._LOG_TOKEN_PATTERN`` matches ``token=`` after either ``?``
        or ``&`` and stops at ``&``, so the key is scrubbed and the flag
        survives. The flag sits after the token only to keep the URL shape
        stable; the exact-URL test pins the order.
        """
        return f"wss://api.unusualwhales.com/socket?token={self.uw_api_key}&checkCompression=true"


settings = Settings()  # type: ignore[call-arg]
