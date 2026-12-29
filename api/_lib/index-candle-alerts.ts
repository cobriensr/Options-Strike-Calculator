/**
 * Once-per-session Sentry alerts for the Schwab index-candle crons.
 *
 * The live cron runs every minute and the nightly settle runs on up to five
 * evenings, so a bare `Sentry.captureMessage` would email the owner every
 * minute of a bad session. `alertOncePerSession` claims a Redis marker first
 * and sends only when it is the first for that kind, symbol and session date.
 *
 * Marker lifecycle (R6):
 *   - claim: `SET index-candles:alert:{kind}:{symbol}:{date} 1 NX EX ttl`.
 *     The key derives from the alert's own identity, never from `NOW()`.
 *   - renew: never. A later minute that raises the same alert finds the key
 *     and is suppressed; the TTL runs from the first alert.
 *   - fail: `limiterRedis` answers within 1.5 s or throws. A throw sends the
 *     alert anyway: a duplicate email beats a lost one.
 *   - expire: see {@link ALERT_TTL_SEC}.
 */

import type { StoredSymbol } from './index-bar-rules.js';
import logger from './logger.js';
import { limiterRedis } from './redis.js';
import { Sentry } from './sentry.js';

export type IndexAlertKind =
  | 'fallback_streak'
  | 'revised_outside_window'
  | 'settle_incomplete'
  | 'settle_revised'
  | 'late_healed'
  | 'malformed_uw_candle';

/**
 * How long a marker outlives its first alert, in seconds.
 *
 *   - Live kinds, 172 800 (2 days): the live cron raises them only on the
 *     session date in the key, so the marker covers the session and the day
 *     after.
 *   - Settle kinds, 864 000 (10 days): the nightly settle revisits a session
 *     on up to 5 evenings spanning 7 calendar days, so the marker has to
 *     outlast those 7 days or the 5th evening would alert again.
 */
export const ALERT_TTL_SEC: Record<IndexAlertKind, number> = {
  fallback_streak: 172_800,
  revised_outside_window: 172_800,
  settle_incomplete: 864_000,
  settle_revised: 864_000,
  late_healed: 864_000,
  malformed_uw_candle: 172_800,
};

/**
 * The Sentry level of each kind. `'error'` is what reaches the owner: a
 * single `'warning'` emails nobody, though the volume-spike rule 3396289
 * still mails any issue at 50 events an hour.
 */
export const ALERT_LEVEL: Record<IndexAlertKind, 'error' | 'warning'> = {
  fallback_streak: 'error',
  revised_outside_window: 'error',
  settle_incomplete: 'error',
  settle_revised: 'error',
  late_healed: 'error',
  malformed_uw_candle: 'warning',
};

/**
 * Send `message` to Sentry at the kind's level unless this kind, symbol and
 * session `date` (YYYY-MM-DD) already alerted. Only an error is tagged
 * `component: 'index_candles'`: Sentry rule 6474579 emails every event with
 * that tag, whatever its level.
 */
export async function alertOncePerSession(a: {
  cron: string;
  kind: IndexAlertKind;
  symbol: StoredSymbol;
  date: string;
  message: string;
  extra?: Record<string, unknown>;
}): Promise<'sent' | 'suppressed'> {
  const { cron, kind, symbol, date, message, extra } = a;
  const key = `index-candles:alert:${kind}:${symbol}:${date}`;

  try {
    const claimed = await limiterRedis.set(key, '1', {
      nx: true,
      ex: ALERT_TTL_SEC[kind],
    });
    // `null` is the only "key exists" reply; anything else sends.
    if (claimed === null) return 'suppressed';
  } catch (err) {
    logger.warn(
      { err, key },
      'Index candle alert marker unavailable; sending the alert unmarked',
    );
  }

  const level = ALERT_LEVEL[kind];
  const component = level === 'error' ? { component: 'index_candles' } : {};
  Sentry.captureMessage(message, {
    level,
    tags: { cron, ...component, kind, symbol },
    extra,
  });
  return 'sent';
}
