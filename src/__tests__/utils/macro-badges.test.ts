// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  deltaFromAtFire,
  flowBadge,
  isCounterFlowAtFire,
  tideBadge,
  type MacroBadgeView,
} from '../../utils/macro-badges.js';

/**
 * Asserts the badge is non-null and returns the narrowed value, so
 * test bodies can read `.label` / `.cls` / `.tooltip` without `!`
 * non-null assertions on every line.
 */
function assertBadge(v: MacroBadgeView | null): MacroBadgeView {
  expect(v).not.toBeNull();
  return v as MacroBadgeView;
}

describe('deltaFromAtFire', () => {
  it('returns NCP - NPP when both are finite', () => {
    expect(deltaFromAtFire(5_000_000, 2_000_000)).toBe(3_000_000);
    expect(deltaFromAtFire(1_000_000, 4_000_000)).toBe(-3_000_000);
  });

  it('returns 0 for equal values', () => {
    expect(deltaFromAtFire(1_000_000, 1_000_000)).toBe(0);
  });

  it('returns null when either input is null/undefined', () => {
    expect(deltaFromAtFire(null, 1_000_000)).toBeNull();
    expect(deltaFromAtFire(1_000_000, null)).toBeNull();
    expect(deltaFromAtFire(null, null)).toBeNull();
    expect(deltaFromAtFire(undefined, 1_000_000)).toBeNull();
  });

  it('returns null when either input is NaN or Infinity', () => {
    expect(deltaFromAtFire(Number.NaN, 1_000_000)).toBeNull();
    expect(deltaFromAtFire(1_000_000, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('isCounterFlowAtFire', () => {
  // A call is counter-flow when the ticker's fire-time NCP sits below its
  // NPP (put premium leads), a put when NCP sits above NPP. A missing
  // snapshot, a non-finite input or a flat delta is never counter-flow, so
  // the hide filter keeps those rows.
  it.each([
    ['both null', 'C', null, null, false],
    ['both null', 'P', null, null, false],
    ['ncp null only', 'C', null, 5_000_000, false],
    ['ncp null only', 'P', null, 5_000_000, false],
    ['npp null only', 'C', 5_000_000, null, false],
    ['npp null only', 'P', 5_000_000, null, false],
    ['ncp undefined', 'C', undefined, 5_000_000, false],
    ['npp undefined', 'P', 5_000_000, undefined, false],
    ['NaN ncp', 'C', Number.NaN, 5_000_000, false],
    ['NaN ncp', 'P', Number.NaN, 5_000_000, false],
    ['infinite npp', 'C', 5_000_000, Number.POSITIVE_INFINITY, false],
    ['infinite npp', 'P', 5_000_000, Number.NEGATIVE_INFINITY, false],
    ['flat delta (0)', 'C', 5_000_000, 5_000_000, false],
    ['flat delta (0)', 'P', 5_000_000, 5_000_000, false],
    ['flat delta (-0)', 'C', -0, 0, false],
    ['flat delta (-0)', 'P', -0, 0, false],
    ['call with NCP above NPP', 'C', 6_000_000, 2_000_000, false],
    ['call with NCP below NPP', 'C', 2_000_000, 6_000_000, true],
    ['put with NCP above NPP', 'P', 6_000_000, 2_000_000, true],
    ['put with NCP below NPP', 'P', 2_000_000, 6_000_000, false],
  ] as const)(
    '%s, option type %s',
    (_label, optionType, ncp, npp, expected) => {
      expect(isCounterFlowAtFire(optionType, ncp, npp)).toBe(expected);
    },
  );
});

describe('tideBadge', () => {
  it('returns null when diff is null', () => {
    expect(tideBadge(null)).toBeNull();
  });

  it('returns up arrow + green for positive diff', () => {
    const v = assertBadge(tideBadge(1_000_000));
    expect(v.label).toBe('Tide ⬆');
    expect(v.cls).toContain('green');
  });

  it('returns down arrow + red for negative diff', () => {
    const v = assertBadge(tideBadge(-1_000_000));
    expect(v.label).toBe('Tide ⬇');
    expect(v.cls).toContain('red');
  });

  it('returns neutral arrow for zero', () => {
    const v = assertBadge(tideBadge(0));
    expect(v.label).toBe('Tide →');
    expect(v.cls).toContain('neutral');
  });

  it('tooltip mentions fire-time market tide source', () => {
    const v = assertBadge(tideBadge(1_000_000));
    expect(v.tooltip).toMatch(/market tide/i);
    expect(v.tooltip).toMatch(/spike-bucket|fire/i);
  });
});

describe('flowBadge', () => {
  it('returns null when diff is null', () => {
    expect(flowBadge(null)).toBeNull();
  });

  it('returns Flow ⬆ + green for positive diff', () => {
    const v = assertBadge(flowBadge(2_000_000));
    expect(v.label).toBe('Flow ⬆');
    expect(v.cls).toContain('green');
  });

  it('returns Flow ⬇ + red for negative diff', () => {
    const v = assertBadge(flowBadge(-2_000_000));
    expect(v.label).toBe('Flow ⬇');
    expect(v.cls).toContain('red');
  });

  it('returns Flow → for zero', () => {
    const v = assertBadge(flowBadge(0));
    expect(v.label).toBe('Flow →');
    expect(v.cls).toContain('neutral');
  });

  it('tooltip mentions fire-time + sign-only + per-ticker', () => {
    const v = assertBadge(flowBadge(2_000_000));
    expect(v.tooltip).toMatch(/fire time/i);
    expect(v.tooltip).toMatch(/sign-only/i);
    expect(v.tooltip).toMatch(/per-ticker|net flow/i);
  });
});
