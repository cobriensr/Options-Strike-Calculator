/**
 * Futures context formatting for the /api/analyze endpoint.
 *
 * Reads the latest futures_snapshots row per symbol plus the futures_bars
 * bar that priced it, and assembles a human-readable context block that
 * Claude can use for analysis. A symbol whose underlying bar is older
 * than MAX_PRICE_AGE_MS (relative to the analysis reference time) is
 * omitted and named in an "Omitted (stale)" note: the snapshot cron
 * keeps writing fresh-timestamped rows with a frozen price when the bar
 * feed dies, so the snapshot's own ts says nothing about the price.
 *
 * The block also carries the VIX term structure (spot VIX / VIX3M plus
 * UW's VIX-futures label) from vix-term-structure.ts. Every source is
 * "now" with no history, so it appears only for a run made within
 * VIX_FORWARD_TOLERANCE_MS of its reference time (in practice, live runs).
 *
 * The ES section's last line is the ES-SPX basis, read from same-minute ES
 * and SPX 1-minute bars (es-spx-basis.ts), not from the snapshot price. ES
 * trades above SPX by its carry, so the size of the basis is no signal: the
 * line labels its change since the session's 8:30-8:34 CT reference.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { z } from 'zod';
import {
  readCurrentBasis,
  readOpeningBasis,
  type CurrentBasis,
} from './es-spx-basis.js';
import { fmtPct, fmtPrice, formatSigned } from './format-helpers.js';
import logger from './logger.js';
import { numOrNull } from './numeric-coercion.js';
import { metrics, Sentry } from './sentry.js';
import {
  fetchVixTermStructure,
  type LiveVixTermReading,
  type VixTermBand,
  type VixTermReading,
} from './vix-term-structure.js';
import { getMarketCloseHourET } from '../../src/data/marketHours.js';
import {
  etWallClockToUtcIso,
  getCTTime,
  getETDateStr,
} from '../../src/utils/timezone.js';

type Sql = NeonQueryFunction<false, false>;

// ── Row schemas ────────────────────────────────────────────
//
// Neon returns rows as untyped `Record<string, unknown>` arrays. Parsing
// each row through Zod catches schema drift the day it happens (column
// renames, type changes) instead of letting stale assumptions leak into
// the Claude prompt.

const futuresSnapshotSchema = z.object({
  symbol: z.string(),
  // TIMESTAMPTZ columns — Neon may hand back a Date or an ISO string; an
  // unparseable value fails validation and the row is dropped.
  ts: z.coerce.date(),
  // Latest futures_bars ts at-or-before the snapshot, i.e. the bar that
  // priced it. Null when no bar exists — nothing backs the price.
  bar_ts: z.coerce.date().nullable(),
  price: z.string(),
  change_1h_pct: z.string().nullable(),
  change_day_pct: z.string().nullable(),
  volume_ratio: z.string().nullable(),
});
type FuturesSnapshot = z.infer<typeof futuresSnapshotSchema>;

/**
 * A symbol whose price comes from a bar older than this (relative to the
 * analysis reference time) is omitted. Bars are 1-minute and the
 * snapshot cron runs every 5 minutes, so a healthy price is at most ~6
 * minutes old; 15 minutes tolerates about two missed cron runs.
 */
const MAX_PRICE_AGE_MS = 15 * 60 * 1000;
const MAX_PRICE_AGE_MIN = MAX_PRICE_AGE_MS / 60_000;

/**
 * How far wall clock may be past the reference time and still show the
 * VIX term structure. Its sources (Schwab quotes, UW's label) are all
 * "now", so anything shown is up to this much look-ahead for the run.
 *
 * Live entry times are snapped DOWN to 5 minutes (useAutoFill.ts and
 * App.tsx handleResumeLive: `Math.floor(minute / 5) * 5`), so a live run
 * lands up to 4m59s after its reference time; 6 min = that snap + 1 min
 * of slack. Any tighter and live runs would lose the section most of the
 * time. The leak is therefore bounded at 6 min and only reaches runs made
 * within 6 min of their reference time — in practice, live runs. Replays
 * and backtests fall outside it and get no VIX section (and make no calls).
 */
const VIX_FORWARD_TOLERANCE_MS = 6 * 60 * 1000;

/**
 * The VIX term structure as the prompt may use it. `live` is dropped when
 * its quotes are more than MAX_PRICE_AGE_MS older than the reference time.
 * `priorClose` is the prior cash session's close (Schwab `closePrice`).
 */
interface VixTermContext {
  live: LiveVixTermReading | null;
  priorClose: VixTermReading | null;
  futuresRegime: VixTermBand | null;
}

/**
 * The two basis readings the ES line prints: the current basis (with its
 * newest paired bar) and the 8:30-8:34 CT reference, null when the session
 * has no reference yet. The whole value is null, and the line omitted, when
 * there is no current basis or when either read failed: a line printed
 * without a label would tell Claude there is no reference.
 */
interface EsBasisReadings {
  current: CurrentBasis;
  reference: number | null;
}

interface DerivedSignals {
  esBasis: EsBasisReadings | null;
  nqEsRatio: number | null;
  vixTerm: VixTermContext | null;
}

// ── Helpers ────────────────────────────────────────────────

/**
 * The label follows the figure printed beside it (repo-wide call 6): 1.96
 * prints "2.0×" and is VERY ELEVATED, as a 2.0 is.
 */
function fmtVolRatio(val: number): string {
  const printed = Number(val.toFixed(1));
  const label =
    printed >= 2.0
      ? 'VERY ELEVATED'
      : printed >= 1.3
        ? 'ELEVATED'
        : printed >= 0.7
          ? 'NORMAL'
          : 'LOW';
  return `${printed.toFixed(1)}× 20-day avg — ${label}`;
}

/**
 * A snapshot's day change as `fmtPct` prints it, or null when it has none. The
 * figure (`change_day_pct`) runs from the close of the first 1-minute bar at or
 * after 8:30 CT, not from the previous close (`changeDayPct` in
 * `computeSnapshot`, futures-derive.ts), so the block labels it "Since 8:30 CT".
 * The cross-asset labels compare this, not the raw figure (repo-wide call 6): a
 * ZN change of 0.0996 prints "+0.10%", so it is not "flat", and one of 0.1049
 * prints "+0.10%", so it is not "bonds rallying". The figure is read back from
 * `fmtPct`'s own text, so the rounding is the printer's and cannot drift from
 * it. A change that prints "0.00%" (fmtPct prints a zero with no sign) reads as
 * 0, and 0 has no side: the alignment lines and the "ZN flat" line leave it out.
 */
function printedDayChange(
  snapshot: FuturesSnapshot | undefined,
): number | null {
  const raw = numOrNull(snapshot?.change_day_pct);
  return raw == null ? null : Number.parseFloat(fmtPct(raw));
}

/**
 * The ES-SPX basis line: the current basis, the CT clock time of its newest
 * paired bar, and, with a reference, the reference, the change and its label.
 *
 *   ES-SPX Basis: +10.1 pts at 10:13 CT (8:30-8:34 CT reference +10.3, change -0.2: normal)
 *   ES-SPX Basis: +10.1 pts at 8:33 CT (no 8:30-8:34 CT reference)
 *
 * The change is the difference of the two printed figures (repo-wide call 6),
 * so the line's own numbers add up, and the label reads that printed change:
 * up to 3.5 pts either way is "normal", up to 6 is "wide", beyond is "STRESS".
 * The prompt states the same edges (analyze-prompts.ts, "ES-SPX Basis:"); a
 * change that prints 3.5 is normal and one that prints 6.0 is wide.
 */
function formatBasisLine({ current, reference }: EsBasisReadings): string {
  const { hour, minute } = getCTTime(current.newestTs);
  const clock = `${hour}:${String(minute).padStart(2, '0')} CT`;
  const printedCurrent = Number(current.basis.toFixed(1));
  const head = `  ES-SPX Basis: ${formatSigned(printedCurrent, { digits: 1 })} pts at ${clock}`;
  if (reference == null) return `${head} (no 8:30-8:34 CT reference)`;

  const printedReference = Number(reference.toFixed(1));
  const change = Number((printedCurrent - printedReference).toFixed(1));
  const size = Math.abs(change);
  const label = size <= 3.5 ? 'normal' : size <= 6 ? 'wide' : 'STRESS';
  return `${head} (8:30-8:34 CT reference ${formatSigned(printedReference, { digits: 1 })}, change ${formatSigned(change, { digits: 1 })}: ${label})`;
}

// ── Per-symbol renderers ──────────────────────────────────
//
// Each renderer takes the snapshot map (so it can resolve cross-symbol
// references like NQ-vs-ES alignment or ZN flight-to-safety) plus the
// computed `derived` signals, and returns the lines for its section.
// Returns `null` when the symbol's snapshot is missing — the orchestrator
// drops null entries before joining sections.
//
// Cross-symbol references stay with their owning renderer rather than
// living in the orchestrator. This keeps the conditional cross-talk
// readable next to the symbol that owns the section, at the cost of
// each cross-referencing renderer reading two snapshots from the map.

type Renderer = (
  bySymbol: Map<string, FuturesSnapshot>,
  derived: DerivedSignals,
) => string[] | null;

const renderEs: Renderer = (bySymbol, derived) => {
  const es = bySymbol.get('ES');
  if (!es) return null;

  const esPrice = numOrNull(es.price);
  const lines = [
    `ES Futures (/ES):`,
    `  Current: ${fmtPrice(esPrice)} | 1H: ${fmtPct(numOrNull(es.change_1h_pct))} | Since 8:30 CT: ${fmtPct(numOrNull(es.change_day_pct))}`,
  ];
  const volRatio = numOrNull(es.volume_ratio);
  if (volRatio != null) {
    lines.push(`  Volume Ratio: ${fmtVolRatio(volRatio)}`);
  }
  if (derived.esBasis != null) {
    lines.push(formatBasisLine(derived.esBasis));
  }
  return lines;
};

const renderNq: Renderer = (bySymbol, derived) => {
  const nq = bySymbol.get('NQ');
  if (!nq) return null;

  const lines = [
    `NQ Futures (/NQ):`,
    `  Current: ${fmtPrice(numOrNull(nq.price))} | 1H: ${fmtPct(numOrNull(nq.change_1h_pct))} | Since 8:30 CT: ${fmtPct(numOrNull(nq.change_day_pct))}`,
  ];
  if (derived.nqEsRatio != null) {
    lines.push(`  NQ/ES Ratio: ${derived.nqEsRatio.toFixed(3)}`);
  }
  // Divergence check: compare NQ and ES day direction, as printed. A leg that
  // prints 0.00% has no direction, so the line is left out.
  const esDay = printedDayChange(bySymbol.get('ES'));
  const nqDay = printedDayChange(nq);
  if (esDay != null && nqDay != null && esDay !== 0 && nqDay !== 0) {
    const aligned = Math.sign(esDay) === Math.sign(nqDay);
    lines.push(`  NQ-ES Direction: ${aligned ? 'ALIGNED' : 'DIVERGING'}`);
  }
  return lines;
};

function fmtVixReading(r: VixTermReading): string {
  return `VIX ${fmtPrice(r.vix)} / VIX3M ${fmtPrice(r.vix3m)} = ${r.ratio.toFixed(3)} (${r.band})`;
}

/** Spot VIX / VIX3M section; reads only `derived.vixTerm`. */
const renderVix: Renderer = (_bySymbol, derived) => {
  const term = derived.vixTerm;
  if (term == null) return null;
  const { live, priorClose, futuresRegime } = term;

  const lines = [`VIX Term Structure (VIX/VIX3M):`];
  lines.push(live ? `  Live: ${fmtVixReading(live)}` : `  Live: unavailable`);
  if (priorClose) {
    lines.push(`  Prior close: ${fmtVixReading(priorClose)}`);
  }
  if (futuresRegime) {
    lines.push(
      `  VIX futures regime (front two VX futures, current): ${futuresRegime}`,
    );
  }
  if (live && priorClose && live.band !== priorClose.band) {
    lines.push(
      `  Shift: ${priorClose.band} at the prior close → ${live.band} live`,
    );
  }

  // Band signals describe today's regime, so only a live reading gives one.
  if (live?.band === 'BACKWARDATION') {
    lines.push(`  Signal: Near-term stress priced in.`);
  } else if (live?.band === 'CONTANGO') {
    lines.push(`  Signal: Normal vol regime. Favorable for premium selling.`);
  }
  return lines;
};

const renderZn: Renderer = (bySymbol) => {
  const zn = bySymbol.get('ZN');
  if (!zn) return null;

  const lines = [
    `10Y Treasury (/ZN):`,
    `  Current: ${fmtPrice(numOrNull(zn.price))} | 1H: ${fmtPct(numOrNull(zn.change_1h_pct))} | Since 8:30 CT: ${fmtPct(numOrNull(zn.change_day_pct))}`,
  ];
  // Flight-to-safety check, on the changes as printed
  const znDay = printedDayChange(zn);
  const esDay = printedDayChange(bySymbol.get('ES'));
  if (znDay != null && esDay != null) {
    if (znDay > 0.1 && esDay < -0.2) {
      lines.push(
        `  Signal: FLIGHT TO SAFETY — bonds rallying + equities selling. Trending day likely.`,
      );
    } else if (znDay < -0.1 && esDay < -0.2) {
      lines.push(
        `  Signal: Broad liquidation — bonds and equities selling. Snapback reversal possible.`,
      );
    } else if (Math.abs(znDay) < 0.1 && esDay !== 0) {
      // An equity move to explain: ES printing 0.00% has none.
      lines.push(`  Signal: ZN flat — equity move is not macro-driven.`);
    }
  }
  return lines;
};

const renderRty: Renderer = (bySymbol) => {
  const rty = bySymbol.get('RTY');
  if (!rty) return null;

  const lines = [
    `Russell 2000 (/RTY):`,
    `  Current: ${fmtPrice(numOrNull(rty.price))} | 1H: ${fmtPct(numOrNull(rty.change_1h_pct))} | Since 8:30 CT: ${fmtPct(numOrNull(rty.change_day_pct))}`,
  ];
  const rtyDay = printedDayChange(rty);
  const esDay = printedDayChange(bySymbol.get('ES'));
  // A leg that prints 0.00% has no direction, so the line is left out.
  if (rtyDay != null && esDay != null && rtyDay !== 0 && esDay !== 0) {
    const aligned = Math.sign(rtyDay) === Math.sign(esDay);
    lines.push(
      `  RTY-ES Breadth: ${aligned ? 'ALIGNED (broad move)' : 'DIVERGING (narrow/fragile)'}`,
    );
  }
  return lines;
};

const renderCl: Renderer = (bySymbol) => {
  const cl = bySymbol.get('CL');
  if (!cl) return null;

  const lines = [
    `Crude Oil (/CL):`,
    `  Current: ${fmtPrice(numOrNull(cl.price))} | 1H: ${fmtPct(numOrNull(cl.change_1h_pct))} | Since 8:30 CT: ${fmtPct(numOrNull(cl.change_day_pct))}`,
  ];
  const clDay = printedDayChange(cl);
  if (clDay != null) {
    if (clDay < -2) {
      lines.push(
        `  Signal: Oil weakness → inflation expectations easing → vol compression favorable`,
      );
    } else if (clDay > 2) {
      lines.push(
        `  Signal: Oil strength → inflation/geopolitical risk → vol expansion likely`,
      );
    }
  }
  return lines;
};

const renderGc: Renderer = (bySymbol) => {
  const gc = bySymbol.get('GC');
  if (!gc) return null;

  const lines = [
    `Gold (/GC):`,
    `  Current: ${fmtPrice(numOrNull(gc.price))} | 1H: ${fmtPct(numOrNull(gc.change_1h_pct))} | Since 8:30 CT: ${fmtPct(numOrNull(gc.change_day_pct))}`,
  ];
  const gcDay = printedDayChange(gc);
  const esDay = printedDayChange(bySymbol.get('ES'));
  const znDay = printedDayChange(bySymbol.get('ZN'));
  if (gcDay != null && esDay != null) {
    if (gcDay > 0.5 && esDay < -0.2) {
      lines.push(
        `  Signal: SAFE HAVEN BID — gold rising while equities fall. Fear-driven positioning.`,
      );
      if (znDay != null && znDay > 0.1) {
        lines.push(
          `  Gold + Bonds both bid = HIGH-CONVICTION flight to safety.`,
        );
      }
    } else if (gcDay < -0.5 && esDay > 0.2) {
      lines.push(
        `  Signal: Risk-on rotation — gold sold as equities rally. Favorable for premium selling.`,
      );
    }
  }
  return lines;
};

// Renderer iteration order is the section order in the prompt
// (ES → NQ → VIX → ZN → RTY → CL → GC). DX and VX1/VX2 have no
// renderer: DX (ICE) and VX (Cboe CFE) were never on a feed we still
// have, so any such snapshot row left in the table is ignored. The VIX
// section comes from spot VIX / VIX3M instead.
const SYMBOL_RENDERERS: ReadonlyArray<readonly [string, Renderer]> = [
  ['ES', renderEs],
  ['NQ', renderNq],
  ['VIX', renderVix],
  ['ZN', renderZn],
  ['RTY', renderRty],
  ['CL', renderCl],
  ['GC', renderGc],
];

/**
 * futures_snapshots / futures_bars symbols to read, in section order.
 * The query returns rows in this order, so the stale note lists symbols
 * in it too.
 */
const CONTEXT_SYMBOLS: readonly string[] = [
  'ES',
  'NQ',
  'ZN',
  'RTY',
  'CL',
  'GC',
];

// ── Core formatter ─────────────────────────────────────────

/**
 * The moment freshness is judged against, and the upper bound of the
 * read so later rows can't leak in: the entry-time cutoff (`asOf`) when
 * it parses, else the analysis date's actual cash close (13:00 ET on
 * early-close days, 16:00 ET otherwise, including holidays) — so a
 * historical run with no entry time still reads that day's session
 * rather than being judged against today's wall clock. Either is then
 * clamped to wall clock (the calculator defaults to 10:00 AM CT outside
 * market hours, which can be in the future).
 */
function resolveReferenceTime(
  analysisDate: string,
  asOf: string | undefined,
): Date {
  const now = new Date();
  const cutoff = parseIso(asOf) ?? sessionClose(analysisDate);
  if (cutoff == null) return now;
  return cutoff < now ? cutoff : now;
}

/** The date's cash close: 13:00 ET on early-close days, else 16:00 ET. */
function sessionClose(analysisDate: string): Date | null {
  const closeMinuteET = (getMarketCloseHourET(analysisDate) ?? 16) * 60;
  return parseIso(etWallClockToUtcIso(analysisDate, closeMinuteET));
}

function parseIso(iso: string | null | undefined): Date | null {
  if (iso == null) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * One query: for each CONTEXT_SYMBOLS entry, the latest futures_snapshots
 * row at-or-before the reference time (seek on UNIQUE(symbol, ts)) and
 * the latest futures_bars ts at-or-before that snapshot (seek on
 * idx_futures_bars_symbol_ts). Rows failing schema validation are dropped
 * with a warning; a query failure is reported and yields no rows, so the
 * VIX section can still render.
 */
async function readFuturesSnapshots(
  sql: Sql,
  referenceIso: string,
): Promise<FuturesSnapshot[]> {
  const snapshots: FuturesSnapshot[] = [];
  try {
    const rawRows = await sql`
      SELECT s.symbol, snap.ts, bar.bar_ts, snap.price,
             snap.change_1h_pct, snap.change_day_pct, snap.volume_ratio
      FROM unnest(${CONTEXT_SYMBOLS as string[]}::text[])
        WITH ORDINALITY AS s(symbol, ord)
      CROSS JOIN LATERAL (
        SELECT ts, price, change_1h_pct, change_day_pct, volume_ratio
        FROM futures_snapshots
        WHERE symbol = s.symbol AND ts <= ${referenceIso}
        ORDER BY ts DESC
        LIMIT 1
      ) AS snap
      CROSS JOIN LATERAL (
        SELECT MAX(ts) AS bar_ts
        FROM futures_bars
        WHERE symbol = s.symbol AND ts <= snap.ts
      ) AS bar
      ORDER BY s.ord
    `;
    for (const row of rawRows) {
      const parsed = futuresSnapshotSchema.safeParse(row);
      if (parsed.success) {
        snapshots.push(parsed.data);
      } else {
        logger.warn(
          { issues: parsed.error.issues, row },
          'futures_snapshots row failed schema validation — dropping',
        );
      }
    }
  } catch (err) {
    logger.warn(
      { err },
      'futures context query failed — omitting futures symbols',
    );
    metrics.increment('futures_context.fetch_error');
    Sentry.captureException(err);
    return [];
  }
  return snapshots;
}

/**
 * The VIX term structure for this analysis, or null when there is
 * nothing usable. Every source is "now", so the gate is wall clock, not
 * the quotes' own timestamps: a run made more than
 * VIX_FORWARD_TOLERANCE_MS after its reference time (a replay, a
 * backtest, another date) gets nothing and makes no calls. Within the
 * gate, a live reading whose quotes are more than MAX_PRICE_AGE_MS older
 * than the reference time is dropped as stale.
 */
async function resolveVixTerm(
  analysisDate: string,
  referenceTime: Date,
): Promise<VixTermContext | null> {
  const now = new Date();
  if (analysisDate !== getETDateStr(now)) return null;
  if (now.getTime() - referenceTime.getTime() > VIX_FORWARD_TOLERANCE_MS) {
    return null;
  }

  const term = await fetchVixTermStructure();
  const liveMs = term.live ? Date.parse(term.live.asOf) : Number.NaN;
  const live =
    Number.isFinite(liveMs) &&
    referenceTime.getTime() - liveMs <= MAX_PRICE_AGE_MS
      ? term.live
      : null;
  const { priorClose, futuresRegime } = term;
  if (live == null && priorClose == null && futuresRegime == null) {
    return null;
  }
  return { live, priorClose, futuresRegime };
}

/**
 * One basis read's outcome. `value` is null when the read found no reading
 * and when it failed; `failed` tells the two apart.
 */
interface BasisRead<T> {
  value: T | null;
  failed: boolean;
}

/**
 * Run one basis read, turning a rejection into `{ value: null, failed: true }`
 * after an error log and a Sentry capture, so the caller can tell "no reading
 * yet" from "the read broke".
 */
async function attemptBasisRead<T>(
  read: 'current' | 'opening',
  run: () => Promise<T | null>,
): Promise<BasisRead<T>> {
  try {
    return { value: await run(), failed: false };
  } catch (err) {
    logger.error(
      { err, read },
      'ES-SPX basis read failed — omitting the basis line',
    );
    Sentry.captureException(err);
    return { value: null, failed: true };
  }
}

/**
 * The ES-SPX basis readings for this analysis, as of the reference time: the
 * current basis (median of the last 5 closed same-minute bars) and the
 * 8:30-8:34 CT reference of `analysisDate`. Null, and no basis line, when
 * there is no current basis, and when either read fails: the line without a
 * label would tell Claude there is no reference. A missing reference alone
 * (the session's first minutes) keeps the line, with a note in its place.
 */
async function resolveEsBasis(
  sql: Sql,
  analysisDate: string,
  referenceTime: Date,
): Promise<EsBasisReadings | null> {
  const [current, reference] = await Promise.all([
    attemptBasisRead('current', () => readCurrentBasis(sql, referenceTime)),
    attemptBasisRead('opening', () =>
      readOpeningBasis(sql, analysisDate, referenceTime),
    ),
  ]);
  // A failed current read has no value, so it leaves with "no current basis".
  if (current.value == null || reference.failed) return null;
  return { current: current.value, reference: reference.value };
}

/**
 * Build the futures context block for Claude analysis.
 *
 * Freshness is the age of the bar behind each snapshot — the price the
 * snapshot actually carries — not the snapshot's write time. A symbol
 * with no snapshot at all is simply absent (never existed); a symbol
 * whose bar is stale or missing is dropped from every section and
 * derivation and named in a trailing "Omitted (stale …)" note.
 *
 * Returns null when nothing is left to render (no fresh futures and no
 * VIX term structure); the caller then lists "Futures Context" in the
 * unavailable-data manifest.
 *
 * @param asOf - optional ISO entry-time cutoff (`parseEntryTimeAsUtc`)
 */
export async function formatFuturesForClaude(
  sql: Sql,
  analysisDate: string,
  asOf?: string,
): Promise<string | null> {
  const referenceTime = resolveReferenceTime(analysisDate, asOf);
  const referenceIso = referenceTime.toISOString();
  // The basis reads start with the snapshot query, not after it.
  const [snapshots, vixTerm, esBasis] = await Promise.all([
    readFuturesSnapshots(sql, referenceIso),
    resolveVixTerm(analysisDate, referenceTime),
    resolveEsBasis(sql, analysisDate, referenceTime),
  ]);

  // Build a lookup map of fresh-priced snapshots only — a stale row must
  // not feed its own section or any cross-symbol derivation (ratios,
  // flight-to-safety). The basis line lives in the ES section, so a stale
  // or missing ES price drops it too.
  const bySymbol = new Map<string, FuturesSnapshot>();
  const stale: Array<{
    symbol: string;
    barTs: string | null;
    ageMin: number | null;
  }> = [];
  for (const row of snapshots) {
    const ageMs =
      row.bar_ts == null
        ? null
        : referenceTime.getTime() - row.bar_ts.getTime();
    if (ageMs == null || ageMs > MAX_PRICE_AGE_MS) {
      stale.push({
        symbol: row.symbol,
        barTs: row.bar_ts?.toISOString() ?? null,
        ageMin: ageMs == null ? null : Math.round(ageMs / 60_000),
      });
    } else {
      bySymbol.set(row.symbol, row);
    }
  }
  if (stale.length > 0) {
    logger.warn(
      { stale, referenceTime: referenceIso },
      'futures price stale — omitting symbols from analyze context',
    );
    metrics.increment('futures_context.stale_snapshot');
  }

  const derived: DerivedSignals = {
    ...computeDerivedSignals(bySymbol),
    esBasis,
    vixTerm,
  };

  // Per-symbol sections via the renderer table.
  const sections: string[] = [];
  for (const [, renderer] of SYMBOL_RENDERERS) {
    const lines = renderer(bySymbol, derived);
    if (lines) sections.push(lines.join('\n'));
  }

  if (sections.length === 0) return null;

  // Name what was dropped so Claude can tell "stale" from "never existed".
  if (stale.length > 0) {
    const names = stale.map((s) => s.symbol).join(', ');
    sections.push(`Omitted (stale >${MAX_PRICE_AGE_MIN}m): ${names}`);
  }

  return '## Futures Context\n\n' + sections.join('\n\n');
}

// ── Derived signals ────────────────────────────────────────

/**
 * The signals computed from the fresh snapshots. The ES-SPX basis is not one
 * of them: it comes from same-minute bars (`resolveEsBasis`), not from the
 * snapshot price.
 */
function computeDerivedSignals(
  bySymbol: Map<string, FuturesSnapshot>,
): Pick<DerivedSignals, 'nqEsRatio'> {
  const result: Pick<DerivedSignals, 'nqEsRatio'> = {
    nqEsRatio: null,
  };

  // NQ/ES ratio
  const esPrice = numOrNull(bySymbol.get('ES')?.price ?? null);
  const nqPrice = numOrNull(bySymbol.get('NQ')?.price ?? null);
  if (nqPrice != null && esPrice != null && esPrice > 0) {
    result.nqEsRatio = nqPrice / esPrice;
  }

  return result;
}
