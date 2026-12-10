#!/usr/bin/env python
"""The lottery exit study: pull its history once, to local Parquet, then check it and tune the exit rule on it.

The study tests a new exit rule on every landed session since 2026-01-02. This
file holds its subcommands; so far four:

  neon   every fire of each landed date, the date's net flow for the fired
         tickers, all of lottery_ticker_stats and the active feed cutoffs, from
         Neon (read-only, 05:00 to 18:00 CT only).
  tape   the prints of the fired contracts, from the Full Tape in R2.
  check  three checks of the pulled data, in R2 and the folder; exit 1 if any
         fails. The flow's minute stamps against the tape (all must be 0
         minutes out); today's rule against the stored values on three dates;
         and the old tape layout on 2026-04-15.
  tune   prices the first entry of each contract under all 96 settings of
         GRID over the tune window and picks the best score. Reads only the
         folder: no env file, no Neon, no R2.

Files under --out-dir (default docs/tmp/lottery-exit-fix, which git ignores:
they hold values computed from Unusual Whales data and the repo is public):

  fires/{date}.parquet             the date's fires
  flow/{date}.parquet              ticker, option_type ('C' | 'P'), ts, value
  tape/{date}-fulltape.parquet     executed_at, option_chain_id, price,
                                   canceled, nbbo_bid, nbbo_ask, size
  ticker_stats.parquet             lottery_ticker_stats as it stands
  feed_cutoffs.json                the active weights' version and tier cutoffs
  tune.csv                         a row a setting: the five values, entries,
                                   days, mean, sd, score, rank
  choice.json                      the best setting, under ExitSettings' field
                                   names, and its score

The tape file carries the Full Tape's own name, so
`configure_archive(out_dir / 'tape', 'fulltape')` and the production loader
(`load_parquet_chain_index`) read it unchanged. Its rows keep the source's
order: the loader's sort is stable, so two prints of one contract in one
microsecond must stay in the order the tape has them.

Every file is written to a `.part` sibling and renamed, so a killed run leaves
no half-written day under a final name. A date counts as done when its final
file exists, never a `.part`. For `neon`, a date is done once both its fires
and its flow file exist, and the fires file is written last, so `tape` can take
a fires file as proof that the date was pulled whole.

The study writes nothing to Neon or R2. A date that fails is named with its
exception's class and nothing else (a database or R2 error's text can hold a
connection string), the run goes on, and the exit code is 1 at the end. Exit 2:
bad usage, no env file, or Neon asleep.

Usage (from the repo root; secrets come from .env.local, never printed):

    ml/.venv/Scripts/python scripts/lottery_exit_study.py neon
    ml/.venv/Scripts/python scripts/lottery_exit_study.py tape
    ml/.venv/Scripts/python scripts/lottery_exit_study.py check
    ml/.venv/Scripts/python scripts/lottery_exit_study.py tune
"""

from __future__ import annotations

import argparse
import dataclasses
import io
import itertools
import json
import os
import re
import sys
import time
from collections import Counter
from collections.abc import Iterable, Iterator, Sequence
from contextlib import contextmanager, redirect_stdout
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

import enrich_lottery_outcomes as enrich
import numpy as np
import pandas as pd
from enrich_lottery_outcomes import ExitSettings, Quotes

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent
DEFAULT_OUT_DIR = REPO_ROOT / 'docs' / 'tmp' / 'lottery-exit-fix'

# The first landed tape, so the report can say what every day of the recompute
# would lose; and the last session before the study.
STUDY_FROM = '2026-01-02'
STUDY_TO = '2026-12-08'

# The settings are tuned on the first window and graded on the second, which
# `tune` never reads.
TUNE = ('2026-05-01', '2026-07-22')
CONFIRM = ('2026-09-08', '2026-12-08')

# The grid, the defaults first: the first of equal scores wins, so a tie goes
# to the defaults.
GRID: tuple[ExitSettings, ...] = tuple(
    ExitSettings(window, persist, drop, grace, trigger_is_peak)
    for window, persist, drop, grace, trigger_is_peak in itertools.product(
        (5, 10), (3, 5), (0.05, 0.10, 0.20, 0.30), (0, 15, 30), (True, False)
    )
)

# check: the flow's minute stamps against the tape's own premium.
TS_TICKERS = ('TSLA', 'NVDA', 'AAPL')
TS_DAYS = ('2026-05-20', '2026-07-15', '2026-10-20')
# check: today's rule against the stored values of fires tagged fulltape
# version 1, on the date of each window with the most such values.
EXTRACTION_WINDOWS = (
    ('2026-07-01', '2026-07-22'),
    ('2026-09-08', '2026-10-31'),
    ('2026-11-01', '2026-12-08'),
)
EXTRACTION_MIN_VALUES = 500
EXTRACTION_MIN_SHARE = 0.995
EXTRACTION_TOLERANCE = 0.01  # percentage points
# The stored values are version 1 whatever the rule's version is by then.
STORED_VERSION = 1
# check: the January to April tape layout, whose stored values carry no tag.
OLD_LAYOUT_DAY = '2026-04-15'
OLD_LAYOUT_MIN_SHARE = 0.90
# Fewer shared minutes than this make a correlation meaningless.
MIN_COMMON_MINUTES = 3

# Neon sleeps from 18:00 to 05:00 CT, and a query would wake it.
CT = ZoneInfo('America/Chicago')
NEON_AWAKE_FROM_HOUR = 5
NEON_AWAKE_TO_HOUR = 18

# One DuckDB connection's share of this machine for a tape day.
TAPE_THREADS = 4
TAPE_MEMORY = '4GB'

_DATE_NAME = re.compile(r'^\d{4}-\d{2}-\d{2}$')


def _sql_quote(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


_FIRES_SQL = """
SELECT id, date, underlying_symbol, option_chain_id, option_type, strike, expiry,
       trigger_time_ct, entry_time_ct, inserted_at, entry_price, score,
       direction_gated, realized_flow_inversion_pct, inversion_source,
       inversion_version
FROM lottery_finder_fires
WHERE date = %s
ORDER BY id
"""

# load_matched_flow's window (enrich_lottery_outcomes.py): from UTC midnight for
# exactly 24 hours. One query reads both sides for every fired ticker.
_FLOW_SQL = """
SELECT ticker, ts, net_call_prem, net_put_prem
FROM net_flow_per_ticker_history
WHERE ticker = ANY(%s)
  AND ts >= %s::timestamptz
  AND ts < %s::timestamptz + INTERVAL '24 hours'
ORDER BY ticker, ts ASC, id ASC
"""

_STATS_SQL = 'SELECT * FROM lottery_ticker_stats ORDER BY ticker'

# file_row_number is the row's place in the file. The semi join may hand rows
# back in any order, so the output is put back in the source's.
_TAPE_SQL = """
SELECT executed_at, option_chain_id, price, canceled, nbbo_bid, nbbo_ask, size
FROM read_parquet(?, file_row_number = true)
WHERE option_chain_id IN (SELECT chain FROM fired)
ORDER BY file_row_number
"""

# Postgres type OIDs, as psycopg2 reports them in cursor.description.
_PG_BOOL = 16
_PG_INTS = frozenset({20, 21, 23})  # int8, int2, int4
_PG_TEXTS = frozenset({25, 1042, 1043})  # text, bpchar, varchar
_PG_FLOATS = frozenset({700, 701, 1700})  # float4, float8, numeric
_PG_DATE = 1082
_PG_TIMESTAMPTZ = 1184


# ── Paths and "done" ────────────────────────────────────────────────────────


def fires_path(out_dir: Path, date: str) -> Path:
    return out_dir / 'fires' / f'{date}.parquet'


def flow_path(out_dir: Path, date: str) -> Path:
    return out_dir / 'flow' / f'{date}.parquet'


def tape_path(out_dir: Path, date: str) -> Path:
    return out_dir / 'tape' / f'{date}-fulltape.parquet'


def fires_dates(out_dir: Path, window: tuple[str, str]) -> list[str]:
    """Dates with a fires file inside `window` (both ends in), ascending."""
    folder = out_dir / 'fires'
    if not folder.is_dir():
        return []
    return sorted(
        p.stem
        for p in folder.glob('*.parquet')
        if _DATE_NAME.match(p.stem) and window[0] <= p.stem <= window[1]
    )


def tape_todo(out_dir: Path) -> list[str]:
    """Dates of the study with a fires file and no tape file, ascending.

    Only a final name counts as a file: a `.part` left by a killed run is not a
    finished day, so its date is still to do.
    """
    return [
        d
        for d in fires_dates(out_dir, (STUDY_FROM, STUDY_TO))
        if not tape_path(out_dir, d).is_file()
    ]


# ── Atomic writes ───────────────────────────────────────────────────────────


@contextmanager
def _atomic_target(path: Path) -> Iterator[Path]:
    """The `.part` sibling to write to; renamed over `path` when the block ends
    cleanly, removed when it raises. `path` itself is touched only by the
    rename, so it holds the old file or the whole new one, never half of it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_name(path.name + '.part')
    part.unlink(missing_ok=True)
    try:
        yield part
        os.replace(part, path)
    except BaseException:
        part.unlink(missing_ok=True)
        raise


def write_parquet_atomic(frame: pd.DataFrame, path: Path) -> None:
    with _atomic_target(path) as part:
        frame.to_parquet(part, index=False)


def write_json_atomic(payload: dict[str, Any], path: Path) -> None:
    with _atomic_target(path) as part:
        part.write_text(json.dumps(payload, indent=2) + '\n', encoding='utf-8')


def write_csv_atomic(frame: pd.DataFrame, path: Path) -> None:
    with _atomic_target(path) as part:
        frame.to_csv(part, index=False)


# ── Neon: reading ───────────────────────────────────────────────────────────


def neon_is_awake(now: datetime) -> bool:
    """True from 05:00 up to, not including, 18:00 Central, as `now` reads there."""
    if now.tzinfo is None:
        raise ValueError('neon_is_awake needs a timezone-aware time')
    return NEON_AWAKE_FROM_HOUR <= now.astimezone(CT).hour < NEON_AWAKE_TO_HOUR


class UnmappedColumnType(ValueError):
    """A result column of a Postgres type `_column` has no dtype for. Named so
    that the class alone, which is all a failed date prints, says what broke."""


def _column(values: list[Any], type_code: int) -> pd.Series:
    """One result column with a dtype that depends on its Postgres type alone,
    so a day with no rows and a day with NULLs write the same schema as the rest.
    NUMERIC arrives from psycopg2 as Decimal; it becomes float64."""
    if type_code in _PG_FLOATS:
        return pd.Series(
            [np.nan if v is None else float(v) for v in values], dtype='float64'
        )
    if type_code in _PG_INTS:
        return pd.Series(values, dtype='Int64')
    if type_code == _PG_BOOL:
        flags = pd.Series(values, dtype='boolean')
        return flags if flags.isna().any() else flags.astype('bool')
    if type_code == _PG_DATE:
        return pd.Series(
            [None if v is None else v.isoformat() for v in values], dtype='str'
        )
    if type_code == _PG_TIMESTAMPTZ:
        stamps = pd.to_datetime(pd.Series(values, dtype='object'), utc=True)
        return stamps.astype('datetime64[us, UTC]')
    if type_code in _PG_TEXTS:
        return pd.Series(values, dtype='str')
    raise UnmappedColumnType(f'no column mapping for Postgres type {type_code}')


def frame_from_cursor(cur: Any) -> pd.DataFrame:
    """The rows of the cursor's last SELECT, in the cursor's order."""
    rows = cur.fetchall()
    return pd.DataFrame(
        {
            col[0]: _column([row[i] for row in rows], col[1])
            for i, col in enumerate(cur.description)
        }
    )


def pull_flow(cur: Any, date: str, tickers: Sequence[str]) -> pd.DataFrame:
    """The date's net flow for `tickers`: ticker, option_type, ts, value.

    One query reads both sides; the call premium becomes the 'C' rows and the
    put premium the 'P' rows. A NULL or non-finite value is dropped, as
    load_matched_flow drops it, one side at a time. Ordered by ticker, side,
    then time.
    """
    if tickers:
        midnight = f'{date}T00:00:00Z'
        cur.execute(_FLOW_SQL, (list(tickers), midnight, midnight))
        raw = frame_from_cursor(cur)
    else:
        raw = pd.DataFrame(
            {
                'ticker': pd.Series([], dtype='str'),
                'ts': pd.Series([], dtype='datetime64[us, UTC]'),
                'net_call_prem': pd.Series([], dtype='float64'),
                'net_put_prem': pd.Series([], dtype='float64'),
            }
        )
    sides = []
    for option_type, column in (('C', 'net_call_prem'), ('P', 'net_put_prem')):
        side = pd.DataFrame(
            {
                'ticker': raw['ticker'],
                'option_type': pd.Series(option_type, index=raw.index, dtype='str'),
                'ts': raw['ts'],
                'value': raw[column],
            }
        )
        sides.append(side[np.isfinite(side['value'])])
    flow = pd.concat(sides, ignore_index=True)
    return flow.sort_values(
        ['ticker', 'option_type', 'ts'], kind='stable', ignore_index=True
    )


def pull_neon_day(con: Any, date: str, out_dir: Path) -> tuple[int, int]:
    """Write the date's flow, then its fires: `tape` takes a fires file as proof
    that the date was pulled whole, so it goes last. Returns (fires, flow rows)."""
    with con.cursor() as cur:
        cur.execute(_FIRES_SQL, (date,))
        fires = frame_from_cursor(cur)
        tickers = sorted(fires['underlying_symbol'].dropna().unique())
        flow = pull_flow(cur, date, tickers)
    write_parquet_atomic(flow, flow_path(out_dir, date))
    write_parquet_atomic(fires, fires_path(out_dir, date))
    return len(fires), len(flow)


def pull_reference(con: Any, out_dir: Path) -> str:
    """All of lottery_ticker_stats and the active weights' feed cutoffs.
    Returns the weights' version; raises ActiveWeightsError when they can't be
    read."""
    from _report_weights import FeedCutoffs, load_active_weights

    with con.cursor() as cur:
        cur.execute(_STATS_SQL)
        stats = frame_from_cursor(cur)
    version, weights = load_active_weights(con, 'study')
    cutoffs = FeedCutoffs.from_weights(weights)
    write_parquet_atomic(stats, out_dir / 'ticker_stats.parquet')
    write_json_atomic(
        {
            'version': version,
            'tier1_min_score': cutoffs.tier1_min_score,
            'tier2_min_score': cutoffs.tier2_min_score,
        },
        out_dir / 'feed_cutoffs.json',
    )
    return version


# ── R2: reading ─────────────────────────────────────────────────────────────


def extract_tape_day(con: Any, url: str, chains: Sequence[str], out: Path) -> None:
    """Copy the fired chains' prints of one Full Tape day to `out`.

    `con` is a DuckDB connection and `url` the day's Parquet (s3:// or local).
    Only the seven columns the loader reads come across, with the source's own
    column types, and the rows keep the source's order. A day with no chains
    writes an empty file, so it counts as done.
    """
    fired = pd.DataFrame({'chain': pd.Series(list(chains), dtype='str')})
    con.register('fired', fired)
    try:
        relation = con.sql(_TAPE_SQL, params=[url])
        with _atomic_target(out) as part:
            relation.write_parquet(str(part))
    finally:
        con.unregister('fired')


def fired_chains(out_dir: Path, date: str) -> list[str]:
    frame = pd.read_parquet(fires_path(out_dir, date), columns=['option_chain_id'])
    return sorted(frame['option_chain_id'].dropna().unique())


def tape_day_counts(out: Path) -> tuple[int, int]:
    """(rows, chains with at least one print) of an extracted tape day. A fired
    chain the tape has no print for is silent in the file, so the count is how
    a short landing shows."""
    frame = pd.read_parquet(out, columns=['option_chain_id'])
    return len(frame), int(frame['option_chain_id'].nunique())


# ── The rule on a day ───────────────────────────────────────────────────────

FlowSeries = list[tuple[datetime, float]]


@dataclass(frozen=True)
class FireInputs:
    """What the rule needs for one fire, built once by prepare_day and priced
    under as many settings as are asked for. All times are aware."""

    id: int
    date: str
    quotes: Quotes
    minute0: datetime
    cum: np.ndarray
    trigger_ts: datetime
    entry_ts: datetime
    entry_price: float
    inserted_at: datetime


class DayScore(NamedTuple):
    mean: float  # of the days' mean returns
    sd: float  # of the days' mean returns, ddof=1
    score: float  # mean / sd
    days: int


def first_entries(fires: pd.DataFrame) -> pd.DataFrame:
    """The live fires, the earliest trigger of each contract on each date.

    Live is the rule's own line (a fire inserted within LIVE_MAX_LAG of its
    trigger; the rest were rebuilt from history and nobody could have traded
    them). The earliest is by trigger time, not alert_seq; the id breaks a tie
    so the choice never depends on row order. Ordered by id.
    """
    lag = fires['inserted_at'] - fires['trigger_time_ct']
    live = fires[lag <= pd.Timedelta(enrich.LIVE_MAX_LAG)]
    ordered = live.sort_values(
        ['date', 'option_chain_id', 'trigger_time_ct', 'id'], kind='stable'
    )
    first = ordered.drop_duplicates(['date', 'option_chain_id'], keep='first')
    return first.sort_values('id', kind='stable').reset_index(drop=True)


def _load_chains(
    out_dir: Path, day: str, fires: pd.DataFrame
) -> dict[str, pd.DataFrame]:
    """The fired chains' prints through the production loader, which exits the
    process on a missing file: a missing one raises here, where it can be named."""
    if not tape_path(out_dir, day).is_file():
        raise FileNotFoundError(f'no tape file for {day}')
    enrich.configure_archive(out_dir / 'tape', 'fulltape')
    chains = set(fires['option_chain_id'].dropna())
    return enrich.load_parquet_chain_index(day, chains, include_nbbo=True)


def _load_flows(out_dir: Path, day: str) -> dict[tuple[str, str], FlowSeries]:
    """The date's net flow by (ticker, 'C' | 'P'), as load_matched_flow returns
    one: (time, value) pairs in time order."""
    path = flow_path(out_dir, day)
    if not path.is_file():
        raise FileNotFoundError(f'no flow file for {day}')
    flow = pd.read_parquet(path).sort_values(
        ['ticker', 'option_type', 'ts'], kind='stable'
    )
    return {
        (ticker, side): [
            (ts.to_pydatetime(), float(value))
            for ts, value in zip(group['ts'], group['value'], strict=True)
        ]
        for (ticker, side), group in flow.groupby(['ticker', 'option_type'], sort=False)
    }


def prepare_day(
    out_dir: Path, day: str, fires: pd.DataFrame
) -> tuple[list[FireInputs], dict[int, str]]:
    """The fires of `day` that can be priced, ready to price, and why each of
    the others can't: `no_chain` (no usable print of its contract in the tape),
    `bad_entry` (an entry price that is not a number to divide by) or
    `input_missing` (no net flow for its ticker and side), checked in that
    order, as run_flow_inversion_pass checks them.

    The flow series and the quotes are built here, once, so pricing a fire
    under another setting repeats none of it. A contract's fires share its
    quotes.
    """
    if fires.empty:
        return [], {}
    chains = _load_chains(out_dir, day, fires)
    flows = _load_flows(out_dir, day)
    quotes: dict[str, Quotes] = {}
    inputs: list[FireInputs] = []
    left_out: dict[int, str] = {}
    for fire in fires.itertuples(index=False):
        fire_id = int(fire.id)
        chain = chains.get(fire.option_chain_id)
        entry_price = float(fire.entry_price)
        if chain is None:
            left_out[fire_id] = 'no_chain'
            continue
        if not enrich.usable_entry(entry_price):
            left_out[fire_id] = 'bad_entry'
            continue
        flow = flows.get((fire.underlying_symbol, fire.option_type))
        if not flow:
            left_out[fire_id] = 'input_missing'
            continue
        if fire.option_chain_id not in quotes:
            quotes[fire.option_chain_id] = enrich.usable_quotes(chain)
        trigger_ts = fire.trigger_time_ct.to_pydatetime()
        minute0, cum = enrich.cumulative_flow(flow, trigger_ts)
        inputs.append(
            FireInputs(
                id=fire_id,
                date=day,
                quotes=quotes[fire.option_chain_id],
                minute0=minute0,
                cum=cum,
                trigger_ts=trigger_ts,
                entry_ts=fire.entry_time_ct.to_pydatetime(),
                entry_price=entry_price,
                inserted_at=fire.inserted_at.to_pydatetime(),
            )
        )
    return inputs, left_out


def _naive_utc(moment: datetime) -> np.datetime64:
    return np.datetime64(moment.astimezone(UTC).replace(tzinfo=None), 'us')


def _instants(values: list[datetime | None]) -> pd.Series:
    stamps = pd.to_datetime(pd.Series(values, dtype='object'), utc=True)
    return stamps.astype('datetime64[us, UTC]')


def _exit_at_the_ask(
    f: FireInputs, screen: datetime, eod: datetime, settings: ExitSettings
) -> enrich.RolloverExit:
    """The rule for a buyer who pays the ask: the entry is the ask of the first
    usable quote at or after S (`screen`) and no later than the close, and that
    quote's time is both E and S. No such quote: no value."""
    at = f.quotes.at
    entry = int(np.searchsorted(at, _naive_utc(screen), side='left'))
    last = int(np.searchsorted(at, _naive_utc(eod), side='right'))
    if entry >= last:
        return enrich.RolloverExit(None, None, 'no_usable_quote', None)
    quote_ts = enrich._quote_ts(at[entry])
    return enrich.exit_from_cumulative(
        f.quotes, f.minute0, f.cum, float(f.quotes.ask[entry]),
        quote_ts, quote_ts, eod, settings,
    )


def price(
    inputs: Iterable[FireInputs], settings: ExitSettings, at_ask: bool = False
) -> pd.DataFrame:
    """The rule under `settings`, fire by fire: id, date, pct (NaN for no
    value), status, signal_ts and exit_ts (NaT where there is none).

    With `at_ask` the entry is the ask of the first usable quote at or after S
    rather than the recorded entry price; see _exit_at_the_ask."""
    rows: list[tuple[int, str, float, str, datetime | None, datetime | None]] = []
    for f in inputs:
        screen = enrich.on_screen_at(f.trigger_ts, f.entry_ts, f.inserted_at)
        eod = enrich.eod_ct_for_trigger(f.trigger_ts)
        if at_ask:
            result = _exit_at_the_ask(f, screen, eod, settings)
        else:
            result = enrich.exit_from_cumulative(
                f.quotes, f.minute0, f.cum, f.entry_price, f.entry_ts, screen, eod,
                settings,
            )
        pct = np.nan if result.pct is None else result.pct
        rows.append((f.id, f.date, pct, result.status, result.signal_ts, result.exit_ts))
    return pd.DataFrame(
        {
            'id': pd.Series([r[0] for r in rows], dtype='int64'),
            'date': pd.Series([r[1] for r in rows], dtype='str'),
            'pct': pd.Series([r[2] for r in rows], dtype='float64'),
            'status': pd.Series([r[3] for r in rows], dtype='str'),
            'signal_ts': _instants([r[4] for r in rows]),
            'exit_ts': _instants([r[5] for r in rows]),
        }
    )


def day_score(pct: pd.Series, day: pd.Series) -> DayScore:
    """One number a day, the average return of that day's entries, so a busy
    day weighs what a quiet one does; then the mean of those days over their
    sample standard deviation. A fire with no value is left out, and a day with
    none is not a day. No score (NaN) without two days that differ."""
    frame = pd.DataFrame({'pct': pct.to_numpy('float64'), 'day': day.to_numpy()})
    daily = frame.groupby('day')['pct'].mean().dropna()
    mean, sd = float(daily.mean()), float(daily.std(ddof=1))
    return DayScore(mean, sd, mean / sd if sd > 0 else np.nan, len(daily))


# ── tune ────────────────────────────────────────────────────────────────────


def run_tune(out_dir: Path) -> int:
    """Price the first entries of every tune-window day under every setting of
    GRID and keep the best score. One day's inputs are in memory at a time; the
    confirm window is never read."""
    days = fires_dates(out_dir, TUNE)
    if not days:
        print(
            f'no fires file from {TUNE[0]} to {TUNE[1]}: run neon first',
            file=sys.stderr,
        )
        return 1
    unready = [
        d for d in days
        if not (flow_path(out_dir, d).is_file() and tape_path(out_dir, d).is_file())
    ]
    if unready:
        print(
            f'no flow or tape file for: {", ".join(unready)} (run neon and tape)',
            file=sys.stderr,
        )
        return 1

    pct_of: list[list[np.ndarray]] = [[] for _ in GRID]
    day_of: list[np.ndarray] = []
    left_out: Counter[str] = Counter()
    for day in days:
        started = time.monotonic()
        try:
            entries = first_entries(pd.read_parquet(fires_path(out_dir, day)))
            inputs, skipped = prepare_day(out_dir, day, entries)
            for slot, settings in zip(pct_of, GRID, strict=True):
                slot.append(price(inputs, settings)['pct'].to_numpy())
        except Exception as exc:
            _report_failure(day, exc)
            return 1
        left_out.update(skipped.values())
        day_of.append(np.full(len(inputs), day, dtype=object))
        secs = time.monotonic() - started
        print(f'{day} entries={len(inputs):,} secs={secs:.1f}', flush=True)
        del entries, inputs  # the next day's load must not find this one's

    days_of_entries = pd.Series(np.concatenate(day_of), dtype='str')
    rows = []
    for settings, parts in zip(GRID, pct_of, strict=True):
        pct = pd.Series(np.concatenate(parts), dtype='float64')
        scored = day_score(pct, days_of_entries)
        rows.append(
            {
                **dataclasses.asdict(settings),
                'entries': int(pct.notna().sum()),
                'days': scored.days,
                'mean': scored.mean,
                'sd': scored.sd,
                'score': scored.score,
            }
        )
    table = pd.DataFrame(rows)
    # Best score first; equal scores in GRID order (the defaults lead).
    table['rank'] = (
        table['score'].rank(ascending=False, method='first', na_option='bottom')
    ).astype('int64')

    priced = int(table.loc[0, 'entries'])
    notes = dict(left_out)
    if len(days_of_entries) > priced:
        notes['no_usable_quote'] = len(days_of_entries) - priced
    # The score counts the days with a priced entry, and that is the number the
    # spec compares with 55; a day whose entries all go unpriced is not one.
    scored_days = int(table.loc[0, 'days'])
    shown_days = f'{scored_days}'
    if scored_days != len(days):
        shown_days += f' ({len(days)} with a fires file)'
    print(f'tune: days={shown_days} entries={priced:,}', flush=True)
    if notes:
        listed = ' '.join(f'{reason}={count}' for reason, count in sorted(notes.items()))
        print(f'left out: {listed}', flush=True)

    best = table.loc[table['rank'] == 1].iloc[0]
    if pd.isna(best['score']):
        print('no score: the days do not differ enough to rank a setting', file=sys.stderr)
        return 1
    winner = GRID[int(best.name)]
    write_csv_atomic(table, out_dir / 'tune.csv')
    write_json_atomic(
        {**dataclasses.asdict(winner), 'score': float(best['score'])},
        out_dir / 'choice.json',
    )
    print(f'best: {winner} score={best["score"]:.4f}', flush=True)
    print(
        f'defaults: score={table.loc[0, "score"]:.4f} rank={int(table.loc[0, "rank"])}',
        flush=True,
    )
    return 0


# ── check: the flow's timestamps ────────────────────────────────────────────

_NO_MINUTES = pd.Series([], dtype='float64', index=pd.Index([], dtype='int64'))

# The tape's own net premium a minute: premium tagged ask_side less premium
# tagged bid_side. The tag list reads `{a,b}` on new tapes and `a,b` on old
# ones, so it is matched with LIKE. epoch_ms reads naive and aware timestamps
# alike (epoch() is fractional), and the cancelled flag is a BOOLEAN or the
# text 'f' / 't'.
_TAPE_MINUTES_SQL = """
SELECT underlying_symbol AS ticker,
       upper(left(option_type, 1)) AS side,
       epoch_ms(executed_at) // 60000 AS minute,
       SUM(CASE WHEN tags LIKE '%ask_side%' THEN CAST(premium AS DOUBLE) ELSE 0 END)
         - SUM(CASE WHEN tags LIKE '%bid_side%' THEN CAST(premium AS DOUBLE) ELSE 0 END)
         AS value
FROM read_parquet(?)
WHERE underlying_symbol IN ({tickers})
  AND lower(CAST(canceled AS VARCHAR)) IN ('false', 'f', '0')
  AND epoch_ms(executed_at) // 60000 >= ?
  AND epoch_ms(executed_at) // 60000 < ?
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3
""".format(tickers=', '.join(_sql_quote(t) for t in TS_TICKERS))


def _session_minutes(day: str) -> tuple[int, int]:
    """The session, 08:30 up to 15:00 CT, as epoch minutes [first, last)."""
    d = datetime.fromisoformat(day)
    opening = datetime(d.year, d.month, d.day, 8, 30, tzinfo=CT)
    closing = datetime(d.year, d.month, d.day, 15, 0, tzinfo=CT)
    return int(opening.timestamp()) // 60, int(closing.timestamp()) // 60


def tape_minutes(con: Any, url: str, day: str) -> dict[tuple[str, str], pd.Series]:
    """The tape's net premium of each (ticker, 'C' | 'P') by epoch minute over
    the session of `day`. `con` is a DuckDB connection, `url` the day's
    Parquet. Only the checked tickers are read, so the scan stays small."""
    first, last = _session_minutes(day)
    rows = con.execute(_TAPE_MINUTES_SQL, [url, first, last]).fetchall()
    series: dict[tuple[str, str], tuple[list[int], list[float]]] = {}
    for ticker, side, minute, value in rows:
        minutes, values = series.setdefault((ticker, side), ([], []))
        minutes.append(int(minute))
        values.append(float(value))
    return {
        key: pd.Series(values, index=pd.Index(minutes, dtype='int64'), dtype='float64')
        for key, (minutes, values) in series.items()
    }


def flow_minutes(out_dir: Path, day: str) -> dict[tuple[str, str], pd.Series]:
    """The date's net flow of each (ticker, 'C' | 'P') by epoch minute, the
    minute each row starts, over the session of `day`."""
    path = flow_path(out_dir, day)
    if not path.is_file():
        raise FileNotFoundError(f'no flow file for {day}')
    flow = pd.read_parquet(path)
    first, last = _session_minutes(day)
    since = flow['ts'] - pd.Timestamp('1970-01-01', tz='UTC')
    flow = flow.assign(minute=since // pd.Timedelta(minutes=1))
    flow = flow[(flow['minute'] >= first) & (flow['minute'] < last)]
    return {
        (ticker, side): group.groupby('minute')['value'].sum()
        for (ticker, side), group in flow.groupby(['ticker', 'option_type'])
    }


def best_shift(flow: pd.Series, tape: pd.Series) -> int:
    """The shift s in (-1, 0, 1) for which the flow at minute m correlates best
    with the tape at minute m + s, on the minutes both hold (Pearson). Both
    series are indexed by minute. A tie goes to 0. A series that is empty or
    constant has no best shift, and nor do series with fewer than
    MIN_COMMON_MINUTES minutes in common."""
    for name, series in (('flow', flow), ('tape', tape)):
        if series.empty:
            raise ValueError(f'the {name} series is empty')
        if not series.index.is_unique:
            raise ValueError(f'the {name} series repeats a minute')
        if series.nunique() < 2:
            raise ValueError(f'the {name} series is constant')
    scores: dict[int, float] = {}
    for shift in (0, -1, 1):
        # the tape at m + shift, filed under m
        moved = pd.Series(tape.to_numpy(), index=tape.index - shift)
        both = pd.concat([flow, moved], axis=1, join='inner')
        if len(both) < MIN_COMMON_MINUTES:
            raise ValueError(
                f'fewer than {MIN_COMMON_MINUTES} minutes in common at shift {shift}'
            )
        r = both.iloc[:, 0].corr(both.iloc[:, 1])
        if np.isnan(r):
            raise ValueError(f'the series do not vary together at shift {shift}')
        scores[shift] = float(r)
    return max(scores, key=scores.__getitem__)


def check_timestamps(con: Any, out_dir: Path) -> list[str]:
    """The flow's minute stamps against the tape: for each of the 18 series
    (TS_TICKERS, calls and puts, on TS_DAYS) the best shift must be 0. Prints a
    line a series and returns the failures, each already printed as `FAIL`."""
    helpers = _load_helpers()
    failures: list[str] = []
    at_zero = total = 0
    for day in TS_DAYS:
        problem = None
        flow: dict[tuple[str, str], pd.Series] = {}
        tape: dict[tuple[str, str], pd.Series] = {}
        try:
            flow = flow_minutes(out_dir, day)
        except FileNotFoundError as exc:
            problem = str(exc)
        except Exception as exc:
            problem = f'the flow file could not be read ({type(exc).__name__})'
        if problem is None:
            try:
                tape = tape_minutes(con, helpers.tape_url(day), day)
            except Exception as exc:  # R2's error text can name the bucket and key
                problem = f'the tape could not be read ({type(exc).__name__})'
        for ticker in TS_TICKERS:
            for kind, side in (('call', 'C'), ('put', 'P')):
                label = f'timestamps {day} {ticker} {kind}'
                total += 1
                if problem is None:
                    try:
                        shift = best_shift(
                            flow.get((ticker, side), _NO_MINUTES),
                            tape.get((ticker, side), _NO_MINUTES),
                        )
                        problem_here = None if shift == 0 else f'best shift {shift}'
                    except ValueError as exc:
                        problem_here = str(exc)
                else:
                    problem_here = problem
                if problem_here is None:
                    at_zero += 1
                    print(f'{label}: best shift 0', flush=True)
                else:
                    failures.append(f'{label}: {problem_here}')
                    print(f'FAIL {label}: {problem_here}', flush=True)
    print(f'timestamps: {at_zero} of {total} series at shift 0', flush=True)
    return failures


# ── check: today's rule against the stored values ───────────────────────────

_SUPERSEDED_DATE = re.compile(r'[\\/](\d{4}-\d{2}-\d{2})-[^\\/]*$')


def superseded_dates(con: Any, pattern: str) -> set[str]:
    """The dates of the `{date}-{etag}.parquet` objects `pattern` (a DuckDB
    glob) matches, as nightly's `fulltape/_superseded/` holds them: a tape
    landed again since its values were written. No match is normal."""
    rows = con.execute('SELECT file FROM glob(?)', [pattern]).fetchall()
    return {m.group(1) for (file,) in rows if (m := _SUPERSEDED_DATE.search(file))}


def _read_fires(out_dir: Path, day: str) -> pd.DataFrame:
    path = fires_path(out_dir, day)
    if not path.is_file():
        raise FileNotFoundError(f'no fires file for {day}')
    return pd.read_parquet(path)


def _tagged(fires: pd.DataFrame) -> pd.Series:
    """The fires tagged fulltape version 1, value or NULL."""
    source = fires['inversion_source'].eq(enrich.TAPE_SOURCE).fillna(False)
    version = fires['inversion_version'].eq(STORED_VERSION).fillna(False)
    return (source & version).astype(bool)


def most_values_date(
    out_dir: Path, window: tuple[str, str], skip: set[str]
) -> str | None:
    """The date of `window` (both ends in) with the most stored values among
    its fires tagged fulltape version 1, leaving out the dates in `skip`. The
    earlier date takes a tie. None when no date holds a value."""
    best, most = None, 0
    for day in fires_dates(out_dir, window):
        if day in skip:
            continue
        fires = pd.read_parquet(
            fires_path(out_dir, day),
            columns=['realized_flow_inversion_pct', 'inversion_source', 'inversion_version'],
        )
        values = int((_tagged(fires) & fires['realized_flow_inversion_pct'].notna()).sum())
        if values > most:
            best, most = day, values
    return best


def stored_matches(stored: pd.Series, today: pd.Series) -> pd.Series:
    """Whether each stored value agrees with today's result: two numbers
    within EXTRACTION_TOLERANCE points, or a NULL beside an undefined result
    (NaN). A NULL beside a number, or a number beside an undefined result,
    does not agree."""
    both_undefined = stored.isna() & today.isna()
    close = (stored - today).abs() <= EXTRACTION_TOLERANCE
    return both_undefined | (stored.notna() & today.notna() & close)


def replay_day(out_dir: Path, day: str, fires: pd.DataFrame) -> pd.DataFrame:
    """Today's rule (simulate_flow_inversion, called as run_flow_inversion_pass
    calls it) on each of `fires`, against the value each holds: id, stored,
    today (NaN where undefined), status and match.

    A fire the pass would have left untagged for want of net flow
    (`input_missing`) never matches: it could not hold a value of this rule.
    """
    chains = _load_chains(out_dir, day, fires)
    flows = _load_flows(out_dir, day)
    minutes: dict[str, FlowSeries] = {}
    rows = []
    for fire in fires.itertuples(index=False):
        today = np.nan
        chain = chains.get(fire.option_chain_id)
        entry_price = float(fire.entry_price)
        flow = flows.get((fire.underlying_symbol, fire.option_type))
        if chain is None:
            status = 'no_chain'
        elif not enrich.usable_entry(entry_price):
            status = 'bad_entry'
        elif not flow:
            status = 'input_missing'
        else:
            if fire.option_chain_id not in minutes:
                minutes[fire.option_chain_id] = enrich.resample_minute_mid(chain)
            pct, _, status = enrich.simulate_flow_inversion(
                minutes[fire.option_chain_id],
                flow,
                entry_price,
                fire.trigger_time_ct.to_pydatetime(),
            )
            if pct is not None and np.isfinite(pct):
                today = pct
        rows.append(
            (int(fire.id), float(fire.realized_flow_inversion_pct), today, status)
        )
    replay = pd.DataFrame(rows, columns=['id', 'stored', 'today', 'status'])
    replay['match'] = stored_matches(replay['stored'], replay['today']) & (
        replay['status'] != 'input_missing'
    )
    return replay


def _shown(value: float) -> str:
    return 'NULL' if np.isnan(value) else f'{value:.4f}'


def _superseded_pattern() -> str:
    return f's3://{os.environ["R2_BUCKET_FULLTAPE"]}/fulltape/_superseded/*'


def check_extraction(con: Any, out_dir: Path) -> list[str]:
    """Today's rule against the stored values of fires tagged fulltape version
    1, on one date a window (EXTRACTION_WINDOWS): the date with the most such
    values, never one whose tape was landed again since (it has a
    `_superseded/{date}-*` object). Each date needs EXTRACTION_MIN_VALUES values
    and EXTRACTION_MIN_SHARE of its tagged fires, value or NULL, to agree. Every
    fire that does not is printed."""
    failures: list[str] = []

    def fail(message: str) -> None:
        failures.append(message)
        print(f'FAIL {message}', flush=True)

    try:
        superseded = superseded_dates(con, _superseded_pattern())
    except Exception as exc:
        fail(f'extraction: the superseded tapes could not be listed ({type(exc).__name__})')
        return failures
    for window in EXTRACTION_WINDOWS:
        try:
            day = most_values_date(out_dir, window, superseded)
        except Exception as exc:
            fail(
                f'extraction {window[0]}..{window[1]}: the fires files could not '
                f'be read ({type(exc).__name__})'
            )
            continue
        if day is None:
            fail(
                f'extraction {window[0]}..{window[1]}: no date holds a stored '
                f'value tagged {enrich.TAPE_SOURCE} version {STORED_VERSION} '
                'that is not superseded'
            )
            continue
        try:
            fires = _read_fires(out_dir, day)
            replay = replay_day(out_dir, day, fires[_tagged(fires)])
        except FileNotFoundError as exc:
            fail(f'extraction {day}: {exc}')
            continue
        except Exception as exc:
            fail(f'extraction {day}: could not be replayed ({type(exc).__name__})')
            continue
        values = int(replay['stored'].notna().sum())
        share = float(replay['match'].mean())
        print(
            f'extraction {day}: {len(replay)} tagged fires, {values} values, '
            f'{int(replay["match"].sum())} match ({share:.1%})',
            flush=True,
        )
        for row in replay[~replay['match']].itertuples():
            print(
                f'  mismatch {day} id={row.id} stored={_shown(row.stored)} '
                f'today={_shown(row.today)} ({row.status})',
                flush=True,
            )
        if values < EXTRACTION_MIN_VALUES:
            fail(f'extraction {day}: {values} values, need {EXTRACTION_MIN_VALUES}')
        if share < EXTRACTION_MIN_SHARE:
            fail(
                f'extraction {day}: {int((~replay["match"]).sum())} of '
                f'{len(replay)} differ ({share:.1%} match, need '
                f'{EXTRACTION_MIN_SHARE:.1%})'
            )
    return failures


def check_old_layout(out_dir: Path) -> list[str]:
    """The January to April tape layout (decimal numerics, naive times) on
    OLD_LAYOUT_DAY, whose stored values carry no tag: at least
    OLD_LAYOUT_MIN_SHARE of the fires that hold one must get a value from
    today's rule. How many of them equal it is printed, not judged."""
    day = OLD_LAYOUT_DAY
    try:
        fires = _read_fires(out_dir, day)
        held = fires[fires['realized_flow_inversion_pct'].notna()]
        if held.empty:
            problem = 'no fire holds a stored value'
        else:
            replay = replay_day(out_dir, day, held)
            problem = None
    except FileNotFoundError as exc:
        problem = str(exc)
    except Exception as exc:
        problem = f'could not be replayed ({type(exc).__name__})'
    if problem is not None:
        print(f'FAIL old layout {day}: {problem}', flush=True)
        return [f'old layout {day}: {problem}']
    valued = int(replay['today'].notna().sum())
    share = valued / len(replay)
    equal = int(replay['match'].sum())
    print(
        f'old layout {day}: {len(replay)} fires hold a value, {valued} get one '
        f"from today's rule ({share:.1%}), {equal} equal it ({equal / len(replay):.1%})",
        flush=True,
    )
    if share < OLD_LAYOUT_MIN_SHARE:
        message = (
            f'old layout {day}: only {valued} of {len(replay)} fires get a value '
            f'({share:.1%}, need {OLD_LAYOUT_MIN_SHARE:.0%})'
        )
        print(f'FAIL {message}', flush=True)
        return [message]
    return []


def run_check(out_dir: Path, env_file: Path) -> int:
    helpers = _load_helpers()
    helpers.load_env_local(env_file)
    try:
        con = helpers.fulltape_connection(threads=TAPE_THREADS, memory_limit=TAPE_MEMORY)
    except Exception as exc:
        print(f'the R2 connection failed: {type(exc).__name__}', file=sys.stderr)
        return 1
    failures: list[str] = []
    try:
        con.execute(f'SET temp_directory = {_sql_quote(str(out_dir / "duckdb-tmp"))}')
        failures += check_timestamps(con, out_dir)
        failures += check_extraction(con, out_dir)
    finally:
        con.close()
    failures += check_old_layout(out_dir)
    print('check: FAILED' if failures else 'check: ok', flush=True)
    return 1 if failures else 0


# ── Subcommands ─────────────────────────────────────────────────────────────


def _load_helpers() -> Any:
    """ml/src's anchor_backfill_extract, which owns the env file, the read-only
    Neon connection and the R2 connection. Imported here, not at the top: it
    needs ml/src on the path (and this folder, for _report_weights)."""
    for folder in (REPO_ROOT / 'ml' / 'src', HERE):
        if str(folder) not in sys.path:
            sys.path.insert(0, str(folder))
    import anchor_backfill_extract

    return anchor_backfill_extract


def _awake_now() -> bool:
    return neon_is_awake(datetime.now(UTC))


def _report_failure(date: str, exc: Exception) -> None:
    # The class only: the text of a database or R2 error can hold a connection
    # string.
    print(f'{date} FAILED: {type(exc).__name__}', file=sys.stderr, flush=True)


def _connect_neon(helpers: Any, env_file: Path) -> Any:
    """helpers.connect_neon with its stdout thrown away. When its retries run
    out, utils.get_connection prints the driver's error text to stdout before it
    exits, and that text holds the host and the user name. Its retry notices go
    to stderr and name only the exception class, so they still show."""
    with redirect_stdout(io.StringIO()):
        return helpers.connect_neon(env_file)


def _finish(pulled: int, failed: list[str], skipped: int | None = None) -> None:
    """The run's last line. `skipped` is for a run that skips done dates itself;
    `tape` lists only the days still to do, so it has none to count."""
    counts = f'pulled={pulled} failed={len(failed)}'
    if skipped is not None:
        counts = f'pulled={pulled} skipped={skipped} failed={len(failed)}'
    print(counts, flush=True)
    if failed:
        print(f'failed dates: {", ".join(failed)}', file=sys.stderr)


def run_neon(out_dir: Path, env_file: Path) -> int:
    helpers = _load_helpers()
    from _report_weights import ActiveWeightsError

    helpers.load_env_local(env_file)
    try:
        landed = helpers.list_landed_dates()
    except Exception as exc:
        print(f'listing the landed tape days failed: {type(exc).__name__}', file=sys.stderr)
        return 1
    dates = [d for d in landed if STUDY_FROM <= d <= STUDY_TO]

    try:
        con = _connect_neon(helpers, env_file)
        try:
            version = pull_reference(con, out_dir)
        finally:
            con.close()
    except ActiveWeightsError as exc:
        print(str(exc), file=sys.stderr)  # its text never holds a database error's
        return 1
    except Exception as exc:
        print(
            f'ticker stats and feed cutoffs failed: {type(exc).__name__}', file=sys.stderr
        )
        return 1
    print(f'{len(dates)} date(s); active weights {version}', flush=True)

    pulled = skipped = 0
    failed: list[str] = []
    for date in dates:
        if fires_path(out_dir, date).is_file() and flow_path(out_dir, date).is_file():
            skipped += 1
            continue
        if not _awake_now():
            print(f'Neon sleeps from 18:00 CT: stopped before {date}', file=sys.stderr)
            _finish(pulled, failed, skipped)
            return 2
        started = time.monotonic()
        try:
            con = _connect_neon(helpers, env_file)
            try:
                fires, flow = pull_neon_day(con, date, out_dir)
            finally:
                con.close()
        except Exception as exc:
            failed.append(date)
            _report_failure(date, exc)
            continue
        pulled += 1
        secs = time.monotonic() - started
        print(f'{date} fires={fires:,} flow={flow:,} secs={secs:.1f}', flush=True)
    _finish(pulled, failed, skipped)
    return 1 if failed else 0


def run_tape(out_dir: Path, env_file: Path) -> int:
    helpers = _load_helpers()
    helpers.load_env_local(env_file)
    dates = tape_todo(out_dir)
    print(f'{len(dates)} tape day(s) to extract', flush=True)
    spill = out_dir / 'duckdb-tmp'  # DuckDB's default would be .tmp in the cwd
    pulled = 0
    failed: list[str] = []
    for date in dates:
        started = time.monotonic()
        try:
            chains = fired_chains(out_dir, date)
            con = helpers.fulltape_connection(
                threads=TAPE_THREADS, memory_limit=TAPE_MEMORY
            )
            try:
                con.execute(f'SET temp_directory = {_sql_quote(str(spill))}')
                extract_tape_day(
                    con, helpers.tape_url(date), chains, tape_path(out_dir, date)
                )
            finally:
                con.close()
            rows, with_prints = tape_day_counts(tape_path(out_dir, date))
        except Exception as exc:
            failed.append(date)
            _report_failure(date, exc)
            continue
        pulled += 1
        secs = time.monotonic() - started
        print(
            f'{date} rows={rows:,} chains={with_prints:,}/{len(chains):,} '
            f'secs={secs:.1f}',
            flush=True,
        )
    _finish(pulled, failed)
    return 1 if failed else 0


# ── CLI ─────────────────────────────────────────────────────────────────────

# Commands that reach Neon or R2 need the env file; the ones that read only the
# study's folder do not, and never ask for one.
_COMMANDS = {'neon': run_neon, 'tape': run_tape, 'check': run_check}
_LOCAL_COMMANDS = {'tune': run_tune}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or '').split('\n')[0])
    parser.add_argument('--out-dir', type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument('--env-file', help='path to .env.local (Neon and R2 secrets)')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('neon', help='fires, net flow, ticker stats and cutoffs from Neon')
    commands.add_parser('tape', help="the fired contracts' prints from the Full Tape in R2")
    commands.add_parser('check', help='check the flow timestamps, the extraction and the old tape layout')
    commands.add_parser('tune', help='price the tune window under every setting and pick the best')
    args = parser.parse_args(argv)

    if args.command in _LOCAL_COMMANDS:
        return _LOCAL_COMMANDS[args.command](args.out_dir)
    if args.command == 'neon' and not _awake_now():
        print(
            'Neon sleeps from 18:00 to 05:00 CT: run neon between 05:00 and 18:00 CT',
            file=sys.stderr,
        )
        return 2
    helpers = _load_helpers()
    env_file = helpers.resolve_env_file(args.env_file)
    if env_file is None:
        print('no .env.local found; pass --env-file', file=sys.stderr)
        return 2
    return _COMMANDS[args.command](args.out_dir, env_file)


if __name__ == '__main__':
    sys.exit(main())
