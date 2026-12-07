// @vitest-environment node

/**
 * The two arms of `futures-front-month.ts` that its SQL cannot reach: a row
 * the driver hands back that the schema forbids (`contract` is NOT NULL since
 * migration #205). The pglite suite runs the real SQL and cannot produce one,
 * and it is a slow file that takes no new tests, so these run on a mocked
 * client. The cast in each queued row stands for the driver's.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureMessage: vi.fn(), captureException: vi.fn() },
}));

import {
  ensureFrontMonth,
  fetchFrontMonthSchedule,
} from '../_lib/futures-front-month.js';
import { Sentry } from '../_lib/sentry.js';

const SEED_MESSAGE =
  'No earlier front-month decision and no earlier volume: using the listing-cycle seed';

describe('futures-front-month rows the schema forbids', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-12T15:00:00Z'));
    mockSql.mockReset();
    vi.mocked(Sentry.captureMessage).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ensureFrontMonth ignores a volume row with no contract and an undecided row with no day', async () => {
    mockSql
      // readStored: nothing stored for the date.
      .mockResolvedValueOnce([])
      // readInputs: no incumbent, no ceiling, and two rows that fit no arm.
      .mockResolvedValueOnce([
        { kind: 'volume', contract: null, volume: 5, day: '2026-03-09' },
        { kind: 'undecided', contract: null, volume: null, day: null },
        { kind: 'unknown', contract: 'ESH6', volume: 9, day: '2026-03-09' },
      ])
      // The insert, then readStored for the winner.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ contract: 'ESH6' }]);

    await expect(ensureFrontMonth('ES', '2026-03-10', 'cron')).resolves.toBe(
      'ESH6',
    );

    // The volume row with no contract did not count as volume: the decision
    // had none, so it came from the listing-cycle seed and said so.
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      SEED_MESSAGE,
      expect.objectContaining({ level: 'warning' }),
    );
    // The undecided row with no day was not walked: readStored, readInputs,
    // the insert and the read back are the only four queries.
    expect(mockSql).toHaveBeenCalledTimes(4);
  });

  it('fetchFrontMonthSchedule leaves a stored row with no contract out of the distinct contracts', async () => {
    mockSql.mockResolvedValueOnce([
      { trade_date: '2026-03-10', contract: null },
      { trade_date: '2026-03-11', contract: 'ESH6' },
    ]);

    const schedule = await fetchFrontMonthSchedule(
      'ES',
      ['2026-03-10', '2026-03-11'],
      'cron',
    );

    expect(schedule.contracts).toEqual(['ESH6']);
    expect(schedule.contractFor('2026-03-11')).toBe('ESH6');
    // Both dates came back stored, so nothing was decided: one query.
    expect(mockSql).toHaveBeenCalledTimes(1);
  });
});
