"""net_flow:<TICKER> channel handler.

Consumes per-tick net call/put premium + volume aggregates from the
``net_flow:<TICKER>`` UW WS channel and writes to
``ws_net_flow_per_ticker``. Input feed for the Lottery Net Flow
per-fire panel — see docs/superpowers/specs/lottery-net-flow-2026-05-03.md.

A single shared handler instance services every per-ticker
subscription so backpressure + batching apply across the universe
rather than fragmenting into one queue per ticker. Mirrors the
OptionTradesHandler shape exactly — see option_trades.py for
rationale.

Important semantic note (confirmed via UW's reference notebook
net_prem_ticks_dashboard_v2.ipynb): each emitted value is a per-tick
DELTA, NOT a running total. Storing raw deltas keeps the truth
single-sourced; cumulative chart values are computed at read time
via SUM(...) OVER (PARTITION BY ticker, date ORDER BY ts).

Reference WS payload (from UW docs):

    {"ticker": "SPY",
     "net_call_prem": "1716.00",
     "net_call_vol": 6,
     "net_put_prem": "1990.00",
     "net_put_vol": 17,
     "time": 1777300076003}
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal

import db
from handlers.base import Handler
from logger_setup import rate_limited_log
from state import state
from utils import numbers, timestamps, unusable

_TABLE = "ws_net_flow_per_ticker"
# Natural dedupe key — UW emits at most one tick per (ticker, ms).
_CONFLICT_COLS = ["ticker", "ts"]

# Column order MUST match the tuple shape returned by `_transform`.
# `id` is BIGSERIAL and `received_at` defaults to NOW() in the DB.
_COLUMNS: list[str] = [
    "ticker",
    "ts",
    "net_call_prem",
    "net_call_vol",
    "net_put_prem",
    "net_put_vol",
    "raw_payload",
]
# Where the tick stamp sits in a row; `_flush` reads it for `flushed_through`.
_TS_INDEX = _COLUMNS.index("ts")
# The spellings UW has used for the tick's time, in the order they are tried:
# `_transform` stamps the row from the first one that parses.
_TIME_KEYS = ("time", "tape_time", "timestamp")

# The same-millisecond rule, which `_flush` does not apply yet
# (docs/superpowers/specs/2026-12-30-net-flow-same-ms-ticks-design.md): a second, different
# tick of a (ticker, millisecond) is stored k µs after it, and an exact repeat is dropped.
_TICKER_INDEX = _COLUMNS.index("ticker")
_NCP_INDEX = _COLUMNS.index("net_call_prem")
_NCV_INDEX = _COLUMNS.index("net_call_vol")
_NPP_INDEX = _COLUMNS.index("net_put_prem")
_NPV_INDEX = _COLUMNS.index("net_put_vol")
# A slot is the millisecond plus k µs, k from 0 to 999, so it stays inside the millisecond.
_SLOTS_PER_MS = 1000
# The most (ticker, millisecond) pairs one read of the stored rows asks for.
_READ_PAIRS_MAX = 500
# The most insert rounds a row that keeps losing its slot gets.
_PLACE_ROUNDS = 3
# The scale of the NUMERIC(18, 2) premium columns.
_CENT = Decimal("0.01")

Amounts = tuple[Decimal, int, Decimal, int]  # ncp, ncv, npp, npv, as stored


def _ms_floor(ts: datetime) -> datetime:
    """``ts`` cut to its millisecond."""
    return ts.replace(microsecond=ts.microsecond - ts.microsecond % 1000)


def _stored_premium(premium: Decimal) -> Decimal:
    """``premium`` as Postgres stores it: two places, a tie rounded away from zero."""
    return premium.quantize(_CENT, rounding=ROUND_HALF_UP)


def _amounts(row: tuple) -> Amounts:
    """A row's four amounts as stored, so a sent value equals its stored copy."""
    return (
        _stored_premium(row[_NCP_INDEX]),
        int(row[_NCV_INDEX]),
        _stored_premium(row[_NPP_INDEX]),
        int(row[_NPV_INDEX]),
    )


def _with_ts(row: tuple, ts: datetime) -> tuple:
    """A new row that differs from ``row`` only in ``ts``."""
    return (*row[:_TS_INDEX], ts, *row[_TS_INDEX + 1 :])


def _group(rows: list[tuple]) -> tuple[list[tuple], list[tuple], list[tuple]]:
    """(leads at slot 0, followers, in-flush repeats), each in flush order."""
    leads: list[tuple] = []
    followers: list[tuple] = []
    repeats: list[tuple] = []
    # (ticker, millisecond) → the amounts of its lead and followers.
    groups: dict[tuple[str, datetime], set[Amounts]] = {}
    for row in rows:
        ts = row[_TS_INDEX]
        ms = _ms_floor(ts)
        amounts = _amounts(row)
        group = groups.get((row[_TICKER_INDEX], ms))
        if group is None:
            groups[row[_TICKER_INDEX], ms] = {amounts}
            leads.append(row if ts == ms else _with_ts(row, ms))
        elif amounts in group:
            repeats.append(row)
        else:
            group.add(amounts)
            followers.append(row)
    return leads, followers, repeats


def _place(
    pending: list[tuple],
    stored: list[tuple[str, datetime, Amounts]],
) -> tuple[list[tuple], list[tuple], list[tuple]]:
    """(placed rows with their new ts, repeats, rows with no free slot), each in flush order.

    A row is a repeat when a stored row, or a row this call placed earlier, has its
    ticker, millisecond and amounts.
    """
    held = {(ticker, _ms_floor(ts), amounts) for ticker, ts, amounts in stored}
    taken = {(ticker, ts) for ticker, ts, _ in stored}
    placed: list[tuple] = []
    repeats: list[tuple] = []
    no_slot: list[tuple] = []
    for row in pending:
        ticker = row[_TICKER_INDEX]
        ms = _ms_floor(row[_TS_INDEX])
        tick = (ticker, ms, _amounts(row))
        if tick in held:
            repeats.append(row)
            continue
        slots = (ms + timedelta(microseconds=k) for k in range(_SLOTS_PER_MS))
        slot = next((at for at in slots if (ticker, at) not in taken), None)
        if slot is None:
            no_slot.append(row)
            continue
        taken.add((ticker, slot))
        held.add(tick)
        placed.append(_with_ts(row, slot))
    return placed, repeats, no_slot


class NetFlowHandler(Handler):
    """net_flow:<TICKER> channels → ws_net_flow_per_ticker table.

    Single shared instance across all per-ticker subscriptions.
    """

    # Safe to flush a subset again: a DO NOTHING insert, then ``flushed_through`` moves
    # forward, so halves in order behave as two batches.
    isolate_bad_rows = True
    # A held batch can run again: a DO NOTHING insert; flushed_through moves only on success.
    hold_on_outage = True

    def __init__(self) -> None:
        # Channel name is descriptive — the daemon registers this same
        # instance for every net_flow:<TICKER> entry in the channel→
        # handler map, so /metrics and Sentry tags use the family
        # name, not any individual ticker.
        super().__init__(name="net_flow")
        # The newest tick stamp among the rows this handler has finished with:
        # each was written, skipped by ON CONFLICT because the table already held
        # it, or lost to a failed flush (those are not retried, so the next good
        # batch moves the mark past them). A flush that fails on an outage error is
        # the exception: ``hold_on_outage`` holds that batch and retries it, so while
        # one writer holds, no newer batch flushes and the mark waits. Batches flush
        # in arrival order, so once the mark reaches a stamp, nothing that arrived
        # earlier is still waiting.
        # One value for the whole family, never per ticker, so it stays bounded.
        # It only moves forward, and only after an insert returns, so a flush that
        # raises leaves it where it was. It is capped at the wall clock when the
        # insert returns, because a tick stamped a few minutes ahead (the parser
        # allows 5) would otherwise pin the mark ahead and claim a catch-up that has
        # not happened. The cap uses the clock at flush time, not at arrival, so a
        # backlog longer than a tick's lead can still leave the mark ahead of what
        # has arrived. Rows the enqueue drop policies discard at the queue never
        # reach a flush, so the mark moves past them without counting them. None
        # until the first flush, and again after a restart.
        self.flushed_through: datetime | None = None

    def _transform(self, payload: dict) -> tuple | None:
        ticker = payload.get("ticker")
        if not isinstance(ticker, str) or not ticker:
            rate_limited_log.warning(
                scope="net_flow",
                kind="missing_ticker",
                message="net_flow payload missing ticker",
                extra={"sample": str(payload)[:200]},
            )
            return None

        # WS gives ms-epoch int. UW's docs use `time`; defensive aliases
        # in case the key drifts, each parsed in turn so the first that parses
        # wins. The shared parser returns None for a stamp outside
        # [2000-01-01, now + 5 min] and for non-finite values, so a 0 can't land
        # as a 1970 tick inside a rollup sum and "Infinity" can't raise. Parsing
        # per alias, not the first non-None raw value, keeps an unusable `time`
        # from hiding a valid `tape_time`; the common case (UW sends only `time`)
        # is one call.
        ts = None
        for key in _TIME_KEYS:
            ts = timestamps.parse_timestamp(payload.get(key))
            if ts is not None:
                break
        if ts is None:
            rate_limited_log.warning(
                scope="net_flow",
                kind="missing_time",
                message="net_flow missing or implausible time",
                # The raw values: a units flip would otherwise drop every tick
                # with nothing in the log to show why (as `missing_ticker` does).
                # `raw_`-prefixed: the JSON line has a `time` of its own.
                extra={
                    "ticker": ticker,
                    "sample": str(payload)[:200],
                    **{f"raw_{key}": payload.get(key) for key in _TIME_KEYS},
                },
            )
            state.handler(self.name).bad_stamps += 1
            return None

        raw_ncp = payload.get("net_call_prem")
        raw_npp = payload.get("net_put_prem")
        raw_ncv = payload.get("net_call_vol")
        raw_npv = payload.get("net_put_vol")
        # NUMERIC(18, 2) NOT NULL: a premium that is not a number or does not fit
        # comes back None and rejects the row below.
        net_call_prem = numbers.to_decimal(raw_ncp, precision=18, scale=2)
        net_put_prem = numbers.to_decimal(raw_npp, precision=18, scale=2)
        # INTEGER NOT NULL, likewise.
        net_call_vol = numbers.to_int(raw_ncv, bits=32)
        net_put_vol = numbers.to_int(raw_npv, bits=32)
        parsed = (net_call_prem, net_put_prem, net_call_vol, net_put_vol)
        if any(value is None for value in parsed):
            # All four are required by the schema (NOT NULL). Reject the
            # whole row rather than silently writing partial data.
            extra = {
                "ticker": ticker,
                "ncp": str(net_call_prem),
                "ncv": net_call_vol,
                "npp": str(net_put_prem),
                "npv": net_put_vol,
                # A premium or a volume is None for a value the column cannot hold,
                # so the raw ones ride along, cut like `sample`: they show a units
                # change.
                "raw_ncp": str(raw_ncp)[:200],
                "raw_npp": str(raw_npp)[:200],
                "raw_ncv": str(raw_ncv)[:200],
                "raw_npv": str(raw_npv)[:200],
            }
            raws = (raw_ncp, raw_npp, raw_ncv, raw_npv)
            # A field UW sent that no column can hold is an error, which reaches Sentry
            # (at most once a minute); one that was left out stays a warning.
            if any(
                value is None and unusable.was_sent(raw)
                for value, raw in zip(parsed, raws, strict=True)
            ):
                rate_limited_log.error(
                    scope="net_flow",
                    kind="unusable_numeric_field",
                    message="net_flow numeric field no column can hold",
                    extra=extra,
                )
            else:
                rate_limited_log.warning(
                    scope="net_flow",
                    kind="missing_numeric_field",
                    message="net_flow missing required numeric field",
                    extra=extra,
                )
            return None

        return (
            ticker,
            ts,
            net_call_prem,
            net_call_vol,
            net_put_prem,
            net_put_vol,
            payload,  # raw_payload — full original dict
        )

    async def _flush(self, rows: list[tuple]) -> int:
        written = await db.bulk_insert_ignore_conflict(
            table=_TABLE,
            columns=_COLUMNS,
            rows=rows,
            conflict_cols=_CONFLICT_COLS,
        )
        # Only after the insert has returned: a flush that raises never gets here.
        # A row ON CONFLICT skipped counts, since one is already in the table.
        newest = max((row[_TS_INDEX] for row in rows), default=None)
        if newest is not None:
            reached = min(newest, datetime.now(UTC))  # see flushed_through in __init__
            if self.flushed_through is None or reached > self.flushed_through:
                self.flushed_through = reached
        return written
