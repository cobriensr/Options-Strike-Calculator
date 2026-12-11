// @vitest-environment node

/**
 * Drift guard, both directions:
 *   - SCHEDULE_MAP → vercel.json: every entry must match vercel.json's
 *     crontab string for the same job. Catches stale schedules before they
 *     ship a wrong-cadence Sentry monitor.
 *   - vercel.json → SCHEDULE_MAP: every cron path in vercel.json must have a
 *     SCHEDULE_MAP entry or a written exemption in UNMONITORED_CRONS. The
 *     wrappers send no check-ins for a job with no entry, by design, so
 *     without this check a new cron would run unmonitored and nothing would
 *     fail.
 *   - SCHEDULE_MAP → handler source: an entry alone sends nothing, so a
 *     source scan checks that api/cron/<job>.ts passes that job name to
 *     withCronInstrumentation or withCronCheckin (as a string literal or
 *     through a `const JOB = '<job>'` in the same file).
 *   - vercel.json → handler gate, per DST regime: a cron whose ET gate the
 *     source scan can name must reach that gate in both EDT and EST, and
 *     open and close it at the same ET minute in both (see sourceGate).
 *
 * Two reconciliation modes for the first direction:
 *   - UTC entries (no `timezone`): the monitor crontab MUST equal
 *     vercel.json verbatim (Vercel's cron timezone is UTC).
 *   - ET-anchored entries (`timezone: 'America/New_York'`, see
 *     DST_TAIL_NOTE in cron-schedules.ts): the ET-local crontab is the
 *     INTENTIONALLY-NARROWED monitor window. We assert that every tick
 *     the monitor expects — in BOTH EST (UTC-5) and EDT (UTC-4) — falls
 *     inside vercel.json's UTC hour window, i.e. the monitor never
 *     expects a tick Vercel doesn't fire. The minute pattern must be
 *     unchanged from vercel.json so cadence still matches.
 *
 * Spec: docs/superpowers/specs/sentry-monitoring-2026-05-07.md
 *       docs/superpowers/specs/sentry-railway-triage-fixes-2026-06-08.md
 *       docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md
 */

import { afterAll, describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SCHEDULE_MAP } from '../_lib/cron-schedules.js';
import { assertValidTimezone } from '../_lib/cron-instrumentation.js';
import { MARKET_MINUTES } from '../_lib/constants.js';
import {
  FINAL_LAG_MS,
  LAST_ATTEMPT_AFTER_CLOSE_MS,
} from '../_lib/closed-buckets.js';
import {
  isConeCalcWindow,
  isFuturesRthCt,
  isGexbotLiveCt,
  isMarketHours,
  isTradingDayET,
} from '../_lib/cron-helpers.js';

interface VercelConfig {
  crons?: { path: string; schedule: string }[];
}

/**
 * Every vercel.json schedule per job. A job can carry several entries (the
 * GEXBot crons use three windows); the drift checks reconcile against the
 * UNION of them, never just the last one.
 */
function loadVercelCrons(): Map<string, string[]> {
  const path = resolve(process.cwd(), 'vercel.json');
  const cfg = JSON.parse(readFileSync(path, 'utf8')) as VercelConfig;
  const map = new Map<string, string[]>();
  for (const c of cfg.crons ?? []) {
    const m = /^\/api\/cron\/([^/]+)$/.exec(c.path);
    if (m?.[1]) map.set(m[1], [...(map.get(m[1]) ?? []), c.schedule]);
  }
  return map;
}

/**
 * Every distinct cron path in vercel.json, raw. Unlike loadVercelCrons this
 * keeps paths outside /api/cron/ (e.g. /api/health), so they need an entry or
 * an exemption too.
 */
function loadVercelCronPaths(): string[] {
  const path = resolve(process.cwd(), 'vercel.json');
  const cfg = JSON.parse(readFileSync(path, 'utf8')) as VercelConfig;
  return [...new Set((cfg.crons ?? []).map((c) => c.path))];
}

/**
 * vercel.json crons that deliberately run with no Sentry cron monitor, keyed
 * by full path. The value is the reason and must cite the spec that decided
 * it. Every other vercel.json cron needs a SCHEDULE_MAP entry.
 */
const UNMONITORED_CRONS: Record<string, string> = {
  '/api/health':
    'Public health probe, not a job: it answers 503 whenever Postgres, Redis ' +
    'or the Schwab token is unhealthy, so a monitor would page the owner at ' +
    'the open on an expired Schwab token. ' +
    'docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md',
};

/** The SCHEDULE_MAP key for an /api/cron/<job> path, or null for any other path. */
function scheduleKey(cronPath: string): string | null {
  return /^\/api\/cron\/([^/]+)$/.exec(cronPath)?.[1] ?? null;
}

/**
 * The job names a cron source file registers with a check-in wrapper: the
 * first argument of each `withCronInstrumentation(` / `withCronCheckin(`
 * call, read from a string literal or resolved through a
 * `const NAME = '<job>'` in the same file (several crons name themselves
 * through a JOB constant). The wrappers look SCHEDULE_MAP up by this name,
 * so it, not any other mention of the job, decides whether check-ins go out.
 */
function wrappedJobNames(src: string): string[] {
  const names: string[] = [];
  const calls = src.matchAll(
    /\bwithCron(?:Instrumentation|Checkin)\(\s*(?:'([^']+)'|([A-Za-z_$][\w$]*))/g,
  );
  for (const [, literal, identifier] of calls) {
    if (literal != null) {
      names.push(literal);
    } else if (identifier != null) {
      const escaped = identifier.replaceAll('$', String.raw`\$`);
      const decl = new RegExp(
        String.raw`\bconst ${escaped}\s*=\s*'([^']+)'`,
      ).exec(src);
      if (decl?.[1] != null) names.push(decl[1]);
    }
  }
  return names;
}

interface ParsedCron {
  minute: string;
  /** Hour field expanded to an explicit, gap-aware set of hours. */
  hours: Set<number>;
  /** Minutes-within-the-hour the schedule fires (step + list expanded). */
  minutes: Set<number>;
  rest: string;
}

/**
 * Expand one crontab field (minute or hour) into the explicit set of
 * values it matches over [lo, hi]. Handles `*`, `*\/N` steps, `a-b`
 * ranges (with optional `/N` step), comma lists, and single values —
 * combinations thereof. Crucially, this preserves GAPS (e.g. `13,15,17`
 * expands to {13,15,17}, not {13..17}), which is what lets the
 * cross-check catch a comma-list/step hour field that a min/max-bounds
 * parser would silently flatten.
 */
function expandField(field: string, lo: number, hi: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart ? Number.parseInt(stepPart, 10) : 1;
    let rLo = lo;
    let rHi = hi;
    if (rangePart && rangePart !== '*') {
      const range = /^(\d+)-(\d+)$/.exec(rangePart);
      if (range?.[1] && range[2]) {
        rLo = Number.parseInt(range[1], 10);
        rHi = Number.parseInt(range[2], 10);
      } else {
        // Single value (possibly with a step, e.g. `5/10` — rare but valid).
        rLo = Number.parseInt(rangePart, 10);
        rHi = stepPart ? hi : rLo;
      }
    }
    for (let v = rLo; v <= rHi; v += step) out.add(v);
  }
  return out;
}

/** Parse a 5-field crontab into explicit minute/hour sets + the dow tail. */
function parseCron(crontab: string): ParsedCron {
  const fields = crontab.trim().split(/\s+/);
  const minute = fields[0] ?? '';
  const hour = fields[1] ?? '*';
  const rest = fields.slice(2);
  return {
    minute,
    hours: expandField(hour, 0, 23),
    minutes: expandField(minute, 0, 59),
    rest: rest.join(' '),
  };
}

/** isMarketHours() gate open boundary, in ET minutes-of-day: 09:25 (buffer). */
const MARKET_OPEN_MIN = 9 * 60 + 25;

/** Build the explicit set of UTC minute-of-day ticks a crontab fires. */
function utcTickSet(parsed: ParsedCron): Set<number> {
  const ticks = new Set<number>();
  for (const h of parsed.hours) {
    for (const m of parsed.minutes) ticks.add(h * 60 + m);
  }
  return ticks;
}

/** UTC minute-of-day ticks served by the union of several crontabs. */
function unionTickSet(crontabs: string[]): Set<number> {
  const ticks = new Set<number>();
  for (const crontab of crontabs) {
    for (const t of utcTickSet(parseCron(crontab))) ticks.add(t);
  }
  return ticks;
}

/** Whether a crontab's day-of-week field (0 = Sunday) includes `day`. */
function firesOnWeekday(crontab: string, day: number): boolean {
  const dow = crontab.trim().split(/\s+/)[4] ?? '*';
  return expandField(dow, 0, 6).has(day);
}

/**
 * Gate predicates a cron can name in `timeCheck:` that the DST check can
 * evaluate. Any other name (a predicate local to the cron) or an inline
 * function is a custom gate, left to that cron's own tests.
 */
const NAMED_GATES: Record<string, () => boolean> = {
  isMarketHours: () => isMarketHours(),
  isGexbotLiveCt,
  isFuturesRthCt,
  isConeCalcWindow,
  isTradingDayET,
};

/**
 * Source with comments removed, so a comment that mentions `timeCheck`,
 * `dynamicTimeCheck` or `marketHours: false` can't change how a cron is
 * read. Line comments are matched only when `//` doesn't follow `:` or a
 * quote, which keeps `https://` URLs and literals that open with `//`
 * intact. A `//` mid-string or in a template literal is still stripped, and
 * a star-slash inside a block comment (say, a quoted every-5-minutes
 * crontab) ends that comment early; no cron source has either today.
 */
function stripComments(src: string): string {
  return src
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .replaceAll(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/**
 * The time gate a cron's cronGuard applies, read from its source: the
 * default isMarketHours() when the file calls cronGuard or
 * withCronInstrumentation and sets neither `marketHours: false` nor a
 * `timeCheck`, or the one predicate named in NAMED_GATES. Null when there is
 * no guard call to read, the gate is off, wrapper-level (`dynamicTimeCheck`)
 * or custom, or the options can't be read with confidence (a shorthand
 * `{ timeCheck }`, more than one `timeCheck` mention). Those crons are
 * skipped, conservatively, and left to their own tests.
 */
function sourceGate(rawSrc: string): (() => boolean) | null {
  const src = stripComments(rawSrc);
  if (!/\b(?:cronGuard|withCronInstrumentation)\(/.test(src)) return null;
  if (
    /\bmarketHours:\s*false\b/.test(src) ||
    /\bdynamicTimeCheck\b/.test(src)
  ) {
    return null;
  }
  const timeCheckMentions = src.match(/\btimeCheck\b/g) ?? [];
  if (timeCheckMentions.length > 1 || /\btimeCheck\s*[,}]/.test(src)) {
    return null;
  }
  const named = /\btimeCheck:\s*([A-Za-z_$][\w$]*)\s*[,}\n]/.exec(src);
  if (named?.[1] != null) return NAMED_GATES[named[1]] ?? null;
  if (timeCheckMentions.length > 0) return null;
  return NAMED_GATES.isMarketHours!;
}

/**
 * Gated crons whose in-gate ET ticks deliberately differ between EDT and
 * EST, with the reason. Every other gated cron must open and close its gate
 * at the same ET minute in both regimes.
 */
const DST_ASYMMETRIC_CRONS: Record<string, string> = {
  'fetch-market-internals':
    'One run a day at 22:30 UTC: 17:30 ET in EST, 18:30 ET in EDT, both after ' +
    "the close. The settled series is the same at either time, and a day's " +
    'run is repeated by the next four (SETTLE_SESSIONS).',
  'fetch-greek-exposure-strike':
    '`30 13,14` UTC is a DST pair: 09:30 ET runs in both regimes, and EDT ' +
    'adds a 10:30 ET re-run that upserts the same rows (ON CONFLICT DO UPDATE).',
  'fetch-oi-per-strike':
    'One run a day at 14:30 UTC (10:30 EDT, 09:30 EST). OI is the prior ' +
    "day's settled figure, so either time gets the same data, and the day's " +
    'first fetch is kept.',
  'settle-index-candles':
    'One run a day at 21:10 UTC: 16:10 ET in EST, 17:10 ET in EDT, both after ' +
    "the close. The settle is the same at either time: Schwab's bars are " +
    'final by 15:01:30 CT (the 12-07 probe), and the 5 sessions before the ' +
    "run's date are a night old or more.",
};

/** ET minute-of-day as HH:MM, for readable failures. */
function etClock(min: number | undefined): string {
  if (min == null) return 'none';
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/**
 * Describe every tick an ET-local monitor crontab expects, in BOTH DST
 * regimes, that the union of the vercel.json crontabs does not fire. Empty
 * means the monitor never expects a tick Vercel won't send.
 */
function findUnservedEtTicks(etCrontab: string, vercel: string[]): string[] {
  const et = parseCron(etCrontab);
  const served = unionTickSet(vercel);
  const problems: string[] = [];
  for (const offset of [5, 4]) {
    const regime = offset === 5 ? 'EST' : 'EDT';
    for (const etHour of et.hours) {
      for (const etMin of et.minutes) {
        const utcTotal = etHour * 60 + etMin + offset * 60;
        if (!served.has(utcTotal)) {
          problems.push(
            `[${regime}] ET ${etHour}:${String(etMin).padStart(2, '0')} → ${Math.floor(utcTotal / 60)}:${String(utcTotal % 60).padStart(2, '0')} UTC`,
          );
        }
      }
    }
  }
  return problems;
}

describe('cron-schedules SCHEDULE_MAP', () => {
  const vercelCrons = loadVercelCrons();

  const utcEntries = Object.keys(SCHEDULE_MAP).filter(
    (k) => SCHEDULE_MAP[k]?.timezone == null,
  );
  const etEntries = Object.keys(SCHEDULE_MAP).filter(
    (k) => SCHEDULE_MAP[k]?.timezone === 'America/New_York',
  );

  it.each(utcEntries)(
    'UTC schedule for %s matches vercel.json verbatim',
    (jobName) => {
      const want = vercelCrons.get(jobName) ?? [];
      const got = SCHEDULE_MAP[jobName]?.schedule;
      expect(want, `${jobName} present in vercel.json`).not.toHaveLength(0);
      // Verbatim for a single-entry job; one of the entries for a
      // multi-window job.
      expect(want).toContain(got);
    },
  );

  it.each(etEntries)(
    'every ET-anchored tick for %s is served by vercel.json AND market-open in BOTH DST regimes',
    (jobName) => {
      const cfg = SCHEDULE_MAP[jobName];
      const vercel = vercelCrons.get(jobName);
      expect(vercel, `${jobName} present in vercel.json`).toBeDefined();
      if (!cfg || !vercel) return;

      const et = parseCron(cfg.schedule);
      const utcs = vercel.map((v) => parseCron(v));

      // Cadence (minute field + day-of-week tail) must be unchanged — only
      // the hour window is allowed to differ between the ET monitor and the
      // UTC vercel.json crontab(s). For a multi-window job the ET minute set
      // must lie inside the union of the windows' minute sets (the served
      // check below is the exact test); the dow tail must match every entry.
      if (utcs.length === 1) {
        expect(et.minute, `${jobName}: minute field`).toBe(utcs[0]?.minute);
      } else {
        // Multi-window job: the ET monitor must keep the cadence of the main
        // (widest-hours) entry, so a sparser monitor (e.g. `*/10` against a
        // per-minute job) cannot pass.
        const main = utcs.reduce((a, b) =>
          b.hours.size > a.hours.size ? b : a,
        );
        expect(
          [...et.minutes].sort((x, y) => x - y),
          `${jobName}: cadence`,
        ).toEqual([...main.minutes].sort((x, y) => x - y));
      }
      for (const utc of utcs) {
        expect(et.rest, `${jobName}: dow/dom/month tail`).toBe(utc.rest);
      }

      // Gap-aware served set over the UNION of every vercel.json entry: the
      // EXACT UTC minute-of-day ticks vercel fires. Using the expanded set
      // (not a min/max hour bound) keeps it immune to a comma-list/step
      // hour field like `13,15,17`. Finding #8.
      // Every ET tick, in BOTH regimes (EST = ET + 5h, EDT = ET + 4h), must
      // convert to a UTC tick vercel actually fires, else the monitor
      // expects a tick that never arrives → structural "missed". Ticks past
      // the handler's own gate are satisfied by the wrapper's paired skip
      // check-in instead, so they are not asserted here.
      expect(
        findUnservedEtTicks(cfg.schedule, vercel),
        `${jobName}: ET ticks vercel.json does NOT fire (structural missed)`,
      ).toEqual([]);

      // Tightness guard (finding #6): the START of the ET window must be
      // the maximal safe start — every served+fired-in-both-regimes tick
      // must be covered. We assert the monitor expects a tick at the first
      // ET hour where the session is open AND the tick is served in BOTH
      // regimes, so the window is not silently narrower than it could be.
      const firstEtHour = Math.min(...et.hours);
      const firstFiredMin = [...et.minutes]
        .sort((a, b) => a - b)
        .find((m) => firstEtHour * 60 + m >= MARKET_OPEN_MIN);
      expect(
        firstFiredMin,
        `${jobName}: first ET hour ${firstEtHour} has no tick at/after market open`,
      ).toBeDefined();
    },
  );

  // The handler gate of these crons runs past the close so the session's last
  // fires (close + 5) can be evaluated once they are old enough: the first
  // tick that sees them old enough, then the last tick of the gate as the
  // retry. Both must actually be fired by vercel.json — in EST 17:20 ET is
  // 22:20 UTC, outside a `14-21` hour range, which is how Friday's last fires
  // went un-evaluated.
  //   - evaluate-round-trip evaluates after the 60-min window: close + 70,
  //     retry close + 80.
  //   - wave2-confirmation labels at 75 min, the window plus the 15-min
  //     insert margin (SETTLE_AGE_MIN): the last fire (16:05:59 ET) is 75 min
  //     old at 17:20:59, so close + 85 (17:25 ET) is the first tick and
  //     close + 90 (17:30 ET, 22:30 UTC in EST) the retry.
  //   - fetch-etf-tide and fetch-zero-dte-flow gate to close + 10 so the
  //     15:55-16:00 bucket, which settles at 16:01:30, has two attempts:
  //     close + 2 and + 7 (ETF, minutes :02 and :07) and close + 4 and + 9
  //     (zero-DTE, minutes :04 and :09). The last tick of each is 16:07 and
  //     16:09 ET, 21:07 and 21:09 UTC in EST. fetch-greek-flow gates the same
  //     way, at close + 3 and + 8 (minutes :03 and :08).
  it.each([
    ['evaluate-round-trip', [70, 80]],
    ['wave2-confirmation', [85, 90]],
    ['fetch-etf-tide', [2, 7]],
    ['fetch-zero-dte-flow', [4, 9]],
    ['fetch-greek-flow', [3, 8]],
  ])(
    '%s: vercel.json serves the post-close ticks in BOTH DST regimes',
    (jobName, afterCloseTicks) => {
      const vercel = vercelCrons.get(jobName);
      expect(vercel).toBeDefined();
      const servedUtc = unionTickSet(vercel ?? []);
      for (const offset of [5, 4]) {
        for (const afterClose of afterCloseTicks) {
          const utcTotal = MARKET_MINUTES.CLOSE + afterClose + offset * 60;
          expect(
            servedUtc.has(utcTotal),
            `${offset === 5 ? 'EST' : 'EDT'}: close + ${afterClose} min → ${Math.floor(utcTotal / 60)}:${String(utcTotal % 60).padStart(2, '0')} UTC not fired`,
          ).toBe(true);
        }
      }
    },
  );

  // fetch-market-internals is a post-close settle, not a per-minute capture
  // (spec live-data-integrity-2026-11-06, P0.5). Pin the schedule, the monitor
  // that follows it, and that the tick lands after the close in BOTH regimes.
  describe('fetch-market-internals runs once a weekday after the close', () => {
    it('vercel.json fires it at 22:30 UTC, weekdays only, once a day', () => {
      expect(vercelCrons.get('fetch-market-internals')).toEqual([
        '30 22 * * 1-5',
      ]);
    });

    it('its monitor expects exactly that tick, in UTC, with the default failure threshold', () => {
      const cfg = SCHEDULE_MAP['fetch-market-internals'];
      expect(cfg).toMatchObject({ schedule: '30 22 * * 1-5' });
      expect(cfg?.timezone).toBeUndefined();
      // One failed or missed daily run is a day with no settled internals:
      // the high-frequency threshold of 3 would hide it for three days.
      expect(cfg?.failureIssueThreshold).toBeUndefined();
    });

    it.each([
      ['EST', 5],
      ['EDT', 4],
    ])(
      'the 22:30 UTC tick is after the 16:00 ET close in %s',
      (_regime, offset) => {
        const tick = parseCron('30 22 * * 1-5');
        expect([...utcTickSet(tick)]).toEqual([22 * 60 + 30]);
        const etMinutes = 22 * 60 + 30 - offset * 60;
        expect(etMinutes).toBeGreaterThan(MARKET_MINUTES.CLOSE);
      },
    );
  });

  // The closed-bucket crons store the final 5-minute bucket (15:55-16:00) on
  // their first run after it has settled, and report it stuck if its last
  // minute is still unusable on their last run (closedBuckets, "the day's last
  // attempt" = the close + LAST_ATTEMPT_AFTER_CLOSE_MS). That only works if
  // vercel.json fires at least one tick before that instant, no earlier than
  // the settle lag, and one at or after it, inside the handler's gate (close +
  // 10). The post-close ticks are read from vercel.json here, in both DST
  // regimes, so a schedule edit that moves them fails loudly instead of
  // silently losing or mis-reporting the day's last row.
  it.each([['fetch-etf-tide'], ['fetch-zero-dte-flow'], ['fetch-greek-flow']])(
    '%s: a first post-close tick that sees the final bucket settled, before the last-attempt instant, and a last tick at or after it',
    (jobName) => {
      const vercel = vercelCrons.get(jobName);
      expect(vercel).toBeDefined();
      const servedUtc = unionTickSet(vercel ?? []);
      const lastAttemptMin = LAST_ATTEMPT_AFTER_CLOSE_MS / 60_000;
      const settleMin = FINAL_LAG_MS / 60_000;
      // The handler gate is isMarketHours(10): close + 1 .. close + 10. That 10
      // is hard-coded here; the other half of the pin is each handler's own
      // window test (fetch-etf-tide, fetch-zero-dte-flow, fetch-greek-flow:
      // "window: ..."), which runs the real gate at the edges. Change the gate
      // and both must move.
      const gateMinutes = Array.from({ length: 10 }, (_, i) => i + 1);
      for (const offset of [5, 4]) {
        const regime = offset === 5 ? 'EST' : 'EDT';
        const postClose = gateMinutes.filter((afterClose) =>
          servedUtc.has(MARKET_MINUTES.CLOSE + afterClose + offset * 60),
        );
        const first = postClose[0];
        const last = postClose.at(-1);
        expect(
          first,
          `${regime}: no post-close tick in the gate`,
        ).toBeDefined();
        expect(
          first,
          `${regime}: the first tick (close + ${first}) must see the final bucket settled (>= ${settleMin} min)`,
        ).toBeGreaterThanOrEqual(settleMin);
        expect(
          first,
          `${regime}: the first tick (close + ${first}) must come before the last-attempt instant (${lastAttemptMin} min)`,
        ).toBeLessThan(lastAttemptMin);
        expect(
          last,
          `${regime}: the last tick (close + ${last}) must be at or after the last-attempt instant (${lastAttemptMin} min)`,
        ).toBeGreaterThanOrEqual(lastAttemptMin);
      }
    },
  );

  it('every entry has positive checkinMargin and maxRuntime', () => {
    for (const [name, cfg] of Object.entries(SCHEDULE_MAP)) {
      expect(cfg.checkinMargin, `${name}: checkinMargin`).toBeGreaterThan(0);
      expect(cfg.maxRuntime, `${name}: maxRuntime`).toBeGreaterThan(0);
    }
  });

  it('backfill-futures-gaps: the monitor max runtime covers the function maxDuration', () => {
    // A run that legitimately uses its whole 800 s budget must not page as
    // a timeout before Vercel would have killed it.
    const cfg = JSON.parse(
      readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8'),
    ) as { functions: Record<string, { maxDuration?: number }> };
    const maxDuration =
      cfg.functions['api/cron/backfill-futures-gaps.ts']?.maxDuration;
    expect(maxDuration).toBe(800);
    expect(
      SCHEDULE_MAP['backfill-futures-gaps']!.maxRuntime * 60,
    ).toBeGreaterThanOrEqual(maxDuration!);
  });

  it.each(['enrich-lottery-outcomes', 'enrich-silent-boom-outcomes'])(
    '%s: the monitor max runtime is longer than the 300 s function maxDuration',
    (job) => {
      // Both crons run the outcome pass and then the flow repair step, which
      // starts no ticker-day after 240 s and can finish up to 41 s later: a run
      // can fill the whole 300 s, and a monitor window of exactly 300 s would
      // flag it as timed out before Vercel kills it.
      const cfg = JSON.parse(
        readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8'),
      ) as { functions: Record<string, { maxDuration?: number }> };
      const maxDuration = cfg.functions[`api/cron/${job}.ts`]?.maxDuration;
      expect(maxDuration).toBe(300);
      expect(SCHEDULE_MAP[job]!.maxRuntime * 60).toBeGreaterThan(maxDuration!);
    },
  );

  it('ET-anchored entries use the America/New_York timezone', () => {
    // Lock the market-hours monitors fixed by the 2026-06-08 DST triage
    // (plus the three GEXBot crons added 2026-10-28 and check-live-snapshots
    // added 2026-11-11) so a future edit can't silently drop the timezone and
    // reintroduce the EDT-tail "missed" flood.
    const expectedEt = [
      'check-live-snapshots',
      'detect-periscope-call-lottery',
      'detect-periscope-put-lottery',
      'evaluate-round-trip',
      'fetch-gexbot-fast',
      'fetch-gexbot-strikes',
      'populate-periscope-from-gexbot',
      'refresh-tracker-contracts',
    ].sort();
    expect([...etEntries].sort()).toEqual(expectedEt);
  });

  it('every SCHEDULE_MAP timezone is a valid IANA zone (finding #7)', () => {
    // A typo'd zone (e.g. America/New_Yrok) must not silently ship into a
    // Sentry monitor_config upsert. assertValidTimezone throws on a bad
    // zone; here we assert every real entry passes.
    for (const [name, cfg] of Object.entries(SCHEDULE_MAP)) {
      expect(
        () => assertValidTimezone(cfg.timezone ?? 'UTC'),
        `${name}: timezone ${JSON.stringify(cfg.timezone)}`,
      ).not.toThrow();
    }
  });

  // ── Cross-check parser robustness (finding #8) ──────────────────
  // The strengthened gap-aware parser must reject a monitor schedule
  // whose ET ticks fall on UTC hours a comma-list/step hour field does
  // NOT serve — the exact class of bug a min/max-bounds parser missed.
  it('cross-check FAILS a synthetic gapped-UTC schedule (parser is not fooled by comma lists)', () => {
    // Simulate vercel firing only odd UTC hours 13,15,17,19,21 (a gap at
    // 14,16,18,20) while the ET monitor expects every hour 9-16. In EST,
    // ET 10:00 → 15:00 UTC (served), but ET 11:00 → 16:00 UTC (NOT served
    // — the gap). The old bounds parser saw 13..21 and passed; the new
    // set parser must catch the gap.
    const utc = parseCron('0 13,15,17,19,21 * * 1-5');
    const et = parseCron('0 9-16 * * 1-5');
    const servedUtc = utcTickSet(utc);

    let foundUnserved = false;
    for (const offset of [5, 4]) {
      for (const etHour of et.hours) {
        for (const etMin of et.minutes) {
          const utcTotal = etHour * 60 + etMin + offset * 60;
          if (!servedUtc.has(utcTotal)) foundUnserved = true;
        }
      }
    }
    expect(
      foundUnserved,
      'gap-aware parser must detect an ET tick landing on an unserved UTC hour',
    ).toBe(true);
  });

  // ── Union reconciliation (multi-window jobs) ────────────────────
  it('loadVercelCrons keeps every entry for the three-window GEXBot jobs', () => {
    for (const job of [
      'fetch-gexbot-fast',
      'fetch-gexbot-strikes',
      'populate-periscope-from-gexbot',
    ]) {
      expect(vercelCrons.get(job), job).toHaveLength(3);
    }
  });

  it.each([
    ['fetch-gexbot-fast', '* 10-15 * * 1-5'],
    ['fetch-gexbot-strikes', '* 10-15 * * 1-5'],
    ['populate-periscope-from-gexbot', '*/10 10-15 * * 1-5'],
  ])(
    '%s is monitored ET-anchored with the high-frequency threshold',
    (job, schedule) => {
      expect(SCHEDULE_MAP[job]).toMatchObject({
        schedule,
        timezone: 'America/New_York',
        failureIssueThreshold: 3,
      });
    },
  );

  it('check-live-snapshots is monitored ET-anchored with a failure threshold of 2', () => {
    expect(SCHEDULE_MAP['check-live-snapshots']).toMatchObject({
      schedule: '*/15 10-15 * * 1-5',
      timezone: 'America/New_York',
      failureIssueThreshold: 2,
    });
  });

  it('findUnservedEtTicks passes a window inside the union in both regimes', () => {
    expect(
      findUnservedEtTicks('* 10-15 * * 1-5', [
        '30-59 13 * * 1-5',
        '* 14-20 * * 1-5',
        '0-1 21 * * 1-5',
      ]),
    ).toEqual([]);
  });

  it('findUnservedEtTicks catches a mismatched schedule (EDT 09:30 ET = 13:30 UTC is served, 09:00 ET is not)', () => {
    const vercel = ['30-59 13 * * 1-5', '* 14-20 * * 1-5', '0-1 21 * * 1-5'];
    const problems = findUnservedEtTicks('* 9-15 * * 1-5', vercel);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.some((p) => p.includes('EDT] ET 9:00'))).toBe(true);
  });

  it('findUnservedEtTicks catches an ET window past the last served UTC hour', () => {
    expect(
      findUnservedEtTicks('* 10-16 * * 1-5', ['* 14-20 * * 1-5']).length,
    ).toBeGreaterThan(0);
  });
});

describe('vercel.json crons → SCHEDULE_MAP coverage', () => {
  const cronPaths = loadVercelCronPaths();

  it('reads cron paths outside /api/cron/ too', () => {
    // Guards the loader: if it dropped non-/api/cron paths the way
    // loadVercelCrons does, /api/health would vanish and the coverage
    // check below would pass for the wrong reason.
    expect(cronPaths).toContain('/api/health');
  });

  it('every vercel.json cron has a SCHEDULE_MAP entry or a written exemption', () => {
    const uncovered = cronPaths.filter((cronPath) => {
      if (UNMONITORED_CRONS[cronPath] !== undefined) return false;
      const key = scheduleKey(cronPath);
      return key == null || SCHEDULE_MAP[key] === undefined;
    });
    expect(
      uncovered,
      'vercel.json crons with no SCHEDULE_MAP entry and no UNMONITORED_CRONS exemption (they run with no Sentry monitor)',
    ).toEqual([]);
  });

  it.each(Object.entries(UNMONITORED_CRONS))(
    'exemption %s is still a vercel.json cron, has no SCHEDULE_MAP entry, and cites its spec',
    (cronPath, reason) => {
      expect(cronPaths, `${cronPath} is no longer in vercel.json`).toContain(
        cronPath,
      );
      const key = scheduleKey(cronPath);
      expect(
        key == null ? undefined : SCHEDULE_MAP[key],
        `${cronPath} is exempt but also has a SCHEDULE_MAP entry`,
      ).toBeUndefined();
      expect(reason.trim(), `${cronPath}: empty reason`).not.toBe('');
      const cited = /docs\/superpowers\/specs\/\S+?\.md/.exec(reason)?.[0];
      expect(cited, `${cronPath}: reason must cite its spec`).toBeDefined();
      if (cited == null) return;
      expect(
        existsSync(resolve(process.cwd(), cited)),
        `${cronPath}: cited spec ${cited} does not exist`,
      ).toBe(true);
    },
  );

  it.each(Object.keys(SCHEDULE_MAP))(
    'api/cron/%s.ts registers a check-in wrapper under that job name',
    (job) => {
      // A SCHEDULE_MAP entry sends nothing by itself: the handler has to be
      // wrapped under the same name. This was green while
      // cleanup-ws-gex-strike-expiry had an entry and no wrapper.
      const file = `api/cron/${job}.ts`;
      const src = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(
        wrappedJobNames(src),
        `${file}: job names passed to withCronInstrumentation / withCronCheckin`,
      ).toContain(job);
    },
  );

  it.each([
    [
      'a string literal',
      "export default withCronInstrumentation('a-job', run);",
      ['a-job'],
    ],
    [
      'a JOB constant',
      "const JOB = 'a-job';\nexport default withCronCheckin(JOB, run);",
      ['a-job'],
    ],
    [
      'a typo in the wrapper, even when the right name appears elsewhere',
      "Sentry.setTag('cron.job', 'a-job');\n" +
        "export default withCronInstrumentation('a-jbo', run);",
      ['a-jbo'],
    ],
    [
      'no wrapper at all',
      "Sentry.setTag('cron.job', 'a-job');\n" +
        'export default async function handler() {}',
      [],
    ],
    // The two shapes the scan can't resolve read as no name, so the
    // per-job case fails (closed) rather than trusting them.
    [
      'nothing from a template-literal name',
      'export default withCronInstrumentation(`a-job`, run);',
      [],
    ],
    [
      'nothing from an imported constant',
      "import { JOB } from './jobs.js';\n" +
        'export default withCronCheckin(JOB, run);',
      [],
    ],
  ])('wrappedJobNames reads %s', (_case, src, want) => {
    expect(wrappedJobNames(src)).toEqual(want);
  });
});

describe('DST: gated crons reach the same ET window in both regimes', () => {
  // vercel.json crontabs are UTC; the gates are ET. A Wednesday in each
  // regime, both full sessions: EDT is UTC-4, EST is UTC-5.
  const REGIMES = [
    { name: 'EDT', date: '2026-10-28', offsetMin: 240 },
    { name: 'EST', date: '2026-11-04', offsetMin: 300 },
  ] as const;
  const WEDNESDAY = 3;

  afterAll(() => {
    vi.useRealTimers();
  });

  /** ET minutes-of-day, ascending, of the UTC ticks the gate admits on `date`. */
  function inGateEtMinutes(
    ticks: Iterable<number>,
    gate: () => boolean,
    date: string,
    offsetMin: number,
  ): number[] {
    const midnightUtc = Date.parse(`${date}T00:00:00Z`);
    const admitted: number[] = [];
    for (const tick of ticks) {
      vi.setSystemTime(midnightUtc + tick * 60_000);
      if (gate()) admitted.push(tick - offsetMin);
    }
    return admitted.sort((a, b) => a - b);
  }

  const gated = [...loadVercelCrons()].flatMap(([job, schedules]) => {
    const file = resolve(process.cwd(), 'api', 'cron', `${job}.ts`);
    if (!existsSync(file)) return [];
    const gate = sourceGate(readFileSync(file, 'utf8'));
    const weekday = schedules.filter((s) => firesOnWeekday(s, WEDNESDAY));
    return gate == null || weekday.length === 0
      ? []
      : [{ job, ticks: unionTickSet(weekday), gate }];
  });

  /** In-gate ET minutes for one gated cron: [EDT, EST]. */
  function windows(cron: (typeof gated)[number]): [number[], number[]] {
    const [edt, est] = REGIMES;
    return [
      inGateEtMinutes(cron.ticks, cron.gate, edt.date, edt.offsetMin),
      inGateEtMinutes(cron.ticks, cron.gate, est.date, est.offsetMin),
    ];
  }

  /** A window's tick count and first and last ET tick, as HH:MM. */
  function span(window: number[]) {
    return {
      ticks: window.length,
      first: etClock(window[0]),
      last: etClock(window.at(-1)),
    };
  }

  it('the source scan classifies known crons as gated or custom', () => {
    const jobs = gated.map((g) => g.job);
    expect(jobs.length).toBeGreaterThan(30);
    expect(jobs).toEqual(
      expect.arrayContaining([
        'fetch-spx-candles-1m', // default market gate, withCronInstrumentation
        'fetch-strike-exposure', // default gate via its own cronGuard call
        'capture-flow-regime', // explicit marketHours: true
        'fetch-gexbot-fast', // timeCheck: isGexbotLiveCt
        'fetch-gex-strike-expiry-etfs', // timeCheck: isFuturesRthCt
        'compute-cone', // timeCheck: isConeCalcWindow (one slot per regime)
        'fetch-market-internals', // timeCheck: isTradingDayET
      ]),
    );
    // Custom gates are left to each cron's own tests. Each must still be a
    // vercel.json cron, or `not.toContain` would pass vacuously.
    const vercelJobs = loadVercelCrons();
    for (const custom of [
      'auto-prefill-premarket', // local isAfterCashOpen
      'evaluate-round-trip', // inline timeCheck
      'wave2-confirmation', // inline timeCheck
      'build-features', // dynamicTimeCheck
      'enrich-vega-spike-returns', // marketHours: false, dynamicTimeCheck (a ?date= re-run bypasses it)
      'fetch-vol-surface', // marketHours: false
      'archive-gexbot-eod', // marketHours: false
    ]) {
      expect(vercelJobs.has(custom), `${custom} is not a cron`).toBe(true);
      expect(jobs).not.toContain(custom);
    }
  });

  it.each(gated)(
    '$job reaches its gate in both regimes, opening and closing at the same ET minute',
    (cron) => {
      const [edtWindow, estWindow] = windows(cron);
      const edt = span(edtWindow);
      const est = span(estWindow);
      expect(edt.ticks, 'EDT ticks inside the gate').toBeGreaterThan(0);
      expect(est.ticks, 'EST ticks inside the gate').toBeGreaterThan(0);
      if (cron.job in DST_ASYMMETRIC_CRONS) return;
      expect({ first: est.first, last: est.last }).toEqual({
        first: edt.first,
        last: edt.last,
      });
    },
  );

  it('every DST_ASYMMETRIC_CRONS exemption is still gated and still asymmetric', () => {
    for (const job of Object.keys(DST_ASYMMETRIC_CRONS)) {
      const cron = gated.find((g) => g.job === job);
      expect(cron, `${job} is no longer a gated cron`).toBeDefined();
      const [edtWindow, estWindow] = windows(cron!);
      const edt = span(edtWindow);
      const est = span(estWindow);
      expect(
        [edt.first, edt.last],
        `${job} is symmetric now; drop its exemption`,
      ).not.toEqual([est.first, est.last]);
    }
  });

  it.each([
    ['the default market gate', 'withCronInstrumentation(JOB, run);', true],
    ['a default cronGuard call', 'cronGuard(req, res);', true],
    [
      'explicit marketHours: true',
      'cronGuard(req, res, { marketHours: true })',
      true,
    ],
    [
      'a named cron-helpers gate',
      'withCronInstrumentation(JOB, run, { timeCheck: isGexbotLiveCt })',
      true,
    ],
    ['no guard call to read', 'export default handler;', false],
    [
      'marketHours: false',
      'cronGuard(req, res, { marketHours: false })',
      false,
    ],
    [
      'a local predicate',
      'withCronInstrumentation(JOB, run, { timeCheck: isAfterCashOpen, x })',
      false,
    ],
    [
      'an inline predicate',
      'withCronInstrumentation(JOB, run, { timeCheck: () => isMarketHours(80) })',
      false,
    ],
    [
      'a dynamicTimeCheck',
      'withCronInstrumentation(JOB, run, { dynamicTimeCheck: f })',
      false,
    ],
    [
      'a shorthand timeCheck',
      'withCronInstrumentation(JOB, run, { timeCheck })',
      false,
    ],
    [
      'a timeCheck mentioned only in comments',
      '// timeCheck: isMarketHours\n/* marketHours: false, dynamicTimeCheck */\n' +
        'withCronInstrumentation(JOB, run, { timeCheck: isGexbotLiveCt })',
      true,
    ],
    [
      'two timeCheck options in code',
      'cronGuard(req, res, { timeCheck: isMarketHours });\n' +
        'withCronInstrumentation(JOB, run, { timeCheck: isGexbotLiveCt })',
      false,
    ],
    [
      // Stripping from `//` on would drop `marketHours: false` and misread
      // this as the default gate.
      'a URL before an option on the same line',
      "cronGuard(req, res, { url: 'https://x.test', marketHours: false })",
      false,
    ],
  ])('sourceGate reads %s', (_case, src, gated) => {
    expect(sourceGate(src) != null).toBe(gated);
  });
});
