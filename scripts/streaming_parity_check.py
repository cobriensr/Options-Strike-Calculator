"""Compare the TypeScript streaming detector's fires on one saved websocket tape with the fires the
study's `streaming_fires` (scripts/_cumvol_engine.py) gives on the same tape. Run from the repo root:

    npx tsx scripts/streaming-parity-dump.ts <tape-YYYY-MM-DD.jsonl.gz> <ts.json>
    ml/.venv/Scripts/python scripts/streaming_parity_check.py --tape <tape> --ts <ts.json> --out-dir <dir>

The day comes from the tape's name. It prints the Jaccard of the two sets of fire keys (chain,
triggerMs), each difference, and the chains whose open interest changes during the day or starts
null. On those a difference is expected: the study takes the chain's largest open interest of the
day, the TypeScript the largest seen so far. It writes <dir>/parity-<date>.json and exits 0 when
both sides kept and dropped the same number of prints and the two sets are equal, every field of
every fire included, else 1.

Reads the tape and the dump, writes the report: no database, no .env file.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import date
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _cumvol_engine import DayFrame, cron_scan_ends, load_ws_jsonl_day, streaming_fires  # noqa: E402
from gen_streaming_parity_fixture import fire_row  # noqa: E402

# Compared on a fire both sides have. All are exact but the day's count / OI.
_FIELDS = ('entryMs', 'entryPrice', 'oi', 'volToOiDay', 'mode')
_VOL_TOLERANCE = 1e-12


def _by_key(fires: list[dict]) -> dict[tuple[str, int], dict]:
    """The fires keyed by (chain, triggerMs). Raises ValueError for a key listed twice."""
    keyed = {(fire['chain'], fire['triggerMs']): fire for fire in fires}
    if len(keyed) != len(fires):
        raise ValueError('a fire (chain, triggerMs) is listed twice')
    return keyed


def _differs(field: str, py: dict, ts: dict) -> bool:
    if field == 'volToOiDay':
        return abs(py[field] - ts[field]) > _VOL_TOLERANCE
    return py[field] != ts[field]


def compare_fire_sets(py: list[dict], ts: list[dict]) -> dict:
    """The study's fires against the TypeScript's: the Jaccard of their (chain, triggerMs) keys
    (1.0 for two empty sets), the fires only one side has, and each field that differs on a fire
    both have. Raises ValueError for a key one side lists twice."""
    py_by, ts_by = _by_key(py), _by_key(ts)
    both = py_by.keys() & ts_by.keys()
    either = py_by.keys() | ts_by.keys()
    return {
        'jaccard': len(both) / len(either) if either else 1.0,
        'py': len(py_by),
        'ts': len(ts_by),
        'both': len(both),
        'onlyPy': [py_by[key] for key in sorted(py_by.keys() - ts_by.keys())],
        'onlyTs': [ts_by[key] for key in sorted(ts_by.keys() - py_by.keys())],
        'fieldDiffs': [
            {'chain': key[0], 'triggerMs': key[1], 'field': field, 'py': py_by[key][field], 'ts': ts_by[key][field]}
            for key in sorted(both)
            for field in _FIELDS
            if _differs(field, py_by[key], ts_by[key])
        ],
    }


def varying_oi_chains(frame: DayFrame) -> list[str]:
    """The chains whose open interest changes during the day or starts null, sorted by id."""
    return sorted(
        chain.chain
        for chain in frame.chains.values()
        if np.isnan(chain.oi[0]) or len(np.unique(chain.oi[~np.isnan(chain.oi)])) > 1
    )


def tape_day(tape: Path) -> date:
    """The session day in a tape's file name. Raises ValueError for a name without one."""
    match = re.search(r'\d{4}-\d{2}-\d{2}', tape.name)
    if match is None:
        raise ValueError(f'no date in the tape name: {tape.name}')
    return date.fromisoformat(match.group(0))


def _print(report: dict) -> None:
    py_rows, ts_rows = report['loader']['python'], report['loader']['ts']
    print(f'{report["date"]}: jaccard {report["jaccard"]:.6f}')
    print(f'  fires: python {report["py"]}, ts {report["ts"]}, both {report["both"]}')
    print(f'  prints: python {py_rows}, ts {ts_rows}{"" if py_rows == ts_rows else "  <- DIFFERENT CUT"}')
    print(f'  chains whose OI changes or starts null: {len(report["varyingOiChains"])} of {report["chains"]} chains')
    varying = set(report['varyingOiChains'])

    def note(chain: str) -> str:
        return ' (open interest varies)' if chain in varying else ''

    for side, fires in (('only python', report['onlyPy']), ('only ts', report['onlyTs'])):
        for fire in fires:
            print(f'  {side}: {fire["chain"]} {fire["triggerMs"]}{note(fire["chain"])}')
    for diff in report['fieldDiffs']:
        print(
            f'  {diff["chain"]} {diff["triggerMs"]} {diff["field"]}: '
            f'python {diff["py"]}, ts {diff["ts"]}{note(diff["chain"])}'
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Compare the TypeScript streaming fires with the study.')
    parser.add_argument('--tape', type=Path, required=True, help='tape-YYYY-MM-DD.jsonl.gz')
    parser.add_argument('--ts', type=Path, required=True, help="streaming-parity-dump.ts's output")
    parser.add_argument('--out-dir', type=Path, required=True)
    args = parser.parse_args(argv)

    day = tape_day(args.tape)
    dumped = json.loads(args.ts.read_text(encoding='utf-8'))
    if dumped['date'] != day.isoformat():
        raise ValueError(f'the dump is of {dumped["date"]}, the tape of {day.isoformat()}')

    frame = load_ws_jsonl_day(args.tape, day)
    py = [fire_row(fire) for fire in streaming_fires(frame, cron_scan_ends(day))]
    report = {
        'date': day.isoformat(),
        'chains': len(frame.chains),
        'varyingOiChains': varying_oi_chains(frame),
        # What each side kept and dropped of the tape. A difference means the dump's cut drifted.
        'loader': {
            'python': {
                'rowsKept': frame.rows_kept,
                'badSizeRows': frame.bad_size_rows,
                'offDateRows': frame.off_date_rows,
            },
            'ts': {name: dumped[name] for name in ('rowsKept', 'badSizeRows', 'offDateRows')},
        },
        **compare_fire_sets(py, dumped['fires']),
    }
    args.out_dir.mkdir(parents=True, exist_ok=True)
    out = args.out_dir / f'parity-{day.isoformat()}.json'
    out.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    _print(report)
    # Equal fires prove nothing if the two sides did not read the same prints.
    different_cut = report['loader']['python'] != report['loader']['ts']
    return 1 if different_cut or report['onlyPy'] or report['onlyTs'] or report['fieldDiffs'] else 0


if __name__ == '__main__':
    sys.exit(main())
