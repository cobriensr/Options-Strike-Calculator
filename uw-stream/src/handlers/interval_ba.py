"""option_trades:{SPY,SPXW,QQQ} — raw ticks + Interval B/A ask-side alerts.

Subclasses :class:`OptionTradesHandler` so option ticks continue to flow
into ``ws_option_trades`` via the inherited ``_transform`` + ``_flush``.
On top of that, an in-memory per-contract 5-minute bucket tracks the
ask-side premium ratio; when a bucket crosses the configured ratio AND
clears the premium floor, one alert row is queued for ``interval_ba_alerts``.

Architecture: ``IntervalBAHandler`` is the base class, with one thin
per-ticker subclass each (``SPYIntervalBAHandler``, ``SPXWIntervalBAHandler``,
``QQQIntervalBAHandler``) that binds the ticker via class attribute
``_TICKER``. Each subclass gets its own queue + drain task by virtue of
being a distinct class (the ``one-instance-per-class`` invariant in
``main._build_handlers``), so SPY's tick rate can't backpressure SPXW.

Why a dedicated per-ticker handler:

- SPX/SPXW option fills are dominated by mid-side prints because the
  NBBO is wide and most institutional flow is worked between the quote.
  A ≥75% ask-side reading on a 5-min bucket is structurally rare for
  SPX/SPXW (unlike single-name tickers where 50-60% ask is normal) and
  signals real directional conviction. SPY/QQQ behave similarly per the
  2026-05-13 edge-cuts analysis, so the same 75% / $250K calibration
  applies to all three.
- The actionable piece is usually a single dominant sweep that drove
  the ratio. The alert payload surfaces that print (premium, size,
  timestamp, ``is_sweep`` / ``is_floor`` flags) alongside the ratio.
- Cross-symbol confluence (same-direction fires within 90s across two
  or more of the three tickers) lifts SPXW CALL hit-rate from 53% solo
  to 61% — see ``docs/superpowers/specs/interval-ba-confluence-2026-05-13.md``.

See ``docs/superpowers/specs/interval-ba-ask-alert-2026-05-12.md`` for
the original SPXW-only design.
"""

from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

import db
import memory_stats
from config import Settings, settings
from handlers.base import SplitOutcome
from handlers.option_trades import _COLUMNS as _RAW_COLUMNS
from handlers.option_trades import OptionTradesHandler
from handlers.recent_fires import lookup_confluence, record
from logger_setup import log, rate_limited_log
from notify import build_payload, schedule_notify
from sentry_setup import capture_exception, capture_message, throttled_capture
from state import state
from utils import numbers

# Hot-path lookup: column name → tuple index in the raw-tick row built
# by OptionTradesHandler._transform. Evaluated at import so _observe is
# allocation-free per tick.
_C: dict[str, int] = {name: i for i, name in enumerate(_RAW_COLUMNS)}

# 0DTE detection: SPXW expires by CT calendar date. Use ZoneInfo so DST
# transitions are handled correctly (CST = UTC-6, CDT = UTC-5).
_CT = ZoneInfo("America/Chicago")

# Standard equity-option multiplier — SPX/SPXW are 100x.
_MULTIPLIER = Decimal(100)

# Quantize alert numerics to cents to keep the table tidy.
_TWO_PLACES = Decimal("0.01")

# Alert destination table + columns. Order MUST match the tuple shape
# returned by _build_alert_row; column list mirrors the migration
# (Phase 2 of the spec).
_ALERT_TABLE = "interval_ba_alerts"
_ALERT_COLUMNS: list[str] = [
    "option_chain",
    "ticker",
    "option_type",
    "strike",
    "expiry",
    "bucket_start",
    "bucket_end",
    "fired_at",
    "ratio_pct",
    "ask_premium",
    "total_premium",
    "trade_count",
    "top_trade_premium",
    "top_trade_size",
    "top_trade_executed_at",
    "top_trade_is_sweep",
    "top_trade_is_floor",
    "underlying_price",
    # Cross-symbol confluence — OTHER tickers from the SPY/SPXW/QQQ
    # trio that fired same-direction within the configured window.
    # Empty list when this handler fires solo; populated when a partner
    # ETF / index fired same-direction in the recent past. See
    # docs/superpowers/specs/interval-ba-confluence-2026-05-13.md.
    "confluence_tickers",
]
_ALERT_CONFLICT_COLS = ["option_chain", "bucket_start"]

# What Postgres accepts in each checked ``interval_ba_alerts`` column, as migration
# #144 made them (no later migration changes them). A row that breaks one fails
# the alert INSERT on every flush, so ``_observe`` checks it before queueing.
# asyncpg's NUMERIC encoder adds one limit of its own, and the owner's decision of
# 2026-12-18 refuses a NaN though Postgres would store one; ``utils.numbers.fits_numeric``
# has both, with the rest of the rule.
_ALERT_NUMERIC_BOUNDS: dict[str, tuple[int, int]] = {
    "strike": (10, 3),
    "ratio_pct": (5, 2),
    "ask_premium": (14, 2),
    "total_premium": (14, 2),
    "top_trade_premium": (14, 2),
    "underlying_price": (10, 2),
}
_ALERT_INT32_COLUMNS = frozenset({"trade_count", "top_trade_size"})
# The nullable context columns among them. A bad value here is written as NULL and
# the alert is kept: the premiums and ratio that made it fire are sound. A bad value
# in any other checked column (all NOT NULL) means the alert is not queued.
_ALERT_NULLABLE_BOUND_COLUMNS = frozenset(
    {"top_trade_premium", "top_trade_size", "underlying_price"},
)

# Symmetric window for cross-symbol confluence detection. A SPY fire
# tagged ``+SPXW`` means SPXW fired same-direction within this many
# seconds — the registry only stores the backward half; the forward
# half is filled in by the later-firing handler's own lookback.
# 90s is calibrated by the 2026-05-12 confluence-vs-solo analysis
# (docs/tmp/interval-ba-confluence-vs-solo-20260512-231709.md).
_CONFLUENCE_WINDOW_SEC = 90

# OPRA multi-leg sale condition codes carried on UW's ``trade_code``
# field. A print with one of these codes is a spread leg, not a
# directional bet — see migration #146 and api/_lib/silent-boom.ts.
# Frozenset for O(1) membership in the per-tick hot path.
# TS twin: api/_lib/multileg-codes.ts. Keep the two lists identical.
# Source: OPRA Pillar output specification, sale condition codes.
# Stock-tied codes (tlet, tlat, tlft, tlct, tesl, tasl, tfsl) are NOT
# multi-leg; ``mfto`` is not an OPRA code.
_MULTI_LEG_CODES: frozenset[str] = frozenset(
    {
        "mlat",
        "mlet",
        "mlft",
        "masl",
        "mesl",
        "mfsl",
        "mlct",
        "cbmo",
        "mctp",
    },
)

# What this process ran with, written once to ``interval_ba_live_settings`` so
# the nightly tape step can tell which days live matched the tape rule and which
# tickers live had on (it cannot read Railway env vars). Column order MUST match
# the tuple ``_live_settings_row`` builds and migration #212.
_LIVE_SETTINGS_TABLE = "interval_ba_live_settings"
_LIVE_SETTINGS_COLUMNS: list[str] = [
    "booted_at",
    "enabled",
    "tickers",
    "ratio_threshold",
    "premium_floor",
    "window_sec",
    "multi_leg_share_max",
    "multi_leg_codes",
    "confluence_window_sec",
]
_LIVE_SETTINGS_CONFLICT_COLS = ["booted_at"]

# The row's key. Set once at import, so every handler and every retry carries the
# same value: ON CONFLICT (booted_at) DO NOTHING then turns a double write into a
# no-op, which is why no lock guards the flags below (R6: a stable key per
# process, never a fresh now() per attempt).
_PROCESS_STARTED_AT = datetime.now(UTC)

# ``_settings_recorded`` flips only after a write succeeded; until then every
# handler's flush tries again. ``_settings_failure_reported`` limits Sentry to one
# report per process however many retries fail. Module state shared by the three
# handlers, one value each for the life of the process (not a growing container).
_settings_recorded = False
_settings_failure_reported = False


def _now() -> datetime:
    """Wall-clock UTC: where a handler with no recorded ack time starts watching.

    Module-level so tests can pin it, the same seam as ``periscope._now``. Not
    ``utils.timestamps._now_ms``: that clock also drives ``parse_timestamp``'s
    future-skew check.
    """
    return datetime.now(UTC)


@dataclass(slots=True, frozen=True)
class _Tick:
    """A single options trade reduced to the fields the bucket needs."""

    executed_at: datetime
    premium: Decimal
    size: int
    side: str  # 'ask' | 'bid' | 'mid' | 'no_side'
    is_sweep: bool
    is_floor: bool
    is_multi_leg: bool


class IntervalBAHandler(OptionTradesHandler):
    """Generic Interval B/A handler — one per-ticker subclass per instance.

    Subclasses bind the underlying ticker via class attribute ``_TICKER``
    (e.g. ``"SPY"``, ``"SPXW"``, ``"QQQ"``). Direct instantiation of this
    base class is rejected — use ``SPYIntervalBAHandler`` /
    ``SPXWIntervalBAHandler`` / ``QQQIntervalBAHandler``.

    Each subclass boots as its own handler instance (separate queue,
    separate drain task) by virtue of being a distinct class — see
    ``main._build_handlers`` for the one-instance-per-class invariant.
    A dedicated queue per ticker means SPY's high-volume tick stream
    cannot backpressure SPXW's alert path, and vice versa.
    """

    # Subclasses MUST set this — empty string here forces a clear
    # failure if the base class is instantiated directly.
    _TICKER: str = ""

    # Back to the Handler defaults (ws_queue_size, one flush at a time), which
    # OptionTradesHandler raises for the shared handler. ``_flush`` detaches and
    # re-queues ``_pending_alerts`` around its writes, so two flushes at once
    # would race on it.
    queue_size = None
    flush_concurrency = 1
    # Safe to flush a subset again. The raw ticks are the inherited sorted DO NOTHING
    # insert. ``_flush`` detaches the alert buffer on every call and puts it back before
    # it raises, so in a split over a failed batch the first sub-call that commits its
    # ticks writes and pushes the alerts once and no later one finds any. And the alert
    # write settles its own failures (``_flush_alerts``, spec D6): a rejected alert row
    # is dropped, not re-queued to fail again on every flush, so it can no longer set off
    # a split of the raw ticks. Set explicitly: it is the value ``OptionTradesHandler``
    # gives, and a pin test (``test_flush_isolation.py``) holds it.
    isolate_bad_rows = True
    # Stays out of the hold, though the write itself could run again (owner decision 2, spec
    # 2026-12-20-uw-stream-lease-acquire-and-flush-hold-design, Part 4): at one writer a hold stops
    # ``_transform``, and ``_observe`` with it, which must keep real time. Neon down 10:02 to 10:06
    # CT: held, nothing is detected for four minutes; at 10:06 the queued trades are read in a few
    # seconds and each detection is stamped ``fired_at`` 10:06, so signals minutes apart fall inside
    # one 90 s confluence window and a confluence alert that never happened goes out four minutes
    # late. Not held, the trades of a failed batch are lost as before and detection stays on time.
    # Set here to override the True that ``OptionTradesHandler`` gives; a test pins it.
    hold_on_outage = False

    # Each chain is checked for stale buckets on every observe call (the prune
    # runs once it holds more than this many), keeping the newest and the two
    # windows before it: a bucket 3 windows behind the newest is dropped.
    # 3 = current + previous + one ahead-of-time slot for clock skew,
    # which is generous given UW's monotonic delivery in steady state.
    #
    # A late tick for a bucket no longer held is not judged (``_observe``): a
    # bucket recreated for it would hold that one tick and be judged on it
    # alone. The tick is still stored as a raw row. The cutoff assumes the
    # window (``interval_ba_window_sec``, 300 s) is at least the future-skew
    # allowance (``MAX_FUTURE_SKEW_MS``, 5 minutes): with a shorter window, one
    # tick stamped ahead could move the newest bucket far enough to push
    # on-time ticks below the cutoff.
    _BUCKETS_TO_KEEP = 3

    # Soft cap on the dedupe set. When exceeded, prune entries older
    # than the most recently seen bucket - 24h. The bound is so far
    # above expected (~10K/day) that hitting it is itself a signal
    # something has gone wrong with bucket detection.
    _FIRED_PRUNE_THRESHOLD = 50_000

    # Soft cap on the number of per-chain entries in ``self._ticks``.
    # Sits far above a single day's distinct 0DTE chains (a few hundred
    # strikes x 2 types per ticker), so the amortised sweep only fires
    # when stale-date chains have actually accumulated across days.
    _CHAINS_PRUNE_THRESHOLD = 5_000

    # Hard cap on the number of alert rows kept in ``self._pending_alerts``
    # after a flush failure re-queues them. Alerts are a few rows/day, so
    # this is effectively never hit in normal operation — it only bounds
    # memory in the pathological case of a multi-hour DB outage where each
    # flush both fails AND new fires accumulate. When the cap is exceeded
    # we keep the NEWEST rows (oldest re-queued alerts are the most likely
    # to already be stale / past their signal window) and drop the rest.
    _PENDING_ALERTS_MAX = 1_000

    def __init__(self) -> None:
        if not self._TICKER:
            raise NotImplementedError(
                f"{type(self).__name__} must set class attribute _TICKER "
                "(use one of SPYIntervalBAHandler / SPXWIntervalBAHandler / "
                "QQQIntervalBAHandler).",
            )
        # Pass the per-ticker channel name through so state.handler and
        # Sentry tags don't carry a stray "option_trades" entry left
        # over from the parent's default.
        super().__init__(name=f"option_trades:{self._TICKER}")

        # Per-contract, per-bucket tick storage. Bucketing by epoch
        # makes out-of-order ticks (UW WS reconnect can deliver up to
        # ~1 window late) idempotent — each tick lands in its own
        # bucket while the chain holds it. ``_observe`` skips a tick whose
        # bucket the chain does not hold and that is older than the cutoff
        # (pruned, or never held), and a tick whose bucket began before
        # the handler started watching.
        self._ticks: dict[str, dict[int, deque[_Tick]]] = {}
        # Sizes of ``_ticks`` for the memory line and /metrics, next to the
        # ``dedupe_keys`` gauge the parent registered. ``memory_stats`` calls them
        # once a minute; nothing here calls them on a tick.
        memory_stats.register_gauge(f"{self.name}.chains", self._chain_count)
        memory_stats.register_gauge(f"{self.name}.ticks", self._tick_count)

        # Dedupe: (option_chain, bucket_start_epoch_sec). Once we fire
        # for a bucket, suppress further alerts in that bucket even if
        # the ratio climbs further. Pruned on the rare overflow path
        # below — see _prune_fired_if_needed.
        self._fired: set[tuple[str, int]] = set()

        # Alert rows accumulated since the last flush. Drained alongside
        # raw ticks in _flush so they share the existing batch cadence
        # (~2s max latency, far inside the 5-min signal window).
        self._pending_alerts: list[tuple] = []

        # Late ticks ``_observe`` stored but did not judge (their bucket was no
        # longer held). A pre-start skip is not counted: see ``_watching_since``.
        self.late_ticks_skipped = 0
        # The time this handler began watching: it judges no bucket that began
        # before it, because a restart leaves ``_ticks`` empty and the bucket in
        # progress would be judged on what came after the start alone. None until
        # the first ``_observe`` (``_begin_watching``).
        self._watching_since: datetime | None = None

        # Tuning resolved once at construction. Decimal cast preserves
        # exact comparison against premium sums (which are also Decimal).
        #
        # Two gates: master switch (interval_ba_enabled) AND per-ticker
        # opt-in (this ticker present in interval_ba_tickers). The
        # per-ticker list lets the operator silence one ticker without
        # touching code if its signal degrades — the handler still boots
        # (registered in channel_registry) but writes nothing to the DB.
        master_on = bool(settings.interval_ba_enabled)
        ticker_on = self._TICKER in settings.interval_ba_tickers
        self._enabled = master_on and ticker_on
        self._ratio_threshold = Decimal(
            str(settings.interval_ba_ratio_threshold),
        )
        self._premium_floor = Decimal(settings.interval_ba_premium_floor)
        self._bucket_sec = int(settings.interval_ba_window_sec)
        self._multi_leg_share_max = Decimal(
            str(settings.interval_ba_multi_leg_share_max),
        )

    # ------------------------------------------------------------------
    # Transform — runs the inherited raw-tick build, then side-effects
    # the rolling state and may queue an alert.
    # ------------------------------------------------------------------
    def _transform(self, payload: dict) -> tuple | None:
        row = super()._transform(payload)
        if row is None:
            return row
        # Side-effect bugs MUST NOT poison the raw-tick write path: an
        # exception that left this method would be caught by
        # Handler._add_row, which reports it to Sentry and drops the frame,
        # so the raw tick built above would never reach the batch. Capture
        # and swallow here instead — alerts are non-critical, raw ticks are.
        # A tick shape ``_observe`` cannot take fails on every tick, so the
        # report is throttled per handler: at most 10 events a minute.
        try:
            self._observe(payload, row)
        except Exception as exc:
            throttled_capture.exception(
                exc,
                site="interval_ba",
                handler=self.name,
                tags={
                    "component": "handler",
                    "channel": self.name,
                    "stage": "interval_ba_observe",
                },
                context=lambda: {"option_chain": row[_C["option_chain"]]},
            )
        return row

    def _observe(self, payload: dict, row: tuple) -> None:
        """Update rolling state for one tick; queue alert if it fires."""
        watching_since = self._watching_since
        if watching_since is None:
            watching_since = self._begin_watching()
        chain: str = row[_C["option_chain"]]
        # Guard on the OCC ROOT (authoritative contract identity), NOT the
        # underlying-symbol-derived ``ticker`` column. Production stores
        # ``SPXW`` for SPXW option payloads (``underlying_symbol`` is "SPXW";
        # measured 2026-12-14, Phase 0e of the retire-ws-crons plan), so the
        # ticker column would match today. An earlier version of this comment
        # said UW sends the cash index ("SPX") there. The root guard holds
        # whichever spelling UW sends, and a ticker-based guard would, if UW
        # ever sent "SPX", reject every SPXW tick and SILENTLY disable the
        # entire SPXW alert path (raw ticks still write, /metrics stays
        # green, _observe swallows exceptions, and interval_ba_enabled
        # defaults False — so the silence is invisible). The OCC root parsed
        # from option_chain ("SPXW260512C..." → "SPXW") is the value that
        # actually matches this subclass's _TICKER. (A row only exists when
        # OptionTradesHandler._transform parsed the OCC, so chain[:-15] is
        # guaranteed to be the root.) Still defends against a future
        # routing change landing the wrong universe's ticks here.
        if _occ_root(chain) != self._TICKER:
            return
        # Stamp alerts / confluence / push notifications with the contract
        # root so the confluence registry keys and the notification title
        # agree with _TICKER regardless of what underlying_symbol carried.
        ticker = self._TICKER

        executed_at: datetime = row[_C["executed_at"]]
        expiry: date = row[_C["expiry"]]
        if expiry != _ct_date_from_utc(executed_at):
            # 0DTE filter: only fire on contracts expiring today (CT).
            return

        bucket_start_epoch = self._bucket_epoch(executed_at)
        dedupe_key = (chain, bucket_start_epoch)
        if dedupe_key in self._fired:
            return

        # A bucket that began before this handler did is not judged: a restart
        # leaves ``_ticks`` empty, so the bucket in progress holds only what came
        # after the start. Not counted, and no bucket is built for the tick.
        if bucket_start_epoch < watching_since.timestamp():
            return

        # A late tick for a bucket no longer held is stored as a raw row but not
        # judged. Building the bucket again would give it that one tick, and an
        # ask print could then fire at 100% in a bucket whose whole ratio was 37.5%.
        # "No longer held" covers a bucket that was pruned and one the chain never
        # held (its earlier ticks, if any, were never seen). A bucket still held
        # below the cutoff (a sparse chain whose prune never ran) keeps its earlier
        # ticks and is judged below, as before.
        held = self._ticks.get(chain)
        if held and bucket_start_epoch not in held:
            newest_held = max(held)
            if bucket_start_epoch < newest_held - (self._BUCKETS_TO_KEEP - 1) * self._bucket_sec:
                self.late_ticks_skipped += 1
                rate_limited_log.warning(
                    scope="interval_ba",
                    kind="late_tick_skipped",
                    message="interval_ba late tick skipped: its bucket is no longer held",
                    # One window per ticker: the three handlers share this logger.
                    key=self.name,
                    extra={
                        "channel": self.name,
                        "option_chain": chain,
                        "bucket_start_epoch": bucket_start_epoch,
                        "newest_bucket_epoch": newest_held,
                    },
                )
                return

        # Bucket the tick by its own bucket epoch, NOT by the contract's
        # "current" bucket. An out-of-order tick from a previous bucket
        # lands in its own bucket without disturbing the active one —
        # the alert evaluation below only looks at THIS tick's bucket
        # so the stale data has no effect on a fresh bucket's ratio.
        chain_buckets = self._ticks.setdefault(chain, {})
        bucket = chain_buckets.setdefault(bucket_start_epoch, deque())

        # Build the tick. SPY/SPXW/QQQ all use the standard 100x options
        # multiplier: premium = price * size * 100. UW also publishes a
        # `premium` field but it's a string and not always present on the
        # WS payload — computing it locally from the typed row keeps us
        # source of truth and avoids string→Decimal parsing twice per tick.
        price: Decimal = row[_C["price"]]
        size: int = row[_C["size"]]
        # UW sends the sweep and floor markers in ``report_flags`` (a list
        # that can hold two values), not in ``tags``, which carry the side
        # and direction only.
        report_flags = payload.get("report_flags") if isinstance(payload, dict) else None
        trade_code = payload.get("trade_code") if isinstance(payload, dict) else None
        tick = _Tick(
            executed_at=executed_at,
            premium=price * Decimal(size) * _MULTIPLIER,
            size=size,
            side=row[_C["side"]],
            is_sweep=_has_flag(report_flags, "intermarket_sweep"),
            is_floor=_has_flag(report_flags, "futures_floor"),
            is_multi_leg=_is_multi_leg_code(trade_code),
        )
        bucket.append(tick)

        # Prune stale buckets for this contract (bounded memory). Done
        # AFTER the append so a late-arriving tick whose bucket survives
        # the cutoff is preserved; ticks older than _BUCKETS_TO_KEEP
        # windows behind the newest seen are dropped. The (N-1) offset
        # keeps exactly _BUCKETS_TO_KEEP buckets: with N=3 we retain
        # newest, newest-w, newest-2w and evict newest-3w and older.
        if len(chain_buckets) > self._BUCKETS_TO_KEEP:
            newest = max(chain_buckets)
            cutoff = newest - (self._BUCKETS_TO_KEEP - 1) * self._bucket_sec
            for stale_epoch in [e for e in chain_buckets if e < cutoff]:
                del chain_buckets[stale_epoch]

        # Evict whole-chain entries that have gone quiet (e.g. yesterday's
        # 0DTE contracts, which never re-enter this code path because the
        # 0DTE filter rejects them earlier). The per-chain prune above
        # bounds memory WITHIN a chain but never removes the chain key
        # itself — across days that is slow unbounded growth. Amortised so
        # the steady-state hot path pays nothing.
        self._prune_ticks_if_needed(bucket_start_epoch)

        # Re-evaluate aggregates over THIS tick's bucket only.
        ask_premium, total_premium, multi_leg_premium, top_tick = _aggregate(
            bucket,
        )
        if total_premium <= 0 or total_premium < self._premium_floor:
            return
        ratio = ask_premium / total_premium
        if ratio < self._ratio_threshold:
            return
        # Multi-leg gate: spread-leg-dominated buckets carry no
        # directional thesis (see _MULTI_LEG_CODES + silent-boom's
        # SILENT_BOOM_SPEC_V1.multiLegShareMax). The 2026-05-13 SPXW
        # 6850 false fire was a single $1.14M ``mlet`` print → 100%
        # ask, 100% multi-leg; this gate rejects that case.
        if multi_leg_premium / total_premium >= self._multi_leg_share_max:
            log.info(
                "interval_ba alert suppressed by multi-leg gate",
                extra={
                    "channel": self.name,
                    "option_chain": chain,
                    "bucket_start_epoch": bucket_start_epoch,
                    "ratio_pct": str((ratio * Decimal(100)).quantize(_TWO_PLACES)),
                    "total_premium": str(total_premium),
                    "multi_leg_premium": str(multi_leg_premium),
                    "multi_leg_share": str(
                        (multi_leg_premium / total_premium).quantize(
                            Decimal("0.0001"),
                        ),
                    ),
                    "trade_count": len(bucket),
                },
            )
            return

        # Threshold crossed: queue the alert and dedupe.
        self._fired.add(dedupe_key)
        self._prune_fired_if_needed(bucket_start_epoch)
        bucket_start = datetime.fromtimestamp(bucket_start_epoch, tz=UTC)
        bucket_end = bucket_start + timedelta(seconds=self._bucket_sec)
        option_type = row[_C["option_type"]]
        # Cross-symbol confluence: look back ``_CONFLUENCE_WINDOW_SEC``
        # for same-direction fires on OTHER tickers, then record this
        # fire so the LATER-firing handlers can find us in their
        # lookbacks. Lookup-then-record is the documented order: the
        # current alert never appears in its own confluence list.
        fired_at = datetime.now(tz=UTC)
        confluence = lookup_confluence(
            ticker=ticker,
            option_type=option_type,
            fired_at=fired_at,
            window_sec=_CONFLUENCE_WINDOW_SEC,
        )
        record(ticker=ticker, option_type=option_type, fired_at=fired_at)
        alert_row = _build_alert_row(
            chain=chain,
            ticker=ticker,
            option_type=option_type,
            strike=row[_C["strike"]],
            expiry=expiry,
            bucket_start=bucket_start,
            bucket_end=bucket_end,
            fired_at=fired_at,
            ratio=ratio,
            ask_premium=ask_premium,
            total_premium=total_premium,
            trade_count=len(bucket),
            top_tick=top_tick,
            underlying_price=row[_C["underlying_price"]],
            confluence_tickers=confluence,
        )
        # After the confluence record above: a fire stays recorded for the other
        # tickers whatever this row's check says, and its bucket is already in
        # ``_fired``, so a rejected alert does not fire again.
        checked_row = self._bounded_alert_row(alert_row)
        if checked_row is None:
            return
        alert_row = checked_row
        self._pending_alerts.append(alert_row)
        log.info(
            "interval_ba alert queued"
            if self._enabled
            else "interval_ba alert would have fired (disabled)",
            extra={
                "channel": self.name,
                "option_chain": chain,
                "bucket_start": bucket_start.isoformat(),
                "ratio_pct": str(alert_row[_ALERT_COLUMNS.index("ratio_pct")]),
                "total_premium": str(total_premium),
                "trade_count": len(bucket),
                "enabled": self._enabled,
            },
        )

    def _begin_watching(self) -> datetime:
        """Fix the time this handler began watching, at its first tick, and log it.

        The time its channel's join was last acked (``ChannelMetrics.subscribed_at``,
        set by the router), else the wall clock now. Not the import time or the
        handler's construction: boot waits out a Neon outage and the lease before any
        socket opens, so a bucket that began after either would still be judged on a
        few seconds of ticks. Not the first tick either, when an ack is on record:
        SPY and QQQ options print nothing from 15:15 CT until their pre-market session
        opens at 06:30 CT (UW flags those trades ``extended_hours``; the session ends at
        08:25 CT), so after an evening deploy their first tick is the session's first
        print, and the bucket it falls in would never be judged.

        Read with ``.get``: ``state.channel`` would make an entry, and /metrics lists
        every entry. ``main`` pre-registers each channel at boot with no ack time; it
        falls back like a missing entry.
        """
        entry = state.channels.get(self.name)
        acked_at = entry.subscribed_at if entry is not None else None
        watching_since = acked_at if acked_at is not None else _now()
        self._watching_since = watching_since
        log.info(
            "interval_ba judging starts",
            extra={
                "channel": self.name,
                "watching_since": watching_since.isoformat(),
                "source": "ack" if acked_at is not None else "first_tick",
            },
        )
        return watching_since

    def _bounded_alert_row(self, row: tuple) -> tuple | None:
        """``row`` as it may be queued, or None when it must not be.

        A row inside every column's range comes back as it is. A bad value in a
        nullable context column (``_ALERT_NULLABLE_BOUND_COLUMNS``) is written as
        NULL and the alert is kept; a bad value in any NOT NULL column means the
        alert is not queued (today that row would fail the INSERT on every flush,
        so it is never written or pushed either). Either way one report names every
        bad column. A bad value is a data problem, not an exception.

        The report is a Sentry warning when the handler is enabled. A disabled
        handler's alerts are never written (``_flush`` drops them), so Sentry would
        only hear about a row that was never going to land: it gets a log line with
        the same fields instead. ``capture_message`` writes its own log line, so the
        enabled path adds none.
        """
        bad = _out_of_range_columns(row)
        if not bad:
            return row
        kept = bad.keys() <= _ALERT_NULLABLE_BOUND_COLUMNS
        message = (
            "uw-stream interval_ba alert kept with out-of-range columns set to NULL"
            if kept
            else "uw-stream interval_ba alert not queued: a required column is out of range"
        )
        report = {
            "option_chain": row[_ALERT_COLUMNS.index("option_chain")],
            "columns": {name: str(value)[:100] for name, value in bad.items()},
            "outcome": "kept with those columns NULL" if kept else "not queued",
        }
        if self._enabled:
            capture_message(
                message,
                level="warning",
                tags={"component": "handler", "channel": self.name, "stage": "alert_bounds"},
                context=report,
            )
        else:
            log.warning(message, extra={"channel": self.name, **report})
        if not kept:
            return None
        return tuple(
            None if name in bad else value for name, value in zip(_ALERT_COLUMNS, row, strict=True)
        )

    def _prune_fired_if_needed(self, latest_bucket_epoch: int) -> None:
        """Drop dedupe entries older than ~1 day if the set has grown.

        Pruning is amortised — only runs when the set exceeds the soft
        cap, so the steady-state hot path is a single membership check.
        """
        if len(self._fired) <= self._FIRED_PRUNE_THRESHOLD:
            return
        cutoff = latest_bucket_epoch - 24 * 3600
        self._fired = {(c, b) for (c, b) in self._fired if b >= cutoff}

    def _chain_count(self) -> int:
        """Contracts held in ``_ticks``: what ``_prune_ticks_if_needed`` bounds."""
        return len(self._ticks)

    def _tick_count(self) -> int:
        """Ticks held in ``_ticks`` across every chain and bucket.

        Called once a minute, never per tick. The walk visits the (chain, bucket)
        pairs, not the ticks: ``len(deque)`` is O(1). Those pairs are bounded: the
        chain count stays near a day's distinct 0DTE contracts (a sweep drops quiet
        ones past ``_CHAINS_PRUNE_THRESHOLD``) and each chain keeps at most
        ``_BUCKETS_TO_KEEP`` buckets, so a call reads on the order of 15,000
        lengths at the soft cap and a few thousand in a normal session. The tick
        total itself has no bound, which is what this number is for.
        """
        return sum(len(bucket) for buckets in self._ticks.values() for bucket in buckets.values())

    def _prune_ticks_if_needed(self, latest_bucket_epoch: int) -> None:
        """Drop per-chain tick state for contracts that have gone quiet.

        ``self._ticks`` is keyed by OCC chain. The per-chain bucket prune
        in ``_observe`` bounds memory inside a chain but never removes the
        chain key, so a stale-date contract (rejected by the 0DTE filter
        before it can re-enter the bucket code) would live until the next
        deploy. Amortised like ``_prune_fired_if_needed``: only sweeps
        when the chain count exceeds the soft cap. A chain is dead when
        its newest bucket is older than the retention window relative to
        the latest bucket we've observed (or it holds no buckets at all).
        """
        if len(self._ticks) <= self._CHAINS_PRUNE_THRESHOLD:
            return
        cutoff = latest_bucket_epoch - self._BUCKETS_TO_KEEP * self._bucket_sec
        dead = [
            chain for chain, buckets in self._ticks.items() if not buckets or max(buckets) < cutoff
        ]
        for chain in dead:
            del self._ticks[chain]

    # ------------------------------------------------------------------
    # Flush — write raw ticks via super(), then any pending alert rows.
    # ------------------------------------------------------------------
    async def _flush(self, rows: list[tuple]) -> int:
        """Write the raw ticks, then the alerts staged since the last flush.

        The raw-tick write goes up as it always did: an ordinary exception puts the
        alerts back and is re-raised (an ``InterfaceError`` raised as a cancel unwinds
        is one), and ``_safe_flush`` splits a row-data error in the ticks like any other
        handler's (``isolate_bad_rows``). A bare ``CancelledError`` there does not put
        them back: that cancel is the drain deadline and the process is ending. The
        alert write is different (spec D6, ``_flush_alerts``): a failure of it never
        makes this raise, because the ticks have committed by then, and ``_safe_flush``
        would count them lost. It returns the raw-tick count whatever happens to the
        alerts.
        """
        # Detach the alert buffer up front so a concurrent _observe (which
        # appends to self._pending_alerts) can keep staging fresh fires
        # while this flush is in flight. On the SUCCESS path the buffer
        # stays empty (minus whatever _observe added mid-flush); on the
        # FAILURE path the alerts not written are put back (_requeue_alerts).
        pending = self._pending_alerts
        self._pending_alerts = []
        try:
            # The inherited raw-tick flush can raise on Neon retry
            # exhaustion. If it does we MUST NOT drop the alert rows:
            # self._fired already suppresses re-firing for these buckets,
            # so a dropped batch is gone for good. Re-queue in the except.
            inserted = await super()._flush(rows)
            # After the raw ticks, so a database that is down spends one retry
            # budget on this flush, not two; before the alert insert, so the
            # record is there whatever the alert write does. It swallows its own
            # failures but not a cancel. One that surfaces as an ordinary exception
            # (asyncpg's InterfaceError) lands in the except below and the alert rows
            # go back in the buffer; a bare CancelledError does not (the except takes
            # Exception only): that cancel is the drain deadline, the process is ending.
            await _record_live_settings_once()
        except Exception:
            self._requeue_alerts(pending)
            raise
        if pending and self._enabled:
            await self._flush_alerts(pending)
        return inserted

    async def _flush_alerts(self, pending: list[tuple]) -> None:
        """Write and push ``pending`` alerts. A failed write is settled here, never raised.

        The first insert is one plain call. What follows depends on its error:

        - none: done;
        - a row-data error (``db.is_row_data_error``): ``_isolate_bad_rows`` splits the
          list, writing and pushing each subset that commits, so a row is pushed once,
          after its own subset commits, and a single alert that still fails is dropped
          (a one-alert list at once);
        - anything else, an outage: the split does not start.

        The alerts a split dropped, and those a stop left unwritten, are reported once
        (``_settle_failed_alerts``). The split never reads or starts the handler's
        raw-tick cooldown (``_split_cooldown_active``): that is about the load of the
        tick writes, one bad alert must not turn their splitting off, and an alert split
        during a tick cooldown must still run or the bad alert would wedge again.

        A cancel, or any exception raised while this task is being cancelled, puts back
        the alerts not yet written and goes on up. This differs from the raw-tick path,
        which puts alerts back for an ordinary exception only: there a bare
        ``CancelledError`` is the drain deadline and the process is ending, so nothing
        is put back. Here the catch is ``BaseException``, so the unwritten alerts go
        back however the cancel surfaces. The ones a committed subset covers were
        pushed and are not put back.
        """
        written: set[int] = set()  # id() of each alert whose subset committed and was pushed
        try:
            failure = await self._write_alerts_or_split(pending, written)
        except BaseException:
            self._requeue_alerts([row for row in pending if id(row) not in written])
            raise
        if failure is not None:
            self._settle_failed_alerts(pending, *failure)

    async def _write_alerts_or_split(
        self, pending: list[tuple], written: set[int]
    ) -> tuple[Exception, SplitOutcome | None] | None:
        """Insert ``pending``; split it when the insert fails on row data.

        None when the first insert committed. Else the first insert's error and the
        split's outcome, which is None when that error was not row data. ``written``
        takes the ``id()`` of every alert whose subset the split committed. The plain
        insert has no entry: a real cancel cannot arrive after it, because the push loop
        awaits nothing. One that did would put the whole list back, and the retry's
        insert is a no-op through ON CONFLICT.
        """

        async def write(subset: list[tuple]) -> int:
            inserted = await self._write_alerts(subset)
            written.update(id(row) for row in subset)
            return inserted

        try:
            await self._write_alerts(pending)
        except Exception as exc:
            if (task := asyncio.current_task()) is not None and task.cancelling():
                raise
            first_error = exc
        else:
            return None
        # The split runs outside the except block: an exception raised inside it would
        # carry the first error as its ``__context__``, which Sentry sends with the
        # event (``Handler._safe_flush`` does the same).
        if not db.is_row_data_error(first_error):
            return first_error, None
        return first_error, await self._isolate_bad_rows(pending, write)

    async def _write_alerts(self, rows: list[tuple]) -> int:
        """Insert ``rows`` into ``interval_ba_alerts``, then push each one that qualifies.

        The one write the plain insert and the split's sub-calls share. The push runs
        only after the insert commits, so a row is never pushed for a failed insert.

        Nothing after the commit may make the write look failed: a raise here would put
        the committed alerts back (or have the split read it as a bad row) and the next
        flush would push them again. So a row whose push raises is recorded and the loop
        goes on, and one ``capture_exception`` (``stage=alert_notify``) names the first
        failure and how many rows failed. A cancel, or an exception raised while this
        task is being cancelled, is not recorded: it goes up.
        """
        # _ALERT_CONFLICT_COLS makes a retry idempotent (ON CONFLICT DO NOTHING),
        # so a partial success followed by a retry won't double-insert.
        inserted = await db.bulk_insert_ignore_conflict(
            table=_ALERT_TABLE,
            columns=_ALERT_COLUMNS,
            rows=rows,
            conflict_cols=_ALERT_CONFLICT_COLS,
        )
        # Fire-and-forget Web Push notification for each row written.
        # See docs/superpowers/specs/interval-ba-push-v2-2026-05-12.md.
        # schedule_notify no-ops silently when VERCEL_NOTIFY_URL or
        # INTERNAL_NOTIFY_SECRET are unset, so this is safe to call
        # regardless of v2 activation state. It also holds a strong
        # ref to the task so the GC doesn't reap it mid-flight.
        #
        # Phase 4 confluence-only gate: when settings.interval_ba_
        # push_confluence_only is True (default), build_payload
        # returns None for solo fires — those rows still land in
        # the DB and the in-app feed, but don't ping the phone.
        confluence_only = bool(settings.interval_ba_push_confluence_only)
        failed: list[tuple[Exception, tuple]] = []
        for row in rows:
            try:
                payload = build_payload(
                    row,
                    _ALERT_COLUMNS,
                    confluence_only=confluence_only,
                )
                if payload is not None:
                    schedule_notify(payload)
            except Exception as exc:
                if (task := asyncio.current_task()) is not None and task.cancelling():
                    raise
                failed.append((exc, row))
        if failed:
            first_error, first_row = failed[0]
            capture_exception(
                first_error,
                tags={"component": "handler", "channel": self.name, "stage": "alert_notify"},
                context={
                    "alerts": len(rows),
                    "failed": len(failed),
                    "sample": str(first_row)[:500],
                },
            )
        return inserted

    def _settle_failed_alerts(
        self,
        pending: list[tuple],
        first_error: Exception,
        outcome: SplitOutcome | None,
    ) -> None:
        """Put back the alerts a failed write did not reach, and report what it lost (D6).

        With no split (``outcome`` None: the first insert hit an outage) every alert is
        unwritten. After a split, the dropped ones are lost, and the ``unresolved`` ones,
        which a stop (an outage, the budget, the time limit, shutdown) left unwritten, go
        back at the front of ``_pending_alerts``, in arrival order. Written ones are done.

        One ``capture_exception`` (``stage=alert_flush``) and one error log line say what
        happened, when anything was dropped or put back: counts, and ``split_calls`` and
        ``stop_reason`` when a split ran. ``requeued`` counts the alerts handed back that the
        ``_PENDING_ALERTS_MAX`` cap kept, and ``trimmed`` what the cap took off the queue
        (the handed-back ones first, then the oldest staged since, so it can exceed the
        alerts handed back). The error is, in order, the one that stopped the
        split, the first dropped alert's, then the first plain insert's (a one-alert list
        is dropped with no error of its own, and a time or shutdown stop can come before
        any sub-call failed). The sample is the first dropped alert, else the first put
        back. A split that wrote every alert only logs that it did.
        """
        if outcome is None:
            error, dropped, unwritten = first_error, [], pending
        else:
            dropped, unwritten = outcome.dropped, outcome.unresolved
            error = outcome.stop_error or outcome.first_dropped_error or first_error
            if not dropped and not unwritten:
                log.info(
                    "alert flush split recovered",
                    extra={
                        "channel": self.name,
                        "alerts": len(pending),
                        "split_calls": outcome.calls,
                    },
                )
                return
        trimmed = self._requeue_alerts(unwritten)
        context: dict[str, int | str] = {
            "alerts": len(pending),
            "dropped": len(dropped),
            # What the cap left of them: it takes the oldest, and these are the oldest.
            "requeued": max(0, len(unwritten) - trimmed),
            "trimmed": trimmed,
        }
        if outcome is not None:
            context["split_calls"] = outcome.calls
            context["stop_reason"] = outcome.stop_reason
        context["sample"] = str((dropped or unwritten)[0])[:500]
        capture_exception(
            error,
            tags={"component": "handler", "channel": self.name, "stage": "alert_flush"},
            context=context,
        )
        log.error(
            "alert flush failed",
            extra={"channel": self.name, **context, "err": str(error)},
        )

    def _requeue_alerts(self, unwritten: list[tuple]) -> int:
        """Put ``unwritten`` back at the front of ``_pending_alerts`` for the next flush.

        A transient DB outage must NOT permanently drop alerts. They go AHEAD of anything
        _observe staged while we were awaiting, so the next flush retries them. Do NOT
        touch self._fired — the dedupe set must keep mapping these buckets so re-firing
        stays suppressed; it is the ON CONFLICT key, not _fired, that makes the retry
        idempotent. Bound the buffer so a multi-hour outage can't grow it without limit:
        keep the newest _PENDING_ALERTS_MAX rows (older re-queued alerts are the most
        likely already stale past their signal window).

        Returns how many the cap trimmed: those come off the front, so they are the
        ``unwritten`` ones first, and past them the oldest staged since. A caller that
        reports the alerts it put back (``_settle_failed_alerts``) says how many that
        left it, and how many were lost to the cap.
        """
        requeued = unwritten + self._pending_alerts
        trimmed = max(0, len(requeued) - self._PENDING_ALERTS_MAX)
        self._pending_alerts = requeued[trimmed:]
        return trimmed

    # ------------------------------------------------------------------
    # Internals exposed for tests.
    # ------------------------------------------------------------------
    def _bucket_epoch(self, ts: datetime) -> int:
        """Floor ``ts`` to the bucket boundary (epoch seconds).

        Bucket alignment is wall-clock to UTC seconds; since
        ``_bucket_sec`` divides evenly into the hour (e.g. 300s = 5min,
        600s = 10min) the floor is identical to a CT wall-clock floor
        for the periods we care about. If a future config sets a
        non-aligned window, alerts may straddle UW Periscope's UI
        buckets — that's acceptable for the alert's purpose.
        """
        epoch = int(ts.timestamp())
        return (epoch // self._bucket_sec) * self._bucket_sec


# ----------------------------------------------------------------------
# Pure helpers (no handler state) — kept module-level so tests can call
# them directly without instantiating the handler.
# ----------------------------------------------------------------------


def _aggregate(
    ticks: Iterable[_Tick],
) -> tuple[Decimal, Decimal, Decimal, _Tick | None]:
    """Sum ask / total / multi-leg premium and find the largest ask print.

    Returns ``(ask_premium, total_premium, multi_leg_premium,
    top_ask_tick_or_None)``. Single pass over the iterable so the hot
    path stays O(n).
    """
    ask_premium = Decimal(0)
    total_premium = Decimal(0)
    multi_leg_premium = Decimal(0)
    top_tick: _Tick | None = None
    top_premium = Decimal(0)
    for t in ticks:
        total_premium += t.premium
        if t.is_multi_leg:
            multi_leg_premium += t.premium
        if t.side == "ask":
            ask_premium += t.premium
            if t.premium > top_premium:
                top_premium = t.premium
                top_tick = t
    return ask_premium, total_premium, multi_leg_premium, top_tick


def _is_multi_leg_code(code: Any) -> bool:
    """True iff ``code`` is one of the OPRA multi-leg sale conditions."""
    return isinstance(code, str) and code.lower() in _MULTI_LEG_CODES


def _occ_root(symbol: str) -> str:
    """Extract the OCC root (listing symbol) from a chain string.

    The trailing 15 chars are fixed-width (6 date + 1 type + 8 strike),
    so the root is everything before them — see ``utils.occ_parser``.
    Symbols reaching here already parsed cleanly in
    ``OptionTradesHandler._transform`` (the row would be None otherwise),
    so the slice is safe. This is the authoritative contract identity:
    "SPXW260512C07360000" → "SPXW" whatever the payload's
    ``underlying_symbol`` says. Production stores "SPXW" there (Phase 0e,
    2026-12-14); a payload that said "SPX" would give the same root.
    """
    return symbol[:-15]


def _build_alert_row(
    *,
    chain: str,
    ticker: str,
    option_type: str,
    strike: Decimal,
    expiry: date,
    bucket_start: datetime,
    bucket_end: datetime,
    fired_at: datetime,
    ratio: Decimal,
    ask_premium: Decimal,
    total_premium: Decimal,
    trade_count: int,
    top_tick: _Tick | None,
    underlying_price: Decimal | None,
    confluence_tickers: list[str],
) -> tuple:
    """Assemble an alert tuple in ``_ALERT_COLUMNS`` order.

    ``fired_at`` is passed in (not computed here) so the caller can use
    the SAME instant for both the alert row and the RecentFires
    registry record — keeps the two views consistent down to the
    microsecond.
    """
    top_premium = top_tick.premium.quantize(_TWO_PLACES) if top_tick is not None else None
    return (
        chain,
        ticker,
        option_type,
        strike,
        expiry,
        bucket_start,
        bucket_end,
        fired_at,
        (ratio * Decimal(100)).quantize(_TWO_PLACES),
        ask_premium.quantize(_TWO_PLACES),
        total_premium.quantize(_TWO_PLACES),
        trade_count,
        top_premium,
        top_tick.size if top_tick is not None else None,
        top_tick.executed_at if top_tick is not None else None,
        top_tick.is_sweep if top_tick is not None else None,
        top_tick.is_floor if top_tick is not None else None,
        underlying_price,
        confluence_tickers,
    )


def _out_of_range_columns(row: tuple) -> dict[str, Any]:
    """The columns of an alert row ``interval_ba_alerts`` would reject, with their values.

    In ``_ALERT_COLUMNS`` order. ``None`` is skipped: in a nullable column it is
    valid, and the builder never gives one to a NOT NULL column. Checks only what
    Postgres, or asyncpg's encoder on the way to it, would reject, and a NaN, which the
    service does not write (``utils.numbers``); nothing else about a value is judged
    here. No NaN reaches this today: the ticks an alert is built from come through
    ``OptionTradesHandler._transform``, which gives no column a NaN. The check keeps the
    alert row's own columns honest if a builder ever produces one.
    """
    bad: dict[str, Any] = {}
    for name, value in zip(_ALERT_COLUMNS, row, strict=True):
        if value is None:
            continue
        bound = _ALERT_NUMERIC_BOUNDS.get(name)
        if bound is not None:
            fits = numbers.fits_numeric(value, *bound)
        elif name in _ALERT_INT32_COLUMNS:
            fits = numbers.fits_int(value, bits=32)
        else:
            continue
        if not fits:
            bad[name] = value
    return bad


def _ct_date_from_utc(ts: datetime) -> date:
    """Map a UTC timestamp to the Chicago calendar date.

    SPX/SPXW expire by CT calendar date so 0DTE detection must use the
    Chicago zone, not UTC. ``ZoneInfo`` handles DST transitions.
    """
    return ts.astimezone(_CT).date()


def _has_flag(flags: Any, name: str) -> bool:
    """True iff ``flags`` is a list that contains ``name``.

    Membership, never equality: ``report_flags`` can hold two values (for
    example ``["intermarket_sweep", "futures_floor"]``). A bare string is
    not a list, so it never matches by substring.
    """
    return isinstance(flags, list) and name in flags


def _live_settings_row(settings: Settings) -> tuple:
    """The ``interval_ba_live_settings`` row for this process, in ``_LIVE_SETTINGS_COLUMNS`` order.

    ``tickers`` is the list live really ran for: on in ``interval_ba_tickers``,
    AND a ticker with an Interval B/A handler class (``_HANDLED_TICKERS``: a name
    outside it, such as ``AAPL`` in ``INTERVAL_BA_TICKERS_CSV``, has no handler
    however it is spelled), AND with its ``option_trades:<T>`` channel in the
    subscribed set (``settings.channels``, which ``main`` hands to
    ``_build_handlers``): a handler exists only for a subscribed channel, so a
    ticker whose channel is not subscribed is off whatever the list says.
    ``enabled`` is the master switch alone.
    Numerics are Decimal (from ``str`` for the floats) so NUMERIC columns get
    exact values, as the handler's own thresholds do.
    """
    subscribed = set(settings.channels)
    return (
        _PROCESS_STARTED_AT,
        bool(settings.interval_ba_enabled),
        sorted(
            t
            for t in settings.interval_ba_tickers & _HANDLED_TICKERS
            if f"option_trades:{t}" in subscribed
        ),
        Decimal(str(settings.interval_ba_ratio_threshold)),
        Decimal(settings.interval_ba_premium_floor),
        int(settings.interval_ba_window_sec),
        Decimal(str(settings.interval_ba_multi_leg_share_max)),
        sorted(_MULTI_LEG_CODES),
        _CONFLUENCE_WINDOW_SEC,
    )


async def _record_live_settings_once() -> None:
    """Write this process's settings row until one write succeeds.

    Called from every Interval B/A handler's ``_flush``. A failure is reported to
    Sentry once per process and retried quietly on later flushes; it is swallowed
    because the settings record must never stop the raw-tick or alert writes. While
    it keeps failing the nightly job covers the day with the previous process's row,
    which may hold other settings; the one Sentry event is what flags that gap.

    A cancel is not a failure and is never swallowed, whether it arrives as
    ``CancelledError`` (a ``BaseException``, which ``except Exception`` lets
    through) or as an ordinary exception: when a cancelled query unwinds, asyncpg
    raises ``InterfaceError`` because the ROLLBACK cannot run on the dead
    connection, the case ``db._with_db_retry`` and ``Handler._safe_flush`` guard
    with ``task.cancelling()``. Swallowed here, the drain-deadline cancel would be
    eaten, the one Sentry report spent on it, and the flush would go on writing
    after the drain reported its rows lost.
    """
    global _settings_recorded, _settings_failure_reported
    if _settings_recorded:
        return
    try:
        await db.bulk_insert_ignore_conflict(
            table=_LIVE_SETTINGS_TABLE,
            columns=_LIVE_SETTINGS_COLUMNS,
            rows=[_live_settings_row(settings)],
            conflict_cols=_LIVE_SETTINGS_CONFLICT_COLS,
        )
    except Exception as exc:
        if (task := asyncio.current_task()) is not None and task.cancelling():
            raise
        if not _settings_failure_reported:
            _settings_failure_reported = True
            capture_exception(
                exc,
                tags={"component": "handler", "stage": "interval_ba_live_settings"},
            )
        return
    _settings_recorded = True


# ----------------------------------------------------------------------
# Per-ticker subclasses — one class per option_trades:<TICKER> channel.
# Each binds the ticker via _TICKER. channel_registry maps the channel
# string to the subclass; main._build_handlers' one-instance-per-class
# invariant then gives each ticker its own queue + drain task.
# ----------------------------------------------------------------------


class SPYIntervalBAHandler(IntervalBAHandler):
    """option_trades:SPY → SPY raw ticks + interval B/A alerts."""

    _TICKER = "SPY"


class SPXWIntervalBAHandler(IntervalBAHandler):
    """option_trades:SPXW → SPXW raw ticks + interval B/A alerts.

    The original SPXW-only implementation lives here as a thin subclass
    of :class:`IntervalBAHandler`. All tests / channel_registry imports
    still reference this name unchanged.
    """

    _TICKER = "SPXW"


class QQQIntervalBAHandler(IntervalBAHandler):
    """option_trades:QQQ → QQQ raw ticks + interval B/A alerts."""

    _TICKER = "QQQ"


# The tickers that have a handler class, read off the classes so a new subclass is
# one more entry here and not a second ticker list to keep in step.
_HANDLED_TICKERS: frozenset[str] = frozenset(
    cls._TICKER for cls in (SPYIntervalBAHandler, SPXWIntervalBAHandler, QQQIntervalBAHandler)
)
