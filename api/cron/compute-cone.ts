/**
 * GET /api/cron/compute-cone
 *
 * Computes the SPX 0DTE straddle breakeven cone at 9:32 ET each weekday and
 * persists it to `cone_levels`. Replaces the user-facing manual cone input
 * with an auto-computed pair derived from the ATM call+put marks on the
 * SPX 0DTE chain.
 *
 * Math (the long-straddle breakevens, per the Periscope / UW convention;
 * `api/_lib/cone-math.ts` holds the formulas):
 *   atm_strike   = strike closest to underlying.last in the chain
 *   straddle     = call_mark + put_mark
 *   cone_upper   = atm_strike + straddle
 *   cone_lower   = atm_strike - straddle
 *   cone_width   = cone_upper - cone_lower         (= 2 × straddle)
 *   asymmetry    = put_mark - call_mark
 *                  By put-call parity (C - P = F - K) this is about
 *                  atm_strike - spot: where the strike sits against spot.
 *                  It is NOT put/call skew.
 *
 * Rows written before this formula (from 2026-05-08) hold
 * atm_strike + call_mark / atm_strike - put_mark, half this width, until
 * the history repair recomputes them (owner decision Q8, 2026-10-27).
 *
 * Parity guard: the marks must satisfy |(C - P) - (spot - K)| <= 10 pts. A
 * stale mark on either leg breaks that (2026-10-19 was 45 pts off, and
 * 2026-08-25 26 pts). Then no row is written, since a wrong cone does more
 * harm than none, and the run returns `error` with reason
 * `stale_chain_marks`.
 *
 * Cone is then anchored at calc_time and rendered as diagonals converging
 * toward the breakeven prices at the close (frontend concern). For the
 * cron-side persistence we just record the bounds + asymmetry.
 *
 * Source: Schwab `/chains?symbol=$SPX` with SPXW OSI-root filter — same
 * fetch shape as `fetch-strike-iv` (which we mirror for parity). The
 * 0DTE chain is fromDate=today, toDate=today.
 *
 * Schedule: `32 13,14 * * 1-5`, to run at 9:32 ET (1 min after the 9:31 ET
 * Periscope cone-calc anchor, giving Schwab time to settle the opening
 * chain marks) in both DST regimes: 13:32 UTC is 9:32 EDT and 14:32 UTC is
 * 9:32 EST. The `isConeCalcWindow` timeCheck (09:30–09:45 ET on a trading
 * day) admits exactly one of the two slots; the other (8:32 EST, 10:32 EDT)
 * is an intentional skip with a paired ok check-in. With only the 13:32
 * slot and the default market gate (09:25 ET on), every EST run would have
 * been skipped and no cone written all winter; caught on 2026-10-29, before
 * the first EST session since the cron's 2026-05-07 start.
 *
 * Idempotency: cone_levels has DATE PRIMARY KEY. We `ON CONFLICT DO
 * NOTHING` so a same-day re-fire (e.g. accidental backfill) is a no-op
 * rather than overwriting the morning's cone with later marks.
 *
 * Errors: every run that writes no cone for a trading day returns `error` (a
 * red check-in) and sends a fingerprinted Sentry warning, since the wrapper
 * captures only thrown errors: a Schwab chain failure other than logged-out,
 * an invalid `underlying.last`, no ATM call+put for today's expiry, and a
 * parity failure. Only a logged-out Schwab session is `skipped`, as expected
 * until a manual re-auth. The cron fires once a day, so each of these leaves
 * that session with no cone and no retry.
 *
 * Spec: docs/superpowers/specs/periscope-html-ingestion-2026-05-07.md
 *       (Phase 1 — cone auto-compute)
 */

import { getDb, withDbRetry } from '../_lib/db.js';
import { schwabFetch } from '../_lib/api-helpers.js';
import { isConeCalcWindow } from '../_lib/cron-helpers.js';
import {
  withCronInstrumentation,
  type CronResult,
} from '../_lib/cron-instrumentation.js';
import {
  CONE_PARITY_MAX_ERR_PTS,
  computeCone,
  conePassesParity,
  fixed2,
} from '../_lib/cone-math.js';
import { Sentry } from '../_lib/sentry.js';

interface SchwabOptionContract {
  putCall: 'PUT' | 'CALL';
  symbol: string; // OSI: e.g. "SPXW  260507C05750000"
  bid: number;
  ask: number;
  mark: number;
  strikePrice: number;
  expirationDate: string;
}

interface SchwabChainResponse {
  symbol: string;
  status: string;
  underlying: {
    symbol: string;
    last: number;
    close: number;
  };
  putExpDateMap: Record<string, Record<string, SchwabOptionContract[]>>;
  callExpDateMap: Record<string, Record<string, SchwabOptionContract[]>>;
}

function parseExpKey(key: string): string {
  const colon = key.indexOf(':');
  return colon === -1 ? key : key.slice(0, colon);
}

const SPXW_ROOT = /^SPXW(?:\s|$)/;

/**
 * SPXW (weekly) and SPX (monthly) share the `$SPX` chain endpoint —
 * filter to the SPXW root: the OSI symbol's first whitespace-delimited
 * token must be exactly `SPXW`. Same logic as fetch-strike-iv.matchesRoot
 * for SPXW.
 */
function isSPXW(contractSymbol: string | undefined): boolean {
  if (!contractSymbol) return false;
  return SPXW_ROOT.test(contractSymbol);
}

/**
 * Find the SPXW contract whose strikePrice is closest to spot in a
 * {strike → contracts[]} map. Returns null if no SPXW contracts found.
 */
function pickAtmContract(
  strikesMap: Record<string, SchwabOptionContract[]>,
  spot: number,
): SchwabOptionContract | null {
  let best: SchwabOptionContract | null = null;
  let bestDist = Infinity;
  for (const arr of Object.values(strikesMap)) {
    const c = arr.find((x) => isSPXW(x.symbol));
    if (!c) continue;
    if (!Number.isFinite(c.strikePrice) || !Number.isFinite(c.mark)) continue;
    const dist = Math.abs(c.strikePrice - spot);
    if (dist < bestDist) {
      best = c;
      bestDist = dist;
    }
  }
  return best;
}

interface AtmPair {
  atmStrike: number;
  callMark: number;
  putMark: number;
}

/**
 * Exported only so cron-compute-cone.test.ts can table-test it: the handler
 * rejects a bad `underlying.last` before it calls this, so no handler call
 * reaches the spot guard here. The guard stays because the check that makes
 * it look dead lives in another function. Authorized by the coverage-gaps
 * whole-app spec (2026-12-06), which allows exporting a pure private helper
 * for its own table test.
 */
export function extractAtmMarks(
  chain: SchwabChainResponse,
  today: string,
): AtmPair | null {
  const spot = chain.underlying?.last;
  if (!Number.isFinite(spot) || spot <= 0) return null;

  // Find today's expiry in both maps.
  const callMap = Object.entries(chain.callExpDateMap ?? {}).find(
    ([k]) => parseExpKey(k) === today,
  )?.[1];
  const putMap = Object.entries(chain.putExpDateMap ?? {}).find(
    ([k]) => parseExpKey(k) === today,
  )?.[1];
  if (callMap == null || putMap == null) return null;

  const atmCall = pickAtmContract(callMap, spot);
  const atmPut = pickAtmContract(putMap, spot);
  if (atmCall == null || atmPut == null) return null;

  // Sanity: ATM call and put must agree on strike. They should, given both
  // are independently picked as the strike closest to the same spot, but
  // protect against odd chain gaps where one side is missing the nearest
  // strike. If they disagree, prefer the call's strike and re-pick the put
  // at that exact strike — common 5pt SPXW grid means the disagreement is
  // typically a 1-strike gap, not a real ATM split.
  if (atmCall.strikePrice !== atmPut.strikePrice) {
    const atStrike = String(atmCall.strikePrice);
    const putAtStrike = putMap[atStrike]?.find((x) => isSPXW(x.symbol));
    if (putAtStrike == null || !Number.isFinite(putAtStrike.mark)) return null;
    return {
      atmStrike: atmCall.strikePrice,
      callMark: atmCall.mark,
      putMark: putAtStrike.mark,
    };
  }

  return {
    atmStrike: atmCall.strikePrice,
    callMark: atmCall.mark,
    putMark: atmPut.mark,
  };
}

/**
 * The run's Sentry event when it writes no cone for a trading day. The
 * wrapper answers a returned `error` with a red check-in only and captures
 * just thrown errors, so without this the day passes unseen (R4). One
 * fingerprint per anomaly: the cron fires once a day.
 */
function warnNoCone(
  anomaly: string,
  message: string,
  extra: Record<string, unknown>,
): void {
  Sentry.captureMessage(`compute-cone: ${message}`, {
    level: 'warning',
    fingerprint: ['compute-cone', anomaly],
    tags: { 'cron.anomaly': anomaly },
    extra,
  });
}

export default withCronInstrumentation(
  'compute-cone',
  async (ctx): Promise<CronResult> => {
    const { today, logger } = ctx;
    const sql = getDb();

    const path =
      `/chains?symbol=${encodeURIComponent('$SPX')}` +
      `&contractType=ALL&includeUnderlyingQuote=true` +
      `&strategy=SINGLE&range=ALL&fromDate=${today}&toDate=${today}` +
      `&strikeCount=500`;

    const result = await schwabFetch<SchwabChainResponse>(path);
    if (!result.ok) {
      // Logged out is expected until a manual re-auth — skip instead of a
      // red check-in. Every other failure keeps the `error` status.
      if (result.code === 'SCHWAB_TOKEN_EXPIRED') {
        logger.warn('compute-cone: Schwab logged out — skipping until re-auth');
        return {
          status: 'skipped',
          message: 'Schwab logged out — re-auth at /api/auth/init',
          metadata: { reason: 'schwab_logged_out' },
        };
      }
      // result.error embeds the Schwab body, which schwabFetch already masked
      // and capped, so it is safe for every place it goes: pino (no redact
      // config), Sentry `extra` (beforeSend scrubs by key name only), and the
      // Axiom event and JSON response via `metadata`. Don't redact it again:
      // a second pass would report the capped length, not the body's.
      logger.warn(
        { status: result.status, error: result.error },
        'compute-cone: Schwab chain fetch failed',
      );
      // schwabFetch captures nothing for a non-2xx or network failure, and
      // the wrapper answers a returned `error` with a red check-in only, so
      // this is the run's Sentry event. No cone today means no cone breaches.
      Sentry.captureMessage('compute-cone: Schwab chain fetch failed', {
        level: 'warning',
        fingerprint: ['compute-cone', 'schwab-fetch-failed'],
        tags: {
          'cron.anomaly': 'schwab-fetch-failed',
          'schwab.code': result.code,
        },
        extra: { status: result.status, error: result.error },
      });
      return {
        status: 'error',
        metadata: { reason: 'schwab_fetch_failed', error: result.error },
      };
    }

    const chain = result.data;
    const spot = chain.underlying?.last;
    if (!Number.isFinite(spot) || spot <= 0) {
      logger.warn({ today }, 'compute-cone: invalid underlying.last');
      warnNoCone('invalid-spot', 'invalid underlying.last, no cone written', {
        today,
        spot,
      });
      return {
        status: 'error',
        metadata: { reason: 'invalid_spot' },
      };
    }

    const atm = extractAtmMarks(chain, today);
    if (atm == null) {
      logger.warn(
        { today, spot },
        'compute-cone: could not extract ATM call+put marks',
      );
      warnNoCone(
        'atm-extraction-failed',
        'could not extract ATM call+put marks, no cone written',
        { today, spot },
      );
      return {
        status: 'error',
        metadata: { reason: 'atm_extraction_failed', spot },
      };
    }

    // The columns' precision: 2 dp for the spot and the cone (rounded the way
    // Postgres rounds a NUMERIC(10,2), see fixed2Text), 4 dp for the premiums.
    const round2 = fixed2;
    const round4 = (n: number): number => Math.round(n * 10000) / 10000;

    // The cone is computed from the values this row stores beside it, not from
    // the raw marks. The repair script recomputes every row from its stored
    // premiums, so a row built any other way could differ from its own repair
    // by a cent at a rounding tie.
    const stored = {
      atmStrike: atm.atmStrike,
      callMark: round4(atm.callMark),
      putMark: round4(atm.putMark),
      spot: round2(spot),
    };
    const { coneUpper, coneLower, coneWidth, asymmetryPts, parityErrPts } =
      computeCone(stored);
    if (!conePassesParity(parityErrPts)) {
      const parityValues = {
        ...stored,
        parityErrPts: round2(parityErrPts),
      };
      logger.warn(
        { today, ...parityValues },
        'compute-cone: chain marks fail put-call parity, no cone written',
      );
      // No retry: on both known bad days the stale marks repeated minute
      // after minute, so a second slot would likely see the same ones.
      warnNoCone(
        'stale-chain-marks',
        'chain marks fail put-call parity, no cone written',
        { today, ...parityValues, maxErrPts: CONE_PARITY_MAX_ERR_PTS },
      );
      return {
        status: 'error',
        metadata: { reason: 'stale_chain_marks', ...parityValues },
      };
    }

    await withDbRetry(
      () => sql`
        INSERT INTO cone_levels (
          date, calc_time, spot_at_calc, atm_strike,
          call_premium, put_premium,
          cone_upper, cone_lower, cone_width, asymmetry_pts
        )
        VALUES (
          ${today}, NOW(), ${stored.spot}, ${stored.atmStrike},
          ${stored.callMark}, ${stored.putMark},
          ${round2(coneUpper)}, ${round2(coneLower)},
          ${round2(coneWidth)}, ${round2(asymmetryPts)}
        )
        ON CONFLICT (date) DO NOTHING
      `,
      2,
      10_000,
    );

    logger.info(
      {
        today,
        ...stored,
        coneUpper: round2(coneUpper),
        coneLower: round2(coneLower),
        coneWidth: round2(coneWidth),
        asymmetryPts: round2(asymmetryPts),
      },
      'compute-cone: cone bounds persisted',
    );

    return {
      status: 'success',
      metadata: {
        date: today,
        spot: stored.spot,
        atmStrike: stored.atmStrike,
        coneUpper: round2(coneUpper),
        coneLower: round2(coneLower),
        coneWidth: round2(coneWidth),
        asymmetryPts: round2(asymmetryPts),
      },
    };
  },
  { requireApiKey: false, timeCheck: isConeCalcWindow },
);
