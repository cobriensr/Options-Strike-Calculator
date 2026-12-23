// SessionStart reminder for the weekly review. Prints one line when the newest report
// under docs/tmp/weekly-review/<date>/report.md is more than 7 days old, or when there is
// none; prints nothing otherwise. SessionStart stdout reaches the model, so the line
// tells it to mention the review once and not to start it.
//
//   node .claude/scripts/weekly-review/reminder.mjs [--dir <weekly-review folder>] [--now <ISO>]
//
// The line offers /weekly-review, a skill that is not published, so it prints nothing in a
// checkout that has no .claude/skills/weekly-review/SKILL.md: a fresh clone and a git
// worktree have nothing to offer. Where the skill exists the behaviour is as above.
//
// It runs at every session start, so it reads a folder listing, the date of each report and
// the date of that one skill file, and nothing else: no transcripts, no other modules
// (built-ins only, to start fast), and no writes. It exits 0 in every case, including an
// unreadable folder or bad arguments: a reminder must never be the reason a session fails
// to start.
//
// "Newest" is by the report file's modification time, across every folder named for a real
// date (2026-11-05, not 2026-99-99 or 2026-11-05-rerun) that holds a report.md that is a
// file. Not by folder name: a re-run into an older folder rewrites its report, and that is
// the newest report. The message names the folder of that report.

import { readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const STALE_DAYS = 7;
const DAY_MS = 86_400_000;
const DATED = /^(\d{4})-(\d{2})-(\d{2})$/; // the shape; isRealDate() checks it is a date
const PREFIX = 'Weekly review reminder for the owner:';

/** True for a folder name that is a real calendar date: it survives a round trip through Date (2026-02-30 comes back as 2026-03-02). */
function isRealDate(name) {
  const m = DATED.exec(name);
  if (!m) return false;
  const [, y, mo, d] = m;
  return (
    new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)))
      .toISOString()
      .slice(0, 10) === `${y}-${mo}-${d}`
  );
}

/** The report with the newest modification time, as { name, mtimeMs }; null when there is none or no folder. Anything else that goes wrong throws. */
function newestReport(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  let newest = null;
  for (const name of names.filter(isRealDate)) {
    try {
      const stat = statSync(join(dir, name, 'report.md'));
      if (stat.isFile() && (newest === null || stat.mtimeMs > newest.mtimeMs))
        newest = { name, mtimeMs: stat.mtimeMs };
    } catch {
      // no report in that folder: it does not count
    }
  }
  return newest;
}

/** True when the checkout holds the skill the line offers: a file at .claude/skills/weekly-review/SKILL.md. */
function hasSkill(checkout) {
  try {
    return statSync(
      join(checkout, '.claude', 'skills', 'weekly-review', 'SKILL.md'),
    ).isFile();
  } catch {
    return false;
  }
}

function main() {
  const { values } = parseArgs({
    options: { dir: { type: 'string' }, now: { type: 'string' } },
    strict: false,
  });
  const checkout = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
  );
  if (!hasSkill(checkout)) return;
  const dir =
    typeof values.dir === 'string'
      ? resolve(values.dir)
      : join(checkout, 'docs', 'tmp', 'weekly-review');
  const parsed =
    typeof values.now === 'string' ? Date.parse(values.now) : Number.NaN;
  const now = Number.isFinite(parsed) ? parsed : Date.now();

  const newest = newestReport(dir);
  if (!newest) {
    console.log(
      `${PREFIX} no report exists yet. Mention it once and offer /weekly-review; do not start it unasked.`,
    );
    return;
  }
  const age = now - newest.mtimeMs;
  if (age > STALE_DAYS * DAY_MS) {
    console.log(
      `${PREFIX} the last report is ${Math.floor(age / DAY_MS)} days old (folder ${newest.name}). Mention it once, near the start, and offer /weekly-review; do not start it unasked.`,
    );
  }
}

try {
  main();
} catch {
  // an unreadable folder or anything unexpected: say nothing rather than fail the session start
}
process.exitCode = 0;
