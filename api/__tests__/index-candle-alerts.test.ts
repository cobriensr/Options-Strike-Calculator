// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSet, mockCaptureMessage, mockWarn } = vi.hoisted(() => ({
  mockSet: vi.fn(),
  mockCaptureMessage: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('../_lib/redis.js', () => ({
  limiterRedis: { set: mockSet },
}));
vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureMessage: mockCaptureMessage },
}));
vi.mock('../_lib/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: mockWarn, error: vi.fn() },
}));

import {
  ALERT_LEVEL,
  ALERT_TTL_SEC,
  alertOncePerSession,
  type IndexAlertKind,
} from '../_lib/index-candle-alerts.js';

const BASE = {
  cron: 'fetch-index-candles',
  kind: 'fallback_streak',
  symbol: 'SPX',
  date: '2026-12-07',
  message: 'SPX index candles used the fallback for 5 minutes in a row',
} as const;

beforeEach(() => {
  vi.resetAllMocks();
});

describe('alertOncePerSession', () => {
  it('sends once when the marker is new', async () => {
    mockSet.mockResolvedValueOnce('OK');

    const outcome = await alertOncePerSession({
      ...BASE,
      extra: { streak: 5 },
    });

    expect(outcome).toBe('sent');
    expect(mockSet).toHaveBeenCalledExactlyOnceWith(
      'index-candles:alert:fallback_streak:SPX:2026-12-07',
      '1',
      { nx: true, ex: 172_800 },
    );
    expect(mockCaptureMessage).toHaveBeenCalledExactlyOnceWith(BASE.message, {
      level: 'error',
      tags: {
        cron: 'fetch-index-candles',
        component: 'index_candles',
        kind: 'fallback_streak',
        symbol: 'SPX',
      },
      extra: { streak: 5 },
    });
  });

  // Sentry rule 6474579 emails every event tagged component: index_candles,
  // so the one warning kind has to go out without that tag.
  it('sends a malformed_uw_candle alert as a warning without the index_candles tag', async () => {
    mockSet.mockResolvedValueOnce('OK');

    const outcome = await alertOncePerSession({
      ...BASE,
      cron: 'fetch-spx-candles-1m',
      kind: 'malformed_uw_candle',
    });

    expect(outcome).toBe('sent');
    expect(mockSet).toHaveBeenCalledExactlyOnceWith(
      'index-candles:alert:malformed_uw_candle:SPX:2026-12-07',
      '1',
      { nx: true, ex: 172_800 },
    );
    expect(mockCaptureMessage).toHaveBeenCalledExactlyOnceWith(BASE.message, {
      level: 'warning',
      tags: {
        cron: 'fetch-spx-candles-1m',
        kind: 'malformed_uw_candle',
        symbol: 'SPX',
      },
      extra: undefined,
    });
    // toHaveBeenCalledWith treats an undefined tag as absent; Sentry would not.
    expect(mockCaptureMessage.mock.calls[0]![1].tags).not.toHaveProperty(
      'component',
    );
  });

  it('keeps a settle marker for 10 days', async () => {
    mockSet.mockResolvedValueOnce('OK');

    await alertOncePerSession({
      ...BASE,
      cron: 'settle-index-candles',
      kind: 'settle_incomplete',
      symbol: 'NDX',
    });

    expect(mockSet).toHaveBeenCalledExactlyOnceWith(
      'index-candles:alert:settle_incomplete:NDX:2026-12-07',
      '1',
      { nx: true, ex: 864_000 },
    );
  });

  it('keys the marker per kind, symbol and session date', async () => {
    mockSet.mockResolvedValue('OK');

    await alertOncePerSession({ ...BASE });
    await alertOncePerSession({ ...BASE, symbol: 'NDX' });
    await alertOncePerSession({ ...BASE, date: '2026-12-08' });
    await alertOncePerSession({ ...BASE, kind: 'revised_outside_window' });

    expect(mockSet.mock.calls.map((call) => call[0])).toEqual([
      'index-candles:alert:fallback_streak:SPX:2026-12-07',
      'index-candles:alert:fallback_streak:NDX:2026-12-07',
      'index-candles:alert:fallback_streak:SPX:2026-12-08',
      'index-candles:alert:revised_outside_window:SPX:2026-12-07',
    ]);
  });

  it('suppresses when the marker exists', async () => {
    mockSet.mockResolvedValueOnce(null);

    const outcome = await alertOncePerSession({ ...BASE });

    expect(outcome).toBe('suppressed');
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  // `null` is the only reply that says the key exists; a reply of any other
  // shape (here undefined) is not that, so the alert goes out.
  it('sends when the marker write replies with something other than OK or null', async () => {
    mockSet.mockResolvedValueOnce(undefined);

    const outcome = await alertOncePerSession({ ...BASE });

    expect(outcome).toBe('sent');
    expect(mockCaptureMessage).toHaveBeenCalledExactlyOnceWith(
      BASE.message,
      expect.objectContaining({ level: 'error' }),
    );
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('sends when the marker write throws, and logs why the marker failed', async () => {
    const outage = new Error('redis aborted');
    mockSet.mockRejectedValueOnce(outage);

    const outcome = await alertOncePerSession({ ...BASE });

    expect(outcome).toBe('sent');
    expect(mockCaptureMessage).toHaveBeenCalledExactlyOnceWith(
      BASE.message,
      expect.objectContaining({ level: 'error' }),
    );
    expect(mockWarn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        err: outage,
        key: 'index-candles:alert:fallback_streak:SPX:2026-12-07',
      }),
      expect.stringContaining('marker'),
    );
  });
});

describe('ALERT_TTL_SEC', () => {
  it.each<[IndexAlertKind, number]>([
    ['fallback_streak', 172_800],
    ['revised_outside_window', 172_800],
    ['settle_incomplete', 864_000],
    ['settle_revised', 864_000],
    ['late_healed', 864_000],
    ['malformed_uw_candle', 172_800],
  ])('%s keeps its marker for %d s', (kind, seconds) => {
    expect(ALERT_TTL_SEC[kind]).toBe(seconds);
  });

  it('outlasts the 7 calendar days a settle session can be raised over', () => {
    const sevenDaysSec = 7 * 24 * 60 * 60;
    expect(ALERT_TTL_SEC.settle_incomplete).toBeGreaterThan(sevenDaysSec);
    expect(ALERT_TTL_SEC.settle_revised).toBeGreaterThan(sevenDaysSec);
    expect(ALERT_TTL_SEC.late_healed).toBeGreaterThan(sevenDaysSec);
  });
});

// 'error' is what emails the owner, so a kind that slips to 'warning' goes
// quiet without any other sign.
describe('ALERT_LEVEL', () => {
  it.each<[IndexAlertKind, 'error' | 'warning']>([
    ['fallback_streak', 'error'],
    ['revised_outside_window', 'error'],
    ['settle_incomplete', 'error'],
    ['settle_revised', 'error'],
    ['late_healed', 'error'],
    ['malformed_uw_candle', 'warning'],
  ])('%s sends at level %s', (kind, level) => {
    expect(ALERT_LEVEL[kind]).toBe(level);
  });
});
