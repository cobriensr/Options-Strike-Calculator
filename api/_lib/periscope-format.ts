/**
 * Periscope exposure formatter for the analyze endpoint. The slice's
 * source decides how its values are labelled (owner decision D1 revised,
 * 2026-10-29): before the 2026-05-26 cutover they are UW Periscope's
 * market-maker position estimates; from it on they are GEXBot values in
 * GEXBot's taker-side sign (positive = traders net long that Greek at the
 * strike), never converted to an MM sign.
 *
 * Replaces the screenshot workflow: instead of pasting a UW Periscope
 * heat-map image and relying on vision OCR, this module reads the
 * `periscope_snapshots` table (written by the retired UW Periscope scraper
 * before 2026-05-26, by `populate-periscope-from-gexbot` since) and emits
 * a structured text block Claude can quote magnitudes from directly.
 *
 * Three queries per call:
 *   1. Latest slot at or before `asOf`         — primary structural read
 *   2. Slot ~10 min prior                       — momentum / sign-flip
 *      (orange-bar equivalent, since UW's "dot"
 *      is not in our schema)
 *   3. cone_levels + cone_breach_events for the day — Phase 1 outputs
 *
 * For a UW (scraper) slice the output mirrors the periscope skill's
 * market-maker reading model: top +γ floor / ceiling near spot, top −γ
 * acceleration zones, charm tally near spot, extreme charm and vanna
 * magnitudes, sign-flip strikes, and cone status. A GEXBot slice gets the
 * same numbers labelled by taker side, with no floor / ceiling /
 * acceleration reading. Spot is supplied by the caller (from `index_candles_1m`,
 * never the chart's red-dotted line — same rule the skill enforces).
 */

import { getDb } from './db.js';
import { fetchConeLevels, type ConeLevels } from './cone-levels.js';
import { formatSigned } from './format-helpers.js';
import {
  PERISCOPE_GEXBOT_CUTOVER,
  PERISCOPE_SOURCE,
  periscopeSourceAt,
  type PeriscopeSource,
} from '../../src/utils/periscope-source.js';

/** Lower bound for a scraper-era prior: before any periscope_snapshots row. */
const SCRAPER_ERA_START = '1970-01-01T00:00:00Z';

/**
 * The block's title, per source. Only a UW slice is called Periscope: in
 * the analyze prompt "Periscope" always means UW Periscope, and a GEXBot
 * block is not Periscope data (owner decision D1 revised, 2026-10-29).
 */
const BLOCK_TITLE: Record<PeriscopeSource | 'unknown', string> = {
  // A future UW-websocket slice is UW Periscope data too: give it this
  // title, and analyze-context's "Periscope Exposure — UW Periscope"
  // section, which the system prompt uses to decide UW Periscope is present.
  scraper: 'Periscope exposure (UW Periscope, market-maker position estimate)',
  gexbot:
    'GEXBot exposure (taker-side sign: positive = traders net long that Greek at the strike)',
  unknown: 'Exposure (source unknown)',
};

/**
 * The charm sub-heading. "Mechanical /ES buy into close" is the UW-era
 * market-maker reading; it does not carry over to GEXBot's taker flow.
 */
const CHARM_HEADER: Record<PeriscopeSource, string> = {
  scraper: 'Charm flow (positive = mechanical /ES BUY into close):',
  gexbot:
    'Charm (GEXBot, taker-side sign: positive = traders net long charm at the strike):',
};

interface TopologyLabels {
  title: string;
  ceiling: string;
  floor: string;
  accel: string;
  flips: string;
  vanna: string;
}

/**
 * Gamma-topology labels. Floor / ceiling / acceleration and "regime change"
 * are the UW-era market-maker hedge read, so only a scraper slice gets
 * them; any other slice is described by taker side (owner decision D1
 * revised, 2026-10-29).
 */
const MM_TOPOLOGY: TopologyLabels = {
  title: 'Gamma topology (±100 of spot):',
  ceiling: '+γ ceiling',
  floor: '+γ floor',
  accel: '−γ acceleration (top 3)',
  flips: 'Gamma sign flips since prior slice (regime change at strike):',
  vanna: 'Vanna pressure (vol-shock sensitivity):',
};

const TAKER_TOPOLOGY: TopologyLabels = {
  title: 'Gamma by strike (±100 of spot):',
  ceiling: 'Largest taker-long γ above spot',
  floor: 'Largest taker-long γ below spot',
  accel: 'Largest taker-short γ (top 3)',
  flips: 'Gamma sign changes since prior slice:',
  vanna: 'Vanna (largest by size):',
};

/** The formatted block plus the feed behind it, so callers can frame it. */
export interface PeriscopeContextBlock {
  text: string;
  source: PeriscopeSource | null;
}

export interface PeriscopeRow {
  strike: number;
  value: number;
}

export interface PeriscopeSlot {
  capturedAt: string;
  expiry: string;
  gamma: PeriscopeRow[];
  charm: PeriscopeRow[];
  vanna: PeriscopeRow[];
}

export interface ConeBreach {
  direction: 'upper' | 'lower';
  breachTime: string;
  spotAtBreach: number;
  ptsPastBound: number;
}

const NEAR_SPOT_HALFWIDTH = 50;
const WIDE_SPOT_HALFWIDTH = 100;

/**
 * Fetch the latest captured Periscope slot at or before `asOf` for the
 * given expiry. Returns null when no rows exist yet (e.g. pre-market on
 * a fresh day before the scraper's first RTH tick).
 */
export async function fetchLatestPeriscopeSlot(
  expiry: string,
  asOf?: string,
): Promise<PeriscopeSlot | null> {
  const sql = getDb();
  const slotRows = asOf
    ? await sql`
        SELECT MAX(captured_at) AS captured_at
        FROM periscope_snapshots
        WHERE expiry = ${expiry} AND captured_at <= ${asOf}
      `
    : await sql`
        SELECT MAX(captured_at) AS captured_at
        FROM periscope_snapshots
        WHERE expiry = ${expiry}
      `;
  const capturedAt = (slotRows[0] as { captured_at: string | Date | null })
    ?.captured_at;
  if (capturedAt == null) return null;

  return loadSlot(expiry, capturedAt);
}

/**
 * Fetch the slot immediately preceding `latestCapturedAt` for momentum /
 * sign-flip detection. Returns null when no prior slot exists in the
 * window (typically the very first RTH slot of the day).
 *
 * The prior stays in the latest slice's era: a GEXBot slice never pairs
 * with a UW scraper slice, since the two feeds measure different things
 * and a sign change between them is not a flip. On the cutover day the
 * first GEXBot slice therefore has no prior. A scraper slice's prior is
 * already earlier than the cutover.
 */
export async function fetchPriorPeriscopeSlot(
  expiry: string,
  latestCapturedAt: string,
): Promise<PeriscopeSlot | null> {
  const sql = getDb();
  const eraStart =
    periscopeSourceAt(latestCapturedAt) === PERISCOPE_SOURCE.gexbot
      ? PERISCOPE_GEXBOT_CUTOVER
      : SCRAPER_ERA_START;
  const slotRows = await sql`
    SELECT MAX(captured_at) AS captured_at
    FROM periscope_snapshots
    WHERE expiry = ${expiry}
      AND captured_at < ${latestCapturedAt}
      AND captured_at >= ${eraStart}
  `;
  const capturedAt = (slotRows[0] as { captured_at: string | Date | null })
    ?.captured_at;
  if (capturedAt == null) return null;
  return loadSlot(expiry, capturedAt);
}

async function loadSlot(
  expiry: string,
  capturedAt: string | Date,
): Promise<PeriscopeSlot> {
  const sql = getDb();
  const rows = (await sql`
    SELECT panel, strike, value
    FROM periscope_snapshots
    WHERE expiry = ${expiry} AND captured_at = ${capturedAt}
    ORDER BY panel, strike
  `) as Array<{ panel: string; strike: number; value: string | number }>;

  const gamma: PeriscopeRow[] = [];
  const charm: PeriscopeRow[] = [];
  const vanna: PeriscopeRow[] = [];

  for (const r of rows) {
    const v =
      typeof r.value === 'string' ? Number.parseFloat(r.value) : r.value;
    const row: PeriscopeRow = { strike: r.strike, value: v };
    if (r.panel === 'gamma') gamma.push(row);
    else if (r.panel === 'charm') charm.push(row);
    else if (r.panel === 'vanna') vanna.push(row);
  }

  return {
    capturedAt:
      capturedAt instanceof Date ? capturedAt.toISOString() : capturedAt,
    expiry,
    gamma,
    charm,
    vanna,
  };
}

/**
 * Fetch any cone breach events for today, capped at `asOf` so back-test
 * / replay reads don't leak future breaches into a historical slice.
 */
export async function fetchConeBreaches(
  date: string,
  asOf?: string,
): Promise<ConeBreach[]> {
  const sql = getDb();
  const rows = asOf
    ? ((await sql`
        SELECT direction, breach_time, spot_at_breach, pts_past_bound
        FROM cone_breach_events
        WHERE date = ${date} AND breach_time <= ${asOf}
        ORDER BY breach_time ASC
      `) as Array<{
        direction: string;
        breach_time: string | Date;
        spot_at_breach: string | number;
        pts_past_bound: string | number;
      }>)
    : ((await sql`
        SELECT direction, breach_time, spot_at_breach, pts_past_bound
        FROM cone_breach_events
        WHERE date = ${date}
        ORDER BY breach_time ASC
      `) as Array<{
        direction: string;
        breach_time: string | Date;
        spot_at_breach: string | number;
        pts_past_bound: string | number;
      }>);
  return rows.map((r) => ({
    direction: r.direction === 'upper' ? 'upper' : 'lower',
    breachTime:
      r.breach_time instanceof Date
        ? r.breach_time.toISOString()
        : r.breach_time,
    spotAtBreach: Number(r.spot_at_breach),
    ptsPastBound: Number(r.pts_past_bound),
  }));
}

/**
 * A signed, abbreviated figure: "+1.20B", "+2.50M", "-1.2K", "+12". The unit
 * and the sign come from the rounded figure (repo-wide call 6): 999,960
 * prints "+1.00M" (not "+1000.0K"), 999,995,000 prints "+1.00B" (not
 * "+1000.00M"), 999.6 prints "+1.0K", and a value that rounds to zero prints
 * "0" with no sign, as `fmtStrike` does. B is the top tier: a value at or
 * above 999,995,000,000 would print "+1000.00B". That size is unreachable for
 * real gamma, charm or vanna values, and `fmtStrike` has the same ceiling.
 */
function fmtSigned(n: number): string {
  const abs = Math.abs(n);
  let scaled = n;
  let digits = 0;
  let suffix = '';
  if (Number((abs / 1_000_000).toFixed(2)) >= 1_000) {
    scaled = n / 1_000_000_000;
    digits = 2;
    suffix = 'B';
  } else if (Number((abs / 1_000).toFixed(1)) >= 1_000) {
    scaled = n / 1_000_000;
    digits = 2;
    suffix = 'M';
  } else if (Number(abs.toFixed(0)) >= 1_000) {
    scaled = n / 1_000;
    digits = 1;
    suffix = 'K';
  }
  const rounded = Number(scaled.toFixed(digits));
  if (rounded === 0) return '0';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(digits)}${suffix}`;
}

/**
 * A gamma figure with its side word: "+γ +1.5K" or "−γ -1.2K". The side comes
 * from the printed figure (repo-wide call 6), so a value that prints as zero
 * has none and is just "0". Detecting the flip itself stays on the raw signs.
 */
function gammaWithSide(value: number): string {
  const printed = fmtSigned(value);
  if (printed === '0') return printed;
  return `${printed.startsWith('-') ? '−γ' : '+γ'} ${printed}`;
}

/** `n` to one decimal, with no sign on a figure that prints as zero ("-0.0" is "0.0"). */
function fixed1(n: number): string {
  const printed = n.toFixed(1);
  return Number(printed) === 0 ? '0.0' : printed;
}

/**
 * "N pts above spot" (or "below"), or "at spot" when N prints as 0.0: a
 * distance that prints as zero has no side (owner, 2026-12-07). The
 * ceiling or floor was picked on the raw strike-versus-spot comparison,
 * which stays.
 */
function distanceFromSpot(pts: number, side: 'above' | 'below'): string {
  const printed = pts.toFixed(1);
  return Number(printed) === 0 ? 'at spot' : `${printed} pts ${side} spot`;
}

// ── Structured view shape — consumed by both the text formatter
//    and the /api/periscope-exposure endpoint. Keeping a single
//    computeView() so the frontend panel and Claude's prompt
//    cannot drift out of sync.

export interface RankedRow {
  strike: number;
  value: number;
  /** Signed pts from spot (positive = strike above spot). */
  ptsFromSpot: number;
}

export interface RankedRowSimple {
  strike: number;
  value: number;
}

export interface GammaTopology {
  ceiling: RankedRow | null;
  floor: RankedRow | null;
  /** Top 3 negative-γ acceleration strikes within ±100 of spot. */
  accelTop: RankedRow[];
  /** Top 5 |γ| strikes within ±50 of spot. */
  topByAbsNear: RankedRowSimple[];
}

export interface CharmFlow {
  /** Sum of charm at strikes within ±50 of spot. */
  tallyNear50: number;
  /** Sum of charm at strikes within ±100 of spot. */
  tallyWide100: number;
  /** Top 4 |charm| strikes within ±100 of spot. */
  topByAbs: RankedRowSimple[];
  /** Strike where the cumulative charm sum crosses zero, or null. */
  charmZeroStrike: number | null;
}

export interface VannaFlow {
  /** Top 4 |vanna| strikes within ±100 of spot. */
  topByAbs: RankedRowSimple[];
}

export interface GammaSignFlip {
  strike: number;
  from: number;
  to: number;
}

export interface PeriscopeView {
  capturedAt: string;
  priorCapturedAt: string | null;
  expiry: string;
  spot: number;
  gamma: GammaTopology;
  charm: CharmFlow;
  vanna: VannaFlow;
  signFlips: GammaSignFlip[];
  cone: ConeLevels | null;
  breaches: ConeBreach[];
}

/**
 * Pure view-model builder. Computes the structured periscope view
 * (no formatting, no I/O) from already-fetched slot rows + cone data.
 *
 * Both `formatPeriscopeForClaude` (text) and the JSON API endpoint
 * call this so the frontend panel and Claude's prompt can never
 * disagree on which strike is the +γ ceiling.
 */
export function computePeriscopeView(args: {
  latest: PeriscopeSlot;
  prior: PeriscopeSlot | null;
  spot: number;
  cone: ConeLevels | null;
  breaches: ConeBreach[];
}): PeriscopeView {
  const { latest, prior, spot, cone, breaches } = args;

  const gammaNear = nearSpot(latest.gamma, spot, NEAR_SPOT_HALFWIDTH);
  const gammaWide = nearSpot(latest.gamma, spot, WIDE_SPOT_HALFWIDTH);

  const ceilingCandidate = gammaWide
    .filter((r) => r.strike > spot && r.value > 0)
    .sort((a, b) => b.value - a.value)[0];
  const floorCandidate = gammaWide
    .filter((r) => r.strike < spot && r.value > 0)
    .sort((a, b) => b.value - a.value)[0];
  const accelCandidates = gammaWide
    .filter((r) => r.value < 0)
    .sort((a, b) => a.value - b.value)
    .slice(0, 3);

  const withDelta = (r: PeriscopeRow): RankedRow => ({
    strike: r.strike,
    value: r.value,
    ptsFromSpot: r.strike - spot,
  });

  const charmNear = nearSpot(latest.charm, spot, NEAR_SPOT_HALFWIDTH);
  const charmWide = nearSpot(latest.charm, spot, WIDE_SPOT_HALFWIDTH);

  // Charm-zero detection: first genuine sign change in cumulative sum
  // walking strikes low → high.
  const charmSorted = [...charmWide].sort((a, b) => a.strike - b.strike);
  let runningSum = 0;
  let charmZeroStrike: number | null = null;
  for (const r of charmSorted) {
    const prevSum = runningSum;
    runningSum += r.value;
    if (
      prevSum !== 0 &&
      runningSum !== 0 &&
      Math.sign(prevSum) !== Math.sign(runningSum)
    ) {
      charmZeroStrike = r.strike;
      break;
    }
  }

  const vannaWide = nearSpot(latest.vanna, spot, WIDE_SPOT_HALFWIDTH);

  const signFlips =
    prior != null ? findGammaSignFlips(latest.gamma, prior.gamma) : [];

  return {
    capturedAt: latest.capturedAt,
    priorCapturedAt: prior?.capturedAt ?? null,
    expiry: latest.expiry,
    spot,
    gamma: {
      ceiling: ceilingCandidate != null ? withDelta(ceilingCandidate) : null,
      floor: floorCandidate != null ? withDelta(floorCandidate) : null,
      accelTop: accelCandidates.map(withDelta),
      topByAbsNear: topByAbs(gammaNear, 5).map((r) => ({
        strike: r.strike,
        value: r.value,
      })),
    },
    charm: {
      tallyNear50: tally(charmNear),
      tallyWide100: tally(charmWide),
      topByAbs: topByAbs(charmWide, 4).map((r) => ({
        strike: r.strike,
        value: r.value,
      })),
      charmZeroStrike,
    },
    vanna: {
      topByAbs: topByAbs(vannaWide, 4).map((r) => ({
        strike: r.strike,
        value: r.value,
      })),
    },
    signFlips,
    cone,
    breaches,
  };
}

function topByAbs(rows: PeriscopeRow[], n: number): PeriscopeRow[] {
  return [...rows]
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, n);
}

function nearSpot(
  rows: PeriscopeRow[],
  spot: number,
  half: number,
): PeriscopeRow[] {
  return rows.filter((r) => Math.abs(r.strike - spot) <= half);
}

function tally(rows: PeriscopeRow[]): number {
  let s = 0;
  for (const r of rows) s += r.value;
  return s;
}

/**
 * Find strikes whose gamma sign flipped between `prior` and `latest`
 * AND where the new value is non-trivial (≥10% of the slice's max
 * absolute gamma — filters noise from near-zero strikes that just kissed
 * the axis). This is the orange-bar equivalent the periscope skill
 * leans on for regime-flip detection.
 */
export function findGammaSignFlips(
  latest: PeriscopeRow[],
  prior: PeriscopeRow[],
): Array<{ strike: number; from: number; to: number }> {
  const priorByStrike = new Map<number, number>();
  for (const r of prior) priorByStrike.set(r.strike, r.value);

  const maxAbs = latest.reduce((m, r) => Math.max(m, Math.abs(r.value)), 0);
  const threshold = maxAbs * 0.1;

  const flips: Array<{ strike: number; from: number; to: number }> = [];
  for (const r of latest) {
    const before = priorByStrike.get(r.strike);
    if (before == null) continue;
    if (before === 0 || r.value === 0) continue;
    if (Math.sign(before) === Math.sign(r.value)) continue;
    if (Math.abs(r.value) < threshold) continue;
    flips.push({ strike: r.strike, from: before, to: r.value });
  }
  return flips;
}

/**
 * Format a Periscope slot into the analyze-context text block. Returns
 * null when there's no slot for the day (skipping the section entirely
 * is preferable to emitting an empty header — keeps Claude's prompt
 * lean and surfaces "missing" via the unavailableSection mechanism).
 *
 * `spot` is the authoritative SPX price at read time, supplied by the
 * caller (typically from `index_candles_1m`). The Periscope chart's red
 * dotted line is always live and irrelevant for back-reads.
 */
export function formatPeriscopeForClaude(args: {
  latest: PeriscopeSlot;
  prior: PeriscopeSlot | null;
  spot: number;
  cone: ConeLevels | null;
  breaches: ConeBreach[];
}): string {
  const { latest, prior, spot, cone, breaches } = args;
  const lines: string[] = [];

  const slotTimeCT = new Date(latest.capturedAt).toLocaleTimeString('en-US', {
    timeZone: 'America/Chicago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const source = periscopeSourceAt(latest.capturedAt);
  const labels =
    source === PERISCOPE_SOURCE.scraper ? MM_TOPOLOGY : TAKER_TOPOLOGY;
  lines.push(
    `${BLOCK_TITLE[source ?? 'unknown']} for ${latest.expiry} expiry, latest 10-min slice ${slotTimeCT} CT (spot ${spot.toFixed(2)}).`,
  );
  if (prior != null) {
    const priorTimeCT = new Date(prior.capturedAt).toLocaleTimeString('en-US', {
      timeZone: 'America/Chicago',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    lines.push(`Prior slice for momentum read: ${priorTimeCT} CT.`);
  }

  // Gamma topology — strongest +γ floor below spot, ceiling above spot,
  // and largest −γ (acceleration) strikes near spot.
  const gammaNear = nearSpot(latest.gamma, spot, NEAR_SPOT_HALFWIDTH);
  const gammaWide = nearSpot(latest.gamma, spot, WIDE_SPOT_HALFWIDTH);

  const ceilingCandidate = gammaWide
    .filter((r) => r.strike > spot && r.value > 0)
    .sort((a, b) => b.value - a.value)[0];
  const floorCandidate = gammaWide
    .filter((r) => r.strike < spot && r.value > 0)
    .sort((a, b) => b.value - a.value)[0];
  const accelCandidates = gammaWide
    .filter((r) => r.value < 0)
    .sort((a, b) => a.value - b.value)
    .slice(0, 3);

  const ceilingDesc =
    ceilingCandidate != null
      ? `${ceilingCandidate.strike} (${fmtSigned(ceilingCandidate.value)}) — ${distanceFromSpot(ceilingCandidate.strike - spot, 'above')}`
      : 'none within ±100';
  const floorDesc =
    floorCandidate != null
      ? `${floorCandidate.strike} (${fmtSigned(floorCandidate.value)}) — ${distanceFromSpot(spot - floorCandidate.strike, 'below')}`
      : 'none within ±100';
  const accelDesc =
    accelCandidates.length === 0
      ? 'none'
      : accelCandidates
          .map((r) => {
            const delta = formatSigned(r.strike - spot, { digits: 0 });
            return `${r.strike} (${fmtSigned(r.value)}, ${delta} pts)`;
          })
          .join(' | ');
  lines.push(
    '',
    labels.title,
    `  ${labels.ceiling}: ${ceilingDesc}`,
    `  ${labels.floor}: ${floorDesc}`,
    `  ${labels.accel}: ${accelDesc}`,
  );

  // Top |γ| strikes near spot, regardless of sign — gives the structural
  // map a quick read regardless of direction.
  const topGammaNear = topByAbs(gammaNear, 5);
  if (topGammaNear.length > 0) {
    const topGammaDesc = topGammaNear
      .map((r) => `${r.strike} ${fmtSigned(r.value)}`)
      .join(' | ');
    lines.push(`  Top |γ| ±50: ${topGammaDesc}`);
  }

  // Charm tally + extremes.
  const charmNear = nearSpot(latest.charm, spot, NEAR_SPOT_HALFWIDTH);
  const charmWide = nearSpot(latest.charm, spot, WIDE_SPOT_HALFWIDTH);
  const charmNearTally = tally(charmNear);
  const charmWideTally = tally(charmWide);
  const topCharm = topByAbs(charmWide, 4);

  lines.push(
    '',
    source == null ? 'Charm flow:' : CHARM_HEADER[source],
    `  Net tally ±50: ${fmtSigned(charmNearTally)}`,
    `  Net tally ±100: ${fmtSigned(charmWideTally)}`,
  );
  if (topCharm.length > 0) {
    const topCharmDesc = topCharm
      .map((r) => `${r.strike} ${fmtSigned(r.value)}`)
      .join(' | ');
    lines.push(`  Top |charm| ±100: ${topCharmDesc}`);
  }

  // Charm-zero strike — the strike where the cumulative charm sum
  // (sorted low → high) genuinely crosses zero. Reports only a real
  // sign change (prev → curr crosses sign), not the first non-negative
  // running sum (which would just be the leftmost strike on a
  // cumulative-positive day).
  const charmSorted = [...charmWide].sort((a, b) => a.strike - b.strike);
  let runningSum = 0;
  let charmZeroStrike: number | null = null;
  for (const r of charmSorted) {
    const prevSum = runningSum;
    runningSum += r.value;
    if (
      prevSum !== 0 &&
      runningSum !== 0 &&
      Math.sign(prevSum) !== Math.sign(runningSum)
    ) {
      charmZeroStrike = r.strike;
      break;
    }
  }
  if (charmZeroStrike != null) {
    lines.push(`  Charm-zero strike: ${charmZeroStrike}`);
  }

  // Vanna extremes (vol-shock sensitivity).
  const vannaWide = nearSpot(latest.vanna, spot, WIDE_SPOT_HALFWIDTH);
  const topVanna = topByAbs(vannaWide, 4);
  if (topVanna.length > 0) {
    const topVannaDesc = topVanna
      .map((r) => `${r.strike} ${fmtSigned(r.value)}`)
      .join(' | ');
    lines.push('', labels.vanna, `  Top |vanna| ±100: ${topVannaDesc}`);
  }

  // Sign-flip detection (orange-bar equivalent).
  if (prior != null) {
    const flips = findGammaSignFlips(latest.gamma, prior.gamma);
    if (flips.length > 0) {
      const flipLines = flips.map(
        (f) =>
          `  ${f.strike}: ${gammaWithSide(f.from)} → ${gammaWithSide(f.to)}`,
      );
      lines.push('', labels.flips, ...flipLines);
    }
  }

  // Cone bounds + breach status. cone.asymmetryPts (ATM put mark − call mark,
  // compute-cone.ts) is deliberately not printed: by put-call parity it is
  // about K − F, the strike's distance from spot, and the cone's midpoint is
  // K, so lower and upper already carry it. It is not put/call skew, and a
  // number the model could misread as a vol view earns no place in the prompt.
  if (cone != null) {
    lines.push(
      '',
      `Straddle cone (calc spot ${cone.spotAtCalc.toFixed(2)}): lower ${cone.coneLower.toFixed(1)} | upper ${cone.coneUpper.toFixed(1)} | width ${cone.coneWidth.toFixed(0)} pts`,
    );
    if (breaches.length === 0) {
      const distUp = cone.coneUpper - spot;
      const distDown = spot - cone.coneLower;
      lines.push(
        `  No breach yet. Distance to upper: ${fixed1(distUp)} pts. Distance to lower: ${fixed1(distDown)} pts.`,
      );
    } else {
      for (const b of breaches) {
        // breachTime is the breaching 1-minute bar's close (bar start + 60 s,
        // check-cone-breach), so the line says so rather than "at".
        const breachCT = new Date(b.breachTime).toLocaleTimeString('en-US', {
          timeZone: 'America/Chicago',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
        lines.push(
          `  ${b.direction.toUpperCase()} BREACH (1-min close ${breachCT} CT) — spot ${b.spotAtBreach.toFixed(2)} (${b.ptsPastBound.toFixed(1)} pts past bound).`,
        );
      }
    }
  }

  return lines.join('\n');
}

/**
 * One-shot entry point used by analyze-context.ts. Returns the formatted
 * block and its source (the caller frames UW and GEXBot slices
 * differently), or null when no Periscope data exists for `(date, expiry)`.
 *
 * `expiry` defaults to `date` for the 0DTE case the user actually trades
 * — but kept as a separate parameter so a future N-DTE consumer can
 * point it elsewhere without forking the function.
 */
export async function buildPeriscopeContextBlock(args: {
  date: string;
  expiry: string;
  spot: number;
  asOf?: string;
}): Promise<PeriscopeContextBlock | null> {
  const view = await buildPeriscopeView(args);
  if (view == null) return null;
  // formatPeriscopeForClaude takes the same shape we already have on
  // the view — pass through the original slot rows so the formatter's
  // existing logic (and tests) stay byte-identical.
  return {
    text: formatPeriscopeForClaude(view._formatterArgs),
    source: periscopeSourceAt(view._formatterArgs.latest.capturedAt),
  };
}

/**
 * Fetch and compute the structured Periscope view for the given date.
 * Returns null when no slot exists yet. Used by `/api/periscope-exposure`
 * to feed the frontend panel and (via `buildPeriscopeContextBlock`) by
 * the analyze endpoint to feed Claude's prompt.
 */
export async function buildPeriscopeView(args: {
  date: string;
  expiry: string;
  spot: number;
  asOf?: string;
}): Promise<(PeriscopeView & { _formatterArgs: FormatterArgs }) | null> {
  const { date, expiry, spot, asOf } = args;
  const latest = await fetchLatestPeriscopeSlot(expiry, asOf);
  if (latest == null) return null;
  const [prior, cone, breaches] = await Promise.all([
    fetchPriorPeriscopeSlot(expiry, latest.capturedAt),
    // The cone and the breaches take the same cutoff as the slot: a slice
    // replayed from before the 08:32 CT calc has no cone yet.
    fetchConeLevels(date, asOf),
    fetchConeBreaches(date, asOf),
  ]);
  const view = computePeriscopeView({ latest, prior, spot, cone, breaches });
  return {
    ...view,
    _formatterArgs: { latest, prior, spot, cone, breaches },
  };
}

interface FormatterArgs {
  latest: PeriscopeSlot;
  prior: PeriscopeSlot | null;
  spot: number;
  cone: ConeLevels | null;
  breaches: ConeBreach[];
}
