#!/bin/bash
# UserPromptSubmit hook — injects current market status (open/closed/pre-market).
#
# This is a 0DTE SPX trading tool. Knowing whether the market is currently open
# is ambient context that affects how to interpret analysis requests, what
# data is live vs stale, and which features are actionable right now.
#
# SPX regular session: 9:30 AM – 4:00 PM ET (8:30 AM – 3:00 PM CT), Mon–Fri.
# Holidays and half days come from src/data/marketHours.ts, the app's own NYSE
# calendar, so there is one list to keep current. The hook once had no
# calendar and reported Thanksgiving as open.
# MARKET_HOURS_NOW (ISO 8601) fixes the clock for the hook test
# (.claude/hooks/tests/market-hours.test.mjs).

set -euo pipefail

root="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
# Windows Python can't open a Git Bash path such as /f/dev/...
if command -v cygpath >/dev/null 2>&1; then root="$(cygpath -m "$root")"; fi
export MARKET_HOURS_CALENDAR="$root/src/data/marketHours.ts"

# -I (isolated): no cwd on sys.path. It also ignores PYTHONUTF8, so -X utf8
# keeps stdout UTF-8; without it the "—" below comes out as cp1252 byte 0x97.
# `|| true`: a missing python3 must not end the hook non-zero under set -e.
python3 -I -X utf8 - <<'EOF' || true
from datetime import datetime
import os
import re
import sys
import zoneinfo


DATE = r'(\d{4}-\d{2}-\d{2})'
# A line comment or a block comment, whichever starts first.
COMMENT = re.compile(r'//[^\n]*|/\*.*?\*/', re.S)


def block(src, name, ctor):
    """Entries of `export const <name> = new <ctor>([ ... ]);`, comments removed.

    The same extraction as uw-stream/tests/test_market_calendar.py. The block
    ends at the first `]);` at the start of a line, so a `])` in a comment or
    the `],` closing each Map entry can't end it early. The anchor on
    `export const` skips the header comment, which quotes these lines too.
    """
    m = re.search(rf'export const {name}\b[^=]*=\s*new {ctor}\(\[(.*?)^\]\);', src, re.S | re.M)
    if not m:
        raise ValueError(f'{name} not found')
    return COMMENT.sub('', m.group(1))


def read_entries(name, body, entry):
    """Every match of `entry`, once nothing but separators is left without them.

    An entry in any other shape (a named date or hour, a spread, a fractional
    hour, a backtick string) would otherwise be skipped, and the hook would
    report that holiday as open.
    """
    if re.sub(entry, '', body).strip(' \r\n\t,'):
        raise ValueError(f'{name} has an entry the hook cannot read')
    return re.findall(entry, body)


def load_calendar(path):
    """Full closures and early-close hours (ET) from marketHours.ts."""
    with open(path, encoding='utf-8') as f:
        src = f.read()
    closed_body = block(src, 'MARKET_CLOSED_DATES', 'Set')
    closed_dates = set(
        read_entries('MARKET_CLOSED_DATES', closed_body, rf"['\"]{DATE}['\"]")
    )
    early_body = block(src, 'EARLY_CLOSE_DATES', 'Map')
    pair = rf"\[\s*['\"]{DATE}['\"]\s*,\s*(\d+)\s*,?\s*\]"
    early_hours = {
        d: int(h) for d, h in read_entries('EARLY_CLOSE_DATES', early_body, pair)
    }
    if not closed_dates:
        raise ValueError('no closed dates')
    return closed_dates, early_hours


def clock(minutes, now):
    return now.replace(hour=minutes // 60, minute=minutes % 60).strftime('%I:%M %p').lstrip('0')


try:
    ct = zoneinfo.ZoneInfo('America/Chicago')
    override = os.environ.get('MARKET_HOURS_NOW')
    now = datetime.fromisoformat(override).astimezone(ct) if override else datetime.now(ct)
    wday = now.weekday()   # 0 = Monday, 6 = Sunday
    t = now.hour * 60 + now.minute   # minutes since midnight CT
    date = now.date().isoformat()

    note = ''
    try:
        closed_dates, early_hours = load_calendar(os.environ['MARKET_HOURS_CALENDAR'])
        last_year = max(int(d[:4]) for d in closed_dates)
        if now.year > last_year:
            note = f'holiday calendar ends {last_year}'
    except Exception:
        closed_dates, early_hours = set(), {}
        note = 'holiday calendar unavailable'

    # SPX session in CT: open 8:30, close 15:00 (12:00 on a half day).
    # The calendar holds ET close hours; CT is always one hour behind ET.
    OPEN = 8 * 60 + 30
    early_et = early_hours.get(date)
    CLOSE = (early_et - 1) * 60 if early_et else 15 * 60
    # e.g. "(120m to close, half day: closes 12:00 PM CT)" or
    # "(68m to close; holiday calendar unavailable)"
    tail = f', half day: closes {clock(CLOSE, now)} CT' if early_et else ''
    if note:
        tail += f'; {note}'

    if wday >= 5:
        status = 'CLOSED (weekend)'
    elif date in closed_dates:
        status = 'CLOSED (holiday)'
    elif t < OPEN:
        status = f'PRE-MARKET ({OPEN - t}m to open{tail})'
    elif t < CLOSE:
        status = f'OPEN ({CLOSE - t}m to close{tail})'
    else:
        status = 'AFTER HOURS'

    # %-I (unpadded hour) is glibc/BSD-only and raises on Windows; strip instead.
    time_str = now.strftime('%I:%M %p CT, %A').lstrip('0')
    print(f'Market: {status} — {time_str}')
except Exception:
    # Don't let a timezone error break every prompt
    sys.exit(0)
EOF

exit 0
