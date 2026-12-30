// @vitest-environment node

// Which table the lottery cron's Take-It lookback reads. Its handler tests
// match `FROM lottery_finder_fires`, which the shadow table's name contains, so
// they cannot tell the two apart.

import { describe, expect, it, vi } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

// Every statement the handler sends. Each tick scan slice gets one print, so the
// run goes past the empty-scan branch; the other statements answer [].
const { statements, mockSql } = vi.hoisted(() => {
  const statements: string[] = [];
  const sql = (strings: TemplateStringsArray): Promise<unknown[]> => {
    const text = strings.join('${}');
    statements.push(text);
    const print = {
      ticker: 'SNDK',
      option_chain: 'SNDK260501C01175000',
      option_type: 'C',
      strike: 1175,
      expiry: '2026-05-01',
      executed_at: '2026-05-01T13:30:00Z',
      price: 0.5,
      size: 1,
      open_interest: 1000,
    };
    return Promise.resolve(
      text.includes('FROM ws_option_trades') ? [print] : [],
    );
  };
  return {
    statements,
    mockSql: Object.assign(sql, { unsafe: (raw: string) => raw }),
  };
});

vi.mock('../_lib/db.js', () => ({
  getDb: () => mockSql,
  withDbRetry: (fn: () => Promise<unknown>) => fn(),
  isRetryableDbError: () => false,
  TransientDbError: class extends Error {},
}));
vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: () => ({ apiKey: 'test-uw-key', today: '2026-05-01' }),
}));
vi.mock('../_lib/takeit-detect.js', () => ({
  // Runs the cron's same-type lookback, as the real prefetch would.
  loadTakeitDetectContext: async (
    _alertType: string,
    deps: { fetchRecentSameType: (lookbackMin: number) => Promise<unknown> },
  ) => {
    await deps.fetchRecentSameType(35);
    return null;
  },
  priorSessionWinRatesForDay: async () => [],
  awaitWinRateWarmup: async () => {},
  scoreLottery: vi.fn(),
}));
vi.mock('../_lib/lottery-weights-loader.js', async () => {
  const { loadedWeights } = await import('./loaded-lottery-weights.js');
  return { loadLotteryWeights: async () => loadedWeights() };
});
vi.mock('../_lib/anchor-legs.js', () => ({
  lookupAnchorLegs: async () => new Map(),
}));
vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    setTag: vi.fn(),
  },
}));
vi.mock('../_lib/axiom.js', () => ({ reportCronRun: vi.fn() }));
// The real module builds its clients at import, and with no KV env the Upstash
// SDK prints a warning for each.
vi.mock('../_lib/redis.js', () => ({
  redis: {},
  limiterRedis: {},
  createRedis: () => ({}),
  safeRedis: vi.fn(),
  safeRedisVoid: vi.fn(),
}));
vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import handler from '../cron/detect-lottery-fires.js';

describe('detect-lottery-fires Take-It lookbacks', () => {
  it('reads its same-type lookback from the live lottery_finder_fires table', async () => {
    const res = mockResponse();

    await handler(mockRequest({ method: 'GET' }), res);

    // Not 'skipped': the scan had prints.
    expect(res._json).toMatchObject({ status: 'success' });
    const lookbacks = statements.filter((s) =>
      s.includes('trigger_time_ct AS fire_time'),
    );
    expect(lookbacks).toHaveLength(1);
    expect(lookbacks[0]).toMatch(/FROM lottery_finder_fires\s+WHERE/);
  });
});
