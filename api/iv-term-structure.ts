/**
 * GET /api/iv-term-structure
 *
 * Fetches interpolated IV term structure for SPX from Unusual Whales.
 * Returns the full term structure (0DTE through 30DTE) including
 * implied move percentages and 1y percentile rankings. UW sends the percentile
 * live as a 0-1 fraction; the formatter prints it on 0-100.
 *
 * Called on-demand at analysis time — not a cron job.
 * Owner-or-guest (uses Schwab session cookie).
 *
 * Environment: UW_API_KEY
 */

import { Sentry, metrics } from './_lib/sentry.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  guardOwnerOrGuestEndpoint,
  rejectIfRateLimited,
  sendError,
  uwFetch,
} from './_lib/api-helpers.js';
import logger from './_lib/logger.js';
import { getETDateStr } from '../src/utils/timezone.js';

export interface IvTermRow {
  date: string;
  days: number;
  implied_move_perc: string;
  percentile: string;
  volatility: string;
}

function fetchInterpolatedIv(
  apiKey: string,
  date: string,
): Promise<IvTermRow[]> {
  return uwFetch<IvTermRow>(apiKey, `/stock/SPX/interpolated-iv?date=${date}`);
}

/**
 * A UW fraction (0.24) as a percentage cell ("24.0%") to `decimals` places, or
 * "n/a" when it isn't a finite number, so the table never prints "NaN%".
 */
function percentCell(value: string, decimals: number): string {
  const percent = Number.parseFloat(value) * 100;
  return Number.isFinite(percent) ? `${percent.toFixed(decimals)}%` : 'n/a';
}

/**
 * Format IV term structure for Claude context injection.
 *
 * Outputs a table with DTE, annualized IV, implied move %, and 1y percentile.
 * A cell whose value isn't a finite number prints "n/a". The percentile
 * arrives as a 0-1 fraction live and prints on 0-100 (0.915 as "91.5th"); a
 * batch that is already on 0-100 prints as it is.
 *
 * When `calculatorSigma` is given, adds a σ calibration line that compares the
 * 0DTE row's annualized IV with the calculator's σ (both yearly) and says
 * whether the cone is wider or narrower than the market prices. The implied
 * move is a move to expiry and is not part of that comparison.
 */
export function formatIvTermStructureForClaude(
  rows: IvTermRow[],
  calculatorSigma?: string | null,
): string | null {
  if (!rows.length) return null;

  const sorted = [...rows].sort((a, b) => a.days - b.days);

  const lines: string[] = [
    '| DTE | Ann. IV | Implied Move | 1y Percentile |',
    '|----:|--------:|-------------:|--------------:|',
  ];

  // UW returns `percentile` as a 0-1 fraction live (0.915 for the 91.5th
  // percentile), though its OpenAPI example shows 0-100. The scale is picked
  // once from the whole batch: if every finite value is at most 1 it is a
  // fraction and is multiplied by 100; if any is above 1 the batch is already
  // 0-100 and prints as it is. A value that isn't a finite number takes no
  // part in the choice and prints n/a.
  const parsed = sorted.map((r) => ({
    row: r,
    percentile: Number.parseFloat(r.percentile),
  }));
  const scale = parsed.every(
    ({ percentile }) => !Number.isFinite(percentile) || percentile <= 1,
  )
    ? 100
    : 1;

  for (const { row, percentile } of parsed) {
    const move = percentCell(row.implied_move_perc, 2);
    const vol = percentCell(row.volatility, 1);
    const pct = Number.isFinite(percentile)
      ? `${(percentile * scale).toFixed(1)}th`
      : 'n/a';
    lines.push(`| ${row.days} | ${vol} | ${move} | ${pct} |`);
  }

  // σ calibration check: compare the calculator σ with the 0DTE row's IV. Both
  // are yearly; the row's implied move is a move to expiry, so it is not
  // compared with σ.
  const zeroDte = sorted.find((r) => r.days <= 1);
  if (zeroDte && calculatorSigma) {
    // Both figures as the line prints them (one decimal, like the table's IV
    // column), so the gap is taken from what the reader sees: two figures that
    // print alike are in line. A value that prints as 0.0% is skipped.
    const iv0 = Number(
      (Number.parseFloat(zeroDte.volatility) * 100).toFixed(1),
    );
    const sigma = Number((Number.parseFloat(calculatorSigma) * 100).toFixed(1));
    if (
      Number.isFinite(iv0) &&
      iv0 > 0 &&
      Number.isFinite(sigma) &&
      sigma > 0
    ) {
      // Rounded once, so the direction word follows the figure as printed: a
      // gap that rounds to 0 is "in line", never "0% narrower".
      const gap = Number((((sigma - iv0) / iv0) * 100).toFixed(0));
      let verdict = 'in line with';
      if (gap > 0) verdict = `${gap}% wider than`;
      else if (gap < 0) verdict = `${Math.abs(gap)}% narrower than`;
      lines.push(
        '',
        `σ calibration: calculator σ = ${sigma.toFixed(1)}% vs 0DTE IV = ${iv0.toFixed(1)}% → cone is ${verdict} market pricing.`,
      );
    }
  }

  // Term structure shape
  const shortDte = sorted.find((r) => r.days <= 1);
  const longDte = sorted.find((r) => r.days >= 30);
  if (shortDte && longDte) {
    const shortVol = Number.parseFloat(shortDte.volatility);
    const longVol = Number.parseFloat(longDte.volatility);
    if (!Number.isNaN(shortVol) && !Number.isNaN(longVol) && longVol > 0) {
      // Rounded to the 2 decimals it prints with, so the band the label names
      // is the band the printed ratio sits in.
      const ratio = Number((shortVol / longVol).toFixed(2));
      let shape: string;
      if (ratio > 1.5) shape = 'STEEP INVERSION (0DTE IV >> 30D IV)';
      else if (ratio > 1.1) shape = 'INVERTED (0DTE IV > 30D IV)';
      else if (ratio > 0.9) shape = 'FLAT';
      else if (ratio > 0.6)
        shape = 'CONTANGO (0DTE IV < 30D IV — normal structure)';
      else shape = 'STEEP CONTANGO (0DTE IV << 30D IV)';
      lines.push(
        `Term structure shape: ${shape} (0DTE/30D ratio: ${ratio.toFixed(2)})`,
      );
    }
  }

  return lines.join('\n');
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  return Sentry.withIsolationScope(async (scope) => {
    scope.setTransactionName('GET /api/iv-term-structure');
    const done = metrics.request('/api/iv-term-structure');

    try {
      if (await guardOwnerOrGuestEndpoint(req, res, done)) return;

      const rateLimitCheck = await rejectIfRateLimited(
        req,
        res,
        '/api/iv-term-structure',
      );
      if (rateLimitCheck) return;

      const apiKey = process.env.UW_API_KEY;
      if (!apiKey) {
        logger.error('UW_API_KEY not configured');
        done({ status: 500 });
        return sendError(res, 500, 'UW_API_KEY not configured');
      }

      // Always use today's date (ET)
      const today = getETDateStr(new Date());

      const rows = await fetchInterpolatedIv(apiKey, today);

      // Browser-only cache: a shared-cache directive would let the CDN serve
      // this guarded UW response to anonymous visitors without the guard.
      res.setHeader('Cache-Control', 'private, max-age=300');

      done({ status: 200 });
      return res.status(200).json({
        data: rows,
        date: today,
        asOf: new Date().toISOString(),
      });
    } catch (error) {
      done({ status: 500, error: 'unhandled' });
      Sentry.captureException(error);
      logger.error({ err: error }, 'IV term structure fetch failed');
      // sendError sets no-store, replacing any success Cache-Control.
      return sendError(res, 500, 'Internal server error');
    }
  });
}
