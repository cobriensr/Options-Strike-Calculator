// Backup freshness for strike_exposures: is every trading day in the table also a file in R2?
//
// It runs the backup script's own read-only `status` command and reads what it prints. Nothing else: the
// script loads .env.local and talks to the database and R2 itself, so this tool never reads an env file or
// an environment value, and it never runs any other command of the script (export, verify, restore).
// Like lib/ci.mjs it never throws: a process that cannot start, exits non-zero, times out or prints something
// this file cannot read becomes a failed result with the reason. A failure is never turned into "ok".
//
// Production reads are kept clear of weekdays 13:00-23:00 UTC (the script's own usage note says to run it outside
// that window, and the 22:20-22:50 UTC rollup must not be competed with). Inside it the process is not started:
// the result is NOT_RUN, which is neither ok nor failed and does not make the run exit 3. The caller passes the
// clock as the check starts; the gate looks at that one moment, not at the run of up to STATUS_TIMEOUT_MS after it.
//
// What `status` prints (scripts/strike_exposures_backup.py, `_status`):
//   counting: every day (status)
//   database days: 100 (2026-01-05 to 2026-11-11)
//   exported days: 100
//   missing: 0                    or  missing: 2 (2026-11-05, 2026-11-06)
//   stale: 0                      or  stale: 1 (2026-11-03)
//   high-water id: 1000000
// A date list comes from `format_dates` (scripts/_cli_paths.py). It does NOT compress ranges: up to six dates
// are listed in full, and past six only the first three and the last three, around an ellipsis, so the count in
// front of the list is the number to trust. The two shapes do not overlap: a plain list of seven or more dates, or
// an ellipsis list with a count of six or fewer, is a shape the script never prints and fails the check. The
// ellipsis is U+2026 and only that, and only between the third and fourth date: the script is started with
// `-X utf8`, so a Windows pipe does not write it as a code-page byte (0x85, which read as UTF-8 is U+FFFD). Any
// other mark, an ellipsis anywhere else, a range or a word in a list is output this file does not know, and fails
// the check loudly.
//
// The verdict:
//   ok       missing 0 and stale 0 (an empty table with no files in R2 included).
//   pending  the only missing day is the newest database day: tonight's export covers it. Still ok.
//   failed   any other missing day, any stale day, an empty table while R2 holds files, or a status run that
//            could not be run or read.
//   not-run  inside the keep-clear window; see above.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { excerpt } from './redact.mjs';

/**
 * `status` counts every day in the database. With the flags of `statusCommand()` it took 53 s on 2026-11-13. A run on
 * 2026-11-12 took 58 s through a different hand launcher: the same `status` command, so it bounds the time and says
 * nothing about these flags.
 */
const STATUS_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TAIL = 'Do not read this as a quiet week.';

/** What a review holds when the check was switched off (`--no-backup`) or a library caller gave none. */
export const NOT_REQUESTED = Object.freeze({
  checked: false,
  verdict: null,
  note: 'Backup check was not requested (`--no-backup`)',
});

/** What a review holds when the check was held back by the keep-clear window. Neither ok nor failed. */
export const NOT_RUN = Object.freeze({
  checked: false,
  verdict: 'not-run',
  note: 'Backup check not run: weekdays 13:00–23:00 UTC are kept clear of production reads. Re-run the review after 23:00 UTC or on a weekend',
});

/**
 * The command, relative to the repo root: the venv's python, the script, and `status`. Python is the venv's because
 * that is the interpreter with psycopg2, boto3 and pyarrow. The flags: -E ignores PYTHON* variables and -s the user
 * site (so what is installed is what runs), and -X utf8 makes the output UTF-8 whatever the console code page. Not -I:
 * it implies -P, which drops the script's own folder from sys.path, so `from _cli_paths import ...` fails.
 */
export function statusCommand() {
  const python =
    process.platform === 'win32'
      ? 'ml/.venv/Scripts/python.exe'
      : 'ml/.venv/bin/python';
  return {
    command: python,
    args: [
      '-E',
      '-s',
      '-X',
      'utf8',
      'scripts/strike_exposures_backup.py',
      'status',
    ],
  };
}

// ---- the keep-clear window ------------------------------------------------------------------------------

const KEEP_CLEAR_FROM_MINUTE = 13 * 60;
const KEEP_CLEAR_TO_MINUTE = 23 * 60;

/** True on a weekday (UTC) from 13:00 up to, not including, 23:00 UTC. Holidays are not modelled. */
export function inKeepClearWindow(now) {
  const when = new Date(now);
  const weekday = when.getUTCDay(); // 0 is Sunday, 6 is Saturday
  if (weekday === 0 || weekday === 6) return false;
  const minute = when.getUTCHours() * 60 + when.getUTCMinutes();
  return minute >= KEEP_CLEAR_FROM_MINUTE && minute < KEEP_CLEAR_TO_MINUTE;
}

// ---- reading the output ---------------------------------------------------------------------------------

const DAY = /\d{4}-\d{2}-\d{2}/g;
// The two shapes format_dates (scripts/_cli_paths.py) prints, exactly: every date, or three dates, U+2026, three dates.
const D = '\\d{4}-\\d{2}-\\d{2}';
const PLAIN_LIST = new RegExp(`^${D}(?:, ${D})*$`);
const ELIDED_LIST = new RegExp(`^${D}, ${D}, ${D} … ${D}, ${D}, ${D}$`);
const SHOWN_WHEN_ELIDED = 6; // format_dates lists up to 6 in full; past 6 it keeps 3 at each end around the ellipsis

const cut = (text, max = 80) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

function isCalendarDay(text) {
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

function oneLine(lines, key, { required = true } = {}) {
  const found = lines.filter((line) => line.startsWith(`${key}:`));
  if (found.length > 1)
    throw new Error(`the "${key}" line appears ${found.length} times`);
  if (found.length === 0 && required) throw new Error(`no ${key} line`);
  return found[0] ?? null;
}

function numberFrom(match, line) {
  const n = Number(match);
  if (!Number.isSafeInteger(n))
    throw new Error(`cannot read the line "${cut(line)}"`);
  return n;
}

/** `missing: N` or `missing: N (dates)`; the dates are checked against the count and the ellipsis rule. */
function readDays(line, name) {
  const m = /^[a-z]+: (\d+)(?: \((.*)\))?$/.exec(line);
  if (!m) throw new Error(`cannot read the line "${cut(line)}"`);
  const count = numberFrom(m[1], line);
  const list = m[2];
  if (list === undefined) {
    if (count !== 0)
      throw new Error(`the ${name} line has a count of ${count} and no dates`);
    return { count: 0, dates: [], elided: false };
  }
  if (count === 0)
    throw new Error(`the ${name} line has a count of 0 and a list`);
  // U+2026 and nothing else, and only where format_dates puts it: after the third date, with three dates after it.
  const elided = list.includes('…');
  if (elided && !ELIDED_LIST.test(list))
    throw new Error(
      `the ${name} list has an ellipsis that is not between three dates and three dates: "${cut(list)}"`,
    );
  if (!elided && !PLAIN_LIST.test(list))
    throw new Error(
      `the ${name} list holds something that is not a date: "${cut(list)}"`,
    );
  const dates = list.match(DAY);
  if (!dates.every(isCalendarDay))
    throw new Error(
      `the ${name} list holds a date that is not a calendar day: "${cut(list)}"`,
    );
  // The shapes do not overlap: up to SHOWN_WHEN_ELIDED dates are listed in full, and an ellipsis list is only for more.
  if (elided && count <= SHOWN_WHEN_ELIDED) {
    throw new Error(
      `the ${name} line counts ${count} and lists ${dates.length} dates around an ellipsis, but the script elides only past ${SHOWN_WHEN_ELIDED}`,
    );
  }
  if (!elided && dates.length !== count) {
    throw new Error(
      `the ${name} line counts ${count} and lists ${dates.length} date(s)`,
    );
  }
  if (!elided && count > SHOWN_WHEN_ELIDED) {
    throw new Error(
      `the ${name} line counts ${count} and lists every date, but the script lists in full only up to ${SHOWN_WHEN_ELIDED}`,
    );
  }
  return { count, dates, elided };
}

/**
 * The figures in `status` output. Throws an Error that says which line is wrong when the text is not exactly
 * what the script prints: a line missing or repeated, a count that is not a number, a date list that does not
 * match its count, a date outside the days in the database. Lines it does not know are ignored.
 */
export function readStatus(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  const counting = oneLine(lines, 'counting', { required: false });

  const dbLine = oneLine(lines, 'database days');
  const db =
    /^database days: (\d+)(?: \((\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\))?$/.exec(
      dbLine,
    );
  if (!db) throw new Error(`cannot read the line "${cut(dbLine)}"`);
  const databaseDays = numberFrom(db[1], dbLine);
  const [firstDay, lastDay] = [db[2] ?? null, db[3] ?? null];
  if (databaseDays > 0 !== (firstDay !== null))
    throw new Error(
      `the database days line ${firstDay ? 'has dates and no days' : 'has days and no dates'}`,
    );
  if (
    firstDay &&
    (!isCalendarDay(firstDay) || !isCalendarDay(lastDay) || firstDay > lastDay)
  )
    throw new Error(
      `the database days span is not a calendar range: "${cut(dbLine)}"`,
    );

  const exportedLine = oneLine(lines, 'exported days');
  const exp = /^exported days: (\d+)$/.exec(exportedLine);
  if (!exp) throw new Error(`cannot read the line "${cut(exportedLine)}"`);

  const missing = readDays(oneLine(lines, 'missing'), 'missing');
  const stale = readDays(oneLine(lines, 'stale'), 'stale');

  const hwLine = oneLine(lines, 'high-water id');
  const hw = /^high-water id: (\d+)$/.exec(hwLine);
  if (!hw) throw new Error(`cannot read the line "${cut(hwLine)}"`);

  for (const [name, list] of [
    ['missing', missing],
    ['stale', stale],
  ]) {
    if (list.count > databaseDays)
      throw new Error(
        `${list.count} ${name} days but only ${databaseDays} days in the database`,
      );
    for (const day of list.dates) {
      if (day < firstDay || day > lastDay)
        throw new Error(
          `a ${name} day, ${day}, is outside the database days ${firstDay} to ${lastDay}`,
        );
    }
  }

  return {
    counting:
      counting === null
        ? null
        : cut(counting.slice('counting:'.length).trim(), 80) || null,
    databaseDays,
    firstDay,
    lastDay,
    exportedDays: numberFrom(exp[1], exportedLine),
    missing,
    stale,
    highWaterId: numberFrom(hw[1], hwLine),
  };
}

// ---- the verdict ------------------------------------------------------------------------------------------

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** The dates of a list as they are named in a sentence; an elided list says it shows only the ends. */
function datesText(list) {
  if (!list.elided) return list.dates.join(', ');
  return `first and last three shown: ${list.dates.slice(0, 3).join(', ')} ... ${list.dates.slice(3).join(', ')}`;
}

/** @returns {{ verdict: 'ok'|'pending'|'failed', reason: string|null, pendingDay: string|null }} */
export function judgeStatus(status) {
  const { missing, stale, lastDay, databaseDays, exportedDays } = status;
  const pendingDay =
    missing.count === 1 && missing.dates[0] === lastDay ? lastDay : null;
  const problems = [];
  // An emptied table, or .env.local pointing at the wrong database, lists no days and so reports nothing missing.
  if (databaseDays === 0 && exportedDays > 0)
    problems.push(
      `the table is empty but R2 holds ${plural(exportedDays, 'backup file', 'backup files')}`,
    );
  if (missing.count > 0 && pendingDay === null) {
    problems.push(
      `${plural(missing.count, 'database day has', 'database days have')} no backup file in R2 (${datesText(missing)})`,
    );
  }
  if (stale.count > 0)
    problems.push(
      `${plural(stale.count, 'backup file is', 'backup files are')} stale (${datesText(stale)})`,
    );
  if (problems.length)
    return { verdict: 'failed', reason: problems.join('; '), pendingDay };
  return { verdict: pendingDay ? 'pending' : 'ok', reason: null, pendingDay };
}

const failed = (reason, seconds) => ({
  checked: true,
  verdict: 'failed',
  reason,
  pendingDay: null,
  seconds,
  status: null,
});

/** The result for `status` output that exited 0. Output that cannot be read is a failed result, never a guess. */
export function resultFromOutput(stdout, seconds) {
  let status;
  try {
    status = readStatus(stdout);
  } catch (err) {
    return failed(
      `status printed output this check cannot read: ${excerpt(err instanceof Error ? err.message : String(err), 200)}`,
      seconds,
    );
  }
  return { checked: true, ...judgeStatus(status), seconds, status };
}

// ---- running it -------------------------------------------------------------------------------------------

/** A line for a reason: masked, cut, with no trailing full stop (the sentence that holds it adds its own). */
const reasonLine = (text) => excerpt(text, 160).replace(/[.\s]+$/, '');

/**
 * The one line of a failed run's stderr worth keeping. The script reports its own failures as `FAILED label:
 * ExceptionClass`, and may print `[retry] ... retrying in Ns` lines before it (scripts/_pipeline_retry.py), so the
 * reason is the last FAILED line (the run gave up; it is not still retrying), or the first line when there is none.
 * An uncaught exception is a Python traceback, whose first line says nothing and whose last is the exception. For a
 * missing module (ModuleNotFoundError, ImportError) that line is kept whole: it names a module. Any other exception
 * keeps its class only (`psycopg2.OperationalError`), because a driver message can carry the database host. A last
 * line that is not exception-shaped (the rest of a multi-line message, or a bare `host:5432`) is not shown at all.
 */
function stderrLine(stderr) {
  const lines = String(stderr ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  if (lines.length === 0) return null;
  if (
    !lines.some((line) => /^Traceback \(most recent call last\):/.test(line))
  ) {
    return reasonLine(
      (
        lines.findLast((line) => line.trim().startsWith('FAILED ')) ?? lines[0]
      ).trim(),
    );
  }
  const last = lines.at(-1);
  if (/^(?:ModuleNotFoundError|ImportError)\b/.test(last))
    return reasonLine(last.trim());
  // Dotted package path, then a capitalised class name: `psycopg2.OperationalError`, not `db.example.com:5432`.
  const exceptionClass = /^((?:[A-Za-z_]\w*\.)*[A-Z]\w*)(?::|$)/.exec(
    last,
  )?.[1];
  return (
    exceptionClass ??
    'a Python traceback ending in a line this check does not recognise'
  );
}

/**
 * Why a finished process (a spawnSync result) counts as a failure, as a phrase, or null when it exited 0. Pure:
 * `label` is how the program is named in a message and `timeoutMs` the budget it was given.
 */
export function failureOf(r, { label, timeoutMs }) {
  if (r.error) {
    const code = r.error.code;
    if (code === 'ETIMEDOUT')
      return `status took longer than ${timeoutMs / 1000}s and was stopped`;
    if (code === 'ENOENT')
      return `${label} was not found (or the folder to run it from is missing)`;
    // The process ran and printed past the cap; spawnSync stopped it.
    if (code === 'ENOBUFS')
      return `status printed more than ${MAX_OUTPUT_BYTES / 1024 / 1024} MiB and was stopped`;
    return `status could not be run (${code ?? excerpt(r.error.message, 80)})`;
  }
  if (r.status === null)
    return `status was stopped by ${r.signal ?? 'a signal'}`;
  if (r.status !== 0) {
    const line = stderrLine(r.stderr);
    return `status exited ${r.status}${line ? `: ${line}` : ''}`;
  }
  return null;
}

/**
 * Runs `status` and returns the result: { checked, verdict, reason, pendingDay, seconds, status }, or NOT_RUN inside
 * the keep-clear window (the process is then not started). Never throws.
 * @param cwd        the repo root (the script and the venv are found from here; the script finds .env.local itself)
 * @param now        epoch ms, required: whether production reads are allowed depends on it
 * @param command    another program to run instead of the venv python, with `args` (for a stand-in process; the
 *                   default is `statusCommand()`)
 * @param timeoutMs  how long to wait before the process is stopped
 */
export function fetchBackupStatus({
  cwd,
  now,
  command,
  args,
  timeoutMs = STATUS_TIMEOUT_MS,
} = {}) {
  const t0 = Date.now();
  const seconds = () => Math.round((Date.now() - t0) / 100) / 10;
  try {
    if (!Number.isFinite(now))
      return failed(
        'the check was given no clock, so it cannot tell whether production reads are allowed',
        0,
      );
    if (inKeepClearWindow(now)) return NOT_RUN;
    const usual = command === undefined ? statusCommand() : null;
    const label = usual ? usual.command : String(command);
    const r = spawnSync(
      usual ? resolve(cwd, usual.command) : command,
      usual ? usual.args : (args ?? []),
      {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
      },
    );
    const why = failureOf(r, { label, timeoutMs });
    return why ? failed(why, seconds()) : resultFromOutput(r.stdout, seconds());
  } catch (err) {
    return failed(
      `the check could not run (${excerpt(err instanceof Error ? err.message : String(err), 120)})`,
      seconds(),
    );
  }
}

// ---- what the review says about it -----------------------------------------------------------------------

/** A reason as a sentence with exactly one full stop. */
const sentence = (reason) => `${reason.replace(/[.\s]+$/, '')}.`;

/** The sentence that makes the run exit 3 and opens report.md and proposals.md, or null. Masked at its source. */
export function backupProblemOf(backup) {
  if (backup?.verdict !== 'failed') return null;
  return excerpt(
    `The backup check failed: ${sentence(backup.reason)} ${TAIL}`,
    600,
  );
}

/** Console word for the run summary. */
export function backupLabel(backup) {
  if (!backup?.checked)
    return backup?.verdict === 'not-run'
      ? 'not run (market hours)'
      : 'not requested';
  return backup.verdict === 'failed' ? 'FAILED' : backup.verdict;
}

const figure = (list) =>
  list.count === 0 ? '0' : `${list.count} (${datesText(list)})`;

/** The body of the report's Backups section (the heading is added by report.mjs). */
export function renderBackups(backup) {
  if (!backup?.checked) {
    return `${backup?.note ?? NOT_REQUESTED.note}. Nothing was checked, so this says nothing about whether \`strike_exposures\` is backed up.\n`;
  }
  const lines = [];
  if (backup.verdict === 'ok') {
    lines.push('**Ok.** Every database day has a backup file in R2.');
  } else if (backup.verdict === 'pending') {
    lines.push(
      `**Ok, one day pending: ${backup.pendingDay}.** It is the newest database day and has no backup file yet; tonight's export covers it.`,
    );
  } else {
    const unknown = backup.status
      ? ''
      : ' Nothing was read from it, so whether the days are backed up is not known.';
    const pending = backup.pendingDay
      ? ` ${backup.pendingDay}, the newest database day, also has no file yet; tonight's export covers that one.`
      : '';
    lines.push(
      `**Failed.** ${sentence(backup.reason)}${unknown}${pending} This is not a quiet week.`,
    );
  }
  lines.push('');
  const s = backup.status;
  if (s) {
    lines.push(
      `- Database days: ${s.databaseDays}${s.firstDay ? ` (${s.firstDay} to ${s.lastDay})` : ''}`,
    );
    lines.push(`- Exported days: ${s.exportedDays}`);
    lines.push(`- Missing: ${figure(s.missing)}`);
    lines.push(`- Stale: ${figure(s.stale)}`);
    lines.push(`- High-water id: ${s.highWaterId}`);
    if (s.counting) lines.push(`- Counting: ${s.counting}`);
    lines.push('');
  }
  lines.push(
    `Read from \`status\` of \`scripts/strike_exposures_backup.py\` (read-only); it took ${backup.seconds}s.`,
  );
  lines.push('');
  return lines.join('\n');
}
