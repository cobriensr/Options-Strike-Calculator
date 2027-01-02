/**
 * How the build-features modules report a failed read of a 10:00 CT feature
 * group, or of the IV monitor's, in one place so the groups (IV monitor, PCR,
 * previous-day realized vol, iv_rank, dark pool, strike ladder) cannot drift
 * apart.
 */

import logger from './logger.js';
import { Sentry } from './sentry.js';

/**
 * A read of one of those feature groups failed. Sentry gets the error with the
 * group's tag and fingerprint (one issue per group, however many dates fail),
 * and the log a warning with the date and `message`. The caller leaves the
 * group's columns unset and returns `morningReadOk: false`, which makes the
 * cron report the date `partial` rather than `success`.
 */
export function reportFailedMorningRead(
  group: string,
  err: unknown,
  dateStr: string,
  message: string,
): void {
  Sentry.captureException(err, {
    tags: { feature_group: group },
    fingerprint: ['build-features-10ct-read', group],
  });
  logger.warn({ err, date: dateStr }, message);
}
