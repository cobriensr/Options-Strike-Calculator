/**
 * Flow and Greek exposure database operations.
 *
 * Handles flow_data, greek_exposure, and spot_exposures queries
 * plus formatting functions for Claude's context.
 */

import { getDb, withDbRetry } from './db.js';
import { neonDateStr, neonIso } from './db-date.js';
import { formatSignedCount, formatSignedDollar } from './format-helpers.js';
import {
  getETDateStr,
  getETMarketOpenUtcIso,
} from '../../src/utils/timezone.js';
import type { InternalSymbol } from '../../src/types/market-internals.js';

// ============================================================
// FLOW DATA (UW API time series)
// ============================================================

/**
 * Get all flow data rows for a given date and source.
 * Returns rows ordered by timestamp ascending (oldest first).
 *
 * The otmNcp/otmNpp fields are only populated for the
 * `zero_dte_greek_flow` source, where they represent OTM-only
 * variants of the total delta flow. For all other sources they
 * will be null. See migration #48 and fetch-greek-flow.ts.
 */
export async function getFlowData(
  date: string,
  source: string,
  asOf?: string,
): Promise<
  Array<{
    timestamp: string;
    ncp: number;
    npp: number;
    netVolume: number | null;
    otmNcp: number | null;
    otmNpp: number | null;
  }>
> {
  const sql = getDb();
  const rows = asOf
    ? await withDbRetry(
        () => sql`
          SELECT timestamp, ncp, npp, net_volume, otm_ncp, otm_npp
          FROM flow_data
          WHERE date = ${date} AND source = ${source} AND timestamp <= ${asOf}
          ORDER BY timestamp ASC
        `,
        2,
        10_000,
      )
    : await withDbRetry(
        () => sql`
          SELECT timestamp, ncp, npp, net_volume, otm_ncp, otm_npp
          FROM flow_data
          WHERE date = ${date} AND source = ${source}
          ORDER BY timestamp ASC
        `,
        2,
        10_000,
      );

  return rows.map((r) => ({
    timestamp: neonIso(r.timestamp as string | Date),
    ncp: Number(r.ncp),
    npp: Number(r.npp),
    netVolume: r.net_volume == null ? null : Number(r.net_volume),
    otmNcp: r.otm_ncp == null ? null : Number(r.otm_ncp),
    otmNpp: r.otm_npp == null ? null : Number(r.otm_npp),
  }));
}

/**
 * Format flow data as a structured text block for Claude's context.
 * Includes the time series, computed direction, and divergence pattern.
 *
 * @param rows - Flow data rows (ordered by timestamp ascending)
 * @param label - Display name (e.g., "Market Tide", "Market Tide OTM")
 * @returns Formatted text block, or null if no data
 */
export function formatFlowDataForClaude(
  rows: Array<{
    timestamp: string;
    ncp: number;
    npp: number;
    netVolume: number | null;
  }>,
  label: string,
): string | null {
  if (rows.length === 0) return null;

  const lines: string[] = [`${label} (5-min intervals):`];

  // Format each row
  for (const row of rows) {
    const time = new Date(row.timestamp).toLocaleTimeString('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
    const ncpStr = formatSignedDollar(row.ncp);
    const nppStr = formatSignedDollar(row.npp);
    const volStr =
      row.netVolume != null ? formatSignedCount(row.netVolume) : 'N/A';
    lines.push(`  ${time} ET — NCP: ${ncpStr}, NPP: ${nppStr}, Vol: ${volStr}`);
  }

  // Compute direction summary from first and last rows
  if (rows.length >= 2) {
    const first = rows[0]!;
    const last = rows.at(-1)!;
    const ncpChange = last.ncp - first.ncp;
    const nppChange = last.npp - first.npp;
    const minutes = Math.round(
      (new Date(last.timestamp).getTime() -
        new Date(first.timestamp).getTime()) /
        60000,
    );

    lines.push(
      `  Direction (${minutes} min): NCP ${premiumDirection(ncpChange)} (${formatSignedDollar(ncpChange)}), NPP ${premiumDirection(nppChange)} (${formatSignedDollar(nppChange)})`,
    );

    // Divergence pattern
    const gap = last.ncp - last.npp;
    const prevGap = first.ncp - first.npp;
    if (Math.abs(gap) > Math.abs(prevGap)) {
      const direction = gap > 0 ? 'bullish' : 'bearish';
      lines.push(`  Pattern: ${direction} divergence widening`);
    } else if (Math.abs(gap) < Math.abs(prevGap) * 0.5) {
      lines.push('  Pattern: NCP/NPP converging');
    } else {
      lines.push('  Pattern: Lines roughly parallel');
    }
  }

  return lines.join('\n');
}

/**
 * The direction word for a premium change, judged on the whole-dollar figure
 * printed beside it (repo-wide call 6): a change that rounds to $0 is "flat",
 * never "falling ($0)".
 */
function premiumDirection(change: number): string {
  const rounded = Number(change.toFixed(0));
  return rounded > 0 ? 'rising' : rounded < 0 ? 'falling' : 'flat';
}

// ── Greek Exposure (MM gamma/charm/delta/vanna by expiry) ───

export interface GreekExposureRow {
  expiry: string;
  dte: number;
  callGamma: number | null;
  putGamma: number | null;
  netGamma: number | null;
  callCharm: number | null;
  putCharm: number | null;
  netCharm: number | null;
  callDelta: number | null;
  putDelta: number | null;
  netDelta: number | null;
  callVanna: number | null;
  putVanna: number | null;
}

/**
 * Get all Greek exposure rows for a given date and ticker.
 * Returns rows ordered by DTE ascending (aggregate at dte=-1 first, then 0DTE, etc).
 *
 * The greek_exposure table appends a fresh snapshot per cron run (one
 * timestamp per run, ~13 rows per (expiry, dte) per day). This collapses to
 * a single point-in-time snapshot: the latest timestamp at-or-before `asOf`
 * (or the latest of the day when `asOf` is omitted), yielding exactly one row
 * per (expiry, dte). Without this, every reader would sum/duplicate ~13
 * intraday snapshots.
 *
 * @param asOf - optional ISO timestamp cutoff for point-in-time reads
 *   (review/backtest). When provided, only snapshots taken at-or-before this
 *   instant are considered.
 */
export async function getGreekExposure(
  date: string,
  ticker: string = 'SPX',
  asOf?: string,
): Promise<GreekExposureRow[]> {
  const db = getDb();

  // Single round-trip: a `latest` CTE picks the newest snapshot timestamp for
  // this (date, ticker) — optionally capped by asOf for point-in-time reads —
  // and the join reads exactly that snapshot's rows (one per expiry/dte). This
  // mirrors the idiom in build-features-gex.ts so the two greek_exposure
  // readers share one query shape and the analyze hot path makes ONE Neon
  // round-trip instead of two. When the CTE yields a NULL ts (no rows, or
  // nothing at-or-before asOf), `g.timestamp = l.ts` is never true, so the
  // join returns zero rows → []. The append model writes one timestamped
  // snapshot per cron run; without this filter an unfiltered read would return
  // ~N× duplicated (expiry, dte) rows.
  const rows = asOf
    ? await withDbRetry(
        () => db`
          WITH latest AS (
            SELECT MAX(timestamp) AS ts
            FROM greek_exposure
            WHERE date = ${date} AND ticker = ${ticker}
              AND timestamp <= ${asOf}
          )
          SELECT expiry, dte, call_gamma, put_gamma, call_charm, put_charm,
                 call_delta, put_delta, call_vanna, put_vanna
          FROM greek_exposure g, latest l
          WHERE g.date = ${date} AND g.ticker = ${ticker}
            AND g.timestamp = l.ts
          ORDER BY g.dte ASC
        `,
        2,
        10_000,
      )
    : await withDbRetry(
        () => db`
          WITH latest AS (
            SELECT MAX(timestamp) AS ts
            FROM greek_exposure
            WHERE date = ${date} AND ticker = ${ticker}
          )
          SELECT expiry, dte, call_gamma, put_gamma, call_charm, put_charm,
                 call_delta, put_delta, call_vanna, put_vanna
          FROM greek_exposure g, latest l
          WHERE g.date = ${date} AND g.ticker = ${ticker}
            AND g.timestamp = l.ts
          ORDER BY g.dte ASC
        `,
        2,
        10_000,
      );

  return rows.map((r) => {
    const cg = r.call_gamma != null ? Number(r.call_gamma) : null;
    const pg = r.put_gamma != null ? Number(r.put_gamma) : null;
    const cc = r.call_charm != null ? Number(r.call_charm) : null;
    const pc = r.put_charm != null ? Number(r.put_charm) : null;
    const cd = r.call_delta != null ? Number(r.call_delta) : null;
    const pd = r.put_delta != null ? Number(r.put_delta) : null;
    const cv = r.call_vanna != null ? Number(r.call_vanna) : null;
    const pv = r.put_vanna != null ? Number(r.put_vanna) : null;

    return {
      expiry: neonDateStr(r.expiry as string | Date),
      dte: r.dte as number,
      callGamma: cg,
      putGamma: pg,
      netGamma: cg != null && pg != null ? cg + pg : null,
      callCharm: cc,
      putCharm: pc,
      netCharm: cc != null && pc != null ? cc + pc : null,
      callDelta: cd,
      putDelta: pd,
      netDelta: cd != null && pd != null ? cd + pd : null,
      callVanna: cv,
      putVanna: pv,
    };
  });
}

/**
 * Format Greek exposure data as a structured text block for Claude's context.
 * Uses aggregate row (dte=-1) for OI Net Gamma (Rule 16) and 0DTE row for charm/delta breakdown.
 *
 * @param rows - Greek exposure rows (ordered by DTE ascending)
 * @param date - Analysis date (to identify 0DTE expiry)
 * @returns Formatted text block, or null if no data
 */
export function formatGreekExposureForClaude(
  rows: GreekExposureRow[],
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _date: string,
): string | null {
  if (rows.length === 0) return null;

  // Find aggregate row (dte=-1)
  const aggregate = rows.find((r) => r.dte === -1);

  // Find 0DTE row (dte=0)
  const zeroDte = rows.find((r) => r.dte === 0);

  // Non-aggregate, non-0DTE expiries sorted by charm magnitude
  const otherExpiries = rows
    .filter((r) => r.dte > 0)
    .sort((a, b) => Math.abs(b.netCharm ?? 0) - Math.abs(a.netCharm ?? 0))
    .slice(0, 3);

  const lines: string[] = [];

  lines.push('SPX Greek Exposure (OI-based, from API):');

  // Aggregate section (has gamma from the aggregate endpoint)
  if (aggregate?.netGamma != null) {
    // The regime reads the figure printed on the line above it.
    const gex = printedGreekValue(aggregate.netGamma);

    lines.push(
      `  OI Net Gamma Exposure (all expiries): ${gex.text}`,
      `  Rule 16 Regime: ${rule16Regime(gex.value)}`,
      `  Net Charm (all expiries): ${formatGreekValueOrNa(aggregate.netCharm)}`,
      `  Net Delta (all expiries): ${formatGreekValueOrNa(aggregate.netDelta)}`,
    );
  }

  // 0DTE section (charm/delta — gamma is null on basic tier)
  if (zeroDte) {
    lines.push(
      '',
      '  0DTE Breakdown:',
      `    Net Charm: ${formatGreekValueOrNa(zeroDte.netCharm)}`,
      `    Call Charm: ${formatGreekValueOrNa(zeroDte.callCharm)} | Put Charm: ${formatGreekValueOrNa(zeroDte.putCharm)}`,
      `    Net Delta: ${formatGreekValueOrNa(zeroDte.netDelta)}`,
      `    Call Delta: ${formatGreekValueOrNa(zeroDte.callDelta)} | Put Delta: ${formatGreekValueOrNa(zeroDte.putDelta)}`,
    );

    if (
      aggregate &&
      aggregate.netCharm != null &&
      aggregate.netCharm !== 0 &&
      zeroDte.netCharm != null
    ) {
      // Round first: -0.04 is printed "0.0", never "-0.0" (repo-wide call 6).
      const charmPct = Number(
        ((zeroDte.netCharm / aggregate.netCharm) * 100).toFixed(1),
      );
      lines.push(`    0DTE Charm as % of total: ${charmPct.toFixed(1)}%`);
    }
  }

  // Top non-0DTE expiries by charm magnitude
  if (otherExpiries.length > 0) {
    lines.push('', '  Largest Non-0DTE Charm Concentrations:');
    for (const r of otherExpiries) {
      lines.push(
        `    ${r.expiry} (${r.dte}DTE): Net Charm ${formatGreekValueOrNa(r.netCharm)}, Net Delta ${formatGreekValueOrNa(r.netDelta)}`,
      );
    }
  }

  return lines.join('\n');
}

/**
 * Format a possibly-null Greek exposure value for display, rendering NULL
 * columns as an explicit 'n/a' rather than a misleading 0. A SQL NULL means
 * the greek is unknown (e.g. basic-tier rows), not literally zero.
 */
function formatGreekValueOrNa(value: number | null): string {
  return value == null ? 'n/a' : formatGreekValue(value);
}

/**
 * A figure as it prints, with the number that text reads as. A label printed
 * beside the figure compares `value`, so it takes its side and its tier from
 * the text Claude sees (repo-wide call 6), not from the raw number behind it.
 */
interface PrintedFigure {
  /** The text printed, e.g. "+50.0K". */
  text: string;
  /** The number the text reads as, e.g. 50,000. */
  value: number;
}

/**
 * `text` with the sign of `value`, and the number it reads as. `magnitude` is
 * what `text` shows (in whole units), so it carries the printed rounding.
 */
function signedFigure(
  value: number,
  text: string,
  magnitude: number,
): PrintedFigure {
  const negative = value < 0;
  return {
    text: `${negative ? '-' : '+'}${text}`,
    value: negative ? -Math.round(magnitude) : Math.round(magnitude),
  };
}

/**
 * Format a Greek exposure value for display (e.g., -12337386 -> "-12.3M"),
 * with the number the text reads as.
 *
 * Rounds first, then picks the unit and the sign from the rounded figure:
 * 999,960 prints "+1.0M" (not "+1000.0K"). A figure that prints as zero has no
 * side, so -0.4, 0 and 0.4 all print "0" (not "-0" or "+0"; call 6).
 */
function printedGreekValue(value: number): PrintedFigure {
  const abs = Math.abs(value);
  const whole = Number(abs.toFixed(0));
  const thousands = Number((abs / 1_000).toFixed(1));
  const millions = Number((abs / 1_000_000).toFixed(1));
  if (whole === 0) return { text: '0', value: 0 };
  if (millions >= 1_000) {
    const billions = (abs / 1_000_000_000).toFixed(1);
    return signedFigure(
      value,
      `${billions}B`,
      Number(billions) * 1_000_000_000,
    );
  }
  if (thousands >= 1_000) {
    return signedFigure(value, `${millions.toFixed(1)}M`, millions * 1_000_000);
  }
  if (whole >= 1_000) {
    return signedFigure(value, `${thousands.toFixed(1)}K`, thousands * 1_000);
  }
  return signedFigure(value, `${whole}`, whole);
}

/** A Greek exposure value as printed; the rounding rules are on `printedGreekValue`. */
function formatGreekValue(value: number): string {
  return printedGreekValue(value).text;
}

/**
 * The Rule 16 regime of an OI net gamma, from the figure printed beside it
 * (`PrintedFigure.value`), with the prompt's operators: POSITIVE is above
 * +50,000, MILDLY NEGATIVE is "-50,000 to 0", MODERATELY NEGATIVE is "-50,000
 * to -150,000" and DEEPLY NEGATIVE is "below -150,000". A figure that prints as
 * zero has no side and falls where an exact 0 does (MILDLY NEGATIVE); a raw
 * 50,030 prints "+50.0K", which is not above 50,000, and a printed "-150.0K"
 * is not below -150,000. Both gamma blocks classify through here, so one
 * printed figure never carries two labels.
 */
function rule16Regime(printedGamma: number): string {
  if (printedGamma > 50_000) {
    return 'POSITIVE — Normal management. Periscope walls reliable.';
  }
  if (printedGamma > 0) {
    return 'MILDLY POSITIVE — Walls mostly reliable. Standard management.';
  }
  if (printedGamma > -50_000) {
    return 'MILDLY NEGATIVE — Tighten CCS time exits by 30 min.';
  }
  if (printedGamma >= -150_000) {
    return 'MODERATELY NEGATIVE — Close CCS by 12:00 PM ET. Target 40% profit.';
  }
  return 'DEEPLY NEGATIVE — Close CCS by 11:30 AM ET. Reduce size 10%. Walls compromised.';
}

// ── Market Internals (NYSE breadth indicators) ───────────────

/**
 * Get all market internals bars for a given date.
 * Returns rows ordered by timestamp ascending (oldest first).
 */
export async function getMarketInternalsToday(date: string): Promise<
  Array<{
    ts: string;
    symbol: InternalSymbol;
    open: number;
    high: number;
    low: number;
    close: number;
  }>
> {
  const sql = getDb();
  const rows = await withDbRetry(
    () => sql`
      SELECT ts, symbol, open, high, low, close
      FROM market_internals
      WHERE ts::date = ${date}::date
      ORDER BY ts ASC
    `,
    2,
    10_000,
  );

  return rows.map((r) => ({
    ts: neonIso(r.ts as string | Date),
    symbol: r.symbol as InternalSymbol,
    open: Number(r.open),
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
  }));
}

// ── Spot GEX Exposures (intraday panel data) ────────────────

export interface SpotExposureRow {
  timestamp: string;
  price: number;
  gammaOi: number;
  gammaVol: number;
  gammaDir: number;
  charmOi: number;
  charmVol: number;
  charmDir: number;
  vannaOi: number;
  vannaVol: number;
  vannaDir: number;
}

/**
 * Get all spot GEX exposure rows for a given date.
 * Returns rows ordered by timestamp ascending (oldest first).
 */
export async function getSpotExposures(
  date: string,
  ticker: string = 'SPX',
  asOf?: string,
): Promise<SpotExposureRow[]> {
  const db = getDb();
  const rows = asOf
    ? await withDbRetry(
        () => db`
          SELECT timestamp, price,
                 gamma_oi, gamma_vol, gamma_dir,
                 charm_oi, charm_vol, charm_dir,
                 vanna_oi, vanna_vol, vanna_dir
          FROM spot_exposures
          WHERE date = ${date} AND ticker = ${ticker} AND timestamp <= ${asOf}
          ORDER BY timestamp ASC
        `,
        2,
        10_000,
      )
    : await withDbRetry(
        () => db`
          SELECT timestamp, price,
                 gamma_oi, gamma_vol, gamma_dir,
                 charm_oi, charm_vol, charm_dir,
                 vanna_oi, vanna_vol, vanna_dir
          FROM spot_exposures
          WHERE date = ${date} AND ticker = ${ticker}
          ORDER BY timestamp ASC
        `,
        2,
        10_000,
      );

  return rows.map((r) => ({
    timestamp: neonIso(r.timestamp as string | Date),
    price: Number(r.price),
    gammaOi: Number(r.gamma_oi),
    gammaVol: Number(r.gamma_vol),
    gammaDir: Number(r.gamma_dir),
    charmOi: Number(r.charm_oi),
    charmVol: Number(r.charm_vol),
    charmDir: Number(r.charm_dir),
    vannaOi: Number(r.vanna_oi),
    vannaVol: Number(r.vanna_vol),
    vannaDir: Number(r.vanna_dir),
  }));
}

/**
 * Format spot GEX exposure data as a structured text block for Claude's context.
 *
 * IMPORTANT SCALE NOTE: The API returns dollar values per 1% move (billions).
 * The Aggregate GEX screenshot shows these same values divided by ~1,000,000.
 * Example: API returns -67,369,292,795 -> screenshot shows -67,385.
 * This formatter divides by 1,000,000 to match the screenshot scale that
 * Rule 16 thresholds are calibrated against.
 *
 * @param rows - Spot exposure rows (ordered by timestamp ascending)
 * @returns Formatted text block, or null if no data
 */
export function formatSpotExposuresForClaude(
  rows: SpotExposureRow[],
): string | null {
  if (rows.length === 0) return null;

  const latest = rows.at(-1)!;
  const latestMs = Date.parse(latest.timestamp);

  // Convert to screenshot scale (÷ 1,000,000)
  const oiGex = latest.gammaOi / 1_000_000;
  const volGex = latest.gammaVol / 1_000_000;
  const dirGex = latest.gammaDir / 1_000_000;

  // The figures as printed (screenshot scale). The Rule 16 regime, the volume
  // notes and the vanna signal below read these, not the raw numbers, so a
  // label never takes a side from a figure that prints as zero (call 6).
  const oiGexPrinted = printedGex(oiGex);
  const volGexPrinted = printedGex(volGex);
  const oiVannaPrinted = printedGex(latest.vannaOi / 1_000_000);

  const lines: string[] = [];

  // Latest snapshot
  lines.push(
    'SPX Aggregate GEX Panel (from API — intraday):',
    `  Latest (${etClock(latestMs)} ET) — SPX at ${latest.price}:`,
    `    OI Net Gamma Exposure: ${oiGexPrinted.text}`,
    `    Volume Net Gamma Exposure: ${volGexPrinted.text}`,
    `    Directionalized Volume Net Gamma: ${fmtGex(dirGex)}`,
    `    Rule 16 Regime: ${rule16Regime(oiGexPrinted.value)}`,
  );

  // Volume GEX interpretation
  if (volGexPrinted.value !== 0) {
    if (oiGexPrinted.value < 0 && volGexPrinted.value > 0) {
      lines.push(
        `    Note: Volume GEX positive while OI GEX negative — today's trading adds suppression. Session may be calmer than OI suggests, but don't extend past OI-based time limits.`,
      );
    } else if (oiGexPrinted.value < 0 && volGexPrinted.value < 0) {
      lines.push(
        `    Note: Volume GEX ALSO negative — today's trading is WORSENING the acceleration regime. Walls are less reliable than OI alone suggests.`,
      );
    }
  }

  // Charm snapshot
  const oiCharm = latest.charmOi / 1_000_000;
  const volCharm = latest.charmVol / 1_000_000;
  lines.push(
    '',
    `    OI Net Charm: ${fmtGex(oiCharm)}`,
    `    Volume Net Charm: ${fmtGex(volCharm)}`,
  );

  // Vanna snapshot
  const volVanna = latest.vannaVol / 1_000_000;
  const dirVanna = latest.vannaDir / 1_000_000;
  lines.push(
    '',
    `    OI Net Vanna: ${oiVannaPrinted.text}`,
    `    Volume Net Vanna: ${fmtGex(volVanna)}`,
    `    Directionalized Vanna: ${fmtGex(dirVanna)}`,
  );
  if (oiVannaPrinted.value > 0) {
    lines.push(
      `    Vanna Signal: POSITIVE — if VIX drops 1+ pt, expect mechanical SPX upward drift (Rule 17). CCS: tighten stops. PCS: structural support.`,
    );
  } else if (oiVannaPrinted.value < 0) {
    lines.push(
      `    Vanna Signal: NEGATIVE — if VIX rises, selloff acceleration beyond gamma. PCS: tighten exits.`,
    );
  }

  // Intraday trend, from the first row at or after the 09:30 ET cash open of
  // the latest row's ET date. The table holds rows from before the open (the
  // first SPX row of a day is about 05:37 CT), so a trend from rows[0] would
  // start hours early and call a pre-open move an intraday one. Before the
  // open, or with only one row since it, the panel keeps its place and says
  // when the trend starts instead of printing figures.
  // getETDateStr returns a well-formed date, so the open is never null.
  const openMs = Date.parse(
    getETMarketOpenUtcIso(getETDateStr(new Date(latestMs)))!,
  );
  const firstSinceOpen = rows.findIndex(
    (r) => Date.parse(r.timestamp) >= openMs,
  );
  if (firstSinceOpen >= 0 && firstSinceOpen < rows.length - 1) {
    const first = rows[firstSinceOpen]!;
    const oiChange = (latest.gammaOi - first.gammaOi) / 1_000_000;
    const minutes = Math.round(
      (latestMs - Date.parse(first.timestamp)) / 60000,
    );

    // The word and the sign follow the rounded figure printed beside them
    // (repo-wide call 6): a move that rounds to zero is "stable" and prints
    // "0" with no sign, as the price move does.
    const oiChangeRounded = Number(oiChange.toFixed(0));
    const gammaDir2 =
      oiChangeRounded > 0
        ? 'improving (toward positive)'
        : oiChangeRounded < 0
          ? 'deteriorating (toward negative)'
          : 'stable';
    const priceMove = Number((latest.price - first.price).toFixed(0));

    lines.push(
      '',
      `  Intraday Trend (${minutes} min):`,
      `    OI Gamma: ${gammaDir2} (${fmtGex(oiChange)} change)`,
      `    Price: ${first.price} → ${latest.price} (${priceMove > 0 ? '+' : ''}${priceMove.toFixed(0)} pts)`,
    );
  } else {
    lines.push('', '  Intraday Trend: starts at the 09:30 ET cash open');
  }

  // Recent time series: six 5-minute steps back from the latest row
  if (rows.length > 1) {
    lines.push(
      '',
      '  Recent History (5-min intervals):',
      ...recentHistoryLines(rows, latestMs),
    );
  }

  return lines.join('\n');
}

/** The ET clock time of an instant, as "09:30 AM". */
function etClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

const HISTORY_STEPS = 6;
const HISTORY_STEP_MS = 5 * 60_000;

/**
 * The Aggregate GEX Panel's history lines, oldest first: six steps of five
 * minutes back from the latest row, 30 minutes in all. The feed writes a row
 * a minute and skips all-zero rows and outages, so the steps are chosen by
 * timestamp, not by position, or the spacing would not match the label.
 *
 * Step k covers the half-open window (T-5k-5 min, T-5k min], T being the
 * latest row's time, and prints the latest row in it under that row's own
 * time, so no row prints twice. A step with no row prints its own time and
 * "no data". The history is not cut at the cash open: a pre-open row shows as
 * pre-open.
 */
function recentHistoryLines(
  rows: SpotExposureRow[],
  latestMs: number,
): string[] {
  type Held = { row: SpotExposureRow; ms: number };
  const held = Array.from(
    { length: HISTORY_STEPS },
    (): Held | undefined => undefined,
  );
  for (const row of rows) {
    const ms = Date.parse(row.timestamp);
    // A row t old belongs to step floor(t / 5 min). One newer than the latest,
    // 30 minutes or more older, or with an unreadable time has no step.
    const step = Math.floor((latestMs - ms) / HISTORY_STEP_MS);
    if (!(step >= 0 && step < HISTORY_STEPS)) continue;
    const kept = held[step];
    if (kept === undefined || ms > kept.ms) held[step] = { row, ms };
  }
  return held
    .map((entry, step) => {
      if (entry === undefined) {
        const stepMs = latestMs - step * HISTORY_STEP_MS;
        return `    ${etClock(stepMs)} ET — no data`;
      }
      const { row } = entry;
      return `    ${etClock(entry.ms)} ET — SPX: ${row.price} | OI: ${fmtGex(row.gammaOi / 1_000_000)} | Vol: ${fmtGex(row.gammaVol / 1_000_000)} | Dir: ${fmtGex(row.gammaDir / 1_000_000)}`;
    })
    .reverse();
}

/**
 * Format a GEX value in screenshot scale for display.
 * Values are already divided by 1M, so they're in the range of +/-1K to +/-300K.
 *
 * Rounds first, then picks the unit and the sign from the rounded figure:
 * 999,960 prints "+1000K" (not "+1000.0K") and -0.4 prints "0" (not "-0").
 * Returns the number the text reads as too, for the labels printed beside it.
 */
function printedGex(value: number): PrintedFigure {
  const abs = Math.abs(value);
  const whole = Number(abs.toFixed(0));
  const thousands = Number((abs / 1_000).toFixed(1));
  if (whole === 0) return { text: '0', value: 0 };
  if (thousands >= 1_000) {
    const kilos = (abs / 1_000).toFixed(0);
    return signedFigure(value, `${kilos}K`, Number(kilos) * 1_000);
  }
  if (whole >= 1_000) {
    return signedFigure(value, `${thousands.toFixed(1)}K`, thousands * 1_000);
  }
  return signedFigure(value, `${whole}`, whole);
}

/** A GEX value in screenshot scale as printed; the rounding rules are on `printedGex`. */
function fmtGex(value: number): string {
  return printedGex(value).text;
}
