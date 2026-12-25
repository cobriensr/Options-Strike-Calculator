#!/usr/bin/env python
"""Exhaustive exit-policy search across all enriched lottery fires.

For every fire in lottery_finder_fires (date 2026-04-13 → today), pulls
the post-entry tick stream from the day's tape file and computes:

  Existing policies (already in DB — used as baselines):
    - realized_trail30_10_pct   (activate +30%, exit -10pp drop)
    - realized_hard30m_pct      (last tick ≤ 30 min)
    - realized_tier50_holdeod_pct
    - realized_eod_pct
    - realized_flow_inversion_pct

  New candidates (computed here from the tape):
    - exit_at_N for N ∈ {15, 30, 45, 60, 90, 120, 180} min
    - trail_25_10  (activate +25%, exit -10pp)
    - trail_50_15  (activate +50%, exit -15pp)
    - trail_75_25  (activate +75%, exit -25pp — high-conviction only)
    - cap25_floor10 (give-back stop: track peak, exit when ≥+25% peak
                     drops to peak−10pp; otherwise EOD hold)

Outputs an aggregate comparison + per-mode/tier/TOD breakdown to
docs/tmp/ (or --out-dir).

Tiers are the feed's: each fire's quality-adjusted score (qas = GREATEST(0,
score) + inversion bonus, no round-trip deduct) against the feed cutoffs of the
ACTIVE lottery weights, read from the store. A failed read of the weights ends
the run before any report is written. (Owner ruling, 2026-11-19: the bare-score
split this report used to apply is gone. Owner decision, 2026-11-17: the feed
fixes its tier at the fire, so the deduct is not in the qas.)

Read-only — does not modify the DB.

Every run is recorded in the research ledger (ml/src/research_ledger, study
`lottery-exit-policy-search`), a write-once run log in R2 that fails closed: the
arguments, the policies it ranked as the variants it compared, the figures of the
report and the report it wrote. A run that ends in error is recorded too; --help and a
usage error record nothing. Run by the nightly (its run id in the environment) the
script is a child: it records nothing itself and leaves a summary file for the parent.

The per-day numbers come from `derive_day`, which turns one tape day into one
small frame (`DERIVED_COLUMNS`). Two ways to run, one of which is required:

  --parquet-dir DIR   derive every fire date from {date}-trades.parquet in DIR
                      (the Bot-EOD archive; `make update` passes the Makefile's
                      PARQUET_DIR). A day whose file is missing is skipped with
                      one line naming it.
  --derived-dir DIR   read {date}.parquet, the files `derive_day` wrote, from
                      DIR. A day without one is skipped, listed as "not
                      derived yet".

The skipped days are listed at the end and in the report. When no day had a
file, the run says so and exits 0, so `make update` carries on.

Usage:
    ml/.venv/Scripts/python scripts/exit_policy_search.py --parquet-dir <bot-eod-dir>
    ml/.venv/Scripts/python scripts/exit_policy_search.py --derived-dir <derived-dir>
"""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
import time
from collections.abc import Iterable
from datetime import date, datetime
from pathlib import Path

import numpy as np
import pandas as pd
import psycopg2

ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = ROOT / '.env.local'

sys.path.insert(0, str(ROOT / 'scripts'))
from _cli_paths import (  # noqa: E402
    existing_dir,
    format_dates,
    load_env_file,
    warn_missing_archive,
)
from _report_weights import (  # noqa: E402
    FeedCutoffs,
    load_active_weights,
    tier_header,
    tier_labels,
)

# `_report_weights` has put ml/src on sys.path, so the run log (ml/src/research_ledger),
# which records every run of this script, imports here.
from research_ledger import research_run  # noqa: E402
from research_ledger.ledger import Run  # noqa: E402

STUDY = 'lottery-exit-policy-search'  # the slug in research_ledger.registry.STUDIES

# Bump when derive_day's numbers change: the nightly re-derives every day.
DERIVE_VERSION = 2
DERIVED_COLUMNS: tuple[str, ...] = (
    'id',
    'at_15m',
    'at_30m',
    'at_45m',
    'at_60m',
    'at_90m',
    'at_120m',
    'at_180m',
    'trail_25_10',
    'trail_50_15',
    'trail_75_25',
    'cap25_floor10',
)
DERIVED_DTYPES = {c: ('int64' if c == 'id' else 'float64') for c in DERIVED_COLUMNS}
N_VALUES = [15, 30, 45, 60, 90, 120, 180]

# Every enriched fire, with the two columns the feed's qas reads besides the
# score: GREATEST(0, score) + the inversion bonus, with no round-trip deduct
# (the feed fixes its tier at the fire). The join is the feed's own:
# nightly/src/refit_step.py, api/lottery-finder.ts. No ORDER BY: each caller
# adds its own.
FIRES_SQL = """
SELECT f.id, f.date, f.option_chain_id, f.entry_time_ct, f.entry_price,
       f.underlying_symbol, f.mode, f.tod, f.score,
       f.peak_ceiling_pct      AS peak,
       f.realized_trail30_10_pct   AS trail,
       f.realized_hard30m_pct      AS hard30,
       f.realized_tier50_holdeod_pct AS tier50,
       f.realized_eod_pct          AS eod,
       f.realized_flow_inversion_pct AS flow_inv,
       f.direction_gated, s.inversion_quintile
FROM lottery_finder_fires f
LEFT JOIN lottery_ticker_stats s ON s.ticker = f.underlying_symbol
WHERE f.peak_ceiling_pct IS NOT NULL
"""

# A day's fingerprint covers what the derived values depend on besides the tape:
# which fires are enriched. (They read nothing else of a fire that can change.)
_FINGERPRINT_EXPR = "md5(string_agg(id::text, ',' ORDER BY id))"
DAY_FINGERPRINT_SQL = f"""
SELECT date, {_FINGERPRINT_EXPR} AS fingerprint
FROM lottery_finder_fires
WHERE peak_ceiling_pct IS NOT NULL
GROUP BY date
"""


# ============================================================
# Per-fire policy computations
# ============================================================


def exit_at_minute(prices: np.ndarray, minutes: np.ndarray, n: float, entry: float) -> float | None:
    """Return at the last tick whose minutes_since_entry ≤ n. None if no
    such tick (e.g., entry was the last print)."""
    if entry <= 0 or len(prices) == 0:
        return None
    mask = minutes <= n
    if not mask.any():
        return None
    last_idx = int(np.nonzero(mask)[0][-1])
    return ((prices[last_idx] - entry) / entry) * 100.0


def trail_pp(prices: np.ndarray, entry: float, act: float, drop_pp: float) -> float:
    """Trailing-stop with absolute-pp drawdown. Mirrors realized_trail
    helpers in api/_lib/lottery-exit-policies.ts."""
    if entry <= 0 or len(prices) == 0:
        return 0.0
    activated = False
    peak = -np.inf
    for px in prices:
        r = (px - entry) / entry * 100.0
        if not activated:
            if r >= act:
                activated = True
                peak = r
        else:
            if r > peak:
                peak = r
            elif r <= peak - drop_pp:
                return r
    return (prices[-1] - entry) / entry * 100.0


def cap_floor(prices: np.ndarray, entry: float, cap: float, floor_pp: float) -> float:
    """Give-back stop without an activation gate — once the peak ever
    crosses `cap`, exit on a `floor_pp` drawdown from peak. Designed to
    catch fires that briefly print a winner then fade."""
    if entry <= 0 or len(prices) == 0:
        return 0.0
    armed = False
    peak = -np.inf
    for px in prices:
        r = (px - entry) / entry * 100.0
        if r > peak:
            peak = r
        if not armed and peak >= cap:
            armed = True
        if armed and r <= peak - floor_pp:
            return r
    return (prices[-1] - entry) / entry * 100.0


# ============================================================
# Per-day driver
# ============================================================


def _derived_frame(rows: list[dict]) -> pd.DataFrame:
    """`rows` as DERIVED_COLUMNS with pinned dtypes (id int64, the rest
    float64), ordered by id. No rows is a valid frame."""
    frame = pd.DataFrame(rows, columns=list(DERIVED_COLUMNS)).astype(DERIVED_DTYPES)
    return frame.sort_values('id', kind='stable', ignore_index=True)


def derive_day(tape_path: Path, fires_for_date: pd.DataFrame) -> pd.DataFrame:
    """The policy values of one day's fires, from the day's tape file.

    Returns DERIVED_COLUMNS exactly: `id` int64, the rest float64, one row per
    fire that has a post-entry print (so possibly none), ordered by id. The
    tape may be either layout: float or decimal128 numerics, a bool or a
    text `canceled`, a tz-aware or a naive-UTC `executed_at`.
    """
    if fires_for_date.empty:
        return _derived_frame([])
    chains = fires_for_date['option_chain_id'].unique().tolist()
    # `canceled` was bool in older parquets and string ('f'/'t') in newer
    # ones — push only the chain filter, post-filter canceled in pandas.
    df = pd.read_parquet(
        tape_path,
        columns=['executed_at', 'option_chain_id', 'price', 'canceled'],
        filters=[('option_chain_id', 'in', chains)],
    )
    if df['canceled'].dtype == bool:
        df = df[~df['canceled']]
    else:
        df = df[df['canceled'].astype(str).str.lower().isin(['f', 'false', '0', ''])]
    df = df[df['price'] > 0]
    if df['executed_at'].dt.tz is None:
        df['executed_at'] = df['executed_at'].dt.tz_localize('UTC')
    df = df.sort_values(['option_chain_id', 'executed_at'], kind='stable')
    chain_idx = dict(iter(df.groupby('option_chain_id', sort=False)))

    out_rows: list[dict] = []

    for _, fire in fires_for_date.iterrows():
        chain_df = chain_idx.get(fire['option_chain_id'])
        if chain_df is None:
            continue
        entry_ts = fire['entry_time_ct']
        if entry_ts.tz is None:
            entry_ts = entry_ts.tz_localize('UTC')
        post = chain_df[chain_df['executed_at'] >= entry_ts]
        if len(post) == 0:
            continue
        prices = post['price'].astype(float).values
        delta_min = (
            (post['executed_at'] - entry_ts).dt.total_seconds() / 60.0
        ).values
        entry_price = float(fire['entry_price'])

        rec = {'id': int(fire['id'])}
        for n in N_VALUES:
            v = exit_at_minute(prices, delta_min, n, entry_price)
            rec[f'at_{n}m'] = v if v is not None else np.nan
        rec['trail_25_10'] = trail_pp(prices, entry_price, 25, 10)
        rec['trail_50_15'] = trail_pp(prices, entry_price, 50, 15)
        rec['trail_75_25'] = trail_pp(prices, entry_price, 75, 25)
        rec['cap25_floor10'] = cap_floor(prices, entry_price, 25, 10)
        out_rows.append(rec)

    return _derived_frame(out_rows)


def process_date(
    target_date: str,
    fires_for_date: pd.DataFrame,
    parquet_dir: Path,
) -> pd.DataFrame | None:
    """Policy rows for the day's fires, or None (after one line naming the
    day and path) when the day's archive file is missing."""
    path = parquet_dir / f'{target_date}-trades.parquet'
    if not path.exists():
        warn_missing_archive(
            '[search]',
            target_date,
            path,
            f'{len(fires_for_date):,} fires not searched',
        )
        return None
    return derive_day(path, fires_for_date)


def fires_for_day(conn, day: date) -> pd.DataFrame:
    """One day's fires, the same rows (and columns) as the whole-population
    read."""
    return pd.read_sql(
        FIRES_SQL + ' AND f.date = %s ORDER BY f.id', conn, params=(day,)
    )


def fingerprint_rows(fires: pd.DataFrame) -> str:
    """md5 hex of the day's canonical fire list: the ids joined by commas,
    ascending numeric. The SQL twin is DAY_FINGERPRINT_SQL."""
    text = ','.join(str(int(fire_id)) for fire_id in fires['id'].sort_values())
    return hashlib.md5(text.encode('utf-8'), usedforsecurity=False).hexdigest()


def _as_date(value) -> date:
    """A date from what a driver may hand back: a date, a datetime or ISO text."""
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return date.fromisoformat(str(value)[:10])


def day_fingerprints(conn) -> dict[date, str]:
    """Each enriched day's fingerprint, as the database computes it."""
    cur = conn.cursor()
    cur.execute(DAY_FINGERPRINT_SQL)
    return {_as_date(day): str(digest) for day, digest in cur.fetchall()}


def load_derived(
    derived_dir: Path, days: Iterable[str]
) -> tuple[pd.DataFrame, list[str]]:
    """The derived rows of `days` (ISO dates), and the days with no file.

    A day's file is `{day}.parquet`; one that holds no rows is a derived day.
    The rows come back as DERIVED_COLUMNS with pinned dtypes. A file that
    lacks a column raises ValueError naming it.
    """
    frames: list[pd.DataFrame] = []
    missing: list[str] = []
    for day in days:
        path = derived_dir / f'{day}.parquet'
        if not path.exists():
            missing.append(day)
            continue
        frame = pd.read_parquet(path)
        absent = [c for c in DERIVED_COLUMNS if c not in frame.columns]
        if absent:
            raise ValueError(f'{path.name}: derived file lacks columns {", ".join(absent)}')
        frames.append(frame[list(DERIVED_COLUMNS)])
    rows = pd.concat(frames, ignore_index=True) if frames else _derived_frame([])
    return rows.astype(DERIVED_DTYPES), missing


# ============================================================
# Main
# ============================================================


def latest_fire_date(conn) -> str:
    cur = conn.cursor()
    cur.execute('SELECT MAX(date) FROM lottery_finder_fires WHERE peak_ceiling_pct IS NOT NULL')
    row = cur.fetchone()
    if row is None or row[0] is None:
        return 'unknown'
    return row[0].isoformat() if hasattr(row[0], 'isoformat') else str(row[0])[:10]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument(
        '--parquet-dir',
        type=existing_dir,
        help='Bot-EOD archive: the directory of {date}-trades.parquet files.',
    )
    source.add_argument(
        '--derived-dir',
        type=existing_dir,
        help='Per-day derived files: the directory of {date}.parquet files.',
    )
    parser.add_argument(
        '--out-dir',
        type=Path,
        default=ROOT / 'docs' / 'tmp',
        help='Where the report is written (default: docs/tmp under the repo root).',
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    # What was typed: the arguments of the command, a folder as its text.
    params = {
        name: str(value) if isinstance(value, Path) else value
        for name, value in vars(args).items()
    }
    # The run opens after the arguments parse, so --help and a usage error write nothing, and
    # before the env file and the first read, so a failure in either ends the run in error. No
    # window is declared: the query bounds no date.
    with research_run(
        STUDY, params=params, declared_window=(None, None), seed=None
    ) as run:
        run.require_attachable_dir(args.out_dir)
        search(args, run)


def search(args: argparse.Namespace, run: Run) -> None:
    """What `main` does inside the open run: read the fires and their derived policy values,
    rank the policies, and write the report."""
    load_env_file(ENV_FILE)
    db_url = os.environ.get('DATABASE_URL_UNPOOLED') or os.environ['DATABASE_URL']
    conn = psycopg2.connect(db_url)
    version, weights = load_active_weights(conn, 'search')
    cutoffs = FeedCutoffs.from_weights(weights)
    out_path = args.out_dir / f'lottery-exit-policy-search-{latest_fire_date(conn)}.md'
    print('[search] loading fires…')
    fires = pd.read_sql(FIRES_SQL + ' ORDER BY f.date, f.id', conn)
    # Every enriched fire, with each ticker's current stats joined on: the query bounds no date
    # and the join is an aggregate over all history, with no session date of its own, so this
    # load declares all history.
    run.observe_all_history()
    print(f'[search] {len(fires):,} enriched fires across '
          f'{fires["date"].nunique()} dates')

    fires['tier'] = tier_labels(fires, cutoffs)

    t0 = time.time()
    day_groups = [(_as_date(d), sub) for d, sub in fires.groupby('date', sort=True)]
    derived_chunks: list[pd.DataFrame] = []
    missing: list[str] = []
    if args.derived_dir is not None:
        derived, missing = load_derived(
            args.derived_dir, [day.isoformat() for day, _ in day_groups]
        )
        days_read = len(day_groups) - len(missing)
        skipped_why = 'not derived yet'
        skipped_summary = f'{len(missing)} day(s) skipped, not derived yet'
        no_day_note = 'no derived day to read — no report written'
        values_source = 'derived'
    else:
        for day, sub in day_groups:
            date_str = day.isoformat()
            print(f'  [{date_str}] processing {len(sub):,} fires…')
            chunk = process_date(date_str, sub, args.parquet_dir)
            if chunk is None:
                missing.append(date_str)
                continue
            derived_chunks.append(chunk)
        derived = pd.concat(derived_chunks, ignore_index=True) if derived_chunks else _derived_frame([])
        days_read = len(derived_chunks)
        skipped_why = 'archive missing'
        skipped_summary = f'{len(missing)} day(s) skipped for a missing archive'
        no_day_note = 'no archive day to read — no report written'
        values_source = 'parquet-derived'
    # The policy values of those fires, from the day files or derived from the tapes: a row per
    # fire with its id and the values, and no session date, so this load declares all history
    # too.
    run.observe_all_history()
    print(f'[search] derived in {time.time() - t0:.1f}s; rows={len(derived):,}')
    print(f'[search] {days_read} day(s) read, {skipped_summary}')
    if missing:
        line = f'[search] skipped ({skipped_why}): {format_dates(missing)}'
        print(line)
        print(line, file=sys.stderr)

    if days_read == 0:
        # Missing archives are a skip, not a failure (owner rule
        # 2026-10-29): say so and let `make update` carry on.
        print(f'[search] {no_day_note}')
        return
    if derived.empty:
        sys.exit('[search] no fire produced a policy row — nothing to report')

    # Merge derived back onto fires for the comparison.
    df = fires.merge(derived, on='id', how='left', validate='1:1')

    POLICIES = [
        ('flow_inv', 'flow_inv (existing)'),
        ('trail', 'trail30/10 (existing)'),
        ('hard30', 'hard30m (existing)'),
        ('tier50', 'tier50_hold (existing)'),
        ('eod', 'EOD_hold (existing)'),
        ('at_15m', 'exit at 15 min'),
        ('at_30m', 'exit at 30 min'),
        ('at_45m', 'exit at 45 min'),
        ('at_60m', 'exit at 60 min'),
        ('at_90m', 'exit at 90 min'),
        ('at_120m', 'exit at 120 min'),
        ('at_180m', 'exit at 180 min'),
        ('trail_25_10', 'trail 25/10'),
        ('trail_50_15', 'trail 50/15'),
        ('trail_75_25', 'trail 75/25'),
        ('cap25_floor10', 'cap25_floor10'),
        ('peak', 'peak_ceiling* (look-ahead)'),
    ]

    def stats(s: pd.Series) -> tuple[int, float, float, float, float]:
        s = s.dropna()
        n = len(s)
        if n == 0:
            return 0, np.nan, np.nan, np.nan, np.nan
        mean = s.mean()
        med = s.median()
        std = s.std(ddof=1) if n > 1 else 0.0
        win = (s > 0).mean() * 100
        sharpe = mean / std if std > 0 else 0.0
        return n, mean, med, win, sharpe

    lines: list[str] = []
    lines.append('# Lottery exit-policy search (parquet-derived candidates)\n')
    lines.append(tier_header(version, cutoffs))
    n_days = df['date'].nunique()
    n_tickers = df['underlying_symbol'].nunique()
    lines.append(f'Dataset: {len(df):,} enriched fires across '
                 f'{n_days} trading days '
                 f'({df["date"].min()} → {df["date"].max()}), '
                 f'{n_tickers} tickers.\n')
    if missing:
        lines.append(
            f'{len(missing)} day(s) skipped ({skipped_why}): '
            f'{format_dates(missing)}. Their fires have no {values_source} '
            'policy values here.\n'
        )

    lines.append('## Aggregate comparison (all fires)\n')
    lines.append(f'    {"policy":<32} {"n":>7}  {"mean%":>8}  {"med%":>7}  {"win%":>6}  {"Sharpe":>7}')
    rows = []
    for col, label in POLICIES:
        if col not in df.columns:
            continue
        n, mean, med, win, sh = stats(df[col])
        rows.append((label, col, n, mean, med, win, sh))
        # Each policy this ranking compares is a variant. `peak` is the look-ahead ceiling the
        # ranking leaves out, no policy anyone could run.
        if col != 'peak':
            run.variant(col, params={'label': label})
    # The mean of each row of this table, for the run's record; `rows` is reused below.
    mean_pct = {col: mean for _label, col, _n, mean, *_ in rows}
    # Sort by mean (excluding peak which is look-ahead)
    rows_sortable = [r for r in rows if r[1] != 'peak']
    rows_sortable.sort(key=lambda r: -r[3])
    for label, col, n, mean, med, win, sh in rows_sortable:
        lines.append(
            f'    {label:<32} {n:>7,}  {mean:>+7.2f}%  {med:>+6.2f}%  {win:>5.1f}%  {sh:>+7.4f}'
        )
    # Append peak last as ceiling reference
    for label, col, n, mean, med, win, sh in rows:
        if col == 'peak':
            lines.append(
                f'    {label:<32} {n:>7,}  {mean:>+7.2f}%  {med:>+6.2f}%  {win:>5.1f}%  {sh:>+7.4f}'
            )

    # Per-tier breakdown (where the alpha lives)
    lines.append('\n## Per-tier comparison\n')
    for tlbl in ['T1', 'T2', 'T3']:
        sub = df[df['tier'] == tlbl]
        if len(sub) == 0:
            continue
        lines.append(f'### {tlbl}  (n={len(sub):,})\n')
        rows = []
        for col, label in POLICIES:
            if col not in sub.columns:
                continue
            n, mean, med, win, sh = stats(sub[col])
            rows.append((label, col, n, mean, med, win, sh))
        rows_sortable = [r for r in rows if r[1] != 'peak']
        rows_sortable.sort(key=lambda r: -r[3])
        lines.append(f'    {"policy":<32} {"n":>7}  {"mean%":>8}  {"med%":>7}  {"win%":>6}  {"Sharpe":>7}')
        for label, col, n, mean, med, win, sh in rows_sortable[:12]:  # top 12
            lines.append(
                f'    {label:<32} {n:>7,}  {mean:>+7.2f}%  {med:>+6.2f}%  {win:>5.1f}%  {sh:>+7.4f}'
            )
        lines.append('')

    # Per-mode breakdown
    lines.append('## Per-mode comparison\n')
    for mode, sub in df.groupby('mode'):
        lines.append(f'### {mode}  (n={len(sub):,})\n')
        rows = []
        for col, label in POLICIES:
            if col not in sub.columns:
                continue
            n, mean, med, win, sh = stats(sub[col])
            rows.append((label, col, n, mean, med, win, sh))
        rows_sortable = [r for r in rows if r[1] != 'peak']
        rows_sortable.sort(key=lambda r: -r[3])
        lines.append(f'    {"policy":<32} {"n":>7}  {"mean%":>8}  {"med%":>7}  {"win%":>6}  {"Sharpe":>7}')
        for label, col, n, mean, med, win, sh in rows_sortable[:10]:
            lines.append(
                f'    {label:<32} {n:>7,}  {mean:>+7.2f}%  {med:>+6.2f}%  {win:>5.1f}%  {sh:>+7.4f}'
            )
        lines.append('')

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text('\n'.join(lines), encoding='utf-8')
    run.attach(out_path)
    print('\n'.join(lines))
    print(f'\n[search] report written to {out_path}')
    # The figures of the report's dataset line and its first table, recorded once the report is
    # out.
    run.metrics(
        {
            'n_fires': len(df),
            'n_days': n_days,
            'n_tickers': n_tickers,
            'n_days_skipped': len(missing),
            'mean_pct': mean_pct,
        }
    )


if __name__ == '__main__':
    main()
