/**
 * Cross-asset risk-regime composite.
 *
 * Reads `futures_bars` for the six futures symbols (ES, NQ, ZN, RTY, CL, GC),
 * computes 5-min returns for each, and classifies the market into one of
 * four regimes:
 *
 *   RISK-ON       — stocks rallying, bonds + gold selling. Composite > 1.5.
 *   RISK-OFF      — stocks selling, bonds or gold bidding. Composite < -1.5.
 *   MIXED         — cross-asset signals disagree or composite near zero.
 *   MACRO-STRESS  — crude oil spike regardless of composite (geopolitical
 *                   or inflation shock overrides the normal read).
 *
 * Composite formula: `(ES_ret + NQ_ret) / (ZN_ret - GC_ret)`. Large positive
 * values classic risk-on (numerator positive, denominator negative → stocks
 * up, bonds/gold down). Large negative values classic risk-off.
 *
 * The regime, the composite thresholds and the ES/NQ flag are read off the
 * figures the block prints (the composite to 2 decimals, each return to
 * 0.01%), so a label never disagrees with the number beside it.
 *
 * Auxiliary flags:
 *   - esNqDiverging — |ES_ret - NQ_ret| > 0.3% suggests tech is leading
 *     or lagging the broad market. Claude can use this to discount a
 *     trend read that is driven by mega-cap concentration rather than
 *     broad participation.
 *   - clSpike — |CL_ret over 30 min| > 2% signals macro-stress (oil
 *     shock); overrides the composite classification.
 *
 * All data reads are null-safe: missing bars degrade specific components
 * to `null`, and the helper returns `null` when ES is missing (without
 * ES the signal has no floor).
 */

import { getDb } from './db.js';
import { fmtPct } from './format-helpers.js';

// ── Configuration ─────────────────────────────────────────────

/** Symbols used for the composite. */
type RegimeSymbol = 'ES' | 'NQ' | 'ZN' | 'RTY' | 'CL' | 'GC';

/** 5-minute lookback for standard returns. */
const RETURN_LOOKBACK_MS = 5 * 60 * 1000;

/** 30-minute lookback for the CL macro-stress spike detector. */
const CL_SPIKE_LOOKBACK_MS = 30 * 60 * 1000;

/**
 * Max staleness for the "latest" bar — if no bar exists within this
 * window the component is null. Futures trade continuously so a gap
 * longer than this usually means a data outage, not a closed market.
 */
const LATEST_BAR_STALENESS_MS = 10 * 60 * 1000;

/** Classification thresholds. */
const COMPOSITE_RISK_ON_THRESHOLD = 1.5;
const COMPOSITE_RISK_OFF_THRESHOLD = -1.5;
const ES_NQ_DIVERGENCE_BP = 30; // 0.3% absolute, in printed basis points
const CL_SPIKE_THRESHOLD = 0.02; // 2% absolute 30-min move

/**
 * Minimum absolute value for the denominator `ZN_ret - GC_ret` before
 * we compute the composite. Below this the ratio is numerically
 * unstable and we treat the composite as unknown (null) with regime
 * `MIXED`. Expressed in basis-point units (1 bp = 0.0001).
 */
const COMPOSITE_DENOM_MIN = 0.00001; // 0.1 bps

// ── Types ─────────────────────────────────────────────────────

export type CrossAssetRegime =
  | 'RISK-ON'
  | 'RISK-OFF'
  | 'MIXED'
  | 'MACRO-STRESS';

export interface CrossAssetRegimeResult {
  regime: CrossAssetRegime;
  /** Risk composite = (ES_ret + NQ_ret) / (ZN_ret - GC_ret); null when denom ≈ 0. */
  composite: number | null;
  /** |ES_ret - NQ_ret| > 0.3% flag. */
  esNqDiverging: boolean;
  /** |CL_ret over last 30 min| > 2% flag. */
  clSpike: boolean;
  /** 5-min returns per symbol. Null when the required bars aren't available. */
  components: {
    es: number | null;
    nq: number | null;
    zn: number | null;
    rty: number | null;
    cl: number | null;
    gc: number | null;
  };
  computedAt: string; // ISO
}

// ── Internal helpers ──────────────────────────────────────────

/**
 * Fetch close price at or before `at` for a symbol, with a staleness
 * cap. Returns null when no bar is found within the window.
 */
async function closeAt(
  symbol: RegimeSymbol,
  at: Date,
  maxStalenessMs: number,
): Promise<number | null> {
  const sql = getDb();
  const atIso = at.toISOString();
  const earliestIso = new Date(at.getTime() - maxStalenessMs).toISOString();
  const rows = await sql`
    SELECT close FROM futures_bars
    WHERE symbol = ${symbol}
      AND ts <= ${atIso}
      AND ts >= ${earliestIso}
    ORDER BY ts DESC
    LIMIT 1
  `;
  if (rows.length === 0) return null;
  const val = Number.parseFloat(String(rows[0]!.close));
  return Number.isFinite(val) ? val : null;
}

/**
 * Compute a return given an already-fetched latest close. Performs the
 * prior-bar lookup internally. Null when `latest` is null or no valid
 * prior bar exists within the staleness cap.
 *
 * Splitting this from the latest-close fetch lets callers that need
 * multiple returns for the same symbol (e.g. CL at both 5-min and
 * 30-min lookbacks) reuse one latest-close query instead of paying
 * for two identical reads.
 */
async function returnFromLatest(
  symbol: RegimeSymbol,
  now: Date,
  lookbackMs: number,
  latest: number | null,
): Promise<number | null> {
  if (latest == null) return null;
  const then = new Date(now.getTime() - lookbackMs);
  // Prior bar: search back from `then` with the same staleness cap used
  // for the latest bar. Without a cap a stale historical bar could
  // silently satisfy the query and produce garbage returns.
  const prior = await closeAt(symbol, then, LATEST_BAR_STALENESS_MS);
  if (prior == null || prior === 0) return null;
  return latest / prior - 1;
}

/** Compute a return over `lookbackMs` as of `now`. Null when either bar is missing. */
async function symbolReturn(
  symbol: RegimeSymbol,
  now: Date,
  lookbackMs: number,
): Promise<number | null> {
  const latest = await closeAt(symbol, now, LATEST_BAR_STALENESS_MS);
  return returnFromLatest(symbol, now, lookbackMs, latest);
}

// The regime and the ES/NQ flag are read off the figures the block prints, not
// the raw values (repo-wide call 6): a composite of 1.504 prints "1.50" and is
// not "> 1.5", and a return that prints "+0.00%" has no sign. Each helper below
// is the printer's own rounding, so the two cannot drift.

const formatPct = (v: number | null): string =>
  fmtPct(v, { fromDecimal: true, digits: 2 });

/** The composite as the block prints it (2 decimals). */
const roundComposite = (v: number): number => Number(v.toFixed(2));

/**
 * A return in whole basis points as `formatPct` prints it: +0.20% is 20, and
 * a return that prints +0.00% is 0, which has no sign. Whole numbers, so a
 * threshold compare (20 - -10 > 30) has no float noise (0.02 * 100 - -0.28 *
 * 100 is 30.000000000000004, past a gap of exactly 0.30%). A missing return
 * prints "N/A" and reads NaN, which has no sign either: every `> 0` and `< 0`
 * test on it is false.
 */
const printedBp = (v: number | null): number =>
  Math.round(Number.parseFloat(formatPct(v)) * 100);

/** Classify the regime from components + flags, on the printed figures. */
function classify(args: {
  composite: number | null;
  esRet: number | null;
  znRet: number | null;
  gcRet: number | null;
  clSpike: boolean;
}): CrossAssetRegime {
  if (args.clSpike) return 'MACRO-STRESS';
  if (args.composite == null || args.esRet == null) return 'MIXED';
  const composite = roundComposite(args.composite);
  const esBp = printedBp(args.esRet);
  const znBp = printedBp(args.znRet);
  const gcBp = printedBp(args.gcRet);
  if (composite > COMPOSITE_RISK_ON_THRESHOLD && esBp > 0 && znBp < 0) {
    return 'RISK-ON';
  }
  if (
    composite < COMPOSITE_RISK_OFF_THRESHOLD &&
    esBp < 0 &&
    (znBp > 0 || gcBp > 0)
  ) {
    return 'RISK-OFF';
  }
  return 'MIXED';
}

// ── Public API ────────────────────────────────────────────────

/**
 * Compute the cross-asset regime composite as of `now`.
 * Returns null only when ES has no latest bar (without ES there is
 * no floor for the signal). Partial component coverage is tolerated.
 */
export async function computeCrossAssetRegime(
  now: Date,
): Promise<CrossAssetRegimeResult | null> {
  // CL needs both a 5-min and a 30-min return; fetch its latest close
  // once and reuse for both derivations instead of paying for two
  // identical "latest close" queries.
  const clLatest = await closeAt('CL', now, LATEST_BAR_STALENESS_MS);

  // Fetch all 5-min returns in parallel; also grab CL 30-min return.
  const [es, nq, zn, rty, cl, gc, cl30m] = await Promise.all([
    symbolReturn('ES', now, RETURN_LOOKBACK_MS),
    symbolReturn('NQ', now, RETURN_LOOKBACK_MS),
    symbolReturn('ZN', now, RETURN_LOOKBACK_MS),
    symbolReturn('RTY', now, RETURN_LOOKBACK_MS),
    returnFromLatest('CL', now, RETURN_LOOKBACK_MS, clLatest),
    symbolReturn('GC', now, RETURN_LOOKBACK_MS),
    returnFromLatest('CL', now, CL_SPIKE_LOOKBACK_MS, clLatest),
  ]);

  // Without ES the signal has no anchor — return null so callers can
  // drop the section cleanly.
  if (es == null) return null;

  // On the printed returns, in whole basis points (the block shows both).
  const esNqDiverging =
    nq != null && Math.abs(printedBp(es) - printedBp(nq)) > ES_NQ_DIVERGENCE_BP;
  const clSpike = cl30m != null && Math.abs(cl30m) > CL_SPIKE_THRESHOLD;

  let composite: number | null = null;
  if (nq != null && zn != null && gc != null) {
    const denom = zn - gc;
    if (Math.abs(denom) >= COMPOSITE_DENOM_MIN) {
      composite = (es + nq) / denom;
      if (!Number.isFinite(composite)) composite = null;
    }
  }

  const regime = classify({
    composite,
    esRet: es,
    znRet: zn,
    gcRet: gc,
    clSpike,
  });

  return {
    regime,
    composite,
    esNqDiverging,
    clSpike,
    components: { es, nq, zn, rty, cl, gc },
    computedAt: now.toISOString(),
  };
}

// ── Formatter ─────────────────────────────────────────────────

/**
 * Format the regime result for injection into the analyze prompt.
 * Returns null when the result is null so the orchestrator can drop
 * the section.
 */
export function formatCrossAssetRegimeForClaude(
  r: CrossAssetRegimeResult | null,
): string | null {
  if (!r) return null;

  const { components: c } = r;
  // Round first, then print: -0.001 prints "0.00", not "-0.00" (a rounded -0
  // prints without a sign).
  const compositeText =
    r.composite == null
      ? 'N/A (denominator too small)'
      : roundComposite(r.composite).toFixed(2);
  const lines: string[] = [];
  lines.push(`Regime: ${r.regime}`);
  lines.push(`Risk composite (ES+NQ)/(ZN-GC): ${compositeText}`);
  lines.push(
    `5-min returns — ES: ${formatPct(c.es)} | NQ: ${formatPct(c.nq)} | ZN: ${formatPct(c.zn)} | RTY: ${formatPct(c.rty)} | CL: ${formatPct(c.cl)} | GC: ${formatPct(c.gc)}`,
  );

  const flags: string[] = [];
  if (r.esNqDiverging) {
    flags.push('ES/NQ diverging (tech leading or lagging broad market)');
  }
  if (r.clSpike) {
    flags.push('CL 30-min > 2% (macro stress — oil spike)');
  }
  if (flags.length > 0) {
    lines.push(`Flags: ${flags.join('; ')}`);
  }

  return lines.join('\n  ');
}
