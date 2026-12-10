#!/usr/bin/env python
"""The lottery exit study: pull its history once, to local Parquet.

The study tests a new exit rule on every landed session since 2026-01-02. This
file holds its subcommands; so far two:

  neon  every fire of each landed date, the date's net flow for the fired
        tickers, all of lottery_ticker_stats and the active feed cutoffs, from
        Neon (read-only, 05:00 to 18:00 CT only).
  tape  the prints of the fired contracts, from the Full Tape in R2.

Files under --out-dir (default docs/tmp/lottery-exit-fix, which git ignores:
they hold values computed from Unusual Whales data and the repo is public):

  fires/{date}.parquet             the date's fires
  flow/{date}.parquet              ticker, option_type ('C' | 'P'), ts, value
  tape/{date}-fulltape.parquet     executed_at, option_chain_id, price,
                                   canceled, nbbo_bid, nbbo_ask, size
  ticker_stats.parquet             lottery_ticker_stats as it stands
  feed_cutoffs.json                the active weights' version and tier cutoffs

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
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import sys
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, redirect_stdout
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent
DEFAULT_OUT_DIR = REPO_ROOT / 'docs' / 'tmp' / 'lottery-exit-fix'

# The first landed tape, so the report can say what every day of the recompute
# would lose; and the last session before the study.
STUDY_FROM = '2026-01-02'
STUDY_TO = '2026-12-08'

# Neon sleeps from 18:00 to 05:00 CT, and a query would wake it.
CT = ZoneInfo('America/Chicago')
NEON_AWAKE_FROM_HOUR = 5
NEON_AWAKE_TO_HOUR = 18

# One DuckDB connection's share of this machine for a tape day.
TAPE_THREADS = 4
TAPE_MEMORY = '4GB'

_DATE_NAME = re.compile(r'^\d{4}-\d{2}-\d{2}$')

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


def tape_todo(out_dir: Path) -> list[str]:
    """Dates with a fires file and no tape file, ascending.

    Only a final name counts as a file: a `.part` left by a killed run is not a
    finished day, so its date is still to do.
    """
    folder = out_dir / 'fires'
    if not folder.is_dir():
        return []
    dates = sorted(p.stem for p in folder.glob('*.parquet') if _DATE_NAME.match(p.stem))
    return [
        d
        for d in dates
        if STUDY_FROM <= d <= STUDY_TO and not tape_path(out_dir, d).is_file()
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


def _sql_quote(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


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

_COMMANDS = {'neon': run_neon, 'tape': run_tape}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or '').split('\n')[0])
    parser.add_argument('--out-dir', type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument('--env-file', help='path to .env.local (Neon and R2 secrets)')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('neon', help='fires, net flow, ticker stats and cutoffs from Neon')
    commands.add_parser('tape', help="the fired contracts' prints from the Full Tape in R2")
    args = parser.parse_args(argv)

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
