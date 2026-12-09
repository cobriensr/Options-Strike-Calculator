import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useRegimeClassification } from '../../hooks/useRegimeClassification';
import { estimateRange } from '../../data/vixRangeStats';
import { parseDow } from '../../utils/time';

// The real estimator everywhere except the two cases that feed it a range the
// real tables never produce (zero 90th-percentile stats); those use
// `mockReturnValueOnce`.
vi.mock('../../data/vixRangeStats', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../data/vixRangeStats')>();
  return { ...actual, estimateRange: vi.fn(actual.estimateRange) };
});

// Likewise the real day parser, except in the one case that hands the hook a
// day past Friday, which the real parser never produces.
vi.mock('../../utils/time', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/time')>();
  return { ...actual, parseDow: vi.fn(actual.parseDow) };
});

/** A mid-VIX Friday with no clustering and no yesterday data. */
function makeInputs(
  overrides: Partial<Parameters<typeof useRegimeClassification>[0]> = {},
): Parameters<typeof useRegimeClassification>[0] {
  return {
    vix: 22,
    spot: 6800,
    T: 0.003,
    skewPct: 3,
    clusterMult: 1,
    selectedDate: '2026-03-20',
    liveYesterdayOpen: undefined,
    liveYesterdayClose: undefined,
    historySnapshot: null,
    ...overrides,
  };
}

function render(
  overrides: Partial<Parameters<typeof useRegimeClassification>[0]> = {},
) {
  const { result } = renderHook(() =>
    useRegimeClassification(makeInputs(overrides)),
  );
  return result.current;
}

describe('useRegimeClassification: regime zone', () => {
  it.each([
    [10, 'go'],
    [22, 'caution'],
    [27, 'stop'],
    [35, 'danger'],
  ])('names the zone of a VIX of %s', (vix, zone) => {
    expect(render({ vix }).regimeZone).toBe(zone);
  });

  it('leaves the zone null, and still sizes the range, for a VIX above the last bucket', () => {
    const result = render({ vix: 1000 });

    expect(result.regimeZone).toBeNull();
    expect(result.p90OcPct).toBeGreaterThan(0);
    expect(result.p90OcPts).toBeGreaterThan(0);
    expect(result.icCeiling).not.toBeNull();
  });
});

describe('useRegimeClassification: day of week', () => {
  it.each([
    ['2026-03-16', 'Monday'],
    ['2026-03-17', 'Tuesday'],
    ['2026-03-18', 'Wednesday'],
    ['2026-03-19', 'Thursday'],
    ['2026-03-20', 'Friday'],
  ])('labels %s as %s and reads its multipliers', (selectedDate, label) => {
    const result = render({ selectedDate });

    expect(result.dowLabel).toBe(label);
    expect(result.dowMultHL).toBeGreaterThan(0);
    expect(result.dowMultOC).toBeGreaterThan(0);
  });

  it('leaves the label null, and still reads the multipliers, for a day past Friday', () => {
    // The real parser returns 0-4 or null, so a 5 is the defensive case: the
    // name list has no entry for it and the multiplier lookup clamps it to
    // Friday's row.
    vi.mocked(parseDow).mockReturnValueOnce(5);

    const result = render({ selectedDate: '2026-03-20' });
    const friday = render({ selectedDate: '2026-03-20' });

    expect(result.dowLabel).toBeNull();
    expect(result.dowMultHL).toBe(friday.dowMultHL);
    expect(result.dowMultOC).toBe(friday.dowMultOC);
    expect(friday.dowLabel).toBe('Friday');
  });

  it('gives a weekend date no label, no multipliers and a range with no day adjustment', () => {
    const weekday = render({ selectedDate: '2026-03-20' });
    const weekend = render({ selectedDate: '2026-03-21' });

    expect(weekend.dowLabel).toBeNull();
    expect(weekend.dowMultHL).toBeNull();
    expect(weekend.dowMultOC).toBeNull();
    // With no multiplier the range is the estimate as it stands.
    expect(weekend.p90HlPct).toBeCloseTo(estimateRange(22).p90HL, 10);
    expect(weekday.p90HlPct).not.toBeCloseTo(weekend.p90HlPct!, 6);
  });
});

describe('useRegimeClassification: delta ceilings', () => {
  const ZERO_RANGE = { medHL: 0, medOC: 0, p90HL: 0, p90OC: 0 };

  it('leaves the settlement ceilings null when the 90th-percentile open-to-close range is not above zero', () => {
    vi.mocked(estimateRange).mockReturnValueOnce({
      ...ZERO_RANGE,
      p90HL: 3.5,
    });

    const result = render();

    expect(result.p90OcPct).toBe(0);
    expect(result.icCeiling).toBeNull();
    expect(result.putSpreadCeiling).toBeNull();
    expect(result.callSpreadCeiling).toBeNull();
    expect(result.conservativeDelta).toBeNull();
    // The high-low side is untouched.
    expect(result.moderateDelta).not.toBeNull();
  });

  it('leaves the moderate delta null when the 90th-percentile high-low range is not above zero', () => {
    vi.mocked(estimateRange).mockReturnValueOnce({
      ...ZERO_RANGE,
      p90OC: 2.4,
    });

    const result = render();

    expect(result.p90HlPct).toBe(0);
    expect(result.moderateDelta).toBeNull();
    // The open-to-close side is untouched.
    expect(result.icCeiling).not.toBeNull();
    expect(result.conservativeDelta).not.toBeNull();
  });

  it('returns every ceiling for a normal range', () => {
    const result = render();

    expect(result.icCeiling).toBeGreaterThan(0);
    expect(result.putSpreadCeiling).toBeGreaterThan(0);
    expect(result.callSpreadCeiling).toBeGreaterThan(0);
    expect(result.moderateDelta).toBeGreaterThan(0);
    expect(result.conservativeDelta).toBeGreaterThanOrEqual(1);
  });
});
