// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fmtRelative,
  fmtTradingDate,
} from '../../components/PeriscopeChat/format-utils';

const NOW = new Date('2026-06-15T18:00:00.000Z').getTime();

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** ISO string for a moment `offsetMs` before the pinned clock (negative = future). */
function isoAgo(offsetMs: number): string {
  return new Date(NOW - offsetMs).toISOString();
}

/** The absolute label fmtRelative falls back to: local "Mon D". */
function dateLabel(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

describe('fmtRelative', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['the same instant', 'just now', 0],
    ['59.999 s ago, the last second of "just now"', 'just now', 59_999],
    ['exactly 60 s ago, the first minute', '1m ago', MIN],
    ['5.5 min ago', '5m ago', 5.5 * MIN],
    ['59 min 59 s ago, the last minute bucket', '59m ago', HOUR - SEC],
    ['exactly 60 min ago, the first hour', '1h ago', HOUR],
    ['3.5 h ago', '3h ago', 3.5 * HOUR],
    ['23 h 59 min ago, the last hour bucket', '23h ago', DAY - MIN],
    ['exactly 24 h ago, the first day', '1d ago', DAY],
    ['2.5 d ago', '2d ago', 2.5 * DAY],
    ['6 d 23 h ago, the last day bucket', '6d ago', 7 * DAY - HOUR],
  ])('reads %s as "%s"', (_label, expected, offsetMs) => {
    expect(fmtRelative(isoAgo(offsetMs))).toBe(expected);
  });

  it.each([
    ['exactly 7 d ago', 7 * DAY],
    ['30 d ago', 30 * DAY],
  ])('falls back to the absolute date for %s', (_label, offsetMs) => {
    const iso = isoAgo(offsetMs);
    const out = fmtRelative(iso);
    expect(out).toBe(dateLabel(iso));
    expect(out).toMatch(/^[A-Z][a-z]{2} \d{1,2}$/);
    expect(out).not.toContain('ago');
  });

  it.each([
    ['1 s ahead', -SEC],
    ['2 h ahead', -2 * HOUR],
    ['3 d ahead', -3 * DAY],
  ])(
    'shows the absolute date, not "just now", for a timestamp %s',
    (_label, offsetMs) => {
      const iso = isoAgo(offsetMs);
      const out = fmtRelative(iso);
      expect(out).toBe(dateLabel(iso));
      expect(out).not.toBe('just now');
      expect(out).not.toContain('ago');
    },
  );

  it.each([
    ['text', 'garbage'],
    ['an empty string', ''],
    ['an impossible month and day', '2026-13-45'],
  ])('returns the raw input for %s, never "Invalid Date"', (_label, input) => {
    expect(fmtRelative(input)).toBe(input);
  });
});

describe('fmtTradingDate', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
  ])('renders a dash for %s', (_label, input) => {
    expect(fmtTradingDate(input)).toBe('—');
  });

  it('returns the raw input when it does not parse, never "Invalid Date"', () => {
    expect(fmtTradingDate('garbage')).toBe('garbage');
  });

  it.each([
    ['a plain YYYY-MM-DD', '2026-04-30'],
    ['a full ISO timestamp at UTC midnight', '2026-04-30T00:00:00.000Z'],
    ['a full ISO timestamp late in the UTC day', '2026-04-30T23:59:59.000Z'],
  ])('formats %s as the UTC calendar day', (_label, input) => {
    expect(fmtTradingDate(input)).toBe('Apr 30');
  });
});
