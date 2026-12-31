"""Write api/__tests__/fixtures/lottery-streaming-parity.json: made-up prints and the fires the
study's `streaming_fires` (scripts/_cumvol_engine.py) gives on them.

api/__tests__/lottery-streaming-parity.test.ts holds the TypeScript detector's `streaming` mode to
those fires, and scripts/_lib/streaming-parity-cut.test.ts holds the parity run's print cut to the
`inCut` table. scripts/test_streaming_parity_fixture.py fails when the committed file is stale.

Each day's prints go through the study's own loader: written to a gzipped jsonl tape (the 14 slots
`load_ws_jsonl_day` reads) in a fresh temporary directory, read back and replayed. The fixture
holds every written line, before the loader's cut, so the TypeScript side meets the size-0 and
price-0 prints the loader drops. Every print is made up, and each chain keeps one open interest on
all of them, so the study's whole-day maximum is the running maximum. Run from the repo root:

    ml/.venv/Scripts/python scripts/gen_streaming_parity_fixture.py
    npx prettier --write api/__tests__/fixtures/lottery-streaming-parity.json
"""

from __future__ import annotations

import gzip
import json
import sys
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _cumvol_engine import Fire, cron_scan_ends, in_cut, load_ws_jsonl_day, streaming_fires  # noqa: E402
from lottery_detector_py import LOTTERY_EXTENDED_TICKERS, LOTTERY_V3_TICKERS  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / 'api' / '__tests__' / 'fixtures' / 'lottery-streaming-parity.json'
CT = ZoneInfo('America/Chicago')
FULL_DAY = date(2026, 11, 4)
HALF_DAY = date(2026, 11, 27)  # closes at 12:00 CT
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


@dataclass(frozen=True)
class Print:
    """One made-up print at a CT wall-clock time ('HH:MM:SS' or 'HH:MM:SS.mmm')."""

    at: str
    spot: float | None
    size: int = 25
    price: float = 1.0
    side: str = 'ask'
    iv: float | None = 0.5
    delta: float | None = 0.3
    gamma: float | None = 0.01


@dataclass(frozen=True)
class Chain:
    """One made-up contract, the open interest on all its prints, and the prints."""

    ticker: str
    cp: str
    strike: int
    expiry: date
    oi: int
    prints: list[Print]

    @property
    def chain_id(self) -> str:
        return f'{self.ticker}{self.expiry:%y%m%d}{self.cp}{self.strike * 1000:08d}'


def _burst(times: Sequence[str], spot: float | None, **fields) -> list[Print]:
    """One print at each of `times`, all alike."""
    return [Print(at, spot, **fields) for at in times]


def _every_10s(first: str, count: int = 5) -> list[str]:
    """`count` times 10 s apart from `first`."""
    start = datetime.combine(FULL_DAY, time.fromisoformat(first))
    return [(start + timedelta(seconds=10 * k)).strftime('%H:%M:%S.%f')[:-3] for k in range(count)]


def _full_day_chains() -> list[Chain]:
    """The chains of 2026-11-04: the scans run 08:25:16 to 15:05:16 CT, the reach from 08:18:16."""
    day = FULL_DAY
    later = date(2026, 11, 6)  # 2 DTE, for Mode B
    return [
        # A plain Mode A fire: the fifth print triggers, the sixth is its entry.
        Chain('SPY', 'C', 600, day, 1000, [
            *_burst(_every_10s('10:00:00'), 600.5),
            Print('10:00:50', 600.5, price=1.1, side='bid'),
        ]),
        # Prints before the first usable spot (null, then 0) carry the day count past 0.10, but
        # join neither the window nor its print count. The fifth print after them has no spot, so
        # it can't trigger and starts no cooldown.
        Chain('TSLA', 'P', 300, day, 1000, [
            Print('07:45:00', None, size=150),
            Print('08:00:00', 0.0, size=100),
            *_burst(['09:59:50', '09:59:55'], None, size=10),
            *_burst(_every_10s('10:00:00', 4), 302.0, size=10, delta=-0.3),
            Print('10:00:40', None, size=10, delta=-0.3),
            Print('10:00:50', 302.0, size=10, delta=-0.3),
            Print('10:01:00', 302.0, size=10, delta=-0.3, price=0.9),
        ]),
        # The reach's start: five gate-passing prints end 1 ms before it, so they neither fire nor
        # start a cooldown. The print exactly on it fires.
        Chain('QQQ', 'C', 500, day, 1000, [
            *_burst(['08:17:00', '08:17:20', '08:17:40', '08:18:00', '08:18:15.999'], 501.0),
            Print('08:18:16.000', 501.0, price=1.2),
            Print('08:18:30', 501.0, price=1.3),
        ]),
        # The reach's end: a trigger exactly on the last scan fires, and its entry is after it.
        Chain('IWM', 'P', 230, day, 400, [
            *_burst(_every_10s('15:04:36'), 229.0, size=12, delta=-0.3),
            Print('15:05:20', 229.0, size=12, delta=-0.3, price=0.7),
        ]),
        # Gate-passing prints after the reach: no fire.
        Chain('SOXL', 'C', 40, day, 200, _burst(_every_10s('15:05:17'), 40.2, size=10)),
        # Two fires exactly 5 min apart. The print 1 ms short of 5 min is still in the cooldown.
        Chain('MSTR', 'C', 400, day, 1000, [
            *_burst(_every_10s('10:30:00'), 401.0),
            *_burst(_every_10s('10:35:00', 4), 401.0),
            *_burst(['10:35:39.999', '10:35:40.000'], 401.0),
            Print('10:35:50', 401.0, price=1.4),
        ]),
        # Mode B. The 10:55:00 print gives the first fire's slice a spot of 170, out of the money
        # by more than 10%, so that fire is OUT_OF_UNIVERSE; it still holds the cooldown over the
        # second burst, whose slice would be in play. The 11:06 print fires once the cooldown is
        # over, on a slice whose first spot is 195. The 10:30 print's 195 is no slice's spot.
        Chain('NVDA', 'C', 200, later, 1000, [
            Print('10:30:00', 195.0),
            Print('10:55:00', 170.0, size=10),
            *_burst(_every_10s('11:00:00'), 195.0),
            *_burst(_every_10s('11:03:00'), 195.0),
            Print('11:06:00', 195.0),
            Print('11:06:10', 195.0, price=1.5),
        ]),
        # A size-0 and a price-0 print, before the trigger and again after it. Counted, either
        # would trigger early or be the entry.
        Chain('TQQQ', 'C', 80, day, 1000, [
            *_burst(_every_10s('12:00:00', 4), 81.0),
            Print('12:00:32', 81.0, size=0, price=9.99),
            Print('12:00:34', 81.0, price=0.0),
            Print('12:00:40', 81.0),
            Print('12:00:42', 81.0, size=0, price=9.99),
            Print('12:00:44', 81.0, price=0.0),
            Print('12:00:50', 81.0, price=1.3),
        ]),
        # The trigger is the chain's last print, so it is its own entry. One print has no IV,
        # delta or gamma: counted as 0 it would pull both means under their floors.
        Chain('SNOW', 'P', 200, day, 1000, [
            *_burst(_every_10s('13:00:00', 2), 201.0, iv=0.36, delta=-0.14),
            Print('13:00:20', 201.0, iv=None, delta=None, gamma=None),
            *_burst(_every_10s('13:00:30', 2), 201.0, iv=0.36, delta=-0.14),
        ]),
    ]  # fmt: skip


def _half_day_chains() -> list[Chain]:
    """The chains of 2026-11-27: the last scan is 12:05:16 CT."""
    day = HALF_DAY
    return [
        # The half day's end: a trigger exactly on the last scan fires.
        Chain('SPY', 'C', 600, day, 1000, [
            *_burst(_every_10s('12:04:36'), 600.5),
            Print('12:05:30', 600.5, price=1.1),
        ]),
        # Gate-passing prints a full day would take and a half day doesn't.
        Chain('QQQ', 'P', 500, day, 1000, _burst(_every_10s('12:06:00'), 501.0, delta=-0.3)),
    ]  # fmt: skip


def _exec_ms(day: date, at: str) -> int:
    moment = datetime.combine(day, time.fromisoformat(at), tzinfo=CT)
    return (moment - _EPOCH) // timedelta(milliseconds=1)


def _tape_lines(day: date, chains: list[Chain]) -> list[list]:
    """The day's lines in the loader's slot order, in time order (ties keep the chains' order)."""
    lines = [
        [
            chain.ticker, chain.chain_id, chain.cp, chain.strike, chain.expiry.isoformat(),
            _exec_ms(day, p.at), p.price, p.size, p.spot, p.side, p.iv, p.delta, p.gamma, chain.oi,
        ]
        for chain in chains
        for p in chain.prints
    ]  # fmt: skip
    return sorted(lines, key=lambda line: line[5])


def _build_day(day: date, chains: list[Chain], work_dir: Path) -> dict:
    lines = _tape_lines(day, chains)
    tape = work_dir / f'tape-{day.isoformat()}.jsonl.gz'
    with gzip.open(tape, 'wt', encoding='utf-8') as fh:
        fh.writelines(json.dumps(line) + '\n' for line in lines)

    scan_ends = cron_scan_ends(day)
    fires = streaming_fires(load_ws_jsonl_day(tape, day), scan_ends)
    return {
        'date': day.isoformat(),
        'scanEndsMs': scan_ends,
        'chains': [
            {
                'chain': chain.chain_id,
                'ticker': chain.ticker,
                'optionType': chain.cp,
                'strike': chain.strike,
                'expiry': chain.expiry.isoformat(),
                'dte': (chain.expiry - day).days,
                # [execMs, price, size, spot, iv, delta, gamma, oi, side]
                'prints': [
                    [*line[5:9], line[10], line[11], line[12], line[13], line[9]]
                    for line in lines
                    if line[1] == chain.chain_id
                ],
            }
            for chain in chains
        ],
        'fires': [fire_row(fire) for fire in fires],
    }


def fire_row(fire: Fire) -> dict:
    """A study fire as the fixture and the parity dump write one."""
    return {
        'chain': fire.chain,
        'triggerMs': fire.trigger_ms,
        'entryMs': fire.entry_ms,
        'entryPrice': fire.entry_price,
        'oi': fire.oi,
        # The study's `vol_to_oi_cum` is the day's count at the trigger / OI.
        'volToOiDay': fire.vol_to_oi_cum,
        'mode': fire.mode,
    }


def _in_cut_table() -> list[list]:
    """`in_cut` with nothing excluded, for every root of either list and every DTE from 0 to 4."""
    return [
        [root, dte, in_cut(root, dte, frozenset())]
        for root in sorted(LOTTERY_V3_TICKERS | LOTTERY_EXTENDED_TICKERS)
        for dte in range(5)
    ]


def build_fixture(work_dir: Path) -> dict:
    """The fixture as written today. The tapes it reads back are written into `work_dir`."""
    return {
        'inCut': _in_cut_table(),
        'days': [
            _build_day(FULL_DAY, _full_day_chains(), work_dir),
            _build_day(HALF_DAY, _half_day_chains(), work_dir),
        ],
    }


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='streaming-parity-') as work_dir:
        fixture = build_fixture(Path(work_dir))
    FIXTURE.write_text(json.dumps(fixture, indent=2) + '\n', encoding='utf-8', newline='\n')
    fires = sum(len(day['fires']) for day in fixture['days'])
    print(f'wrote {FIXTURE.relative_to(ROOT)}: {len(fixture["inCut"])} in_cut rows, {fires} fires')


if __name__ == '__main__':
    main()
