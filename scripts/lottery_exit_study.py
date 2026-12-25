#!/usr/bin/env python
"""The lottery exit study: pull its history once, to local Parquet, then check it, tune the exit rule on it and report what the rule changes.

The study tests a new exit rule on every landed session since 2026-01-02. This
file holds its subcommands; so far six:

  neon   every fire of each landed date, the date's net flow for the fired
         tickers (and, on the three days of `check`, for its three tickers
         whether or not they fired), all of lottery_ticker_stats and the active
         feed cutoffs, from Neon (read-only, 05:00 to 18:00 CT only).
  tape   the prints of the fired contracts, from the Full Tape in R2.
  check  three checks of the pulled data, in R2 and the folder; exit 1 if any
         fails. The flow's minute stamps against the tape (all must be 0
         minutes out); the old rule against the stored values on three dates;
         and the old tape layout on 2026-04-15.
  tune   prices the first entry of each contract under all 96 settings of
         GRID over the tune window and picks the best score; one more line
         names the best over the entries the feed shows (0.10 or more), which
         is not saved. Reads only the folder for its data: no Neon, no R2 tape,
         no --env-file (the run log below still applies).
  report prices every fire under the chosen setting, writes per_fire/, list.csv
         and report.md (the list, the feed, whether hiding helps, the numbers
         and the values the recompute would blank). Reads only the folder for
         its data; exit 1 if any day can't be read, and then it writes no
         report.
  verify with --dates: compares Neon's value, source and version of each fire
         of those dates with per_fire/ (read-only, 05:00 to 18:00 CT only);
         exit 1 on any mismatch, 2 if Neon's sleeping hour came before the last
         date. A fire inserted since the extract is counted, not failed.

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
  per_fire/{date}.parquet          id, pct, status, signal_ts, exit_ts: the
                                   chosen setting's result for every fire
  list.csv                         a row a ticker: its state under each list,
                                   whether it flips (frozen list to new rule)
                                   or changes at the ask, and which way
  report.md                        what the owner reads

The tape file carries the Full Tape's own name, so
`configure_archive(out_dir / 'tape', 'fulltape')` and the production loader
(`load_parquet_chain_index`) read it unchanged. Its rows keep the source's
order: the loader's sort is stable, so two prints of one contract in one
microsecond must stay in the order the tape has them.

Every file is written to a `.part` sibling and renamed, so a killed run leaves
no half-written day under a final name. A date counts as done when its final
file exists, never a `.part`. For `neon`, a date is done once both its fires
and its flow file exist, and the fires file is written last, so `tape` can take
a fires file as proof that the date was pulled whole. A check day whose flow
file lacks one of the check's tickers (it was pulled before `check` wanted them)
gets just that flow added; its fires file is not touched.

The study writes nothing to Neon. Its R2 access is reading the Full Tape; the
only thing it writes to R2 is the run log below. A date that fails is named
with its exception's class and nothing else (a database or R2 error's text can
hold a connection string), the run goes on, and the exit code is 1 at the end.
Exit 2: bad usage, no env file for Neon and R2, or Neon asleep.

The run log: every run of every subcommand, `tune` and `report` included, is
recorded in the research ledger (ml/src/research_ledger), a write-once log in
the private ledger bucket in R2: a start record before the study reads
anything, and a finish record with the dates it read, the settings it compared
and the numbers it recorded. The files the run keeps are copied there as they
are written: ticker_stats.parquet and feed_cutoffs.json (`neon`), tune.csv and
choice.json (`tune`), list.csv and report.md (`report`); never the per-day
files. The ledger reads its R2 settings from .env and .env.local itself and
fails closed: without them no run starts, and the study raises LedgerUnavailable
before it reads anything, rather than returning an exit code. --out-dir must lie
under docs/tmp/, ml/experiments/ or ml/plots/, where the ledger can keep the
files; any other folder is refused before the run does anything. `--help` and
bad usage write no record.

Usage (from the repo root; secrets come from .env.local, never printed):

    ml/.venv/Scripts/python scripts/lottery_exit_study.py neon
    ml/.venv/Scripts/python scripts/lottery_exit_study.py tape
    ml/.venv/Scripts/python scripts/lottery_exit_study.py check
    ml/.venv/Scripts/python scripts/lottery_exit_study.py tune
    ml/.venv/Scripts/python scripts/lottery_exit_study.py report
    ml/.venv/Scripts/python scripts/lottery_exit_study.py verify --dates 2026-09-08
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
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from collections.abc import Set as AbstractSet
from contextlib import contextmanager, redirect_stdout
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from datetime import date as Date
from pathlib import Path
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

import enrich_lottery_outcomes as enrich
import numpy as np
import pandas as pd
from enrich_lottery_outcomes import ExitSettings, Quotes
from scipy import stats

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent
DEFAULT_OUT_DIR = REPO_ROOT / 'docs' / 'tmp' / 'lottery-exit-fix'

# The run log (ml/src/research_ledger) records every run of this study. Appended,
# never put first, so a module of ml/src cannot shadow one of this folder's.
ML_SRC = REPO_ROOT / 'ml' / 'src'
if str(ML_SRC) not in sys.path:
    sys.path.append(str(ML_SRC))

from research_ledger import research_run  # noqa: E402
from research_ledger.ledger import LedgerWindowError, Run  # noqa: E402

STUDY = 'lottery-exit-study'  # the slug in research_ledger.registry.STUDIES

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
# check: the old rule against the stored values of fires tagged fulltape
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

# report: the moment the owner decides. The list and the feed are read as of it,
# and the ask prices are priced for the confirm window only, which must hold the
# 90 days of fires the list reads (test_the_ask_prices_cover_the_ninety_days).
AS_OF = pd.Timestamp('2026-12-09 00:00', tz=CT)
# "Does hiding help?" tests each of these month starts.
MONTH_STARTS = (
    '2026-07-01',
    '2026-08-01',
    '2026-09-01',
    '2026-10-01',
    '2026-11-01',
    '2026-12-01',
)
FEED_SESSIONS = 20  # the feed section reads this many of the last sessions
HIDING_MIN_SESSIONS = 30  # a month start needs this many sessions to build a list
HIDING_BEFORE_DAYS = 90  # the days a month start's list is built from
HIDING_AFTER_DAYS = 21  # the days after it that the list is tested on
# The refusal share and the version the recompute writes are the enrich script's
# own (enrich.MAX_LOST_VALUE_SHARE, enrich.INVERSION_VERSION), read from there
# so this report cannot drift from what production does.
AFTER_MINUTES = 30  # the "sell after 30 minutes" line
# The feed's entry floor, MIN_ALERT_ENTRY_PRICE in api/_lib/constants.ts (a test
# reads that file). The feed drops a fire with a lower entry before it picks the
# last fire of each contract.
MIN_ALERT_ENTRY_PRICE = 0.1
# verify: how far Neon's value may sit from per_fire's, in percentage points.
VERIFY_TOLERANCE = 0.01
# The refit's windows, in days (api/_lib/lottery-ticker-refit.ts).
REFIT_SHORT_DAYS = 21
REFIT_LONG_DAYS = 90
# A ticker with one of these quintiles is hidden from the feed's default view.
HIDDEN_QUINTILES = (1, 2)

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


def per_fire_path(out_dir: Path, date: str) -> Path:
    return out_dir / 'per_fire' / f'{date}.parquet'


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


def write_text_atomic(text: str, path: Path) -> None:
    with _atomic_target(path) as part:
        part.write_text(text, encoding='utf-8')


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


def check_tickers(date: str) -> tuple[str, ...]:
    """The tickers `check` compares on `date`: TS_TICKERS on a day of TS_DAYS,
    none on any other. Their flow is pulled whether or not they fired."""
    return TS_TICKERS if date in TS_DAYS else ()


def pull_neon_day(con: Any, date: str, out_dir: Path) -> tuple[int, int]:
    """Write the date's flow, then its fires: `tape` takes a fires file as proof
    that the date was pulled whole, so it goes last. The flow covers the fired
    tickers and the check's (check_tickers). Returns (fires, flow rows)."""
    with con.cursor() as cur:
        cur.execute(_FIRES_SQL, (date,))
        fires = frame_from_cursor(cur)
        tickers = sorted({*fires['underlying_symbol'].dropna(), *check_tickers(date)})
        flow = pull_flow(cur, date, tickers)
    write_parquet_atomic(flow, flow_path(out_dir, date))
    write_parquet_atomic(fires, fires_path(out_dir, date))
    return len(fires), len(flow)


def missing_check_series(out_dir: Path, date: str) -> list[str]:
    """The check tickers of `date` that its flow file holds no row for, sorted.
    A ticker with no flow at all that day stays missing, so its day is asked
    again on every run (at most the three check days); `check` fails on that
    series anyway."""
    wanted = check_tickers(date)
    if not wanted:
        return []
    have = set(pd.read_parquet(flow_path(out_dir, date), columns=['ticker'])['ticker'])
    return sorted(t for t in wanted if t not in have)


def top_up_flow(con: Any, date: str, out_dir: Path, tickers: Sequence[str]) -> int:
    """Add the net flow of `tickers` to the date's flow file, for a day pulled
    before the check wanted them. Only the flow file is rewritten: the fires
    file stays as it was, so the tape extract still matches it. Returns the
    rows added."""
    with con.cursor() as cur:
        extra = pull_flow(cur, date, tickers)
    if extra.empty:
        return 0
    flow = pd.concat([pd.read_parquet(flow_path(out_dir, date)), extra], ignore_index=True)
    flow = flow.sort_values(['ticker', 'option_type', 'ts'], kind='stable', ignore_index=True)
    write_parquet_atomic(flow, flow_path(out_dir, date))
    return len(extra)


def pull_reference(con: Any, out_dir: Path, on_saved: Callable[[Path], None]) -> str:
    """All of lottery_ticker_stats and the active weights' feed cutoffs.
    Returns the weights' version; raises ActiveWeightsError when they can't be
    read. `on_saved` is called with each file's path once it is under its final
    name, so a failure writing the second still leaves the first reported."""
    from _report_weights import FeedCutoffs, load_active_weights

    with con.cursor() as cur:
        cur.execute(_STATS_SQL)
        stats = frame_from_cursor(cur)
    version, weights = load_active_weights(con, 'study')
    cutoffs = FeedCutoffs.from_weights(weights)
    write_parquet_atomic(stats, out_dir / 'ticker_stats.parquet')
    on_saved(out_dir / 'ticker_stats.parquet')
    write_json_atomic(
        {
            'version': version,
            'tier1_min_score': cutoffs.tier1_min_score,
            'tier2_min_score': cutoffs.tier2_min_score,
        },
        out_dir / 'feed_cutoffs.json',
    )
    on_saved(out_dir / 'feed_cutoffs.json')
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
    return prepare_loaded(day, fires, chains, flows)


def prepare_loaded(
    day: str,
    fires: pd.DataFrame,
    chains: Mapping[str, pd.DataFrame],
    flows: Mapping[tuple[str, str], FlowSeries],
) -> tuple[list[FireInputs], dict[int, str]]:
    """prepare_day's work once the day's prints and flow are loaded: a caller
    that also needs them (the report runs the old rule on the same prints)
    loads them once and hands them in."""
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


def run_tune(out_dir: Path, run: Run) -> int:
    """Price the first entries of every tune-window day under every setting of
    GRID and keep the best score. One day's inputs are in memory at a time; the
    confirm window is never read."""
    days = fires_dates(out_dir, TUNE)
    run.observe_dates(days)  # the days it prices, all inside TUNE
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

    # Every setting of GRID is scored below, so each is declared before the first day is
    # priced. A setting's own label is no variant name, so each is named by its place in
    # GRID, the defaults first.
    for ordinal, settings in enumerate(GRID, start=1):
        run.variant(f'setting-{ordinal}', params=dataclasses.asdict(settings))

    pct_of: list[list[np.ndarray]] = [[] for _ in GRID]
    day_of: list[np.ndarray] = []
    price_of: list[np.ndarray] = []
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
        price_of.append(np.array([f.entry_price for f in inputs], dtype='float64'))
        secs = time.monotonic() - started
        print(f'{day} entries={len(inputs):,} secs={secs:.1f}', flush=True)
        del entries, inputs  # the next day's load must not find this one's

    days_of_entries = pd.Series(np.concatenate(day_of), dtype='str')
    table = _grid_table(pct_of, days_of_entries, None)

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
    run.attach(out_dir / 'tune.csv')
    write_json_atomic(
        {**dataclasses.asdict(winner), 'score': float(best['score'])},
        out_dir / 'choice.json',
    )
    run.attach(out_dir / 'choice.json')
    # The numbers the summary lines print (the tune line above, the two below),
    # recorded once both files are written.
    run.metrics(
        {
            'days': scored_days,
            'entries': priced,
            'best_score': float(best['score']),
            'defaults_score': float(table.loc[0, 'score']),
            'defaults_rank': int(table.loc[0, 'rank']),
        }
    )
    print(f'best: {winner} score={best["score"]:.4f}', flush=True)
    print(
        f'defaults: score={table.loc[0, "score"]:.4f} rank={int(table.loc[0, "rank"])}',
        flush=True,
    )
    # For the owner to see whether it matters: the feed never shows an entry under
    # MIN_ALERT_ENTRY_PRICE, but the choice above keeps them, as the spec fixed.
    # This line is not written to choice.json.
    shown = _grid_table(
        pct_of, days_of_entries, np.concatenate(price_of) >= MIN_ALERT_ENTRY_PRICE
    )
    shown_best = shown.loc[shown['rank'] == 1].iloc[0]
    if pd.isna(shown_best['score']):
        print(f'no score over entries of ${MIN_ALERT_ENTRY_PRICE:.2f} or more', flush=True)
    else:
        print(
            f'best over entries of ${MIN_ALERT_ENTRY_PRICE:.2f} or more: '
            f'{GRID[int(shown_best.name)]} score={shown_best["score"]:.4f} '
            f'entries={int(shown_best["entries"]):,}',
            flush=True,
        )
    return 0


def _grid_table(
    pct_of: Sequence[Sequence[np.ndarray]], days: pd.Series, keep: np.ndarray | None
) -> pd.DataFrame:
    """One row a setting of GRID: its day score over the entries `keep` marks (all
    of them without it), and its rank, best score first, equal scores in GRID
    order (the defaults lead)."""
    rows = []
    for settings, parts in zip(GRID, pct_of, strict=True):
        pct = pd.Series(np.concatenate(parts), dtype='float64')
        day = days
        if keep is not None:
            pct, day = pct[keep].reset_index(drop=True), days[keep].reset_index(drop=True)
        scored = day_score(pct, day)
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
    table['rank'] = (
        table['score'].rank(ascending=False, method='first', na_option='bottom')
    ).astype('int64')
    return table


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


# ── The old rule ─────────────────────────────────────────────────────────────
#
# The flow-inversion exit the nightly pass wrote until INVERSION_VERSION 2: a
# peak found with hindsight over the whole day's flow, sold at the minute mid.
# It moved here from enrich_lottery_outcomes.py when the causal rule replaced
# it, because the study still replays it (`check` against the stored values of
# version 1, the report's old-rule columns) and its numbers must stay
# reproducible. The constants were frozen when it ran; do not retune them. The
# algorithm and constants come from simulate_flow_inversion in
# ml/experiments/lottery-net-flow-eda/exit_simulation.py.

PEAK_PROMINENCE_RATIO = 0.05
INVERSION_SLOPE_WINDOW_MIN = 5
INVERSION_NEG_PERSIST_MIN = 3


def find_prominent_peaks(
    values: list[float], min_prominence: float
) -> list[tuple[int, float]]:
    """Returns [(idx, prominence), ...]. Mirrors scipy.signal.find_peaks
    for unimodal cumulative-flow signals (no plateau handling)."""
    out: list[tuple[int, float]] = []
    n = len(values)
    for i in range(1, n - 1):
        v = values[i]
        if not (v > values[i - 1] and v > values[i + 1]):
            continue
        left_min = v
        for j in range(i - 1, -1, -1):
            if values[j] >= v:
                break
            if values[j] < left_min:
                left_min = values[j]
        right_min = v
        for k in range(i + 1, n):
            if values[k] >= v:
                break
            if values[k] < right_min:
                right_min = values[k]
        prominence = v - max(left_min, right_min)
        if prominence >= min_prominence:
            out.append((i, prominence))
    return out


def resample_minute_mid(
    chain_df: pd.DataFrame,
) -> list[tuple[datetime, float]]:
    """Per-minute synthetic mid from NBBO bid/ask, size-weighted,
    skipping rows where either side is 0 (missing quote)."""
    if 'nbbo_bid' not in chain_df.columns:
        return []
    valid = chain_df[
        (chain_df['nbbo_bid'] > 0) & (chain_df['nbbo_ask'] > 0)
    ]
    if valid.empty:
        return []
    mid = (valid['nbbo_bid'] + valid['nbbo_ask']) / 2.0
    sz = valid['size'].astype(float).clip(lower=1.0)
    weighted = (mid * sz).rename('wm')
    df = pd.DataFrame({
        'ts': valid['executed_at'].dt.floor('min'),
        'wm': weighted.values,
        'sz': sz.values,
    })
    grouped = df.groupby('ts', sort=True).agg(
        wm_sum=('wm', 'sum'), sz_sum=('sz', 'sum')
    )
    grouped['mid'] = grouped['wm_sum'] / grouped['sz_sum']
    return [(ts.to_pydatetime(), float(m)) for ts, m in grouped['mid'].items()]


def _exit_at_or_after(
    minutes: list[tuple[datetime, float]],
    target_ts: datetime,
    entry_price: float,
    status: str,
) -> tuple[float | None, datetime | None, str]:
    for ts, mid in minutes:
        if ts >= target_ts:
            return ((mid - entry_price) / entry_price) * 100.0, ts, status
    if not minutes:
        return None, None, status
    last_ts, last_mid = minutes[-1]
    return (
        ((last_mid - entry_price) / entry_price) * 100.0,
        last_ts,
        f'{status}_eod_fallback',
    )


def simulate_flow_inversion(
    minutes: list[tuple[datetime, float]],
    flow: list[tuple[datetime, float]],
    entry_price: float,
    trigger_ts: datetime,
) -> tuple[float | None, datetime | None, str]:
    """Returns (exitPct, exitTs, status).

    1. Restrict matched-side flow to (trigger_ts, eod_ct] and require >= 5 rows.
    2. Cumsum the flow series. Reject if the range is <= 0 (no peak possible).
    3. Find the most-prominent peak with prominence >= 5 % x range.
    4. From the peak onward, compute the 5-min slope of cumulative flow.
    5. The first index where slope < 0 for >= 3 consecutive minutes is the
       inversion timestamp. Fall back to EOD if none is found or the window
       is too short.
    6. Exit pct = (mid_at_or_after_inversion - entry_price) / entry_price x 100.
    """
    post = [m for m in minutes if m[0] > trigger_ts]
    if not post:
        return None, None, 'no_post_trigger_prices'

    eod_ts = enrich.eod_ct_for_trigger(trigger_ts)
    flow_post = [f for f in flow if trigger_ts < f[0] <= eod_ts]
    if len(flow_post) < 5:
        return None, None, 'insufficient_flow_data'

    cum: list[float] = []
    running = 0.0
    for _, v in flow_post:
        running += v
        cum.append(running)
    rng = max(cum) - min(cum)
    if rng <= 0:
        return None, None, 'flat_flow_no_peak'

    peaks = find_prominent_peaks(cum, rng * PEAK_PROMINENCE_RATIO)
    if not peaks:
        return None, None, 'no_flow_peak_detected'
    peak_idx = max(peaks, key=lambda p: p[1])[0]

    flow_after_peak = flow_post[peak_idx:]
    min_required = INVERSION_SLOPE_WINDOW_MIN + INVERSION_NEG_PERSIST_MIN
    if len(flow_after_peak) < min_required:
        return _exit_at_or_after(
            post, eod_ts, entry_price, 'eod_no_inversion_window'
        )

    cum_after: list[float] = []
    running = 0.0
    for _, v in flow_after_peak:
        running += v
        cum_after.append(running)

    neg_streak = 0
    inversion_idx: int | None = None
    for i in range(INVERSION_SLOPE_WINDOW_MIN, len(cum_after)):
        slope = (
            cum_after[i] - cum_after[i - INVERSION_SLOPE_WINDOW_MIN]
        ) / INVERSION_SLOPE_WINDOW_MIN
        if slope < 0:
            neg_streak += 1
            if neg_streak >= INVERSION_NEG_PERSIST_MIN:
                inversion_idx = i
                break
        else:
            neg_streak = 0

    if inversion_idx is None:
        return _exit_at_or_after(
            post, eod_ts, entry_price, 'eod_no_inversion_found'
        )

    inversion_ts = flow_after_peak[inversion_idx][0]
    return _exit_at_or_after(post, inversion_ts, entry_price, 'inversion')


# ── check: the old rule against the stored values ───────────────────────────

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
    """Whether each stored value agrees with the old rule's result: two numbers
    within EXTRACTION_TOLERANCE points, or a NULL beside an undefined result
    (NaN). A NULL beside a number, or a number beside an undefined result,
    does not agree."""
    both_undefined = stored.isna() & today.isna()
    close = (stored - today).abs() <= EXTRACTION_TOLERANCE
    return both_undefined | (stored.notna() & today.notna() & close)


def _old_rule(
    minutes: dict[str, FlowSeries], chain: pd.DataFrame, flow: FlowSeries, fire: Any
) -> tuple[float | None, datetime | None, str]:
    """The old rule on one fire that has a chain, a usable entry and net flow,
    as run_flow_inversion_pass called it before version 2: (pct, exit_ts,
    status). `minutes` keeps each contract's minute mids, so a contract's fires
    build them once."""
    if fire.option_chain_id not in minutes:
        minutes[fire.option_chain_id] = resample_minute_mid(chain)
    return simulate_flow_inversion(
        minutes[fire.option_chain_id],
        flow,
        float(fire.entry_price),
        fire.trigger_time_ct.to_pydatetime(),
    )


def replay_day(out_dir: Path, day: str, fires: pd.DataFrame) -> pd.DataFrame:
    """The old rule (simulate_flow_inversion, called as run_flow_inversion_pass
    called it before version 2) on each of `fires`, against the value each
    holds: id, stored, today (the old rule's result; NaN where undefined),
    status and match.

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
            pct, _, status = _old_rule(minutes, chain, flow, fire)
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
    """The old rule against the stored values of fires tagged fulltape version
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
    the old rule. How many of them equal it is printed, not judged."""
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
        f'from the old rule ({share:.1%}), {equal} equal it ({equal / len(replay):.1%})',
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


def check_days(out_dir: Path) -> list[str]:
    """The days `check` reads: its timestamp days, its old-layout day, and every
    fires file inside each extraction window, because `most_values_date` opens
    them all to pick the day it replays."""
    return [
        *TS_DAYS,
        OLD_LAYOUT_DAY,
        *(day for window in EXTRACTION_WINDOWS for day in fires_dates(out_dir, window)),
    ]


def run_check(out_dir: Path, env_file: Path, run: Run) -> int:
    helpers = _load_helpers()
    helpers.load_env_local(env_file)
    run.observe_dates(check_days(out_dir))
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


# ── report: the refit and the lists ─────────────────────────────────────────

_COUNT_COLUMNS = ['n21', 'w21', 'n90', 'w90']


def refit_counts(fires: pd.DataFrame, value: str, as_of: pd.Timestamp) -> pd.DataFrame:
    """The counts the production refit reads, a row a ticker that fired in the
    90 days up to `as_of` (both ends in; a fire with no value still counts as
    the ticker having fired): n21 and n90 are the fires with a value, w21 and
    w90 those at +50% or better, over the last 21 and the last 90 days. `fires`
    needs underlying_symbol, trigger_time_ct and the column named `value`."""
    at = fires['trigger_time_ct']
    inside = fires[(at >= as_of - pd.Timedelta(days=REFIT_LONG_DAYS)) & (at <= as_of)]
    pct = inside[value].to_numpy('float64', na_value=np.nan)
    has = ~np.isnan(pct)
    won = pct >= enrich.INVERSION_WIN_THRESHOLD  # NaN is no win
    recent = (
        inside['trigger_time_ct'] >= as_of - pd.Timedelta(days=REFIT_SHORT_DAYS)
    ).to_numpy()
    counts = pd.DataFrame(
        {
            'ticker': inside['underlying_symbol'].to_numpy(),
            'n21': has & recent,
            'w21': won & recent,
            'n90': has,
            'w90': won,
        }
    )
    return counts.groupby('ticker', sort=True)[_COUNT_COLUMNS].sum().astype('int64')


def _quintiles(counts: pd.DataFrame) -> dict[str, int]:
    """The production refit's ranking: each ticker's quintile from the Wilson
    bounds of its 21 and 90 day counts. A ticker under SAMPLE_SIZE_FLOOR values
    in both windows has none and is left out."""
    blends = {
        str(ticker): enrich.inversion_blend(
            enrich.wilson_lcb(int(row.w21), int(row.n21)),
            enrich.wilson_lcb(int(row.w90), int(row.n90)),
        )
        for ticker, row in zip(counts.index, counts.itertuples(index=False), strict=True)
    }
    return enrich.quintile_cuts(blends)


def refit_list(
    fires: pd.DataFrame,
    value: str,
    as_of: pd.Timestamp,
    frozen: Mapping[str, int | None],
    rows: AbstractSet[str],
) -> dict[str, int | None]:
    """The list after a refit as of `as_of`, as the site would hold it.

    Every ticker that fired in the 90 days takes the ranking's answer: a
    quintile, or None for no rating (a ticker under the floor in both windows,
    or with no value at all). A ticker with a row in lottery_ticker_stats that
    did not fire keeps its `frozen` quintile, since the refit only updates the
    rows that fired. A ticker with no row takes part in the ranking and is named
    here, but the site has nowhere to keep its rating (see list_state)."""
    counts = refit_counts(fires, value, as_of)
    ranked = _quintiles(counts)
    fired = {str(t) for t in counts.index}
    listed: dict[str, int | None] = {
        t: None if pd.isna(q) else int(q)
        for t, q in frozen.items()
        if t in rows and t not in fired
    }
    listed.update({t: ranked.get(t) for t in sorted(fired)})
    return listed


def list_state(
    ticker: str, quintiles: Mapping[str, int | None], rows: AbstractSet[str]
) -> str:
    """'hidden' for quintile 1 or 2 of a ticker with a row in
    lottery_ticker_stats. Everything else is shown: a ticker with no row has no
    rating the site could hide it by, and one with a row and no quintile has no
    rating yet."""
    if ticker not in rows:
        return 'shown (no row)'
    quintile = quintiles.get(ticker)
    if quintile is None or pd.isna(quintile):
        return 'shown (no rating)'
    return 'hidden' if int(quintile) in HIDDEN_QUINTILES else 'shown'


def hidden_set(quintiles: Mapping[str, int | None], rows: AbstractSet[str]) -> set[str]:
    return {t for t in quintiles if list_state(t, quintiles, rows) == 'hidden'}


def feed_rows(fires: pd.DataFrame) -> pd.DataFrame:
    """The rows the feed shows for fires: with an entry price of at least
    MIN_ALERT_ENTRY_PRICE (that comes first), the last fire of each contract on
    each date, by trigger time and then id. Ordered by id."""
    kept = fires[fires['entry_price'] >= MIN_ALERT_ENTRY_PRICE]
    ordered = kept.sort_values(['trigger_time_ct', 'id'], kind='stable')
    last = ordered.drop_duplicates(
        ['date', 'underlying_symbol', 'strike', 'option_type', 'expiry'], keep='last'
    )
    return last.sort_values('id', kind='stable').reset_index(drop=True)


# ── report: does hiding help? ───────────────────────────────────────────────


def skip_reason(month_start: str, live_days: Iterable[str]) -> str | None:
    """Why a month start is not tested, or None when it is: it needs
    HIDING_MIN_SESSIONS sessions with live fires in the HIDING_BEFORE_DAYS
    before it, and at least one in the HIDING_AFTER_DAYS from it (it included)."""
    days = set(live_days)
    start = Date.fromisoformat(month_start)
    from_day = (start - timedelta(days=HIDING_BEFORE_DAYS)).isoformat()
    before = sum(from_day <= d < month_start for d in days)
    if before < HIDING_MIN_SESSIONS:
        return (
            f'skipped: {before} session(s) with live fires in the {HIDING_BEFORE_DAYS} '
            f'days before it, needs {HIDING_MIN_SESSIONS}'
        )
    to_day = (start + timedelta(days=HIDING_AFTER_DAYS - 1)).isoformat()
    if not any(month_start <= d <= to_day for d in days):
        return (
            f'skipped: no session with live fires in the {HIDING_AFTER_DAYS} days from it'
        )
    return None


def _hiding_row(label: str, days: Sequence[tuple[float, float]]) -> dict[str, Any]:
    """One line of the hiding test from its days' (hidden mean, shown mean). A
    day is one number, hidden minus shown; the interval is the 95% t-interval of
    the mean of those numbers, which needs two days."""
    row: dict[str, Any] = {
        'month_start': label,
        'days': len(days),
        'hidden_mean': np.nan,
        'shown_mean': np.nan,
        'diff': np.nan,
        'low': np.nan,
        'high': np.nan,
        'verdict': None,
    }
    if not days:
        return row
    hidden = np.array([h for h, _ in days])
    shown = np.array([s for _, s in days])
    diffs = hidden - shown
    row['hidden_mean'], row['shown_mean'] = float(hidden.mean()), float(shown.mean())
    row['diff'] = float(diffs.mean())
    if len(days) >= 2:
        half = float(stats.t.ppf(0.975, len(days) - 1) * stats.sem(diffs))
        row['low'], row['high'] = row['diff'] - half, row['diff'] + half
    return row


def hiding_test(
    entries: pd.DataFrame, hidden: Mapping[str, AbstractSet[str]]
) -> pd.DataFrame:
    """Does hiding the bottom tickers help? `hidden` holds each month start's
    hidden tickers; `entries` the first entries (date, underlying_symbol, pct).

    A month start's HIDING_AFTER_DAYS days split its entries into the hidden
    tickers' and the rest (a ticker with no rating is in the rest). Each day's
    hidden mean minus its shown mean is one number, since a day's fires move
    together; a day with entries on one side only has no such number. One row a
    month start, then a pooled row over every day of every month with the
    verdict: "hiding helps" when the interval's top is under 0, "no" when the
    mean difference is 0 or more, "can't tell" otherwise (and without two days)."""
    all_days: list[tuple[float, float]] = []
    rows = []
    for month_start in sorted(hidden):
        last = Date.fromisoformat(month_start) + timedelta(days=HIDING_AFTER_DAYS - 1)
        window = entries[
            (entries['date'] >= month_start)
            & (entries['date'] <= last.isoformat())
            & entries['pct'].notna()
        ]
        days = []
        for _, day in window.groupby('date', sort=True):
            is_hidden = day['underlying_symbol'].isin(hidden[month_start]).to_numpy()
            if is_hidden.all() or not is_hidden.any():
                continue
            pct = day['pct'].to_numpy('float64')
            days.append((float(pct[is_hidden].mean()), float(pct[~is_hidden].mean())))
        rows.append(_hiding_row(month_start, days))
        all_days += days
    pooled = _hiding_row('pooled', all_days)
    if len(all_days) >= 2 and pooled['high'] < 0:
        pooled['verdict'] = 'hiding helps'
    elif len(all_days) >= 2 and pooled['diff'] >= 0:
        pooled['verdict'] = 'no'
    else:
        pooled['verdict'] = "can't tell"
    return pd.DataFrame(
        [*rows, pooled],
        columns=[
            'month_start', 'days', 'hidden_mean', 'shown_mean', 'diff', 'low', 'high',
            'verdict',
        ],
    )


# ── report: sales the rule does not make ────────────────────────────────────


def sell_from(f: FireInputs, signal: datetime | None) -> enrich.RolloverExit:
    """A sale on a signal the flow did not give: the bid of the first usable
    quote at or after `signal` (and no earlier than the entry) with a bid above
    zero, up to the close. The same sale exit_from_cumulative makes, so a signal
    it gave sells as it sold: no signal, or one after the close, holds to the
    last bid; a signal with no sellable quote holds too (held_no_quote); no
    usable quote from the entry to the close is no value."""
    eod = enrich.eod_ct_for_trigger(f.trigger_ts)
    at = f.quotes.at
    first = int(np.searchsorted(at, _naive_utc(f.entry_ts), side='left'))
    last = int(np.searchsorted(at, _naive_utc(eod), side='right'))
    if last <= first:
        return enrich.RolloverExit(None, None, 'no_usable_quote', None)
    status = 'held_no_signal'
    if signal is not None and signal <= eod:
        start = max(first, int(np.searchsorted(at, _naive_utc(signal), side='left')))
        sellable = f.quotes.bid[start:last] > 0
        if sellable.any():
            i = start + int(sellable.argmax())
            return enrich.RolloverExit(
                enrich._return_pct(f.quotes.bid[i], f.entry_price),
                enrich._quote_ts(at[i]),
                'sold',
                signal,
            )
        status = 'held_no_quote'
    i = last - 1
    return enrich.RolloverExit(
        enrich._return_pct(f.quotes.bid[i], f.entry_price),
        enrich._quote_ts(at[i]),
        status,
        signal if status == 'held_no_quote' else None,
    )


def sale_at_old_exit(
    f: FireInputs, status: str, exit_ts: datetime | None
) -> enrich.RolloverExit:
    """Today's exit minute, sold at the bid. Only an `inversion` status is a
    signal: any other status (a fall-back to the close, no flow peak) holds to
    the close, whatever exit time the old rule names."""
    return sell_from(f, exit_ts if status == 'inversion' else None)


# ── report: one day ─────────────────────────────────────────────────────────

_UNDEFINED = ('no_chain', 'bad_entry', 'no_usable_quote')  # the recompute blanks these
_PER_FIRE_COLUMNS = ['id', 'pct', 'status', 'signal_ts', 'exit_ts']


def per_fire_frame(
    fires: pd.DataFrame, priced: pd.DataFrame, left_out: Mapping[int, str]
) -> pd.DataFrame:
    """A row for every fire of the day, in the fires file's order: id, pct (NaN
    for none), status, signal_ts and exit_ts. A fire prepare_day left out has
    its reason as the status and no value. A fire in neither is a bug."""
    ids = pd.DataFrame({'id': fires['id'].astype('int64').reset_index(drop=True)})
    got = ids.merge(priced[_PER_FIRE_COLUMNS], on='id', how='left', validate='1:1')
    reason = got['id'].map(dict(left_out))
    status = got['status'].where(got['status'].notna(), reason)
    unaccounted = got.loc[status.isna(), 'id'].tolist()
    if unaccounted:
        raise ValueError(f'no value and no reason for fire id(s) {unaccounted[:5]}')
    got['status'] = status.astype('str')
    return got[_PER_FIRE_COLUMNS]


def blanking(stored: pd.Series, status: pd.Series) -> tuple[int, int]:
    """(fires that hold a value now, those the recompute would leave with none):
    a fire that ends no_chain, bad_entry or no_usable_quote gets a NULL. One with
    input_missing keeps its old value, so it is not counted as lost."""
    holds = stored.notna().to_numpy()
    lost = holds & status.isin(_UNDEFINED).to_numpy()
    return int(holds.sum()), int(lost.sum())


def is_refused(held: int, blanked: int) -> bool:
    """Whether the recompute refuses a day: more than enrich.MAX_LOST_VALUE_SHARE
    of the values it holds would go. Exactly that share is allowed. It is the
    comparison refuse_if_values_lost makes, so a day this calls refused is one
    production raises on."""
    return blanked > 0 and blanked / max(held, blanked) > enrich.MAX_LOST_VALUE_SHARE


def _sales(priced: pd.DataFrame) -> dict[int, enrich.RolloverExit]:
    return {
        int(row.id): enrich.RolloverExit(
            None if pd.isna(row.pct) else float(row.pct),
            None if pd.isna(row.exit_ts) else row.exit_ts.to_pydatetime(),
            row.status,
            None if pd.isna(row.signal_ts) else row.signal_ts.to_pydatetime(),
        )
        for row in priced.itertuples(index=False)
    }


_METHODS = ('chosen', 'defaults', 'stored', 'old_exit', 'hold', 'after_30')
_ASK_METHODS = ('chosen_ask', 'defaults_ask')


def _minutes_held(entry_ts: datetime, exit_ts: datetime | None) -> float:
    return np.nan if exit_ts is None else (exit_ts - entry_ts).total_seconds() / 60.0


def _wide_frame(
    first: pd.DataFrame,
    left_out: Mapping[int, str],
    sales: Mapping[str, Mapping[int, enrich.RolloverExit]],
    old: Mapping[int, tuple[float | None, datetime | None, str]],
    with_ask: bool,
) -> pd.DataFrame:
    """A row an entry: for each method its value (`_pct`), status and minutes
    held from the recorded entry to the sale. An entry a method can't price has
    no value and the reason `prepare_day` gave. The stored value is the column
    as it stands; its minutes run to the old rule's exit minute. The ask lines
    know no sale time."""
    names = [*_METHODS, *(_ASK_METHODS if with_ask else ())]
    columns: dict[str, list[Any]] = {'id': [], 'date': [], 'entry_price': []}
    for name in names:
        columns[f'{name}_pct'], columns[f'{name}_status'], columns[f'{name}_min'] = [], [], []
    for row in first.itertuples(index=False):
        fire_id = int(row.id)
        entry_ts = row.entry_time_ct.to_pydatetime()
        reason = left_out.get(fire_id)  # set for an entry the rule never saw
        columns['id'].append(fire_id)
        columns['date'].append(row.date)
        columns['entry_price'].append(float(row.entry_price))
        for name in names:
            if name == 'stored':
                pct = row.realized_flow_inversion_pct
                _, old_exit, status = old.get(fire_id, (None, None, reason))
                minutes = _minutes_held(entry_ts, old_exit)
            elif (sale := sales[name].get(fire_id)) is not None:
                pct = np.nan if sale.pct is None else sale.pct
                status = sale.status
                minutes = np.nan if name.endswith('_ask') else _minutes_held(entry_ts, sale.exit_ts)
            else:
                pct, status, minutes = np.nan, reason, np.nan
            if status is None:
                raise ValueError(f'entry {fire_id} has no {name} sale and no reason')
            columns[f'{name}_pct'].append(pct)
            columns[f'{name}_status'].append(status)
            columns[f'{name}_min'].append(minutes)
    typed: dict[str, pd.Series] = {
        'id': pd.Series(columns['id'], dtype='int64'),
        'date': pd.Series(columns['date'], dtype='str'),
        'entry_price': pd.Series(columns['entry_price'], dtype='float64'),
    }
    for name in names:
        typed[f'{name}_pct'] = pd.Series(columns[f'{name}_pct'], dtype='float64')
        typed[f'{name}_status'] = pd.Series(columns[f'{name}_status'], dtype='str')
        typed[f'{name}_min'] = pd.Series(columns[f'{name}_min'], dtype='float64')
    return pd.DataFrame(typed)


@dataclass(eq=False)
class DayPart:
    """What one day gives the report, small enough to keep for every day (the
    day's FireInputs and prints are gone by the time it is returned).

    entries: the first entries, with the chosen setting's value (`pct`).
    slim:    every fire's ticker, trigger time, stored value, new value and
             new value at the ask (NaN outside the confirm window), for the lists.
    wide:    the numbers' input, for a day in the tune or confirm window.
    feed:    the feed's rows of the day, for the sessions the feed section reads."""

    day: str
    window: str | None
    fires: int
    held: int
    blanked: int
    live: bool
    entries: pd.DataFrame
    slim: pd.DataFrame
    wide: pd.DataFrame | None
    feed: pd.DataFrame | None
    secs: float


_ENTRY_COLUMNS = ['id', 'date', 'underlying_symbol', 'pct', 'entry_price']
_SLIM_COLUMNS = ['underlying_symbol', 'trigger_time_ct', 'stored', 'new', 'new_ask']
_FEED_COLUMNS = ['id', 'date', 'underlying_symbol', 'score', 'direction_gated']


def _empty_part(
    day: str, window: str | None, feed: pd.DataFrame | None, started: float
) -> DayPart:
    """A day with no fires: nothing to count, and the empty frames the report
    concatenates."""
    entries = pd.DataFrame(
        {
            'id': pd.Series([], dtype='int64'),
            'date': pd.Series([], dtype='str'),
            'underlying_symbol': pd.Series([], dtype='str'),
            'pct': pd.Series([], dtype='float64'),
            'entry_price': pd.Series([], dtype='float64'),
        }
    )
    slim = pd.DataFrame(
        {
            'underlying_symbol': pd.Series([], dtype='str'),
            'trigger_time_ct': pd.Series([], dtype='datetime64[us, UTC]'),
            'stored': pd.Series([], dtype='float64'),
            'new': pd.Series([], dtype='float64'),
            'new_ask': pd.Series([], dtype='float64'),
        }
    )
    return DayPart(
        day, window, 0, 0, 0, False, entries, slim, None, feed, time.monotonic() - started
    )


def report_day(
    out_dir: Path, day: str, settings: ExitSettings, window: str | None, keep_feed: bool
) -> DayPart:
    """Everything the report takes from one day, from one preparation of it.

    Every fire is priced under `settings` and written to per_fire/. The first
    entries are priced the other ways too when `window` is 'tune' or 'confirm'
    (the report's numbers): the defaults, the old rule's exit minute at the bid,
    holding, selling after AFTER_MINUTES, and, in the confirm window, buying at
    the ask. `keep_feed` keeps the day's feed rows. The day's inputs, prints and
    flow are dropped before it returns."""
    started = time.monotonic()
    fires = _read_fires(out_dir, day)
    feed = feed_rows(fires)[_FEED_COLUMNS] if keep_feed else None
    if fires.empty:
        empty = per_fire_frame(fires, price([], settings), {})
        write_parquet_atomic(empty, per_fire_path(out_dir, day))
        return _empty_part(day, window, feed, started)

    chains = _load_chains(out_dir, day, fires)
    flows = _load_flows(out_dir, day)
    inputs, left_out = prepare_loaded(day, fires, chains, flows)
    priced = price(inputs, settings)
    per_fire = per_fire_frame(fires, priced, left_out)
    write_parquet_atomic(per_fire, per_fire_path(out_dir, day))
    stored = fires['realized_flow_inversion_pct'].astype('float64').reset_index(drop=True)
    held, blanked = blanking(stored, per_fire['status'])

    first = first_entries(fires)
    chosen = pd.Series(priced['pct'].to_numpy(), index=priced['id'].to_numpy())
    entries = pd.DataFrame(
        {
            'id': first['id'].astype('int64'),
            'date': first['date'].astype('str'),
            'underlying_symbol': first['underlying_symbol'].astype('str'),
            'pct': first['id'].astype('int64').map(chosen).astype('float64'),
            'entry_price': first['entry_price'].astype('float64'),
        }
    )[_ENTRY_COLUMNS]

    # Priced at the ask for the confirm window only; the list reads the 90 days
    # before AS_OF, and those days lie inside it.
    ask_priced = price(inputs, settings, at_ask=True) if window == 'confirm' else None
    new_ask = pd.Series(np.nan, index=per_fire.index, dtype='float64')
    if ask_priced is not None:
        by_ask = pd.Series(ask_priced['pct'].to_numpy(), index=ask_priced['id'].to_numpy())
        new_ask = per_fire['id'].map(by_ask).astype('float64')
    slim = pd.DataFrame(
        {
            'underlying_symbol': fires['underlying_symbol'].astype('str').reset_index(drop=True),
            'trigger_time_ct': fires['trigger_time_ct'].reset_index(drop=True),
            'stored': stored,
            'new': per_fire['pct'],
            'new_ask': new_ask,
        }
    )[_SLIM_COLUMNS]

    wide = None
    if window is not None:
        by_id = {f.id: f for f in inputs}
        entry_inputs = [by_id[i] for i in first['id'].astype('int64') if i in by_id]
        entry_ids = {f.id for f in entry_inputs}
        minutes: dict[str, FlowSeries] = {}
        old: dict[int, tuple[float | None, datetime | None, str]] = {}
        for row in first.itertuples(index=False):
            if int(row.id) in by_id:
                chain = chains[row.option_chain_id]
                flow = flows[(row.underlying_symbol, row.option_type)]
                old[int(row.id)] = _old_rule(minutes, chain, flow, row)
        sales: dict[str, dict[int, enrich.RolloverExit]] = {
            'chosen': _sales(priced[priced['id'].isin(entry_ids)]),
            'defaults': _sales(price(entry_inputs, ExitSettings())),
            'old_exit': {
                i: sale_at_old_exit(by_id[i], status, exit_ts)
                for i, (_, exit_ts, status) in old.items()
            },
            'hold': {f.id: sell_from(f, None) for f in entry_inputs},
            'after_30': {
                f.id: sell_from(f, f.entry_ts + timedelta(minutes=AFTER_MINUTES))
                for f in entry_inputs
            },
        }
        if ask_priced is not None:
            sales['chosen_ask'] = _sales(ask_priced[ask_priced['id'].isin(entry_ids)])
            sales['defaults_ask'] = _sales(price(entry_inputs, ExitSettings(), at_ask=True))
        wide = _wide_frame(first, left_out, sales, old, with_ask=ask_priced is not None)

    return DayPart(
        day, window, len(fires), held, blanked, not first.empty, entries, slim, wide, feed,
        time.monotonic() - started,
    )


# ── report: the numbers ─────────────────────────────────────────────────────

# Neither the stored value nor holding to the close signals an exit.
_NO_SIGNAL = ('stored', 'hold')
_NUMBER_COLUMNS = [
    'method', 'entries', 'mean', 'median', 'win_share', 'minutes', 'no_quote_share',
    'day_score', 'days',
]


def common_entries(wide: pd.DataFrame) -> pd.DataFrame:
    """The entries every method but the ask lines prices: the old rule leaves
    about 5% of them with no value, so the first table counts different entries
    for different methods and this subset compares them on the same ones."""
    every = np.logical_and.reduce([wide[f'{m}_pct'].notna().to_numpy() for m in _METHODS])
    return wide[every].reset_index(drop=True)


def numbers_rows(wide: pd.DataFrame, methods: Sequence[str]) -> pd.DataFrame:
    """A row a method over the entries in `wide`: how many it gives a value,
    their mean and median return, the share at +50% or better, the median
    minutes held, the share of its signals that found no later quote (blank for
    a method that signals nothing) and the day score. An entry with no value
    under a method is left out of that method's row."""
    rows = []
    for name in methods:
        pct = wide[f'{name}_pct']
        valued = pct.notna()
        seen = pct[valued]
        scored = day_score(seen, wide.loc[valued, 'date'])
        no_quote = np.nan
        if name not in _NO_SIGNAL:
            status = wide.loc[valued, f'{name}_status']
            signals = int(status.isin(('sold', 'held_no_quote')).sum())
            if signals:
                no_quote = int((status == 'held_no_quote').sum()) / signals
        rows.append(
            {
                'method': name,
                'entries': int(valued.sum()),
                'mean': float(seen.mean()),
                'median': float(seen.median()),
                'win_share': float((seen >= enrich.INVERSION_WIN_THRESHOLD).mean()),
                'minutes': float(wide.loc[valued, f'{name}_min'].median()),
                'no_quote_share': no_quote,
                'day_score': scored.score,
                'days': scored.days,
            }
        )
    return pd.DataFrame(rows, columns=_NUMBER_COLUMNS)


# ── report: the file ────────────────────────────────────────────────────────

_LABELS = {
    'chosen': 'chosen settings',
    'defaults': 'defaults',
    'stored': "today's stored value",
    'old_exit': "today's exit times, sold at the bid",
    'hold': 'hold to the close',
    'after_30': f'sell after {AFTER_MINUTES} minutes',
    'chosen_ask': 'chosen settings, entry at the ask',
    'defaults_ask': 'defaults, entry at the ask',
}
_NUMBERS_HEADER = [
    'method', 'entries', 'mean', 'median', 'share at +50% or better',
    'median minutes held', 'share of signals with no later quote', 'day score',
]
# The lists in the report, in column order: the frozen one and three refits.
_LIST_KINDS = {
    'now': 'now',
    'stored': 'refit_stored',
    'new': 'refit_new',
    'new_ask': 'refit_new_ask',
}
_FEED_LABELS = {
    'now': 'frozen (now)',
    'stored': "refit, today's values",
    'new': 'refit, new rule',
    'new_ask': 'refit, new rule, entry at the ask',
}
# choice.json's score and the tune window's score now must agree this closely:
# both are the same arithmetic over the same files.
SCORE_TOLERANCE = 1e-6


def _signed(value: float) -> str:
    return '' if pd.isna(value) else f'{value:+.1f}%'


def _share(value: float) -> str:
    return '' if pd.isna(value) else f'{value:.1%}'


def _table(header: Sequence[str], rows: Iterable[Sequence[str]]) -> list[str]:
    lines = ['| ' + ' | '.join(header) + ' |', '|' + '|'.join([' --- '] * len(header)) + '|']
    return lines + ['| ' + ' | '.join(row) + ' |' for row in rows]


def build_lists(
    slim: pd.DataFrame, frozen: Mapping[str, int | None], rows: AbstractSet[str]
) -> dict[str, dict[str, int | None]]:
    """The four lists as of AS_OF: the frozen one, and a refit on today's stored
    values, on the new rule's values and on the new rule's values at the ask."""
    return {
        'now': {t: q for t, q in frozen.items() if t in rows},
        **{
            kind: refit_list(slim, kind, AS_OF, frozen, rows)
            for kind in ('stored', 'new', 'new_ask')
        },
    }


def _side(state: str) -> str:
    return 'hidden' if state == 'hidden' else 'shown'


def _change(before: str, after: str) -> str:
    """'hidden to shown' or 'shown to hidden' when a ticker goes from the state
    `before` to the state `after`, else ''. Every state but 'hidden' is shown."""
    was, now = _side(before), _side(after)
    return '' if was == now else f'{was} to {now}'


def list_frame(
    lists: Mapping[str, Mapping[str, int | None]], rows: AbstractSet[str], slim: pd.DataFrame
) -> pd.DataFrame:
    """A row a ticker (every one with a row or a name in any list): its state
    and quintile under each list, and its fires with a value in the 90 days up
    to AS_OF, old and new.

    A flip is a change of side between the frozen list (now) and the new-rule
    refit, with its direction; an ask flip the same between the new-rule refit
    and the one with the entry at the ask. Flips come first, then ask flips,
    then the rest, each by ticker."""
    tickers = sorted(set(rows).union(*(set(q) for q in lists.values())))
    states = {k: [list_state(t, lists[k], rows) for t in tickers] for k in lists}
    flip = [_change(a, b) for a, b in zip(states['now'], states['new'], strict=True)]
    ask = [_change(a, b) for a, b in zip(states['new'], states['new_ask'], strict=True)]
    frame: dict[str, Any] = {
        'ticker': tickers,
        'flips': [bool(c) for c in flip],
        'flip_direction': flip,
        'ask_flips': [bool(c) for c in ask],
        'ask_flip_direction': ask,
    }
    for kind, name in _LIST_KINDS.items():
        frame[f'state_{name}'] = states[kind]
    for kind, name in _LIST_KINDS.items():
        frame[f'quintile_{name}'] = pd.Series([lists[kind].get(t) for t in tickers], dtype='Int64')
    for kind in ('stored', 'new'):
        counts = refit_counts(slim, kind, AS_OF)['n90']
        frame[f'fires_{kind}'] = counts.reindex(tickers, fill_value=0).to_numpy()
    return (
        pd.DataFrame(frame)
        .sort_values(['flips', 'ask_flips'], ascending=False, kind='stable')
        .reset_index(drop=True)
    )


def _list_section(frame: pd.DataFrame, stats_day: str) -> list[str]:
    def cell(row: Mapping[str, Any], name: str) -> str:
        state, quintile = row[f'state_{name}'], row[f'quintile_{name}']
        if state in ('hidden', 'shown') and not pd.isna(quintile):
            return f'{state} ({int(quintile)})'
        return state

    def tally(directions: pd.Series) -> str:
        up = int((directions == 'hidden to shown').sum())
        down = int((directions == 'shown to hidden').sum())
        return (
            f'{up + down} of {len(frame)} tickers change sides '
            f'({up} hidden to shown, {down} shown to hidden)'
        )

    body = [
        [
            row['ticker'],
            row['flip_direction'],
            row['ask_flip_direction'],
            *(cell(row, name) for name in _LIST_KINDS.values()),
            f'{row["fires_stored"]:,}',
            f'{row["fires_new"]:,}',
        ]
        for row in frame.to_dict('records')
    ]
    header = [
        'ticker', 'now to new rule', 'new rule to the ask', f'now (frozen {stats_day})',
        "refit, today's values", 'refit, new rule', 'refit, new rule, entry at the ask',
        "fires with a value, today's", 'fires with a value, new',
    ]
    no_row = frame[frame['state_refit_new'] == 'shown (no row)']
    no_row_hidden = int(no_row['quintile_refit_new'].isin(HIDDEN_QUINTILES).sum())
    return [
        '## 1. The list',
        '',
        *_table(header, body),
        '',
        f'- *now* is the list stored in lottery_ticker_stats, frozen since its last refit on {stats_day}.',
        f'- The other three lists are the refit as of {AS_OF:%Y-%m-%d %H:%M} CT: on the stored values, '
        'on the new rule and on the new rule with the entry at the ask. A quintile of 1 or 2 is hidden.',
        '- *now to new rule* names the tickers the frozen list and the new-rule refit put on '
        f'different sides, and which way: {tally(frame["flip_direction"])}. These are the tickers '
        'whose side changes if the list is refit on the new rule\'s values.',
        '- *new rule to the ask* does the same between the new-rule refit and the one with the '
        f'entry at the ask, which is the entry-price choice: {tally(frame["ask_flip_direction"])}.',
        "- *refit, today's values* is the same refit on the values stored today: set against "
        '*refit, new rule* it tells a change the new rule makes from one any refit makes.',
        '- The refit only updates tickers that already have a row in lottery_ticker_stats. A ticker '
        'with *no row* is always shown; a ticker with a row and no fire in the last 90 days keeps '
        'its frozen quintile; one that fired with fewer than 10 values has *no rating*.',
        f'- Tickers with no row: {len(no_row)}. Under the new rule {no_row_hidden} of them '
        'would be hidden if they had one (list.csv holds their quintile).',
        f'- Fires with a value counts the fires in the 90 days up to {AS_OF:%Y-%m-%d} that hold a value.',
        '',
    ]


def _feed_section(
    feed: pd.DataFrame,
    sessions: Sequence[str],
    lists: Mapping[str, Mapping[str, int | None]],
    rows: AbstractSet[str],
    frozen: Mapping[str, int | None],
    slim: pd.DataFrame,
    cutoffs: Mapping[str, Any],
) -> list[str]:
    from _report_weights import FeedCutoffs, tier_labels

    if feed.empty:
        return ['## 2. The feed', '', f'No feed rows in the last {len(sessions)} sessions.', '']
    limits = FeedCutoffs(int(cutoffs['tier1_min_score']), int(cutoffs['tier2_min_score']))
    table = []
    for kind, label in _FEED_LABELS.items():
        rated = [lists[kind].get(t) if t in rows else None for t in feed['underlying_symbol']]
        shown = feed.assign(inversion_quintile=pd.Series(rated, index=feed.index, dtype='float64'))
        tiers = tier_labels(shown, limits)
        hidden = int(shown['inversion_quintile'].isin(HIDDEN_QUINTILES).sum())
        table.append(
            [
                label,
                f'{len(feed) / len(sessions):.1f}',
                f'{hidden / len(sessions):.1f} ({hidden / len(feed):.1%})',
                f'{(tiers == "T1").sum() / len(sessions):.1f}',
                f'{(tiers == "T2").sum() / len(sessions):.1f}',
            ]
        )
    # Rebuild the new-rule list at the start of each session and count the
    # tickers that move between hidden and shown from one session to the next.
    sides = [
        hidden_set(refit_list(slim, 'new', pd.Timestamp(day, tz=CT), frozen, rows), rows)
        for day in sessions
    ]
    moves = [len(before ^ after) for before, after in zip(sides, sides[1:], strict=False)]
    churn = (
        f'The median number of tickers that change sides from one session to the next, when the '
        f'new-rule list is rebuilt at the start of each session: {np.median(moves):.1f} '
        f'(over {len(moves)} session pairs).'
        if moves
        else 'The new-rule list needs two sessions to count the tickers that change sides.'
    )
    return [
        '## 2. The feed',
        '',
        f'The last {len(sessions)} sessions ({sessions[0]} to {sessions[-1]}), as the feed shows '
        f'them: the last fire of each contract a day, with an entry of {MIN_ALERT_ENTRY_PRICE:.2f} '
        'or more. Tiers come from the stored score and the list under test (qas, the active '
        'weights\' cutoffs). Each list applies today\'s quintile to every session, as the feed '
        'does, not the one a ticker held on the day. Every figure is a day: the total over the '
        'sessions divided by their number; the share in brackets is of the feed\'s rows.',
        '',
        *_table(
            ['list', 'feed rows a day', 'rows hidden a day', 'tier 1 a day', 'tier 2 a day'],
            table,
        ),
        '',
        churn,
        '',
    ]


FEED_POOLED = f'pooled, entries the feed shows (${MIN_ALERT_ENTRY_PRICE:.2f} or more)'


def _hiding_section(
    parts: Sequence[DayPart],
    slim: pd.DataFrame,
    frozen: Mapping[str, int | None],
    rows: AbstractSet[str],
) -> list[str]:
    live_days = [p.day for p in parts if p.live]
    skipped: dict[str, str] = {}
    hidden: dict[str, set[str]] = {}
    for month_start in MONTH_STARTS:
        reason = skip_reason(month_start, live_days)
        if reason is not None:
            skipped[month_start] = reason
            continue
        built = refit_list(slim, 'new', pd.Timestamp(month_start, tz=CT), frozen, rows)
        hidden[month_start] = hidden_set(built, rows)
    entries = _concat(p.entries for p in parts)
    result = hiding_test(entries, hidden).set_index('month_start')
    # The same test on the entries the feed would show: the lists stay the ones
    # built from every fire, only the entries that are tested are cut.
    on_feed = entries if entries.empty else entries[entries['entry_price'] >= MIN_ALERT_ENTRY_PRICE]
    on_feed_pooled = hiding_test(on_feed, hidden).iloc[-1]

    def cells(label: str, r: pd.Series, note: str) -> list[str]:
        interval = (
            ''
            if pd.isna(r['low'])
            else f'{_signed(r["low"])} to {_signed(r["high"])}'
        )
        return [
            label, f'{int(r["days"])}', _signed(r['hidden_mean']), _signed(r['shown_mean']),
            _signed(r['diff']), interval, note,
        ]

    def line(label: str) -> list[str]:
        if label in skipped:
            return [label, '', '', '', '', '', skipped[label]]
        return cells(label, result.loc[label], str(pooled['verdict']) if label == 'pooled' else '')

    pooled = result.loc['pooled']
    verdict = str(pooled['verdict'])
    reading = {
        'hiding helps': 'the pooled interval lies wholly below 0: the hidden tickers did worse.',
        'no': 'the pooled mean difference is 0 or more: the hidden tickers did no worse.',
        "can't tell": 'the pooled interval spans 0, or there are fewer than two days to make one.',
    }[verdict]
    return [
        '## 3. Does hiding help?',
        '',
        f'For each month start the new-rule list is built from the {HIDING_BEFORE_DAYS} days before '
        f'it, and the next {HIDING_AFTER_DAYS} days\' first entries (the new rule\'s return) are split '
        'into the tickers it hides and the rest. A day is one number: its hidden mean minus its '
        'shown mean. The interval is the 95% t-interval of those numbers.',
        '',
        *_table(
            ['month start', 'days', 'hidden mean', 'shown mean', 'difference', '95% interval', 'note'],
            [
                *(line(m) for m in (*MONTH_STARTS, 'pooled')),
                cells(FEED_POOLED, on_feed_pooled, ''),
            ],
        ),
        '',
        f'Verdict: **{verdict}**',
        '',
        f'The verdict reads the pooled line, which holds every tested day: {reading} A month start '
        f'needs {HIDING_MIN_SESSIONS} sessions with live fires in its {HIDING_BEFORE_DAYS} days '
        f'and some in the {HIDING_AFTER_DAYS} after it, else it is skipped.',
        '',
        f'The last line repeats the pooled line over the entries the feed would show (an entry '
        f'price of ${MIN_ALERT_ENTRY_PRICE:.2f} or more; the feed never shows the rest). The lists '
        'are still the ones built from every fire. It has no verdict of its own: the verdict '
        'reads the first pooled line.',
        '',
    ]


def _numbers_table(rows: pd.DataFrame) -> list[str]:
    return _table(
        _NUMBERS_HEADER,
        [
            [
                _LABELS[r.method],
                f'{r.entries:,}',
                _signed(r.mean),
                _signed(r.median),
                _share(r.win_share),
                '' if pd.isna(r.minutes) else f'{r.minutes:.0f}',
                _share(r.no_quote_share),
                '' if pd.isna(r.day_score) else f'{r.day_score:.2f}',
            ]
            for r in rows.itertuples()
        ],
    )


def _against_hold(block: pd.DataFrame) -> str:
    """Whether the chosen settings beat holding to the close, on the mean and on
    the day score, from `block` (numbers_rows over the entries every method
    prices). A tie is not a win, and a tie is judged on the figures as printed:
    two that print alike (+1.0% and +1.0%) are one, whatever the digits behind
    them, so the line never says one beat the other beside equal figures. When
    neither measure is a win, it says the rule does not beat holding to the
    close."""
    by = block.set_index('method')
    chosen, hold = by.loc['chosen'], by.loc['hold']
    if int(chosen['entries']) == 0:
        return (
            'No entry is priced by every method, so the chosen settings cannot be set against '
            'holding to the close.'
        )
    measures = (
        ('the mean', chosen['mean'], hold['mean'], _signed),
        ('the day score', chosen['day_score'], hold['day_score'], lambda v: f'{v:.2f}'),
    )
    wins: list[bool | None] = []
    clauses: list[str] = []
    for position, (label, ours, theirs, show) in enumerate(measures):
        if pd.isna(ours) or pd.isna(theirs):
            wins.append(None)
            clauses.append(f'{label} cannot be compared (fewer than two days differ)')
            continue
        won = bool(ours > theirs) and show(ours) != show(theirs)
        wins.append(won)
        verb = 'beat' if won else 'do not beat'
        target = 'holding to the close' if position == 0 else 'it'
        clauses.append(f'{verb} {target} on {label} ({show(ours)} against {show(theirs)})')
    joiner = ', but ' if wins[1] is None else ', and '
    text = f'On the entries every method prices, the chosen settings {clauses[0]}{joiner}{clauses[1]}.'
    if not any(wins):
        text += ' The rule does not beat holding to the close.'
    return text


def _numbers_section(wides: Mapping[str, pd.DataFrame | None]) -> list[str]:
    lines = [
        '## 4. The numbers',
        '',
        'Each row sells the first entry of every contract on every session of the window (live '
        'fires only) one way. *Entries* counts those a method gives a value. Returns are from the '
        'recorded entry price to the bid at the sale, in percent, with two exceptions. '
        "*Today's stored value* is the old rule's own number: it sells at the mid of the minute "
        '(size-weighted), which a trader cannot always get. It is there to separate the hindsight '
        'in the stored values from the bid: the next row sells at the same moments at the bid. '
        'The *entry at the ask* rows (confirm window only) buy at the ask of the first usable '
        'quote at or after the alert reached the screen, not at the recorded entry price. '
        '*Median minutes held* runs from the recorded entry to the sale (blank for the ask rows). '
        '*Share of signals with no later quote* is, of the exits a method signalled, the share '
        'that found no quote to sell into and held to the last bid (blank where a method '
        'signals nothing). *Day score* is the mean of the days\' average returns over their '
        'standard deviation.',
        '',
    ]
    for window, title, span in (
        ('tune', 'Tune window', TUNE),
        ('confirm', 'Confirm window', CONFIRM),
    ):
        wide = wides.get(window)
        lines += [f'### {title} ({span[0]} to {span[1]})', '']
        if wide is None or wide.empty:
            lines += ['No first entries in this window.', '']
            continue
        under = int((wide['entry_price'] < MIN_ALERT_ENTRY_PRICE).sum())
        lines += [
            f'{under:,} of {len(wide):,} first entries ({under / len(wide):.1%}) have an entry '
            f'price under ${MIN_ALERT_ENTRY_PRICE:.2f}, which the feed never shows. Every row '
            'here keeps them.',
            '',
        ]
        methods = (*_METHODS, *(_ASK_METHODS if window == 'confirm' else ()))
        lines += [*_numbers_table(numbers_rows(wide, methods)), '']
        if window == 'confirm':
            for name in _ASK_METHODS:
                lines.append(_ask_line(wide, name))
            lines.append('')
        common = common_entries(wide)
        block = numbers_rows(common, _METHODS)
        lines += [
            f'**Entries every method prices** ({len(common):,} of {len(wide):,}): today\'s rule '
            'gives about 5% of entries no value, so the table above compares methods over '
            'different entries. This one counts only entries that all of the first six rows price.',
            '',
            *_numbers_table(block),
            '',
            _against_hold(block),
            '',
        ]
    return lines


def _ask_line(wide: pd.DataFrame, name: str) -> str:
    """What buying at the ask leaves unpriced: the entries the same settings price
    at the recorded entry but not at the ask, by the status the ask gives them.
    An entry no setting could price (no net flow, no chain, a bad entry) is not
    the ask's doing and is not counted."""
    base = name.removesuffix('_ask')
    priced = wide[f'{base}_pct'].notna()
    lost = priced & wide[f'{name}_pct'].isna()
    why = wide.loc[lost, f'{name}_status'].value_counts().sort_index()
    reasons = ', '.join(f'{status} {count:,}' for status, count in why.items())
    return (
        f'- {_LABELS[name]}: buys at the ask of the first usable quote at or after the alert '
        f'reached the screen. {int(lost.sum()):,} of the {int(priced.sum()):,} entries it prices '
        'at the recorded entry are left without a value at the ask'
        + (f' ({reasons}).' if reasons else '.')
    )


def _blanking_section(parts: Sequence[DayPart]) -> list[str]:
    days = sorted(parts, key=lambda p: p.day)
    refused = [p for p in days if is_refused(p.held, p.blanked)]
    ordered = refused + [p for p in days if not is_refused(p.held, p.blanked)]
    body = [
        [
            p.day,
            f'{p.held:,}',
            f'{p.blanked:,}',
            _share(p.blanked / p.held if p.held else np.nan),
            'refused' if is_refused(p.held, p.blanked) else '',
        ]
        for p in ordered
    ]
    verdict = (
        f'{len(refused)} day(s) are above {enrich.MAX_LOST_VALUE_SHARE:.0%}: the recompute refuses them.'
        if refused
        else f'No day is above {enrich.MAX_LOST_VALUE_SHARE:.0%}.'
    )
    return [
        '## 5. What the recompute would blank',
        '',
        'The recompute rewrites each day with the new rule. A fire that holds a value now and would '
        'end with none (no contract in the tape, an entry price it cannot divide by, or no usable '
        'quote from the entry to the close) loses it. A fire with no net flow keeps its old value '
        f'and is not counted as lost. A day that loses more than {enrich.MAX_LOST_VALUE_SHARE:.0%} of the '
        'values it holds is refused: production writes nothing for it and raises. Days above that '
        'come first.',
        '',
        *_table(['day', 'fires holding a value', 'would end with none', 'share', ''], body),
        '',
        verdict,
        '',
    ]


def _read_json(path: Path) -> dict[str, Any]:
    payload = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(payload, dict):
        raise TypeError(f'{path.name} is not an object')
    return payload


def _report_inputs(
    out_dir: Path,
) -> tuple[ExitSettings, float, pd.DataFrame, dict[str, Any]] | None:
    """choice.json, ticker_stats.parquet and feed_cutoffs.json, or None after
    saying what is missing or unreadable (by file and exception class only)."""
    names = ('choice.json', 'ticker_stats.parquet', 'feed_cutoffs.json')
    missing = [n for n in names if not (out_dir / n).is_file()]
    if missing:
        print(
            f'missing from {out_dir}: {", ".join(missing)} (neon writes the stats and the '
            'cutoffs, tune the choice)',
            file=sys.stderr,
        )
        return None
    fields = [f.name for f in dataclasses.fields(ExitSettings)]
    try:
        choice = _read_json(out_dir / 'choice.json')
        absent = [n for n in (*fields, 'score') if n not in choice]
        if absent:
            print(f'choice.json has no {", ".join(absent)}: run tune again', file=sys.stderr)
            return None
        stats_frame = pd.read_parquet(out_dir / 'ticker_stats.parquet')
        cutoffs = _read_json(out_dir / 'feed_cutoffs.json')
        for key in ('version', 'tier1_min_score', 'tier2_min_score'):
            if key not in cutoffs:
                print(f'feed_cutoffs.json has no {key}: run neon again', file=sys.stderr)
                return None
    except (OSError, ValueError, TypeError) as exc:
        print(f'the reference files could not be read: {type(exc).__name__}', file=sys.stderr)
        return None
    return ExitSettings(**{n: choice[n] for n in fields}), float(choice['score']), stats_frame, cutoffs


def _window_of(day: str) -> str | None:
    if TUNE[0] <= day <= TUNE[1]:
        return 'tune'
    if CONFIRM[0] <= day <= CONFIRM[1]:
        return 'confirm'
    return None


def _concat(frames: Iterable[pd.DataFrame | None]) -> pd.DataFrame:
    kept = [f for f in frames if f is not None and not f.empty]
    return pd.concat(kept, ignore_index=True) if kept else pd.DataFrame()


def run_report(out_dir: Path, run: Run) -> int:
    """Price every fire under the chosen settings and write per_fire/, list.csv
    and report.md. Reads only the folder. A day it can't read is named by
    exception class, the rest go on, and the exit is 1 with no new report: a
    report missing a day would mislead."""
    # `_report_inputs` reads ticker_stats.parquet, all of `lottery_ticker_stats`
    # as `neon` pulled it, and feed_cutoffs.json, the active weights' tier
    # cutoffs: neither carries a session date.
    run.observe_all_history()
    inputs = _report_inputs(out_dir)
    if inputs is None:
        return 1
    settings, chosen_score, stats_frame, cutoffs = inputs
    days = fires_dates(out_dir, (STUDY_FROM, STUDY_TO))
    run.observe_dates(days)  # the days it prices
    if not days:
        print(f'no fires file from {STUDY_FROM} to {STUDY_TO}: run neon first', file=sys.stderr)
        return 1

    # The methods the numbers compare, declared before the first day is priced: the six every
    # entry has, then the two ask-priced ones, in the order `_numbers_section` takes them.
    for method in (*_METHODS, *_ASK_METHODS):
        run.variant(method)

    feed_days = set(days[-FEED_SESSIONS:])
    parts: list[DayPart] = []
    failed: list[str] = []
    for day in days:
        try:
            part = report_day(out_dir, day, settings, _window_of(day), day in feed_days)
        except Exception as exc:
            failed.append(day)
            _report_failure(day, exc)
            continue
        parts.append(part)
        print(
            f'{day} fires={part.fires:,} entries={len(part.entries):,} secs={part.secs:.1f}',
            flush=True,
        )
    if failed:
        print(f'failed dates: {", ".join(failed)}; no report written', file=sys.stderr)
        return 1

    wides = {
        window: _concat(p.wide for p in parts if p.window == window)
        for window in ('tune', 'confirm')
    }
    if wides['tune'].empty:
        print(f'no first entry from {TUNE[0]} to {TUNE[1]}: run neon and tape first', file=sys.stderr)
        return 1
    tuned = float(numbers_rows(wides['tune'], ['chosen']).loc[0, 'day_score'])
    if not abs(tuned - chosen_score) <= SCORE_TOLERANCE:
        print(
            f'choice.json scores {chosen_score:.6f} but the tune window now scores {tuned:.6f}: '
            'the data or the rule changed since tune ran; run tune again',
            file=sys.stderr,
        )
        return 1

    slim = _concat(p.slim for p in parts)
    stored_quintile = dict(
        zip(stats_frame['ticker'], stats_frame['inversion_quintile'], strict=True)
    )
    frozen = {t: None if pd.isna(q) else int(q) for t, q in stored_quintile.items()}
    rows = set(frozen)
    lists = build_lists(slim, frozen, rows)
    listing = list_frame(lists, rows, slim)
    updated = pd.to_datetime(stats_frame['updated_at'], utc=True).max()
    stats_day = 'unknown' if pd.isna(updated) else updated.tz_convert(CT).strftime('%Y-%m-%d')

    sessions = sorted(feed_days)
    feed = _concat(p.feed for p in parts)
    text = '\n'.join(
        [
            '# Lottery exit rule: before and after',
            '',
            f'As of {AS_OF:%Y-%m-%d %H:%M} CT, over {len(parts)} sessions from {days[0]} to {days[-1]}.',
            '',
            f'Chosen settings: window {settings.window_min} min, persist {settings.persist_min} min, '
            f"drop {settings.drop_ratio:.0%} of the flow's range, grace {settings.grace_min} min, "
            f'{"the alert counts as a peak" if settings.trigger_is_peak else "the alert is not a peak"} '
            f'(tune-window day score {chosen_score:.2f}).',
            '',
            f'Tiers: active weights {cutoffs["version"]}, tier 1 from qas {cutoffs["tier1_min_score"]}, '
            f'tier 2 from {cutoffs["tier2_min_score"]}.',
            '',
            'This file holds values computed from Unusual Whales data. It is kept in this folder, which '
            'git ignores, and as a copy in the private research ledger: do not publish it.',
            '',
            *_list_section(listing, stats_day),
            *_feed_section(feed, sessions, lists, rows, frozen, slim, cutoffs),
            *_hiding_section(parts, slim, frozen, rows),
            *_numbers_section(wides),
            *_blanking_section(parts),
        ]
    )
    write_csv_atomic(listing, out_dir / 'list.csv')
    run.attach(out_dir / 'list.csv')
    write_text_atomic(text, out_dir / 'report.md')
    run.attach(out_dir / 'report.md')  # the per-day files in per_fire/ are not kept
    run.metrics({'days': len(parts), 'tune_day_score': tuned})
    print(f'report: {len(parts)} days; wrote report.md, list.csv and per_fire/', flush=True)
    return 0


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


def run_neon(out_dir: Path, env_file: Path, run: Run) -> int:
    helpers = _load_helpers()
    from _report_weights import ActiveWeightsError

    helpers.load_env_local(env_file)
    try:
        landed = helpers.list_landed_dates()
    except Exception as exc:
        print(f'listing the landed tape days failed: {type(exc).__name__}', file=sys.stderr)
        return 1
    dates = [d for d in landed if STUDY_FROM <= d <= STUDY_TO]
    # The days it pulls, not `landed`: the landed days outside the study are
    # listed and never read.
    run.observe_dates(dates)
    # `_STATS_SQL` reads all of `lottery_ticker_stats`, whose rows carry no
    # session date.
    run.observe_all_history()

    try:
        con = _connect_neon(helpers, env_file)
        try:
            # Each file is kept as it is written, so one that landed before the
            # other failed is still in the run's record.
            version = pull_reference(con, out_dir, run.attach)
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
        pulled_whole = fires_path(out_dir, date).is_file() and flow_path(out_dir, date).is_file()
        missing: list[str] = []
        if pulled_whole:
            try:
                missing = missing_check_series(out_dir, date)
            except Exception as exc:
                failed.append(date)
                _report_failure(date, exc)
                continue
            if not missing:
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
                if pulled_whole:
                    added = top_up_flow(con, date, out_dir, missing)
                else:
                    fires, flow = pull_neon_day(con, date, out_dir)
            finally:
                con.close()
        except Exception as exc:
            failed.append(date)
            _report_failure(date, exc)
            continue
        pulled += 1
        secs = time.monotonic() - started
        if pulled_whole:
            print(
                f'{date} flow +{added:,} rows for {", ".join(missing)} secs={secs:.1f}',
                flush=True,
            )
        else:
            print(f'{date} fires={fires:,} flow={flow:,} secs={secs:.1f}', flush=True)
    _finish(pulled, failed, skipped)
    return 1 if failed else 0


def run_tape(out_dir: Path, env_file: Path, run: Run) -> int:
    helpers = _load_helpers()
    helpers.load_env_local(env_file)
    dates = tape_todo(out_dir)
    run.observe_dates(dates)  # one Full Tape file a day, each read below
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


# ── verify: Neon against the per-fire files ─────────────────────────────────

_VERIFY_SQL = """
SELECT id, realized_flow_inversion_pct, inversion_source, inversion_version
FROM lottery_finder_fires
WHERE date = %s
ORDER BY id
"""
_PRICED = ('sold', 'held_no_signal', 'held_no_quote')


def _neon_problem(
    status: str, pct: float, value: float, source: str | None, version: int | None
) -> str | None:
    """Why Neon's value, source and version are not what the recompute leaves a
    fire that ends `status`, or None when they are: a priced fire holds its value
    (within VERIFY_TOLERANCE), the Full Tape's source and enrich.INVERSION_VERSION;
    an undefined one (no_chain, bad_entry, no_usable_quote) a NULL under the same
    source and version; an input_missing fire is not touched, so it stays under
    an older version."""
    has_version = version is not None and not pd.isna(version)
    if status == 'input_missing':
        if has_version and version >= enrich.INVERSION_VERSION:
            return f'a fire with no net flow was recomputed (version {version})'
        return None
    if status not in _PRICED and status not in _UNDEFINED:
        return f'the per-fire file has an unknown status {status!r}'
    if source != enrich.TAPE_SOURCE or not has_version or version != enrich.INVERSION_VERSION:
        return f'not recomputed (source {source}, version {version if has_version else None})'
    if status in _PRICED:
        if pd.isna(value):
            return f'no value where the recompute prices {pct:.4f}'
        if abs(value - pct) > VERIFY_TOLERANCE:
            return f'value {value:.4f} is {abs(value - pct):.4f} from {pct:.4f}'
    elif not pd.isna(value):
        return f'a value ({value:.4f}) where none is defined'
    return None


def compare_with_neon(
    con: Any, day: str, expected: pd.DataFrame
) -> tuple[list[str], int, int]:
    """The day's fires in Neon against the per-fire file `expected`: (a line for
    each fire that does not match, how many match, how many fires Neon holds
    that the file does not: inserted since the extract, counted and not failed).
    A fire the file has and Neon lacks is a mismatch."""
    with con.cursor() as cur:
        cur.execute(_VERIFY_SQL, (day,))
        neon = frame_from_cursor(cur)
    held = {int(r.id): r for r in neon.itertuples(index=False)}
    lines: list[str] = []
    ok = 0
    for row in expected.itertuples(index=False):
        fire_id = int(row.id)
        there = held.get(fire_id)
        if there is None:
            problem = 'not in Neon'
        else:
            problem = _neon_problem(
                row.status,
                row.pct,
                there.realized_flow_inversion_pct,
                None if pd.isna(there.inversion_source) else there.inversion_source,
                None if pd.isna(there.inversion_version) else int(there.inversion_version),
            )
        if problem is None:
            ok += 1
        else:
            lines.append(f'MISMATCH {day} id={fire_id} ({row.status}): {problem}')
    new_since = len(set(held) - {int(i) for i in expected['id']})
    return lines, ok, new_since


def _read_per_fire(out_dir: Path, day: str) -> pd.DataFrame:
    path = per_fire_path(out_dir, day)
    if not path.is_file():
        raise FileNotFoundError(f'no per_fire file for {day}: run report first')
    return pd.read_parquet(path)


def run_verify(out_dir: Path, env_file: Path, dates: Sequence[str], run: Run) -> int:
    """Compare Neon's value, source and version of each fire of `dates` with the
    per-fire files `report` wrote. Read-only. Prints each mismatch and a line a
    date, and a last line. Exit 1 on any mismatch or any date that could not be
    checked; 2 when Neon's sleeping hour came before every date was checked and
    nothing else was wrong (the last line names the date it stopped before)."""
    helpers = _load_helpers()
    helpers.load_env_local(env_file)
    mismatched = 0
    failed: list[str] = []
    stopped: str | None = None
    for day in dates:
        if not _awake_now():
            print(f'Neon sleeps from 18:00 CT: stopped before {day}', file=sys.stderr)
            stopped = day
            break
        try:
            # The day it reads from Neon and from the per-fire file. A day outside
            # the declared window raises here: this handler reports it as a failed
            # date and the rest go on, and the run still ends in error, since
            # observe_dates has already failed it.
            run.observe_dates([day])
            expected = _read_per_fire(out_dir, day)
            con = _connect_neon(helpers, env_file)
            try:
                lines, ok, new_since = compare_with_neon(con, day, expected)
            finally:
                con.close()
        except Exception as exc:
            failed.append(day)
            _report_failure(day, exc)
            if isinstance(exc, FileNotFoundError):
                print(f'  {exc}', file=sys.stderr)  # our own text: a date and a command
            elif isinstance(exc, LedgerWindowError):
                # Built from our own values, not the exception's text.
                print(
                    f'  {day} is outside the study ({STUDY_FROM}..{STUDY_TO})',
                    file=sys.stderr,
                )
            continue
        for line in lines:
            print(line, flush=True)
        summary = f'{day} fires={len(expected):,} ok={ok:,}'
        if lines:
            summary += f' mismatches={len(lines):,}'
        if new_since:
            summary += f' new_since_extract={new_since:,}'
        print(summary, flush=True)
        mismatched += len(lines)
    summary = f'verify: dates={len(dates)} mismatches={mismatched} failed={len(failed)}'
    if stopped is not None:
        summary += f' stopped_before={stopped}'
    print(summary, flush=True)
    if failed:
        print(f'failed dates: {", ".join(failed)}', file=sys.stderr)
    if mismatched or failed:
        return 1
    return 2 if stopped is not None else 0


# ── CLI ─────────────────────────────────────────────────────────────────────

# Commands that reach Neon or R2 need the env file; the ones that read only the
# study's folder do not, and never ask for one. verify takes dates besides.
_COMMANDS = {'neon': run_neon, 'tape': run_tape, 'check': run_check}
_LOCAL_COMMANDS = {'tune': run_tune, 'report': run_report}
_NEON_COMMANDS = ('neon', 'verify')  # these query Neon, which sleeps overnight


def _iso_date(text: str) -> str:
    try:
        if not _DATE_NAME.match(text):
            raise ValueError(text)
        Date.fromisoformat(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f'not a date (YYYY-MM-DD): {text}') from None
    return text


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or '').split('\n')[0])
    parser.add_argument('--out-dir', type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument('--env-file', help='path to .env.local (Neon and R2 secrets)')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('neon', help='fires, net flow, ticker stats and cutoffs from Neon')
    commands.add_parser('tape', help="the fired contracts' prints from the Full Tape in R2")
    commands.add_parser('check', help='check the flow timestamps, the extraction and the old tape layout')
    commands.add_parser('tune', help='price the tune window under every setting and pick the best')
    commands.add_parser(
        'report', help='price every fire under the chosen settings; write per_fire/, list.csv and report.md'
    )
    verify = commands.add_parser(
        'verify', help="compare Neon's recomputed values with per_fire/ for the given dates"
    )
    verify.add_argument(
        '--dates', nargs='+', required=True, type=_iso_date, metavar='DATE',
        help='the dates to check, as YYYY-MM-DD',
    )
    args = parser.parse_args(argv)

    # What was typed: the arguments of the command, a folder as its text.
    params = {
        name: str(value) if isinstance(value, Path) else value
        for name, value in vars(args).items()
    }
    with research_run(
        STUDY, params=params, declared_window=(STUDY_FROM, STUDY_TO), seed=None
    ) as run:
        run.require_attachable_dir(args.out_dir)
        code = _dispatch(args, run)
        if code:
            run.mark_error('ExitCode', str(code))
    return code


def _dispatch(args: argparse.Namespace, run: Run) -> int:
    """The command `args` names, and its exit code."""
    if args.command in _LOCAL_COMMANDS:
        return _LOCAL_COMMANDS[args.command](args.out_dir, run)
    if args.command in _NEON_COMMANDS and not _awake_now():
        print(
            'Neon sleeps from 18:00 to 05:00 CT: run '
            f'{args.command} between 05:00 and 18:00 CT',
            file=sys.stderr,
        )
        return 2
    helpers = _load_helpers()
    env_file = helpers.resolve_env_file(args.env_file)
    if env_file is None:
        print('no .env.local found; pass --env-file', file=sys.stderr)
        return 2
    if args.command == 'verify':
        return run_verify(args.out_dir, env_file, args.dates, run)
    return _COMMANDS[args.command](args.out_dir, env_file, run)


if __name__ == '__main__':
    sys.exit(main())
