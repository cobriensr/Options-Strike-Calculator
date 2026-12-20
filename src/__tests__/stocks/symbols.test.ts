import { describe, expect, it } from 'vitest';
import {
  SYMBOL_PATTERN,
  canonicalSymbol,
  toEdgarTicker,
  toSchwabSymbol,
  toUwSymbol,
} from '../../utils/stocks/symbols';

describe('canonicalSymbol', () => {
  it.each([
    ['ko', 'KO'],
    [' brk.b ', 'BRK-B'],
    ['BRK/B', 'BRK-B'],
    ['bf-b', 'BF-B'],
  ])('canonicalSymbol(%j) is %j', (input, out) =>
    expect(canonicalSymbol(input)).toBe(out),
  );

  it.each(['', '1ABC', 'TOOLONGSYMBOL1', 'KO$'])('rejects %j', (s) =>
    expect(canonicalSymbol(s)).toBeNull(),
  );

  it.each(['   ', '.B', '/B', '-B', 'KO KO', 'BRK B'])(
    'rejects %j (blank, a leading separator or an inner space)',
    (s) => expect(canonicalSymbol(s)).toBeNull(),
  );

  it.each(['KO.', 'KO/', 'BRK-', 'BRK--B', 'BRK.-B', 'BRK..B', 'BRK/.B'])(
    'rejects %j (a trailing or doubled separator)',
    (s) => expect(canonicalSymbol(s)).toBeNull(),
  );

  it.each([
    ['BRK-B', 'BRK-B'],
    ['bf-b', 'BF-B'],
    ['BRK.B', 'BRK-B'],
  ])('still accepts a single class separator: %j is %j', (input, out) =>
    expect(canonicalSymbol(input)).toBe(out),
  );

  it('accepts a 10-character symbol and rejects an 11-character one', () => {
    expect(canonicalSymbol('ABCDEFGHIJ')).toBe('ABCDEFGHIJ');
    expect(canonicalSymbol('ABCDEFGHIJK')).toBeNull();
  });

  it('is idempotent: a canonical symbol maps to itself', () => {
    expect(canonicalSymbol('BRK-B')).toBe('BRK-B');
    expect(canonicalSymbol(canonicalSymbol(' brk/b ') ?? '')).toBe('BRK-B');
  });
});

describe('SYMBOL_PATTERN', () => {
  it('describes a symbol after normalization, so raw input like ko or BRK/B fails it', () => {
    expect(SYMBOL_PATTERN.test('KO')).toBe(true);
    expect(SYMBOL_PATTERN.test('BRK.B')).toBe(true);
    expect(SYMBOL_PATTERN.test('BRK-B')).toBe(true);
    expect(SYMBOL_PATTERN.test('ko')).toBe(false);
    expect(SYMBOL_PATTERN.test('BRK/B')).toBe(false);
  });

  it('allows a dot that canonicalSymbol never returns, so a validator checks canonicalSymbol(x) === x', () => {
    expect(SYMBOL_PATTERN.test('BRK.B')).toBe(true);
    expect(canonicalSymbol('BRK.B')).not.toBe('BRK.B');
    expect(canonicalSymbol('BRK-B')).toBe('BRK-B');
  });
});

describe('vendor forms', () => {
  it('converts BRK-B to each vendor form found in Phase 0', () => {
    expect(toSchwabSymbol('BRK-B')).toBe('BRK/B');
    expect(toUwSymbol('BRK-B')).toBe('BRK.B');
    expect(toEdgarTicker('BRK-B')).toBe('BRK-B');
  });

  it('converts BF-B the same way', () => {
    expect(toSchwabSymbol('BF-B')).toBe('BF/B');
    expect(toUwSymbol('BF-B')).toBe('BF.B');
    expect(toEdgarTicker('BF-B')).toBe('BF-B');
  });

  it('leaves a one-class symbol alone in every form', () => {
    expect([
      toSchwabSymbol('KO'),
      toUwSymbol('KO'),
      toEdgarTicker('KO'),
    ]).toEqual(['KO', 'KO', 'KO']);
  });
});
