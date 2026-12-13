"""Synthetic tapes and run inputs shared by the spread_regime simulate and manage tests.

A helper module, not a test module, so both test files import it the same way
(ml/conftest.py puts ml/tests on sys.path) and pytest collects nothing here.
Nothing here reaches R2, a database or the network.

The standard entry chain (spot 7000) quotes puts 6900/6890/6880/6870 at deltas
-0.15/-0.10/-0.07/-0.05 and calls 7100/7110/7120/7130 at +0.15/+0.10/+0.07/+0.05.
So the put spread is 6890/6880: mid credit 1.10 - 0.70 = 0.40, natural
1.00 - 0.80 = 0.20. The call spread is 7110/7120: mid 1.00 - 0.60 = 0.40, natural
0.90 - 0.70 = 0.20. The standard exit chain at 14:29 prices the put spread at
0.25 - 0.10 = 0.15 mid and 0.30 - 0.05 = 0.25 natural, the call spread at
0.45 - 0.15 = 0.30 mid and 0.50 - 0.10 = 0.40 natural.
"""

from __future__ import annotations

import pandas as pd

from src.spread_regime import extract, simulate

DAY = "2026-03-10"
SPOT = 7000.0
NAN = float("nan")

ENTRY_PUTS = (
    (6900.0, 1.50, 1.70, -0.15),
    (6890.0, 1.00, 1.20, -0.10),
    (6880.0, 0.60, 0.80, -0.07),
    (6870.0, 0.30, 0.40, -0.05),
)
ENTRY_CALLS = (
    (7100.0, 1.40, 1.60, 0.15),
    (7110.0, 0.90, 1.10, 0.10),
    (7120.0, 0.50, 0.70, 0.07),
    (7130.0, 0.20, 0.30, 0.05),
)
EXIT_PUTS = ((6890.0, 0.20, 0.30), (6880.0, 0.05, 0.15))
EXIT_CALLS = ((7110.0, 0.40, 0.50), (7120.0, 0.10, 0.20))

# One minute before each entry, the standard chain trades.
QUOTE_CLOCK = {"09:00": "08:59:00", "10:00": "09:59:00", "11:00": "10:59:00"}


# ── Synthetic tape ──────────────────────────────────────────────────────────


def trade(
    clock: str,
    kind: str,
    strike: float,
    bid: float,
    ask: float,
    *,
    delta: float = NAN,
    spot: float = SPOT,
    canceled: bool = False,
    dte0: bool = True,
    day: str = DAY,
) -> dict:
    return {
        "ct_ts": f"{day} {clock}",
        "is_0dte": dte0,
        "canceled": canceled,
        "option_type": kind,
        "strike": strike,
        "nbbo_bid": bid,
        "nbbo_ask": ask,
        "delta": delta,
        "underlying_price": spot,
    }


def spot_print(clock: str, spot: float) -> dict:
    """A later-expiry trade that carries only a spot: never a 0DTE quote."""
    return trade(clock, "call", 9000.0, 0.0, 0.0, spot=spot, dte0=False)


def chain(clock: str, kind: str, legs, **kw) -> list[dict]:
    """One trade per leg; a leg is (strike, bid, ask) or (strike, bid, ask, delta)."""
    rows = []
    for leg in legs:
        strike, bid, ask, *rest = leg
        rows.append(
            trade(clock, kind, strike, bid, ask, delta=rest[0] if rest else NAN, **kw)
        )
    return rows


def entry_chain(clock: str, *, puts=ENTRY_PUTS, calls=ENTRY_CALLS, **kw) -> list[dict]:
    return chain(clock, "put", puts, **kw) + chain(clock, "call", calls, **kw)


def exit_chain(
    clock: str = "14:29:00", *, puts=EXIT_PUTS, calls=EXIT_CALLS
) -> list[dict]:
    return chain(clock, "put", puts) + chain(clock, "call", calls)


def good_day(*, skip=(), puts=ENTRY_PUTS, calls=ENTRY_CALLS) -> list[dict]:
    """The standard chain before every entry (except those in `skip`) and the exit."""
    rows = []
    for entry, clock in QUOTE_CLOCK.items():
        if entry not in skip:
            rows += entry_chain(clock, puts=puts, calls=calls)
    return rows + exit_chain()


def tape(*groups) -> pd.DataFrame:
    """A day in the extract's dtypes, in time order (a stable sort)."""
    rows = []
    for group in groups:
        rows.extend([group] if isinstance(group, dict) else group)
    out = pd.DataFrame(rows, columns=list(simulate.QUOTE_COLUMNS))
    out["ct_ts"] = pd.to_datetime(out["ct_ts"], format="ISO8601").astype(
        "datetime64[us]"
    )
    for name in ("strike", "nbbo_bid", "nbbo_ask", "delta", "underlying_price"):
        out[name] = out[name].astype("float64")
    out["option_type"] = out["option_type"].astype("str")
    out["canceled"] = out["canceled"].astype(bool)
    out["is_0dte"] = out["is_0dte"].astype(bool)
    return out.sort_values("ct_ts", kind="stable", ignore_index=True)


def run_day(
    *groups, settle_s: float = SPOT, close_ct: str = "15:00", fire=None
) -> list[dict]:
    return simulate.simulate_day(
        DAY, tape(*groups), settle_s=settle_s, close_ct=close_ct, fire=fire
    )


def pick(
    rows: list[dict],
    entry: str = "09:00",
    structure: str = "put_spread",
    policy: str = "hold_1430",
) -> dict:
    found = [
        r
        for r in rows
        if (r["entry"], r["structure"], r["exit_policy"]) == (entry, structure, policy)
    ]
    assert len(found) == 1
    return found[0]


def manifest_row(day: str, status: str = "ok", reason: str = "") -> dict:
    return {
        "date": day,
        "etag": "e",
        "size_bytes": "1",
        "rows_read": "1",
        "rows": "1",
        "rows_0dte": "1",
        "status": status,
        "reason": reason,
    }


def write_inputs(
    data_dir, days: dict[str, list[dict]], *, extra_manifest=(), readings=None
) -> None:
    """Extracts, a manifest and day_features for `days` (date -> tape rows).

    `readings` maps a date to its `r_fires` and `i_known_at`; a day without one
    gets R False and no I break, so H3 does not fire.
    """
    (data_dir / "spxw").mkdir(parents=True)
    entries = {}
    features_rows = []
    for day, rows in days.items():
        extract.write_atomic(tape(rows), extract.extract_path(data_dir, day))
        entries[day] = manifest_row(day)
        early = day in extract.EARLY_CLOSE_CT
        reading = (readings or {}).get(day, {})
        features_rows.append(
            {
                "date": day,
                "early_close": early,
                "close_ct": "12:00" if early else "15:00",
                "settle_s": SPOT,
                "r_fires": reading.get("r_fires", False),
                "i_known_at": reading.get("i_known_at"),
            }
        )
    for row in extra_manifest:
        entries[row["date"]] = row
    extract.save_manifest(data_dir / "manifest.csv", entries)
    features = pd.DataFrame(features_rows).astype(
        {
            "date": "str",
            "early_close": bool,
            "close_ct": "str",
            "settle_s": "float64",
            "r_fires": "boolean",
            "i_known_at": "str",
        }
    )
    features.to_parquet(data_dir / "day_features.parquet", index=False)


def on_day(day: str, rows: list[dict]) -> list[dict]:
    return [{**r, "ct_ts": r["ct_ts"].replace(DAY, day)} for r in rows]
