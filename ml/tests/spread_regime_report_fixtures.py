"""Builders for the spread-regime report tests (Phase 4).

Every input is a small fixed frame built here; nothing reads the real study
data, R2, a database or the network. The tape helpers in spread_regime_fixtures.py
build extracts for the simulator, not trades, so only `manifest_row` is reused.

`days_frame` builds the per-day frame `report_stats.evaluate` reads: a G bucket,
the hold_1430 day P&L of each structure, the h3_managed put-spread day P&L and
whether H3 fired. `study` builds a whole small study (trades, day_features and a
manifest) for the report writers and the command line.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
from spread_regime_fixtures import manifest_row

from src.spread_regime import extract, features, manage, report_rules, simulate

NAN = float("nan")
HOLD = simulate.HOLD_1430
PUT = report_rules.col("put_spread", HOLD)
CALL = report_rules.col("call_spread", HOLD)
CONDOR = report_rules.col("condor", HOLD)
PUT_H3 = report_rules.col("put_spread", manage.H3_MANAGED)

# A day inside OOS that is not one of the sample bounds.
DAY = "2026-07-14"


# ── Builders ────────────────────────────────────────────────────────────────


def trade_row(**overrides) -> dict:
    """One trades.parquet row with the columns the report reads."""
    row = {
        "date": DAY,
        "entry": "09:00",
        "structure": "put_spread",
        "exit_policy": HOLD,
        "skipped": False,
        "skip_reason": None,
        "spot_entry": 7000.0,
        "put_short": 6890.0,
        "put_long": 6880.0,
        "call_short": NAN,
        "call_long": NAN,
        "credit_mid": 0.40,
        "credit_nat": 0.20,
        "debit_mid": 0.15,
        "debit_nat": 0.25,
        "fees": 5.20,
        "pnl_net_mid": 19.80,
        "pnl_net_nat": -10.20,
        "pnl_net_mid_unaligned": 19.80,
        "mae_mid": -20.0,
        "clipped_mid": False,
        "clipped_nat": False,
        "clips_below_0_mid": 0,
        "clips_above_10_mid": 0,
        "clips_below_0_nat": 0,
        "clips_above_10_nat": 0,
        "put_stopped": False,
        "call_stopped": False,
        "h3_fire_time": None,
        "h3_fire_reason": None,
    }
    row.update(overrides)
    return row


def trades_frame(rows: list[dict]) -> pd.DataFrame:
    return pd.DataFrame(rows).astype(
        {
            "date": "str",
            "entry": "str",
            "structure": "str",
            "exit_policy": "str",
            "skip_reason": "str",
            "h3_fire_time": "str",
            "h3_fire_reason": "str",
            "skipped": bool,
        }
    )


def days_frame(rows: list[dict], start: str = "2026-06-09") -> pd.DataFrame:
    """The per-day frame `report_stats.evaluate` reads, one row per business day."""
    base = {
        "bucket": report_rules.POSITIVE,
        PUT: 0.0,
        CALL: 0.0,
        CONDOR: 0.0,
        PUT_H3: 0.0,
        "h3_fired": False,
    }
    dates = pd.bdate_range(start, periods=len(rows)).strftime("%Y-%m-%d")
    return pd.DataFrame(
        [{**base, **row} for row in rows], index=pd.Index(dates, name="date")
    )


IS_DATES = list(pd.bdate_range("2026-01-05", periods=40).strftime("%Y-%m-%d"))
OOS_DATES = list(pd.bdate_range("2026-06-09", periods=40).strftime("%Y-%m-%d"))
EARLY_DAY = "2026-11-27"
MISSING_G_DAY = OOS_DATES[5]


def study(seed: int = 7):
    """A small whole study: (trades, day_features, manifest) frames.

    40 IS and 40 OOS days, none on a sample bound, plus an early-close day in the
    manifest and day_features that has no trades. One OOS day has no G.
    """
    rng = np.random.default_rng(seed)
    days = IS_DATES + OOS_DATES
    readings = []
    trades = []
    for day in days:
        g_norm = NAN if day == MISSING_G_DAY else float(rng.uniform(-0.6, 0.6))
        r_fires = pd.NA if day == MISSING_G_DAY else bool(rng.random() < 0.2)
        i_known_at = "10:31" if rng.random() < 0.15 else None
        readings.append(
            {
                "date": day,
                "early_close": False,
                "close_ct": "15:00",
                "s0": 7000.0,
                "g_raw": g_norm * 2.0,
                "g_norm": g_norm,
                "vix1d_open": float(rng.uniform(9.0, 30.0)),
                "port_g_whole_day": g_norm * 1.5 + float(rng.normal(0, 0.05)),
                "settle_s": 7000.0 + float(rng.normal(0, 40)),
                "r_fires": r_fires,
                "i_known_at": i_known_at,
            }
        )
        fire = None
        if r_fires is True:
            fire = ("11:00", "R")
        if i_known_at is not None:
            fire = ("10:31", "I")
        for entry in simulate.ENTRIES:
            for structure in simulate.STRUCTURES:
                base = float(rng.normal(15, 90))
                skipped = bool(rng.random() < 0.05)
                pnl = 0.0 if skipped else base
                sides = simulate.STRUCTURES[structure]
                common = {
                    "date": day,
                    "entry": entry,
                    "structure": structure,
                    "skipped": skipped,
                    "skip_reason": "stale_leg" if skipped else None,
                    "put_short": 6890.0 if "put" in sides else NAN,
                    "put_long": 6880.0 if "put" in sides else NAN,
                    "call_short": 7110.0 if "call" in sides else NAN,
                    "call_long": 7120.0 if "call" in sides else NAN,
                    "fees": 0.0 if skipped else 5.2 * len(sides),
                    "pnl_net_mid": pnl,
                    "pnl_net_nat": 0.0 if skipped else base - 18.0,
                    "mae_mid": NAN if skipped else min(base, 0.0) - 30.0,
                }
                trades.append(
                    trade_row(
                        **common,
                        exit_policy=HOLD,
                        pnl_net_mid_unaligned=NAN
                        if skipped
                        else base + float(rng.normal(0, 60)),
                        clipped_mid=bool(rng.random() < 0.1),
                        clips_below_0_mid=int(rng.random() < 0.1),
                    )
                )
                settled = 0.0 if skipped else base + float(rng.normal(0, 40))
                trades.append(
                    trade_row(
                        **{
                            **common,
                            "exit_policy": simulate.SETTLEMENT,
                            "pnl_net_mid": settled,
                        }
                    )
                )
                stopped = bool(rng.random() < 0.4) and not skipped
                trades.append(
                    trade_row(
                        **{
                            **common,
                            "exit_policy": manage.STOP_2X,
                            "pnl_net_mid": 0.0 if skipped else base * 0.8,
                            "put_stopped": stopped and "put" in sides,
                            "call_stopped": stopped and "call" in sides,
                        }
                    )
                )
                if structure != "put_spread":
                    continue
                h3 = {"exit_policy": manage.H3_MANAGED}
                if fire is not None:
                    h3.update(h3_fire_time=fire[0], h3_fire_reason=fire[1])
                    if not skipped and entry >= fire[0]:
                        h3.update(
                            skipped=True,
                            skip_reason=manage.H3_SKIP,
                            pnl_net_mid=0.0,
                            pnl_net_nat=0.0,
                        )
                    elif not skipped:
                        h3.update(pnl_net_mid=base + 12.0)
                trades.append(trade_row(**{**common, **h3}))
    readings.append(
        {
            "date": EARLY_DAY,
            "early_close": True,
            "close_ct": "12:00",
            "s0": 7000.0,
            "g_raw": 0.1,
            "g_norm": 0.1,
            "vix1d_open": 15.0,
            "port_g_whole_day": 0.1,
            "settle_s": 7000.0,
            "r_fires": False,
            "i_known_at": None,
        }
    )
    day_features = pd.DataFrame(readings).astype(
        {
            "date": "str",
            "early_close": bool,
            "close_ct": "str",
            "r_fires": "boolean",
            "i_known_at": "str",
        }
    )
    manifest = {day: manifest_row(day) for day in [*days, EARLY_DAY]}
    return trades_frame(trades), day_features, manifest


def write_study(data_dir) -> None:
    trades, day_features, manifest = study()
    data_dir.mkdir(parents=True, exist_ok=True)
    trades.to_parquet(data_dir / simulate.TRADES_FILE, index=False)
    day_features.to_parquet(data_dir / features.FEATURES_FILE, index=False)
    extract.save_manifest(data_dir / "manifest.csv", manifest)
