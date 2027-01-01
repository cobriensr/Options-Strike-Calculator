"""Backfill the round-trip values of alerts the cron never evaluated.

api/cron/evaluate-round-trip.ts reaches back 24 h, so a Lottery Finder fire or a
Silent Boom alert it defers past that keeps a NULL `round_trip_net_pct` and a
`round_trip_score_deduct` of 0. This one-off computes both as the cron would have,
from trades saved outside Neon, and writes them to the rows that are still NULL.

Specs: docs/superpowers/specs/2026-12-30-round-trip-aged-out-backfill.md, and
beside it 2026-12-30-round-trip-older-days-backfill.md for the older days and
2026-12-31-round-trip-may-sept-backfill.md for the May to September days.

Sources:
  --source export    one day's saved ws_option_trades export (.jsonl.gz):
                     lottery fires only
  --source fulltape  the day's UW Full Tape Parquet in R2: lottery fires and
                     Silent Boom alerts

Modes:
  neither flag  dry run: what would be written to the day's unevaluated rows
  --validate    recompute the rows the cron did evaluate and compare (V1 for
                export; V2, the judged hours, the day check and V5 for
                fulltape). With fulltape and --export-path it is the V3 run
                instead: the tape against the cron, then against the export fire
                by fire, neither gated
  --apply       the same checks, then write, in one transaction. It refuses when
                a check misses, a target is not covered, or a backup file exists

--reference-dates (fulltape) names two days: one before --date and one after, or,
for a date in NO_EARLIER_REFERENCE_DAYS, two after it. A target hour with fewer
than JUDGE_MIN covered valued fires of its own is judged pooled with theirs. Each
lies from REFERENCE_FIRST to REFERENCE_LAST and is not one of TARGET_DAYS. A date
with a Silent Boom target needs them: V5 pools their alerts with its own, so
without them it cannot be judged and the whole date is refused (exit 12).

A source covers a window that ends by its last print. A tape with a print at or
after 15:59 CT on the tape's own date ran to the close, and covers a later end
too: the cron summed whatever had traded.

Exit codes: 0 done (a missed bar under --validate is reported, not an error),
2 bad arguments, and for a refusal, with the reason on stderr:
  1   anything not below, such as a source or database that fails, an uncovered
      target fire, an existing backup file or a missed V1 bar
  3   a target hour has too few judged fires
  4   a target hour misses part (a)
  5   the date misses part (b)
  6   the day check misses
  7   a reference day's tape is missing, outside its session or unreadable
  8   a reference day has a NULL row in an hour it judges
  9   a reference day has too few fires in an hour it judges
  10  a Silent Boom target is not covered
  11  the Silent Boom check (V5) misses
  12  V5 cannot be judged: too few Silent Boom alerts, or no reference days
  13  a reference day is outside the window
  14  a reference day is one of the target days
  15  the reference days are not one before --date and one after, or, for a date
      in NO_EARLIER_REFERENCE_DAYS, not both after it

Usage, from the repo root (a worktree has no ml/.venv: use the main checkout's):

    ml/.venv/Scripts/python scripts/backfill_round_trip_aged_out.py \\
        --date 2026-10-28 --source export --export-path <tape.jsonl.gz> --validate

    ml/.venv/Scripts/python scripts/backfill_round_trip_aged_out.py \\
        --date <D> --source fulltape --reference-dates <before>,<after> --validate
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
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from itertools import chain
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
# A Silent Boom alert's spike bucket: [bucket_ct, bucket_ct + 5 min).
BUCKET_MS = 5 * 60_000
# A Full Tape with a print this late ran to the session's normal end.
TAPE_CLOSE_CT = time(15, 59)

# V1, the export route: deducts equal, and nets within 0.01, each on >= 99%.
V1_MIN_PCT = 99
NET_TOLERANCE = Decimal('0.01')
# The tape route's bar: (a) deducts equal on >= 95%, and (b) >= 90% of the cron's
# non-zero deducts reproduced at the same value. (a) holds each target hour, the
# day check and V5; (b) holds the date.
V2_MIN_DEDUCT_PCT = 95
V2_MIN_DOCKED_PCT = 90
JUDGE_MIN = 100  # covered valued fires that judge one hour
DOCKED_MIN = 50  # docked judged fires that (b) needs
REF_MIN = 30  # covered valued fires of each reference day in an hour it judges
SB_JUDGE_MIN = 30  # covered valued Silent Boom alerts for V5
# A reference day lies in this window, both ends in. 05-18 is the first weekday after
# the round-trip cron landed (a4272987f, Sat 05-16), and its 24 h floor means no
# earlier row holds a cron value. Values before 05-18 are tape fills by the one-off
# scripts/backfill_round_trip_score.py (dte <= 7 rows with post-fire prints, feature
# file ending 05-15), so as references they would check the recompute against itself.
# uw-stream's handler base changed the night of 10-26, and the target days are older
# than that.
REFERENCE_FIRST = date(2026, 5, 18)
REFERENCE_LAST = date(2026, 10, 26)
# The days this repair fills: their own NULL rows rule them out as references.
TARGET_DAYS = frozenset(
    date(2026, month, day)
    for month, days in (
        (5, (18, 19, 20, 21, 22, 26, 29)),
        (6, (5, 10, 12, 18, 26, 29)),
        (7, (1, 2, 10, 17)),
        (9, (11, 18, 25)),
        (10, (2, 9, 16, 20, 21, 22)),
    )
    for day in days
)
# The target days that can have no reference before them: every trading day the
# window holds ahead of each is itself a target (05-25 was a holiday). So both of
# their reference days come after them. Every other day takes one before and one
# after.
NO_EARLIER_REFERENCE_DAYS = frozenset(
    date(2026, 5, day) for day in (18, 19, 20, 21, 22, 26)
)

# Exit codes (see above). 1 is every other refusal; argparse uses 2.
EXIT_REFUSED = 1
EXIT_FEW_JUDGED = 3
EXIT_PART_A = 4
EXIT_PART_B = 5
EXIT_DAY_CHECK = 6
EXIT_REFERENCE_TAPE = 7
EXIT_REFERENCE_NULL = 8
EXIT_REFERENCE_FEW = 9
EXIT_SB_SKIPPED = 10
EXIT_V5_MISS = 11
EXIT_V5_FEW = 12
EXIT_REFERENCE_WINDOW = 13
EXIT_REFERENCE_TARGET = 14
EXIT_REFERENCE_BRACKET = 15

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
SKIP_SHORT_BUCKET = 'spike bucket short in source'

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

# Column order is Alert's field order. The columns: api/_lib/db-migrations.ts,
# ids 134 (the table), 154 (the round-trip pair) and 159 (combined_score).
SB_SELECT_SQL = """
    SELECT id, option_chain_id, bucket_ct, dte, spike_volume,
           round_trip_net_pct, round_trip_score_deduct, combined_score
      FROM silent_boom_alerts
     WHERE date = %s
     ORDER BY id
"""

# The cron's writeChunk, its Silent Boom branch.
SB_UPDATE_SQL = """
    UPDATE silent_boom_alerts AS s
       SET round_trip_net_pct      = u.net_pct,
           round_trip_score_deduct = u.deduct
      FROM unnest(%s::int[], %s::numeric[], %s::smallint[])
             AS u(id, net_pct, deduct)
     WHERE s.id = u.id
       AND s.round_trip_net_pct IS NULL
 RETURNING s.id, s.round_trip_net_pct, s.round_trip_score_deduct, s.combined_score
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
SB_BEFORE_COLUMNS = ('id', 'date', 'bucket_ct', *BEFORE_COLUMNS[3:])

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
    """Why the run stops. Its message is what the caller sees, `code` the exit."""

    def __init__(self, message: str, code: int = EXIT_REFUSED) -> None:
        super().__init__(message)
        self.code = code


def epoch_ms(moment: datetime) -> int:
    """Whole milliseconds since the epoch, the rest cut off."""
    return (moment - EPOCH) // timedelta(milliseconds=1)


# ── fires, alerts and prints ────────────────────────────────────────────────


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


@dataclass(frozen=True)
class Alert:
    """One silent_boom_alerts row, in SB_SELECT_SQL's column order. `trigger` is
    its bucket_ct, the start of the spike bucket, which the cron takes as its
    fire time."""

    id: int
    chain: str
    trigger: datetime
    dte: int
    spike_volume: int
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

    def volume(self, start_ms: int, end_ms: int) -> int:
        """The total size of the prints in [start_ms, end_ms): a spike bucket's
        shape, where `sizes` takes a window's."""
        low, high = np.searchsorted(self._ms, [start_ms, end_ms], side='left')
        total = self._running[2]
        return int(total[high] - total[low])


@dataclass(frozen=True)
class Source:
    """A source's own first and last print, and the prints of the chains asked for."""

    first_ms: int
    last_ms: int
    chains: dict[str, ChainPrints]
    # A tape that ran to the close: the day has no later trade to sum.
    ran_to_close: bool = False

    def holds_window_end(self, end_ms: int) -> bool:
        """Whether a window ending at `end_ms` can be summed. The cron summed
        whatever had traded, so after the close a tape holds every window."""
        return end_ms <= self.last_ms or self.ran_to_close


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


def load_tape(day: date, fires: list[Fire | Alert]) -> Source:
    """The day's Full Tape in R2: its first and last print, and each fire's trigger
    print and window. An alert's bucket_ct stands for the trigger: the range from
    it holds its spike bucket and its window. DuckDB filters; the day is never
    loaded whole."""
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
    close = epoch_ms(datetime.combine(day, TAPE_CLOSE_CT, tzinfo=CT))
    return Source(first, last, collector.chains(), ran_to_close=last >= close)


def session_window(day: date) -> tuple[datetime, datetime]:
    """The Full Tape's daily boundary, [day - 1 20:00 ET, day 20:00 ET): the start
    is inclusive, the end exclusive. A copy of `session_window` in
    nightly/src/tape_convert.py: nightly is a separate service, not imported."""
    boundary = time(20)
    start = datetime.combine(day - timedelta(days=1), boundary, tzinfo=ET)
    return start, datetime.combine(day, boundary, tzinfo=ET)


def load_source(
    kind: str, export_path: Path | None, day: date, fires: list[Fire | Alert]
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
    # With dates: a session begins the evening before `day` (session_window), so a
    # time alone would not say which day a print is from.
    print(
        f'{kind} source: {first:%m-%d %H:%M:%S} to {last:%m-%d %H:%M:%S} CT', flush=True
    )
    return source


# ── one fire, one alert ─────────────────────────────────────────────────────


@dataclass(frozen=True)
class Outcome:
    """What the source says about one fire or alert; `skip` says why it says
    nothing."""

    skip: str | None = None
    ask: int = 0
    bid: int = 0
    total: int = 0
    net: float = 0.0
    deduct: int = 0
    spike: int = 0  # an alert's spike bucket: the source's size in it


def _from_window(ask: int, bid: int, total: int, dte: int, spike: int = 0) -> Outcome:
    """The cron's net and deduct for one window's sizes (its handler loop)."""
    net = (ask - bid) / total if total else 0.0
    # No trades gives net 0, which no bracket docks. Above 7 DTE nothing is docked.
    deduct = compute_deduct(net) if dte <= DTE_MAX else 0
    return Outcome(ask=ask, bid=bid, total=total, net=net, deduct=deduct, spike=spike)


def evaluate(fire: Fire, source: Source) -> Outcome:
    """The cron's computation for one fire (aggregateChunk and the handler loop)."""
    # The cron reads trigger_time_ct through a JS Date: milliseconds.
    trigger = epoch_ms(fire.trigger)
    prints = source.chains.get(fire.chain)
    # The trigger is a real print's time, so the source must hold that print.
    if prints is None or not prints.has_print_at(trigger):
        return Outcome(skip=SKIP_NO_TRIGGER)
    # The source must hold the window's end. It starts inside: the trigger is there.
    if not source.holds_window_end(trigger + WINDOW_MS):
        return Outcome(skip=SKIP_OUTSIDE)
    ask, bid, total = prints.sizes(trigger, trigger + WINDOW_MS)
    # A later entry is a print inside the window, so an empty one means a gap.
    if total == 0 and epoch_ms(fire.entry) > trigger:
        return Outcome(skip=SKIP_NO_ENTRY)
    return _from_window(ask, bid, total, fire.dte)


def evaluate_alert(alert: Alert, source: Source) -> Outcome:
    """The cron's computation for one Silent Boom alert: the same window, from
    bucket_ct. That is no print's time, so the source covers the alert when it
    has begun by then, holds the window's end and has the whole spike bucket."""
    start = epoch_ms(alert.trigger)
    if start < source.first_ms or not source.holds_window_end(start + WINDOW_MS):
        return Outcome(skip=SKIP_OUTSIDE)
    prints = source.chains.get(alert.chain)
    if prints is None:
        return Outcome(skip=SKIP_SHORT_BUCKET)
    # spike_volume is the live bucket's SUM(size) over [bucket_ct, bucket_ct +
    # 5 min), filtered `canceled = FALSE AND price > 0` (the bucket query in
    # api/cron/detect-silent-boom.ts; `spikeVolume: cur.size` in
    # api/_lib/silent-boom.ts). Live `canceled` is always FALSE, and the tape
    # holds every print the live stream had, so a smaller size here means a
    # misaligned bucket or the wrong chain.
    spike = prints.volume(start, start + BUCKET_MS)
    if spike < alert.spike_volume:
        return Outcome(skip=SKIP_SHORT_BUCKET)
    ask, bid, total = prints.sizes(start, start + WINDOW_MS)
    return _from_window(ask, bid, total, alert.dte, spike)


# ── one day ─────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class DayData:
    """One date's rows and what that date's own source says about each."""

    day: date
    fires: list[Fire]
    outcomes: dict[int, Outcome]  # by fire id
    alerts: list[Alert]
    alert_outcomes: dict[int, Outcome]  # by alert id: the two tables' ids overlap


def load_day(
    kind: str,
    export_path: Path | None,
    day: date,
    fires: list[Fire],
    alerts: list[Alert],
) -> DayData:
    source = load_source(kind, export_path, day, [*fires, *alerts])
    return DayData(
        day,
        fires,
        {f.id: evaluate(f, source) for f in fires},
        alerts,
        {a.id: evaluate_alert(a, source) for a in alerts},
    )


def load_reference(day: date, fires: list[Fire], alerts: list[Alert]) -> DayData:
    """A reference day from its own Full Tape. Whatever fails there is the
    reference tape's refusal."""
    print(f'reference day {day}', flush=True)
    try:
        return load_day('fulltape', None, day, fires, alerts)
    except Refusal as exc:
        raise Refusal(f'reference day {day}: {exc}', EXIT_REFERENCE_TAPE) from None


# ── comparing ───────────────────────────────────────────────────────────────

# A comparison row: (fire or alert, reference net, reference deduct, recomputed
# Outcome).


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


def _hour_ct(fire: Fire | Alert) -> int:
    return fire.trigger.astimezone(CT).hour


def judged_hour(row: Fire | Alert) -> int:
    """The hour a row is judged in: its CT hour, except that 15:00 and later join
    the 14:00 hour. The detectors stop at close + 5, so 15:00 holds only minutes."""
    return min(_hour_ct(row), 14)


def _covered_valued(
    rows: list[Fire] | list[Alert], outcomes: dict[int, Outcome]
) -> list[tuple]:
    """Comparison rows for the rows the cron valued and the source covers."""
    return [
        (row, row.stored_net, row.stored_deduct, outcomes[row.id])
        for row in rows
        if not row.is_target and outcomes[row.id].skip is None
    ]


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


def _verdict(passed: bool) -> str:
    return 'PASS' if passed else 'FAIL'


def _print_skips(fires: list[Fire] | list[Alert], outcomes: dict[int, Outcome]) -> None:
    reasons = Counter(outcomes[f.id].skip for f in fires if outcomes[f.id].skip)
    for reason, count in sorted(reasons.items()):
        print(f'    {reason}: {count}')


def print_against_cron(
    title: str, fires: list[Fire], outcomes: dict[int, Outcome]
) -> list[tuple]:
    """Compare the day's valued fires with what the cron stored, under `title`.
    Returns the compared rows."""
    valued = [f for f in fires if not f.is_target]
    rows = _covered_valued(valued, outcomes)
    print(title)
    skipped = len(valued) - len(rows)
    print(f'  valued fires {len(valued)}, covered {len(rows)}, skipped {skipped}')
    _print_skips(valued, outcomes)
    print_comparison(rows, 'cron')
    return rows


def report_v1(day: DayData) -> list[Refusal]:
    """V1: the export route against the cron's stored values, and its bar. Returns
    why --apply refuses: nothing when the bar is met."""
    title = "V1: the export route against the cron's stored values"
    result = agreement(print_against_cron(title, day.fires, day.outcomes))
    passed = _at_least(result.deducts, result.fires, V1_MIN_PCT) and _at_least(
        result.nets, result.fires, V1_MIN_PCT
    )
    print(
        f'  bar, each >= {V1_MIN_PCT}%: '
        f'deducts {_share(result.deducts, result.fires)}, '
        f'nets {_share(result.nets, result.fires)} -> {_verdict(passed)}'
    )
    return [] if passed else [Refusal('the check against the cron misses its bar')]


def report_tape_check(day: DayData, references: list[DayData]) -> list[Refusal]:
    """The tape route's checks against the cron: V2 (the whole day, printed), each
    target hour (part (a)), the date (part (b)), the day check and V5. Returns why
    --apply refuses, in the order printed: nothing when everything passes."""
    title = "V2: the fulltape route against the cron's stored values"
    own = print_against_cron(title, day.fires, day.outcomes)
    print(
        "  tape total size against the cron's: not available, the cron stored "
        'no sizes (the export comparison reports it against the export)'
    )
    refusals: list[Refusal] = []
    hours = sorted({judged_hour(r) for r in [*day.fires, *day.alerts] if r.is_target})
    judged: list[tuple] = []
    for hour in hours:
        judged += _judge_hour(hour, day, references, refusals)
    if hours:
        _check_part_b(judged, refusals)
    _check_day(own, refusals)
    _check_v5(day, references, refusals)
    return refusals


def _judge_hour(
    hour: int, day: DayData, references: list[DayData], refusals: list[Refusal]
) -> list[tuple]:
    """One target hour: the day's own covered valued fires when there are
    JUDGE_MIN, else those pooled with the reference days'. Prints it, adds its
    refusals and returns the judged rows."""
    label = f'{hour:02d}:00 CT hour'
    own = [f for f in day.fires if judged_hour(f) == hour]
    rows = _covered_valued(own, day.outcomes)
    valued = sum(not f.is_target for f in own)
    print(
        f'  {label}: valued fires {valued}, covered {len(rows)}, '
        f'skipped {valued - len(rows)}'
    )
    if len(rows) < JUDGE_MIN:
        for reference in references:
            rows += _pool_reference(hour, reference, refusals)
    if len(rows) < JUDGE_MIN:
        print(f'    judged {len(rows)}: fewer than {JUDGE_MIN} -> FAIL')
        message = f'{label}: {len(rows)} judged fires, fewer than {JUDGE_MIN}'
        refusals.append(Refusal(message, EXIT_FEW_JUDGED))
        return rows
    result = agreement(rows)
    passed = _at_least(result.deducts, result.fires, V2_MIN_DEDUCT_PCT)
    deducts = _share(result.deducts, result.fires)
    print(
        f'    judged {result.fires}: deducts {deducts}, docked reproduced '
        f'{_share(result.docked_same, result.docked)} -> part (a) {_verdict(passed)}'
    )
    if not passed:
        message = (
            f'part (a), {label}: deducts {deducts} equal, under {V2_MIN_DEDUCT_PCT}%'
        )
        refusals.append(Refusal(message, EXIT_PART_A))
    return rows


def _pool_reference(
    hour: int, reference: DayData, refusals: list[Refusal]
) -> list[tuple]:
    """A reference day's part of a judged hour. It must have no NULL row there, in
    either table, and at least REF_MIN covered valued fires."""
    label = f'{hour:02d}:00 CT hour'
    in_hour = [f for f in reference.fires if judged_hour(f) == hour]
    rows = _covered_valued(in_hour, reference.outcomes)
    valued = sum(not f.is_target for f in in_hour)
    nulls = sum(
        r.is_target and judged_hour(r) == hour
        for r in [*reference.fires, *reference.alerts]
    )
    print(
        f'    pooled with {reference.day}: valued fires {valued}, '
        f'covered {len(rows)}, skipped {valued - len(rows)}, NULL rows {nulls}'
    )
    if nulls:
        message = f'reference day {reference.day} has {nulls} NULL rows in the {label}'
        refusals.append(Refusal(message, EXIT_REFERENCE_NULL))
    if len(rows) < REF_MIN:
        message = (
            f'reference day {reference.day} has {len(rows)} covered valued fires in '
            f'the {label}, fewer than {REF_MIN}'
        )
        refusals.append(Refusal(message, EXIT_REFERENCE_FEW))
    return rows


def _check_part_b(judged: list[tuple], refusals: list[Refusal]) -> None:
    """Part (b), over the date's judged fires: the cron's non-zero deducts."""
    result = agreement(judged)
    docked = _share(result.docked_same, result.docked)
    enough = result.docked >= DOCKED_MIN
    passed = enough and _at_least(result.docked_same, result.docked, V2_MIN_DOCKED_PCT)
    print(
        f'  part (b), every judged fire: docked reproduced {docked}, need '
        f'{DOCKED_MIN} or more docked and >= {V2_MIN_DOCKED_PCT}% -> '
        f'{_verdict(passed)}'
    )
    if passed:
        return
    message = (
        f'part (b): docked reproduced {docked}, under {V2_MIN_DOCKED_PCT}%'
        if enough
        else f'part (b): {result.docked} docked judged fires, fewer than {DOCKED_MIN}'
    )
    refusals.append(Refusal(message, EXIT_PART_B))


def _check_day(own: list[tuple], refusals: list[Refusal]) -> None:
    """The day check: the date's own covered valued fires of every hour, held to
    part (a) as one group. It gates only when there are JUDGE_MIN of them."""
    result = agreement(own)
    deducts = _share(result.deducts, result.fires)
    line = f"  day check, the day's own covered valued fires: deducts {deducts}"
    if result.fires < JUDGE_MIN:
        print(f'{line} -> reported, not gated (fewer than {JUDGE_MIN})')
        return
    passed = _at_least(result.deducts, result.fires, V2_MIN_DEDUCT_PCT)
    print(f'{line} -> {_verdict(passed)}')
    if not passed:
        message = f'the day check: deducts {deducts} equal, under {V2_MIN_DEDUCT_PCT}%'
        refusals.append(Refusal(message, EXIT_DAY_CHECK))


def _check_v5(day: DayData, references: list[DayData], refusals: list[Refusal]) -> None:
    """V5: the tape route against the cron on the valued Silent Boom alerts of the
    date and its reference days, pooled, in any hour. It gates only a date with a
    Silent Boom target: another date has no Silent Boom row to write.
    A date with a target cannot be judged without the reference days."""
    print(
        "V5: the fulltape route against the cron's stored values on Silent Boom alerts"
    )
    pooled = []
    for one in (day, *references):
        rows = _covered_valued(one.alerts, one.alert_outcomes)
        pooled += rows
        valued = sum(not a.is_target for a in one.alerts)
        print(
            f'  {one.day}: valued alerts {valued}, covered {len(rows)}, '
            f'skipped {valued - len(rows)}'
        )
    print(f'  covered valued alerts {len(pooled)}')
    print_comparison(pooled, 'cron')
    result = agreement(pooled)
    deducts = _share(result.deducts, result.fires)
    line = (
        f'  bar, {SB_JUDGE_MIN} or more alerts and >= {V2_MIN_DEDUCT_PCT}%: '
        f'deducts {deducts}'
    )
    if not any(a.is_target for a in day.alerts):
        print(f'{line} -> reported: no Silent Boom target')
        return
    if not references:
        print(f'{line} -> FAIL: no reference days')
        message = (
            'V5 cannot be judged: it pools the two reference days, and '
            '--reference-dates names none'
        )
        refusals.append(Refusal(message, EXIT_V5_FEW))
        return
    enough = result.fires >= SB_JUDGE_MIN
    passed = enough and _at_least(result.deducts, result.fires, V2_MIN_DEDUCT_PCT)
    print(f'{line} -> {_verdict(passed)}')
    if not enough:
        message = f'V5: {result.fires} covered valued alerts, fewer than {SB_JUDGE_MIN}'
        refusals.append(Refusal(message, EXIT_V5_FEW))
    elif not passed:
        message = f'V5: deducts {deducts} equal, under {V2_MIN_DEDUCT_PCT}%'
        refusals.append(Refusal(message, EXIT_V5_MISS))


def uncovered_targets(day: DayData) -> list[Refusal]:
    """Why --apply refuses on coverage: a target, of either table, that the day's
    source does not cover."""
    found = []
    lost = sum(f.is_target and day.outcomes[f.id].skip is not None for f in day.fires)
    if lost:
        found.append(Refusal(f'{lost} target fires are not covered'))
    lost = sum(
        a.is_target and day.alert_outcomes[a.id].skip is not None for a in day.alerts
    )
    if lost:
        message = f'{lost} Silent Boom target alerts are not covered'
        found.append(Refusal(message, EXIT_SB_SKIPPED))
    return found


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


def _hand_check_anchor(row: Fire | Alert, got: Outcome) -> str:
    """Where a hand check starts: a fire's trigger, or an alert's spike bucket."""
    at = row.trigger.astimezone(CT)
    ms = epoch_ms(row.trigger)
    if isinstance(row, Alert):
        return (
            f'bucket {at:%H:%M} CT (epoch ms {ms}) '
            f'spike_volume={row.spike_volume} tape bucket={got.spike}'
        )
    return f'trigger {at:%H:%M:%S.%f} CT (epoch ms {ms})'


def report_targets(
    heading: str,
    noun: str,
    rows: list[Fire] | list[Alert],
    outcomes: dict[int, Outcome],
) -> None:
    """What the run would write to the unevaluated fires or alerts."""
    targets = [r for r in rows if r.is_target]
    covered = [r for r in targets if outcomes[r.id].skip is None]
    print(f'{heading} ({noun} the cron never evaluated):')
    print(
        f'  target {noun} {len(targets)}, covered {len(covered)}, '
        f'skipped {len(targets) - len(covered)}'
    )
    _print_skips(targets, outcomes)
    print(f'  no-flow {sum(outcomes[r.id].total == 0 for r in covered)}')
    deducts = Counter(outcomes[r.id].deduct for r in covered)
    spread = ', '.join(f'{d}: {deducts[d]}' for d in (-3, -2, -1, 0))
    print(f'  deducts: {spread}')
    docked = [r for r in covered if outcomes[r.id].deduct]
    print(f'  non-zero deducts {len(docked)} (upper bound on combined_score changes)')
    for row in (docked or covered)[:HAND_CHECK_ROWS]:
        got = outcomes[row.id]
        print(
            f'  hand check: id {row.id} {row.chain} {_hand_check_anchor(row, got)} '
            f'ask={got.ask} bid={got.bid} total={got.total} net={got.net} '
            f'deduct={got.deduct}'
        )


# ── the database ────────────────────────────────────────────────────────────


def _connect(db_url: str):
    try:
        return psycopg2.connect(db_url)
    except psycopg2.Error as exc:
        # libpq's message can quote the URL, so only the error's type is shown.
        kind = type(exc).__name__
        raise Refusal(f'cannot connect to the database ({kind})') from None


def read_rows(
    db_url: str, days: list[date], with_alerts: bool
) -> dict[date, tuple[list[Fire], list[Alert]]]:
    """Every fire of each day, and with `with_alerts` every Silent Boom alert, in
    one read-only transaction that ends here: reading a source takes minutes, too
    long to hold a transaction open."""
    conn = _connect(db_url)
    read = {}
    try:
        # BEGIN READ ONLY, not a session setting a pooled connection would keep.
        conn.set_session(readonly=True)
        with conn.cursor() as cur:
            for day in days:
                cur.execute(SELECT_SQL, (day,))
                fires = [Fire(*row) for row in cur.fetchall()]
                alerts = []
                if with_alerts:
                    cur.execute(SB_SELECT_SQL, (day,))
                    alerts = [Alert(*row) for row in cur.fetchall()]
                read[day] = (fires, alerts)
        conn.rollback()
    except psycopg2.Error as exc:
        raise Refusal(f'the database rejected the read: {exc}') from None
    finally:
        conn.close()
    return read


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


@dataclass(frozen=True)
class TableWrite:
    """One table's part of the date's transaction, and its two backup files."""

    table: str
    update_sql: str
    before_columns: tuple[str, ...]
    before: Path
    after: Path
    targets: list[Fire] | list[Alert]
    outcomes: dict[int, Outcome]


def _write_before(part: TableWrite, day: date) -> None:
    with _create(part.before) as handle:
        writer = csv.writer(handle)
        writer.writerow(part.before_columns)
        writer.writerows(
            (
                r.id,
                day.isoformat(),
                r.trigger.isoformat(),
                r.chain,
                r.stored_net,
                r.stored_deduct,
                r.combined_score,
            )
            for r in part.targets
        )
        _on_disk(handle)


def _update(conn, part: TableWrite) -> list[tuple]:
    """One table's batched UPDATEs, uncommitted. Returns the rows they changed."""
    written: list[tuple] = []
    with conn.cursor() as cur:
        for start in range(0, len(part.targets), BATCH_ROWS):
            chunk = part.targets[start : start + BATCH_ROWS]
            cur.execute(
                part.update_sql,
                (
                    [r.id for r in chunk],
                    [part.outcomes[r.id].net for r in chunk],
                    [part.outcomes[r.id].deduct for r in chunk],
                ),
            )
            written += cur.fetchall()
    return written


def write_targets(db_url: str, day: date, parts: list[TableWrite]) -> list[list[tuple]]:
    """Each table's before.csv, then one transaction of batched UPDATEs over the
    tables, then each after.csv from what its UPDATEs returned. Returns those
    rows, a list per table."""
    # Connected before any file exists: a connection that fails leaves none behind.
    conn = _connect(db_url)
    try:
        parts[0].before.parent.mkdir(parents=True, exist_ok=True)
        for part in parts:
            _write_before(part, day)

        with ExitStack() as files:
            handles = [files.enter_context(_create(p.after)) for p in parts]
            writers = [csv.writer(handle) for handle in handles]
            for writer in writers:
                writer.writerow(AFTER_COLUMNS)
            try:
                written = [_update(conn, part) for part in parts]
                for handle, writer, rows in zip(handles, writers, written, strict=True):
                    writer.writerows(
                        (row_id, format(net, 'f'), deduct, score)
                        for row_id, net, deduct, score in rows
                    )
                    # On disk before the COMMIT: no written row can lack its record.
                    _on_disk(handle)
            except BaseException:
                conn.rollback()
                raise
            try:
                conn.commit()
            except psycopg2.Error as exc:
                afters = ' and '.join(str(part.after) for part in parts)
                raise Refusal(
                    f'the commit failed ({type(exc).__name__}): the rows may or may '
                    f'not be written. Check the tables against {afters}'
                ) from None
    except psycopg2.Error as exc:
        raise Refusal(
            f'the database rejected the write, rolled back: {exc}\nThe backup files in '
            f'{parts[0].before.parent} record no write: move them aside before a rerun'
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


def _dates(text: str) -> list[date]:
    return [date.fromisoformat(part) for part in text.split(',')]


def _check_reference_dates(day: date, references: list[date]) -> None:
    """The spec's reference days, each inside the window and none a day this repair
    fills: one before `day` and one after, or both after a `day` in
    NO_EARLIER_REFERENCE_DAYS."""
    for ref in references:
        if not REFERENCE_FIRST <= ref <= REFERENCE_LAST:
            raise Refusal(
                f'--reference-dates: {ref} is outside {REFERENCE_FIRST} to '
                f'{REFERENCE_LAST}',
                EXIT_REFERENCE_WINDOW,
            )
        if ref in TARGET_DAYS:
            message = f'--reference-dates: {ref} is a target day of this repair'
            raise Refusal(message, EXIT_REFERENCE_TARGET)
    if day in NO_EARLIER_REFERENCE_DAYS:
        fits = day < min(references)
        rule = f'two days after {day}: no trading day before it can be a reference'
    else:
        fits = min(references) < day < max(references)
        rule = f'one day before {day} and one after'
    if not fits:
        raise Refusal(f'--reference-dates takes {rule}', EXIT_REFERENCE_BRACKET)


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    summary = (__doc__ or '').split('\n')[0]  # None under python -OO
    parser = argparse.ArgumentParser(description=summary)
    parser.add_argument(
        '--date',
        required=True,
        type=date.fromisoformat,
        help="the fires' and alerts' date, YYYY-MM-DD",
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
        help='write the unevaluated rows (without it: a dry run)',
    )
    no_earlier = ', '.join(str(day) for day in sorted(NO_EARLIER_REFERENCE_DAYS))
    parser.add_argument(
        '--reference-dates',
        type=_dates,
        default=[],
        metavar='DATE,DATE',
        help='the two reference days of --date, one before it and one after, or both '
        f'after it when --date is one of {no_earlier}: a target hour it cannot judge '
        'alone is pooled with theirs, and V5 pools their Silent Boom alerts. A date '
        'with a Silent Boom target needs them, or --apply refuses it (exit 12). Only '
        'with --source fulltape and --validate or --apply',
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
    if args.reference_dates:
        checking = args.validate or args.apply
        v3 = args.export_path is not None
        if args.source != 'fulltape' or not checking or v3:
            parser.error(
                '--reference-dates goes only with --source fulltape and --validate '
                '(without --export-path) or --apply'
            )
        # A day pooled twice, or the target pooled with itself, counts twice.
        dates = args.reference_dates
        if len(dates) != 2 or len({args.date, *dates}) != 3:
            parser.error(
                '--reference-dates takes two different days, neither of them --date'
            )
        _check_reference_dates(args.date, dates)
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
    tape = args.source == 'fulltape'
    v3 = tape and args.export_path is not None  # parse_args: only with --validate
    backups: list[tuple[Path, Path]] = []
    if args.apply:
        out = args.out or default_out()
        # The lottery fires' pair, and on the tape route the Silent Boom pair.
        backups = [
            (out / f'{day}{table}-before.csv', out / f'{day}{table}-after.csv')
            for table in (['', '-silent-boom'] if tape else [''])
        ]
        # Before any read: a second --apply finds no targets and must not get as
        # far as replacing the first one's undo record with empty files.
        for path in chain.from_iterable(backups):
            if path.exists():
                raise Refusal(_exists_message(path))

    mode = 'apply' if args.apply else 'validate' if args.validate else 'dry run'
    refs = ', '.join(str(ref) for ref in args.reference_dates)
    pooled = f', reference days {refs}' if refs else ''
    print(f'{mode} {day} from {args.source}{pooled}', flush=True)
    read = read_rows(db_url, [day, *args.reference_dates], tape and not v3)
    own = load_day(args.source, args.export_path, day, *read[day])

    if v3:
        report_v3(args.export_path, day, own.fires, own.outcomes)
        print('nothing written')
        return

    # --apply checks itself on the same read, so no earlier pass can stand in.
    refusals: list[Refusal] = []
    if args.validate or args.apply:
        if tape:
            # One tape at a time.
            references = [load_reference(r, *read[r]) for r in args.reference_dates]
            refusals = report_tape_check(own, references)
        else:
            refusals = report_v1(own)
        # After the checks: a check that misses is the reason --apply gives.
        refusals += uncovered_targets(own)
    if args.validate:
        # V1 prints its one verdict; the tape route has several, so sum them up.
        for refusal in refusals if tape else []:
            print(f'--apply would refuse (exit {refusal.code}): {refusal}')
        print('nothing written')
        return

    report_targets('targets', 'fires', own.fires, own.outcomes)
    if tape:
        report_targets('Silent Boom targets', 'alerts', own.alerts, own.alert_outcomes)
    if not args.apply:
        print('nothing written')
        return

    if refusals:
        raise Refusal(f'{refusals[0]}; nothing written', refusals[0].code)
    targets = [f for f in own.fires if f.is_target]
    alert_targets = [a for a in own.alerts if a.is_target]
    if not targets and not alert_targets:
        print('no target rows: nothing to write')
        return

    parts = [
        TableWrite(
            'lottery_finder_fires',
            UPDATE_SQL,
            BEFORE_COLUMNS,
            *backups[0],
            targets,
            own.outcomes,
        )
    ]
    if tape:
        parts.append(
            TableWrite(
                'silent_boom_alerts',
                SB_UPDATE_SQL,
                SB_BEFORE_COLUMNS,
                *backups[1],
                alert_targets,
                own.alert_outcomes,
            )
        )
    written = write_targets(db_url, day, parts)
    for part, rows in zip(parts, written, strict=True):
        old_score = {r.id: r.combined_score for r in part.targets}
        changed = sum(score != old_score[row_id] for row_id, _, _, score in rows)
        print(
            f'{part.table}: wrote {len(rows)} rows; combined_score changed on {changed}'
        )
    for path in chain.from_iterable(backups):
        print(f'  {path}')


def main(argv: list[str] | None = None) -> int:
    try:
        run(parse_args(argv))
    except Refusal as exc:
        print(f'REFUSED: {exc}', file=sys.stderr)
        return exc.code
    return 0


if __name__ == '__main__':
    sys.exit(main())
