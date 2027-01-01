"""Every table in the database, for the nightly stored-values check.

`TABLES` says how to read each checked table, `SKIPPED` why the others are not checked. A table
is in exactly one of them. `api/__tests__/stored-values-tables.test.ts` reads this file as text
and fails when the migrations and the two lists disagree, so keep it plain: each entry is
written `Table("name", ...)` with the name as its first argument, `SKIPPED` is one literal
dict, and no helper builds an entry.

Spec: docs/superpowers/specs/2026-12-29-stored-values-check-design.md
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal

Kind = Literal["feed", "daily", "events"]


@dataclass(frozen=True)
class Table:
    """How to read one checked table. A `feed` has rows all through every session, a `daily`
    table one batch a session, an `events` table rows when something happens."""

    name: str
    kind: Kind
    cut: Literal["cash", "cme"] = "cash"
    day: str | None = None  # DATE column naming the session
    ts: str | None = None  # timestamptz column
    checks_day: bool = False  # `day` must be the ET date of `ts`
    group: tuple[str, ...] = ()  # SQL expressions; the label is their text joined by one space
    must: tuple[str, ...] = ()  # group labels that must have rows
    # "HH:MM" CT, first and last minute, both included; an end before the start crosses midnight.
    window: tuple[str, str] | None = None
    lag: Literal[0, 1] = 0
    # Rows go at this UTC time on the Nth day after the session.
    keeps: tuple[int, Literal["days", "weekdays"], str] | None = None
    where: str | None = None  # fixed SQL condition; only these rows are read
    by_ticker: str | None = None  # leading index column to walk
    sampled: bool = False
    silent: bool = True  # False turns `silent` off
    trial: bool = False  # findings of the SLOW_RULES stay out of the email
    tape_columns: tuple[str, ...] = ()
    signed: tuple[tuple[str, str], ...] = ()  # (group label or "*", column)
    ignore: Mapping[str, str] = field(default_factory=dict)  # column -> reason; `id` always is


_ENTRIES: tuple[Table, ...] = (
    # feed
    Table(
        "dark_pool_prints",
        "feed",
        day="date",
        ts="executed_at",
        checks_day=True,
        group=("symbol",),
        must=("SPY", "QQQ"),
        window=("08:30", "14:59"),
        by_ticker="symbol",
    ),
    Table(
        "etf_candles_1m",
        "feed",
        ts="timestamp",
        group=("ticker",),
        must=("SPY", "QQQ"),
        window=("03:00", "15:04"),
        by_ticker="ticker",
    ),
    Table(
        "flow_data",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=("source",),
        must=(
            "market_tide",
            "market_tide_otm",
            "spx_flow",
            "spy_flow",
            "qqq_flow",
            "spy_etf_tide",
            "qqq_etf_tide",
            "zero_dte_index",
            "zero_dte_greek_flow",
        ),
        window=("06:30", "15:05"),
        signed=(
            ("*", "ncp"),
            ("*", "npp"),
            ("zero_dte_greek_flow", "otm_ncp"),
            ("zero_dte_greek_flow", "otm_npp"),
        ),
    ),
    Table(
        "flow_ratio_monitor",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        window=("08:30", "15:05"),
    ),
    Table(
        "flow_regime_snapshots",
        "feed",
        day="date",
        ts="computed_at",
        checks_day=True,
        window=("08:55", "14:55"),
        signed=(("*", "nd_tilt"),),
        ignore={"slot": "half-hour bucket index", "baseline_version": "version"},
    ),
    Table(
        "futures_bars",
        "feed",
        cut="cme",
        ts="ts",
        group=("symbol",),
        must=("ES", "NQ", "RTY", "CL", "GC", "ZN"),
        window=("17:00", "15:59"),
        by_ticker="symbol",
    ),
    Table(
        "futures_snapshots",
        "feed",
        cut="cme",
        day="trade_date",
        ts="ts",
        checks_day=True,
        group=("symbol",),
        must=("ES", "NQ", "ZN", "RTY", "CL", "GC"),
        window=("17:05", "15:55"),
        by_ticker="symbol",
        signed=(("*", "change_1h_pct"), ("*", "change_day_pct")),
    ),
    Table(
        "gex_strike_0dte",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        window=("08:30", "15:00"),
        signed=(("*", "put_gamma_oi"), ("*", "put_gamma_vol"), ("*", "put_delta_oi")),
    ),
    Table(
        "gex_target_features",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=("mode",),
        must=("oi", "vol", "dir"),
        window=("08:30", "15:00"),
        signed=(
            ("*", "gex_dollars"),
            ("*", "delta_gex_1m"),
            ("*", "delta_gex_5m"),
            ("*", "delta_gex_20m"),
            ("*", "delta_gex_60m"),
            ("*", "dist_from_spot"),
        ),
        ignore={"minutes_after_noon_ct": "clock-derived from timestamp"},
    ),
    Table(
        "gexbot_api_capture",
        "feed",
        ts="captured_at",
        group=("ticker", "endpoint", "category"),
        window=("08:30", "15:01"),
        keeps=(2, "weekdays", "12:15"),
        trial=True,
        ignore={"source_timestamp": "row timestamp, not a measure"},
    ),
    Table(
        "gexbot_snapshots",
        "feed",
        ts="captured_at",
        group=("ticker",),
        must=("SPX", "SPY", "QQQ", "VIX"),
        window=("08:30", "15:01"),
        keeps=(2, "weekdays", "12:15"),
        trial=True,
        ignore={
            "min_dte": "calendar days to expiry",
            "sec_min_dte": "calendar days to expiry",
            "source_timestamp": "row timestamp, not a measure",
        },
    ),
    Table(
        "greek_exposure",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=("ticker", "CASE WHEN dte = -1 THEN 'aggregate' ELSE 'expiry' END"),
        must=("SPX aggregate", "SPX expiry"),
        window=("08:25", "15:05"),
        signed=(
            ("SPX aggregate", "put_gamma"),
            ("SPX aggregate", "put_delta"),
            ("SPX expiry", "put_delta"),
        ),
        ignore={"dte": "calendar distance to expiry"},
    ),
    Table(
        "index_candles_1m",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=("symbol",),
        must=("SPX", "NDX"),
        window=("08:30", "14:59"),
        by_ticker="symbol",
        ignore={
            "spx_schwab_price": "retired column, writers leave it NULL",
            "ndx_schwab_price": "retired column, writers leave it NULL",
        },
    ),
    Table(
        "market_internals",
        "feed",
        ts="ts",
        group=("symbol",),
        must=("$TICK", "$ADD", "$VOLD", "$TRIN"),
        window=("08:30", "14:59"),
        lag=1,
        signed=(
            ("$TICK", "open"),
            ("$TICK", "low"),
            ("$TICK", "close"),
            ("$ADD", "low"),
            ("$VOLD", "low"),
        ),
    ),
    Table(
        "nope_ticks",
        "feed",
        ts="timestamp",
        group=("ticker",),
        must=("SPY",),
        by_ticker="ticker",
        signed=(("SPY", "nope"), ("SPY", "nope_fill")),
    ),
    Table(
        "periscope_snapshots",
        "feed",
        day="expiry",
        ts="captured_at",
        checks_day=True,
        group=("panel",),
        must=("gamma", "charm", "vanna"),
        window=("08:30", "15:00"),
        signed=(("gamma", "value"), ("charm", "value"), ("vanna", "value")),
    ),
    # No window: UW's rows start before the open. One is set later, from production rows.
    Table(
        "spot_exposures",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=("ticker",),
        must=("SPX",),
    ),
    # Two writers: the REST feed (SPX, SPY, QQQ) and an evening copy of ws_gex_strike_expiry.
    # The copy leaves delta NULL, which tells the two apart, so a dead feed can't hide behind its
    # copy. The copy stores UW's `SPX` as `SPXW`, so `SPX` is always the REST feed.
    Table(
        "strike_exposures",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=(
            "ticker",
            "CASE WHEN expiry = DATE '1970-01-01' THEN 'all' WHEN expiry = date THEN '0dte' ELSE 'later' END",
            "CASE WHEN ticker <> 'SPX' AND call_delta_oi IS NULL THEN 'copy' END",
        ),
        must=(
            "SPX 0dte",
            "SPX later",
            "SPX all",
            "SPY 0dte",
            "QQQ 0dte",
            "SPXW 0dte copy",
            "SPY 0dte copy",
            "QQQ 0dte copy",
        ),
        where="ticker IN ('SPX', 'SPY', 'QQQ', 'SPXW')",
        signed=(
            ("*", "put_gamma_oi"),
            ("SPX 0dte", "put_delta_oi"),
            ("SPY 0dte", "put_delta_oi"),
            ("QQQ 0dte", "put_delta_oi"),
        ),
    ),
    Table(
        "strike_iv_snapshots",
        "feed",
        ts="ts",
        group=("ticker",),
        must=("SPXW", "SPY", "QQQ"),
        window=("08:25", "15:05"),
        by_ticker="ticker",
    ),
    Table(
        "vega_flow_etf",
        "feed",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=("ticker", "CASE WHEN expiry IS NULL THEN 'all' ELSE '0dte' END"),
        must=("SPY all", "QQQ all"),
        by_ticker="ticker",
        signed=(
            ("*", "dir_vega_flow"),
            ("*", "total_vega_flow"),
            ("*", "otm_dir_vega_flow"),
            ("*", "otm_total_vega_flow"),
            ("*", "dir_delta_flow"),
            ("*", "total_delta_flow"),
            ("*", "otm_dir_delta_flow"),
            ("*", "otm_total_delta_flow"),
        ),
    ),
    # Holds the SPXW chain as `SPX`, by design (`GEX_STORED_TICKER` in db-greek-heatmap.ts).
    Table(
        "ws_gex_strike_expiry",
        "feed",
        day="expiry",
        ts="ts_minute",
        checks_day=True,
        group=("ticker",),
        must=("SPX", "SPY", "QQQ"),
        keeps=(1, "weekdays", "12:00"),
        trial=True,
        by_ticker="ticker",
        signed=(("*", "put_gamma_oi"),),
    ),
    Table(
        "ws_net_flow_per_ticker",
        "feed",
        ts="ts",
        group=("ticker",),
        must=("SPX", "SPXW", "SPY", "QQQ"),
        signed=(
            ("*", "net_call_prem"),
            ("*", "net_put_prem"),
            ("*", "net_call_vol"),
            ("*", "net_put_vol"),
        ),
    ),
    Table(
        "ws_option_trades",
        "feed",
        ts="executed_at",
        group=("ticker",),
        must=("SPXW", "SPY", "QQQ"),
        keeps=(3, "days", "04:00"),
        trial=True,
        sampled=True,
        signed=(("*", "delta"),),
    ),
    Table(
        "ws_periscope_expiries",
        "feed",
        ts="snapshot_ts",
        group=(
            "ticker",
            "CASE WHEN expiry = (snapshot_ts AT TIME ZONE 'America/Chicago')::date THEN '0dte' ELSE 'next' END",
        ),
        must=("SPX 0dte", "SPX next"),
        window=("08:00", "15:15"),
        signed=(("*", "gamma"), ("*", "charm"), ("*", "vanna")),
    ),
    Table(
        "ws_periscope_snapshots",
        "feed",
        ts="snapshot_ts",
        group=("ticker",),
        must=("SPX",),
        window=("08:00", "15:15"),
        ignore={
            "invalid_rows": "parse quality counter",
            "repeated_rows": "rejoin replay counter",
            "frames": "transport frame counter",
            "complete": "health flag, normally always true",
        },
    ),
    Table(
        "zero_gamma_levels",
        "feed",
        ts="ts",
        group=("ticker",),
        must=("SPX", "SPY", "QQQ"),
        window=("08:35", "15:05"),
        by_ticker="ticker",
    ),
    # daily
    Table("cone_levels", "daily", day="date", ts="calc_time", checks_day=True),
    Table("day_embeddings", "daily", day="date", lag=1),
    Table("flow_regime_0dte_daily", "daily", day="date"),
    Table(
        "flow_regime_slot_daily",
        "daily",
        day="date",
        signed=(("*", "nd_num"),),
        ignore={"slot": "half-hour bucket index"},
    ),
    Table(
        "futures_contract_volume",
        "daily",
        cut="cme",
        day="trade_date",
        group=("product",),
        must=("ES", "NQ", "RTY", "CL", "GC", "ZN"),
    ),
    Table(
        "futures_front_month",
        "daily",
        cut="cme",
        day="trade_date",
        group=("product",),
        must=("ES", "NQ", "RTY", "CL", "GC", "ZN"),
    ),
    Table(
        "futures_session_stats",
        "daily",
        cut="cme",
        day="settlement_date",
        group=("product",),
        must=("ES", "NQ", "RTY", "CL", "GC", "ZN"),
        lag=1,
    ),
    Table(
        "gexbot_eod_reports",
        "daily",
        day="report_date",
        group=("ticker",),
        ignore={"entry_count": "constant 15 expected per ZIP"},
    ),
    Table(
        "greek_exposure_strike",
        "daily",
        day="date",
        signed=(("*", "put_gex"), ("*", "put_delta")),
        ignore={"dte": "constant 0 by design"},
    ),
    Table(
        "net_flow_per_ticker_history",
        "daily",
        ts="ts",
        group=("ticker",),
        must=("SPX", "SPXW", "SPY", "QQQ"),
        by_ticker="ticker",
        signed=(
            ("*", "net_call_prem"),
            ("*", "net_put_prem"),
            ("*", "net_call_vol"),
            ("*", "net_put_vol"),
        ),
    ),
    Table("oi_changes", "daily", day="date", ignore={"is_call": "contract side attribute"}),
    Table("oi_per_strike", "daily", day="date"),
    Table(
        "opening_flow_signals",
        "daily",
        day="date",
        ts="as_of_utc",
        checks_day=True,
        group=("ticker",),
        must=("SPY", "QQQ"),
        ignore={
            "stop_pct": "frozen rule constant",
            "exit_minutes_from_entry": "frozen rule constant",
        },
    ),
    Table("outcomes", "daily", day="date"),
    Table(
        "strike_trade_volume",
        "daily",
        ts="ts",
        group=("ticker",),
        must=("SPXW", "SPY", "QQQ"),
        by_ticker="ticker",
    ),
    Table(
        "takeit_health_daily",
        "daily",
        day="date",
        group=("feed", "metric_name"),
        must=(
            "lottery null_rate_pct",
            "lottery rows_scored",
            "lottery prob_p10",
            "lottery prob_p50",
            "lottery prob_p90",
            "lottery prob_p99",
            "lottery bundle_versions_seen",
            "silent_boom null_rate_pct",
            "silent_boom rows_scored",
            "silent_boom prob_p10",
            "silent_boom prob_p50",
            "silent_boom prob_p90",
            "silent_boom prob_p99",
            "silent_boom bundle_versions_seen",
        ),
        lag=1,
        ignore={
            "threshold": "constant per metric",
            "alert_fired": "hard-coded false for most metrics",
        },
    ),
    Table(
        "training_features",
        "daily",
        day="date",
        ignore={
            "day_of_week": "weekday derived from the date",
            "is_friday": "weekday flag derived from the date",
            "is_fomc": "true only on FOMC decision days",
            "is_opex": "true only on monthly OPEX Friday",
            "hours_remaining": "clock value of the 10:00 CT pick",
        },
    ),
    Table("vol_realized", "daily", day="date"),
    Table(
        "vol_term_structure",
        "daily",
        day="date",
        ignore={"days": "tenor key, not a measurement"},
    ),
    # events
    Table(
        "cone_breach_events",
        "events",
        day="date",
        ts="breach_time",
        checks_day=True,
        group=("direction",),
    ),
    Table("economic_events", "events", day="date", ts="event_time", checks_day=True),
    # Read by CME's own `trade_date`: `executed_at` can be NULL, and a `cme` cut reads by it.
    Table(
        "futures_blocks",
        "events",
        day="trade_date",
        ts="executed_at",
        group=("sec_type",),
        ignore={"trade_id": "exchange trade id", "strategy_link_id": "linkage id"},
    ),
    Table(
        "interval_ba_alerts",
        "events",
        day="expiry",
        ts="bucket_start",
        checks_day=True,
        group=("ticker",),
        tape_columns=("underlying_price",),
        ignore={"acknowledged": "user action flag"},
    ),
    # The fire tables are grouped by index root, so an empty SPXW column can't hide among the
    # other tickers.
    Table(
        "lottery_finder_fires",
        "events",
        day="date",
        ts="trigger_time_ct",
        checks_day=True,
        group=(
            "CASE WHEN underlying_symbol IN ('SPXW','NDXP','RUTW') THEN underlying_symbol ELSE 'other' END",
        ),
        tape_columns=("realized_flow_inversion_pct", "inversion_source"),
        signed=(("other", "trigger_delta"),),
        ignore={
            "alert_seq": "per-chain fire counter",
            "outcome_version": "version",
            "inversion_version": "version",
            "outcome_tape_version": "version",
            "is_isolated_leg": "retired classifier, no live writer",
            "match_confidence": "retired classifier, no live writer",
            # Streaming detector columns (migration 220).
            "trigger_vol_to_oi_day": "no writer until Plan B's cutover; remove then",
            "entry_provisional": "no writer until cutover; re-check then (all false stays ignored)",
            "fills_pending": "to-do list of deferred fills, empty once they finish",
        },
    ),
    Table(
        "market_alerts",
        "events",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=("type",),
        ignore={"acknowledged": "user action flag", "sms_sent": "no writer sets it"},
    ),
    # One of its old bugs was a save made the next day under the day before; `created_at` shows
    # it, but only a day later (`lag`).
    Table(
        "market_snapshots",
        "events",
        day="date",
        ts="created_at",
        checks_day=True,
        group=("CASE WHEN entry_time = 'pre-market' THEN 'pre-market' ELSE 'session' END",),
        lag=1,
        silent=False,
        # A replay of a past date stores rows made today under that date: each would read as
        # a wrong day.
        where="is_backtest IS NOT TRUE",
        ignore={
            "is_backtest": "save-mode flag",
            "is_early_close": "calendar flag, true few days a year",
            "skew_pct": "owner's calculator setting",
        },
    ),
    Table(
        "silent_boom_alerts",
        "events",
        day="date",
        ts="bucket_ct",
        checks_day=True,
        group=(
            "CASE WHEN underlying_symbol IN ('SPXW','NDXP','RUTW') THEN underlying_symbol ELSE 'other' END",
        ),
        ignore={
            "outcome_version": "version",
            "outcome_tape_version": "version",
            "is_isolated_leg": "retired classifier, no live writer",
            "match_confidence": "retired classifier, no live writer",
        },
    ),
    Table(
        "tracker_alerts",
        "events",
        ts="fired_at",
        silent=False,
        ignore={"contract_id": "foreign key id", "acknowledged": "user action flag"},
    ),
    Table(
        "tracker_contract_ticks",
        "events",
        ts="fetched_at",
        silent=False,
        ignore={"contract_id": "foreign key id"},
    ),
    Table(
        "vega_spike_events",
        "events",
        day="date",
        ts="timestamp",
        checks_day=True,
        group=("ticker",),
        ignore={"bars_elapsed": "count of bars since open"},
    ),
    Table("ws_flow_alerts", "events", ts="created_at"),
)

TABLES: dict[str, Table] = {table.name: table for table in _ENTRIES}

SKIPPED: dict[str, str] = {
    "alert_config": "config, seeded by a migration",
    "analyses": "rows only when the owner runs an analysis",
    "current_day_snapshot": "no writer in code",
    "dark_pool_snapshots": "written only when the owner runs an analysis",
    "day_analog_windows": "no writer yet; planned in day-analogs P1b",
    "day_features": "only a hand-run backfill script writes it",
    "day_labels": "only filled when the owner writes a review",
    "flow_alerts": "no automatic writer; one manual backfill script",
    "flow_data_revisions": "revision log",
    "futures_options_daily": "no writer since the Databento sidecar left Neon",
    "futures_options_trades": "no writer since the Databento sidecar left Neon",
    "futures_top_of_book": "no production writer",
    "futures_trade_ticks": "no production writer",
    "gexbot_archive_audit": "export bookkeeping written by archive-gexbot",
    "greek_flow_per_ticker_history": "no automatic writer; one-off backfill script only",
    "index_candles_1m_revisions": "append-only revision log of index_candles_1m",
    "interval_ba_live_settings": "bookkeeping: one row per uw-stream process start",
    "interval_ba_tape_days": "bookkeeping: nightly done-marker and per-day health counts",
    "iv_monitor": "replaced by the live IV feed; only manual scripts write",
    "lesson_reports": "weekly curation run report (bookkeeping)",
    "lessons": "weekly curation of owner reviews; not per session",
    "lottery_finder_fires_shadow": "no writer yet; the streaming detector's shadow phase",
    "lottery_fire_value_snapshots": "undo log written only on a rescore or promotion",
    "lottery_kept_tickers": "written only when someone loads the Lottery Finder feed",
    "lottery_score_pointers": "config: moves only on a weights promotion",
    "lottery_score_versions": "revision log of scoring weights",
    "lottery_ticker_stats": "current-state table; live write switched off (PROMOTE_TO_LIVE false)",
    "ml_findings": "ML pipeline disabled since 2026-04-17",
    "ml_plot_analyses": "pipeline disabled; otherwise only an owner-triggered re-run",
    "nope_ticks_revisions": "revision log",
    "option_intraday_nbbo": "no writer in code",
    "option_intraday_nbbo_fetches": "no writer in code; was fetch bookkeeping",
    "panel_prefs": "user action",
    "periscope_analyses": "its writers are retired; old rows only",
    "periscope_grades": "manual grading script, no schedule",
    "periscope_lessons": "weekly curation and owner approvals; no session column",
    "periscope_lottery_fires": "detect crons paused on GEXBot data; no live writer",
    "positions": "user action: saved through api/positions.ts",
    "predictions": "no writer in code",
    "push_subscriptions": "user action: one row per device that allows notifications",
    "regime_monitor_state": "singleton state row; no writer in code",
    "schema_migrations": "migration bookkeeping",
    "theta_option_eod": "writer removed with the Theta terminal; never ran",
    "tracker_contracts": "user action: contracts typed in by the owner",
    "vega_flow_etf_revisions": "revision log",
    "volume_per_strike_0dte": "no automatic writer; fetch-vol-0dte cron was removed",
    "ws_gamma_setup_fires": "detector paused on GEXBot data; no new rows",
    "ws_interpolated_iv": "no writer yet; planned 2026-12-31",
    "ws_iv_term_structure": "no writer yet; planned 2026-12-31",
}
