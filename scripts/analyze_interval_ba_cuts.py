#!/usr/bin/env python
"""Empirical edge analysis on SPXW Interval B/A alerts, 5 cuts deep.

Reads the alert universe (option_type, ratio_pct, top_trade_is_sweep, hour-of-day of fired_at)
from the source named by --source, and the forward-return paths at T+5/15/30/60/EOD from the
outcomes CSV that enrich_interval_ba_outcomes.py wrote for that source:
  - days (default): the replay day files in R2, research/interval-ba/replay/<date>.parquet, one
    per session, which the nightly step writes each morning: one rule all year and no live-feed
    gaps. Only the days the CSV covers are checked and read, and a missing, stale or empty one
    is repaired first (_interval_ba_days.py); a day repaired after the CSV was priced is named
    in the report. --dry-run is a check: it lists what a repair would write and exits
    non-zero, or says the day files are present and current and stops, reading no alert. The
    database is never opened. CSV: docs/tmp/interval-ba-outcomes-days[-<ticker>]-*.csv.
  - export: the one-time snapshot in R2, research/interval-ba/replay-<end>.parquet (--export-end
    names one, else the newest; --export-end alone means this source). The database is never
    opened. CSV: docs/tmp/interval-ba-outcomes-export[-<ticker>]-*.csv.
  - table: interval_ba_alerts (DB), the live record, which has the live feed's gaps (a gap day
    loses alerts and so their confluence partners). CSV:
    docs/tmp/interval-ba-outcomes[-<ticker>]-*.csv.
The newest CSV of the right kind is taken unless --csv names one.

METHODOLOGY CHANGE (2026-11-26, the Interval B/A rebuild). The report opens with a banner naming
each change, because its numbers are not comparable with reports from before it: (a) t=0 is the
root's last print at or before `fired_at`; (b) the forward steps are `fired_at` + 5k min; (c) the
default source is the replay day files; (d) confluence looks backward only, and a partner at the
same instant counts; (e) half-day paths end at the early close.

Produces (in docs/tmp/):
  - interval-ba-analysis[-days|-export][-<ticker>]-{stamp}.md — markdown tables for each cut

Five cuts run sequentially against the alert × forward-return join:

  1. HIT RATE vs UNCONDITIONAL BASELINE
     Compute the fraction of CALL alerts where SPX is up at T+30/T+60/EOD,
     compared against the fraction of any random 5-min window on the same
     trading day that closes up by the same horizon. The "edge" is the
     hit-rate delta over baseline — anything ≥ +3pp is meaningful at
     this sample size.

  2. MAGNITUDE CONDITIONAL ON DIRECTION
     For CALL alerts that ended positive at EOD, median / mean / P90 of
     the positive moves. Similarly for negative PUT outcomes.

  3. HOUR-OF-DAY
     Bin by fired_at CT hour. Does an alert at 09:30 CT outperform one
     at 14:30 CT? (Decay pattern, if any.)

  4. RATIO PERCENTILE
     Bucket by ratio_pct: 70-75 / 75-85 / 85-95 / 95-100. Does extreme
     ratio buy edge or is 70% the saturation point?

  5. SWEEP vs NON-SWEEP TOP TRADE
     Single-actor signature filter — top_trade_is_sweep = True implies
     one buyer reached for size with a sweep. Compare hit rate + magnitude
     vs non-sweep alerts.

Every run is recorded in the research ledger (ml/src/research_ledger, study `interval-ba-cuts`), a
write-once run log in R2 that fails closed: the arguments, the days the run read, the five cuts as
the variants it compared, the figures of the report's header and the report it wrote. --dry-run
keeps no report, and a run that fails is recorded too. --help and a usage error record nothing.

Usage:
    ml/.venv/Scripts/python scripts/analyze_interval_ba_cuts.py \\
        [--source days|export|table] [--export-end 2026-11-25] [--ticker SPXW] [--csv PATH] \\
        [--dry-run]
"""

from __future__ import annotations

import argparse
import csv
import os
import pathlib
import re
import statistics as st
import sys
from collections import defaultdict
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import psycopg2

# The snapshot reader lives in the outcome script, which writes the files this one reads, and the
# day files, the --source flags and the CSV names in the module the three readers share. Run as a
# script, scripts/ is on sys.path.
import _interval_ba_days as days
import enrich_interval_ba_outcomes as eio

ROOT = pathlib.Path(__file__).resolve().parent.parent
ENV_FILE = ROOT / '.env.local'
OUT_DIR = ROOT / 'docs' / 'tmp'
_CT = ZoneInfo('America/Chicago')

# The run log (ml/src/research_ledger) records every run of this script. Appended, never put
# first, so a module of ml/src cannot shadow one of this folder's.
ML_SRC = ROOT / 'ml' / 'src'
if str(ML_SRC) not in sys.path:
    sys.path.append(str(ML_SRC))

from research_ledger import research_run  # noqa: E402
from research_ledger.ledger import Run  # noqa: E402

STUDY = 'interval-ba-cuts'  # the slug in research_ledger.registry.STUDIES


def load_env() -> None:
    if not ENV_FILE.exists():
        sys.exit(f'Missing env: {ENV_FILE}')
    with ENV_FILE.open() as f:
        for line in f:
            m = re.match(r'^([A-Z_][A-Z0-9_]*)=(.*)$', line.strip())
            if m:
                os.environ.setdefault(
                    m.group(1), m.group(2).strip('"').strip("'"),
                )


def median(xs: list[float]) -> float:
    return st.median(xs) if xs else float('nan')


def mean(xs: list[float]) -> float:
    return st.mean(xs) if xs else float('nan')


def quantile(xs: list[float], q: float) -> float:
    if not xs:
        return float('nan')
    s = sorted(xs)
    pos = (len(s) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(s) - 1)
    frac = pos - lo
    return s[lo] + (s[hi] - s[lo]) * frac


def fmt_pct(n: float, sign: bool = True) -> str:
    if n != n:  # NaN
        return '—'
    fmt = '+.3f' if sign else '.3f'
    return f'{n:{fmt}}%'


def fmt_int(n: float) -> str:
    if n != n:
        return '—'
    return f'{int(n)}'


def alert_meta(
    chain, opt_type, fired_at, ratio_pct, total_prem, is_sweep, is_floor,
) -> dict:
    """One alert's metadata, the same from either source."""
    ct_hour = fired_at.astimezone(_CT).hour if fired_at else None
    return {
        'chain': chain,
        'option_type': opt_type,
        'fired_at': fired_at,
        'ct_hour': ct_hour,
        'ratio_pct': float(ratio_pct) if ratio_pct is not None else None,
        'total_premium': float(total_prem) if total_prem is not None else 0.0,
        'is_sweep': bool(is_sweep) if is_sweep is not None else False,
        'is_floor': bool(is_floor) if is_floor is not None else False,
    }


def load_alert_meta(conn, ticker: str) -> dict[int | str, dict]:
    """Pull per-alert metadata that the CSV doesn't carry."""
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT id, option_chain, option_type, fired_at, ratio_pct,
                   total_premium, top_trade_is_sweep, top_trade_is_floor
            FROM interval_ba_alerts
            WHERE ticker = %s
            """,
            (ticker,),
        )
        out = {}
        for r in cur.fetchall():
            (alert_id, chain, opt_type, fired_at, ratio_pct, total_prem,
             is_sweep, is_floor) = r
            out[alert_id] = alert_meta(
                chain, opt_type, fired_at, ratio_pct, total_prem, is_sweep, is_floor,
            )
        return out


def export_alert_meta(rows: list[dict]) -> dict[int | str, dict]:
    """The same metadata from the export's alerts, keyed by their `<chain>@<bucket epoch>` id."""
    return {
        r['id']: alert_meta(
            r['option_chain'], r['option_type'], r['fired_at'], r['ratio_pct'],
            r['total_premium'], r['top_trade_is_sweep'], r['top_trade_is_floor'],
        )
        for r in rows
    }


def load_forward_paths(
    csv_path: pathlib.Path,
    key: Callable[[str], int | str] = int,
) -> dict[int | str, dict[int, float]]:
    """Return {alert_id: {t_minutes: pct_change}}.

    `key` reads the CSV's alert_id: the table's integer id (the default), or str for the
    export's `<chain>@<bucket epoch>`."""
    paths: dict[int | str, dict[int, float]] = defaultdict(dict)
    with csv_path.open() as f:
        r = csv.DictReader(f)
        for row in r:
            alert_id = key(row['alert_id'])
            t = int(row['t_minutes'])
            pct = float(row['pct_change'])
            paths[alert_id][t] = pct
    return paths


def export_bucket_times(paths: dict[int | str, dict[int, float]]) -> list[datetime]:
    """The bucket start of each export alert id, `<chain>@<epoch seconds>`, as an aware UTC
    datetime. The rows `load_forward_paths` keeps carry no date; the epoch in an id is when the
    alert's bucket began."""
    return [
        datetime.fromtimestamp(int(str(alert_id).rpartition('@')[2]), UTC)
        for alert_id in paths
    ]


def horizon_pct(path: dict[int, float], horizon_min: int) -> float | None:
    """Return pct_change at horizon_min if available, else None."""
    return path.get(horizon_min)


def eod_pct(path: dict[int, float]) -> float | None:
    """Last (largest t) pct_change in the path = end of day."""
    if not path:
        return None
    return path[max(path)]


# ──────────────────────────────────────────────────────────────────
# Cut 1: hit rate vs unconditional baseline
# ──────────────────────────────────────────────────────────────────


def cut_hit_rate_with_baseline(
    alerts: dict[int | str, dict],
    paths: dict[int | str, dict[int, float]],
    md: list[str],
) -> None:
    """Hit rate of CALL alerts (SPX up at horizon) vs unconditional baseline.

    Baseline = naive p(SPX up at horizon) computed across all FORWARD-PATH
    samples regardless of alert direction. Sampled from the same alert
    universe so it inherits the same day-of-week / hour-of-day mix.
    """
    md.append('## 1. Hit rate vs unconditional baseline\n')
    md.append(
        '_"hit" = SPX direction matches the option_type bet (CALL → up, '
        'PUT → down). "baseline" = unconditional p(SPX up) across the '
        'same set of forward-path snapshots — sampled from the alert '
        'universe so day-mix and hour-mix wash out. Edge = hit% − '
        'baseline%, anything > +3pp is meaningful at this n._\n',
    )
    md.append('| horizon | type | n | hit % | baseline % | edge (pp) |')
    md.append('|---|---|--:|--:|--:|--:|')

    for horizon_min, label in [(30, 'T+30min'), (60, 'T+60min'), (-1, 'EOD')]:
        # Build the universal baseline: p(SPX up at horizon) across ALL
        # alerts (call + put). Since the SPX path is the same regardless
        # of option_type, the baseline says nothing about edge — it's
        # the "what would random get".
        baseline_xs: list[float] = []
        for alert_id, path in paths.items():
            v = eod_pct(path) if horizon_min < 0 else horizon_pct(path, horizon_min)
            if v is not None:
                baseline_xs.append(v)
        if not baseline_xs:
            continue
        p_baseline_up = sum(1 for x in baseline_xs if x > 0) / len(baseline_xs) * 100

        for opt_type in ('C', 'P'):
            xs: list[float] = []
            for alert_id, a in alerts.items():
                if a['option_type'] != opt_type:
                    continue
                path = paths.get(alert_id)
                if not path:
                    continue
                v = (
                    eod_pct(path)
                    if horizon_min < 0 else horizon_pct(path, horizon_min)
                )
                if v is None:
                    continue
                xs.append(v)
            if not xs:
                continue
            if opt_type == 'C':
                hit = sum(1 for x in xs if x > 0) / len(xs) * 100
                baseline = p_baseline_up
            else:
                hit = sum(1 for x in xs if x < 0) / len(xs) * 100
                baseline = 100 - p_baseline_up
            edge = hit - baseline
            md.append(
                f'| {label} | {opt_type} | {len(xs)} | '
                f'{hit:.1f}% | {baseline:.1f}% | '
                f'{edge:+.1f} |',
            )
    md.append('')


# ──────────────────────────────────────────────────────────────────
# Cut 2: magnitude conditional on direction
# ──────────────────────────────────────────────────────────────────


def cut_magnitude_conditional(
    alerts: dict[int | str, dict],
    paths: dict[int | str, dict[int, float]],
    md: list[str],
) -> None:
    md.append('## 2. Magnitude conditional on direction\n')
    md.append(
        '_When the bet works (CALL → SPX up at EOD, PUT → SPX down at '
        'EOD), how big is the move? Median / mean / P90 / max in the '
        '"right" tail._\n',
    )
    md.append('| type | dir | n_right | median | mean | P75 | P90 | P95 | max |')
    md.append('|---|---|--:|--:|--:|--:|--:|--:|--:|')

    for opt_type, direction in (('C', 'up'), ('P', 'down')):
        right_xs: list[float] = []
        wrong_xs: list[float] = []
        for alert_id, a in alerts.items():
            if a['option_type'] != opt_type:
                continue
            path = paths.get(alert_id)
            if not path:
                continue
            v = eod_pct(path)
            if v is None:
                continue
            is_right = (v > 0) if opt_type == 'C' else (v < 0)
            if is_right:
                right_xs.append(v)
            else:
                wrong_xs.append(v)

        if right_xs:
            xs = right_xs if opt_type == 'C' else [-x for x in right_xs]
            md.append(
                f'| {opt_type} | RIGHT ({direction}) | {len(right_xs)} | '
                f'{fmt_pct(median(xs))} | {fmt_pct(mean(xs))} | '
                f'{fmt_pct(quantile(xs, 0.75))} | '
                f'{fmt_pct(quantile(xs, 0.90))} | '
                f'{fmt_pct(quantile(xs, 0.95))} | '
                f'{fmt_pct(max(xs))} |',
            )
        if wrong_xs:
            xs_w = wrong_xs if opt_type == 'C' else [-x for x in wrong_xs]
            md.append(
                f'| {opt_type} | WRONG | {len(wrong_xs)} | '
                f'{fmt_pct(median(xs_w))} | {fmt_pct(mean(xs_w))} | '
                f'{fmt_pct(quantile(xs_w, 0.75))} | '
                f'{fmt_pct(quantile(xs_w, 0.90))} | '
                f'{fmt_pct(quantile(xs_w, 0.95))} | '
                f'{fmt_pct(max(xs_w))} |',
            )
    md.append('')


# ──────────────────────────────────────────────────────────────────
# Cut 3: hour-of-day
# ──────────────────────────────────────────────────────────────────


def cut_hour_of_day(
    alerts: dict[int | str, dict],
    paths: dict[int | str, dict[int, float]],
    md: list[str],
) -> None:
    md.append('## 3. Hour-of-day (CT fired_at)\n')
    md.append(
        '_Trading session is 08:30–15:00 CT. Bin alerts by the CT hour '
        'of fire. Median + hit % at EOD. Wide hour ranges combine to '
        'span the whole session; the first row of each option_type is '
        'the all-day baseline._\n',
    )
    md.append('| type | CT hour | n | median EOD | mean EOD | hit % |')
    md.append('|---|---|--:|--:|--:|--:|')

    for opt_type in ('C', 'P'):
        # All-day baseline
        all_xs: list[float] = []
        for alert_id, a in alerts.items():
            if a['option_type'] != opt_type:
                continue
            path = paths.get(alert_id)
            if not path:
                continue
            v = eod_pct(path)
            if v is None:
                continue
            all_xs.append(v)
        if all_xs:
            hit_pct = (
                sum(1 for x in all_xs if x > 0) / len(all_xs) * 100
                if opt_type == 'C'
                else sum(1 for x in all_xs if x < 0) / len(all_xs) * 100
            )
            md.append(
                f'| {opt_type} | ALL | {len(all_xs)} | '
                f'{fmt_pct(median(all_xs))} | {fmt_pct(mean(all_xs))} | '
                f'{hit_pct:.1f}% |',
            )
        # Per-hour
        by_hour: dict[int, list[float]] = defaultdict(list)
        for alert_id, a in alerts.items():
            if a['option_type'] != opt_type:
                continue
            path = paths.get(alert_id)
            if not path:
                continue
            v = eod_pct(path)
            if v is None or a['ct_hour'] is None:
                continue
            by_hour[a['ct_hour']].append(v)
        for hour in sorted(by_hour):
            xs = by_hour[hour]
            if len(xs) < 20:
                continue  # require ≥20 samples for the cell to be meaningful
            hit_pct = (
                sum(1 for x in xs if x > 0) / len(xs) * 100
                if opt_type == 'C'
                else sum(1 for x in xs if x < 0) / len(xs) * 100
            )
            md.append(
                f'| {opt_type} | {hour:02d}:00 CT | {len(xs)} | '
                f'{fmt_pct(median(xs))} | {fmt_pct(mean(xs))} | '
                f'{hit_pct:.1f}% |',
            )
    md.append('')


# ──────────────────────────────────────────────────────────────────
# Cut 4: ratio percentile
# ──────────────────────────────────────────────────────────────────


def cut_ratio_percentile(
    alerts: dict[int | str, dict],
    paths: dict[int | str, dict[int, float]],
    md: list[str],
) -> None:
    md.append('## 4. Ratio percentile (does higher ratio = bigger edge?)\n')
    md.append(
        '_Buckets the alert universe by ratio_pct. Does 95%+ ASK ratio '
        'outperform 70-75%, or is 70% already past the saturation '
        'point?_\n',
    )
    md.append('| type | ratio | n | median EOD | mean EOD | P90 | hit % |')
    md.append('|---|---|--:|--:|--:|--:|--:|')

    bands = [
        (70, 75, '70-75%'),
        (75, 85, '75-85%'),
        (85, 95, '85-95%'),
        (95, 100.01, '95-100%'),
    ]
    for opt_type in ('C', 'P'):
        for lo, hi, label in bands:
            xs: list[float] = []
            for alert_id, a in alerts.items():
                if a['option_type'] != opt_type:
                    continue
                if a['ratio_pct'] is None:
                    continue
                if not (lo <= a['ratio_pct'] < hi):
                    continue
                path = paths.get(alert_id)
                if not path:
                    continue
                v = eod_pct(path)
                if v is None:
                    continue
                xs.append(v)
            if len(xs) < 20:
                continue
            hit_pct = (
                sum(1 for x in xs if x > 0) / len(xs) * 100
                if opt_type == 'C'
                else sum(1 for x in xs if x < 0) / len(xs) * 100
            )
            md.append(
                f'| {opt_type} | {label} | {len(xs)} | '
                f'{fmt_pct(median(xs))} | {fmt_pct(mean(xs))} | '
                f'{fmt_pct(quantile(xs, 0.90))} | '
                f'{hit_pct:.1f}% |',
            )
    md.append('')


# ──────────────────────────────────────────────────────────────────
# Cut 5: sweep vs non-sweep
# ──────────────────────────────────────────────────────────────────


def cut_sweep_vs_nonsweep(
    alerts: dict[int | str, dict],
    paths: dict[int | str, dict[int, float]],
    md: list[str],
) -> None:
    md.append('## 5. Sweep vs non-sweep top trade\n')
    md.append(
        '_Splits by `top_trade_is_sweep`. A sweep means the dominant '
        'ASK print was a single-actor multi-exchange aggressive lift — '
        'stronger informed-flow signature than a routine block._\n',
    )
    md.append('| type | top trade | n | median EOD | mean EOD | P90 | hit % |')
    md.append('|---|---|--:|--:|--:|--:|--:|')

    for opt_type in ('C', 'P'):
        for sweep_label, want_sweep in [('sweep', True), ('non-sweep', False)]:
            xs: list[float] = []
            for alert_id, a in alerts.items():
                if a['option_type'] != opt_type:
                    continue
                if a['is_sweep'] != want_sweep:
                    continue
                path = paths.get(alert_id)
                if not path:
                    continue
                v = eod_pct(path)
                if v is None:
                    continue
                xs.append(v)
            if len(xs) < 20:
                continue
            hit_pct = (
                sum(1 for x in xs if x > 0) / len(xs) * 100
                if opt_type == 'C'
                else sum(1 for x in xs if x < 0) / len(xs) * 100
            )
            md.append(
                f'| {opt_type} | {sweep_label} | {len(xs)} | '
                f'{fmt_pct(median(xs))} | {fmt_pct(mean(xs))} | '
                f'{fmt_pct(quantile(xs, 0.90))} | '
                f'{hit_pct:.1f}% |',
            )
    md.append('')


# The five cuts, in the order the report runs them. The run records each as a variant it compared,
# named by its function without the `cut_` prefix.
CUTS = (
    cut_hit_rate_with_baseline,
    cut_magnitude_conditional,
    cut_hour_of_day,
    cut_ratio_percentile,
    cut_sweep_vs_nonsweep,
)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    days.add_source_arguments(parser)
    parser.add_argument(
        '--ticker',
        type=str,
        default='SPXW',
        help='Alert ticker to analyze (SPXW, SPY, QQQ). Default: SPXW.',
    )
    parser.add_argument(
        '--csv',
        type=str,
        default=None,
        help='Path to outcomes CSV. Default: newest under docs/tmp/ for the source.',
    )
    args = parser.parse_args(argv)
    days.check_source_arguments(parser, args)
    # The run opens after the arguments parse, so --help and a usage error write nothing, and
    # before load_env, so a missing env file ends the run in error and the secrets load_env reads
    # are in the environment when the ledger scans what the run keeps. The params are the
    # arguments, `source` as check_source_arguments settled it. No window is declared: neither
    # the alerts nor the outcomes CSV is read under a date bound this script enforces.
    with research_run(
        STUDY, params=vars(args), declared_window=(None, None), seed=None
    ) as run:
        return analyse(args, run)


def analyse(args: argparse.Namespace, run: Run) -> int:
    """What `main` does inside the open run: load the paths and the alerts, run the five cuts, and
    write the report (nothing with --dry-run)."""
    ticker = args.ticker.upper()
    source = args.source
    load_env()

    # SPXW writes to the legacy no-ticker filename; SPY/QQQ stamp the slug into both the
    # outcomes CSV and the analysis MD so the two tickers' outputs don't collide. The day files'
    # and the snapshot's files carry `-days` or `-export` ahead of the slug (days.outcomes_prefix).
    slug = '' if ticker == 'SPXW' else f'-{ticker.lower()}'
    kind = days.kind_of(source)
    if args.csv:
        csv_path = pathlib.Path(args.csv)
    else:
        found = days.newest_outcomes_csv(OUT_DIR, ticker, source)
        if found is None:
            sys.exit(
                f'No {source + " " if source != days.TABLE else ""}outcomes CSV found under '
                f'docs/tmp/ for ticker={ticker}',
            )
        csv_path = found
    if not csv_path.exists():
        sys.exit(f'CSV missing: {csv_path}')

    print(f'Loading paths from {csv_path.name}…')
    # The CSV's alert_id is the table's integer id, or `<chain>@<epoch>` (day files, snapshot).
    paths = load_forward_paths(csv_path, key=days.alert_id_reader(source, csv_path.name))
    print(f'  {len(paths)} alerts with forward path')

    source_note = ''
    if source == days.DAYS:
        # Only the days the CSV covers: the check, the repair and the read stop there.
        first, last = days.csv_days(csv_path)
        # load_forward_paths keeps no date: the CSV's own days are the first and last session
        # date of its fired_at column.
        run.observe_dates([first, last])
        con = eio.open_connection()
        try:
            files = days.ensure_day_files(con, first, last, dry_run=args.dry_run)
            if args.dry_run:  # a check, not a run: the day files are present and current
                return 0
            print(f'Reading {ticker} alerts from the day files…')
            alerts = export_alert_meta(days.read_day_alerts(con, files, ticker))
        finally:
            con.close()
        print(f'  {len(alerts)} alerts total')
        source_note = f' Alerts from {files.describe()}.'
        # The CSV was priced from the day files as they were: name the days rewritten since.
        priced = days.priced_at(csv_path)
        if priced is None:
            print(f'  NOTE: {days.NO_STAMP_NOTE.format(csv=csv_path.name)}')
        if note := files.analysis_note(priced):
            print(f'  NOTE: {note}')
            source_note += f' {note}'
    elif source == days.EXPORT:
        # load_forward_paths keeps no date; an export id is `<chain>@<epoch of the alert's
        # bucket>`, so the CSV's days are the days of those epochs.
        run.observe_dates(export_bucket_times(paths))
        con = eio.open_connection()
        try:
            end = eio.resolve_export_end(con, args.export_end)
            print(f'Reading {ticker} alerts from the export…')
            alerts = export_alert_meta(eio.read_export_alerts(con, end, ticker))
        finally:
            con.close()
        print(f'  {len(alerts)} alerts total')
        source_note = f' Alerts from the replay export `{eio.export_key(end)}`.'
    else:
        # A table id is a plain integer, which carries no date, and load_forward_paths keeps none
        # from the row: this load is undated.
        run.observe_all_history()
        conn = psycopg2.connect(os.environ['DATABASE_URL'])
        try:
            print(f'Loading {ticker} alert metadata from DB…')
            alerts = load_alert_meta(conn, ticker)
            print(f'  {len(alerts)} alerts total')
        finally:
            conn.close()
    # The alerts as the source returned them, before any join. Each carries its fired_at as an
    # aware instant (UTC from the day files and the snapshot, TIMESTAMPTZ from the table), which
    # the run reads as its New York date. A --dry-run of the day files has returned by now: it
    # read no alert.
    run.observe_dates([a['fired_at'] for a in alerts.values()])

    # A CSV of the other source (or another run) shares no alert_id with these alerts: the
    # tables would be empty with exit 0.
    joined = sum(1 for alert_id in alerts if alert_id in paths)
    eio.require_joined(joined, len(alerts), len(paths), csv_path.name, args.source)
    print(f'  {joined} of {len(alerts)} alerts joined a path')

    md: list[str] = []
    stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
    md.append(f'# {ticker} Interval B/A — empirical edge analysis ({stamp})\n')
    md.append(days.METHOD_BANNER + '\n')
    md.append(
        f'_Joined {len(alerts)} {ticker} alerts against {len(paths)} '
        f'forward-return paths from `{csv_path.name}` '
        f'({joined} of {len(alerts)} alerts joined a path).{source_note}_\n',
    )

    for cut in CUTS:
        cut(alerts, paths, md)
        run.variant(cut.__name__.removeprefix('cut_'))

    output = '\n'.join(md)
    if not args.dry_run:
        out_path = OUT_DIR / f'interval-ba-analysis{kind}{slug}-{stamp}.md'
        out_path.write_text(output, encoding='utf-8')
        run.attach(out_path)
        print(f'\nwrote {out_path}')
    print('\n' + output)
    # The figures the report's header prints, recorded once the report is out: a --dry-run
    # printed it and kept no file.
    run.metrics({'n_alerts': len(alerts), 'n_paths': len(paths), 'n_joined': joined})
    return 0


if __name__ == '__main__':
    sys.exit(main())
