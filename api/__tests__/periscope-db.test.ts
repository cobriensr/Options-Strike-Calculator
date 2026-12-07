// @vitest-environment node

import { describe, it, expect } from 'vitest';

import { toIsoDate, toIsoTimestamp } from '../_lib/periscope-db.js';

// ============================================================
// toIsoDate / toIsoTimestamp
// ============================================================

describe('toIsoDate', () => {
  it('coerces a Date to YYYY-MM-DD', () => {
    expect(toIsoDate(new Date('2026-05-08T00:00:00Z'))).toBe('2026-05-08');
  });

  it('passes through a string by stringifying', () => {
    expect(toIsoDate('2026-05-08')).toBe('2026-05-08');
  });

  it('coerces unexpected values via String()', () => {
    expect(toIsoDate(20260508)).toBe('20260508');
  });
});

describe('toIsoTimestamp', () => {
  it('coerces a Date to a full ISO 8601 string', () => {
    const d = new Date('2026-05-08T13:30:45.500Z');
    expect(toIsoTimestamp(d)).toBe('2026-05-08T13:30:45.500Z');
  });

  it('passes through a string by stringifying', () => {
    expect(toIsoTimestamp('2026-05-08T13:30:00Z')).toBe('2026-05-08T13:30:00Z');
  });
});
