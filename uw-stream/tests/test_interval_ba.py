"""Unit tests for SPXWIntervalBAHandler.

These tests exercise the rolling-bucket state and alert-emission logic
without booting the websocket or asyncpg pool. DB writes are mocked at
the ``db`` module boundary so we only verify the handler's behaviour at
its inputs (raw WS payloads) and outputs (queued alert tuples + flush
side-effects).
"""

from __future__ import annotations

import asyncio
import copy
import json
import re
import time
from collections import deque
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4
from zoneinfo import ZoneInfo

import asyncpg
import pytest

import handlers.base as base_mod
import memory_stats
import sentry_setup
from config import settings
from conftest import INT32_MAX, INT32_MIN
from handlers import interval_ba as interval_ba_mod
from handlers.interval_ba import (
    _ALERT_COLUMNS,
    _MULTI_LEG_CODES,
    IntervalBAHandler,
    QQQIntervalBAHandler,
    SPXWIntervalBAHandler,
    SPYIntervalBAHandler,
    _ct_date_from_utc,
    _has_flag,
    _occ_root,
)
from handlers.option_trades import OptionTradesHandler
from logger_setup import RateLimitedLogger
from sentry_setup import CAPTURE_THROTTLE_S
from state import state
from utils import timestamps
from utils.timestamps import MAX_FUTURE_SKEW_MS

_FIXTURE_PATH = Path(__file__).parent / "fixtures" / "interval_ba_sample.json"


# Registry is module-level, so fires from one test leak into the next.
# Reset before every test to keep cross-test confluence detection from
# tagging an alert with a partner that came from an earlier case.
@pytest.fixture(autouse=True)
def _reset_recent_fires():
    from handlers import recent_fires

    recent_fires._reset_for_tests()
    yield
    recent_fires._reset_for_tests()


# Bucket containing 17:06 UTC (2026-05-12 12:05-12:10 CT). All "same
# bucket" timestamps below derive from this anchor so the alignment is
# obvious in failure messages.
_BUCKET_ANCHOR_MS = 1778605500_000  # 2026-05-12T17:05:00Z
_BUCKET_SECONDS = 300

# Index into the alert tuple, mirrors _ALERT_COLUMNS — exposed locally
# so individual asserts read naturally.
_AI: dict[str, int] = {name: i for i, name in enumerate(_ALERT_COLUMNS)}


# ----------------------------------------------------------------------
# Fixtures
# ----------------------------------------------------------------------


@pytest.fixture
def base_payload() -> dict:
    with open(_FIXTURE_PATH) as f:
        return json.load(f)


@pytest.fixture
def handler() -> SPXWIntervalBAHandler:
    return SPXWIntervalBAHandler()


def _payload(
    base: dict,
    *,
    chain: str | None = None,
    executed_at_ms: int | None = None,
    price: str | None = None,
    size: int | None = None,
    tags: list[str] | None = None,
    report_flags: list[str] | None = None,
    underlying_symbol: str | None = None,
) -> dict:
    """Build a mutated copy of the base SPXW payload.

    Each call gets a fresh UUID so ``ws_trade_id`` uniqueness holds when
    multiple payloads flow through the same handler.

    ``tags`` carries the side (``ask_side`` ...) and direction; the sweep
    and floor markers live in ``report_flags`` instead.
    """
    p = copy.deepcopy(base)
    p["id"] = str(uuid4())
    if chain is not None:
        p["option_chain"] = chain
    if executed_at_ms is not None:
        p["executed_at"] = executed_at_ms
    if price is not None:
        p["price"] = price
    if size is not None:
        p["size"] = size
    if tags is not None:
        p["tags"] = tags
    if report_flags is not None:
        p["report_flags"] = report_flags
    if underlying_symbol is not None:
        p["underlying_symbol"] = underlying_symbol
    return p


# ----------------------------------------------------------------------
# Threshold / floor logic
# ----------------------------------------------------------------------


class TestAlertEmission:
    def test_alert_fires_immediately_when_first_ask_trade_clears_both_gates(
        self,
        handler,
        base_payload,
    ):
        """Today's event: the $408K ASK print on SPXW 7360c fires on its own.

        Single trade is already 100% ask-side and well over $250K, so the
        ratio threshold and premium floor are both satisfied by trade #1.
        Dedupe then blocks the $366K follow-up in the same bucket.
        """
        p1 = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 83_000,  # 12:06:23
            price="4.60",
            size=888,  # → $408,480 premium
            report_flags=["intermarket_sweep"],
        )
        p2 = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 83_000,
            price="4.60",
            size=796,  # → $366,160 premium
        )
        handler._transform(p1)
        assert len(handler._pending_alerts) == 1
        handler._transform(p2)
        # Same bucket → dedupe.
        assert len(handler._pending_alerts) == 1

        alert = handler._pending_alerts[0]
        assert alert[_AI["option_chain"]] == "SPXW260512C07360000"
        assert alert[_AI["ticker"]] == "SPXW"
        assert alert[_AI["option_type"]] == "C"
        assert alert[_AI["ratio_pct"]] == Decimal("100.00")
        # Alert reflects bucket state AT FIRE TIME (only trade 1).
        assert alert[_AI["total_premium"]] == Decimal("408480.00")
        assert alert[_AI["ask_premium"]] == Decimal("408480.00")
        assert alert[_AI["trade_count"]] == 1
        assert alert[_AI["top_trade_premium"]] == Decimal("408480.00")
        assert alert[_AI["top_trade_size"]] == 888
        assert alert[_AI["top_trade_is_sweep"]] is True
        bucket_start = alert[_AI["bucket_start"]]
        assert isinstance(bucket_start, datetime)
        assert int(bucket_start.timestamp()) == _BUCKET_ANCHOR_MS // 1000

    def test_alert_fires_when_accumulated_ask_crosses_floor(
        self,
        handler,
        base_payload,
    ):
        """Two sub-floor ASK prints together cross the floor → fires on #2."""
        # $130K alone is below $250K floor → no alert.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="1.30",
                size=1000,  # $130K
            ),
        )
        assert handler._pending_alerts == []

        # +$130K → $260K total ASK, 100% ratio → fires.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
                price="1.30",
                size=1000,
            ),
        )
        assert len(handler._pending_alerts) == 1
        alert = handler._pending_alerts[0]
        assert alert[_AI["total_premium"]] == Decimal("260000.00")
        assert alert[_AI["trade_count"]] == 2

    def test_no_alert_below_premium_floor(self, handler, base_payload):
        """SPXW 7370c $102K ask is below the $250K default floor."""
        p = _payload(
            base_payload,
            chain="SPXW260512C07370000",
            executed_at_ms=_BUCKET_ANCHOR_MS + 78_000,
            price="2.07",
            size=494,  # → ~$102,258 premium
        )
        handler._transform(p)
        assert handler._pending_alerts == []

    def test_no_alert_below_ratio_threshold(self, handler, base_payload):
        """43% ask-side ratio stays under the configured threshold.

        Mid prints land first so the single ASK print never has a
        bucket where it alone satisfies the ratio + floor (which would
        otherwise short-circuit-fire before the dilution arrives).
        """
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 10_000,
                price="2.00",
                size=1000,  # $200K mid
                tags=["mid_side", "neutral"],
            ),
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 20_000,
                price="2.00",
                size=1000,  # +$200K mid
                tags=["mid_side", "neutral"],
            ),
        )
        # $300K ASK on top of $400K mid → total $700K, ratio 43% < 75%.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 30_000,
                price="3.00",
                size=1000,
                tags=["ask_side", "bullish"],
            ),
        )
        assert handler._pending_alerts == []

    def test_mid_only_bucket_no_alert(self, handler, base_payload):
        """Pure mid-fill flow — the SPXW baseline — never fires."""
        for offset in (10_000, 20_000, 30_000, 40_000):
            handler._transform(
                _payload(
                    base_payload,
                    executed_at_ms=_BUCKET_ANCHOR_MS + offset,
                    price="3.00",
                    size=1000,  # $300K each → $1.2M mid total
                    tags=["mid_side", "neutral"],
                ),
            )
        assert handler._pending_alerts == []


# ----------------------------------------------------------------------
# Multi-leg gate
# ----------------------------------------------------------------------


class TestMultiLegGate:
    """Reject buckets dominated by spread-leg routing (trade_code in
    mlat/mlet/mlft/masl/mesl/mfsl/mlct/cbmo/mctp). The 2026-05-13 SPXW 6850
    false fire was a single $1.14M ``mlet`` print → 100% ask, 100%
    multi-leg; the gate at multi_leg_share ≥ 0.5 rejects exactly that.
    """

    def test_no_alert_when_single_multi_leg_print_dominates_bucket(
        self,
        handler,
        base_payload,
    ):
        """The 2026-05-13 SPXW 6850 false fire: 1 print, 100% ask, mlet."""
        p = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 38_000,
            price="569.11",
            size=20,  # → $1,138,220 premium (matches prod incident)
        )
        p["trade_code"] = "mlet"
        handler._transform(p)
        assert handler._pending_alerts == []

    def test_multi_leg_codes_match_the_ts_list(self):
        """Drift guard: _MULTI_LEG_CODES equals MULTI_LEG_TRADE_CODES in
        api/_lib/multileg-codes.ts. Skipped where api/ is absent (the
        uw-stream Docker build context excludes it)."""
        ts_path = Path(__file__).resolve().parents[2] / "api" / "_lib" / "multileg-codes.ts"
        if not ts_path.is_file():
            pytest.skip(f"{ts_path} not present (partial checkout)")
        src = ts_path.read_text(encoding="utf-8")
        match = re.search(
            r"MULTI_LEG_TRADE_CODES[^=]*=\s*\[(.*?)\]",
            src,
            re.DOTALL,
        )
        assert match, "MULTI_LEG_TRADE_CODES array not found in TS file"
        body = re.sub(r"//[^\n]*", "", match.group(1))
        assert set(re.findall(r"'([a-z]+)'", body)) == _MULTI_LEG_CODES

    @pytest.mark.parametrize(
        "code",
        ["mlat", "mlet", "mlft", "masl", "mesl", "mfsl", "mlct", "cbmo", "mctp"],
    )
    def test_all_opra_multi_leg_codes_are_rejected(
        self,
        handler,
        base_payload,
        code,
    ):
        """All 9 OPRA multi-leg sale conditions gate the alert."""
        p = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 50_000,
            price="4.60",
            size=888,  # $408K — would otherwise fire on the ratio/floor
        )
        p["trade_code"] = code
        handler._transform(p)
        assert handler._pending_alerts == []

    @pytest.mark.parametrize("code", ["mfto", "tlet", "tasl"])
    def test_non_multi_leg_codes_do_not_gate_the_alert(
        self,
        handler,
        base_payload,
        code,
    ):
        """mfto is not an OPRA code; stock-tied codes are not multi-leg."""
        p = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 50_000,
            price="4.60",
            size=888,
        )
        p["trade_code"] = code
        handler._transform(p)
        assert len(handler._pending_alerts) == 1

    def test_trade_code_match_is_case_insensitive(self, handler, base_payload):
        """UW occasionally upper-cases the trade_code; the gate is robust."""
        p = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
            price="4.60",
            size=888,
        )
        p["trade_code"] = "MLET"
        handler._transform(p)
        assert handler._pending_alerts == []

    def test_alert_fires_when_multi_leg_share_below_threshold(
        self,
        handler,
        base_payload,
    ):
        """≥50% single-leg → alert still fires (multi-leg < 50% share)."""
        # Single-leg ask: $408K
        single = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 65_000,
            price="4.60",
            size=888,
        )
        # Multi-leg ask: $138K (24% share of $546K total)
        multi = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 70_000,
            price="4.60",
            size=300,
        )
        multi["trade_code"] = "mlat"
        handler._transform(single)
        # First print already fires on its own (100% ask, $408K > floor) —
        # the multi-leg follow-up just confirms dedupe doesn't reverse it.
        assert len(handler._pending_alerts) == 1
        handler._transform(multi)
        assert len(handler._pending_alerts) == 1

    def test_alert_fires_with_no_trade_code_in_payload(
        self,
        handler,
        base_payload,
    ):
        """Payload missing trade_code → tick is treated as single-leg."""
        # Build a payload WITHOUT the field; fixture doesn't include it
        # by default so this is the default case.
        p = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 75_000,
            price="4.60",
            size=888,
        )
        assert "trade_code" not in p
        handler._transform(p)
        assert len(handler._pending_alerts) == 1


# ----------------------------------------------------------------------
# Dedupe + bucket rollover
# ----------------------------------------------------------------------


class TestDedupe:
    def test_one_alert_per_bucket_for_same_contract(self, handler, base_payload):
        """After firing, additional ASK trades in the same bucket do not re-fire."""
        # First two trades cross the threshold.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
                price="4.60",
                size=888,
            ),
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 83_000,
                price="4.60",
                size=796,
            ),
        )
        assert len(handler._pending_alerts) == 1

        # Another ASK trade in the same bucket — must not enqueue a second.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 120_000,
                price="4.60",
                size=500,
            ),
        )
        assert len(handler._pending_alerts) == 1

    def test_new_bucket_resets_state_and_can_fire_again(self, handler, base_payload):
        """Fire bucket A, then 5 minutes later, bucket B can fire independently."""
        # Bucket A: fire.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 90_000,
                price="4.60",
                size=796,
            ),
        )
        assert len(handler._pending_alerts) == 1

        # Bucket B: 5 min + 30s later (next bucket). Two more ASK prints
        # totaling >$250K → second alert.
        bucket_b_anchor = _BUCKET_ANCHOR_MS + (_BUCKET_SECONDS * 1000)
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=bucket_b_anchor + 30_000,
                price="4.00",
                size=600,  # $240K
            ),
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=bucket_b_anchor + 40_000,
                price="4.00",
                size=200,  # +$80K → $320K total
            ),
        )
        assert len(handler._pending_alerts) == 2
        # Second alert is in the later bucket.
        first_start = handler._pending_alerts[0][_AI["bucket_start"]]
        second_start = handler._pending_alerts[1][_AI["bucket_start"]]
        assert second_start > first_start
        assert (second_start - first_start).total_seconds() == _BUCKET_SECONDS


# ----------------------------------------------------------------------
# Filtering: non-0DTE, non-SPXW, put side
# ----------------------------------------------------------------------


class TestFilters:
    def test_non_zero_dte_filtered_out(self, handler, base_payload):
        """Contract with tomorrow's expiry must not fire even on big ask flow."""
        # Same executed_at, but expiry is one day later.
        p = _payload(
            base_payload,
            chain="SPXW260513C07360000",  # next-day expiry
            executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
            price="5.00",
            size=2000,  # $1M+ premium
        )
        handler._transform(p)
        assert handler._pending_alerts == []

    def test_non_spxw_ticker_filtered_out(self, handler, base_payload):
        """Defensive: an AAPL contract routed to this handler must be ignored.

        The guard keys on the OCC root from option_chain, so the AAPL
        chain (root "AAPL") is rejected regardless of underlying_symbol.
        """
        p = _payload(
            base_payload,
            underlying_symbol="AAPL",
            chain="AAPL260512C00200000",
            executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
            price="5.00",
            size=2000,
        )
        handler._transform(p)
        assert handler._pending_alerts == []

    def test_spxw_fires_even_if_underlying_symbol_says_spx(self, handler, base_payload):
        """Defensive case, not what production sends: production stores
        ``underlying_symbol="SPXW"`` on SPXW option payloads (Phase 0e,
        2026-12-14). This feeds the cash-index label "SPX" anyway, because
        the handler MUST guard on the OCC root parsed from option_chain
        ("SPXW…" → "SPXW"), not on that field — otherwise a payload that
        said "SPX" would reject every SPXW tick and silently kill the
        alert path.
        """
        p = _payload(
            base_payload,
            underlying_symbol="SPX",  # cash index, NOT the contract root
            executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
            price="4.60",
            size=888,  # ~$408K ask — clears the $250K floor and 75% ratio
        )
        handler._transform(p)
        assert len(handler._pending_alerts) == 1, (
            "an SPXW contract whose underlying_symbol is 'SPX' must still "
            "fire — the guard reads the OCC root, not underlying_symbol"
        )
        alert = handler._pending_alerts[0]
        # Alert is stamped with the contract root, not the underlying field.
        assert alert[_AI["ticker"]] == "SPXW"
        assert alert[_AI["option_chain"]] == "SPXW260512C07360000"

    def test_occ_root_extracts_listing_symbol(self):
        """_occ_root is the authoritative contract identity."""
        assert _occ_root("SPXW260512C07360000") == "SPXW"
        assert _occ_root("SPY260512C00500000") == "SPY"
        assert _occ_root("AAPL260512C00200000") == "AAPL"

    def test_put_side_supported(self, handler, base_payload):
        """SPXW put contracts fire the same as calls."""
        # Two big ASK prints on the SPXW 7350 put.
        for size, ms_offset in ((900, 60_000), (700, 90_000)):
            handler._transform(
                _payload(
                    base_payload,
                    chain="SPXW260512P07350000",
                    executed_at_ms=_BUCKET_ANCHOR_MS + ms_offset,
                    price="4.50",
                    size=size,
                ),
            )
        assert len(handler._pending_alerts) == 1
        alert = handler._pending_alerts[0]
        assert alert[_AI["option_type"]] == "P"
        assert alert[_AI["option_chain"]] == "SPXW260512P07350000"


# ----------------------------------------------------------------------
# Rejected stamp: the inherited _transform returns None, so _observe never runs
# ----------------------------------------------------------------------


class TestRejectedStamp:
    @pytest.fixture
    def _clock(self, monkeypatch) -> int:
        """Pin the wall clock the executed_at guard reads; returns it in epoch ms."""
        now_ms = _BUCKET_ANCHOR_MS + 60_000
        monkeypatch.setattr(timestamps, "_now_ms", lambda: now_ms)
        return now_ms

    @pytest.mark.parametrize(
        ("lead_ms", "stored"),
        [(MAX_FUTURE_SKEW_MS, True), (MAX_FUTURE_SKEW_MS + 1, False)],
        ids=["at-the-bound", "one-ms-past-it"],
    )
    def test_a_stamp_past_the_future_bound_leaves_no_row_no_tick_and_no_alert(
        self, handler, base_payload, _clock, lead_ms, stored
    ):
        """Same 0DTE contract and the same CT date as its stamp, and a $408K
        ask print: accepted, it is bucketed and fires. One ms past the bound it
        is rejected before ``_observe``, so nothing of it reaches the buckets.
        """
        p = _payload(base_payload, executed_at_ms=_clock + lead_ms)

        row = handler._transform(p)

        assert (row is not None) is stored
        assert len(handler._ticks) == int(stored)
        assert len(handler._pending_alerts) == int(stored)

    @pytest.mark.parametrize(
        "bad", [0, "0", -1, float("inf"), "Infinity", 4_102_444_800_000], ids=repr
    )
    def test_an_implausible_stamp_gives_no_row_and_does_not_raise(
        self, handler, base_payload, _clock, bad
    ):
        # Only the return value tests the guard here. None of these stamps falls
        # on the contract's CT date (2026-05-12), so ``_observe`` would return at
        # its 0DTE filter even if one got through, and a check of ``_ticks`` or
        # ``_pending_alerts`` could not fail. The test above, whose stamp does fall
        # on that date, is the one that shows nothing is observed.
        p = _payload(base_payload)
        p["executed_at"] = bad

        assert handler._transform(p) is None


# ----------------------------------------------------------------------
# A price the column cannot hold: the inherited _transform returns None, so _observe never runs
# ----------------------------------------------------------------------


class TestRejectedPrice:
    @pytest.mark.parametrize(
        "bad",
        ["Infinity", "-Infinity", "NaN", "sNaN", "1e400", "1e1000000", "100000000"],
        ids=repr,
    )
    def test_a_price_the_column_cannot_hold_never_reaches_the_bucket(
        self, handler, base_payload, monkeypatch, bad
    ):
        """An infinite price used to pass ``_transform``, so the contract's bucket premium
        became Infinity and every later tick in that bucket raised in ``_observe``
        (``stage=interval_ba_observe``). A NaN price raised at ``price <= 0``. Both are
        rejected before ``_observe`` now, so the bucket's premium stays finite.
        """
        captured: list[Exception] = []
        monkeypatch.setattr(
            sentry_setup, "capture_exception", lambda exc, **_kwargs: captured.append(exc)
        )
        chain = "SPXW260512C07360000"
        # $100 a tick: well under the $250K floor, so no alert is queued either way.
        good = {"executed_at_ms": _BUCKET_ANCHOR_MS + 60_000, "price": "0.10", "size": 10}
        assert handler._transform(_payload(base_payload, **good)) is not None

        bad_payload = _payload(base_payload, **{**good, "price": bad})
        assert handler._transform(bad_payload) is None

        # A later good tick in the same bucket still lands: nothing raised, nothing queued.
        assert handler._transform(_payload(base_payload, **good)) is not None
        assert captured == []
        assert handler._pending_alerts == []
        (bucket,) = handler._ticks[chain].values()
        assert [tick.premium for tick in bucket] == [Decimal("100.00")] * 2


# ----------------------------------------------------------------------
# Memory bound: stale-chain eviction from self._ticks
# ----------------------------------------------------------------------


class TestTicksEviction:
    def test_prune_drops_stale_and_empty_chains_over_cap(self, handler):
        """Over the soft cap, chains whose newest bucket fell outside the
        retention window (or that hold no buckets) are evicted; fresh
        chains within the window survive.
        """
        handler._CHAINS_PRUNE_THRESHOLD = 2  # force the sweep with few chains
        sec = handler._bucket_sec
        latest = 1778605500
        # Within the retention window (newest >= latest - KEEP*sec).
        handler._ticks["FRESH_NOW"] = {latest: deque()}
        handler._ticks["FRESH_PREV"] = {latest - sec: deque()}
        # Stale: newest bucket far older than the retention window.
        handler._ticks["STALE"] = {latest - 10 * sec: deque()}
        # Degenerate: chain key with no buckets left.
        handler._ticks["EMPTY"] = {}

        handler._prune_ticks_if_needed(latest)

        assert set(handler._ticks) == {"FRESH_NOW", "FRESH_PREV"}

    def test_prune_is_noop_under_cap(self, handler):
        """Below the soft cap the sweep does nothing, even for stale
        chains — the steady-state hot path must not scan every chain.
        """
        handler._CHAINS_PRUNE_THRESHOLD = 100
        sec = handler._bucket_sec
        latest = 1778605500
        handler._ticks["STALE"] = {latest - 99 * sec: deque()}

        handler._prune_ticks_if_needed(latest)

        assert "STALE" in handler._ticks


# ----------------------------------------------------------------------
# Memory gauges: how big _ticks is, read by memory_stats once a minute
# ----------------------------------------------------------------------

_CHAIN_A = "SPXW260512C07360000"
_CHAIN_B = "SPXW260512C07370000"
_CHAIN_C = "SPXW260512C07380000"


def _tiny_tick(base: dict, chain: str, bucket_index: int = 0) -> dict:
    """A $10 print in the bucket ``bucket_index`` windows after the anchor.

    Far under the alert floor, so it is stored and never fires: the tests below
    count what ``_observe`` kept.
    """
    return _payload(
        base,
        chain=chain,
        executed_at_ms=_BUCKET_ANCHOR_MS + bucket_index * _BUCKET_SECONDS * 1000 + 10_000,
        price="0.10",
        size=1,
    )


def _spxw_gauges() -> dict[str, int]:
    """The SPXW handler's gauges by suffix: ``dedupe_keys``, ``chains`` and ``ticks``."""
    prefix = "option_trades:SPXW."
    return {
        name.removeprefix(prefix): size
        for name, size in memory_stats.read_gauges().items()
        if name.startswith(prefix)
    }


class TestMemoryGauges:
    def test_each_handler_registers_its_gauges_under_its_own_name_and_they_start_empty(self):
        SPXWIntervalBAHandler()

        assert memory_stats.read_gauges() == {
            "option_trades:SPXW.dedupe_keys": 0,
            "option_trades:SPXW.chains": 0,
            "option_trades:SPXW.ticks": 0,
        }

    def test_all_three_subclasses_register_three_gauges_each_and_none_collide(self):
        for cls in (SPYIntervalBAHandler, SPXWIntervalBAHandler, QQQIntervalBAHandler):
            cls()

        assert set(memory_stats.read_gauges()) == {
            f"option_trades:{ticker}.{suffix}"
            for ticker in ("SPY", "SPXW", "QQQ")
            for suffix in ("dedupe_keys", "chains", "ticks")
        }

    def test_one_handlers_ticks_do_not_move_another_handlers_gauges(self, base_payload):
        spxw = SPXWIntervalBAHandler()
        SPYIntervalBAHandler()

        spxw._transform(_tiny_tick(base_payload, _CHAIN_A))

        gauges = memory_stats.read_gauges()
        assert (gauges["option_trades:SPXW.chains"], gauges["option_trades:SPXW.ticks"]) == (1, 1)
        assert (gauges["option_trades:SPY.chains"], gauges["option_trades:SPY.ticks"]) == (0, 0)

    def test_chains_counts_contracts_and_ticks_counts_every_stored_print(
        self, handler, base_payload
    ):
        # chain A: three prints in one bucket and one in the next; chain B: two prints.
        for chain, bucket_index in (
            (_CHAIN_A, 0),
            (_CHAIN_A, 0),
            (_CHAIN_A, 0),
            (_CHAIN_A, 1),
            (_CHAIN_B, 0),
            (_CHAIN_B, 0),
        ):
            handler._transform(_tiny_tick(base_payload, chain, bucket_index))

        assert _spxw_gauges()["chains"] == 2
        assert _spxw_gauges()["ticks"] == 6

    def test_the_gauges_read_the_live_state_each_time_they_are_called(self, handler, base_payload):
        handler._transform(_tiny_tick(base_payload, _CHAIN_A))
        assert (_spxw_gauges()["chains"], _spxw_gauges()["ticks"]) == (1, 1)

        handler._transform(_tiny_tick(base_payload, _CHAIN_B))
        handler._transform(_tiny_tick(base_payload, _CHAIN_B))

        assert (_spxw_gauges()["chains"], _spxw_gauges()["ticks"]) == (2, 3)

    def test_the_per_chain_bucket_prune_lowers_ticks_and_leaves_chains(self, handler, base_payload):
        # One print in each of four windows: only the newest _BUCKETS_TO_KEEP survive.
        for bucket_index in range(handler._BUCKETS_TO_KEEP + 1):
            handler._transform(_tiny_tick(base_payload, _CHAIN_A, bucket_index))

        assert _spxw_gauges()["chains"] == 1
        assert _spxw_gauges()["ticks"] == handler._BUCKETS_TO_KEEP

    def test_the_chain_sweep_lowers_both_gauges_and_keeps_the_live_chain(
        self, handler, base_payload
    ):
        # Two contracts quiet since the first window, one active ten windows later.
        for chain in (_CHAIN_A, _CHAIN_A, _CHAIN_B):
            handler._transform(_tiny_tick(base_payload, chain, 0))
        handler._transform(_tiny_tick(base_payload, _CHAIN_C, 10))
        assert (_spxw_gauges()["chains"], _spxw_gauges()["ticks"]) == (3, 4)

        handler._CHAINS_PRUNE_THRESHOLD = 2  # force the sweep with few chains
        handler._prune_ticks_if_needed((_BUCKET_ANCHOR_MS // 1000) + 10 * _BUCKET_SECONDS)

        assert set(handler._ticks) == {_CHAIN_C}
        assert (_spxw_gauges()["chains"], _spxw_gauges()["ticks"]) == (1, 1)

    def test_a_chain_left_with_no_buckets_counts_as_a_chain_and_adds_no_ticks(self, handler):
        handler._ticks["EMPTY"] = {}

        assert (_spxw_gauges()["chains"], _spxw_gauges()["ticks"]) == (1, 0)

    def test_ticks_counts_entries_not_buckets(self, handler):
        # Many prints in one bucket: the walk visits one bucket but the gauge is the prints.
        handler._ticks["X"] = {1: deque(range(250)), 2: deque(range(50))}

        assert _spxw_gauges()["ticks"] == 300


# ----------------------------------------------------------------------
# Alert payload shape — verifies the row matches _ALERT_COLUMNS exactly
# so the Phase 2 migration insert lines up.
# ----------------------------------------------------------------------


class TestAlertRowShape:
    def test_alert_tuple_arity_matches_columns(self, handler, base_payload):
        # Force one alert.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 70_000,
                price="4.60",
                size=796,
            ),
        )
        assert len(handler._pending_alerts) == 1
        assert len(handler._pending_alerts[0]) == len(_ALERT_COLUMNS)

    def test_top_trade_carries_sweep_and_floor_flags(self, handler, base_payload):
        """Floor flag on the largest ASK print must surface in the alert."""
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
                tags=["ask_side", "bullish"],
                report_flags=["intermarket_sweep", "futures_floor"],
            ),
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 70_000,
                price="4.60",
                size=796,
                tags=["ask_side", "bullish"],
                report_flags=[],
            ),
        )
        assert len(handler._pending_alerts) == 1
        alert = handler._pending_alerts[0]
        assert alert[_AI["top_trade_is_sweep"]] is True
        assert alert[_AI["top_trade_is_floor"]] is True

    def test_sweep_comes_from_report_flags_not_tags(self, handler, base_payload):
        """UW sends the sweep marker in report_flags; tags carry none."""
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
                tags=["ask_side", "bullish"],
                report_flags=["intermarket_sweep"],
            ),
        )
        assert len(handler._pending_alerts) == 1
        alert = handler._pending_alerts[0]
        assert alert[_AI["top_trade_is_sweep"]] is True
        assert alert[_AI["top_trade_is_floor"]] is False

    def test_sweep_tag_alone_is_not_a_sweep(self, handler, base_payload):
        """A `sweep` entry in tags, with empty report_flags, is not a sweep."""
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
                tags=["ask_side", "bullish", "sweep", "floor"],
                report_flags=[],
            ),
        )
        assert len(handler._pending_alerts) == 1
        alert = handler._pending_alerts[0]
        assert alert[_AI["top_trade_is_sweep"]] is False
        assert alert[_AI["top_trade_is_floor"]] is False

    def test_two_value_report_flags_set_both(self, handler, base_payload):
        """One print can carry both markers: the list holds two values."""
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
                tags=["ask_side", "bullish"],
                report_flags=["intermarket_sweep", "futures_floor"],
            ),
        )
        assert len(handler._pending_alerts) == 1
        alert = handler._pending_alerts[0]
        assert alert[_AI["top_trade_is_sweep"]] is True
        assert alert[_AI["top_trade_is_floor"]] is True

    def test_floor_alone_in_report_flags_is_a_floor_not_a_sweep(self, handler, base_payload):
        """Membership per flag: futures_floor sets floor and leaves sweep off."""
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
                tags=["ask_side", "bullish"],
                report_flags=["futures_floor"],
            ),
        )
        assert len(handler._pending_alerts) == 1
        alert = handler._pending_alerts[0]
        assert alert[_AI["top_trade_is_sweep"]] is False
        assert alert[_AI["top_trade_is_floor"]] is True

    @pytest.mark.parametrize("bad", ["intermarket_sweep", None, 7, {"intermarket_sweep": 1}])
    def test_malformed_report_flags_set_neither_flag(self, handler, base_payload, bad):
        """A report_flags that is not a list (string, null, ...) sets no flag.

        A bare string would pass a substring test, which is why membership
        is only ever read from a real list.
        """
        payload = _payload(
            base_payload,
            executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
            price="4.60",
            size=888,
            tags=["ask_side", "bullish"],
        )
        payload["report_flags"] = bad
        handler._transform(payload)
        assert len(handler._pending_alerts) == 1
        alert = handler._pending_alerts[0]
        assert alert[_AI["top_trade_is_sweep"]] is False
        assert alert[_AI["top_trade_is_floor"]] is False

    def test_underlying_price_carried_from_tick(self, handler, base_payload):
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 70_000,
                price="4.60",
                size=796,
            ),
        )
        assert handler._pending_alerts[0][_AI["underlying_price"]] == Decimal(
            "7355.00",
        )


# ----------------------------------------------------------------------
# Bound check before queueing (spec D6, "A bound check before queueing").
# An alert row Postgres rejects fails the alert INSERT on every flush, so
# _observe checks each built row against the interval_ba_alerts column
# types (migration #144) before it is queued, and only what Postgres would
# reject.
# ----------------------------------------------------------------------

_VALID_ALERT: dict[str, object] = {
    "option_chain": "SPXW260512C07360000",
    "ticker": "SPXW",
    "option_type": "C",
    "strike": Decimal("7360.000"),
    "expiry": date(2026, 5, 12),
    "bucket_start": datetime(2026, 5, 12, 17, 5, tzinfo=UTC),
    "bucket_end": datetime(2026, 5, 12, 17, 10, tzinfo=UTC),
    "fired_at": datetime(2026, 5, 12, 17, 6, 23, tzinfo=UTC),
    "ratio_pct": Decimal("100.00"),
    "ask_premium": Decimal("408480.00"),
    "total_premium": Decimal("408480.00"),
    "trade_count": 1,
    "top_trade_premium": Decimal("408480.00"),
    "top_trade_size": 888,
    "top_trade_executed_at": datetime(2026, 5, 12, 17, 6, 23, tzinfo=UTC),
    "top_trade_is_sweep": True,
    "top_trade_is_floor": False,
    "underlying_price": Decimal("7355.00"),
    "confluence_tickers": [],
}

# (column, value) pairs the column holds. Rounding is to the column's scale,
# half away from zero, so a value past the last one can still fit.
_FITS: list[tuple[str, object]] = [
    ("strike", Decimal("9999999.999")),
    ("strike", Decimal("9999999.9994")),
    ("ratio_pct", Decimal("999.99")),
    ("ratio_pct", Decimal("999.994")),
    ("ask_premium", Decimal("999999999999.99")),
    ("ask_premium", Decimal("999999999999.994")),
    ("total_premium", Decimal("-999999999999.99")),
    ("top_trade_premium", Decimal("999999999999.99")),
    ("underlying_price", Decimal("99999999.99")),
    ("underlying_price", Decimal("99999999.994")),
    ("underlying_price", Decimal("-99999999.994")),
    # asyncpg's NUMERIC encoder takes an exponent down to -0x3FFF (16383), and Postgres
    # rounds such a value to zero.
    ("underlying_price", Decimal("1E-16383")),
    ("underlying_price", Decimal("-1E-16383")),
    ("strike", Decimal("12345E-16383")),
    ("ask_premium", Decimal("1E-16383")),
    ("trade_count", INT32_MAX),
    ("trade_count", INT32_MIN),
    ("top_trade_size", INT32_MAX),
    ("top_trade_size", INT32_MIN),
]

# (column, value) pairs the column rejects.
_DOES_NOT_FIT: list[tuple[str, object]] = [
    ("strike", Decimal("10000000.000")),
    ("strike", Decimal("9999999.9995")),
    ("ratio_pct", Decimal("1000.00")),
    ("ratio_pct", Decimal("999.995")),
    ("ask_premium", Decimal("1000000000000.00")),
    ("ask_premium", Decimal("999999999999.995")),
    ("total_premium", Decimal("-1000000000000.00")),
    ("total_premium", Decimal("Infinity")),
    ("total_premium", Decimal("-Infinity")),
    ("top_trade_premium", Decimal("1E+12")),
    ("top_trade_premium", Decimal("Infinity")),
    ("top_trade_premium", Decimal("-Infinity")),
    # 99,999,999.995 passes the raw tick's NUMERIC(12, 4) and rounds up past
    # the alert's NUMERIC(10, 2).
    ("underlying_price", Decimal("99999999.995")),
    ("underlying_price", Decimal("-99999999.995")),
    ("underlying_price", Decimal("Infinity")),
    # Postgres would store NaN in a NUMERIC column with a typmod, quiet or signalling,
    # and it is out of range all the same: the owner's call (2026-12-18, open question
    # 6 of the spec).
    ("strike", Decimal("NaN")),
    ("ratio_pct", Decimal("NaN")),
    ("ask_premium", Decimal("NaN")),
    ("total_premium", Decimal("NaN")),
    ("top_trade_premium", Decimal("NaN")),
    ("underlying_price", Decimal("NaN")),
    ("underlying_price", Decimal("sNaN")),
    # Too wide for Decimal.quantize's 28-digit context: the check must not raise.
    ("underlying_price", Decimal("1E+400")),
    # Round to 0.00, which the column holds, but asyncpg's NUMERIC encoder raises
    # ValueError("exponent is too small") for an exponent below -0x3FFF, and the alert
    # insert then fails as a DataError. One past the encoder's floor, and far past it.
    ("underlying_price", Decimal("1E-16384")),
    ("underlying_price", Decimal("1E-20000")),
    ("top_trade_premium", Decimal("-1E-20000")),
    ("ask_premium", Decimal("1E-20000")),
    ("strike", Decimal("12345E-16384")),
    ("trade_count", INT32_MAX + 1),
    ("trade_count", INT32_MIN - 1),
    ("top_trade_size", INT32_MAX + 1),
    ("top_trade_size", INT32_MIN - 1),
    # Postgres INTEGER has no NaN or infinity, and a fraction is not an integer.
    ("trade_count", float("nan")),
    ("trade_count", float("inf")),
    ("trade_count", Decimal("NaN")),
    ("trade_count", Decimal("sNaN")),
    ("top_trade_size", float("-inf")),
    ("top_trade_size", 1.5),
]

# One bad value per column, split by whether the column is NOT NULL.
_NOT_NULL_BAD: list[tuple[str, object]] = [
    ("strike", Decimal("10000000.000")),
    ("ratio_pct", Decimal("1000.00")),
    ("ask_premium", Decimal("1E+12")),
    ("total_premium", Decimal("Infinity")),
    ("total_premium", Decimal("1E-20000")),
    ("trade_count", INT32_MAX + 1),
]
_NULLABLE_BAD: list[tuple[str, object]] = [
    ("top_trade_premium", Decimal("-Infinity")),
    ("top_trade_size", INT32_MAX + 1),
    ("underlying_price", Decimal("99999999.995")),
    ("underlying_price", Decimal("1E-20000")),
]


def _alert_row(**overrides: object) -> tuple:
    """A valid alert row in ``_ALERT_COLUMNS`` order, with ``overrides`` applied."""
    values = {**_VALID_ALERT, **overrides}
    assert values.keys() == set(_ALERT_COLUMNS), "an override names no alert column"
    return tuple(values[name] for name in _ALERT_COLUMNS)


@pytest.fixture
def reports(monkeypatch) -> list[tuple[str, dict]]:
    """Every ``capture_message`` the Interval B/A module makes, as (message, kwargs)."""
    captured: list[tuple[str, dict]] = []
    monkeypatch.setattr(
        interval_ba_mod,
        "capture_message",
        lambda message, **kwargs: captured.append((message, kwargs)),
    )
    return captured


@pytest.fixture
def warning_logs(monkeypatch) -> list[tuple[str, dict]]:
    """Every ``log.warning`` line the Interval B/A module writes, as (message, extra).

    The project logger sets ``propagate=False``, so ``caplog`` never sees it. The real
    ``capture_message`` writes its own log line; ``reports`` replaces it, so a line seen
    here is one the handler wrote itself.
    """
    captured: list[tuple[str, dict]] = []
    monkeypatch.setattr(
        interval_ba_mod.log,
        "warning",
        lambda message, *_args, **kwargs: captured.append((message, kwargs.get("extra", {}))),
    )
    return captured


class TestOutOfRangeColumns:
    def test_a_valid_row_has_no_bad_column(self):
        assert interval_ba_mod._out_of_range_columns(_alert_row()) == {}

    @pytest.mark.parametrize(("column", "value"), _FITS)
    def test_a_value_the_column_holds_is_not_reported(self, column, value):
        assert interval_ba_mod._out_of_range_columns(_alert_row(**{column: value})) == {}

    @pytest.mark.parametrize(("column", "value"), _DOES_NOT_FIT)
    def test_a_value_the_column_rejects_is_reported_with_its_value(self, column, value):
        bad = interval_ba_mod._out_of_range_columns(_alert_row(**{column: value}))
        assert list(bad) == [column]
        assert bad[column] is value

    @pytest.mark.parametrize(("column", "_value"), _NULLABLE_BAD)
    def test_none_in_a_nullable_column_is_not_reported(self, column, _value):
        assert interval_ba_mod._out_of_range_columns(_alert_row(**{column: None})) == {}

    def test_every_bad_column_is_listed_in_column_order(self):
        bad = interval_ba_mod._out_of_range_columns(
            _alert_row(
                underlying_price=Decimal("Infinity"),
                strike=Decimal("10000000.000"),
                trade_count=INT32_MAX + 1,
            ),
        )
        assert list(bad) == ["strike", "trade_count", "underlying_price"]


@pytest.fixture
def enabled_handler() -> SPXWIntervalBAHandler:
    """A handler that writes its alerts. The ``handler`` fixture is disabled by default."""
    handler = SPXWIntervalBAHandler()
    handler._enabled = True
    return handler


class TestBoundedAlertRow:
    """``_bounded_alert_row``: the row to queue (or None) and its one report."""

    @pytest.fixture
    def handler(self, enabled_handler) -> SPXWIntervalBAHandler:
        return enabled_handler

    def test_a_valid_row_is_returned_as_it_is_with_no_report(self, handler, reports):
        row = _alert_row()
        assert handler._bounded_alert_row(row) is row
        assert reports == []

    @pytest.mark.parametrize(("column", "value"), _NOT_NULL_BAD)
    def test_a_bad_not_null_column_is_reported_and_not_queued(
        self,
        handler,
        reports,
        column,
        value,
    ):
        assert handler._bounded_alert_row(_alert_row(**{column: value})) is None
        assert len(reports) == 1
        message, kwargs = reports[0]
        # Sentry groups issues by this text: a dropped alert and a NULLed one must
        # not share an issue.
        assert "not queued" in message
        assert "set to NULL" not in message
        assert kwargs["level"] == "warning"
        assert kwargs["tags"] == {
            "component": "handler",
            "channel": "option_trades:SPXW",
            "stage": "alert_bounds",
        }
        assert kwargs["context"] == {
            "option_chain": "SPXW260512C07360000",
            "columns": {column: str(value)},
            "outcome": "not queued",
        }

    @pytest.mark.parametrize(("column", "value"), _NULLABLE_BAD)
    def test_a_bad_nullable_column_is_written_as_null_and_the_alert_is_kept(
        self,
        handler,
        reports,
        column,
        value,
    ):
        kept = handler._bounded_alert_row(_alert_row(**{column: value}))
        assert kept == _alert_row(**{column: None})
        assert len(reports) == 1
        message, kwargs = reports[0]
        assert "set to NULL" in message
        assert "not queued" not in message
        assert kwargs["level"] == "warning"
        assert kwargs["tags"]["stage"] == "alert_bounds"
        assert kwargs["context"] == {
            "option_chain": "SPXW260512C07360000",
            "columns": {column: str(value)},
            "outcome": "kept with those columns NULL",
        }

    def test_an_enabled_handler_leaves_the_log_line_to_capture_message(
        self,
        handler,
        reports,
        warning_logs,
    ):
        """``capture_message`` writes its own log line, so the handler adds no second one."""
        handler._bounded_alert_row(_alert_row(ask_premium=Decimal("1E+12")))
        assert len(reports) == 1
        assert warning_logs == []

    @pytest.mark.parametrize("nan", [Decimal("NaN"), Decimal("sNaN")], ids=repr)
    @pytest.mark.parametrize("column", ["ask_premium", "total_premium"])
    def test_a_nan_in_a_not_null_column_is_reported_and_not_queued(
        self,
        handler,
        reports,
        column,
        nan,
    ):
        # Postgres would store a NaN, but the owner decided on 2026-12-18 (open question
        # 6 of the spec) that it is not stored, so it is out of range like an infinity.
        assert handler._bounded_alert_row(_alert_row(**{column: nan})) is None
        assert len(reports) == 1
        message, kwargs = reports[0]
        assert "not queued" in message
        assert kwargs["context"]["columns"] == {column: str(nan)}
        assert kwargs["context"]["outcome"] == "not queued"

    @pytest.mark.parametrize("nan", [Decimal("NaN"), Decimal("sNaN")], ids=repr)
    @pytest.mark.parametrize("column", ["top_trade_premium", "underlying_price"])
    def test_a_nan_in_a_nullable_column_is_written_as_null_and_the_alert_is_kept(
        self,
        handler,
        reports,
        column,
        nan,
    ):
        kept = handler._bounded_alert_row(_alert_row(**{column: nan}))
        assert kept == _alert_row(**{column: None})
        assert len(reports) == 1
        message, kwargs = reports[0]
        assert "set to NULL" in message
        assert kwargs["context"]["columns"] == {column: str(nan)}
        assert kwargs["context"]["outcome"] == "kept with those columns NULL"

    @pytest.mark.parametrize("infinity", [Decimal("Infinity"), Decimal("-Infinity")])
    @pytest.mark.parametrize("column", ["ask_premium", "total_premium"])
    def test_an_infinite_premium_is_reported_and_not_queued(
        self,
        handler,
        reports,
        column,
        infinity,
    ):
        assert handler._bounded_alert_row(_alert_row(**{column: infinity})) is None
        assert len(reports) == 1

    def test_one_report_lists_every_bad_column_and_a_not_null_one_blocks_the_queue(
        self,
        handler,
        reports,
    ):
        row = _alert_row(
            ask_premium=Decimal("1E+12"),
            total_premium=Decimal("1E+12"),
            underlying_price=Decimal("Infinity"),
        )
        assert handler._bounded_alert_row(row) is None
        assert len(reports) == 1
        context = reports[0][1]["context"]
        assert context["columns"] == {
            "ask_premium": "1E+12",
            "total_premium": "1E+12",
            "underlying_price": "Infinity",
        }
        assert context["outcome"] == "not queued"

    def test_several_bad_nullable_columns_are_all_nulled_by_one_report(self, handler, reports):
        row = _alert_row(
            top_trade_size=INT32_MAX + 1,
            underlying_price=Decimal("Infinity"),
        )
        kept = handler._bounded_alert_row(row)
        assert kept == _alert_row(top_trade_size=None, underlying_price=None)
        assert len(reports) == 1
        assert list(reports[0][1]["context"]["columns"]) == ["top_trade_size", "underlying_price"]

    def test_a_reported_value_is_cut_to_100_characters(self, handler, reports):
        assert handler._bounded_alert_row(_alert_row(trade_count=10**200)) is None
        shown = reports[0][1]["context"]["columns"]["trade_count"]
        assert shown == str(10**200)[:100]
        assert len(shown) == 100


def _alert_tick(base: dict, **fields: object) -> dict:
    """A SPXW ask print at 12:06:20 CT that clears both gates on its own.

    2.50 x 1,200 x 100 = $300K, above the $250K floor. ``fields`` replace payload
    keys (``price``, ``size``, ``underlying_price``...).
    """
    payload = _payload(
        base,
        executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
        price="2.50",
        size=1200,
        tags=["ask_side", "bullish"],
    )
    payload.update(fields)
    return payload


class TestObserveChecksTheAlertRow:
    @pytest.fixture
    def handler(self, enabled_handler) -> SPXWIntervalBAHandler:
        return enabled_handler

    def test_a_premium_past_the_column_is_reported_once_and_never_queued(
        self,
        handler,
        base_payload,
        reports,
    ):
        # 5,000,000 x 2,000 x 100 = 1e12, one past NUMERIC(14, 2).
        handler._transform(_alert_tick(base_payload, price="5000000", size=2000))
        assert handler._pending_alerts == []
        assert len(reports) == 1
        context = reports[0][1]["context"]
        assert context["option_chain"] == "SPXW260512C07360000"
        assert context["outcome"] == "not queued"
        assert set(context["columns"]) == {"ask_premium", "total_premium", "top_trade_premium"}

    def test_underlying_price_just_past_the_column_is_nulled_and_the_alert_is_kept(
        self,
        handler,
        base_payload,
        reports,
    ):
        control = SPXWIntervalBAHandler()
        control._transform(_alert_tick(base_payload, underlying_price="99999999.994"))
        handler._transform(_alert_tick(base_payload, underlying_price="99999999.995"))

        assert len(handler._pending_alerts) == 1
        row = handler._pending_alerts[0]
        assert row[_AI["underlying_price"]] is None
        # Everything else is what the valid control carried, fired_at aside.
        (control_row,) = control._pending_alerts
        for name in _ALERT_COLUMNS:
            if name not in {"underlying_price", "fired_at"}:
                assert row[_AI[name]] == control_row[_AI[name]], name
        assert len(reports) == 1
        assert reports[0][1]["context"] == {
            "option_chain": "SPXW260512C07360000",
            "columns": {"underlying_price": "99999999.995"},
            "outcome": "kept with those columns NULL",
        }

    def test_underlying_price_that_rounds_down_into_the_column_is_unchanged(
        self,
        handler,
        base_payload,
        reports,
    ):
        handler._transform(_alert_tick(base_payload, underlying_price="99999999.994"))
        assert handler._pending_alerts[0][_AI["underlying_price"]] == Decimal("99999999.994")
        assert reports == []

    @pytest.mark.parametrize("nan", ["NaN", "sNaN"], ids=repr)
    def test_a_nan_underlying_price_is_nulled_at_the_raw_parse_and_the_alert_is_kept(
        self,
        handler,
        base_payload,
        reports,
        sentry_alerts,
        nan,
    ):
        # A NaN is not given to the column (owner decision 2026-12-18, open question 6
        # of the spec), so `OptionTradesHandler._transform` writes NULL and reports it
        # under its own scope; the alert is built from that NULL and the alert-side
        # bounds check, which would also refuse a NaN, has nothing left to report.
        handler._transform(_alert_tick(base_payload, underlying_price=nan))
        assert len(handler._pending_alerts) == 1
        assert handler._pending_alerts[0][_AI["underlying_price"]] is None
        assert reports == []
        assert sentry_alerts.kinds == ["unusable_value_nulled"]
        assert sentry_alerts.events[0][1]["tags"]["component"] == "option_trades"
        assert sentry_alerts.events[0][1]["context"]["column"] == "underlying_price"

    def test_an_infinite_underlying_price_is_nulled_at_the_raw_parse_and_the_alert_is_kept(
        self,
        handler,
        base_payload,
        reports,
    ):
        # `OptionTradesHandler._transform` writes NULL for a value the raw column cannot
        # hold, so the alert is built from a NULL and the alert-side bounds check has
        # nothing to report. That check still guards the row: the `_bounded_alert_row`
        # tests above feed it the value directly, and `99999999.995` above gets past the
        # raw column (NUMERIC(12, 4)) and not this one (NUMERIC(10, 2)).
        handler._transform(_alert_tick(base_payload, underlying_price="Infinity"))
        assert len(handler._pending_alerts) == 1
        assert handler._pending_alerts[0][_AI["underlying_price"]] is None
        assert reports == []

    def test_a_size_past_int32_is_rejected_before_it_can_become_an_alert(
        self,
        handler,
        base_payload,
        reports,
    ):
        # 0.01 x 3,000,000,000 x 100 = $3e9: inside NUMERIC(14, 2), size past INTEGER.
        # ws_option_trades.size is INTEGER NOT NULL, and the raw-tick parse bounds it,
        # so the frame is rejected in `OptionTradesHandler._transform` before any alert
        # logic runs: no tick, no alert, nothing reported. It used to reach the alert
        # with `top_trade_size` NULLed; that column's own bound is still checked on
        # `_bounded_alert_row` above.
        row = handler._transform(_alert_tick(base_payload, price="0.01", size=3_000_000_000))
        assert row is None
        assert handler._pending_alerts == []
        assert reports == []

    def test_a_rejected_alert_is_still_recorded_for_confluence(
        self,
        handler,
        base_payload,
        reports,
    ):
        handler._transform(_alert_tick(base_payload, price="5000000", size=2000))
        assert handler._pending_alerts == []

        # SPY fires a same-direction alert next: it finds SPXW in the registry.
        spy = SPYIntervalBAHandler()
        spy_alert = _fire_one_alert(
            spy,
            base_payload,
            chain="SPY260512C00580000",
            underlying_symbol="SPY",
        )
        assert spy_alert[_AI["confluence_tickers"]] == ["SPXW"]

    def test_a_rejected_alerts_bucket_does_not_fire_again(self, handler, base_payload, reports):
        handler._transform(_alert_tick(base_payload, price="5000000", size=2000))
        assert len(reports) == 1

        # A second ask print in the same bucket: dedupe holds, nothing new.
        handler._transform(_alert_tick(base_payload))
        assert handler._pending_alerts == []
        assert len(reports) == 1

    def test_a_rejected_alert_does_not_stop_the_next_contract_from_alerting(
        self,
        handler,
        base_payload,
        reports,
    ):
        handler._transform(_alert_tick(base_payload, price="5000000", size=2000))
        handler._transform(_alert_tick(base_payload, option_chain="SPXW260512C07370000"))
        assert [r[_AI["option_chain"]] for r in handler._pending_alerts] == [
            "SPXW260512C07370000",
        ]
        assert len(reports) == 1

    def test_a_valid_alert_is_queued_as_before_with_no_report(
        self,
        handler,
        base_payload,
        reports,
    ):
        handler._transform(_alert_tick(base_payload))
        assert len(handler._pending_alerts) == 1
        row = handler._pending_alerts[0]
        assert row[_AI["total_premium"]] == Decimal("300000.00")
        assert row[_AI["underlying_price"]] == Decimal("7355.00")
        assert reports == []


class TestDisabledHandlerAlertBounds:
    """A disabled handler's alerts are never written (``_flush`` drops them), so a bad
    one is logged, not sent to Sentry. The queue-or-skip decision is the same."""

    def test_the_handler_fixture_is_disabled(self, handler):
        assert handler._enabled is False

    def test_a_bad_not_null_column_is_logged_and_skipped_with_no_capture(
        self,
        handler,
        reports,
        warning_logs,
    ):
        assert handler._bounded_alert_row(_alert_row(ask_premium=Decimal("1E+12"))) is None
        assert reports == []
        assert len(warning_logs) == 1
        message, extra = warning_logs[0]
        assert "not queued" in message
        assert extra == {
            "channel": "option_trades:SPXW",
            "option_chain": "SPXW260512C07360000",
            "columns": {"ask_premium": "1E+12"},
            "outcome": "not queued",
        }

    def test_a_bad_nullable_column_is_logged_nulled_and_kept_with_no_capture(
        self,
        handler,
        reports,
        warning_logs,
    ):
        kept = handler._bounded_alert_row(_alert_row(underlying_price=Decimal("Infinity")))
        assert kept == _alert_row(underlying_price=None)
        assert reports == []
        assert len(warning_logs) == 1
        message, extra = warning_logs[0]
        assert "set to NULL" in message
        assert extra["columns"] == {"underlying_price": "Infinity"}
        assert extra["outcome"] == "kept with those columns NULL"

    def test_a_valid_row_logs_nothing_and_sends_nothing(self, handler, reports, warning_logs):
        row = _alert_row()
        assert handler._bounded_alert_row(row) is row
        assert reports == []
        assert warning_logs == []

    def test_through_observe_a_rejected_alert_is_logged_not_sent(
        self,
        handler,
        base_payload,
        reports,
        warning_logs,
    ):
        handler._transform(_alert_tick(base_payload, price="5000000", size=2000))
        assert handler._pending_alerts == []
        assert reports == []
        assert len(warning_logs) == 1
        assert warning_logs[0][1]["outcome"] == "not queued"


# ----------------------------------------------------------------------
# Flush — pending alerts drain via db.bulk_insert_ignore_conflict and
# the buffer clears even on success.
# ----------------------------------------------------------------------


class TestFlush:
    @pytest.mark.asyncio
    async def test_flush_writes_alerts_and_clears_buffer(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        """_flush must call bulk_insert_ignore_conflict for alerts.

        Sets ``_enabled=True`` to bypass the Phase 1 feature flag — that
        gating is exercised separately by test_feature_flag_disabled.
        """
        handler._enabled = True
        # Stage one alert in the buffer.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 70_000,
                price="4.60",
                size=796,
            ),
        )
        assert len(handler._pending_alerts) == 1

        # Mock both bulk_insert paths — the raw-tick write inherited
        # from OptionTradesHandler AND the alert write the subclass adds.
        calls: list[dict] = []

        async def fake_bulk_insert(*, table, columns, rows, conflict_cols):
            calls.append(
                {
                    "table": table,
                    "columns": columns,
                    "rows": list(rows),
                    "conflict_cols": conflict_cols,
                },
            )
            return len(rows)

        monkeypatch.setattr(
            "handlers.option_trades.db.bulk_insert_ignore_conflict",
            fake_bulk_insert,
        )
        monkeypatch.setattr(
            "handlers.interval_ba.db.bulk_insert_ignore_conflict",
            fake_bulk_insert,
        )

        # Empty raw-tick batch is fine — we only care that the alert
        # write happens unconditionally when there are pending alerts.
        await handler._flush([])

        # Buffer must be cleared post-flush so the next bucket's alerts
        # don't write the previous batch twice.
        assert handler._pending_alerts == []

        # Exactly one call to the alert table — raw ticks were [] so
        # bulk_insert_ignore_conflict returns 0 immediately for that path.
        alert_calls = [c for c in calls if c["table"] == "interval_ba_alerts"]
        assert len(alert_calls) == 1
        assert alert_calls[0]["conflict_cols"] == [
            "option_chain",
            "bucket_start",
        ]
        assert len(alert_calls[0]["rows"]) == 1

    @pytest.mark.asyncio
    async def test_feature_flag_disabled_skips_alert_db_write(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        """With _enabled=False (default for Phase 1), no alert DB write."""
        assert handler._enabled is False
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        assert len(handler._pending_alerts) == 1

        alert_calls: list[dict] = []

        async def fake_bulk_insert(*, table, columns, rows, conflict_cols):
            alert_calls.append({"table": table, "rows": list(rows)})
            return len(rows)

        monkeypatch.setattr(
            "handlers.option_trades.db.bulk_insert_ignore_conflict",
            fake_bulk_insert,
        )
        monkeypatch.setattr(
            "handlers.interval_ba.db.bulk_insert_ignore_conflict",
            fake_bulk_insert,
        )

        await handler._flush([])

        # Buffer still cleared.
        assert handler._pending_alerts == []
        # But no call to interval_ba_alerts.
        assert [c for c in alert_calls if c["table"] == "interval_ba_alerts"] == []

    @pytest.mark.asyncio
    async def test_an_alert_insert_outage_requeues_the_alerts_and_returns_the_raw_count(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        """Alert-only failure: raw ticks succeed, the alert insert hits an outage.

        AUD-M29: the alert rows must be RE-QUEUED (not dropped) so a
        later flush retries them. The raw ticks committed, so ``_flush``
        returns their count and does not raise (spec D6); it used to
        re-raise, and ``_safe_flush`` then counted the committed ticks
        lost. self._fired must NOT be cleared — the dedupe set is what
        suppresses re-firing; the ON CONFLICT key is what makes the
        retry idempotent.
        """
        handler._enabled = True
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        chain = "SPXW260512C07360000"
        bucket_epoch = _BUCKET_ANCHOR_MS // 1000
        assert (chain, bucket_epoch) in handler._fired
        staged = list(handler._pending_alerts)
        assert len(staged) == 1

        # handlers.option_trades.db and handlers.interval_ba.db are the SAME
        # module object, so one stand-in tells the writes apart by table. (Two
        # patches would leave only the second: this test once failed the raw-tick
        # write, not the alert insert, without saying so.)
        async def insert(*, table, columns, rows, conflict_cols):
            if table == "interval_ba_alerts":
                raise RuntimeError("simulated alert insert failure")
            return len(rows)

        monkeypatch.setattr("handlers.interval_ba.db.bulk_insert_ignore_conflict", insert)
        captured: list[tuple[BaseException, dict]] = []
        monkeypatch.setattr(
            interval_ba_mod,
            "capture_exception",
            lambda exc, **kw: captured.append((exc, kw)),
        )

        assert await handler._flush([("dummy",)]) == 1

        # The outage is reported once, under its own stage.
        assert len(captured) == 1
        assert str(captured[0][0]) == "simulated alert insert failure"
        assert captured[0][1]["tags"]["stage"] == "alert_flush"
        # Rows retained for retry — NOT dropped.
        assert handler._pending_alerts == staged
        # _fired still maps the bucket so a follow-up tick in the same
        # bucket can't re-emit; the retry will be the ON CONFLICT key.
        assert (chain, bucket_epoch) in handler._fired

    @pytest.mark.asyncio
    async def test_flush_requeues_alerts_when_raw_tick_insert_fails(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        """Raw-tick failure with alerts pending: alerts RE-QUEUED.

        AUD-M29: a transient raw-tick (Neon) outage must not permanently
        drop the alert rows. They are re-prepended for the next flush;
        self._fired is left intact so re-firing stays suppressed.
        """
        handler._enabled = True
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        staged = list(handler._pending_alerts)
        assert len(staged) == 1
        chain = "SPXW260512C07360000"
        bucket_epoch = _BUCKET_ANCHOR_MS // 1000

        async def boom(**_kwargs):
            raise RuntimeError("simulated raw-tick failure")

        monkeypatch.setattr(
            "handlers.option_trades.db.bulk_insert_ignore_conflict",
            boom,
        )

        with pytest.raises(RuntimeError, match="simulated raw-tick"):
            await handler._flush([("dummy",)])

        # Alert rows retained for the next flush, dedupe set untouched.
        assert handler._pending_alerts == staged
        assert (chain, bucket_epoch) in handler._fired

    @pytest.mark.asyncio
    async def test_requeued_alerts_emit_on_subsequent_successful_flush(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        """AUD-M29 end-to-end: flush raises once, then succeeds.

        Pins the whole point of the fix: when the underlying flush raises,
        the pending alert rows are retained (re-queued) and NOT marked as
        a permanent drop, so the next flush emits them to the DB.
        """
        handler._enabled = True
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        staged = list(handler._pending_alerts)
        assert len(staged) == 1

        # handlers.option_trades.db and handlers.interval_ba.db are the
        # SAME module object (both ``import db``), so a single dispatch
        # mock keyed on ``table`` distinguishes the raw-tick write
        # (ws_option_trades) from the alert write (interval_ba_alerts); the
        # first flush past the raw-tick write also writes the live-settings
        # row, which is not an alert.
        # The raw-tick insert raises on the FIRST flush, then succeeds —
        # models a transient Neon outage that recovers by the next batch.
        raw_calls = {"n": 0}
        alert_inserts: list[list[tuple]] = []

        async def flaky_insert(*, table, columns, rows, conflict_cols):
            if table == "ws_option_trades":
                raw_calls["n"] += 1
                if raw_calls["n"] == 1:
                    raise RuntimeError("transient Neon outage")
                return len(rows)
            if table == "interval_ba_alerts":
                alert_inserts.append(list(rows))
            return len(rows)

        monkeypatch.setattr(
            "handlers.option_trades.db.bulk_insert_ignore_conflict",
            flaky_insert,
        )
        monkeypatch.setattr(
            "handlers.interval_ba.db.bulk_insert_ignore_conflict",
            flaky_insert,
        )

        # First flush: raw-tick insert raises BEFORE the alert insert, so
        # the alert never reached the DB and must be re-queued.
        with pytest.raises(RuntimeError, match="transient Neon outage"):
            await handler._flush([("dummy",)])
        assert handler._pending_alerts == staged
        assert alert_inserts == []  # alert insert never ran

        # Second flush: raw-tick insert succeeds, so the re-queued alert
        # finally lands in the DB and the buffer drains.
        inserted = await handler._flush([("dummy",)])
        assert inserted == 1
        assert handler._pending_alerts == []
        assert len(alert_inserts) == 1
        assert alert_inserts[0] == staged


# ----------------------------------------------------------------------
# The alert write (spec D6, "The fix"). The first alert insert is a plain
# call. A row-data error from it hands the alerts to the base class's split
# (Handler._isolate_bad_rows), which writes and pushes each subset once and
# drops the alert that still fails; an outage, or a split that cannot finish,
# puts the unwritten alerts back. Either way the raw ticks that committed are
# not lost, and _flush does not raise.
# ----------------------------------------------------------------------


def _alert(n: int, **overrides: object) -> tuple:
    """A valid alert row for contract ``n``, with a chain of its own so no two collide."""
    return _alert_row(
        option_chain=f"SPXW260512C{7000 + n:05d}000",
        strike=Decimal(7000 + n),
        **overrides,
    )


def _chain(row: tuple) -> str:
    return row[_AI["option_chain"]]


def _stage(handler, count: int) -> list[tuple]:
    """Queue ``count`` valid alerts, as ``_observe`` does, and return them."""
    alerts = [_alert(n) for n in range(count)]
    handler._pending_alerts = list(alerts)
    return alerts


def _asyncpg_rejects(rows: list[tuple]) -> None:
    """Raise what asyncpg 0.32 raises when its encoder cannot take an argument.

    ``_encode_bind_msg`` (protocol/prepared_stmt.pyx) wraps an encoder error that is not an
    ``InterfaceError`` as ``asyncpg.exceptions.DataError``, SQLSTATE 22000, with the
    encoder's exception as ``__cause__``. Two encoders are emulated:

    * ``numeric_encode_binary`` (pgproto/codecs/numeric.pyx) raises ``ValueError`` for a
      Decimal whose exponent is below -0x3FFF. The bounds check treats such a value as not
      fitting, so a row that reaches the insert never trips this one; it stays here to
      prove that a row staged without the check would still be isolated.
    * ``text_encode`` encodes a ``str`` as UTF-8, which raises ``UnicodeEncodeError`` for a
      lone surrogate. The bounds check looks only at the numeric columns, so a row with
      such a string reaches the insert and only this encoder rejects it.
    """
    for row in rows:
        for value in row:
            cause: Exception | None = None
            if (
                isinstance(value, Decimal)
                and value.is_finite()
                and value.as_tuple().exponent < -0x3FFF
            ):
                cause = ValueError(
                    "cannot encode Decimal value into numeric: exponent is too small"
                )
            else:
                for text in value if isinstance(value, list) else [value]:
                    if isinstance(text, str):
                        try:
                            text.encode("utf-8")
                        except UnicodeEncodeError as exc:
                            cause = exc
            if cause is not None:
                raise asyncpg.exceptions.DataError(
                    f"invalid input for query argument $1: {value!r} ({cause})"
                ) from cause


class _AlertDb:
    """Stands in for ``db.bulk_insert_ignore_conflict`` while an alert flush runs.

    A write to another table (the live-settings row) succeeds. A raw-tick write holding a
    key in ``bad_raw`` raises a row-data ``DataError``; one that returns goes to
    ``raw_committed``. An alert insert is recorded in ``calls`` (the chains it was handed),
    then ``on_alert_call`` runs (it may block, raise or change the handler), then the
    encoder check, then a call holding a chain in ``bad`` raises a fresh row-data
    ``DataError``, kept in ``raised``. One that returns commits its chains, in order, to
    ``committed`` (and the rows to ``committed_rows``).
    """

    def __init__(self, monkeypatch) -> None:
        self.calls: list[list[str]] = []
        self.committed: list[str] = []
        self.committed_rows: list[tuple] = []
        self.bad: set[str] = set()
        self.on_alert_call: Callable[[list[str]], Awaitable[None]] | None = None
        self.raised: list[tuple[list[str], BaseException]] = []
        self.bad_raw: set[str] = set()
        self.raw_committed: list[str] = []
        # handlers.interval_ba.db and handlers.option_trades.db are one module.
        monkeypatch.setattr("handlers.interval_ba.db.bulk_insert_ignore_conflict", self)

    async def __call__(self, *, table, columns, rows, conflict_cols):
        if table == "ws_option_trades":
            keys = [row[0] for row in rows]
            if self.bad_raw.intersection(keys):
                raise asyncpg.exceptions.DataError(f"invalid input in the ticks {keys}")
            self.raw_committed.extend(keys)
            return len(rows)
        if table != "interval_ba_alerts":
            return len(rows)
        chains = [_chain(row) for row in rows]
        self.calls.append(chains)
        if self.on_alert_call is not None:
            await self.on_alert_call(chains)
        try:
            _asyncpg_rejects(rows)
            if self.bad.intersection(chains):
                raise asyncpg.exceptions.DataError(
                    f"invalid input in the alerts {sorted(self.bad.intersection(chains))}"
                )
        except asyncpg.exceptions.DataError as exc:
            self.raised.append((chains, exc))
            raise
        self.committed.extend(chains)
        self.committed_rows.extend(rows)
        return len(rows)

    def raised_for(self, chains: list[str]) -> BaseException:
        """The error the alert insert of exactly these chains raised."""
        (exc,) = [exc for called, exc in self.raised if called == chains]
        return exc


@pytest.fixture
def notified(monkeypatch) -> list[str]:
    """The option chain of each push ``_flush`` schedules, in order. Every alert pushes."""
    monkeypatch.setattr(settings, "interval_ba_push_confluence_only", False)
    chains: list[str] = []
    monkeypatch.setattr(
        "handlers.interval_ba.schedule_notify",
        lambda payload: chains.append(payload["tag"].removeprefix("interval-ba-")),
    )
    return chains


@pytest.fixture
def alert_reports(monkeypatch) -> SimpleNamespace:
    """What the Interval B/A module sends to Sentry and the log, recorded and not sent.

    ``captured`` holds each ``capture_exception`` call as ``(exc, kwargs)``, ``errors`` and
    ``infos`` each ``log.error`` / ``log.info`` call as ``(message, extra)``.
    """
    seen = SimpleNamespace(captured=[], errors=[], infos=[])
    monkeypatch.setattr(
        interval_ba_mod, "capture_exception", lambda exc, **kw: seen.captured.append((exc, kw))
    )
    monkeypatch.setattr(
        interval_ba_mod.log,
        "error",
        lambda msg, *_a, **kw: seen.errors.append((msg, kw.get("extra"))),
    )
    monkeypatch.setattr(
        interval_ba_mod.log,
        "info",
        lambda msg, *_a, **kw: seen.infos.append((msg, kw.get("extra"))),
    )
    return seen


@pytest.fixture
def clock(monkeypatch) -> SimpleNamespace:
    """``handlers.base``'s monotonic clock, at ``clock.t`` until a test moves it."""
    now = SimpleNamespace(t=1_000.0)
    monkeypatch.setattr(base_mod, "time", SimpleNamespace(monotonic=lambda: now.t))
    return now


def _the_alert_report(alert_reports, handler) -> tuple[BaseException, dict]:
    """The one capture and the one error log line of a flush that dropped or put back alerts.

    Both carry the same context and the same error. Returns the captured exception and
    that context.
    """
    assert len(alert_reports.captured) == 1
    exc, kwargs = alert_reports.captured[0]
    assert kwargs["tags"] == {
        "component": "handler",
        "channel": handler.name,
        "stage": "alert_flush",
    }
    context = kwargs["context"]
    assert alert_reports.errors == [
        ("alert flush failed", {"channel": handler.name, **context, "err": str(exc)})
    ]
    assert alert_reports.infos == []
    return exc, context


class TestAlertFlush:
    @pytest.fixture
    def handler(self, enabled_handler) -> SPXWIntervalBAHandler:
        return enabled_handler

    @pytest.fixture
    def alert_db(self, monkeypatch) -> _AlertDb:
        return _AlertDb(monkeypatch)

    async def test_one_bad_alert_among_good_ones_is_the_only_one_lost(
        self, handler, alert_db, notified, alert_reports
    ):
        alerts = _stage(handler, 4)
        chains = [_chain(a) for a in alerts]
        alert_db.bad = {chains[2]}

        assert await handler._flush([("a",), ("b",)]) == 2  # the raw-tick count, no raise

        assert alert_db.calls == [chains, chains[:2], chains[2:], [chains[2]], [chains[3]]]
        assert alert_db.committed == [chains[0], chains[1], chains[3]]
        assert notified == alert_db.committed  # each written alert once, the dropped one never
        assert handler._pending_alerts == []
        exc, context = _the_alert_report(alert_reports, handler)
        assert exc is alert_db.raised_for([chains[2]])  # the dropped alert's own error
        assert context == {
            "alerts": 4,
            "dropped": 1,
            "requeued": 0,
            "trimmed": 0,
            "split_calls": 4,
            "stop_reason": "done",
            "sample": str(alerts[2])[:500],
        }

    @pytest.mark.parametrize("failure", ["a rejected alert row", "an outage"])
    async def test_an_alert_failure_does_not_count_the_committed_raw_ticks_lost(
        self, handler, alert_db, alert_reports, monkeypatch, failure
    ):
        alerts = _stage(handler, 2)
        if failure == "an outage":

            async def down(_chains: list[str]) -> None:
                raise TimeoutError("command_timeout")

            alert_db.on_alert_call = down
        else:
            alert_db.bad = {_chain(alerts[1])}
        flush_reports: list[BaseException] = []
        monkeypatch.setattr(
            sentry_setup, "capture_exception", lambda exc, **kw: flush_reports.append(exc)
        )
        metrics = state.handler(handler.name)
        before = (metrics.write_attempted, metrics.write_count, metrics.lost_rows)

        await handler._safe_flush([("a",), ("b",), ("c",)])

        assert (metrics.write_attempted, metrics.write_count, metrics.lost_rows) == (
            before[0] + 3,
            before[1] + 3,  # the three ticks the database took
            before[2],  # and none counted lost
        )
        assert flush_reports == []  # nothing for the base class to report
        assert len(alert_reports.captured) == 1  # the alert path reported it

    @pytest.mark.parametrize(
        "bad_alert", [False, True], ids=["one-insert-commits", "a-split-commits-the-rest"]
    )
    async def test_write_clock_stays_on_an_interval_ba_alert_write(
        self, handler, alert_db, notified, bad_alert
    ):
        """The clock follows the raw-tick table, the handler's channel write. An alert insert,
        whole or by the split's subsets, is a second table's write and leaves it alone."""
        alerts = _stage(handler, 4)
        chains = [_chain(a) for a in alerts]
        if bad_alert:
            alert_db.bad = {chains[2]}

        failure = await handler._write_alerts_or_split(alerts, set())

        assert (failure is not None) is bad_alert
        assert alert_db.committed == [c for c in chains if c not in alert_db.bad]  # they landed
        assert handler.last_written_at is None

    async def test_write_clock_moves_on_the_raw_ticks_whatever_the_alert_insert_does(
        self, handler, alert_db, alert_reports
    ):
        _stage(handler, 2)

        async def down(_chains: list[str]) -> None:
            raise TimeoutError("command_timeout")

        alert_db.on_alert_call = down

        await handler._safe_flush([("a",), ("b",)])

        assert alert_db.calls  # the alert insert was tried, and failed
        assert handler.last_written_at is not None  # the raw ticks landed

    async def test_a_one_alert_list_that_fails_on_row_data_is_dropped_with_the_plain_inserts_error(
        self, handler, alert_db, notified, alert_reports
    ):
        alert = _alert_row(option_chain="C" * 600)  # a row repr longer than the sample's 500
        handler._pending_alerts = [alert]
        alert_db.bad = {"C" * 600}

        assert await handler._flush([("a",)]) == 1

        assert alert_db.calls == [["C" * 600]]  # the plain insert only: the split makes no call
        assert handler._pending_alerts == []
        assert notified == []
        exc, context = _the_alert_report(alert_reports, handler)
        assert exc is alert_db.raised[0][1]  # the helper has no error of its own for it
        assert context == {
            "alerts": 1,
            "dropped": 1,
            "requeued": 0,
            "trimmed": 0,
            "split_calls": 0,
            "stop_reason": "done",
            "sample": str(alert)[:500],
        }
        assert len(context["sample"]) == 500

    async def test_an_outage_on_the_first_alert_insert_requeues_the_alerts_ahead_of_newer_ones(
        self, handler, alert_db, notified, alert_reports
    ):
        alerts = _stage(handler, 3)
        newer = _alert(9)
        outage = TimeoutError("command_timeout")

        async def down(_chains: list[str]) -> None:
            handler._pending_alerts.append(newer)  # _observe stages a fire mid-insert
            raise outage

        alert_db.on_alert_call = down

        assert await handler._flush([("a",), ("b",)]) == 2

        assert alert_db.calls == [[_chain(a) for a in alerts]]  # an outage is not split
        assert handler._pending_alerts == [*alerts, newer]
        assert notified == []
        exc, context = _the_alert_report(alert_reports, handler)
        assert exc is outage
        assert context == {
            "alerts": 3,
            "dropped": 0,
            "requeued": 3,
            "trimmed": 0,
            "sample": str(alerts[0])[:500],  # the first one put back
        }

    async def test_the_requeued_alerts_keep_the_cap_and_the_newest(
        self, handler, alert_db, alert_reports, monkeypatch
    ):
        monkeypatch.setattr(IntervalBAHandler, "_PENDING_ALERTS_MAX", 3)
        alerts = _stage(handler, 3)
        newer = [_alert(8), _alert(9)]

        async def down(_chains: list[str]) -> None:
            handler._pending_alerts.extend(newer)
            raise TimeoutError("command_timeout")

        alert_db.on_alert_call = down

        await handler._flush([("a",)])

        assert handler._pending_alerts == [alerts[2], *newer]  # the newest three, as before

    @pytest.mark.parametrize(
        ("unwritten", "staged_meanwhile", "requeued", "trimmed"),
        [
            # At the cap exactly: nothing goes.
            (3, 0, 3, 0),
            # Two over: the cap takes the two oldest, both of them alerts being put back.
            (3, 2, 1, 2),
            # Three over, and the unwritten ones are only two: the cap takes both and the
            # oldest of the alerts staged meanwhile. None of those put back is kept.
            (2, 4, 0, 3),
        ],
    )
    async def test_the_alert_report_counts_what_the_cap_kept_and_what_it_trimmed(
        self,
        handler,
        alert_db,
        alert_reports,
        monkeypatch,
        unwritten,
        staged_meanwhile,
        requeued,
        trimmed,
    ):
        monkeypatch.setattr(IntervalBAHandler, "_PENDING_ALERTS_MAX", 3)
        alerts = _stage(handler, unwritten)
        newer = [_alert(100 + n) for n in range(staged_meanwhile)]
        outage = TimeoutError("command_timeout")

        async def down(_chains: list[str]) -> None:
            handler._pending_alerts.extend(newer)  # _observe stages fires mid-insert
            raise outage

        alert_db.on_alert_call = down

        await handler._flush([("a",)])

        assert handler._pending_alerts == [*alerts, *newer][-3:]
        exc, context = _the_alert_report(alert_reports, handler)
        assert exc is outage
        assert context == {
            "alerts": unwritten,
            "dropped": 0,
            "requeued": requeued,
            "trimmed": trimmed,
            "sample": str(alerts[0])[:500],
        }

    @pytest.mark.parametrize("stop", ["outage", "budget", "time", "shutdown"])
    async def test_a_split_that_cannot_finish_requeues_the_unwritten_alerts_in_order(
        self, handler, alert_db, notified, alert_reports, clock, monkeypatch, stop
    ):
        # The full list and the right half fail on the last chain; the left half writes.
        alerts = _stage(handler, 4)
        chains = [_chain(a) for a in alerts]
        alert_db.bad = {chains[3]}
        outage = TimeoutError("command_timeout")

        async def down_on_the_right_half(called: list[str]) -> None:
            if called == chains[2:]:
                raise outage

        async def slow_left_half(called: list[str]) -> None:
            if called == chains[:2]:
                clock.t += base_mod.SPLIT_TIME_LIMIT_S

        async def shutdown_begins_with_the_left_half(called: list[str]) -> None:
            if called == chains[:2]:
                handler._stopping = True

        if stop == "outage":
            alert_db.on_alert_call = down_on_the_right_half
        elif stop == "budget":
            monkeypatch.setattr(base_mod, "SPLIT_CALL_BUDGET", 2)
        elif stop == "time":
            alert_db.on_alert_call = slow_left_half
        else:
            alert_db.on_alert_call = shutdown_begins_with_the_left_half

        assert await handler._flush([("a",)]) == 1

        assert alert_db.committed == chains[:2]  # the left half
        assert notified == chains[:2]  # pushed once, and not put back
        assert handler._pending_alerts == alerts[2:]  # the two unwritten ones, in order
        exc, context = _the_alert_report(alert_reports, handler)
        # The error is the one that stopped the split: the outage, or for the budget the
        # last row-data error before it ran out. A stop with no error of its own (time,
        # shutdown: no sub-call had failed yet) falls back to the first plain insert's.
        if stop == "outage":
            expected_error, split_calls = outage, 2
        elif stop == "budget":
            expected_error, split_calls = alert_db.raised_for(chains[2:]), 2
        else:
            expected_error, split_calls = alert_db.raised_for(chains), 1
        assert exc is expected_error
        assert context == {
            "alerts": 4,
            "dropped": 0,
            "requeued": 2,
            "trimmed": 0,
            "split_calls": split_calls,
            "stop_reason": "error" if stop == "outage" else stop,
            "sample": str(alerts[2])[:500],  # the first one put back
        }

    async def test_a_split_that_drops_an_alert_and_then_stops_on_an_outage_reports_both(
        self, handler, alert_db, notified, alert_reports
    ):
        alerts = _stage(handler, 4)
        chains = [_chain(a) for a in alerts]
        alert_db.bad = {chains[0]}
        outage = TimeoutError("command_timeout")

        async def down_on_the_right_half(called: list[str]) -> None:
            if called == chains[2:]:
                raise outage

        alert_db.on_alert_call = down_on_the_right_half

        await handler._flush([("a",)])

        assert alert_db.committed == [chains[1]]
        assert notified == [chains[1]]
        assert handler._pending_alerts == alerts[2:]
        exc, context = _the_alert_report(alert_reports, handler)
        assert exc is outage  # the stop outranks the first dropped alert's error
        assert context == {
            "alerts": 4,
            "dropped": 1,
            "requeued": 2,
            "trimmed": 0,
            "split_calls": 4,
            "stop_reason": "error",
            "sample": str(alerts[0])[:500],  # the first dropped, not the first put back
        }

    @pytest.mark.parametrize(
        "surfaces_as", [asyncio.CancelledError, asyncpg.InterfaceError], ids=["cancel", "unwind"]
    )
    async def test_a_cancel_during_the_first_alert_insert_requeues_the_alerts_and_reraises(
        self, handler, alert_db, notified, alert_reports, surfaces_as
    ):
        """The drain deadline cancels a flush. asyncpg can unwind a cancelled query as an
        ``InterfaceError``, an ordinary exception: it is still the cancel."""
        alerts = _stage(handler, 2)
        blocked = asyncio.Event()

        async def block(_chains: list[str]) -> None:
            blocked.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                if surfaces_as is asyncpg.InterfaceError:
                    raise asyncpg.InterfaceError("connection is closed") from None
                raise

        alert_db.on_alert_call = block
        flush = asyncio.create_task(handler._flush([("a",)]))
        await asyncio.wait_for(blocked.wait(), timeout=2)
        flush.cancel()

        with pytest.raises(surfaces_as):
            await flush

        assert handler._pending_alerts == alerts
        assert notified == []
        assert alert_reports.captured == []

    @pytest.mark.parametrize(
        "surfaces_as", [asyncio.CancelledError, asyncpg.InterfaceError], ids=["cancel", "unwind"]
    )
    async def test_a_cancel_during_the_split_requeues_only_the_unwritten_alerts_and_reraises(
        self, handler, alert_db, notified, alert_reports, surfaces_as
    ):
        alerts = _stage(handler, 4)
        chains = [_chain(a) for a in alerts]
        alert_db.bad = {chains[3]}
        blocked = asyncio.Event()

        async def block_on_the_right_half(called: list[str]) -> None:
            if called != chains[2:]:
                return
            blocked.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                if surfaces_as is asyncpg.InterfaceError:
                    raise asyncpg.InterfaceError("connection is closed") from None
                raise

        alert_db.on_alert_call = block_on_the_right_half
        flush = asyncio.create_task(handler._flush([("a",)]))
        await asyncio.wait_for(blocked.wait(), timeout=2)
        flush.cancel()

        with pytest.raises(surfaces_as):
            await flush

        assert alert_db.committed == chains[:2]
        assert notified == chains[:2]  # the left half was written and pushed...
        assert handler._pending_alerts == alerts[2:]  # ...so only the rest goes back
        assert alert_reports.captured == []

    @pytest.mark.parametrize(
        ("bad_tick", "ticks_written"),
        [("a", ["b", "c", "d"]), ("c", ["a", "b", "d"])],
        ids=["bad-tick-in-the-first-half", "bad-tick-in-the-second-half"],
    )
    async def test_a_split_over_a_raw_tick_failure_writes_and_notifies_each_alert_once(
        self, handler, alert_db, notified, alert_reports, monkeypatch, bad_tick, ticks_written
    ):
        alerts = _stage(handler, 2)
        chains = [_chain(a) for a in alerts]
        alert_db.bad_raw = {bad_tick}
        flush_reports: list[BaseException] = []
        monkeypatch.setattr(
            sentry_setup, "capture_exception", lambda exc, **kw: flush_reports.append(exc)
        )
        metrics = state.handler(handler.name)
        lost_before = metrics.lost_rows

        await handler._safe_flush([("a",), ("b",), ("c",), ("d",)])

        assert alert_db.raw_committed == ticks_written
        # One alert insert, by the first sub-call that committed its ticks: every sub-call
        # takes the alerts a failed one put back, and one that fails never reaches the insert.
        assert alert_db.calls == [chains]
        assert alert_db.committed == chains
        assert notified == chains
        assert handler._pending_alerts == []
        assert metrics.lost_rows == lost_before + 1  # the bad tick only
        assert len(flush_reports) == 1
        assert alert_reports.captured == []

    async def test_an_alert_split_runs_during_a_raw_tick_cooldown_and_leaves_it_as_it_was(
        self, handler, alert_db, notified, alert_reports
    ):
        until = time.monotonic() + 3_600.0
        handler._split_cooldown_until = until
        alerts = _stage(handler, 3)
        chains = [_chain(a) for a in alerts]
        alert_db.bad = {chains[1]}

        await handler._flush([("a",)])

        assert alert_db.committed == [chains[0], chains[2]]  # the split ran
        assert notified == [chains[0], chains[2]]
        assert handler._split_cooldown_until == until

    @pytest.mark.parametrize("ending", ["every alert dropped", "budget", "time"])
    async def test_an_alert_split_that_would_start_the_raw_tick_cooldown_does_not(
        self, handler, alert_db, alert_reports, clock, monkeypatch, ending
    ):
        alerts = _stage(handler, 4)
        chains = [_chain(a) for a in alerts]
        alert_db.bad = set(chains)
        if ending == "budget":
            monkeypatch.setattr(base_mod, "SPLIT_CALL_BUDGET", 2)
        elif ending == "time":

            async def every_call_takes_the_limit(_chains: list[str]) -> None:
                clock.t += base_mod.SPLIT_TIME_LIMIT_S

            alert_db.on_alert_call = every_call_takes_the_limit

        await handler._flush([("a",)])

        _, context = _the_alert_report(alert_reports, handler)
        assert context["stop_reason"] == {"every alert dropped": "done"}.get(ending, ending)
        assert handler._split_cooldown_until is None
        # Raw-tick splitting is still on: a bad tick costs its own row, not the batch.
        alert_db.bad_raw = {"b"}
        alert_db.raw_committed.clear()
        await handler._safe_flush([("a",), ("b",)])
        assert alert_db.raw_committed == ["a"]

    async def test_a_split_that_writes_every_alert_reports_nothing(
        self, handler, alert_db, notified, alert_reports
    ):
        """The first error did not repeat on any half: nothing was lost, so no capture."""
        alerts = _stage(handler, 4)
        chains = [_chain(a) for a in alerts]

        async def reject_the_whole_list(called: list[str]) -> None:
            if len(called) == 4:
                raise asyncpg.exceptions.DataError("did not repeat on a half")

        alert_db.on_alert_call = reject_the_whole_list

        await handler._flush([("a",)])

        assert alert_db.committed == chains
        assert notified == chains
        assert handler._pending_alerts == []
        assert alert_reports.captured == []
        assert alert_reports.errors == []
        assert alert_reports.infos == [
            (
                "alert flush split recovered",
                {"channel": handler.name, "alerts": 4, "split_calls": 2},
            )
        ]

    def test_a_tiny_underlying_price_is_nulled_at_the_raw_parse_and_the_alert_is_kept(
        self, handler, base_payload, reports
    ):
        """asyncpg's encoder rejects ``Decimal('1E-20000')`` ("exponent is too small"), so
        the raw-tick parse writes NULL for it, as for any nullable value the database
        cannot take. The alert is built from that NULL, so the alert-side bounds check
        has nothing to report (it still guards the row: see ``TestBoundedAlertRow``)."""
        handler._transform(_alert_tick(base_payload, underlying_price="1E-20000"))

        (row,) = handler._pending_alerts
        assert row[_AI["underlying_price"]] is None
        assert reports == []

    async def test_a_tiny_underlying_price_alert_is_committed_with_it_null_and_pushed_once(
        self, handler, base_payload, alert_db, notified, alert_reports
    ):
        handler._transform(_alert_tick(base_payload, underlying_price="1E-20000"))
        (alert,) = handler._pending_alerts

        assert await handler._flush([("a",)]) == 1

        assert alert_db.calls == [[_chain(alert)]]  # one insert: the encoder takes the row
        (committed,) = alert_db.committed_rows
        assert committed[_AI["underlying_price"]] is None
        assert notified == [_chain(alert)]
        assert handler._pending_alerts == []
        assert alert_reports.captured == []

    async def test_an_alert_the_encoder_rejects_but_the_bounds_check_passes_is_isolated(
        self, handler, alert_db, notified, alert_reports
    ):
        """The bounds check looks at the numeric columns only. A lone surrogate in
        ``confluence_tickers`` (TEXT[]) passes it, and asyncpg's text encoder raises
        ``UnicodeEncodeError`` for it, which asyncpg wraps as a ``DataError``, a row-data
        error. Only that alert is lost."""
        alerts = [_alert(0), _alert(1, confluence_tickers=["\ud800"]), _alert(2)]
        chains = [_chain(a) for a in alerts]
        handler._pending_alerts = list(alerts)
        assert interval_ba_mod._out_of_range_columns(alerts[1]) == {}  # the bounds check passes it

        await handler._flush([("a",)])

        assert alert_db.calls == [chains, chains[:1], chains[1:], [chains[1]], [chains[2]]]
        assert alert_db.committed == [chains[0], chains[2]]
        assert notified == [chains[0], chains[2]]
        exc, context = _the_alert_report(alert_reports, handler)
        assert exc is alert_db.raised_for([chains[1]])
        assert isinstance(exc, asyncpg.exceptions.DataError)
        assert isinstance(exc.__cause__, UnicodeEncodeError)
        assert (context["dropped"], context["requeued"]) == (1, 0)
        assert context["sample"] == str(alerts[1])[:500]

    async def test_a_numeric_the_encoder_rejects_on_a_row_staged_without_the_bounds_check_is_isolated(
        self, handler, alert_db, notified, alert_reports
    ):
        """A row staged without ``_bounded_alert_row`` (the check is the only gate) holding
        ``Decimal('1E-20000')`` fails the insert on its numeric encoder: the split drops it."""
        alerts = [_alert(0), _alert(1, underlying_price=Decimal("1E-20000"))]
        chains = [_chain(a) for a in alerts]
        handler._pending_alerts = list(alerts)

        await handler._flush([("a",)])

        assert alert_db.committed == [chains[0]]
        assert notified == [chains[0]]
        exc, context = _the_alert_report(alert_reports, handler)
        assert "exponent is too small" in str(exc.__cause__)
        assert (context["dropped"], context["requeued"]) == (1, 0)

    async def test_three_alerts_the_handler_staged_lose_only_the_one_the_database_rejects(
        self, handler, base_payload, alert_db, notified, alert_reports
    ):
        for strike in (7360, 7365, 7370):
            handler._transform(
                _alert_tick(base_payload, option_chain=f"SPXW260512C{strike:05d}000")
            )
        alerts = list(handler._pending_alerts)
        chains = [_chain(a) for a in alerts]
        assert chains == [f"SPXW260512C{s:05d}000" for s in (7360, 7365, 7370)]
        alert_reports.infos.clear()  # the "alert queued" lines _transform logged
        alert_db.bad = {chains[1]}

        assert await handler._flush([("a",)]) == 1

        assert alert_db.committed == [chains[0], chains[2]]
        assert notified == [chains[0], chains[2]]
        assert handler._pending_alerts == []
        exc, context = _the_alert_report(alert_reports, handler)
        assert exc is alert_db.raised_for([chains[1]])
        assert (context["dropped"], context["requeued"]) == (1, 0)

    # ------------------------------------------------------------------
    # The push after a commit. Nothing that runs once the insert has
    # committed may make the write look failed: a raise there would put the
    # committed alerts back, and the next flush would push them again.
    # ------------------------------------------------------------------
    @pytest.fixture
    def failing_push(self, notified, monkeypatch) -> Callable[..., None]:
        """Make ``build_payload`` or ``schedule_notify`` raise for the chains it names.

        ``fails`` maps a chain to the exception that push raises. The real ``build_payload``
        and the ``notified`` recorder handle every other chain.
        """
        real_build, real_schedule = interval_ba_mod.build_payload, interval_ba_mod.schedule_notify

        def install(*, fails_in: str, fails: dict[str, BaseException]) -> None:
            def build(row, columns, **kwargs):
                if fails_in == "build_payload" and _chain(row) in fails:
                    raise fails[_chain(row)]
                return real_build(row, columns, **kwargs)

            def schedule(payload):
                chain = payload["tag"].removeprefix("interval-ba-")
                if fails_in == "schedule_notify" and chain in fails:
                    raise fails[chain]
                real_schedule(payload)

            monkeypatch.setattr(interval_ba_mod, "build_payload", build)
            monkeypatch.setattr(interval_ba_mod, "schedule_notify", schedule)

        return install

    @pytest.mark.parametrize("fails_in", ["build_payload", "schedule_notify"])
    async def test_a_push_that_fails_after_the_commit_is_reported_and_the_rest_still_push(
        self, handler, alert_db, notified, alert_reports, failing_push, fails_in
    ):
        alerts = _stage(handler, 3)
        chains = [_chain(a) for a in alerts]
        boom = ValueError("the second alert's push")
        failing_push(fails_in=fails_in, fails={chains[1]: boom})

        assert await handler._flush([("a",)]) == 1

        assert alert_db.committed == chains  # the insert stands
        assert notified == [chains[0], chains[2]]  # the other two still pushed
        assert handler._pending_alerts == []  # nothing put back
        ((exc, kwargs),) = alert_reports.captured
        assert exc is boom
        assert kwargs["tags"] == {
            "component": "handler",
            "channel": handler.name,
            "stage": "alert_notify",
        }
        assert kwargs["context"] == {"alerts": 3, "failed": 1, "sample": str(alerts[1])[:500]}
        assert alert_reports.errors == []  # and no "alert flush failed"
        # The next flush has nothing to insert or push.
        await handler._flush([("b",)])
        assert alert_db.calls == [chains]
        assert notified == [chains[0], chains[2]]
        assert len(alert_reports.captured) == 1

    async def test_two_failed_pushes_make_one_report_naming_the_first(
        self, handler, alert_db, notified, alert_reports, failing_push
    ):
        alerts = _stage(handler, 3)
        chains = [_chain(a) for a in alerts]
        first, last = ValueError("first push"), RuntimeError("last push")
        failing_push(fails_in="schedule_notify", fails={chains[0]: first, chains[2]: last})

        await handler._flush([("a",)])

        assert notified == [chains[1]]
        ((exc, kwargs),) = alert_reports.captured
        assert exc is first
        assert kwargs["context"] == {"alerts": 3, "failed": 2, "sample": str(alerts[0])[:500]}

    async def test_a_failed_push_inside_a_split_does_not_stop_it(
        self, handler, alert_db, notified, alert_reports, failing_push
    ):
        alerts = _stage(handler, 4)
        chains = [_chain(a) for a in alerts]
        alert_db.bad = {chains[2]}
        boom = ValueError("the first alert's push")
        failing_push(fails_in="schedule_notify", fails={chains[0]: boom})

        await handler._flush([("a",)])

        assert alert_db.calls == [chains, chains[:2], chains[2:], [chains[2]], [chains[3]]]
        assert alert_db.committed == [chains[0], chains[1], chains[3]]
        assert notified == [chains[1], chains[3]]
        assert [kw["tags"]["stage"] for _, kw in alert_reports.captured] == [
            "alert_notify",
            "alert_flush",
        ]
        notify, flush = alert_reports.captured
        assert notify[0] is boom
        assert notify[1]["context"] == {"alerts": 2, "failed": 1, "sample": str(alerts[0])[:500]}
        assert (flush[1]["context"]["dropped"], flush[1]["context"]["requeued"]) == (1, 0)
        assert handler._pending_alerts == []

    async def test_a_cancel_raised_by_the_push_goes_up_unreported(
        self, handler, alert_db, notified, alert_reports, failing_push
    ):
        alerts = _stage(handler, 3)
        failing_push(fails_in="build_payload", fails={_chain(alerts[1]): asyncio.CancelledError()})

        with pytest.raises(asyncio.CancelledError):
            await handler._flush([("a",)])

        assert alert_reports.captured == []
        # A real cancel cannot land here (the push loop awaits nothing). One that did
        # puts the whole list back, committed alerts too: the retry's insert is a no-op.
        assert handler._pending_alerts == alerts

    async def test_an_ordinary_error_the_push_raises_while_the_task_is_cancelled_goes_up(
        self, handler, alert_db, notified, alert_reports, monkeypatch
    ):
        """A cancel can surface as an ordinary exception (asyncpg's ``InterfaceError`` as it
        unwinds), so an exception seen while the task is being cancelled is the cancel."""
        _stage(handler, 2)

        def cancel_then_fail(row, columns, **kwargs):
            asyncio.current_task().cancel()
            raise ValueError("push unwinding")

        monkeypatch.setattr(interval_ba_mod, "build_payload", cancel_then_fail)
        flush = asyncio.create_task(handler._flush([("a",)]))

        with pytest.raises(ValueError, match="push unwinding"):
            await flush

        assert alert_reports.captured == []

    async def test_the_first_alert_insert_still_runs_once_shutdown_has_begun(
        self, handler, alert_db, notified
    ):
        handler._stopping = True
        alerts = _stage(handler, 2)

        await handler._flush([("a",)])

        assert alert_db.committed == [_chain(a) for a in alerts]
        assert notified == alert_db.committed

    async def test_a_bad_alert_list_is_requeued_unsplit_once_shutdown_has_begun(
        self, handler, alert_db, notified, alert_reports
    ):
        handler._stopping = True
        alerts = _stage(handler, 3)
        chains = [_chain(a) for a in alerts]
        alert_db.bad = {chains[1]}

        await handler._flush([("a",)])

        assert alert_db.calls == [chains]  # the plain insert; the split makes no call
        assert notified == []
        assert handler._pending_alerts == alerts
        exc, context = _the_alert_report(alert_reports, handler)
        assert exc is alert_db.raised_for(chains)
        assert context["stop_reason"] == "shutdown"
        assert (context["dropped"], context["requeued"], context["split_calls"]) == (0, 3, 0)

    async def test_a_row_data_error_on_the_raw_ticks_requeues_the_alerts_and_reraises(
        self, handler, alert_db, notified, alert_reports
    ):
        """The raw-tick write is unchanged: ``_safe_flush`` splits it, not this method."""
        alerts = _stage(handler, 2)
        alert_db.bad_raw = {"a"}

        with pytest.raises(asyncpg.exceptions.DataError, match="invalid input in the ticks"):
            await handler._flush([("a",), ("b",)])

        assert handler._pending_alerts == alerts
        assert alert_db.calls == []
        assert alert_reports.captured == []


# ----------------------------------------------------------------------
# Live settings record — each process writes the detector settings it ran
# with to interval_ba_live_settings, once, from the first flush that can.
# The nightly tape step reads that row to decide whether a day's live
# alerts used the tape rule and which tickers live had switched on.
# ----------------------------------------------------------------------

_SETTINGS_TABLE = "interval_ba_live_settings"
_SETTINGS_COLUMNS = [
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
_ALL_THREE_CHANNELS = "option_trades:SPY,option_trades:SPXW,option_trades:QQQ,flow-alerts"


def _configure_detector(
    monkeypatch,
    *,
    enabled: bool = True,
    tickers_csv: str = "SPY,SPXW,QQQ",
    channels: str = _ALL_THREE_CHANNELS,
) -> None:
    """Settings the live-settings row reads, with values that differ from the defaults."""
    monkeypatch.setattr(settings, "interval_ba_enabled", enabled)
    monkeypatch.setattr(settings, "interval_ba_tickers_csv", tickers_csv)
    monkeypatch.setattr(settings, "ws_channels", channels)
    monkeypatch.setattr(settings, "interval_ba_ratio_threshold", 0.8)
    monkeypatch.setattr(settings, "interval_ba_premium_floor", 300_000)
    monkeypatch.setattr(settings, "interval_ba_window_sec", 600)
    monkeypatch.setattr(settings, "interval_ba_multi_leg_share_max", 0.4)


class _FakeDb:
    """Stands in for ``db.bulk_insert_ignore_conflict``.

    Records every call, and fails the first ``settings_failures`` writes to the
    live-settings table (a table that is not there yet) and the first
    ``raw_failures`` raw-tick writes (a Neon outage that clears).
    """

    def __init__(
        self,
        monkeypatch,
        *,
        settings_failures: int = 0,
        raw_failures: int = 0,
    ) -> None:
        self.calls: list[dict] = []
        self._settings_failures_left = settings_failures
        self._raw_failures_left = raw_failures
        # handlers.interval_ba.db and handlers.option_trades.db are one module.
        monkeypatch.setattr("handlers.interval_ba.db.bulk_insert_ignore_conflict", self)

    async def __call__(self, *, table, columns, rows, conflict_cols):
        self.calls.append(
            {
                "table": table,
                "columns": columns,
                "rows": list(rows),
                "conflict_cols": conflict_cols,
            },
        )
        if table == _SETTINGS_TABLE and self._settings_failures_left > 0:
            self._settings_failures_left -= 1
            raise RuntimeError("simulated settings write failure")
        if table == "ws_option_trades" and self._raw_failures_left > 0:
            self._raw_failures_left -= 1
            raise RuntimeError("simulated raw-tick write failure")
        return len(rows)

    def to(self, table: str) -> list[dict]:
        return [c for c in self.calls if c["table"] == table]


class TestLiveSettingsRecord:
    @pytest.mark.asyncio
    async def test_first_flush_records_live_settings_once(self, monkeypatch):
        """Two handlers, two flushes each: one insert, carrying the settings in force."""
        _configure_detector(monkeypatch)
        db_calls = _FakeDb(monkeypatch)
        spxw = SPXWIntervalBAHandler()
        spy = SPYIntervalBAHandler()

        await spxw._flush([])
        await spy._flush([])
        await spxw._flush([])
        await spy._flush([])

        writes = db_calls.to(_SETTINGS_TABLE)
        assert len(writes) == 1
        assert writes[0]["columns"] == _SETTINGS_COLUMNS
        assert writes[0]["conflict_cols"] == ["booted_at"]
        assert writes[0]["rows"] == [
            (
                interval_ba_mod._PROCESS_STARTED_AT,
                True,
                ["QQQ", "SPXW", "SPY"],
                Decimal("0.8"),
                Decimal(300_000),
                600,
                Decimal("0.4"),
                ["cbmo", "masl", "mctp", "mesl", "mfsl", "mlat", "mlct", "mlet", "mlft"],
                90,
            ),
        ]
        assert interval_ba_mod._settings_recorded is True
        # The raw-tick write is untouched by it: one per flush, four flushes.
        assert len(db_calls.to("ws_option_trades")) == 4

    def test_booted_at_is_one_timezone_aware_instant_for_the_process(self, monkeypatch):
        """R6: the conflict key does not change between attempts."""
        _configure_detector(monkeypatch)
        first = interval_ba_mod._live_settings_row(settings)
        second = interval_ba_mod._live_settings_row(settings)

        assert first[0] == second[0] == interval_ba_mod._PROCESS_STARTED_AT
        assert interval_ba_mod._PROCESS_STARTED_AT.utcoffset() == timedelta(0)

    @pytest.mark.parametrize(
        ("tickers_csv", "channels", "expected"),
        [
            # QQQ is on in the list but its channel is not subscribed: no handler, so off.
            (
                "SPY,SPXW,QQQ",
                "option_trades:SPY,option_trades:SPXW,flow-alerts",
                ["SPXW", "SPY"],
            ),
            # Every channel is subscribed, but the list switches two tickers off.
            ("SPY", _ALL_THREE_CHANNELS, ["SPY"]),
            # Only the option_trades channel of the ticker counts, not any channel naming it.
            (
                "SPY,SPXW,QQQ",
                "net_flow:SPY,gex_strike_expiry:SPXW,option_trades:QQQ",
                ["QQQ"],
            ),
            ("SPY,SPXW,QQQ", "flow-alerts", []),
            # Production's shorthand: it expands to the whole Lottery universe,
            # which holds the three Interval B/A tickers.
            ("SPY,SPXW,QQQ", "option_trades_lottery", ["QQQ", "SPXW", "SPY"]),
            # AAPL is on in the list and its channel is subscribed, but no Interval
            # B/A handler class exists for it, so live never ran it.
            (
                "SPY,AAPL",
                "option_trades:SPY,option_trades:AAPL,flow-alerts",
                ["SPY"],
            ),
        ],
        ids=[
            "channel-missing",
            "list-narrower",
            "option-trades-only",
            "no-channels",
            "lottery-shorthand",
            "no-handler-class",
        ],
    )
    def test_tickers_are_the_sorted_subscribed_enabled_ones(
        self,
        monkeypatch,
        tickers_csv,
        channels,
        expected,
    ):
        _configure_detector(monkeypatch, tickers_csv=tickers_csv, channels=channels)

        row = interval_ba_mod._live_settings_row(settings)

        assert row[_SETTINGS_COLUMNS.index("tickers")] == expected

    @pytest.mark.asyncio
    async def test_settings_are_recorded_even_when_the_detector_is_off(self, monkeypatch):
        """enabled False still gets a row: the nightly job must see the off period too."""
        _configure_detector(monkeypatch, enabled=False)
        db_calls = _FakeDb(monkeypatch)

        await SPXWIntervalBAHandler()._flush([])

        writes = db_calls.to(_SETTINGS_TABLE)
        assert len(writes) == 1
        assert writes[0]["rows"][0][_SETTINGS_COLUMNS.index("enabled")] is False

    @pytest.mark.asyncio
    async def test_a_failed_settings_write_is_reported_once_and_retried_quietly(
        self,
        monkeypatch,
        base_payload,
    ):
        """Three failed writes: one Sentry report, and the detector keeps writing."""
        _configure_detector(monkeypatch)
        db_calls = _FakeDb(monkeypatch, settings_failures=3)
        captured: list[tuple[BaseException, dict]] = []
        monkeypatch.setattr(
            interval_ba_mod,
            "capture_exception",
            lambda exc, **kw: captured.append((exc, kw)),
        )
        handler = SPXWIntervalBAHandler()
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        assert len(handler._pending_alerts) == 1

        # Flush 1 carries the alert; flushes 2 and 3 only try the settings again.
        await handler._flush([])
        assert len(db_calls.to("interval_ba_alerts")) == 1
        assert handler._pending_alerts == []
        await handler._flush([])
        await handler._flush([])

        assert len(db_calls.to(_SETTINGS_TABLE)) == 3
        assert interval_ba_mod._settings_recorded is False
        assert len(captured) == 1
        exc, kwargs = captured[0]
        assert isinstance(exc, RuntimeError)
        assert "simulated settings write failure" in str(exc)
        assert kwargs["tags"]["stage"] == "interval_ba_live_settings"
        # Raw ticks and alerts went through on every one of those flushes.
        assert len(db_calls.to("ws_option_trades")) == 3

        # Flush 4: the write works, so the flag is set; flush 5 does not try again.
        await handler._flush([])
        assert interval_ba_mod._settings_recorded is True
        await handler._flush([])
        assert len(db_calls.to(_SETTINGS_TABLE)) == 4
        assert len(captured) == 1
        # Every attempt carried the same conflict key.
        assert len({c["rows"][0][0] for c in db_calls.to(_SETTINGS_TABLE)}) == 1

    @pytest.mark.asyncio
    async def test_the_settings_write_follows_the_raw_tick_write(self, monkeypatch):
        """A flush whose raw-tick write fails does not also try the settings write.

        With the database down that is one retry budget spent per flush, not two,
        and the record is written by the first flush that gets past the raw ticks.
        """
        _configure_detector(monkeypatch)
        db_calls = _FakeDb(monkeypatch, raw_failures=1)
        handler = SPXWIntervalBAHandler()

        with pytest.raises(RuntimeError, match="simulated raw-tick write failure"):
            await handler._flush([])
        assert db_calls.to(_SETTINGS_TABLE) == []
        assert interval_ba_mod._settings_recorded is False

        await handler._flush([])
        assert len(db_calls.to(_SETTINGS_TABLE)) == 1
        assert interval_ba_mod._settings_recorded is True

    @pytest.mark.asyncio
    async def test_two_handlers_that_both_fail_report_once(self, monkeypatch):
        """The report flag belongs to the process, not to a handler."""
        _configure_detector(monkeypatch)
        db_calls = _FakeDb(monkeypatch, settings_failures=2)
        captured: list[BaseException] = []
        monkeypatch.setattr(
            interval_ba_mod,
            "capture_exception",
            lambda exc, **kw: captured.append(exc),
        )

        await SPXWIntervalBAHandler()._flush([])
        await SPYIntervalBAHandler()._flush([])

        assert len(db_calls.to(_SETTINGS_TABLE)) == 2
        assert len(captured) == 1
        assert interval_ba_mod._settings_recorded is False

    @pytest.mark.asyncio
    async def test_a_row_that_cannot_be_built_is_reported_once_and_the_flush_goes_on(
        self,
        monkeypatch,
    ):
        """A bug in building the row is a settings failure too, never a flush failure."""
        _configure_detector(monkeypatch)
        db_calls = _FakeDb(monkeypatch)
        captured: list[BaseException] = []
        monkeypatch.setattr(
            interval_ba_mod,
            "capture_exception",
            lambda exc, **kw: captured.append(exc),
        )

        def broken_row(_settings):
            raise ValueError("cannot build the settings row")

        monkeypatch.setattr(interval_ba_mod, "_live_settings_row", broken_row)
        handler = SPXWIntervalBAHandler()

        await handler._flush([])
        await handler._flush([])

        assert len(captured) == 1
        assert isinstance(captured[0], ValueError)
        assert db_calls.to(_SETTINGS_TABLE) == []
        assert len(db_calls.to("ws_option_trades")) == 2
        assert interval_ba_mod._settings_recorded is False

    @pytest.mark.asyncio
    async def test_a_cancel_that_surfaces_as_an_interface_error_is_not_swallowed(
        self,
        monkeypatch,
        base_payload,
    ):
        """The drain deadline cancels a flush; asyncpg can unwind that as InterfaceError.

        That is an ordinary Exception, but it is the cancel, not a failed settings
        write: swallowing it would let the flush go on to the alert insert and the
        push after the drain reported its rows lost, and would spend the one Sentry
        report. It must reach the caller, with nothing written after it and the
        alert rows put back for the retry.
        """
        _configure_detector(monkeypatch)
        calls: list[str] = []
        in_settings_write = asyncio.Event()

        async def cancelled_in_settings_write(*, table, columns, rows, conflict_cols):
            calls.append(table)
            if table == _SETTINGS_TABLE:
                in_settings_write.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    raise asyncpg.InterfaceError("connection is closed") from None
            return len(rows)

        monkeypatch.setattr(
            "handlers.interval_ba.db.bulk_insert_ignore_conflict",
            cancelled_in_settings_write,
        )
        captured: list[BaseException] = []
        monkeypatch.setattr(
            interval_ba_mod,
            "capture_exception",
            lambda exc, **kw: captured.append(exc),
        )
        handler = SPXWIntervalBAHandler()
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        staged = list(handler._pending_alerts)
        assert len(staged) == 1

        flush = asyncio.create_task(handler._flush([]))
        # Bounded: a flush that never reaches the settings write fails here instead
        # of hanging the run.
        await asyncio.wait_for(in_settings_write.wait(), timeout=2)
        flush.cancel()
        with pytest.raises(asyncpg.InterfaceError):
            await flush

        # Raw ticks go first; nothing after the settings write ran (no alert insert).
        assert calls == ["ws_option_trades", _SETTINGS_TABLE]
        assert captured == []
        assert interval_ba_mod._settings_recorded is False
        assert interval_ba_mod._settings_failure_reported is False
        assert handler._pending_alerts == staged


# ----------------------------------------------------------------------
# Phase 4 push gate — settings.interval_ba_push_confluence_only flips
# whether solo fires reach schedule_notify. DB write is unaffected.
# ----------------------------------------------------------------------


class TestPushConfluenceOnlyGate:
    @pytest.mark.asyncio
    async def test_solo_alert_skips_notify_when_confluence_only_on(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        """With confluence_only=True (default), a solo fire writes to
        the DB but doesn't reach schedule_notify."""
        from config import settings

        handler._enabled = True
        monkeypatch.setattr(settings, "interval_ba_push_confluence_only", True)
        # Stage one alert. No partners → confluence_tickers stays [].
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        assert len(handler._pending_alerts) == 1

        # No-op DB write so the flush completes cleanly.
        async def noop_bulk_insert(**_kwargs):
            return 1

        monkeypatch.setattr(
            "handlers.option_trades.db.bulk_insert_ignore_conflict",
            noop_bulk_insert,
        )
        monkeypatch.setattr(
            "handlers.interval_ba.db.bulk_insert_ignore_conflict",
            noop_bulk_insert,
        )

        notify_calls: list[dict] = []
        monkeypatch.setattr(
            "handlers.interval_ba.schedule_notify",
            lambda p: notify_calls.append(p),
        )

        await handler._flush([])
        assert notify_calls == []

    @pytest.mark.asyncio
    async def test_partnered_alert_pushes_when_confluence_only_on(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        """A SPXW fire that follows a SPY same-direction fire within
        the confluence window DOES reach schedule_notify."""
        from config import settings

        monkeypatch.setattr(settings, "interval_ba_push_confluence_only", True)

        # Step 1: SPY fires first to seed the recent_fires registry.
        # This goes through the normal _observe but bypasses the SPY
        # handler's own enable gate (we're using the SPXW handler's
        # registry visibility — same module-level state).
        spy_handler = SPYIntervalBAHandler()
        spy_handler._enabled = True
        spy_handler._transform(
            _payload(
                base_payload,
                underlying_symbol="SPY",
                chain="SPY260512C00580000",
                executed_at_ms=_BUCKET_ANCHOR_MS + 50_000,
                price="2.50",
                size=1200,
                tags=["ask_side", "bullish"],
            ),
        )
        assert len(spy_handler._pending_alerts) == 1

        # Step 2: SPXW fires (the test's `handler` fixture is SPXW).
        # Should see SPY in its confluence_tickers.
        handler._enabled = True
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        assert len(handler._pending_alerts) == 1
        idx = {n: i for i, n in enumerate(_ALERT_COLUMNS)}
        assert handler._pending_alerts[0][idx["confluence_tickers"]] == ["SPY"]

        async def noop_bulk_insert(**_kwargs):
            return 1

        monkeypatch.setattr(
            "handlers.option_trades.db.bulk_insert_ignore_conflict",
            noop_bulk_insert,
        )
        monkeypatch.setattr(
            "handlers.interval_ba.db.bulk_insert_ignore_conflict",
            noop_bulk_insert,
        )

        notify_calls: list[dict] = []
        monkeypatch.setattr(
            "handlers.interval_ba.schedule_notify",
            lambda p: notify_calls.append(p),
        )

        await handler._flush([])
        assert len(notify_calls) == 1
        assert "+SPY" in notify_calls[0]["title"]

    @pytest.mark.asyncio
    async def test_solo_alert_pushes_when_confluence_only_off(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        """Backward-compat path: confluence_only=False restores
        pre-Phase-4 behavior — every alert fires a push."""
        from config import settings

        handler._enabled = True
        monkeypatch.setattr(
            settings,
            "interval_ba_push_confluence_only",
            False,
        )
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        assert len(handler._pending_alerts) == 1

        async def noop_bulk_insert(**_kwargs):
            return 1

        monkeypatch.setattr(
            "handlers.option_trades.db.bulk_insert_ignore_conflict",
            noop_bulk_insert,
        )
        monkeypatch.setattr(
            "handlers.interval_ba.db.bulk_insert_ignore_conflict",
            noop_bulk_insert,
        )

        notify_calls: list[dict] = []
        monkeypatch.setattr(
            "handlers.interval_ba.schedule_notify",
            lambda p: notify_calls.append(p),
        )

        await handler._flush([])
        assert len(notify_calls) == 1
        assert "+" not in notify_calls[0]["title"]


# ----------------------------------------------------------------------
# Helpers — _ct_date_from_utc, _has_flag
# ----------------------------------------------------------------------


class TestHelpers:
    def test_ct_date_evening_utc_maps_to_same_ct_date(self):
        # 2026-05-12 22:30 UTC = 17:30 CDT → 2026-05-12
        ts = datetime(2026, 5, 12, 22, 30, tzinfo=UTC)
        assert _ct_date_from_utc(ts) == date(2026, 5, 12)

    def test_ct_date_handles_dst(self):
        # 2026-01-15 06:00 UTC = 00:00 CST → 2026-01-15
        ts = datetime(2026, 1, 15, 6, 0, tzinfo=UTC)
        assert _ct_date_from_utc(ts) == date(2026, 1, 15)

    def test_ct_date_overnight_utc_rolls_back_to_prior_ct_date(self):
        # 2026-05-13 02:00 UTC = 21:00 CDT prev day → 2026-05-12
        ts = datetime(2026, 5, 13, 2, 0, tzinfo=UTC)
        assert _ct_date_from_utc(ts) == date(2026, 5, 12)

    @pytest.mark.parametrize(
        "flags,name,expected",
        [
            (None, "intermarket_sweep", False),
            ("x", "intermarket_sweep", False),
            ("intermarket_sweep", "intermarket_sweep", False),  # str, not a list
            ([], "intermarket_sweep", False),
            (["a"], "intermarket_sweep", False),
            (["intermarket_sweep"], "intermarket_sweep", True),
            (["intermarket_sweep", "futures_floor"], "futures_floor", True),
            (["futures_floor"], "intermarket_sweep", False),
        ],
    )
    def test_has_flag(self, flags, name, expected):
        assert _has_flag(flags, name) is expected


# ----------------------------------------------------------------------
# Bucket-floor sanity — make sure the wall-clock alignment matches the
# UW Periscope 5-min UI bucket boundaries (00, 05, 10, 15 past the hour).
# ----------------------------------------------------------------------


class TestBucketFloor:
    @pytest.mark.parametrize(
        "ms,expected_minute",
        [
            (_BUCKET_ANCHOR_MS, 5),  # exactly on boundary
            (_BUCKET_ANCHOR_MS + 1_000, 5),  # +1s
            (_BUCKET_ANCHOR_MS + 299_000, 5),  # bucket end - 1s
            (_BUCKET_ANCHOR_MS + 300_000, 10),  # next bucket start
        ],
    )
    def test_bucket_epoch_aligns_to_5min_boundary(
        self,
        handler,
        ms,
        expected_minute,
    ):
        ts = datetime.fromtimestamp(ms / 1000.0, tz=UTC)
        bucket_epoch = handler._bucket_epoch(ts)
        bucket_dt = datetime.fromtimestamp(bucket_epoch, tz=UTC)
        # The boundary minute (in UTC, since 5min divides evenly into
        # the hour) must match — 17:05 → 5, 17:10 → 10, etc.
        assert bucket_dt.minute == expected_minute
        assert bucket_dt.second == 0
        # And the bucket starts at or before the tick.
        assert bucket_epoch * 1000 <= ms

    def test_bucket_size_matches_window_seconds(self, handler):
        anchor = datetime(2026, 5, 12, 17, 5, 0, tzinfo=UTC)
        next_bucket = anchor + timedelta(seconds=_BUCKET_SECONDS)
        assert handler._bucket_epoch(next_bucket) - handler._bucket_epoch(anchor) == _BUCKET_SECONDS


# ----------------------------------------------------------------------
# Channel routing — make sure option_trades:SPXW resolves to the new
# subclass while every other option_trades:<TICKER> stays on the base.
# ----------------------------------------------------------------------


class TestChannelRouting:
    def test_spy_routes_to_interval_ba_handler(self):
        from channel_registry import handler_class_for_channel
        from handlers.option_trades import OptionTradesHandler

        cls = handler_class_for_channel("option_trades:SPY")
        assert cls is SPYIntervalBAHandler
        assert issubclass(cls, OptionTradesHandler)

    def test_spxw_routes_to_interval_ba_handler(self):
        from channel_registry import handler_class_for_channel
        from handlers.option_trades import OptionTradesHandler

        cls = handler_class_for_channel("option_trades:SPXW")
        assert cls is SPXWIntervalBAHandler
        # Sanity: still a subclass of the base, so the inheritance
        # chain that supplies raw-tick writes is intact.
        assert issubclass(cls, OptionTradesHandler)

    def test_qqq_routes_to_interval_ba_handler(self):
        from channel_registry import handler_class_for_channel
        from handlers.option_trades import OptionTradesHandler

        cls = handler_class_for_channel("option_trades:QQQ")
        assert cls is QQQIntervalBAHandler
        assert issubclass(cls, OptionTradesHandler)

    def test_other_option_trades_tickers_still_use_base(self):
        """Single-name tickers (not the SPY/SPXW/QQQ trio) route to the
        base OptionTradesHandler — raw-tick capture only, no alerting."""
        from channel_registry import handler_class_for_channel
        from handlers.option_trades import OptionTradesHandler

        for ticker in ("TSLA", "AAPL", "NVDA", "IWM"):
            cls = handler_class_for_channel(f"option_trades:{ticker}")
            assert cls is OptionTradesHandler, (
                f"option_trades:{ticker} should map to OptionTradesHandler, got {cls.__name__}"
            )

    def test_all_three_interval_ba_channel_tokens_are_known(self):
        """Each of the three is registered exact, so
        Settings._validate_channels_known accepts the bare tokens
        without exercising the prefix path."""
        from channel_registry import is_known_channel_token

        for tok in (
            "option_trades:SPY",
            "option_trades:SPXW",
            "option_trades:QQQ",
        ):
            assert is_known_channel_token(tok), tok


# ----------------------------------------------------------------------
# Out-of-order tick handling — UW WS can replay up to ~1 window of
# late ticks on reconnect. A stale tick must not wipe a fresh bucket.
# ----------------------------------------------------------------------


class TestOutOfOrderTicks:
    def test_late_tick_from_prior_bucket_does_not_wipe_current(
        self,
        handler,
        base_payload,
    ):
        # Bucket A: one big ASK that crosses the threshold → fires.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        assert len(handler._pending_alerts) == 1

        # Move into bucket B: $130K ASK (under floor on its own).
        bucket_b = _BUCKET_ANCHOR_MS + (_BUCKET_SECONDS * 1000)
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=bucket_b + 30_000,
                price="1.30",
                size=1000,
            ),
        )
        # Late-arriving tick from bucket A — already-fired buckets are
        # short-circuited via the dedupe set, so the late tick is
        # discarded without touching either bucket's deque. The bug
        # we guard against here is bucket B getting wiped or merged
        # with bucket-A ticks; bucket A's deque is irrelevant once
        # the alert has fired.
        handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 90_000,  # bucket A
                price="4.60",
                size=200,
            ),
        )

        # Bucket B aggregate must still only see the one $130K tick,
        # not be contaminated by the late bucket-A $92K.
        chain = "SPXW260512C07360000"
        bucket_b_epoch = bucket_b // 1000
        bucket_b_deque = handler._ticks[chain][bucket_b_epoch]
        assert len(bucket_b_deque) == 1
        assert bucket_b_deque[0].premium == Decimal("130000")

        # Bucket A's deque is unchanged from when it fired (the late
        # tick was dropped on the dedupe check).
        bucket_a_epoch = _BUCKET_ANCHOR_MS // 1000
        bucket_a_deque = handler._ticks[chain][bucket_a_epoch]
        assert len(bucket_a_deque) == 1
        # _fired still records bucket A as alerted.
        assert (chain, bucket_a_epoch) in handler._fired

    def test_two_contracts_interleaved_stay_independent(
        self,
        handler,
        base_payload,
    ):
        """Trades on 7360c and 7370c in the same bucket don't cross-pollute."""
        # $260K ASK on 7360c → fires.
        handler._transform(
            _payload(
                base_payload,
                chain="SPXW260512C07360000",
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="2.60",
                size=1000,
            ),
        )
        # $130K ASK on 7370c → under floor alone.
        handler._transform(
            _payload(
                base_payload,
                chain="SPXW260512C07370000",
                executed_at_ms=_BUCKET_ANCHOR_MS + 65_000,
                price="1.30",
                size=1000,
            ),
        )
        # Another $130K ASK on 7370c → now $260K total on that strike,
        # crosses its own floor.
        handler._transform(
            _payload(
                base_payload,
                chain="SPXW260512C07370000",
                executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
                price="1.30",
                size=1000,
            ),
        )
        # Two distinct alerts, one per contract.
        chains = [a[_AI["option_chain"]] for a in handler._pending_alerts]
        assert chains == [
            "SPXW260512C07360000",
            "SPXW260512C07370000",
        ]

    def test_stale_buckets_pruned_per_contract(self, handler, base_payload):
        """Buckets older than _BUCKETS_TO_KEEP are evicted from memory."""
        # Drop a tick in 4 distinct buckets — only the most recent
        # _BUCKETS_TO_KEEP (=3) should survive.
        for i in range(handler._BUCKETS_TO_KEEP + 1):
            handler._transform(
                _payload(
                    base_payload,
                    executed_at_ms=(_BUCKET_ANCHOR_MS + i * _BUCKET_SECONDS * 1000 + 10_000),
                    price="0.10",  # tiny; never crosses threshold
                    size=1,
                ),
            )
        chain_buckets = handler._ticks["SPXW260512C07360000"]
        assert len(chain_buckets) == handler._BUCKETS_TO_KEEP


# ----------------------------------------------------------------------
# Late and pre-start ticks: a tick is judged only on a bucket this handler has
# watched from its start. Spec: docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md
# (S4). Before this, a late tick for a pruned bucket recreated it holding that one
# tick, and a $300,000 ask print in a bucket whose real ratio was 37.5% fired at 100%.
# ----------------------------------------------------------------------

_CT = ZoneInfo("America/Chicago")
_ANCHOR_EPOCH = _BUCKET_ANCHOR_MS // 1000


def _bucket_ms(index: int, offset_s: int = 10) -> int:
    """Epoch ms ``offset_s`` into the bucket ``index`` windows after the anchor's."""
    return _BUCKET_ANCHOR_MS + index * _BUCKET_SECONDS * 1000 + offset_s * 1000


def _bucket_epoch(index: int) -> int:
    return _ANCHOR_EPOCH + index * _BUCKET_SECONDS


def _ct_stamp(
    hour: int, minute: int, second: int = 0, *, millis: int = 0, day: int = 12
) -> datetime:
    """A moment on 2026-05-12 (``day`` to change it) at the given Central time."""
    return datetime(2026, 5, day, hour, minute, second, millis * 1000, tzinfo=_CT)


def _epoch_ms(moment: datetime) -> int:
    return int(moment.timestamp() * 1000)


def _print(base: dict, ms: int, dollars: int, *, side: str = "ask_side") -> dict:
    """One print on the anchor's chain: ``dollars`` of premium (1,000 contracts x 100)."""
    return _payload(
        base,
        chain=_CHAIN_A,
        executed_at_ms=ms,
        price=f"{dollars / 100_000:.2f}",
        size=1000,
        tags=[side],
    )


class TestLateTicks:
    def test_late_tick_for_a_pruned_bucket_does_not_fire(self, handler, base_payload):
        """The probe's case. Bucket A held a $500,000 mid print (ratio 0%), then three
        windows of tiny ticks pruned it. A late $300,000 ask print for A used to recreate
        A holding only itself and fire at 100%, where the whole bucket was 37.5%."""
        handler._transform(_print(base_payload, _bucket_ms(0), 500_000, side="mid_side"))
        for index in (1, 2, 3):
            handler._transform(_tiny_tick(base_payload, _CHAIN_A, index))
        assert _bucket_epoch(0) not in handler._ticks[_CHAIN_A]  # pruned, as the premise needs

        row = handler._transform(_print(base_payload, _bucket_ms(0, 50), 300_000))

        assert row is not None
        assert handler._pending_alerts == []
        assert handler.late_ticks_skipped == 1
        assert _bucket_epoch(0) not in handler._ticks[_CHAIN_A]

    def test_late_tick_does_not_recreate_a_bucket_in_a_sparse_chain(self, handler, base_payload):
        """A, +1, +2, +3, +6: the prunes leave only +6, so the chain holds one bucket and the
        prune cannot run on the next one. A late tick for A used to recreate A and stay."""
        for index in (0, 1, 2, 3, 6):
            handler._transform(_tiny_tick(base_payload, _CHAIN_A, index))
        assert set(handler._ticks[_CHAIN_A]) == {_bucket_epoch(6)}

        handler._transform(_print(base_payload, _bucket_ms(0, 50), 300_000))

        assert handler._pending_alerts == []
        assert _bucket_epoch(0) not in handler._ticks[_CHAIN_A]
        assert handler.late_ticks_skipped == 1

    def test_late_tick_for_a_bucket_never_held_does_not_fire(self, handler, base_payload):
        handler._transform(_tiny_tick(base_payload, _CHAIN_A, 5))  # the chain holds only B

        handler._transform(_print(base_payload, _bucket_ms(5) - 900_000, 1_000_000))

        assert handler._pending_alerts == []
        assert set(handler._ticks[_CHAIN_A]) == {_bucket_epoch(5)}
        assert handler.late_ticks_skipped == 1

    def test_late_tick_for_a_held_bucket_below_the_cutoff_is_judged(self, handler, base_payload):
        """A sparse chain whose prune never ran still holds B - 900 s: a late tick for it is
        judged with that bucket's earlier ticks, as before."""
        handler._transform(_print(base_payload, _bucket_ms(2), 200_000))  # under the floor
        handler._transform(_tiny_tick(base_payload, _CHAIN_A, 5))
        assert set(handler._ticks[_CHAIN_A]) == {_bucket_epoch(2), _bucket_epoch(5)}
        assert handler._pending_alerts == []

        handler._transform(_print(base_payload, _bucket_ms(2, 50), 200_000))

        assert len(handler._pending_alerts) == 1
        assert handler._pending_alerts[0][_AI["trade_count"]] == 2
        assert handler.late_ticks_skipped == 0

    @pytest.mark.parametrize("behind_s", [300, 600], ids=["B-300s", "B-600s-the-cutoff"])
    def test_tick_not_held_at_the_cutoff_or_above_is_judged(self, handler, base_payload, behind_s):
        """The cutoff is B - 600 s and 'older than' is a strict <, as the prune uses."""
        handler._transform(_tiny_tick(base_payload, _CHAIN_A, 5))  # the chain holds only B

        handler._transform(_print(base_payload, _bucket_ms(5) - behind_s * 1000, 300_000))

        assert len(handler._pending_alerts) == 1
        assert handler.late_ticks_skipped == 0

    def test_future_stamped_tick_does_not_skip_an_on_time_tick(self, handler, base_payload):
        """A tick stamped one window ahead (within the future-skew allowance) moves the newest
        bucket to B+1, which puts B at the cutoff's edge, still judged."""
        handler._transform(_tiny_tick(base_payload, _CHAIN_A, 6))

        handler._transform(_print(base_payload, _bucket_ms(5), 300_000))

        assert len(handler._pending_alerts) == 1
        assert handler.late_ticks_skipped == 0

    def test_skipped_tick_still_returns_its_row(self, handler, base_payload):
        """The raw tick is written whatever ``_observe`` decided."""
        handler._transform(_tiny_tick(base_payload, _CHAIN_A, 5))
        late = _print(base_payload, _bucket_ms(5) - 900_000, 300_000)

        row = handler._transform(late)

        assert handler.late_ticks_skipped == 1
        assert row is not None
        assert str(row[interval_ba_mod._C["ws_trade_id"]]) == late["id"]

    def test_a_skipped_tick_is_logged_through_the_throttle(
        self, handler, base_payload, monkeypatch, service_log_records
    ):
        monkeypatch.setattr(interval_ba_mod, "rate_limited_log", RateLimitedLogger())
        handler._transform(_tiny_tick(base_payload, _CHAIN_A, 5))

        handler._transform(_print(base_payload, _bucket_ms(5) - 900_000, 300_000))
        handler._transform(_print(base_payload, _bucket_ms(4) - 900_000, 300_000))

        assert handler.late_ticks_skipped == 2  # counted every time ...
        (record,) = [
            r for r in service_log_records if getattr(r, "kind", "") == "late_tick_skipped"
        ]
        assert record.levelname == "WARNING"  # ... logged once in the window
        assert record.scope == "interval_ba"
        assert record.channel == handler.name
        assert record.option_chain == _CHAIN_A
        assert record.bucket_start_epoch == _bucket_epoch(5) - 900
        assert record.newest_bucket_epoch == _bucket_epoch(5)

    def test_each_ticker_gets_its_own_throttle_window(
        self, handler, base_payload, monkeypatch, service_log_records
    ):
        """The three handlers share one throttled logger. SPY's first skip logs even when
        SPXW's already did in the same window; a second SPXW skip in it does not."""
        monkeypatch.setattr(interval_ba_mod, "rate_limited_log", RateLimitedLogger())
        spy = SPYIntervalBAHandler()
        spy_chain = "SPY260512C00580000"
        handler._transform(_tiny_tick(base_payload, _CHAIN_A, 5))
        spy._transform(
            _payload(
                base_payload,
                underlying_symbol="SPY",
                chain=spy_chain,
                executed_at_ms=_bucket_ms(5),
                price="0.10",
                size=1,
            )
        )
        late_ms = _bucket_ms(5) - 900_000

        handler._transform(_print(base_payload, late_ms, 300_000))
        spy._transform(
            _payload(
                base_payload,
                underlying_symbol="SPY",
                chain=spy_chain,
                executed_at_ms=late_ms,
                price="2.50",
                size=1200,
                tags=["ask_side"],
            )
        )
        handler._transform(_print(base_payload, late_ms, 300_000))

        assert (handler.late_ticks_skipped, spy.late_ticks_skipped) == (2, 1)
        logged = [r for r in service_log_records if getattr(r, "kind", "") == "late_tick_skipped"]
        assert sorted(r.channel for r in logged) == [handler.name, spy.name]

    # A handler judges a bucket only if it began at or after its channel's join was
    # acked: a restart leaves ``_ticks`` empty, so the bucket in progress would hold
    # only what came after the start.

    def test_bucket_begun_before_the_ack_is_not_judged(
        self, handler, base_payload, service_log_records
    ):
        acked = _ct_stamp(10, 7, 15).astimezone(UTC)  # the router stores UTC
        state.channel(handler.name).subscribed_at = acked

        handler._transform(_print(base_payload, _epoch_ms(_ct_stamp(10, 8)), 300_000))
        assert handler._pending_alerts == []  # the 10:05 bucket began before the ack
        handler._transform(_print(base_payload, _epoch_ms(_ct_stamp(10, 11)), 300_000))
        assert len(handler._pending_alerts) == 1  # the 10:10 bucket did not

        assert handler.late_ticks_skipped == 0  # a pre-start skip is not a late tick
        (start,) = [
            r for r in service_log_records if r.getMessage() == "interval_ba judging starts"
        ]
        assert start.levelname == "INFO"
        assert start.channel == handler.name
        assert start.source == "ack"
        assert start.watching_since == acked.isoformat()

    def test_pre_start_tick_builds_no_bucket_and_still_returns_its_row(self, handler, base_payload):
        state.channel(handler.name).subscribed_at = _ct_stamp(10, 7, 15)

        row = handler._transform(_print(base_payload, _epoch_ms(_ct_stamp(10, 8)), 300_000))

        assert row is not None  # the raw tick still reaches the batch
        assert handler._ticks == {}  # but no bucket is built for it

    def test_opening_bucket_is_judged_after_an_evening_ack(
        self, handler, base_payload, monkeypatch, service_log_records
    ):
        """SPY and QQQ options print nothing from 15:15 CT until their 06:30 CT pre-market
        session. The ack came the evening before, so the morning's first bucket began after it
        and is judged; this test uses an 08:30 first tick.

        The wall clock is set to 08:30:00.3, just after the tick's stamp (08:30:00.2): a tick
        arrives a moment after its stamp, and an anchor taken from the clock at the first tick
        would put the 08:30 bucket (which began at 08:30:00) before the start and skip it, every
        morning after an evening deploy. Under the suite's default pin (2000-01-01) the clock
        would also judge it, so this test sets the clock itself.
        """
        state.channel(handler.name).subscribed_at = _ct_stamp(15, 35, day=11).astimezone(UTC)
        monkeypatch.setattr(
            interval_ba_mod, "_now", lambda: _ct_stamp(8, 30, 0, millis=300).astimezone(UTC)
        )

        handler._transform(
            _print(base_payload, _epoch_ms(_ct_stamp(8, 30, 0, millis=200)), 300_000)
        )

        assert len(handler._pending_alerts) == 1
        (start,) = [
            r for r in service_log_records if r.getMessage() == "interval_ba judging starts"
        ]
        assert start.source == "ack"

    def test_no_ack_falls_back_to_the_first_tick_clock(
        self, handler, base_payload, monkeypatch, service_log_records
    ):
        monkeypatch.setattr(interval_ba_mod, "_now", lambda: _ct_stamp(10, 7, 15).astimezone(UTC))
        assert handler.name not in state.channels

        handler._transform(_print(base_payload, _epoch_ms(_ct_stamp(10, 8)), 300_000))
        assert handler._pending_alerts == []  # the 10:05 bucket began before the first tick's clock
        handler._transform(_print(base_payload, _epoch_ms(_ct_stamp(10, 11)), 300_000))
        assert len(handler._pending_alerts) == 1

        assert handler.name not in state.channels  # read with .get: no entry made
        (start,) = [
            r for r in service_log_records if r.getMessage() == "interval_ba judging starts"
        ]
        assert start.source == "first_tick"

    def test_a_channel_entry_with_no_ack_time_falls_back_too(
        self, handler, base_payload, monkeypatch
    ):
        """``main`` pre-registers every channel as unsubscribed at boot, so an entry can
        exist with no ack time."""
        state.channel(handler.name).subscribed = False
        monkeypatch.setattr(interval_ba_mod, "_now", lambda: _ct_stamp(10, 7, 15).astimezone(UTC))

        handler._transform(_print(base_payload, _epoch_ms(_ct_stamp(10, 8)), 300_000))

        assert handler._pending_alerts == []

    def test_the_anchor_is_read_once_at_the_first_tick(self, handler, base_payload):
        """A later ack (a reconnect) does not move a running handler's anchor."""
        state.channel(handler.name).subscribed_at = _ct_stamp(10, 7, 15)
        handler._transform(
            _payload(
                base_payload,
                chain=_CHAIN_A,
                executed_at_ms=_epoch_ms(_ct_stamp(10, 12)),
                price="0.10",
                size=1,
            )
        )
        state.channel(handler.name).subscribed_at = _ct_stamp(14, 0)

        # Same 10:10 bucket: judged, because the anchor is still 10:07:15.
        handler._transform(_print(base_payload, _epoch_ms(_ct_stamp(10, 13)), 300_000))

        assert len(handler._pending_alerts) == 1

    def test_judging_starts_is_logged_once(self, handler, base_payload, service_log_records):
        for index in (0, 1, 2):
            handler._transform(_tiny_tick(base_payload, _CHAIN_A, index))

        starts = [r for r in service_log_records if r.getMessage() == "interval_ba judging starts"]
        assert len(starts) == 1


# ----------------------------------------------------------------------
# Defensive: a bug in the rolling-state side-effect must not poison
# the raw-tick write path. _transform must still return the row.
# ----------------------------------------------------------------------


class TestObserveSwallow:
    def test_transform_returns_row_when_observe_raises(
        self,
        handler,
        base_payload,
        monkeypatch,
    ):
        # Force _observe to raise — _transform must still return the
        # row built by the inherited OptionTradesHandler._transform so
        # the raw-tick batch keeps flowing into ws_option_trades.
        def boom(self, payload, row):
            raise RuntimeError("simulated _observe bug")

        monkeypatch.setattr(
            SPXWIntervalBAHandler,
            "_observe",
            boom,
        )
        row = handler._transform(
            _payload(
                base_payload,
                executed_at_ms=_BUCKET_ANCHOR_MS + 60_000,
                price="4.60",
                size=888,
            ),
        )
        assert row is not None
        # Still got a valid raw-tick row — option_chain at known index.
        from handlers.option_trades import _COLUMNS as _RAW_COLS

        raw_idx = {n: i for i, n in enumerate(_RAW_COLS)}
        assert row[raw_idx["option_chain"]] == "SPXW260512C07360000"

    def test_observe_failures_send_ten_events_a_window(
        self, handler, base_payload, monkeypatch, captured_exceptions
    ):
        """A tick shape ``_observe`` cannot take fails on every tick, which would send an
        event per tick. The report is throttled per handler; the raw ticks all go on."""

        def boom(self, payload, row):
            raise RuntimeError("simulated _observe bug")

        monkeypatch.setattr(SPXWIntervalBAHandler, "_observe", boom)
        payload = _payload(
            base_payload, executed_at_ms=_BUCKET_ANCHOR_MS + 60_000, price="4.60", size=888
        )

        rows = [handler._transform(payload) for _ in range(100)]

        assert all(row is not None for row in rows)  # every raw tick is still returned
        assert len(captured_exceptions.events) == 10
        for exc, kwargs in captured_exceptions.events:
            assert str(exc) == "simulated _observe bug"
            assert kwargs["tags"] == {
                "component": "handler",
                "channel": handler.name,
                "stage": "interval_ba_observe",
            }
            assert kwargs["context"] == {
                "option_chain": "SPXW260512C07360000",
                "failures_not_sent": 0,
            }

        captured_exceptions.advance(CAPTURE_THROTTLE_S)
        handler._transform(payload)

        assert captured_exceptions.failures_not_sent[-1] == 90

    def test_observe_and_add_row_failures_each_get_their_own_ten(
        self, handler, base_payload, monkeypatch, captured_exceptions
    ):
        """``_observe`` failing for a minute does not use up the ten that a payload the
        raw transform cannot take (``_add_row``) is entitled to, and the reverse."""

        def boom(self, payload, row):
            raise RuntimeError("simulated _observe bug")

        def raw_boom(self, payload):
            raise ValueError("simulated raw transform bug")

        payload = _payload(
            base_payload, executed_at_ms=_BUCKET_ANCHOR_MS + 60_000, price="4.60", size=888
        )
        monkeypatch.setattr(SPXWIntervalBAHandler, "_observe", boom)
        for _ in range(15):
            handler._transform(payload)
        monkeypatch.setattr(OptionTradesHandler, "_transform", raw_boom)
        for _ in range(15):
            handler._add_row(payload)

        stages = [kwargs["tags"].get("stage") for _, kwargs in captured_exceptions.events]
        assert stages == ["interval_ba_observe"] * 10 + [None] * 10


# ----------------------------------------------------------------------
# Per-ticker subclasses — SPY and QQQ smoke tests. The full alert-logic
# matrix is exercised against SPXW above; these confirm that swapping
# in a different _TICKER subclass:
#   - rejects ticks from the other two tickers (defensive filter)
#   - fires when its own ticker's ticks cross the same gates
#   - includes the right ticker string in the alert row
# ----------------------------------------------------------------------


class TestSubclassFiltering:
    @pytest.mark.parametrize(
        "subclass,foreign_chain",
        [
            (SPYIntervalBAHandler, "SPXW260512C07360000"),
            (QQQIntervalBAHandler, "SPY260512C00580000"),
        ],
    )
    def test_subclass_ignores_other_ticker_ticks(
        self,
        base_payload,
        subclass,
        foreign_chain,
    ):
        """A SPY handler must drop SPXW ticks (and vice versa) silently."""
        h = subclass()
        h._transform(
            _payload(
                base_payload,
                underlying_symbol="SPXW",  # foreign for both SPY + QQQ
                chain=foreign_chain,
                executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
                price="5.00",
                size=2000,
            ),
        )
        assert h._pending_alerts == []

    def test_spy_subclass_fires_on_spy_ticks(self, base_payload):
        """SPY handler fires on SPY 0DTE ask-side flow that clears both gates.

        SPY 0DTE strike layout differs from SPXW (3-digit underlying so
        OCC strikes are 5-digit x1000), but the handler is ticker-agnostic
        below the filter — same ratio + premium-floor logic applies.
        """
        h = SPYIntervalBAHandler()
        h._transform(
            _payload(
                base_payload,
                underlying_symbol="SPY",
                chain="SPY260512C00580000",  # SPY $580 call, 0DTE
                executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
                price="2.50",
                size=1200,  # → $300,000 premium → above floor
                tags=["ask_side", "bullish"],
            ),
        )
        assert len(h._pending_alerts) == 1
        alert = h._pending_alerts[0]
        assert alert[_AI["ticker"]] == "SPY"
        assert alert[_AI["option_chain"]] == "SPY260512C00580000"
        assert alert[_AI["ratio_pct"]] == Decimal("100.00")

    def test_qqq_subclass_fires_on_qqq_ticks(self, base_payload):
        """QQQ handler fires on QQQ 0DTE ask-side flow."""
        h = QQQIntervalBAHandler()
        h._transform(
            _payload(
                base_payload,
                underlying_symbol="QQQ",
                chain="QQQ260512P00510000",
                executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
                price="2.00",
                size=1400,  # → $280,000 premium
                tags=["ask_side", "bearish"],
            ),
        )
        assert len(h._pending_alerts) == 1
        alert = h._pending_alerts[0]
        assert alert[_AI["ticker"]] == "QQQ"
        assert alert[_AI["option_type"]] == "P"


class TestBaseClassGuard:
    def test_base_class_cannot_be_instantiated(self):
        """Bare IntervalBAHandler() must fail loudly — _TICKER is unset."""
        with pytest.raises(NotImplementedError, match="_TICKER"):
            IntervalBAHandler()


# ----------------------------------------------------------------------
# Cross-symbol confluence — end-to-end through the handler. The
# RecentFires registry's own unit tests are in test_recent_fires.py;
# this class verifies the handler integrates with the registry the way
# the spec describes (asymmetric tagging on write, OTHER-ticker-only,
# direction-matched).
# ----------------------------------------------------------------------


def _fire_one_alert(handler, base_payload, *, chain, underlying_symbol):
    """Push a single ask-side print through the handler that clears
    both gates. Returns the appended alert tuple."""
    handler._transform(
        _payload(
            base_payload,
            underlying_symbol=underlying_symbol,
            chain=chain,
            executed_at_ms=_BUCKET_ANCHOR_MS + 80_000,
            price="2.50",
            size=1200,  # → $300K premium, above the $250K floor
            tags=["ask_side", "bullish"],
        ),
    )
    assert len(handler._pending_alerts) == 1
    return handler._pending_alerts[-1]


class TestConfluenceTagging:
    def test_first_fire_alone_is_solo(self, base_payload):
        """SPXW fires by itself → confluence_tickers is []."""
        h = SPXWIntervalBAHandler()
        alert = _fire_one_alert(
            h,
            base_payload,
            chain="SPXW260512C07360000",
            underlying_symbol="SPXW",
        )
        assert alert[_AI["confluence_tickers"]] == []

    def test_second_fire_picks_up_first_as_partner(self, base_payload):
        """SPY fires; then SPXW fires same-direction within 90s.

        Asymmetric tagging: the SPY row stays empty (it fired first
        before SPXW existed in the registry); the SPXW row enumerates
        ['SPY'] because the registry now has the SPY fire.
        """
        spy = SPYIntervalBAHandler()
        spxw = SPXWIntervalBAHandler()

        spy_alert = _fire_one_alert(
            spy,
            base_payload,
            chain="SPY260512C00580000",
            underlying_symbol="SPY",
        )
        spxw_alert = _fire_one_alert(
            spxw,
            base_payload,
            chain="SPXW260512C07360000",
            underlying_symbol="SPXW",
        )
        # SPY row written FIRST → no partners yet.
        assert spy_alert[_AI["confluence_tickers"]] == []
        # SPXW row written SECOND → sees SPY in the registry.
        assert spxw_alert[_AI["confluence_tickers"]] == ["SPY"]

    def test_three_way_confluence(self, base_payload):
        """SPY then QQQ then SPXW all CALL within 90s → SPXW row
        enumerates ['QQQ','SPY'] sorted."""
        spy = SPYIntervalBAHandler()
        qqq = QQQIntervalBAHandler()
        spxw = SPXWIntervalBAHandler()

        _fire_one_alert(
            spy,
            base_payload,
            chain="SPY260512C00580000",
            underlying_symbol="SPY",
        )
        qqq_alert = _fire_one_alert(
            qqq,
            base_payload,
            chain="QQQ260512C00510000",
            underlying_symbol="QQQ",
        )
        spxw_alert = _fire_one_alert(
            spxw,
            base_payload,
            chain="SPXW260512C07360000",
            underlying_symbol="SPXW",
        )
        # QQQ saw only SPY before it.
        assert qqq_alert[_AI["confluence_tickers"]] == ["SPY"]
        # SPXW saw both. Sorted for determinism (Q sorts after S — so
        # the order is alphabetical: QQQ, SPY).
        assert spxw_alert[_AI["confluence_tickers"]] == ["QQQ", "SPY"]

    def test_opposite_direction_does_not_count_as_confluence(
        self,
        base_payload,
    ):
        """SPY CALL fires; SPXW PUT fires same-time → NOT confluence.

        Confluence requires same option_type (both CALL or both PUT).
        Cross-direction simultaneous fires are unrelated signals.
        """
        spy = SPYIntervalBAHandler()
        spxw = SPXWIntervalBAHandler()

        _fire_one_alert(
            spy,
            base_payload,
            chain="SPY260512C00580000",
            underlying_symbol="SPY",
        )
        # SPXW PUT — different direction.
        spxw._transform(
            _payload(
                base_payload,
                underlying_symbol="SPXW",
                chain="SPXW260512P07350000",
                executed_at_ms=_BUCKET_ANCHOR_MS + 85_000,
                price="2.50",
                size=1200,
                tags=["ask_side", "bearish"],
            ),
        )
        assert len(spxw._pending_alerts) == 1
        spxw_alert = spxw._pending_alerts[0]
        assert spxw_alert[_AI["option_type"]] == "P"
        assert spxw_alert[_AI["confluence_tickers"]] == []

    def test_self_ticker_never_appears_in_own_confluence(self, base_payload):
        """Two consecutive SPXW CALLs (different contracts) — the
        second's confluence_tickers must NOT include 'SPXW' itself."""
        h = SPXWIntervalBAHandler()
        # First fire on 7360c.
        _fire_one_alert(
            h,
            base_payload,
            chain="SPXW260512C07360000",
            underlying_symbol="SPXW",
        )
        # Second fire on 7370c — same direction, different contract.
        # No deduping at the registry layer; the second alert just
        # checks for OTHER tickers' partners.
        h._transform(
            _payload(
                base_payload,
                underlying_symbol="SPXW",
                chain="SPXW260512C07370000",
                executed_at_ms=_BUCKET_ANCHOR_MS + 100_000,
                price="2.50",
                size=1200,
                tags=["ask_side", "bullish"],
            ),
        )
        assert len(h._pending_alerts) == 2
        second = h._pending_alerts[1]
        assert "SPXW" not in second[_AI["confluence_tickers"]]
        assert second[_AI["confluence_tickers"]] == []


# ----------------------------------------------------------------------
# Per-ticker enable gate — handler._enabled flips based on both the
# master interval_ba_enabled flag AND the per-ticker opt-in list. This
# is the new load-bearing config knob added in Phase 2; without test
# coverage a regression here would silently re-enable a ticker the
# operator tried to disable (or vice versa).
# ----------------------------------------------------------------------


class TestTickerGate:
    def test_property_uppercases_and_trims_and_drops_empties(self, monkeypatch):
        """``spy, spxw ,,`` normalizes to {"SPY","SPXW"}."""
        from config import settings

        monkeypatch.setattr(settings, "interval_ba_tickers_csv", "spy, spxw ,,")
        assert settings.interval_ba_tickers == frozenset({"SPY", "SPXW"})

    def test_property_empty_string_returns_empty_set(self, monkeypatch):
        from config import settings

        monkeypatch.setattr(settings, "interval_ba_tickers_csv", "")
        assert settings.interval_ba_tickers == frozenset()

    def test_master_off_disables_every_subclass(self, monkeypatch):
        """Master switch wins even when ticker is in the opt-in list."""
        from config import settings

        monkeypatch.setattr(settings, "interval_ba_enabled", False)
        monkeypatch.setattr(
            settings,
            "interval_ba_tickers_csv",
            "SPY,SPXW,QQQ",
        )
        for subclass in (
            SPYIntervalBAHandler,
            SPXWIntervalBAHandler,
            QQQIntervalBAHandler,
        ):
            assert subclass()._enabled is False, subclass.__name__

    def test_ticker_opt_in_filters_subclasses(self, monkeypatch):
        """Only SPXW is in the list → only SPXW handler is enabled."""
        from config import settings

        monkeypatch.setattr(settings, "interval_ba_enabled", True)
        monkeypatch.setattr(settings, "interval_ba_tickers_csv", "SPXW")
        assert SPYIntervalBAHandler()._enabled is False
        assert SPXWIntervalBAHandler()._enabled is True
        assert QQQIntervalBAHandler()._enabled is False

    def test_lowercase_env_value_still_matches_uppercase_ticker(
        self,
        monkeypatch,
    ):
        """Operator typing ``spy,spxw`` (lowercase) still enables them."""
        from config import settings

        monkeypatch.setattr(settings, "interval_ba_enabled", True)
        monkeypatch.setattr(settings, "interval_ba_tickers_csv", "spy,spxw")
        assert SPYIntervalBAHandler()._enabled is True
        assert SPXWIntervalBAHandler()._enabled is True
        assert QQQIntervalBAHandler()._enabled is False

    def test_empty_ticker_list_disables_all_even_with_master_on(
        self,
        monkeypatch,
    ):
        """Master on but ticker list empty → all three disabled."""
        from config import settings

        monkeypatch.setattr(settings, "interval_ba_enabled", True)
        monkeypatch.setattr(settings, "interval_ba_tickers_csv", "")
        for subclass in (
            SPYIntervalBAHandler,
            SPXWIntervalBAHandler,
            QQQIntervalBAHandler,
        ):
            assert subclass()._enabled is False, subclass.__name__


class TestQueueAndWriters:
    """The Interval B/A handlers do not take the shared option-trade handler's
    200,000-row queue or its two writers.

    Their ``_flush`` aggregates in memory and re-queues alert rows when the
    write fails, so two flushes at once would race on that state. They inherit
    ``OptionTradesHandler`` and must set both values back explicitly.
    """

    @pytest.mark.parametrize(
        "cls",
        [SPYIntervalBAHandler, SPXWIntervalBAHandler, QQQIntervalBAHandler],
        ids=lambda cls: cls.__name__,
    )
    def test_keep_the_default_queue_size_and_one_writer(self, monkeypatch, cls):
        from config import settings

        monkeypatch.setattr(settings, "ws_queue_size", 4321)

        h = cls()

        assert h.queue.maxsize == 4321  # follows the setting, unlike the shared handler
        assert h.flush_concurrency == 1
