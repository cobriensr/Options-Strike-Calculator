/**
 * GET /api/bwb-anchor
 *
 * Computes the proximity-weighted gamma centroid of the 0 DTE per-strike
 * exposure snapshot and returns it, rounded to the nearest 5 pts, as the
 * BWB anchor strike. It uses the 0 DTE centroid alone: no 1 DTE fetch, no
 * regime switch and no confidence tier.
 *
 * Method: weight = |netGamma| / distance_from_price^2
 *         centroid = sum(strike * weight) / sum(weight)
 *
 * Why 0 DTE alone: in the 2026-12-25 pin_analysis run, switching to the
 * 1 DTE centroid when the top-3 strikes held under 40% of 0 DTE gamma
 * averaged a 10.3 pt miss against 10.2 for always using 0 DTE.
 *
 * Owner-or-guest: strike_exposures is Unusual Whales data (data-licensing
 * rule in CLAUDE.md).
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { Sentry, metrics } from './_lib/sentry.js';
import { guardOwnerOrGuestEndpoint, sendError } from './_lib/api-helpers.js';
import { getStrikeExposuresByExpiry } from './_lib/db-strike-helpers.js';
import type { StrikeExposureRow } from './_lib/db-strike-helpers.js';
import { getETDateStr } from '../src/utils/timezone.js';

// ── Helpers ────────────────────────────────────────────────────

/**
 * Compute the proximity-weighted gamma centroid: each strike's |gamma|
 * divided by its squared distance from price (at least 1 pt).
 */
export function computeProxCentroid(strikes: StrikeExposureRow[]): number {
  const price = strikes[0]!.price;
  let weightedSum = 0;
  let totalWeight = 0;

  for (const s of strikes) {
    const dist = Math.max(Math.abs(s.strike - price), 1);
    const absGamma = Math.abs(s.netGamma);
    const proxWeight = absGamma / (dist * dist);
    weightedSum += s.strike * proxWeight;
    totalWeight += proxWeight;
  }

  return totalWeight > 0 ? weightedSum / totalWeight : price;
}

/**
 * Compute charm-adjusted centroid from a set of strikes.
 *
 * Charm amplifies the existing gamma effect at a strike:
 *   +γ +charm → wall strengthening (best pin)       → boost 1.5×
 *   +γ -charm → wall decaying over time              → dampen 0.75×
 *   -γ +charm → acceleration intensifying ("rockets") → discount 0.5×
 *   -γ -charm → acceleration weakening               → neutral 1.0×
 */
export function computeCharmCentroid(strikes: StrikeExposureRow[]): number {
  const price = strikes[0]!.price;
  let charmWeightedSum = 0;
  let charmTotalWeight = 0;

  for (const s of strikes) {
    const dist = Math.max(Math.abs(s.strike - price), 1);
    const absGamma = Math.abs(s.netGamma);
    const isPositiveGamma = s.netGamma > 0;
    const charmBoost =
      isPositiveGamma && s.netCharm > 0
        ? 1.5
        : isPositiveGamma && s.netCharm < 0
          ? 0.75
          : !isPositiveGamma && s.netCharm > 0
            ? 0.5
            : 1;
    const charmProxWeight = (absGamma * charmBoost) / (dist * dist);
    charmWeightedSum += s.strike * charmProxWeight;
    charmTotalWeight += charmProxWeight;
  }

  return charmTotalWeight > 0 ? charmWeightedSum / charmTotalWeight : price;
}

// ── Handler ────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  return Sentry.withIsolationScope(async (scope) => {
    scope.setTransactionName('GET /api/bwb-anchor');
    const done = metrics.request('/api/bwb-anchor');

    try {
      // Runs checkBot first, then the owner-or-guest cookie check.
      if (await guardOwnerOrGuestEndpoint(req, res, done)) return;

      // Accept ?date=YYYY-MM-DD for backtest mode, default to today
      const dateParam =
        typeof req.query.date === 'string' ? req.query.date : '';
      const date = /^\d{4}-\d{2}-\d{2}$/.test(dateParam)
        ? dateParam
        : getETDateStr(new Date());

      const strikes0dte = await getStrikeExposuresByExpiry(date, '0dte');

      // Browser-only caching on both 200s: a shared-cache directive would let
      // the CDN serve this guarded UW response to anonymous visitors.
      if (strikes0dte.length === 0) {
        res.setHeader('Cache-Control', 'private, max-age=30');
        done({ status: 200 });
        return res.status(200).json({
          anchor: null,
          reason: `No strike exposure data for ${date}`,
        });
      }

      const price = strikes0dte[0]!.price;

      // Round to nearest 5-pt SPX strike
      const anchor = Math.round(computeProxCentroid(strikes0dte) / 5) * 5;

      // Charm-adjusted centroid
      const charmAdjusted =
        Math.round(computeCharmCentroid(strikes0dte) / 5) * 5;

      res.setHeader('Cache-Control', 'private, max-age=60');
      done({ status: 200 });
      return res.status(200).json({
        anchor,
        charmAdjusted,
        price: Math.round(price * 10) / 10,
        distFromPrice: Math.round((anchor - price) * 10) / 10,
        strikesUsed: strikes0dte.length,
        timestamp: strikes0dte[0]!.timestamp,
        method: 'prox_weighted_gamma_centroid_0dte',
      });
    } catch (error) {
      done({ status: 500, error: 'unhandled' });
      Sentry.captureException(error);
      return sendError(res, 500, 'Internal server error');
    }
  });
}
