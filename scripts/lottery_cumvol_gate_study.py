"""The Lottery Finder volume-gate study: replay the live fire cron over Full Tape days under four volume counters.

The cron's 7-minute window clips the volume it counts, so a contract that built its volume earlier in
the session can miss the cumulative gate. This script replays the cron over each day of the study under
four versions of that counter (window7, uw-volume, day-sum, streaming), prices each contract's first
fire under each entry rule, and writes one Parquet file a day. Its helpers are the engine
(_cumvol_engine.py), the pricing (_cumvol_pricing.py) and the statistics (_cumvol_stats.py).

    port-parity   check the Python port of the detector against three saved TypeScript replays
    replay        replay Full Tape days under every version; resumable, one file per day

Run it from the repo root with the ml venv, for example:

    ml/.venv/Scripts/python scripts/lottery_cumvol_gate_study.py replay --from 2026-12-01 --to 2026-12-24

Each run is recorded in the research ledger (ml/src/research_ledger). Exit codes: 0 done; 1 a day or a
check failed; 2 refused (usage, a missing prerequisite, no env file).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from datetime import date as Date
from pathlib import Path
from typing import Any

import pandas as pd

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent

# The run log (ml/src/research_ledger) records every run of this study. Appended, never put first,
# so a module of ml/src cannot shadow one of this folder's.
ML_SRC = REPO_ROOT / 'ml' / 'src'
if str(ML_SRC) not in sys.path:
    sys.path.append(str(ML_SRC))

from _cumvol_engine import (  # noqa: E402
    ALL_VERSIONS,
    FRAME_DTYPES,
    RULES,
    SCAN_OFFSET_MS,
    STREAMING,
    cron_scan_ends,
    load_tape_day,
    load_ws_jsonl_day,
    replay_day,
    walk_windowed,
)
from _cumvol_pricing import KNOWN_AT_DELAY_MS  # noqa: E402
from _cumvol_stats import BOOTSTRAP_SEED  # noqa: E402
from _tape_reader import TapeReader, TapeReadError  # noqa: E402
from lottery_exit_study import write_json_atomic, write_parquet_atomic  # noqa: E402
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

_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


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
    helpers = _load_helpers()
    env_file = helpers.resolve_env_file(args.env_file)
    if env_file is None:
        print('no .env.local found; pass --env-file', file=sys.stderr)
        return 2
    helpers.load_env_local(env_file)

    wanted = _wanted_days(args)
    days = [day for day in wanted if _is_session(day)]
    if args.dates is not None:
        for day in wanted:
            if day not in days:
                print(f'{day.isoformat()} is not a session: skipped', flush=True)
    try:
        reader = TapeReader.from_env(args.out_dir / 'tape-cache')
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
            code = _replay_days(args, run, reader, landed, days, replay_stamp(ws_check), ws_check)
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


# ── CLI ─────────────────────────────────────────────────────────────────────

_COMMANDS = {'port-parity': run_port_parity, 'replay': run_replay}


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

    replay = commands.add_parser('replay', help='replay Full Tape days under every version')
    replay.add_argument('--from', dest='from_date', type=_study_date, metavar='DATE', help='first day, YYYY-MM-DD')
    replay.add_argument('--to', dest='to_date', type=_study_date, metavar='DATE', help='last day, YYYY-MM-DD')
    replay.add_argument(
        '--dates', nargs='+', type=_study_date, metavar='DATE', help='the days to replay, instead of --from and --to'
    )
    subparsers['replay'] = replay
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
    return args


def _declared_window(args: argparse.Namespace) -> tuple[str | None, str | None]:
    """The dates the command's own arguments confine it to; (None, None) for `ws-check`, which has none."""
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
