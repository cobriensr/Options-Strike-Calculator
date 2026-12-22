// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

// futures-contracts.ts imports the UW fetch helpers, whose module graph
// builds a Redis client at import. Nothing here calls them.
vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: vi.fn(),
  withRetry: vi.fn(),
}));

import { storableContract, toBar } from '../_lib/futures-bar-rules.js';
import type { FlowMinute } from '../_lib/futures-flow-repair.js';

// ── Fixtures ──────────────────────────────────────────────

/**
 * A rebuilt minute with made-up values: prices as UW's decimal strings,
 * the four flow numbers non-zero so a copy of them can't pass for NULL.
 */
function minute(overrides: Partial<FlowMinute> = {}): FlowMinute {
  return {
    ts: '2026-12-01T15:30:00.000Z',
    volume: 120,
    buyVolume: 70,
    sellVolume: 40,
    buyPrints: 9,
    sellPrints: 5,
    sideSeen: true,
    ohlc: {
      open: '5000.250000000',
      high: '5001.500000000',
      low: '4999.750000000',
      close: '5001.000000000',
    },
    ...overrides,
  };
}

// ── toBar ─────────────────────────────────────────────────

describe('toBar', () => {
  it('returns null when the minute has no known prices', () => {
    expect(toBar(minute({ ohlc: null }))).toBeNull();
  });

  it('returns null for unknown prices even with flow and volume present', () => {
    const bar = toBar(
      minute({ ohlc: null, volume: 500, buyVolume: 300, sideSeen: true }),
    );
    expect(bar).toBeNull();
  });

  it('copies the minute, the prices as sent, and the volume', () => {
    const bar = toBar(minute());
    expect(bar).toMatchObject({
      ts: '2026-12-01T15:30:00.000Z',
      open: '5000.250000000',
      high: '5001.500000000',
      low: '4999.750000000',
      close: '5001.000000000',
      volume: 120,
    });
  });

  it('carries the four flow numbers when a print had a known side', () => {
    expect(toBar(minute({ sideSeen: true }))).toEqual({
      ts: '2026-12-01T15:30:00.000Z',
      open: '5000.250000000',
      high: '5001.500000000',
      low: '4999.750000000',
      close: '5001.000000000',
      volume: 120,
      buyVolume: 70,
      sellVolume: 40,
      buyPrints: 9,
      sellPrints: 5,
    });
  });

  it('gives NULL flow, not the counted numbers, when no print had a known side', () => {
    expect(toBar(minute({ sideSeen: false }))).toEqual({
      ts: '2026-12-01T15:30:00.000Z',
      open: '5000.250000000',
      high: '5001.500000000',
      low: '4999.750000000',
      close: '5001.000000000',
      volume: 120,
      buyVolume: null,
      sellVolume: null,
      buyPrints: null,
      sellPrints: null,
    });
  });

  it('keeps a known zero flow as 0, not NULL', () => {
    const bar = toBar(
      minute({
        sideSeen: true,
        buyVolume: 0,
        sellVolume: 0,
        buyPrints: 0,
        sellPrints: 0,
      }),
    );
    expect(bar).toMatchObject({
      buyVolume: 0,
      sellVolume: 0,
      buyPrints: 0,
      sellPrints: 0,
    });
  });

  it('leaves the contract off the bar, for the caller to tag', () => {
    const bar = toBar(minute());
    expect(bar).not.toBeNull();
    expect(bar?.contract).toBeUndefined();
  });
});

// ── storableContract ──────────────────────────────────────

const TS = '2026-12-01T15:30:00.000Z';

describe('storableContract', () => {
  it.each([
    ['ES', 'ESH7'],
    ['ES', 'ESM27'],
    ['NQ', 'NQH7'],
    ['CL', 'CLZ6'],
  ] as const)('returns %s outright %s as it is', (root, name) => {
    expect(storableContract(root, name, TS)).toBe(name);
  });

  it.each([
    ['a calendar spread', 'ES', 'ESH7-ESM7'],
    ["another root's outright", 'ES', 'NQH7'],
    ['a micro of the root', 'ES', 'MESH7'],
    ['an unknown month code', 'ES', 'ESA7'],
    ['a name with no year', 'ES', 'ESH'],
    ['a three-digit year', 'ES', 'ESH027'],
    ['a lowercase name', 'ES', 'esh7'],
    ['a trailing newline', 'ES', 'ESH7\n'],
    ['the empty string', 'ES', ''],
  ] as const)('returns null for %s', (_label, root, name) => {
    expect(storableContract(root, name, TS)).toBeNull();
  });

  it('throws on a timestamp that does not parse', () => {
    expect(() => storableContract('ES', 'ESH7', 'not-a-time')).toThrow(
      /Invalid reference time/,
    );
  });
});
