// Signal 7: skill use.
//
// Which of the project's skills (the folders in .claude/skills that hold a SKILL.md) were loaded in the 4 weeks to
// the end of each window, and which were not. A section for the owner to read: it proposes nothing, because a skill
// that only fires on a rare prompt looks the same as a dead one, and one added inside the 4 weeks has had less time.
//
// A load is a Skill tool call naming a listed skill (in any run, subagents included) or a typed slash command: a
// user message that starts with <command-name>/name</command-name>, after at most one <command-message> block. A
// tag quoted further into a message is not one. Reading a SKILL.md is not a load, and no agent definition preloads
// skills. A name that is not in the folder (a plugin's skill, a built-in command) is counted in `otherLoads` and its
// name is dropped when the tally is made, so session text cannot reach the output through this section.
//
// The 4 weeks to the previous window's end start 4 weeks before the current window starts, because the previous
// window ends where the current one starts. So the transcripts are read once, from 4 weeks before the first window
// asked for (the current one) to now, for both windows (ctx.memo), as rule-efficacy does. The 14 days the review
// loads are too short for this signal.

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { scanRuns, wideReadOf } from '../lib/transcripts.mjs';
import { HOUR } from '../lib/rule-tally.mjs';
import { DAY, ctDate } from '../lib/time.mjs';
import { table } from '../lib/format.mjs';

const KEY = 'skill-use';
const LOOKBACK_DAYS = 28; // "4 weeks", the spec's wording for this row
const LOOKBACK = LOOKBACK_DAYS * DAY;
const SKILLS_DIR = '.claude/skills';
/** A typed slash command, anchored at the start of the message: the name is the capture. */
const TYPED =
  /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/([^<\s]+)<\/command-name>/;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const byName = (a, b) => (a < b ? -1 : 1);

/** The project's skill names: the folders under .claude/skills with a SKILL.md, sorted. Throws on none, never an empty list. */
function listSkills(claudeDir) {
  const dir = join(claudeDir, ...SKILLS_DIR.split('/'));
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (err) {
    throw new Error(
      `cannot read ${SKILLS_DIR} in the checkout (${err?.code ?? 'unknown error'}), so there is no skill list to count against`,
    );
  }
  const names = entries
    .filter((name) => existsSync(join(dir, name, 'SKILL.md')))
    .sort();
  if (names.length === 0)
    throw new Error(
      `no project skills found in ${SKILLS_DIR} (a folder that holds a SKILL.md), so there is no skill list to count against`,
    );
  return names;
}

/** The name an event loads, or null: a Skill tool call, or a typed slash command at the start of a user message. */
function loadedName(ev) {
  if (ev.kind === 'use')
    return ev.name === 'Skill' ? (ev.input.skill ?? null) : null;
  if (ev.kind === 'user') return TYPED.exec(ev.text)?.[1] ?? null;
  return null;
}

/** Widen the CT day's { first, last } timestamps to take in `ts`. */
function noteDay(days, day, ts) {
  const d = days.get(day);
  if (!d) days.set(day, { first: ts, last: ts });
  else {
    d.first = Math.min(d.first, ts);
    d.last = Math.max(d.last, ts);
  }
}

/**
 * The CT dates, oldest first, that have a timestamp in [lo, hi). Exact for a range longer than a day, because only
 * the dates at either edge can be cut by it: the date holding `lo` needs a timestamp at or after it, the date holding
 * `hi` one before it, and a date between needs only to exist.
 */
const daysIn = (days, lo, hi) =>
  [...days]
    .filter(([, d]) => d.last >= lo && d.first < hi)
    .map(([day]) => day)
    .sort();

/** The skill list and the 4 weeks of loads and active days, read once. Only small tallies are kept, not the runs. */
async function prepare(ctx, window) {
  const listed = listSkills(ctx.claudeDir);
  const known = new Set(listed);
  const fromMs = window.start - LOOKBACK;
  const loads = []; // { name (a listed skill, or null for any other), ts, sessionId }
  const callDays = new Map(); // CT date -> { first, last } of the tool calls that day: the days the lead counts
  const dayOfHour = new Map(); // a UTC hour lies inside one CT day: CT is a whole number of hours from UTC
  const counters = await scanRuns(
    { root: ctx.root, projectName: ctx.projectName, fromMs, toMs: ctx.now },
    (run) => {
      for (const ev of run.events) {
        if (ev.kind === 'use') {
          const hour = Math.floor(ev.ts / HOUR);
          if (!dayOfHour.has(hour)) dayOfHour.set(hour, ctDate(hour * HOUR));
          noteDay(callDays, dayOfHour.get(hour), ev.ts);
        }
        const name = loadedName(ev);
        if (name !== null)
          loads.push({
            name: known.has(name) ? name : null,
            ts: ev.ts,
            sessionId: run.sessionId,
          });
      }
    },
  );
  return { listed, fromMs, loads, callDays, wideRead: wideReadOf(counters) };
}

const NO_CHECKOUT = 'this review had no checkout to read .claude/skills from';

function skipped(window) {
  return {
    signal: KEY,
    count: 0,
    skipped: NO_CHECKOUT,
    asOf: ctDate(window.end - 1),
    lookbackDays: LOOKBACK_DAYS,
    listed: 0,
    loaded: [],
    never: [],
    otherLoads: 0,
    activeDays: 0,
    historyFrom: null,
    wideRead: wideReadOf(null),
  };
}

async function run(runs, window, ctx) {
  if (!ctx?.claudeDir) return skipped(window);
  if (!ctx.root || !ctx.projectName || !ctx.memo)
    throw new Error(
      'skill use needs ctx.root, ctx.projectName and ctx.memo (see lib/review.mjs)',
    );
  // The first window asked for sets how far back the read goes. The current window is computed first, and the
  // previous one needs nothing older. A window that does need older transcripts would count short, so it throws.
  if (!ctx.memo.has(KEY)) ctx.memo.set(KEY, prepare(ctx, window));
  const p = await ctx.memo.get(KEY);
  const lo = window.end - LOOKBACK;
  if (lo < p.fromMs)
    throw new Error(
      `the 4 weeks to ${ctDate(window.end - 1)} start before the transcripts it read (from ${ctDate(p.fromMs)})`,
    );

  const bySkill = new Map();
  let otherLoads = 0;
  for (const l of p.loads) {
    if (l.ts < lo || l.ts >= window.end) continue;
    if (l.name === null) {
      otherLoads += 1;
      continue;
    }
    const s = bySkill.get(l.name) ?? {
      name: l.name,
      loads: 0,
      thisWindow: 0,
      sessions: new Set(),
      lastMs: 0,
    };
    s.loads += 1;
    if (l.ts >= window.start) s.thisWindow += 1;
    s.sessions.add(l.sessionId);
    s.lastMs = Math.max(s.lastMs, l.ts);
    bySkill.set(l.name, s);
  }
  const loaded = [...bySkill.values()]
    .map((s) => ({
      name: s.name,
      loads: s.loads,
      thisWindow: s.thisWindow,
      sessions: s.sessions.size,
      last: ctDate(s.lastMs),
    }))
    .sort((a, b) => b.loads - a.loads || byName(a.name, b.name));
  const never = p.listed.filter((name) => !bySkill.has(name));
  // The 4 weeks to a window's end touch up to 29 CT dates, the two at the edges only in part; both count.
  const activeDates = daysIn(p.callDays, lo, window.end);

  return {
    signal: KEY,
    // The skills never loaded in the 4 weeks.
    count: never.length,
    asOf: ctDate(window.end - 1),
    lookbackDays: LOOKBACK_DAYS,
    listed: p.listed.length,
    loaded,
    never,
    otherLoads,
    activeDays: activeDates.length,
    // The first of those days, inside this window's 4 weeks and not the whole read (which starts a week earlier): the lead
    // prints it beside the day count, so both come from the same set. A message with no tool call does not move it.
    historyFrom: activeDates[0] ?? null,
    wideRead: p.wideRead,
  };
}

/**
 * The lead: the count, the last window's, and how much of the 4 weeks the transcripts cover. The day count is there
 * because the transcripts have gaps, so a count over 4 weeks can rest on a fortnight of sessions. It is a number of
 * days with no denominator: 4 weeks to now touch 29 CT dates.
 */
function lead(c, p) {
  const was = c.count === 1 || c.listed === 1 ? 'was' : 'were';
  const sessions =
    c.historyFrom === null
      ? 'No sessions in the 4 weeks.'
      : `Sessions on ${plural(c.activeDays, 'day')}, the first on ${c.historyFrom}.`;
  return `**${c.count} of ${plural(c.listed, 'project skill')} ${was} not loaded in the 4 weeks to ${c.asOf}** (last window ${p.count}). ${sessions}`;
}

function render(c, p) {
  if (c.skipped)
    return `No skill list: ${c.skipped}, so no skills were counted.\n`;
  const lines = [];
  lines.push(lead(c, p));
  lines.push('');
  lines.push(
    'This list is for you to read, and nothing is proposed from it. A skill that only fires on a rare prompt (`periscope` needs a pasted chart) looks the same as a dead one, and a skill added inside the 4 weeks has had less time to be loaded.',
  );
  lines.push('');
  lines.push(
    c.never.length
      ? `Not loaded: ${c.never.join(', ')}.`
      : 'Every project skill was loaded at least once.',
  );
  lines.push('');
  if (c.loaded.length) {
    lines.push(
      table(
        ['Skill', 'Loads', 'This window', 'Sessions', 'Last loaded'],
        c.loaded.map((s) => [
          s.name,
          s.loads,
          s.thisWindow,
          s.sessions,
          s.last,
        ]),
      ),
    );
  } else {
    lines.push('No project skill was loaded in these 4 weeks.');
  }
  lines.push('');
  const skippedByRead = [];
  if (c.wideRead.unreadable)
    skippedByRead.push(
      `${plural(c.wideRead.unreadable, 'transcript file')} it could not open`,
    );
  if (c.wideRead.malformed)
    skippedByRead.push(plural(c.wideRead.malformed, 'malformed line'));
  const left = `Left out: ${plural(c.otherLoads, 'load')} of skills or slash commands outside \`${SKILLS_DIR}\` (plugin skills, built-in commands).`;
  lines.push(
    skippedByRead.length
      ? `${left} Reading the transcripts also skipped ${skippedByRead.join(' and ')}.`
      : left,
  );
  lines.push('');
  return lines.join('\n');
}

/** No proposal, by design: the list is for the owner to read, and a rare skill looks the same as a dead one. */
function propose(c) {
  if (c.skipped)
    return {
      proposals: [],
      notes: [`No skill list, so nothing was looked at: ${c.skipped}.`],
    };
  const are = c.listed === 1 ? 'is' : 'are';
  return {
    proposals: [],
    notes: [
      `${plural(c.listed, 'project skill')} ${are} listed in the Skill use section of the report, ${c.count} of them not loaded in the 4 weeks. Nothing is proposed: a skill that fires only on a rare prompt looks the same as a dead one, and removing or merging one is a separate decision for the owner.`,
    ],
  };
}

export const signal = {
  name: KEY,
  title: 'Skill use',
  run,
  render,
  propose,
  // Arrays of objects, never an object keyed by skill name: the masker rewrites values under secret-looking keys, and `secrets-management` is a skill name.
  slim: (r) => ({ ...r }),
  note: (r) => (r.skipped ? 'no skill list' : `of ${r.listed} listed`),
};
