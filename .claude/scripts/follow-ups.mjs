#!/usr/bin/env node
// The follow-up list: checks due on a later day, one file each in docs/tmp/follow-ups/ of the
// main checkout, so that the session which booked one can be closed. The file format, handing a
// check over and when to move one: .claude/README.md, "Follow-up list". Design:
// docs/superpowers/specs/2026-12-31-follow-up-list-design.md.
//
//   node .claude/scripts/follow-ups.mjs remind --event start|prompt   the two hooks in settings.json
//   node .claude/scripts/follow-ups.mjs claim <file>                  waiting to running/
//   node .claude/scripts/follow-ups.mjs finish <file>                 running/ to done/
//   node .claude/scripts/follow-ups.mjs release <file> <YYYY-MM-DD>   running/ to waiting, new date
//
// --dir <list folder> and --now <ISO time> are for tests and a look by hand. A run with --now
// never refreshes .reminded, so a look ahead can't silence real reminders.
//
// remind runs on every prompt, so it uses built-ins only and starts no git. It writes nothing
// but .reminded and always exits 0: a reminder must never be why a session or a prompt fails.
// A move that can't go through gives its reason in one line and exits 1.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HOUR_MS = 3_600_000;
const QUIET_MS = 3 * HOUR_MS; // a prompt says nothing this long after a reminder, in any session
const STUCK_MS = 24 * HOUR_MS;
const MAX_DUE = 10;
const USAGE =
  'usage: follow-ups.mjs remind --event start|prompt | claim <file> | finish <file> | release <file> <YYYY-MM-DD>';
const OPENING =
  'Follow-up list reminder for the owner: mention it once, near the start, and offer to run what is due; do not start it unasked.';
const CLOSING = [
  'Claim a check before its first step: node .claude/scripts/follow-ups.mjs claim <file>',
  'Before claiming, compare its window with the time now:',
  '- Due today, window not open yet: leave it waiting and tell the owner when it opens.',
  '- Due today, window open: offer to run it.',
  '- Window closed, or the date has passed: follow "If missed:", even when the time of day is inside the window.',
];
const CENTRAL = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** An instant as Central wall-clock time, "YYYY-MM-DD HH:MM". */
function centralTime(ms) {
  const p = Object.fromEntries(
    CENTRAL.formatToParts(ms).map(({ type, value }) => [type, value]),
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/**
 * A "YYYY-MM-DD HH:MM" wall time as comparable milliseconds, NaN for anything else. Two of
 * them differ by the time between, an hour off across a clock change.
 */
function wallMs(stamp) {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/.exec(stamp);
  return m ? Date.parse(`${m[1]}T${m[2]}:00Z`) : Number.NaN;
}

/** True for a real date written YYYY-MM-DD: 2027-02-30 would come back as 2027-03-02. */
function isRealDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(date);
}

/** The date a check's file name starts with, or null when it starts with no real one. */
function dateOf(name) {
  const date = name.slice(0, 10);
  return isRealDate(date) ? date : null;
}

/** The value of a text's first "Label:" line, or '' when it has none. */
const field = (text, label) =>
  new RegExp(`^${label}:(.*)$`, 'm').exec(text)?.[1].trim() ?? '';

/** A file's text, or '' when it can't be read: the check is still listed by name. */
function textOf(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/** The .md names in a folder, in name order; none when there is no folder. Anything else throws. */
function mdNames(folder) {
  try {
    return readdirSync(folder)
      .filter((name) => name.endsWith('.md'))
      .sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function dueLines(dir, names, today) {
  const due = names.filter((n) => dateOf(n) !== null && dateOf(n) <= today);
  const lines = due.slice(0, MAX_DUE).map((name) => {
    const text = textOf(join(dir, name));
    const hours = field(text, 'Window');
    const parts = [name, hours ? `Window: ${hours}` : 'window not given'];
    if (dateOf(name) < today) {
      parts.push(`overdue since ${dateOf(name)}`);
      const missed = field(text, 'If missed');
      if (missed) parts.push(`If missed: ${missed}`);
    }
    return `- ${parts.join(' | ')}`;
  });
  if (due.length > MAX_DUE) lines.push(`- and ${due.length - MAX_DUE} more`);
  return lines;
}

function stuckLines(running, now) {
  const nowMs = wallMs(centralTime(now));
  return mdNames(running).flatMap((name) => {
    // Not the file's own time: a move keeps it, so a check written days ago would look stuck.
    const claimed = field(textOf(join(running, name)), 'Claimed');
    const claimedMs = wallMs(claimed);
    if (Number.isNaN(claimedMs)) return [`- ${name} | claim time unknown`];
    return nowMs - claimedMs > STUCK_MS
      ? [`- ${name} | claimed ${claimed}`]
      : [];
  });
}

/** The reminder's lines; none when nothing is due, stuck or misnamed. */
function report(dir, now) {
  const names = mdNames(dir);
  const sections = [
    ['Due:', dueLines(dir, names, centralTime(now).slice(0, 10))],
    [
      'Stuck in running/ (the session may have died; see "Follow-up list" in .claude/README.md before touching one):',
      stuckLines(join(dir, 'running'), now),
    ],
    [
      'Misnamed (the name starts with no real date, so it never comes due):',
      names.filter((n) => dateOf(n) === null).map((n) => `- ${n}`),
    ],
  ];
  const body = sections.flatMap(([heading, lines]) =>
    lines.length ? [heading, ...lines] : [],
  );
  return body.length ? [OPENING, ...body, `Folder: ${dir}`, ...CLOSING] : [];
}

/** True while a prompt should say nothing. A time in the future counts as expired. */
function remindedRecently(marker, now) {
  try {
    const stat = statSync(marker);
    const age = now - stat.mtimeMs;
    return stat.isFile() && age >= 0 && age < QUIET_MS;
  } catch {
    return false; // no .reminded yet, or none that can be read
  }
}

function remind(dir, { event, now, refresh }) {
  const marker = dir === null ? null : join(dir, '.reminded');
  if (event === 'prompt' && marker !== null && remindedRecently(marker, now))
    return;
  let lines;
  try {
    if (dir === null) throw new Error('the main checkout was not found');
    lines = report(dir, now);
  } catch (err) {
    lines = [
      `Follow-up list reminder for the owner: the list could not be read (${err.message}). Mention it once.`,
    ];
  }
  if (lines.length === 0) return;
  console.log(lines.join('\n'));
  if (marker === null || !refresh) return;
  try {
    writeFileSync(marker, ''); // writing it, though it stays empty, sets its time
  } catch {
    // the reminder is out; it only comes back sooner
  }
}

/**
 * Runs one move at a time across the list. This is what lets only one session have a check:
 * on Windows two renames of one file can both succeed, while only one process can create a
 * given file. A move that is stopped leaves the lock, and every later move is refused until a
 * person has looked and deleted it. It never expires: taking over an old one would need a
 * delete that only one process can win.
 */
function locked(dir, work) {
  const lock = join(dir, '.moving');
  try {
    writeFileSync(lock, '', { flag: 'wx' }); // fails when it is already there
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`there is no ${dir}`);
    // Not only EEXIST: a create that lands while the other move deletes its lock gives EPERM.
    throw new Error(
      `another move is under way, or its lock can't be made (${err.code}): run the command again; if it still refuses, a move stopped halfway, so see which folder the check is in, then delete ${lock}`,
    );
  }
  try {
    return work();
  } finally {
    unlinkSync(lock);
  }
}

/**
 * Moves a check into its next state's folder, creating it. Refuses a missing file or a taken
 * name. The move is one rename, so one that fails leaves the check where it was. A rename
 * replaces a file that is there, hence the look first: the lock keeps other moves out meanwhile.
 */
function move(source, target) {
  if (!statSync(source, { throwIfNoEntry: false })?.isFile())
    throw new Error(`there is no ${source}`);
  if (existsSync(target)) throw new Error(`${target} already exists`);
  mkdirSync(dirname(target), { recursive: true });
  try {
    renameSync(source, target);
  } catch (err) {
    // Windows refuses, for one, while another program holds the file open.
    throw new Error(
      `${source} could not be moved (${err.code}): is another program holding it open?`,
    );
  }
}

/** The text with "Claimed: <stamp>" under its title, or on top when it opens with none. */
function withClaimed(text, stamp) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const title = /^\uFEFF?# .*(\r?\n)?/.exec(text)?.[0] ?? '';
  const head = title && !title.endsWith('\n') ? `${title}${eol}` : title;
  return `${head}Claimed: ${stamp}${eol}${text.slice(title.length)}`;
}

function claim(dir, name, now) {
  const target = join(dir, 'running', name);
  move(join(dir, name), target);
  try {
    const text = readFileSync(target, 'utf8');
    writeFileSync(target, withClaimed(text, `${centralTime(now)} CT`));
  } catch (err) {
    throw new Error(
      `${name} is in running/, but the Claimed: line could not be written: ${err.message}`,
    );
  }
  return target;
}

function finish(dir, name) {
  const source = join(dir, 'running', name);
  // A missing file is left to move(), which says so.
  if (existsSync(source) && !/^## Result\b/m.test(readFileSync(source, 'utf8')))
    throw new Error(`add a "## Result" section to ${source} first`);
  const target = join(dir, 'done', name);
  move(source, target);
  return target;
}

function release(dir, name, date) {
  if (!isRealDate(date))
    throw new Error(`${date} is not a real date written YYYY-MM-DD`);
  const rest = /^\d{4}-\d{2}-\d{2}/.test(name) ? name.slice(10) : `-${name}`;
  const target = join(dir, `${date}${rest}`);
  move(join(dir, 'running', name), target);
  try {
    // The first Claimed: line is the one claim added, under the title.
    const text = readFileSync(target, 'utf8');
    writeFileSync(target, text.replace(/^Claimed:.*(\r?\n)?/m, ''));
  } catch (err) {
    throw new Error(
      `${name} is back as ${basename(target)}, but its Claimed: line could not be removed: ${err.message}`,
    );
  }
  return target;
}

/** Each move: how many arguments it takes, and how it runs. It returns the file's new path. */
const MOVES = {
  claim: { takes: 1, run: (dir, [name], now) => claim(dir, name, now) },
  finish: { takes: 1, run: (dir, [name]) => finish(dir, name) },
  release: { takes: 2, run: (dir, [name, date]) => release(dir, name, date) },
};

/**
 * The main checkout, found from where this file sits, without starting git; null when it
 * can't be. A worktree's ".git" is a file naming <main>/.git/worktrees/<name>.
 */
function mainCheckout() {
  const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const dotGit = join(checkout, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return checkout;
    const named = /^gitdir:(.*)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!named) return null;
    const gitDir = resolve(checkout, named[1].trim()); // absolute or relative
    const common = dirname(dirname(gitDir));
    const linked =
      basename(dirname(gitDir)) === 'worktrees' && basename(common) === '.git';
    return linked && statSync(gitDir).isDirectory() ? dirname(common) : null;
  } catch {
    return null;
  }
}

/** The list folder: --dir when given, else docs/tmp/follow-ups in the main checkout, else null. */
function listFolder(override) {
  if (override !== undefined) return resolve(override);
  const main = mainCheckout();
  return main === null ? null : join(main, 'docs', 'tmp', 'follow-ups');
}

function main() {
  const { values, positionals } = parseArgs({
    options: {
      event: { type: 'string' },
      dir: { type: 'string' },
      now: { type: 'string' },
    },
    allowPositionals: true,
  });
  const [command, ...args] = positionals;
  const parsed = Date.parse(values.now ?? '');
  const now = Number.isFinite(parsed) ? parsed : Date.now();
  const dir = listFolder(values.dir);

  if (command === 'remind') {
    remind(dir, {
      event: values.event,
      now,
      refresh: values.now === undefined,
    });
    return;
  }
  // An unknown command has no `takes`, so it fails here too.
  if (args.length !== MOVES[command]?.takes) throw new Error(USAGE);
  // A name alone: a path would move a file that is not on the list.
  if (!/^[^/\\:]+$/.test(args[0]))
    throw new Error(`give the file name only, not a path: ${args[0]}`);
  if (dir === null) throw new Error('the main checkout was not found');
  const path = locked(dir, () => MOVES[command].run(dir, args, now));
  console.log(`${command}: ${path}`);
}

try {
  main();
} catch (err) {
  if (process.argv[2] !== 'remind') {
    console.error(`follow-ups: ${err.message}`);
    process.exitCode = 1;
  }
}
