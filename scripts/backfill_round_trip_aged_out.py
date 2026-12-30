"""Backfill the round-trip values of Lottery Finder fires the cron never evaluated.

api/cron/evaluate-round-trip.ts reaches back 24 h, so a fire it defers past that
keeps a NULL `round_trip_net_pct` and a `round_trip_score_deduct` of 0. This
one-off computes both as the cron would have, from trades saved outside Neon,
and writes them to the rows that are still NULL.

Spec: docs/superpowers/specs/2026-12-30-round-trip-aged-out-backfill.md

Sources:
  --source export    one day's saved ws_option_trades export (.jsonl.gz)
  --source fulltape  the day's UW Full Tape Parquet in R2

Modes:
  neither flag  dry run: what would be written to the day's unevaluated fires
  --validate    recompute the fires the cron did evaluate and compare (V1 for
                export, V2 for fulltape). With fulltape and --export-path it is
                the V3 run instead: the tape against the cron, then against the
                export fire by fire, neither gated
  --apply       the same check, then write. It refuses when the check misses its
                bar, a target fire is not covered, or a backup file exists

Exit codes: 0 done (a missed bar under --validate is reported, not an error),
1 refused or failed with the reason on stderr, 2 bad arguments.

Usage, from the repo root (a worktree has no ml/.venv: use the main checkout's):

    ml/.venv/Scripts/python scripts/backfill_round_trip_aged_out.py \\
        --date 2026-10-28 --source export --export-path <tape.jsonl.gz> --validate
"""

from __future__ import annotations

import argparse
import csv
import gzip
import importlib.util
import json
import os
import subprocess
import sys
import zlib
from array import array
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import numpy as np
import pandas as pd
import psycopg2

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
# Appended, not inserted: ml/src must not shadow a module of scripts/.
for _folder in (SCRIPTS_DIR, REPO_ROOT / 'ml' / 'src'):
    if str(_folder) not in sys.path:
        sys.path.append(str(_folder))

import anchor_backfill_extract as anchor  # noqa: E402
from backfill_round_trip_score import DTE_MAX, compute_deduct  # noqa: E402


def _load_derive_side():
    """`_derive_side` of scripts/reload-ws-option-trades-from-fulltape.py: the side
    of a tape print from its brace-text tags, by uw-stream's rule. The file's
    hyphens rule out a plain import, so it is loaded by path."""
    path = SCRIPTS_DIR / 'reload-ws-option-trades-from-fulltape.py'
    spec = importlib.util.spec_from_file_location('reload_ws_from_fulltape', path)
    assert spec is not None and spec.loader is not None  # a .py path has a loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module._derive_side


_derive_side = _load_derive_side()

CT = ZoneInfo('America/Chicago')
ET = ZoneInfo('America/New_York')
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)

# The cron's window (WINDOW_MIN): (trigger, trigger + 60 min].
WINDOW_MS = 60 * 60_000

# V1, the export route: deducts equal, and nets within 0.01, each on >= 99%.
V1_MIN_PCT = 99
NET_TOLERANCE = Decimal('0.01')
# V2, the tape route, is judged on the 08:00 CT hour alone: (a) deducts equal on
# >= 95% of its valued fires, and (b) >= 90% of the fires the cron docked there
# get the same deduct. `run` refuses a fulltape --apply with a target in any other
# hour: that guard is what makes every target sit in the judged hour.
V2_HOUR_CT = 8
V2_MIN_DEDUCT_PCT = 95
V2_MIN_DOCKED_PCT = 90

BATCH_ROWS = 500
TAPE_THREADS = 2
FETCH_ROWS = 100_000
HAND_CHECK_ROWS = 3
OUT_NAME = 'round-trip-backfill-2026-12-30'
R2_NAMES = (
    'R2_ENDPOINT_URL',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_FULLTAPE',
)

SKIP_NO_TRIGGER = 'trigger print not in source'
SKIP_OUTSIDE = 'window runs past the source'
SKIP_NO_ENTRY = 'no trades after a later entry'

# Column order is Fire's field order.
SELECT_SQL = """
    SELECT id, option_chain_id, trigger_time_ct, entry_time_ct, dte,
           round_trip_net_pct, round_trip_score_deduct, combined_score
      FROM lottery_finder_fires
     WHERE date = %s
     ORDER BY id
"""

# The cron's writeChunk: the IS NULL guard never overwrites a written value.
UPDATE_SQL = """
    UPDATE lottery_finder_fires AS l
       SET round_trip_net_pct      = u.net_pct,
           round_trip_score_deduct = u.deduct
      FROM unnest(%s::int[], %s::numeric[], %s::smallint[])
             AS u(id, net_pct, deduct)
     WHERE l.id = u.id
       AND l.round_trip_net_pct IS NULL
 RETURNING l.id, l.round_trip_net_pct, l.round_trip_score_deduct, l.combined_score
"""

BEFORE_COLUMNS = (
    'id',
    'date',
    'trigger_time_ct',
    'option_chain_id',
    'round_trip_net_pct',
    'round_trip_score_deduct',
    'combined_score',
)
AFTER_COLUMNS = ('id', *BEFORE_COLUMNS[4:])

# Executed times are cut to the millisecond, as the live table holds them, and
# compared as epoch integers, so no session time zone takes part.
TAPE_RANGE_SQL = """
    SELECT min(epoch_us(executed_at) // 1000), max(epoch_us(executed_at) // 1000)
      FROM read_parquet(?)
"""
# Every print any fire needs, once: its trigger print and its window. `price > 0
# AND size > 0` is what ingest keeps. Canceled prints stay: the live table keeps
# them as they first arrived, so the cron counted them.
TAPE_PRINTS_SQL = f"""
    WITH prints AS (
      SELECT option_chain_id AS chain, epoch_us(executed_at) // 1000 AS ms,
             size, tags
        FROM read_parquet(?)
       WHERE price > 0 AND size > 0
    )
    SELECT p.chain, p.ms, p.size, p.tags
      FROM prints p
      SEMI JOIN windows w
        ON w.chain = p.chain
       AND p.ms >= w.trigger_ms
       AND p.ms <= w.trigger_ms + {WINDOW_MS}
"""


class Refusal(Exception):
    """Why the run stops. Its message is what the caller sees."""


def epoch_ms(moment: datetime) -> int:
    """Whole milliseconds since the epoch, the rest cut off."""
    return (moment - EPOCH) // timedelta(milliseconds=1)


# ── fires and prints ────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Fire:
    """One lottery_finder_fires row, in SELECT_SQL's column order."""

    id: int
    chain: str
    trigger: datetime
    entry: datetime
    dte: int
    stored_net: Decimal | None
    stored_deduct: int
    combined_score: int | None

    @property
    def is_target(self) -> bool:
        return self.stored_net is None


_ASK, _BID, _OTHER = 0, 1, 2
_SIDE_CODES = {'ask': _ASK, 'bid': _BID}


class ChainPrints:
    """One chain's prints in time order, with running ask, bid and total sizes."""

    def __init__(self, ms: np.ndarray, size: np.ndarray, side: np.ndarray) -> None:
        order = np.argsort(ms, kind='stable')
        self._ms = ms[order]
        size, side = size[order], side[order]
        self._running = [
            np.concatenate(([0], np.cumsum(part)))
            for part in (
                np.where(side == _ASK, size, 0),
                np.where(side == _BID, size, 0),
                size,  # the total takes every side, mid and no_side included
            )
        ]

    def has_print_at(self, ms: int) -> bool:
        index = np.searchsorted(self._ms, ms)
        return bool(index < len(self._ms) and self._ms[index] == ms)

    def sizes(self, after_ms: int, through_ms: int) -> tuple[int, int, int]:
        """(ask, bid, total) of the prints in (after_ms, through_ms]."""
        low, high = np.searchsorted(self._ms, [after_ms, through_ms], side='right')
        ask, bid, total = (int(part[high] - part[low]) for part in self._running)
        return ask, bid, total


@dataclass(frozen=True)
class Source:
    """A source's own first and last print, and the prints of the chains asked for."""

    first_ms: int
    last_ms: int
    chains: dict[str, ChainPrints]


class _Collector:
    """Prints gathered per chain in compact buffers: a day is millions of rows."""

    def __init__(self) -> None:
        self._chains: dict[str, tuple[array, array, array]] = {}

    def add(self, chain: str, ms: int, size: int, side: str) -> None:
        buffers = self._chains.get(chain)
        if buffers is None:
            buffers = self._chains[chain] = (array('q'), array('q'), array('b'))
        buffers[0].append(ms)
        buffers[1].append(size)
        buffers[2].append(_SIDE_CODES.get(side, _OTHER))

    def chains(self) -> dict[str, ChainPrints]:
        return {
            chain: ChainPrints(
                np.frombuffer(ms, dtype=np.int64),
                np.frombuffer(size, dtype=np.int64),
                np.frombuffer(side, dtype=np.int8),
            )
            for chain, (ms, size, side) in self._chains.items()
        }


# ── the two sources ─────────────────────────────────────────────────────────


def load_export(path: Path, chains: set[str]) -> Source:
    """The saved export, one 14-slot array a line (scripts/_cumvol_engine.py,
    `load_ws_jsonl_day`, documents it). Streamed; only `chains` are kept. It was
    cut from the cron's own table, so it takes no further filter."""
    if not path.is_file():
        raise Refusal(f'source file not found: {path}')
    collector = _Collector()
    first = last = None
    number = 0
    try:
        with gzip.open(path, 'rt', encoding='utf-8') as lines:
            for line in lines:
                number += 1
                row = json.loads(line)
                # An object unpacks too; an array of another length fails below.
                if not isinstance(row, list):
                    raise ValueError('not an export line')
                _, chain, _, _, _, ms, _, size, _, side, _, _, _, _ = row
                if first is None or ms < first:
                    first = ms
                if last is None or ms > last:
                    last = ms
                if chain in chains:
                    collector.add(chain, ms, size, side)
    except (OSError, EOFError, zlib.error, ValueError, TypeError) as exc:
        kind = type(exc).__name__
        raise Refusal(f'cannot read {path.name}, line {number}: {kind}') from None
    if first is None:
        raise Refusal(f'{path.name} holds no prints')
    assert last is not None  # set together with first
    return Source(first, last, collector.chains())


def _without_r2_values(text: str) -> str:
    """`text` with any R2 credential or endpoint replaced by its variable's name."""
    for name in R2_NAMES:
        value = os.environ.get(name, '').strip()
        # An error can quote the endpoint without its scheme, as DuckDB gets it.
        for form in (value, value.removeprefix('https://')):
            if form:
                text = text.replace(form, f'<{name}>')
    return text


def load_tape(day: date, fires: list[Fire]) -> Source:
    """The day's Full Tape in R2: its first and last print, and each fire's trigger
    print and window. DuckDB filters; the day is never loaded whole."""
    windows = pd.DataFrame(
        {
            'chain': [f.chain for f in fires],
            'trigger_ms': [epoch_ms(f.trigger) for f in fires],
        }
    ).astype({'chain': 'str', 'trigger_ms': 'int64'})
    collector = _Collector()
    con = None
    try:
        url = anchor.tape_url(day.isoformat())
        con = anchor.fulltape_connection(threads=TAPE_THREADS)
        first, last = con.execute(TAPE_RANGE_SQL, [url]).fetchone()
        con.register('windows', windows)
        cursor = con.execute(TAPE_PRINTS_SQL, [url])
        while rows := cursor.fetchmany(FETCH_ROWS):
            for chain, ms, size, tags in rows:
                collector.add(chain, ms, size, _derive_side(tags))
    except (duckdb.Error, RuntimeError, OSError) as exc:
        detail = _without_r2_values(str(exc))
        raise Refusal(f'R2 read failed: {type(exc).__name__}: {detail}') from None
    finally:
        if con is not None:
            con.close()
    if first is None:
        raise Refusal(f'the tape for {day} holds no prints')
    return Source(first, last, collector.chains())


def session_window(day: date) -> tuple[datetime, datetime]:
    """The Full Tape's daily boundary, [day - 1 20:00 ET, day 20:00 ET): the start
    is inclusive, the end exclusive. A copy of `session_window` in
    nightly/src/tape_convert.py: nightly is a separate service, not imported."""
    boundary = time(20)
    start = datetime.combine(day - timedelta(days=1), boundary, tzinfo=ET)
    return start, datetime.combine(day, boundary, tzinfo=ET)


def load_source(
    kind: str, export_path: Path | None, day: date, fires: list[Fire]
) -> Source:
    """The source, refused unless its own first and last print are both inside
    `day`'s session: a neighboring day's file would make every window look empty."""
    if kind == 'export':
        assert export_path is not None  # parse_args requires it for this source
        source = load_export(export_path, {f.chain for f in fires})
    else:
        source = load_tape(day, fires)
    start, end = session_window(day)
    for edge, ms in (('first', source.first_ms), ('last', source.last_ms)):
        if not epoch_ms(start) <= ms < epoch_ms(end):
            at = (EPOCH + timedelta(milliseconds=ms)).astimezone(ET)
            raise Refusal(
                f"the source's {edge} print, {at:%Y-%m-%d %H:%M:%S} ET, is outside "
                f'the session of {day} ({start:%m-%d %H:%M} to {end:%m-%d %H:%M} ET): '
                'wrong file'
            )
    first, last = (
        (EPOCH + timedelta(milliseconds=ms)).astimezone(CT)
        for ms in (source.first_ms, source.last_ms)
    )
    # With dates: a tape starts the evening before.
    print(
        f'{kind} source: {first:%m-%d %H:%M:%S} to {last:%m-%d %H:%M:%S} CT', flush=True
    )
    return source


# ── one fire ────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Outcome:
    """What the source says about one fire; `skip` says why it says nothing."""

    skip: str | None = None
    ask: int = 0
    bid: int = 0
    total: int = 0
    net: float = 0.0
    deduct: int = 0


def evaluate(fire: Fire, source: Source) -> Outcome:
    """The cron's computation for one fire (aggregateChunk and the handler loop)."""
    # The cron reads trigger_time_ct through a JS Date: milliseconds.
    trigger = epoch_ms(fire.trigger)
    prints = source.chains.get(fire.chain)
    # The trigger is a real print's time, so the source must hold that print.
    if prints is None or not prints.has_print_at(trigger):
        return Outcome(skip=SKIP_NO_TRIGGER)
    # The window must end inside the source. It starts inside: the trigger is there.
    if trigger + WINDOW_MS > source.last_ms:
        return Outcome(skip=SKIP_OUTSIDE)
    ask, bid, total = prints.sizes(trigger, trigger + WINDOW_MS)
    # A later entry is a print inside the window, so an empty one means a gap.
    if total == 0 and epoch_ms(fire.entry) > trigger:
        return Outcome(skip=SKIP_NO_ENTRY)
    net = (ask - bid) / total if total else 0.0
    # No trades gives net 0, which no bracket docks. Above 7 DTE nothing is docked.
    deduct = compute_deduct(net) if fire.dte <= DTE_MAX else 0
    return Outcome(ask=ask, bid=bid, total=total, net=net, deduct=deduct)


# ── comparing ───────────────────────────────────────────────────────────────

# A comparison row: (fire, reference net, reference deduct, recomputed Outcome).


@dataclass(frozen=True)
class Agreement:
    fires: int
    deducts: int  # deducts equal
    nets: int  # nets within NET_TOLERANCE
    docked: int  # the reference docked
    docked_same: int  # and the recomputation gave the same deduct


def agreement(rows: list[tuple]) -> Agreement:
    docked = [r for r in rows if r[2] != 0]
    return Agreement(
        fires=len(rows),
        deducts=sum(got.deduct == ref for _, _, ref, got in rows),
        nets=sum(
            abs(Decimal(repr(got.net)) - net) <= NET_TOLERANCE
            for _, net, _, got in rows
        ),
        docked=len(docked),
        docked_same=sum(got.deduct == ref for _, _, ref, got in docked),
    )


def _at_least(part: int, whole: int, percent: int) -> bool:
    """part / whole >= percent, in integers. Nothing to count never passes."""
    return whole > 0 and part * 100 >= percent * whole


def _share(part: int, whole: int) -> str:
    return f'{part}/{whole} ({part / whole:.2%})' if whole else '0/0'


def _agreement_line(label: str, result: Agreement) -> str:
    return (
        f'  {label:<9} fires {result.fires}'
        f' | deduct equal {_share(result.deducts, result.fires)}'
        f' | net within {NET_TOLERANCE} {_share(result.nets, result.fires)}'
        f' | docked reproduced {_share(result.docked_same, result.docked)}'
    )


def _hour_ct(fire: Fire) -> int:
    return fire.trigger.astimezone(CT).hour


def print_comparison(rows: list[tuple], reference: str) -> None:
    """Agreement overall and per CT hour, then the confusion table of the deducts."""
    print(_agreement_line('all', agreement(rows)))
    hours = defaultdict(list)
    for row in rows:
        hours[_hour_ct(row[0])].append(row)
    for hour in sorted(hours):
        print(_agreement_line(f'{hour:02d}:00 CT', agreement(hours[hour])))
    print(f'  deducts, {reference} -> recomputed:')
    confusion = Counter((ref, got.deduct) for _, _, ref, got in rows)
    for (ref, got), count in sorted(confusion.items()):
        print(f'    {reference} {ref} -> {got}: {count}')


def _print_skips(fires: list[Fire], outcomes: dict[int, Outcome]) -> None:
    reasons = Counter(outcomes[f.id].skip for f in fires if outcomes[f.id].skip)
    for reason, count in sorted(reasons.items()):
        print(f'    {reason}: {count}')


def print_against_cron(
    title: str, fires: list[Fire], outcomes: dict[int, Outcome]
) -> list[tuple]:
    """Compare the day's valued fires with what the cron stored, under `title`.
    Returns the compared rows."""
    valued = [f for f in fires if not f.is_target]
    rows = [
        (f, f.stored_net, f.stored_deduct, outcomes[f.id])
        for f in valued
        if outcomes[f.id].skip is None
    ]
    print(title)
    skipped = len(valued) - len(rows)
    print(f'  valued fires {len(valued)}, covered {len(rows)}, skipped {skipped}')
    _print_skips(valued, outcomes)
    print_comparison(rows, 'cron')
    return rows


def report_check(kind: str, fires: list[Fire], outcomes: dict[int, Outcome]) -> bool:
    """V1 (export) or V2 (fulltape): the comparison with the cron, and its bar.
    True when it passes."""
    name = 'V1' if kind == 'export' else 'V2'
    title = f"{name}: the {kind} route against the cron's stored values"
    rows = print_against_cron(title, fires, outcomes)
    if kind == 'export':
        result = agreement(rows)
        passed = _at_least(result.deducts, result.fires, V1_MIN_PCT) and _at_least(
            result.nets, result.fires, V1_MIN_PCT
        )
        bar = (
            f'each >= {V1_MIN_PCT}%: deducts {_share(result.deducts, result.fires)}, '
            f'nets {_share(result.nets, result.fires)}'
        )
    else:
        print(
            "  tape total size against the cron's: not available, the cron stored "
            'no sizes (the export comparison reports it against the export)'
        )
        judged = [r for r in rows if _hour_ct(r[0]) == V2_HOUR_CT]
        in_hour = sum(not f.is_target and _hour_ct(f) == V2_HOUR_CT for f in fires)
        print(
            f'  {V2_HOUR_CT:02d}:00 CT hour: valued fires {in_hour}, '
            f'covered {len(judged)}, skipped {in_hour - len(judged)}'
        )
        result = agreement(judged)
        passed = _at_least(
            result.deducts, result.fires, V2_MIN_DEDUCT_PCT
        ) and _at_least(result.docked_same, result.docked, V2_MIN_DOCKED_PCT)
        bar = (
            f'{V2_HOUR_CT:02d}:00 CT hour, >= {V2_MIN_DEDUCT_PCT}% and '
            f'>= {V2_MIN_DOCKED_PCT}%: '
            f'deducts {_share(result.deducts, result.fires)}, '
            f'docked reproduced {_share(result.docked_same, result.docked)}'
        )
    print(f'  bar, {bar} -> {"PASS" if passed else "FAIL"}')
    return passed


def report_v3(
    export_path: Path, day: date, fires: list[Fire], tape: dict[int, Outcome]
) -> None:
    """The V3 run: the tape route against the cron's stored values, then against
    the export route on every fire both cover, targets included. Both are reported;
    neither is gated."""
    source = load_source('export', export_path, day, fires)
    title = "V3: the tape route against the cron's stored values (reported, not gated)"
    print_against_cron(title, fires, tape)
    export = {f.id: evaluate(f, source) for f in fires}
    covered = Counter(
        (export[f.id].skip is None, tape[f.id].skip is None) for f in fires
    )
    both = [f for f in fires if export[f.id].skip is None and tape[f.id].skip is None]
    rows = [
        (f, Decimal(repr(export[f.id].net)), export[f.id].deduct, tape[f.id])
        for f in both
    ]
    print('V3: the tape route against the export route (reported, not gated)')
    print(
        f'  compared {len(both)}, covered by the export only {covered[True, False]}, '
        f'by the tape only {covered[False, True]}, '
        f'covered by neither {covered[False, False]}'
    )
    print_comparison(rows, 'export')
    print(_agreement_line('targets', agreement([r for r in rows if r[0].is_target])))
    more = sum(tape[f.id].total > export[f.id].total for f in both)
    print(f'  tape had more total size on {_share(more, len(both))}')


def report_targets(fires: list[Fire], outcomes: dict[int, Outcome]) -> None:
    """What the run would write to the unevaluated fires."""
    targets = [f for f in fires if f.is_target]
    covered = [f for f in targets if outcomes[f.id].skip is None]
    print('targets (fires the cron never evaluated):')
    print(
        f'  target fires {len(targets)}, covered {len(covered)}, '
        f'skipped {len(targets) - len(covered)}'
    )
    _print_skips(targets, outcomes)
    print(f'  no-flow {sum(outcomes[f.id].total == 0 for f in covered)}')
    deducts = Counter(outcomes[f.id].deduct for f in covered)
    spread = ', '.join(f'{d}: {deducts[d]}' for d in (-3, -2, -1, 0))
    print(f'  deducts: {spread}')
    docked = [f for f in covered if outcomes[f.id].deduct]
    print(f'  non-zero deducts {len(docked)} (upper bound on combined_score changes)')
    for fire in (docked or covered)[:HAND_CHECK_ROWS]:
        got = outcomes[fire.id]
        at = fire.trigger.astimezone(CT)
        print(
            f'  hand check: id {fire.id} {fire.chain} trigger '
            f'{at:%H:%M:%S.%f} CT (epoch ms {epoch_ms(fire.trigger)}) ask={got.ask} '
            f'bid={got.bid} total={got.total} net={got.net} deduct={got.deduct}'
        )


# ── the database ────────────────────────────────────────────────────────────


def _connect(db_url: str):
    try:
        return psycopg2.connect(db_url)
    except psycopg2.Error as exc:
        # libpq's message can quote the URL, so only the error's type is shown.
        kind = type(exc).__name__
        raise Refusal(f'cannot connect to the database ({kind})') from None


def read_fires(db_url: str, day: date) -> list[Fire]:
    """Every fire of the day, in one read-only transaction that ends here: reading
    the source takes minutes, too long to hold a transaction open."""
    conn = _connect(db_url)
    try:
        # BEGIN READ ONLY, not a session setting a pooled connection would keep.
        conn.set_session(readonly=True)
        with conn.cursor() as cur:
            cur.execute(SELECT_SQL, (day,))
            rows = cur.fetchall()
        conn.rollback()
    except psycopg2.Error as exc:
        raise Refusal(f'the database rejected the read: {exc}') from None
    finally:
        conn.close()
    return [Fire(*row) for row in rows]


def _create(path: Path):
    """A new backup file. An existing one is never touched."""
    try:
        return path.open('x', newline='', encoding='utf-8')
    except FileExistsError:
        raise Refusal(_exists_message(path)) from None


def _exists_message(path: Path) -> str:
    return f'{path} already exists. It may be the only undo record: nothing written'


def _on_disk(handle) -> None:
    handle.flush()
    os.fsync(handle.fileno())


def _update(conn, targets: list[Fire], outcomes: dict[int, Outcome]) -> list[tuple]:
    """The batched UPDATEs, uncommitted. Returns the rows they changed."""
    written: list[tuple] = []
    with conn.cursor() as cur:
        for start in range(0, len(targets), BATCH_ROWS):
            chunk = targets[start : start + BATCH_ROWS]
            cur.execute(
                UPDATE_SQL,
                (
                    [f.id for f in chunk],
                    [outcomes[f.id].net for f in chunk],
                    [outcomes[f.id].deduct for f in chunk],
                ),
            )
            written += cur.fetchall()
    return written


def write_targets(
    db_url: str,
    day: date,
    targets: list[Fire],
    outcomes: dict[int, Outcome],
    before_path: Path,
    after_path: Path,
) -> list[tuple]:
    """before.csv, then one transaction of batched UPDATEs, then after.csv from
    what they returned. Returns those rows."""
    # Connected before any file exists: a connection that fails leaves none behind.
    conn = _connect(db_url)
    try:
        before_path.parent.mkdir(parents=True, exist_ok=True)
        with _create(before_path) as handle:
            writer = csv.writer(handle)
            writer.writerow(BEFORE_COLUMNS)
            writer.writerows(
                (
                    f.id,
                    day.isoformat(),
                    f.trigger.isoformat(),
                    f.chain,
                    f.stored_net,
                    f.stored_deduct,
                    f.combined_score,
                )
                for f in targets
            )
            _on_disk(handle)

        with _create(after_path) as handle:
            writer = csv.writer(handle)
            writer.writerow(AFTER_COLUMNS)
            try:
                written = _update(conn, targets, outcomes)
                writer.writerows(
                    (row_id, format(net, 'f'), deduct, score)
                    for row_id, net, deduct, score in written
                )
                # On disk before the COMMIT, so no written row can lack its record.
                _on_disk(handle)
            except BaseException:
                conn.rollback()
                raise
            try:
                conn.commit()
            except psycopg2.Error as exc:
                raise Refusal(
                    f'the commit failed ({type(exc).__name__}): the rows may or may '
                    f'not be written. Check the table against {after_path}'
                ) from None
    except psycopg2.Error as exc:
        raise Refusal(
            f'the database rejected the write, rolled back: {exc}\nThe backup files '
            f'in {before_path.parent} record no write: move them aside before a rerun'
        ) from None
    finally:
        conn.close()
    return written


# ── the command line ────────────────────────────────────────────────────────


def default_out() -> Path:
    """docs/tmp/<OUT_NAME> in the MAIN checkout: a worktree's docs/tmp is ignored
    and goes with the worktree. The main checkout is found as `resolve_env_file`
    (ml/src/anchor_backfill_extract.py) finds it; that function returns only the
    env file, so its git call is repeated here."""
    try:
        common = subprocess.run(
            ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError) as exc:
        kind = type(exc).__name__
        raise Refusal(f'cannot find the main checkout ({kind}); pass --out') from None
    return Path(common).parent / 'docs' / 'tmp' / OUT_NAME


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    summary = (__doc__ or '').split('\n')[0]  # None under python -OO
    parser = argparse.ArgumentParser(description=summary)
    parser.add_argument(
        '--date',
        required=True,
        type=date.fromisoformat,
        help="the fires' date, YYYY-MM-DD",
    )
    parser.add_argument('--source', required=True, choices=('export', 'fulltape'))
    parser.add_argument(
        '--export-path',
        type=Path,
        help='the saved export. Required with --source export; with --source '
        'fulltape --validate it makes it the V3 run instead of V2',
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        '--validate',
        action='store_true',
        help='compare against the fires the cron evaluated; never writes',
    )
    mode.add_argument(
        '--apply',
        action='store_true',
        help='write the unevaluated fires (without it: a dry run)',
    )
    parser.add_argument(
        '--out',
        type=Path,
        help=f'backup folder (default: docs/tmp/{OUT_NAME} in the main checkout)',
    )
    parser.add_argument(
        '--env-file',
        help='the env file to read DATABASE_URL from, and with --source fulltape '
        f"{', '.join(R2_NAMES)} (default: this checkout's .env.local, else the "
        "main checkout's)",
    )
    args = parser.parse_args(argv)
    if args.source == 'export' and args.export_path is None:
        parser.error('--source export needs --export-path')
    if args.source == 'fulltape' and args.export_path and not args.validate:
        parser.error('with --source fulltape, --export-path goes only with --validate')
    return args


def run(args: argparse.Namespace) -> None:
    env_file = anchor.resolve_env_file(args.env_file)
    if env_file is None:
        raise Refusal('no .env.local in this checkout or the main one; pass --env-file')
    env = anchor.parse_env_file(env_file)
    db_url = env.get('DATABASE_URL')
    if not db_url:
        raise Refusal(f'no DATABASE_URL in {env_file}')
    if args.source == 'fulltape':
        for name in R2_NAMES:  # what the tape reader takes from the environment
            if env.get(name):
                os.environ.setdefault(name, env[name])

    day = args.date
    backups: tuple[Path, Path] | None = None
    if args.apply:
        out = args.out or default_out()
        backups = (out / f'{day}-before.csv', out / f'{day}-after.csv')
        # Before any read: a second --apply finds no targets and must not get as
        # far as replacing the first one's undo record with empty files.
        for path in backups:
            if path.exists():
                raise Refusal(_exists_message(path))

    mode = 'apply' if args.apply else 'validate' if args.validate else 'dry run'
    print(f'{mode} {day} from {args.source}', flush=True)
    fires = read_fires(db_url, day)
    source = load_source(args.source, args.export_path, day, fires)
    outcomes = {f.id: evaluate(f, source) for f in fires}

    if args.validate:
        if args.source == 'fulltape' and args.export_path:
            report_v3(args.export_path, day, fires, outcomes)
        else:
            report_check(args.source, fires, outcomes)
        print('nothing written')
        return

    # --apply checks itself on the same read, so no earlier pass can stand in.
    passed = report_check(args.source, fires, outcomes) if args.apply else False
    report_targets(fires, outcomes)
    if not args.apply:
        print('nothing written')
        return

    if not passed:
        raise Refusal('the check against the cron misses its bar; nothing written')
    targets = [f for f in fires if f.is_target]
    if args.source == 'fulltape':
        outside = sum(_hour_ct(f) != V2_HOUR_CT for f in targets)
        if outside:
            raise Refusal(
                f'{outside} target fires are outside the {V2_HOUR_CT:02d}:00 CT hour, '
                'the only one the tape bar judges; nothing written'
            )
    uncovered = sum(outcomes[f.id].skip is not None for f in targets)
    if uncovered:
        raise Refusal(f'{uncovered} target fires are not covered; nothing written')
    if not targets:
        print('no target rows: nothing to write')
        return

    assert backups is not None  # set above: only --apply gets here
    written = write_targets(db_url, day, targets, outcomes, *backups)
    old_score = {f.id: f.combined_score for f in targets}
    changed = sum(score != old_score[row_id] for row_id, _, _, score in written)
    print(f'wrote {len(written)} rows; combined_score changed on {changed}')
    for path in backups:
        print(f'  {path}')


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        run(args)
    except Refusal as exc:
        print(f'REFUSED: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
