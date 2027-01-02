/**
 * GET /api/cron/monitor-flow-ratio
 *
 * 1-minute cron that monitors the 0DTE put/call premium ratio for
 * sudden shifts. Fetches the UW 0DTE index flow, computes |NPP|/|NCP|,
 * stores in flow_ratio_monitor, and fires a market alert when the
 * ratio delta and driver-side premium delta both exceed the thresholds
 * in alert-thresholds.ts over a 5-minute window.
 *
 * Uses delta-based detection (not hardcoded levels) so it catches
 * regime shifts regardless of where the ratio started the session.
 *
 * Directional decomposition: determines BEARISH vs BULLISH by which
 * side (NPP or NCP) drove the ratio change.
 *
 * R-day (docs/superpowers/specs/live-data-integrity-2026-11-06.md, F23, P0.4):
 * only a tick stamped on today's ET date at or after 09:30 ET is a reading.
 * Until UW rolls over (09:28 to 09:32 ET) `date=today` can still answer with
 * yesterday's grid, whose last non-null tick is yesterday's 15:59; that would
 * be stored under today. F23 was seen on one day (checked 2026-11-07), so
 * this is a defensive guard, not a repair. With no such tick nothing is
 * stored: a warning and a metric, and from 09:40 ET a Sentry error. A
 * response with no tick at all is the old quiet "no flow data" skip.
 *
 * Total API calls per invocation: 1 (net-flow/expiry)
 *
 * Environment: UW_API_KEY, CRON_SECRET
 */

import { withCronCheckin } from '../_lib/cron-instrumentation.js';
import { getDb, withDbRetry } from '../_lib/db.js';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
import {
  cronGuard,
  cronJitter,
  uwFetch,
  withRetry,
} from '../_lib/api-helpers.js';
import { writeAlertIfNew, checkForCombinedAlert } from '../_lib/alerts.js';
import type { AlertPayload, AlertDirection } from '../_lib/alerts.js';
import { ALERT_THRESHOLDS } from '../_lib/alert-thresholds.js';
import { reportCronRun } from '../_lib/axiom.js';
import { MARKET_MINUTES } from '../_lib/constants.js';
import { formatSigned } from '../_lib/format-helpers.js';
import { reportSkippedWrite } from '../_lib/ladder-skip.js';
import { getETDateStr, getETTotalMinutes } from '../../src/utils/timezone.js';

// ── Types ───────────────────────────────────────────────────

interface FlowTick {
  timestamp: string;
  date: string;
  net_call_premium: string;
  net_put_premium: string;
  net_volume: string;
  underlying_price: string;
}

interface RatioReading {
  absNpp: number;
  absNcp: number;
  ratio: number | null;
  /** UW's `underlying_price`. Despite the name, UW sends SPY's price here. */
  spxPrice: number;
}

// ── Fetch helper ────────────────────────────────────────────

/**
 * R-day: true when the tick's own timestamp falls on `today`'s ET date at or
 * after the 09:30 ET open. An unparseable timestamp is not a session tick.
 */
function isSessionTick(tick: FlowTick, today: string): boolean {
  const at = new Date(tick.timestamp);
  if (Number.isNaN(at.getTime())) return false;
  return (
    getETDateStr(at) === today && getETTotalMinutes(at) >= MARKET_MINUTES.OPEN
  );
}

interface LatestTick {
  /** The last non-null tick of today's session, or null. */
  tick: FlowTick | null;
  /** Non-null ticks dropped for not being from today's session. */
  offSession: number;
}

async function fetchLatestFlowTick(
  apiKey: string,
  today: string,
): Promise<LatestTick> {
  const ticks = await uwFetch<FlowTick>(
    apiKey,
    `/net-flow/expiry?date=${today}&expiration=zero_dte&tide_type=index_only`,
    (body) => {
      const outer = (body.data as Array<{ data?: FlowTick[] }>) ?? [];
      if (outer.length === 0) return [];
      return outer[0]?.data ?? [];
    },
  );

  // The UW API pre-fills future minute slots with null values.
  // Find the newest tick that actually has data and is from today's session.
  // "Newest" is the greatest timestamp: UW promises no order, so the last
  // element of the array is not necessarily the latest tick.
  const withData = ticks.filter((t) => t.net_call_premium != null);
  const session = withData.filter((t) => isSessionTick(t, today));
  const newest = session.reduce<FlowTick | null>(
    (best, t) =>
      best === null || Date.parse(t.timestamp) > Date.parse(best.timestamp)
        ? t
        : best,
    null,
  );
  return { tick: newest, offSession: withData.length - session.length };
}

// ── Store reading ───────────────────────────────────────────

async function storeRatioReading(
  today: string,
  reading: RatioReading,
): Promise<void> {
  const sql = getDb();
  const now = new Date().toISOString();

  await withDbRetry(
    () => sql`
      INSERT INTO flow_ratio_monitor (
        date, timestamp, abs_npp, abs_ncp, ratio, spx_price
      )
      VALUES (
        ${today}, ${now},
        ${reading.absNpp}, ${reading.absNcp}, ${reading.ratio},
        ${reading.spxPrice}
      )
      ON CONFLICT (date, timestamp) DO NOTHING
    `,
    2,
    10_000,
  );
}

// ── Alert text ──────────────────────────────────────────────

/**
 * A premium change in millions of dollars, signed on every figure that has a
 * side: "+$8.0M", "-$30.0M". The sign comes from the printed figure (repo-wide
 * call 6, G06-S1): a negative change reads "-$30.0M", never "$-30.0M", and a
 * change that prints as zero has no side ("$0.0M").
 *
 * Exported only for its table test. The printed-zero arm (`$0.0M`) cannot be
 * reached through the handler: the driver is the side that moved more, and the
 * ROC and surge gates (`RATIO_ROC_PREMIUM_MIN` $0.5M, `RATIO_PREMIUM_MIN` $1M)
 * keep that side at or above $0.5M, so only a direct call reaches it. Authorized
 * by the spec's "Fallbacks stay" rule (a pure private helper may be exported
 * for its own table test) and PF-9 (an export made only for a test cites its
 * authorization), in docs/superpowers/specs/2026-12-06-coverage-gaps-whole-app-design.md;
 * the printed-figure sign is its repo-wide call 6.
 */
export function formatSignedMillions(value: number): string {
  const magnitude = Math.abs(value / 1e6).toFixed(1);
  if (Number(magnitude) === 0) return `$${magnitude}M`;
  return `${value < 0 ? '-' : '+'}$${magnitude}M`;
}

/** The side whose premium moved more, with its signed change: "NPP -$30.0M". */
function describeDriver(nppChange: number, ncpChange: number): string {
  return Math.abs(nppChange) > Math.abs(ncpChange)
    ? `NPP ${formatSignedMillions(nppChange)}`
    : `NCP ${formatSignedMillions(ncpChange)}`;
}

// ── Comparison readings ─────────────────────────────────────

/**
 * How stale a comparison reading may be: ratio_roc takes one at most this old,
 * ratio_surge one at most this much older than its look-back. Without a limit,
 * the first run after a gap compares with a reading from before it and still
 * says "in ~1min" or "in 5min". Why 90 s: runs are a minute apart with a few
 * seconds of jitter, so 90 s holds the previous reading of an on-time run, and
 * a tighter surge bound would drop normal comparisons. A run more than about
 * 30 s late finds none and writes no ratio_roc, and the run after it can find
 * none either. One missing reading can leave ratio_surge's range empty for one
 * run, about six minutes later.
 */
const READING_TOLERANCE_SECONDS = 90;

// ── ROC (1-min rate-of-change) detection ────────────────────

/**
 * Compares the current reading to the most recent prior tick (~1 min ago):
 * the newest one more than 30 s and at most READING_TOLERANCE_SECONDS old.
 * Fires an early 'ratio_roc' warning when the 1-minute delta exceeds
 * RATIO_ROC_MIN_DELTA, giving 4-5 minutes of lead time over detectRatioSurge.
 */
async function detectRatioROC(
  today: string,
  current: RatioReading,
): Promise<AlertPayload | null> {
  if (current.ratio == null) return null;

  const sql = getDb();

  // Fetch the most recent prior tick, skipping the one we just inserted
  // (30-second offset prevents self-comparison on the freshly committed row).
  const prev = await withDbRetry(
    () => sql`
      SELECT ratio, abs_npp, abs_ncp FROM flow_ratio_monitor
      WHERE date = ${today}
        AND ratio IS NOT NULL
        AND timestamp < NOW() - make_interval(secs => 30)
        AND timestamp >= NOW() - make_interval(secs => ${READING_TOLERANCE_SECONDS})
      ORDER BY timestamp DESC LIMIT 1
    `,
    2,
    10_000,
  );

  if (prev.length === 0) return null;

  const prevRatio = Number(prev[0]!.ratio);
  const prevNpp = Number(prev[0]!.abs_npp);
  const prevNcp = Number(prev[0]!.abs_ncp);
  const ratioDelta = current.ratio - prevRatio;

  if (Math.abs(ratioDelta) < ALERT_THRESHOLDS.RATIO_ROC_MIN_DELTA) return null;

  const nppChange = current.absNpp - prevNpp;
  const ncpChange = current.absNcp - prevNcp;
  const maxPremiumDelta = Math.max(Math.abs(nppChange), Math.abs(ncpChange));
  if (maxPremiumDelta < ALERT_THRESHOLDS.RATIO_ROC_PREMIUM_MIN) return null;

  const direction = classifyDirection(
    current.absNpp,
    current.absNcp,
    prevNpp,
    prevNcp,
  );
  const driver = describeDriver(nppChange, ncpChange);

  return {
    type: 'ratio_roc',
    severity: 'warning',
    direction,
    title: `EARLY ${direction}: Ratio accelerating ${prevRatio.toFixed(2)} -> ${current.ratio.toFixed(2)}`,
    body: [
      `0DTE P/C ratio accelerating ${ratioDelta > 0 ? 'up' : 'down'}`,
      `${prevRatio.toFixed(2)} -> ${current.ratio.toFixed(2)}`,
      `(${formatSigned(ratioDelta)} in ~1min).`,
      `Driver: ${driver}.`,
      direction === 'BEARISH' ? 'Watch PCS stops.' : 'Watch CCS stops.',
    ].join(' '),
    currentValues: {
      ratio: current.ratio,
      absNpp: current.absNpp,
      absNcp: current.absNcp,
      spxPrice: current.spxPrice,
    },
    deltaValues: {
      ratioDelta,
      nppDelta: nppChange,
      ncpDelta: ncpChange,
    },
  };
}

// ── Surge detection ─────────────────────────────────────────

function classifyDirection(
  currentNpp: number,
  currentNcp: number,
  prevNpp: number,
  prevNcp: number,
): AlertDirection {
  const nppDelta = currentNpp - prevNpp;
  const ncpDelta = currentNcp - prevNcp;

  // Which side moved more? Positive delta = that premium grew.
  if (Math.abs(nppDelta) > Math.abs(ncpDelta)) {
    // Put side drove the change
    return nppDelta > 0 ? 'BEARISH' : 'BULLISH';
  }
  // Call side drove the change
  return ncpDelta < 0 ? 'BEARISH' : 'BULLISH';
}

/**
 * Compares the current reading to the newest one at least
 * RATIO_LOOKBACK_MINUTES old, and no more than READING_TOLERANCE_SECONDS older
 * than that.
 */
async function detectRatioSurge(
  today: string,
  current: RatioReading,
): Promise<AlertPayload | null> {
  if (current.ratio == null) return null;

  const sql = getDb();
  const lookback = ALERT_THRESHOLDS.RATIO_LOOKBACK_MINUTES;

  const prev = await withDbRetry(
    () => sql`
      SELECT ratio, abs_npp, abs_ncp FROM flow_ratio_monitor
      WHERE date = ${today}
        AND ratio IS NOT NULL
        AND timestamp <= NOW() - make_interval(mins => ${lookback})
        AND timestamp >= NOW() - make_interval(mins => ${lookback}, secs => ${READING_TOLERANCE_SECONDS})
      ORDER BY timestamp DESC LIMIT 1
    `,
    2,
    10_000,
  );

  if (prev.length === 0) return null;

  const prevRatio = Number(prev[0]!.ratio);
  const prevNpp = Number(prev[0]!.abs_npp);
  const prevNcp = Number(prev[0]!.abs_ncp);
  const ratioDelta = current.ratio - prevRatio;

  if (Math.abs(ratioDelta) < ALERT_THRESHOLDS.RATIO_DELTA_MIN) return null;

  const nppChange = current.absNpp - prevNpp;
  const ncpChange = current.absNcp - prevNcp;

  // Premium filter: the driving side must have moved at least
  // RATIO_PREMIUM_MIN. Filters low-volume ratio swings that lack
  // institutional conviction.
  const maxPremiumDelta = Math.max(Math.abs(nppChange), Math.abs(ncpChange));
  if (maxPremiumDelta < ALERT_THRESHOLDS.RATIO_PREMIUM_MIN) return null;

  const direction = classifyDirection(
    current.absNpp,
    current.absNcp,
    prevNpp,
    prevNcp,
  );
  const driver = describeDriver(nppChange, ncpChange);

  // Critical tier sits above the gate (RATIO_DELTA_MIN = 0.7) so that
  // delta in [0.7, 0.9) is warning and >= 0.9 is critical. The previous
  // critical threshold (0.6) was dead code because it sat below the gate.
  const severity: AlertPayload['severity'] =
    Math.abs(ratioDelta) >= 0.9 ? 'critical' : 'warning';

  return {
    type: 'ratio_surge',
    severity,
    direction,
    title: `${direction} Ratio Surge: ${prevRatio.toFixed(2)} -> ${current.ratio.toFixed(2)}`,
    body: [
      `0DTE P/C ratio ${ratioDelta > 0 ? 'spiked' : 'collapsed'}`,
      `${prevRatio.toFixed(2)} -> ${current.ratio.toFixed(2)}`,
      `(delta ${formatSigned(ratioDelta)})`,
      `in ${lookback}min.`,
      `Driver: ${driver}.`,
      direction === 'BEARISH'
        ? 'Tighten PCS stops, CCS safe.'
        : 'Tighten CCS stops, PCS safe.',
    ].join(' '),
    currentValues: {
      ratio: current.ratio,
      absNpp: current.absNpp,
      absNcp: current.absNcp,
      spxPrice: current.spxPrice,
    },
    deltaValues: {
      ratioDelta,
      nppDelta: nppChange,
      ncpDelta: ncpChange,
    },
  };
}

// ── Handler ─────────────────────────────────────────────────

export default withCronCheckin('monitor-flow-ratio', async (req, res) => {
  const guard = cronGuard(req, res);
  if (!guard) return;
  const { apiKey, today } = guard;

  await cronJitter();

  const startTime = Date.now();

  try {
    const { tick, offSession } = await withRetry(() =>
      fetchLatestFlowTick(apiKey, today),
    );

    if (!tick && offSession > 0) {
      // R-day: UW answered, but none of its ticks is from today's session.
      reportSkippedWrite({
        job: 'monitor-flow-ratio',
        metric: 'monitor_flow_ratio.stale_tick_skip',
        warning:
          "monitor-flow-ratio: no tick from today's ET session (UW still serving an earlier day), skipping store",
        detail: { today, offSession },
        alert: `monitor-flow-ratio: ${offSession} flow tick(s) but none from today's session, nothing stored`,
      });
      await reportCronRun('monitor-flow-ratio', {
        status: 'skipped',
        message: 'no tick from the current session',
        offSession,
        durationMs: Date.now() - startTime,
      });
      return res.status(200).json({
        job: 'monitor-flow-ratio',
        skipped: true,
        reason: 'stale ticks',
        offSession,
      });
    }

    if (!tick) {
      logger.info('monitor-flow-ratio: no flow ticks returned');
      return res.status(200).json({
        job: 'monitor-flow-ratio',
        skipped: true,
        reason: 'no flow data',
      });
    }

    const ncp = Number.parseFloat(tick.net_call_premium);
    const npp = Number.parseFloat(tick.net_put_premium);
    const spxPrice = Number.parseFloat(tick.underlying_price);

    if (Number.isNaN(ncp) || Number.isNaN(npp) || Number.isNaN(spxPrice)) {
      logger.warn({ tick }, 'monitor-flow-ratio: invalid tick values');
      return res.status(200).json({
        job: 'monitor-flow-ratio',
        skipped: true,
        reason: 'invalid values',
      });
    }

    const absNpp = Math.abs(npp);
    const absNcp = Math.abs(ncp);
    // Guard against near-zero denominators that produce astronomically
    // large ratios and overflow DECIMAL(8,4). Below $1K in call premium
    // the ratio is noise, not signal. Safety clamp respects column max.
    const MIN_DENOMINATOR = 1000;
    const MAX_RATIO = 9999.9999;
    const rawRatio = absNcp >= MIN_DENOMINATOR ? absNpp / absNcp : null;
    const ratio = rawRatio != null ? Math.min(rawRatio, MAX_RATIO) : null;

    const reading: RatioReading = { absNpp, absNcp, ratio, spxPrice };

    await storeRatioReading(today, reading);

    // ROC check runs first — fires early if 1-min delta is steep enough.
    // Surge check runs second — confirms the move over the full 5-min window.
    // Both have independent cooldowns so both can fire on the same tick.
    const rocAlert = await detectRatioROC(today, reading);
    const rocAlerted = rocAlert
      ? await writeAlertIfNew(today, rocAlert)
      : false;

    const alert = await detectRatioSurge(today, reading);
    const alerted = alert ? await writeAlertIfNew(today, alert) : false;
    const combined = alerted
      ? await checkForCombinedAlert(today, 'ratio_surge')
      : false;

    const durationMs = Date.now() - startTime;

    await reportCronRun('monitor-flow-ratio', {
      status: 'ok',
      ratio,
      absNpp,
      absNcp,
      spxPrice,
      rocAlerted,
      alerted,
      combined,
      durationMs,
    });

    return res.status(200).json({
      job: 'monitor-flow-ratio',
      ratio,
      absNpp,
      absNcp,
      spxPrice,
      rocAlerted,
      alerted,
      combined,
      durationMs,
    });
  } catch (err) {
    Sentry.setTag('cron.job', 'monitor-flow-ratio');
    Sentry.captureException(err);
    logger.error({ err }, 'monitor-flow-ratio error');
    return res.status(500).json({ error: 'Internal error' });
  }
});
