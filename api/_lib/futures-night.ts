/**
 * Night window for the futures snapshot cron, so Neon can suspend overnight.
 *
 * `fetch-futures-snapshot` runs every 5 minutes while futures trade, and
 * each run queries Neon. Between 18:00 and 05:05 CT only the run whose CT
 * minute is in [5, 10) goes on: it lands about 2 minutes after uw-stream's
 * hourly :03 write, while the compute is still awake. Every other night run
 * returns before it touches the database.
 *
 * Mirror: `uw-stream/src/night_window.py` holds the same 18:00 start. The
 * two windows differ by design: uw-stream's night ends at 05:00 CT, this
 * one at 05:05. The 05:00 cron run would race uw-stream's last night
 * write, which comes due at 05:00, so the cron stays quiet one slot longer.
 *
 * `uw-stream/tests/test_night_window.py` reads the start hour from this file by
 * regex, so keep the `NIGHT_START_HOUR_CT = <n>` form.
 *
 * `scripts/_lib/flow-sign-repair.ts` imports the two hour constants for its
 * overnight guard, which refuses a run while Neon sleeps (hour only, not the
 * 05:05 end of this cron's window).
 *
 * Imported by `api/`, so every relative import keeps its `.js` extension.
 */

import { getCTDateStr, getCTTime } from '../../src/utils/timezone.js';

/** First CT hour of the night window: 18:00 CT. */
export const NIGHT_START_HOUR_CT = 18;

/**
 * The CT hour the night window ends: 05:00 CT. The snapshot cron's own window
 * runs five minutes longer (see `NIGHT_END_MINUTE_CT`).
 */
export const NIGHT_END_HOUR_CT = 5;

/** The snapshot cron's night window ends at this minute past the hour: 05:05 CT. */
const NIGHT_END_MINUTE_CT = 5;

/** The hourly slot: runs with a CT minute in [5, 10) go on at night. */
const SLOT_FIRST_MINUTE_CT = 5;
const SLOT_END_MINUTE_CT = 10;

/**
 * True when the snapshot cron should skip this run without touching the
 * database: the CT time is in [18:00, 05:05) and the CT minute is not in
 * [5, 10).
 */
export function isNightSnapshotSkip(date: Date): boolean {
  const { hour, minute } = getCTTime(date);
  const inWindow =
    hour >= NIGHT_START_HOUR_CT ||
    hour < NIGHT_END_HOUR_CT ||
    (hour === NIGHT_END_HOUR_CT && minute < NIGHT_END_MINUTE_CT);
  const inSlot = minute >= SLOT_FIRST_MINUTE_CT && minute < SLOT_END_MINUTE_CT;
  return inWindow && !inSlot;
}

/**
 * 05:00 CT on `date`'s CT calendar day, as an instant. 05:00 CT is 10:00Z
 * in CDT and 11:00Z in CST; DST changes at 02:00 CT, so exactly one of the
 * two reads 05:00 on any day.
 */
export function nightWindowEnd(date: Date): Date {
  const day = getCTDateStr(date);
  const inCdt = new Date(`${day}T10:00:00Z`);
  return getCTTime(inCdt).hour === NIGHT_END_HOUR_CT
    ? inCdt
    : new Date(`${day}T11:00:00Z`);
}
