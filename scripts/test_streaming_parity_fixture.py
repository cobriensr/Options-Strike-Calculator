"""The committed streaming-parity fixture is what its generator writes today, and each made-up
chain in it does what it was built to do.

api/__tests__/lottery-streaming-parity.test.ts and scripts/_lib/streaming-parity-cut.test.ts read
the fixture, so a stale one would pin the TypeScript to old study behaviour. Run from the repo root:

    ml/.venv/Scripts/pytest scripts/test_streaming_parity_fixture.py -q
"""

from __future__ import annotations

import json
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))

import gen_streaming_parity_fixture as gen  # noqa: E402

CT = ZoneInfo('America/Chicago')

# Each fire's (trigger, entry) as CT wall-clock times, per day and ticker, worked by hand from the
# made-up prints. A ticker with no pair is built so that the study gives no fire.
EXPECTED = {
    '2026-11-04': {
        'SPY': [('10:00:40.000', '10:00:50.000')],
        'TSLA': [('10:00:50.000', '10:01:00.000')],
        'QQQ': [('08:18:16.000', '08:18:30.000')],
        'IWM': [('15:05:16.000', '15:05:20.000')],
        'SOXL': [],
        'MSTR': [('10:30:40.000', '10:35:00.000'), ('10:35:40.000', '10:35:50.000')],
        'NVDA': [('11:06:00.000', '11:06:10.000')],
        'TQQQ': [('12:00:40.000', '12:00:50.000')],
        'SNOW': [('13:00:40.000', '13:00:40.000')],
    },
    '2026-11-27': {
        'SPY': [('12:05:16.000', '12:05:30.000')],
        'QQQ': [],
    },
}


def _ct(ms: int) -> str:
    """Epoch milliseconds as a CT wall-clock time."""
    return datetime.fromtimestamp(ms / 1000, tz=CT).strftime('%H:%M:%S.%f')[:-3]


def test_fixture_is_current(tmp_path):
    committed = json.loads(gen.FIXTURE.read_text(encoding='utf-8'))
    # A round trip through JSON, so tuples compare as the lists the file holds.
    assert json.loads(json.dumps(gen.build_fixture(tmp_path))) == committed


def test_the_made_up_chains_exercise_their_cases(tmp_path):
    built = gen.build_fixture(tmp_path)
    found = {}
    for day in built['days']:
        ticker_of = {chain['chain']: chain['ticker'] for chain in day['chains']}
        fired: dict[str, list[tuple[str, str]]] = {ticker: [] for ticker in ticker_of.values()}
        for fire in day['fires']:
            fired[ticker_of[fire['chain']]].append((_ct(fire['triggerMs']), _ct(fire['entryMs'])))
        found[day['date']] = {ticker: sorted(pairs) for ticker, pairs in fired.items()}

    assert found == EXPECTED
