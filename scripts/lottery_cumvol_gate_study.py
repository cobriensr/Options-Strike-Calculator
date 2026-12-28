"""The Lottery Finder volume-gate study: replay the live fire cron over Full Tape days under four volume counters.

The cron's 7-minute window clips the volume it counts, so a contract that built its volume earlier in
the session can miss the cumulative gate. This script replays the cron over each day of the study under
four versions of that counter (window7, uw-volume, day-sum, streaming), prices each contract's first
fire under each entry rule, and writes one Parquet file a day. Its helpers are the engine
(_cumvol_engine.py), the pricing (_cumvol_pricing.py) and the statistics (_cumvol_stats.py).

    port-parity   check the Python port of the detector against three saved TypeScript replays
    ws-check      measure how the websocket rows live reads line up with the Full Tape (Tue-Fri, 15:00-18:00 CT)
    replay        replay Full Tape days under every version; resumable, one file per day
    fidelity      check that the replay's window7 version reproduces live's stored fires (Neon awake only)

Run it from the repo root with the ml venv, for example:

    ml/.venv/Scripts/python scripts/lottery_cumvol_gate_study.py replay --from 2026-12-01 --to 2026-12-24

Each run is recorded in the research ledger (ml/src/research_ledger). Exit codes: 0 done; 1 a day or a
check failed; 2 refused (usage, the clock, a missing prerequisite, no env file).
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import subprocess
import sys
import time
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime, timedelta
from datetime import date as Date
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent

# The run log (ml/src/research_ledger) records every run of this study. Appended, never put first,
# so a module of ml/src cannot shadow one of this folder's.
ML_SRC = REPO_ROOT / 'ml' / 'src'
if str(ML_SRC) not in sys.path:
    sys.path.append(str(ML_SRC))

from _cumvol_engine import (  # noqa: E402
    _ROOT_SQL,
    _TAPE_SPILL_DIR,
    ALL_VERSIONS,
    FRAME_DTYPES,
    RULES,
    SCAN_OFFSET_MS,
    STREAMING,
    _tape_connection,
    cron_scan_ends,
    load_tape_day,
    load_ws_jsonl_day,
    ms_time,
    occ_root,
    replay_day,
    side_from_tags,
    walk_windowed,
)
from _cumvol_pricing import KNOWN_AT_DELAY_MS  # noqa: E402
from _cumvol_stats import BOOTSTRAP_SEED  # noqa: E402
from _tape_reader import TapeReader, TapeReadError  # noqa: E402
from lottery_exit_study import (  # noqa: E402
    CT,
    NEON_AWAKE_FROM_HOUR,
    NEON_AWAKE_TO_HOUR,
    _connect_neon,
    frame_from_cursor,
    neon_is_awake,
    write_csv_atomic,
    write_json_atomic,
    write_parquet_atomic,
)
from research_ledger import research_run  # noqa: E402
from research_ledger.ledger import Run  # noqa: E402

STUDY = 'lottery-cumvol-gate'  # the slug in research_ledger.registry.STUDIES
STUDY_WINDOW = ('2026-09-08', '2026-12-24')
FIDELITY_WINDOW = ('2026-12-01', '2026-12-24')
PORT_PARITY_DAYS = ('2026-10-26', '2026-10-27', '2026-10-28')
DEFAULT_OUT_DIR = REPO_ROOT / 'docs' / 'tmp' / 'lottery-cumvol-gate'
DEFAULT_TAPES_DIR = REPO_ROOT / 'docs' / 'tmp' / 'lottery-tapes'
# The files whose bytes decide what a replayed day holds: the engine, the pricing, the port of the detector
# and the calendar that sets the cron's minutes. A day's file is current while their hash is the one it carries.
REPLAY_CODE = (
    'scripts/_cumvol_engine.py',
    'scripts/_cumvol_pricing.py',
    'scripts/lottery_detector_py.py',
    'uw-stream/src/market_calendar.py',
)

# replay-day.ts's own cron offset: its run at minute M stands at M + 17 s.
PORT_PARITY_OFFSET_MS = 17_000
# The minutes and sampled fires a check lists on screen; the json holds them all.
LISTED_MAX = 20
# 10-27 is the reference that decides: its log matches the saved replay-day.ts, and the other two files came
# from an earlier revision of it.
_REFERENCE_NOTE = 'reference from an earlier replay-day.ts; check 10-27 first'

# ws-check: it samples a landed session's first 15 minutes at 10:00 ET for the busiest SPY and QQQ 0 DTE
# contracts, reads their websocket rows (`ws_option_trades`, which keeps about three days) and joins them to
# the tape. It runs Tuesday to Friday between 15:00 and 18:00 CT: after the close, before Neon sleeps.
WS_SAMPLE_ROOTS = ('SPY', 'QQQ')
WS_CHAINS_PER_ROOT = 10
WS_SAMPLE_MINUTES = 15
WS_MAX_PROBES = 3  # the latest landed days it looks at for websocket rows
WS_CHECK_WEEKDAYS = (1, 2, 3, 4)  # Tuesday to Friday (Monday is 0)
WS_CHECK_HOURS = (15, 18)  # [from, to) CT
IDS_MATCH_MIN = 0.99  # the share of websocket ids found on the tape from which the ids are called matching
MISMATCH_TOLERANCE = 1e-4  # two numbers closer than this are the same

# fidelity: the replay's window7 against the fires live stored.
FIDELITY_BAR = 0.95  # the contract-day Jaccard from which the replay is called faithful
FIRE_KEY_TOLERANCE_MS = 1  # two fires of one contract are one fire when their trigger times are this close
FIRST_FIRE_TOLERANCE_MIN = 1  # a contract's first fire is found in the same minute, give or take this
ENTRY_PRICE_TOLERANCE = 0.005
LIVE_MAX_LAG_MIN = 30  # a stored fire is live's own when it was inserted within this of its trigger

_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_ET = ZoneInfo('America/New_York')


class MixedStamps(Exception):
    """The day files of one folder carry more than one stamp: they were not all replayed by the same code
    and settings, so their fires cannot be compared."""


# ── The day files ───────────────────────────────────────────────────────────


def day_path(out_dir: Path, day: str) -> Path:
    return out_dir / 'days' / f'{day}.parquet'


def meta_path(out_dir: Path, day: str) -> Path:
    return out_dir / 'days' / f'{day}.meta.json'


def no_tape_path(out_dir: Path, day: str) -> Path:
    return out_dir / 'days' / f'{day}.no-tape.json'


def replay_stamp(ws_check: Mapping[str, Any]) -> str:
    """A hash of the replay code's bytes, in the order of REPLAY_CODE, and of the two settings
    `ws-check` chose (`ms_mode` and `ids_match`). Each file goes in behind its length, so moving a byte from
    the end of one file to the start of the next changes the hash. The git sha and the run id are recorded
    in a day's meta but are not in the stamp: a docs-only commit must not force a re-replay."""
    digest = hashlib.sha256()
    for relative in REPLAY_CODE:
        body = (REPO_ROOT / relative).read_bytes()
        digest.update(len(body).to_bytes(8, 'big'))
        digest.update(body)
    digest.update(f'ms_mode={ws_check["ms_mode"]};ids_match={ws_check["ids_match"]}'.encode())
    return digest.hexdigest()


def _read_json_object(path: Path) -> dict[str, Any] | None:
    """The JSON object in `path`, or None when the file is missing, unreadable or not an object."""
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _calendar_days(first: Date, last: Date) -> list[Date]:
    """Every date from `first` to `last`, both included."""
    return [first + timedelta(days=n) for n in range((last - first).days + 1)]


def _is_session(day: Date) -> bool:
    """Whether the market is open on `day`. The calendar is the one the engine walks (uw-stream's), so a
    weekend and a holiday are not sessions."""
    return bool(cron_scan_ends(day, SCAN_OFFSET_MS))


def _trading_days(start: str, end: str) -> list[str]:
    """The open sessions from `start` to `end`, both included, as YYYY-MM-DD."""
    days = _calendar_days(Date.fromisoformat(start), Date.fromisoformat(end))
    return [day.isoformat() for day in days if _is_session(day)]


def _empty_fires() -> pd.DataFrame:
    return pd.DataFrame({column: pd.Series(dtype=kind) for column, kind in FRAME_DTYPES.items()})


def _is_current(out_dir: Path, day: str, stamp: str) -> bool:
    """Whether the day's files vouch for it: a meta with this stamp, and the Parquet it was written after."""
    meta = _read_json_object(meta_path(out_dir, day))
    return meta is not None and meta.get('stamp') == stamp and day_path(out_dir, day).is_file()


def read_days(
    out_dir: Path, window: tuple[str, str]
) -> tuple[pd.DataFrame, list[dict[str, Any]], list[str], list[str]]:
    """The replayed days of `window` (YYYY-MM-DD, both ends included): every fire, each day's meta, the
    trading days not replayed and the trading days with no tape.

    A trading day is replayed when it has a readable meta and its Parquet (the meta is written last). Else
    a `no-tape.json` marks it no tape; else it is not replayed. Raises MixedStamps when the metas of the
    replayed days do not all carry one stamp (a meta with none counts as a stamp of its own).
    """
    replayed: list[tuple[str, dict[str, Any]]] = []
    not_replayed: list[str] = []
    no_tape: list[str] = []
    for day in _trading_days(*window):
        meta = _read_json_object(meta_path(out_dir, day))
        if meta is not None and day_path(out_dir, day).is_file():
            replayed.append((day, meta))
        elif no_tape_path(out_dir, day).is_file():
            no_tape.append(day)
        else:
            not_replayed.append(day)
    by_stamp: dict[Any, list[str]] = {}
    for day, meta in replayed:
        by_stamp.setdefault(meta.get('stamp'), []).append(day)
    if len(by_stamp) > 1:
        shown = '; '.join(
            f'{"no stamp" if stamp is None else str(stamp)[:12]} on {", ".join(days[:3])}'
            f'{f" and {len(days) - 3} more" if len(days) > 3 else ""}'
            for stamp, days in by_stamp.items()
        )
        raise MixedStamps(f'the day files in {out_dir / "days"} carry {len(by_stamp)} stamps: {shown}')
    frames = [pd.read_parquet(day_path(out_dir, day)) for day, _ in replayed]
    fires = pd.concat(frames, ignore_index=True) if frames else _empty_fires()
    return fires, [meta for _, meta in replayed], not_replayed, no_tape


# ── port-parity ─────────────────────────────────────────────────────────────


def _iso_ms(ms: int) -> str:
    """Epoch milliseconds as the TS replay writes a time: ISO 8601 UTC with milliseconds and a Z."""
    return (_EPOCH + timedelta(milliseconds=ms)).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _parse_iso_ms(text: str) -> int:
    return (datetime.fromisoformat(text) - _EPOCH) // timedelta(milliseconds=1)


def _minute_label(ms: int) -> str:
    """The UTC clock minute of an instant, as `perRun` names its run minutes."""
    return (_EPOCH + timedelta(milliseconds=ms)).strftime('%H:%M')


def _compare_port_day(tapes_dir: Path, day_text: str) -> dict[str, Any]:
    """Walk one saved websocket tape through the port and compare it with `replay-<day>.json`: the
    total of stored fires, the new fires of each run minute, and the run minute in which each sampled
    fire was first stored. The reference holds counts and a sample, not every fire (so parity is these
    three)."""
    reference = json.loads((tapes_dir / f'replay-{day_text}.json').read_text(encoding='utf-8'))
    reference_fires = reference['summary']['replayFires']
    reference_by_minute = {entry['min']: entry['fires'] for entry in reference['perRun']}
    samples = reference['missingSample']

    day = Date.fromisoformat(day_text)
    frame = load_ws_jsonl_day(tapes_dir / f'tape-{day_text}.jsonl.gz', day)
    scan_ends = cron_scan_ends(day, PORT_PARITY_OFFSET_MS)
    fires = walk_windowed(frame, scan_ends, ('window7',))['window7']
    # The run minute each stored fire first appeared in: its scan's minute, 17 s before the scan.
    run_minute: dict[tuple[str, int], int] = {}
    for fire in fires:
        assert fire.scan_end_ms is not None  # walk_windowed sets it on every fire it returns
        run_minute[(fire.chain, fire.trigger_ms)] = fire.scan_end_ms - PORT_PARITY_OFFSET_MS
    port_by_minute = Counter(_minute_label(ms) for ms in run_minute.values())

    mismatched = [
        {'min': label, 'port': port_by_minute.get(label, 0), 'reference': reference_by_minute.get(label, 0)}
        for label in sorted(set(port_by_minute) | set(reference_by_minute))
        if port_by_minute.get(label, 0) != reference_by_minute.get(label, 0)
    ]
    sample_misses = []
    for sample in samples:
        stored = run_minute.get((sample['chain'], _parse_iso_ms(sample['t'])))
        if stored != _parse_iso_ms(sample['firstRunMin']):
            sample_misses.append(
                {
                    'chain': sample['chain'],
                    't': sample['t'],
                    'first_run_min': sample['firstRunMin'],
                    'port_first_run_min': None if stored is None else _iso_ms(stored),
                }
            )
    return {
        'port_fires': len(fires),
        'reference_fires': reference_fires,
        'minutes_checked': len(reference['perRun']),
        'mismatched_minutes': mismatched,
        'samples_checked': len(samples),
        'sample_misses': sample_misses,
        'ok': len(fires) == reference_fires and not mismatched and not sample_misses,
    }


def _print_port_day(day: str, result: Mapping[str, Any]) -> None:
    if result['ok']:
        print(
            f'{day} ok: {result["port_fires"]} fires, {result["minutes_checked"]} run minutes, '
            f'{result["samples_checked"]} sampled fires',
            flush=True,
        )
        return
    problems = []
    if result['port_fires'] != result['reference_fires']:
        problems.append(f'fires port={result["port_fires"]} reference={result["reference_fires"]}')
    if result['mismatched_minutes']:
        problems.append(f'{len(result["mismatched_minutes"])} run minutes differ')
    if result['sample_misses']:
        problems.append(f'{len(result["sample_misses"])} sampled fires not stored in their minute')
    print(f'{day} MISMATCH: {"; ".join(problems)}', flush=True)
    for entry in result['mismatched_minutes'][:LISTED_MAX]:
        print(f'  {entry["min"]} port={entry["port"]} reference={entry["reference"]}', flush=True)
    if len(result['mismatched_minutes']) > LISTED_MAX:
        print(f'  ... and {len(result["mismatched_minutes"]) - LISTED_MAX} more minutes', flush=True)
    for miss in result['sample_misses'][:LISTED_MAX]:
        print(
            f'  sample {miss["chain"]} t={miss["t"]}: reference run minute {miss["first_run_min"]}, '
            f'port {miss["port_first_run_min"] or "never stored it"}',
            flush=True,
        )
    if len(result['sample_misses']) > LISTED_MAX:
        print(f'  ... and {len(result["sample_misses"]) - LISTED_MAX} more samples', flush=True)


def run_port_parity(args: argparse.Namespace, run: Run) -> int:
    """Check the Python port against `replay-<day>.json` for each of PORT_PARITY_DAYS. Exit 1 on any
    mismatch or unreadable day, 2 when a tape or a reference file is missing. A check, so it declares no
    variants; its report, `port_parity.json`, is attached to the run, a mismatch included."""
    tapes_dir: Path = args.tapes_dir
    missing = [
        path.name
        for day in PORT_PARITY_DAYS
        for path in (tapes_dir / f'tape-{day}.jsonl.gz', tapes_dir / f'replay-{day}.json')
        if not path.is_file()
    ]
    if missing:
        print(f'port-parity needs these files in {tapes_dir}: {", ".join(missing)}', file=sys.stderr)
        return 2
    results: dict[str, dict[str, Any]] = {}
    for day in PORT_PARITY_DAYS:
        try:
            results[day] = _compare_port_day(tapes_dir, day)
        except Exception as exc:
            # The class only: a JSON or tape error's text can quote a line of the file.
            results[day] = {'error': type(exc).__name__, 'ok': False}
            print(f'{day} FAILED: {type(exc).__name__}', file=sys.stderr, flush=True)
            continue
        run.observe_dates([day])  # a day that could not be read has not been looked at
        _print_port_day(day, results[day])
    bad = [day for day, result in results.items() if not result['ok']]
    write_json_atomic({'days': results, 'ok': not bad}, args.out_dir / 'port_parity.json')
    run.attach(args.out_dir / 'port_parity.json')
    print(f'port-parity: {len(PORT_PARITY_DAYS) - len(bad)} of {len(PORT_PARITY_DAYS)} days match', flush=True)
    # A plain mismatch on the first or last day alone points at the reference before the port.
    deciding = PORT_PARITY_DAYS[1]
    if bad and deciding not in bad and all('error' not in results[day] for day in bad):
        print(_REFERENCE_NOTE, flush=True)
    return 1 if bad else 0


# ── replay ──────────────────────────────────────────────────────────────────


def _load_helpers() -> Any:
    """ml/src's anchor_backfill_extract, which owns the env file. Imported here, not at the top, only so
    that a command that never reads the env file (`port-parity`) does not import it. It is found through
    the ml/src entry appended to sys.path at the top of this file."""
    import anchor_backfill_extract

    return anchor_backfill_extract


def _read_ws_check(out_dir: Path) -> dict[str, Any] | None:
    """`ws_check.json` of `out_dir` when it holds the two settings a replay needs, else None."""
    ws_check = _read_json_object(out_dir / 'ws_check.json')
    if ws_check is None or ws_check.get('ms_mode') not in ('truncate', 'round'):
        return None
    if not isinstance(ws_check.get('ids_match'), bool):
        return None
    return ws_check


def _known_at_text(version: str, rule: str) -> str | None:
    """What an entry rule waits from, for the variant's params (None for the detector's own entry)."""
    delay = f'{KNOWN_AT_DELAY_MS // 1000} s'
    if rule == 'detector':
        return None
    if rule == 'cron':
        return f'first scanEnd ≥ trigger, + {delay}'
    return f'trigger + {delay}' if version == STREAMING else f'scanEnd + {delay}'


def _git_sha() -> str | None:
    try:
        done = subprocess.run(
            ['git', 'rev-parse', 'HEAD'], cwd=REPO_ROOT, capture_output=True, text=True, timeout=10, check=True
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout.strip() or None


def _wanted_days(args: argparse.Namespace) -> list[Date]:
    if args.dates is not None:
        return [Date.fromisoformat(text) for text in args.dates]
    return _calendar_days(Date.fromisoformat(args.from_date), Date.fromisoformat(args.to_date))


def _replay_one(
    args: argparse.Namespace,
    run: Run,
    reader: TapeReader,
    day: Date,
    stamp: str,
    ws_check: Mapping[str, Any],
    git_sha: str | None,
) -> tuple[dict[str, int], float]:
    """Fetch, load and replay one day and write its files: the removal of the old meta, the Parquet, then
    the new meta (a meta vouches for the Parquet beside it, so it goes last, and an old one must not
    outlive the Parquet it vouched for), then the removal of a stale no-tape marker. The day's cached
    tape is released however this ends. Returns the fires of each version and the seconds it took."""
    text = day.isoformat()
    started = time.monotonic()
    try:
        parquet = reader.fetch_day(day)
        if parquet is None:
            raise TapeReadError(f'{text}: the lake listed this day and then held no tape for it')
        run.observe_dates([text])
        frame = load_tape_day(parquet, day, ms_mode=ws_check['ms_mode'], ids_match=ws_check['ids_match'])
        fires = replay_day(frame, cron_scan_ends(day, SCAN_OFFSET_MS))
        meta_path(args.out_dir, text).unlink(missing_ok=True)
        write_parquet_atomic(fires, day_path(args.out_dir, text))
        counts = {version: int((fires['version'] == version).sum()) for version in ALL_VERSIONS}
        secs = round(time.monotonic() - started, 1)
        write_json_atomic(
            {
                'date': text,
                'stamp': stamp,
                'git_sha': git_sha,
                'run_id': run.run_id,
                'scan_offset_ms': SCAN_OFFSET_MS,
                'ms_mode': ws_check['ms_mode'],
                'ids_match': ws_check['ids_match'],
                'rows_read': frame.rows_read,
                'rows_kept': frame.rows_kept,
                'null_volume': frame.null_volume,
                'off_date_rows': frame.off_date_rows,
                'bad_size_rows': frame.bad_size_rows,
                'dup_id_rows': frame.dup_id_rows,
                'fires_by_version': counts,
                'secs': secs,
            },
            meta_path(args.out_dir, text),
        )
        no_tape_path(args.out_dir, text).unlink(missing_ok=True)
        return counts, secs
    finally:
        reader.release(day)


def _note_failure(failed: list[str], text: str, exc: Exception) -> None:
    """Count a day as failed and say so, by the exception's class only: a read error's text can hold the
    object key, a path or a connection detail."""
    failed.append(text)
    print(f'{text} FAILED: {type(exc).__name__}', file=sys.stderr, flush=True)


def _replay_days(
    args: argparse.Namespace,
    run: Run,
    reader: TapeReader,
    landed: set[Date],
    days: Sequence[Date],
    stamp: str,
    ws_check: Mapping[str, Any],
) -> int:
    for version in ALL_VERSIONS:
        for rule in RULES[version]:
            run.variant(
                f'gate={version}:entry={rule}',
                params={'version': version, 'entry': rule, 'known_at': _known_at_text(version, rule)},
            )
    git_sha = _git_sha()
    fires_total: Counter[str] = Counter()
    replayed = skipped = no_tape = 0
    failed: list[str] = []
    for day in days:
        text = day.isoformat()
        if _is_current(args.out_dir, text, stamp):
            skipped += 1
            print(f'{text} skipped (current)', flush=True)
        elif day not in landed:
            try:
                write_json_atomic(
                    {'date': text, 'checked_at': datetime.now(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')},
                    no_tape_path(args.out_dir, text),
                )
            except Exception as exc:
                _note_failure(failed, text, exc)
                continue
            no_tape += 1
            print(f'{text} no tape landed', flush=True)
        else:
            try:
                counts, secs = _replay_one(args, run, reader, day, stamp, ws_check, git_sha)
            except Exception as exc:
                _note_failure(failed, text, exc)
                continue
            replayed += 1
            fires_total.update(counts)
            fires = ' '.join(f'{version}={counts[version]}' for version in ALL_VERSIONS)
            print(f'{text} replayed {fires} secs={secs}', flush=True)
    run.metrics({'days_replayed': replayed, **{f'fires_{version}': fires_total[version] for version in ALL_VERSIONS}})
    print(f'replay: replayed={replayed} skipped={skipped} no_tape={no_tape} failed={len(failed)}', flush=True)
    if failed:
        print(f'failed days: {", ".join(failed)}', file=sys.stderr)
    return 1 if failed else 0


def run_replay(args: argparse.Namespace, run: Run) -> int:
    """Replay the open sessions of the range (or of `--dates`) that have a landed tape. Resumable: a day
    whose meta carries the current stamp is skipped. Exit 2 without a usable ws_check.json, an env file or
    R2 settings; 1 when R2 cannot be listed, the reader cannot clean its cache, or any day failed (the
    others are still replayed)."""
    ws_check = _read_ws_check(args.out_dir)
    if ws_check is None:
        print(
            f'no usable ws_check.json (ms_mode and ids_match) in {args.out_dir}: run ws-check first',
            file=sys.stderr,
        )
        return 2
    if _open_env_file(args) is None:
        return 2

    wanted = _wanted_days(args)
    days = [day for day in wanted if _is_session(day)]
    if args.dates is not None:
        for day in wanted:
            if day not in days:
                print(f'{day.isoformat()} is not a session: skipped', flush=True)
    return _with_landed_reader(
        args.out_dir,
        lambda reader, landed: _replay_days(args, run, reader, landed, days, replay_stamp(ws_check), ws_check),
    )


def _open_env_file(args: argparse.Namespace) -> tuple[Any, Path] | None:
    """The env-file helpers and the env file they resolved, with its variables loaded; None (said on stderr)
    when there is no env file."""
    helpers = _load_helpers()
    env_file = helpers.resolve_env_file(args.env_file)
    if env_file is None:
        print('no .env.local found; pass --env-file', file=sys.stderr)
        return None
    helpers.load_env_local(env_file)
    return helpers, env_file


def _with_landed_reader(out_dir: Path, work: Callable[[TapeReader, set[Date]], int]) -> int:
    """Build the tape reader on `out_dir`'s cache, list the days with a landed tape, run `work(reader,
    landed)` and close the reader however that ends. Exit 2 when R2 is not configured, 1 when the reader
    cannot be built or the listing fails or the reader cannot clean its cache; else `work`'s code. Every
    failure is said by its class only: the text of a read error can hold an object key."""
    try:
        reader = TapeReader.from_env(out_dir / 'tape-cache')
    except Exception as exc:
        print(f'R2 reader could not be built: {type(exc).__name__}', file=sys.stderr)
        # R2 settings that are missing are a missing prerequisite; any other failure is a failure.
        return 2 if isinstance(exc, TapeReadError) else 1
    try:
        try:
            landed = reader.landed_days()
        except Exception as exc:
            print(f'listing the landed tape days failed: {type(exc).__name__}', file=sys.stderr)
            code = 1
        else:
            code = work(reader, landed)
    finally:
        closed = _close_reader(reader)
    # A reader that could not clean its cache leaves tape files on disk: the run did not end clean.
    return code if closed else (code or 1)


def _close_reader(reader: TapeReader) -> bool:
    """Close the reader. False when it could not (say so, by class only)."""
    try:
        reader.close()
    except Exception as exc:
        print(f'closing the tape reader failed: {type(exc).__name__}', file=sys.stderr)
        return False
    return True


# ── ws-check ────────────────────────────────────────────────────────────────

_WS_PROBE_SQL = 'SELECT 1 AS present FROM ws_option_trades WHERE executed_at >= %s AND executed_at < %s LIMIT 1'
# The columns the cron reads, and the one volume a payload carries as text. Every row of the sample is read,
# the canceled and unpriced ones too: measure_ws_check drops them as the cron's own query does.
_WS_SAMPLE_SQL = (
    'SELECT ws_trade_id::text AS ws_trade_id, option_chain, executed_at, price, size, side, '
    'implied_volatility, delta, open_interest, underlying_price, canceled, '
    "raw_payload->>'volume' AS volume "
    'FROM ws_option_trades WHERE executed_at >= %s AND executed_at < %s AND option_chain = ANY(%s)'
)
# The tape's own rows of the sample window, padded by a second at each end: a websocket time rounded to the
# millisecond can sit just inside the window while its tape print sits just outside. Only the prints of the
# cron's own universe of the two roots count: not canceled, priced, 0 DTE.
_WS_ROOTS_SQL = ', '.join(f"'{root}'" for root in WS_SAMPLE_ROOTS)
_TAPE_SAMPLE_SQL = f"""
SELECT
    CAST(id AS VARCHAR) AS id,
    option_chain_id AS chain,
    epoch_us(executed_at) AS t_us,
    CAST(price AS DOUBLE) AS price,
    CAST(size AS DOUBLE) AS size,
    tags,
    CAST(implied_volatility AS DOUBLE) AS iv,
    CAST(delta AS DOUBLE) AS delta,
    CAST(open_interest AS DOUBLE) AS oi,
    CAST(underlying_price AS DOUBLE) AS spot,
    CAST(volume AS DOUBLE) AS volume
FROM read_parquet($tape)
WHERE {_ROOT_SQL} IN ({_WS_ROOTS_SQL})
  AND date_diff('day', CAST($day AS DATE), CAST(expiry AS DATE)) = 0
  AND price > 0
  AND NOT coalesce(try_cast(canceled AS BOOLEAN), false)
  AND epoch_us(executed_at) >= $lo
  AND epoch_us(executed_at) < $hi
"""
_MS_MODES = ('truncate', 'round')  # how the websocket cut a microsecond time to the millisecond
_MISMATCH_COLUMNS = {  # field: (the websocket column, the tape column)
    'price': ('price', 'price'),
    'size': ('size', 'size'),
    'iv': ('implied_volatility', 'iv'),
    'delta': ('delta', 'delta'),
    'oi': ('open_interest', 'oi'),
    'spot': ('underlying_price', 'spot'),
}


def _now_ct() -> datetime:
    """The clock the two Neon commands obey: now, in Central time."""
    return datetime.now(CT)


def _ws_check_open(now: datetime) -> bool:
    """Whether `ws-check` may run at `now` (an aware time): Tuesday to Friday, from 15:00 up to 18:00 CT."""
    local = now.astimezone(CT)
    return local.weekday() in WS_CHECK_WEEKDAYS and WS_CHECK_HOURS[0] <= local.hour < WS_CHECK_HOURS[1]


def _probe_days(landed: set[Date], today: Date) -> list[Date]:
    """The days `ws-check` looks at for websocket rows: the latest WS_MAX_PROBES landed days before `today`
    (today's tape has not landed), newest first. Older rows are pruned."""
    return sorted((day for day in landed if day < today), reverse=True)[:WS_MAX_PROBES]


def _sample_start(day: Date) -> datetime:
    return datetime(day.year, day.month, day.day, 10, 0, tzinfo=_ET)


def _epoch_us(stamps: pd.Series) -> np.ndarray:
    """A column of UTC timestamps as epoch microseconds."""
    return ((stamps - _EPOCH) // pd.Timedelta(microseconds=1)).to_numpy(dtype='int64')


def _read_tape_sample(parquet: Path, day: Date) -> pd.DataFrame:
    """The Full Tape's SPY and QQQ 0 DTE prints around the sample window of `day` (see _TAPE_SAMPLE_SQL):
    id, chain, t_us, price, size, tags, iv, delta, oi, spot, volume."""
    start = _sample_start(day)
    lo = (start - _EPOCH) // timedelta(microseconds=1) - 1_000_000
    hi = (start + timedelta(minutes=WS_SAMPLE_MINUTES) - _EPOCH) // timedelta(microseconds=1) + 1_000_000
    con = _tape_connection(parquet.parent / _TAPE_SPILL_DIR)
    try:
        return con.execute(
            _TAPE_SAMPLE_SQL, {'tape': str(parquet), 'day': day.isoformat(), 'lo': lo, 'hi': hi}
        ).df()
    finally:
        con.close()


def _pick_chains(tape: pd.DataFrame, lo_us: int, hi_us: int) -> list[str]:
    """The WS_CHAINS_PER_ROOT chains of each sampled root with the most prints in [lo_us, hi_us): the roots in
    WS_SAMPLE_ROOTS' order, each root's chains busiest first and, among equals, by contract id."""
    inside = tape[(tape['t_us'] >= lo_us) & (tape['t_us'] < hi_us)]
    prints = Counter(inside['chain'])
    picked: list[str] = []
    for root in WS_SAMPLE_ROOTS:
        of_root = sorted((chain for chain in prints if occ_root(chain) == root), key=lambda c: (-prints[c], c))
        picked += of_root[:WS_CHAINS_PER_ROOT]
    return picked


def _share(count: int, total: int) -> float:
    return count / total if total else 0.0


def _numbers(column: pd.Series) -> np.ndarray:
    """A column as floats, a missing or unreadable value as NaN."""
    return pd.to_numeric(column, errors='coerce').astype('float64').to_numpy()


def _differs(left: np.ndarray, right: np.ndarray) -> np.ndarray:
    """Where two columns of numbers differ: by more than MISMATCH_TOLERANCE, or by one of them being missing.
    A value missing on both sides is no difference."""
    missing_left, missing_right = np.isnan(left), np.isnan(right)
    far = np.abs(left - right) > MISMATCH_TOLERANCE  # False wherever one side is NaN
    return (missing_left ^ missing_right) | far


def _unique_matches(ws_keys: list[tuple], tape_keys: list[tuple]) -> list[tuple[int, int]]:
    """The (websocket row, tape row) pairs whose key is on one row of each side. A key held by two rows of
    either side tells nothing about which is which, so it pairs none."""
    on_ws = Counter(ws_keys)
    on_tape: defaultdict[tuple, list[int]] = defaultdict(list)
    for position, key in enumerate(tape_keys):
        on_tape[key].append(position)
    return [
        (row, on_tape[key][0]) for row, key in enumerate(ws_keys) if on_ws[key] == 1 and len(on_tape.get(key, ())) == 1
    ]


def _fallback_keys(chain: Any, ms: np.ndarray, price: np.ndarray, size: np.ndarray) -> list[tuple]:
    """Each row's (chain, millisecond, price in hundredths of a cent, size)."""
    return list(zip(chain, ms.tolist(), np.rint(price * 1e4).astype('int64').tolist(), size.tolist(), strict=True))


def measure_ws_check(ws: pd.DataFrame, tape: pd.DataFrame) -> dict[str, Any]:
    """How the websocket rows the live cron reads line up with the Full Tape's prints of the same contracts.

    `ws` is the sample query's frame, `tape` the tape sample's (see _read_tape_sample). The websocket rows
    kept are those the cron reads, `canceled = FALSE AND price > 0`. They are joined to the tape on the trade
    id (compared in lower case) when at least IDS_MATCH_MIN of them are on the tape. Else they are joined on
    (chain, millisecond, price, size), keeping only a key that is on exactly one row of each side, once with
    the websocket time taken as the tape's time truncated to the millisecond and once as rounded: the mode
    that pairs more rows is `ms_mode` (a tie is truncate). On the id join the shares of each mode are over the
    joined rows; on the fallback they are over the websocket rows. Mismatch shares are over the joined rows."""
    ws = ws[ws['canceled'].eq(False).fillna(False).astype(bool) & (ws['price'] > 0)].reset_index(drop=True)
    tape = tape.reset_index(drop=True)
    n_ws = len(ws)
    ws_ms = _epoch_us(ws['executed_at']) // 1000
    tape_us = tape['t_us'].to_numpy(dtype='int64')

    tape_position: dict[str, int] = {}
    for position, trade_id in enumerate(tape['id'].str.lower()):
        tape_position.setdefault(trade_id, position)  # a repeated id: the first print is the one
    ws_ids = list(ws['ws_trade_id'].str.lower())
    ids_match_share = _share(sum(trade_id in tape_position for trade_id in ws_ids), n_ws)
    ids_match = ids_match_share >= IDS_MATCH_MIN

    # The (websocket row, tape row) pairs each time mode would join, and how many of them hold its millisecond.
    if ids_match:
        join = 'id'
        by_id = [(row, tape_position[trade_id]) for row, trade_id in enumerate(ws_ids) if trade_id in tape_position]
        left = np.array([row for row, _ in by_id], dtype='int64')
        right = np.array([position for _, position in by_id], dtype='int64')
        pairs_of = {mode: by_id for mode in _MS_MODES}
        matches = {mode: int((ws_ms[left] == ms_time(tape_us[right], mode)).sum()) for mode in _MS_MODES}
        denominator = len(by_id)
    else:
        join = 'fallback'
        ws_keys = _fallback_keys(ws['option_chain'], ws_ms, _numbers(ws['price']), _numbers(ws['size']))
        pairs_of = {
            mode: _unique_matches(
                ws_keys,
                _fallback_keys(tape['chain'], ms_time(tape_us, mode), _numbers(tape['price']), _numbers(tape['size'])),
            )
            for mode in _MS_MODES
        }
        matches = {mode: len(pairs) for mode, pairs in pairs_of.items()}
        denominator = n_ws
    ms_mode = 'truncate' if matches['truncate'] >= matches['round'] else 'round'
    pairs = pairs_of[ms_mode]
    left = np.array([row for row, _ in pairs], dtype='int64')
    right = np.array([position for _, position in pairs], dtype='int64')
    n_joined = len(pairs)

    mismatch = {}
    for field, (ws_column, tape_column) in _MISMATCH_COLUMNS.items():
        differs = _differs(_numbers(ws[ws_column])[left], _numbers(tape[tape_column])[right])
        mismatch[field] = _share(int(differs.sum()), n_joined)
    ws_sides = list(ws['side'].iloc[left])
    tape_sides = [side_from_tags(tags if isinstance(tags, str) else None) for tags in tape['tags'].iloc[right]]
    mismatch['side'] = _share(sum(a != b for a, b in zip(ws_sides, tape_sides, strict=True)), n_joined)

    ws_volume = _numbers(ws['volume'])
    tape_volume = _numbers(tape['volume'])[right]
    equal_volume = ~np.isnan(ws_volume[left]) & ~np.isnan(tape_volume) & ~_differs(ws_volume[left], tape_volume)
    return {
        'n_ws_rows': n_ws,
        'n_joined': n_joined,
        'join': join,
        'ids_match_share': ids_match_share,
        'ids_match': ids_match,
        'volume_present_share': _share(int((~np.isnan(ws_volume)).sum()), n_ws),
        'volume_equal_share': _share(int(equal_volume.sum()), n_joined),
        'ms_trunc_share': _share(matches['truncate'], denominator),
        'ms_round_share': _share(matches['round'], denominator),
        'ms_mode': ms_mode,
        'mismatch': {field: mismatch[field] for field in (*_MISMATCH_COLUMNS, 'side')},
    }


def _probe_session(helpers: Any, env_file: Path, days: Sequence[Date]) -> Date | None:
    """The first of `days` (newest first) with a websocket row in the minute from 10:00 ET, or None. One
    read-only connection, closed at the end."""
    if not days:
        return None
    conn = _connect_neon(helpers, env_file)
    try:
        with conn.cursor() as cur:
            for day in days:
                start = _sample_start(day)
                cur.execute(_WS_PROBE_SQL, (start, start + timedelta(minutes=1)))
                if cur.fetchall():
                    return day
    finally:
        conn.close()
    return None


def _read_ws_sample(
    helpers: Any, env_file: Path, start: datetime, end: datetime, chains: list[str]
) -> pd.DataFrame:
    """The websocket rows of `chains` stored in [start, end), on a connection of their own that is closed
    at the end (the tape's download comes between the probe and this read, too long to hold one open)."""
    conn = _connect_neon(helpers, env_file)
    try:
        with conn.cursor() as cur:
            cur.execute(_WS_SAMPLE_SQL, (start, end, chains))
            return frame_from_cursor(cur)
    finally:
        conn.close()


def _print_ws_check(session: str, result: Mapping[str, Any]) -> None:
    print(
        f'ws-check {session}: {result["n_ws_rows"]} websocket rows, {result["n_joined"]} joined by '
        f'{result["join"]}; ids matching {result["ids_match_share"]:.4f}; time {result["ms_mode"]} '
        f'(truncated {result["ms_trunc_share"]:.4f}, rounded {result["ms_round_share"]:.4f}); volume present '
        f'{result["volume_present_share"]:.4f}, equal {result["volume_equal_share"]:.4f}',
        flush=True,
    )
    shown = ' '.join(f'{field}={share:.4f}' for field, share in result['mismatch'].items())
    print(f'mismatching shares: {shown}', flush=True)


def _ws_check_on_landed_days(
    args: argparse.Namespace, run: Run, env: tuple[Any, Path], reader: TapeReader, landed: set[Date]
) -> int:
    """`ws-check` once the reader is built and the landed days listed. Every failure is said by its class."""
    helpers, env_file = env
    today = _now_ct().date()
    days = _probe_days(landed, today)
    try:
        session = _probe_session(helpers, env_file, days)
    except Exception as exc:
        print(f'looking for websocket rows failed: {type(exc).__name__}', file=sys.stderr)
        return 1
    if session is None:
        print(
            f'no landed tape day before {today.isoformat()} has websocket rows (looked at {len(days)})',
            file=sys.stderr,
        )
        return 2
    text = session.isoformat()

    start = _sample_start(session)
    end = start + timedelta(minutes=WS_SAMPLE_MINUTES)
    try:
        parquet = reader.fetch_day(session)
        if parquet is None:
            raise TapeReadError(f'{text}: the lake listed this day and then held no tape for it')
        run.observe_dates([text])
        tape = _read_tape_sample(parquet, session)
    except Exception as exc:
        print(f'reading the tape of {text} failed: {type(exc).__name__}', file=sys.stderr)
        return 1
    finally:
        reader.release(session)
    chains = _pick_chains(
        tape, (start - _EPOCH) // timedelta(microseconds=1), (end - _EPOCH) // timedelta(microseconds=1)
    )
    if not chains:
        print(f'the tape of {text} has no SPY or QQQ 0 DTE prints in the sample window', file=sys.stderr)
        return 2
    tape = tape[tape['chain'].isin(chains)]

    try:
        ws = _read_ws_sample(helpers, env_file, start, end, chains)
    except Exception as exc:
        print(f'reading the websocket rows failed: {type(exc).__name__}', file=sys.stderr)
        return 1
    result = measure_ws_check(ws, tape)
    if result['n_ws_rows'] == 0:
        print(f'no websocket rows of the {len(chains)} sampled chains for {text}', file=sys.stderr)
        return 2
    if result['n_joined'] == 0:
        print(
            f'ws-check on {text} joined nothing: {result["n_ws_rows"]} websocket rows, none on the tape',
            file=sys.stderr,
        )
        return 1
    _print_ws_check(text, result)
    path = args.out_dir / 'ws_check.json'
    write_json_atomic({'session': text, 'chains': chains, **result, 'run_id': run.run_id}, path)
    run.attach(path)
    run.metrics({name: result[name] for name in _WS_METRICS})
    return 0


_WS_METRICS = (
    'n_ws_rows',
    'n_joined',
    'ids_match_share',
    'volume_present_share',
    'volume_equal_share',
    'ms_trunc_share',
    'ms_round_share',
)


def run_ws_check(args: argparse.Namespace, run: Run) -> int:
    """Measure how the websocket rows live reads line up with the Full Tape, on the newest landed day with
    websocket rows, and write `ws_check.json` (`ms_mode` and `ids_match` are what `replay` reads from it).
    Exit 2 outside the window (Tuesday to Friday, 15:00 to 18:00 CT), without an env file, R2 settings, a
    landed day with websocket rows, SPY or QQQ 0 DTE prints in the sample or websocket rows for them; 1 when
    a read fails or no websocket row joins the tape."""
    if not _ws_check_open(_now_ct()):
        print(
            f'ws-check runs Tuesday to Friday, from {WS_CHECK_HOURS[0]}:00 to {WS_CHECK_HOURS[1]}:00 CT',
            file=sys.stderr,
        )
        return 2
    env = _open_env_file(args)
    if env is None:
        return 2
    return _with_landed_reader(
        args.out_dir, lambda reader, landed: _ws_check_on_landed_days(args, run, env, reader, landed)
    )


# ── fidelity ────────────────────────────────────────────────────────────────

# The fires the live cron stored on a day. A row inserted later than LIVE_MAX_LAG_MIN after its trigger is a
# backfill, not live's own. The roots left out are the engine's INDEX_ROOTS and EXCLUDED_ROOTS (a test pins
# that they are the same), which the replay keeps out of its main group.
_FIRES_SQL = (
    'SELECT date, option_chain_id, trigger_time_ct, inserted_at, entry_price FROM lottery_finder_fires '
    f"WHERE date = %s AND inserted_at <= trigger_time_ct + INTERVAL '{LIVE_MAX_LAG_MIN} minutes' "
    "AND underlying_symbol NOT IN ('SPXW', 'NDXP', 'RUTW') ORDER BY id"
)
_FIDELITY_DAY_COLUMNS = ['date', 'jaccard', 'live', 'replay', 'both']


class BadRunsError(Exception):
    """The bad-runs file cannot be used. Its message says why, with no path in it."""


def _read_bad_runs(path: Path) -> set[str]:
    """The dates of a bad-runs CSV: the days live's cron is known to have run badly. It needs a `date`
    column of YYYY-MM-DD dates (other columns are ignored, a byte order mark and blank lines are fine). Raises
    BadRunsError, naming the line of a bad date or the class of a read error and never the path."""
    dates: set[str] = set()
    try:
        with path.open(encoding='utf-8-sig', newline='') as handle:
            reader = csv.DictReader(handle)
            if reader.fieldnames is None or 'date' not in [name.strip() for name in reader.fieldnames]:
                raise BadRunsError('the bad-runs file has no "date" column')
            reader.fieldnames = [name.strip() for name in reader.fieldnames]
            for row in reader:
                text = (row.get('date') or '').strip()
                try:
                    valid = Date.fromisoformat(text).isoformat() == text
                except ValueError:
                    valid = False
                if not valid:
                    raise BadRunsError(f'the bad-runs file, line {reader.line_num}: not a date (YYYY-MM-DD)')
                dates.add(text)
    except (OSError, UnicodeError, csv.Error) as exc:
        raise BadRunsError(f'the bad-runs file cannot be read ({type(exc).__name__})') from None
    return dates


def _match_keys(live_ms: Sequence[int], replay_ms: Sequence[int]) -> list[tuple[int, int]]:
    """Pair the fires of one contract on one day, by trigger time, one to one. Both lists are in time order.
    Each live fire in turn takes the nearest replay fire not yet taken within FIRE_KEY_TOLERANCE_MS (a tie
    goes to the earlier one). Returns (index into `live_ms`, index into `replay_ms`) pairs in live order."""
    free = set(range(len(replay_ms)))
    pairs: list[tuple[int, int]] = []
    for i, live in enumerate(live_ms):
        near = [j for j in free if abs(replay_ms[j] - live) <= FIRE_KEY_TOLERANCE_MS]
        if near:
            j = min(near, key=lambda k: (abs(replay_ms[k] - live), k))
            free.discard(j)
            pairs.append((i, j))
    return pairs


def _live_by_contract(frame: pd.DataFrame) -> dict[str, list[tuple[int, int, float]]]:
    """Live's stored fires of one day by contract: (trigger ms, inserted epoch us, entry price), in order."""
    by_contract: defaultdict[str, list[tuple[int, int, float]]] = defaultdict(list)
    if len(frame):
        triggers = (_epoch_us(frame['trigger_time_ct']) // 1000).tolist()
        inserted = _epoch_us(frame['inserted_at']).tolist()
        for chain, trigger, stamp, entry in zip(
            frame['option_chain_id'], triggers, inserted, frame['entry_price'].tolist(), strict=True
        ):
            by_contract[chain].append((trigger, stamp, entry))
    for fires in by_contract.values():
        fires.sort(key=lambda fire: fire[:2])
    return dict(by_contract)


def _replayed_by_contract(frame: pd.DataFrame) -> dict[str, list[tuple[int, int, float]]]:
    """The replay's fires of one day by contract: (trigger ms, scan-end ms, entry price), in order."""
    by_contract: defaultdict[str, list[tuple[int, int, float]]] = defaultdict(list)
    for chain, trigger, scan_end, entry in zip(
        frame['option_chain_id'],
        frame['trigger_ms'].tolist(),
        frame['scan_end_ms'].astype('int64').tolist(),
        frame['entry_price'].tolist(),
        strict=True,
    ):
        by_contract[chain].append((trigger, scan_end, entry))
    for fires in by_contract.values():
        fires.sort(key=lambda fire: fire[:2])
    return dict(by_contract)


def compare_fidelity(
    live_by_day: Mapping[str, pd.DataFrame], replay: pd.DataFrame, days: Sequence[str]
) -> dict[str, Any]:
    """Live's stored fires against the replay's window7 fires of the main group, over `days`.

    The contract-day Jaccard counts a contract once a day, and pools the days (their contracts, not the mean
    of the days' figures). The fires are then paired one to one by trigger time (`_match_keys`); of the
    paired fires `inserted_minus_scan_end_s` gives live's insert time against the replay's emitting scan, in
    seconds, and `entry_price_match_rate` how many entries are within ENTRY_PRICE_TOLERANCE. A contract both
    fired is also asked whether each side's earliest fire falls in the same minute, give or take
    FIRST_FIRE_TOLERANCE_MIN: live's minute is its insert time less the cron's scan offset, the replay's the
    scan's. A figure with nothing to count is None."""
    per_day: list[dict[str, Any]] = []
    both_total = union_total = live_fires = replay_fires = matched = 0
    lags: list[float] = []
    entry_ok: list[bool] = []
    first_within: list[bool] = []
    for day in days:
        live = _live_by_contract(live_by_day[day])
        replayed = _replayed_by_contract(replay[replay['date'] == day])
        both, union = live.keys() & replayed.keys(), live.keys() | replayed.keys()
        per_day.append(
            {
                'date': day,
                'jaccard': len(both) / len(union) if union else 1.0,
                'live': len(live),
                'replay': len(replayed),
                'both': len(both),
            }
        )
        both_total += len(both)
        union_total += len(union)
        live_fires += sum(map(len, live.values()))
        replay_fires += sum(map(len, replayed.values()))
        for chain in both:
            ours, theirs = live[chain], replayed[chain]
            for i, j in _match_keys([fire[0] for fire in ours], [fire[0] for fire in theirs]):
                matched += 1
                lags.append((ours[i][1] - theirs[j][1] * 1000) / 1e6)
                entry_ok.append(round(abs(ours[i][2] - theirs[j][2]), 6) <= ENTRY_PRICE_TOLERANCE)
            live_minute = (ours[0][1] // 1000 - SCAN_OFFSET_MS) // 60_000
            replay_minute = (theirs[0][1] - SCAN_OFFSET_MS) // 60_000
            first_within.append(abs(live_minute - replay_minute) <= FIRST_FIRE_TOLERANCE_MIN)
    jaccard = both_total / union_total if union_total else None
    fire_union = live_fires + replay_fires - matched
    quantiles = np.quantile(lags, [0.1, 0.5, 0.9]).tolist() if lags else [None, None, None]
    return {
        'per_day': per_day,
        'contract_day_jaccard': jaccard,
        'passed': jaccard is not None and jaccard >= FIDELITY_BAR,
        'fire_key_jaccard': matched / fire_union if fire_union else None,
        'inserted_minus_scan_end_s': dict(zip(('p10', 'median', 'p90'), quantiles, strict=True)),
        'first_fire_within_1min_share': sum(first_within) / len(first_within) if first_within else None,
        'entry_price_match_rate': sum(entry_ok) / len(entry_ok) if entry_ok else None,
    }


def _read_live_fires(helpers: Any, env_file: Path, day: str) -> pd.DataFrame:
    """The fires live stored on `day` (see _FIRES_SQL), on a read-only connection closed at the end."""
    conn = _connect_neon(helpers, env_file)
    try:
        with conn.cursor() as cur:
            cur.execute(_FIRES_SQL, (day,))
            return frame_from_cursor(cur)
    finally:
        conn.close()


def _say_neon_asleep(stopped_before: str | None) -> int:
    """Say that Neon sleeps (to stderr) and return the refusal code."""
    asleep = f'Neon sleeps from {NEON_AWAKE_TO_HOUR}:00 CT'
    if stopped_before is None:
        print(f'{asleep} to {NEON_AWAKE_FROM_HOUR:02d}:00 CT: run fidelity between them', file=sys.stderr)
    else:
        print(f'{asleep}: stopped before {stopped_before}', file=sys.stderr)
    return 2


def _fidelity_figure(value: float | None) -> str:
    return 'none' if value is None else f'{value:.4f}'


def run_fidelity(args: argparse.Namespace, run: Run) -> int:
    """Check that the replay's window7 version reproduces the fires live stored, over `--from` to `--to`,
    and write `fidelity.json` and `fidelity_days.csv`. It needs every trading day of the window replayed
    (or marked no tape) and a Neon that is awake: 05:00 to 18:00 CT, checked again before each day. A day
    in the `--bad-runs` file is read but left out of every figure. Exit 2 when it is refused (the clock,
    a bad-runs file it cannot use, mixed stamps, a day not replayed, no day left to compare, no env file);
    1 when a day file or a Neon read fails, writing nothing; else 0, a figure under FIDELITY_BAR included
    (`passed` says so)."""
    if not neon_is_awake(_now_ct()):
        return _say_neon_asleep(None)
    bad_dates: set[str] = set()
    if args.bad_runs is None:
        print('no --bad-runs file: every replayed day of the window is compared', flush=True)
    else:
        try:
            bad_dates = _read_bad_runs(args.bad_runs)
        except BadRunsError as exc:
            print(str(exc), file=sys.stderr)
            return 2

    window = (args.from_date, args.to_date)
    try:
        replayed_fires, metas, not_replayed, no_tape = read_days(args.out_dir, window)
    except MixedStamps as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except Exception as exc:
        print(f'reading the replayed days failed: {type(exc).__name__}', file=sys.stderr)
        return 1
    if not_replayed:
        print(
            f'these trading days have neither a day file nor a no-tape marker: {", ".join(not_replayed)}; '
            'run replay first',
            file=sys.stderr,
        )
        return 2
    skipped = {*no_tape}
    replayed_days = [day for day in _trading_days(*window) if day not in skipped]
    bad_days = sorted(bad_dates & set(replayed_days))
    if len(bad_dates) > len(bad_days):
        print(
            f'{len(bad_dates) - len(bad_days)} date(s) in the bad-runs file are not a replayed day of the '
            'window: ignored',
            flush=True,
        )
    compared = [day for day in replayed_days if day not in bad_days]
    if not compared:
        print('no replayed day is left to compare', file=sys.stderr)
        return 2
    env = _open_env_file(args)
    if env is None:
        return 2
    helpers, env_file = env

    live_by_day: dict[str, pd.DataFrame] = {}
    for day in replayed_days:
        if not neon_is_awake(_now_ct()):
            return _say_neon_asleep(day)
        try:
            live_by_day[day] = _read_live_fires(helpers, env_file, day)
        except Exception as exc:
            print(f'{day} FAILED: {type(exc).__name__}', file=sys.stderr, flush=True)
            return 1
        run.observe_dates([day])  # a bad day is read, though it is left out of the figure
        print(f'{day} read: {len(live_by_day[day])} stored fires', flush=True)

    main_window7 = replayed_fires[(replayed_fires['version'] == 'window7') & (replayed_fires['group'] == 'main')]
    figures = compare_fidelity(live_by_day, main_window7, compared)
    day_metas = [meta for day, meta in zip(replayed_days, metas, strict=True) if day in compared]
    for entry in figures['per_day']:
        print(
            f'{entry["date"]} jaccard={entry["jaccard"]:.4f} live={entry["live"]} replay={entry["replay"]} '
            f'both={entry["both"]}',
            flush=True,
        )
    stamps = {meta.get('stamp') for meta in day_metas}
    payload = {
        'window': list(window),
        'bad_days': bad_days,
        'no_tape_days': no_tape,
        'days': compared,
        'stamp': stamps.pop() if len(stamps) == 1 else None,
        'replay_run_ids': sorted({meta['run_id'] for meta in day_metas if meta.get('run_id')}),
        **figures,
        'run_id': run.run_id,
    }
    json_path, csv_path = args.out_dir / 'fidelity.json', args.out_dir / 'fidelity_days.csv'
    write_json_atomic(payload, json_path)
    write_csv_atomic(pd.DataFrame(figures['per_day'], columns=_FIDELITY_DAY_COLUMNS), csv_path)
    run.attach(json_path)
    run.attach(csv_path)
    run.metrics(
        {
            'days_compared': len(compared),
            'contract_day_jaccard': figures['contract_day_jaccard'],
            'fire_key_jaccard': figures['fire_key_jaccard'],
            'first_fire_within_1min_share': figures['first_fire_within_1min_share'],
            'entry_price_match_rate': figures['entry_price_match_rate'],
            'passed': figures['passed'],
        }
    )
    print(
        f'fidelity: contract-day Jaccard {_fidelity_figure(figures["contract_day_jaccard"])} over {len(compared)} '
        f'day(s), bar {FIDELITY_BAR}: {"passed" if figures["passed"] else "UNDER THE BAR"}; fire-key Jaccard '
        f'{_fidelity_figure(figures["fire_key_jaccard"])}, first fire in the same minute '
        f'{_fidelity_figure(figures["first_fire_within_1min_share"])}, entry price '
        f'{_fidelity_figure(figures["entry_price_match_rate"])}',
        flush=True,
    )
    return 0


# ── CLI ─────────────────────────────────────────────────────────────────────

_COMMANDS = {
    'port-parity': run_port_parity,
    'ws-check': run_ws_check,
    'replay': run_replay,
    'fidelity': run_fidelity,
}


def _study_date(text: str) -> str:
    """A YYYY-MM-DD date inside STUDY_WINDOW, as the text it came in."""
    try:
        if Date.fromisoformat(text).isoformat() != text:
            raise ValueError(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f'not a date (YYYY-MM-DD): {text}') from None
    first, last = STUDY_WINDOW
    if not first <= text <= last:
        raise argparse.ArgumentTypeError(f'{text} is outside the study window {first} to {last}')
    return text


def _build_parser() -> tuple[argparse.ArgumentParser, dict[str, argparse.ArgumentParser]]:
    """The parser and its subparsers by name. A subcommand is one more block here and one more entry in
    `_COMMANDS`."""
    parser = argparse.ArgumentParser(description=(__doc__ or '').split('\n')[0])
    parser.add_argument('--out-dir', type=Path, default=DEFAULT_OUT_DIR, help='the study folder')
    parser.add_argument('--env-file', help='path to .env.local (the R2 secrets)')
    commands = parser.add_subparsers(dest='command', required=True)
    subparsers: dict[str, argparse.ArgumentParser] = {}

    parity = commands.add_parser('port-parity', help='check the detector port against saved TypeScript replays')
    parity.add_argument(
        '--tapes-dir',
        type=Path,
        default=DEFAULT_TAPES_DIR,
        help='the folder of tape-<day>.jsonl.gz and replay-<day>.json files',
    )
    subparsers['port-parity'] = parity

    subparsers['ws-check'] = commands.add_parser(
        'ws-check', help='measure how the websocket rows live reads line up with the Full Tape'
    )

    replay = commands.add_parser('replay', help='replay Full Tape days under every version')
    replay.add_argument('--from', dest='from_date', type=_study_date, metavar='DATE', help='first day, YYYY-MM-DD')
    replay.add_argument('--to', dest='to_date', type=_study_date, metavar='DATE', help='last day, YYYY-MM-DD')
    replay.add_argument(
        '--dates', nargs='+', type=_study_date, metavar='DATE', help='the days to replay, instead of --from and --to'
    )
    subparsers['replay'] = replay

    fidelity = commands.add_parser(
        'fidelity', help="check that the replay's window7 reproduces live's stored fires"
    )
    fidelity.add_argument(
        '--from', dest='from_date', type=_study_date, metavar='DATE', required=True, help='first day, YYYY-MM-DD'
    )
    fidelity.add_argument(
        '--to', dest='to_date', type=_study_date, metavar='DATE', required=True, help='last day, YYYY-MM-DD'
    )
    fidelity.add_argument(
        '--bad-runs',
        type=Path,
        default=None,
        metavar='CSV',
        help='a CSV with a date column: days live ran badly, read but left out of the figures',
    )
    subparsers['fidelity'] = fidelity
    return parser, subparsers


def _check_window(parser: argparse.ArgumentParser, args: argparse.Namespace) -> None:
    """A usage error unless `args` holds a range or `--dates`, not both and not neither. `--dates` is
    put in order and made distinct, so its first and last are its bounds."""
    if args.dates is not None:
        if args.from_date is not None or args.to_date is not None:
            parser.error('--dates cannot be combined with --from or --to')
        args.dates = sorted(set(args.dates))
    elif args.from_date is None or args.to_date is None:
        parser.error('give --from and --to, or --dates')
    elif args.from_date > args.to_date:
        parser.error('--from is after --to')


def _parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser, subparsers = _build_parser()
    args = parser.parse_args(argv)
    if args.command == 'replay':
        _check_window(subparsers['replay'], args)
    elif args.command == 'fidelity' and args.from_date > args.to_date:
        subparsers['fidelity'].error('--from is after --to')
    return args


def _declared_window(args: argparse.Namespace) -> tuple[str | None, str | None]:
    """The dates the command's own arguments confine it to; (None, None) for `ws-check`, which has none.
    `fidelity` is confined to its `--from` and `--to`, as `replay` is to its range."""
    if args.command == 'port-parity':
        return PORT_PARITY_DAYS[0], PORT_PARITY_DAYS[-1]
    if args.command == 'ws-check':
        return None, None
    dates = getattr(args, 'dates', None)
    if dates:
        return dates[0], dates[-1]
    return args.from_date, args.to_date


def _seed(args: argparse.Namespace) -> int | None:
    """The report's bootstrap draws from a seeded generator; no other command draws."""
    return BOOTSTRAP_SEED if args.command == 'report' else None


def main(argv: Sequence[str] | None = None) -> int:
    args = _parse_args(argv)
    # What was typed: the arguments of the command, a folder as its text.
    params = {name: str(value) if isinstance(value, Path) else value for name, value in vars(args).items()}
    with research_run(STUDY, params=params, declared_window=_declared_window(args), seed=_seed(args)) as run:
        run.require_attachable_dir(args.out_dir)
        code = _COMMANDS[args.command](args, run)
        if code:
            run.mark_error('ExitCode', str(code))
    return code


if __name__ == '__main__':
    sys.exit(main())
