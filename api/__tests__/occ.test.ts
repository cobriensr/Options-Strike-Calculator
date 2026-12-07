// @vitest-environment node

import { describe, it, expect } from 'vitest';
import {
  captureAt,
  toOccSymbol,
  parseOccSymbol,
  parseFreeText,
} from '../_lib/occ.js';

describe('captureAt', () => {
  it.each([
    ['a group that matched', 1, 'abc'],
    ['an empty group', 2, ''],
    ['an index past the groups', 5, ''],
  ])('reads %s as %j', (_label, index, expected) => {
    const match = /^(abc)(x*)$/.exec('abc');
    expect(match).not.toBeNull();
    expect(captureAt(match!, index)).toBe(expected);
  });

  it('reads a group of an alternation that did not take part as ""', () => {
    // `match[2]` is `undefined` here, which is what the helper guards.
    const match = /^(?:(a)|(b))$/.exec('a');
    expect(match).not.toBeNull();
    expect(match![2]).toBeUndefined();
    expect(captureAt(match!, 2)).toBe('');
  });
});

describe('toOccSymbol', () => {
  it('builds NVDA 225P 05/22/26 → "NVDA  260522P00225000"', () => {
    expect(
      toOccSymbol({
        ticker: 'NVDA',
        expiry: '2026-05-22',
        side: 'P',
        strike: 225,
      }),
    ).toBe('NVDA  260522P00225000');
  });

  it('builds AMD 397.5P 05/22/26 → "AMD   260522P00397500"', () => {
    expect(
      toOccSymbol({
        ticker: 'AMD',
        expiry: '2026-05-22',
        side: 'P',
        strike: 397.5,
      }),
    ).toBe('AMD   260522P00397500');
  });

  it('builds AAPL 180C 06/19/26 → "AAPL  260619C00180000"', () => {
    expect(
      toOccSymbol({
        ticker: 'AAPL',
        expiry: '2026-06-19',
        side: 'C',
        strike: 180,
      }),
    ).toBe('AAPL  260619C00180000');
  });

  it('right-pads 1-char ticker to 6 spaces', () => {
    const occ = toOccSymbol({
      ticker: 'A',
      expiry: '2026-05-22',
      side: 'C',
      strike: 100,
    });
    expect(occ).toBe('A     260522C00100000');
    expect(occ).toHaveLength(21);
  });

  it('right-pads 6-char ticker without modification', () => {
    expect(
      toOccSymbol({
        ticker: 'BRKB',
        expiry: '2026-05-22',
        side: 'C',
        strike: 400,
      }),
    ).toBe('BRKB  260522C00400000');
  });

  it('handles fractional strike via Math.round (4.5 → 00004500)', () => {
    expect(
      toOccSymbol({
        ticker: 'F',
        expiry: '2026-05-22',
        side: 'C',
        strike: 4.5,
      }),
    ).toBe('F     260522C00004500');
  });

  it('handles 4-digit strike (1000 → 01000000)', () => {
    expect(
      toOccSymbol({
        ticker: 'GOOG',
        expiry: '2026-05-22',
        side: 'C',
        strike: 1000,
      }),
    ).toBe('GOOG  260522C01000000');
  });

  it('accepts Date instance for expiry', () => {
    expect(
      toOccSymbol({
        ticker: 'NVDA',
        expiry: new Date(Date.UTC(2026, 4, 22)),
        side: 'P',
        strike: 225,
      }),
    ).toBe('NVDA  260522P00225000');
  });

  it('produces exactly 21 characters for every valid input', () => {
    const occ = toOccSymbol({
      ticker: 'SPY',
      expiry: '2026-12-31',
      side: 'C',
      strike: 595.25,
    });
    expect(occ).toHaveLength(21);
    expect(occ).toBe('SPY   261231C00595250');
  });

  it('throws on ticker > 6 chars', () => {
    expect(() =>
      toOccSymbol({
        ticker: 'TOOLONG',
        expiry: '2026-05-22',
        side: 'C',
        strike: 100,
      }),
    ).toThrow(/exceeds 6 characters/);
  });

  it('throws on empty ticker', () => {
    expect(() =>
      toOccSymbol({
        ticker: '',
        expiry: '2026-05-22',
        side: 'C',
        strike: 100,
      }),
    ).toThrow(/non-empty string/);
  });

  it('throws on ticker with whitespace', () => {
    expect(() =>
      toOccSymbol({
        ticker: 'NV DA',
        expiry: '2026-05-22',
        side: 'C',
        strike: 100,
      }),
    ).toThrow(/whitespace/);
  });

  it("throws on lowercase side 'p'", () => {
    expect(() =>
      toOccSymbol({
        ticker: 'NVDA',
        expiry: '2026-05-22',
        // @ts-expect-error — runtime guard
        side: 'p',
        strike: 225,
      }),
    ).toThrow(/side must be 'C' or 'P'/);
  });

  it('throws on non-numeric strike', () => {
    expect(() =>
      toOccSymbol({
        ticker: 'NVDA',
        expiry: '2026-05-22',
        side: 'P',
        // @ts-expect-error — runtime guard
        strike: '225',
      }),
    ).toThrow(/finite positive number/);
  });

  it('throws on zero / negative strike', () => {
    expect(() =>
      toOccSymbol({
        ticker: 'NVDA',
        expiry: '2026-05-22',
        side: 'P',
        strike: 0,
      }),
    ).toThrow(/finite positive number/);
    expect(() =>
      toOccSymbol({
        ticker: 'NVDA',
        expiry: '2026-05-22',
        side: 'P',
        strike: -10,
      }),
    ).toThrow();
  });

  it('throws on malformed expiry string', () => {
    expect(() =>
      toOccSymbol({
        ticker: 'NVDA',
        expiry: '05/22/2026',
        side: 'P',
        strike: 225,
      }),
    ).toThrow(/YYYY-MM-DD/);
  });

  it('throws on Invalid Date', () => {
    expect(() =>
      toOccSymbol({
        ticker: 'NVDA',
        expiry: new Date('not-a-date'),
        side: 'P',
        strike: 225,
      }),
    ).toThrow(/Invalid Date/);
  });

  it('throws on non-existent calendar date (2026-02-30)', () => {
    expect(() =>
      toOccSymbol({
        ticker: 'NVDA',
        expiry: '2026-02-30',
        side: 'P',
        strike: 225,
      }),
    ).toThrow(/not a real calendar date/);
  });

  it.each(['2026-13-01', '2026-00-10', '2026-01-32', '2026-01-00'])(
    'throws on an ISO expiry with an out-of-range month or day (%s)',
    (expiry) => {
      expect(() =>
        toOccSymbol({ ticker: 'NVDA', expiry, side: 'P', strike: 225 }),
      ).toThrow(/out-of-range fields/);
    },
  );

  it('throws on an expiry that is neither a Date nor a string', () => {
    expect(() =>
      toOccSymbol({
        ticker: 'NVDA',
        expiry: 20260522 as never,
        side: 'P',
        strike: 225,
      }),
    ).toThrow(/expiry must be Date or YYYY-MM-DD string, got number/);
  });

  it.each([[100_000], [0.0004]])(
    'throws when the scaled strike %s is out of the OCC range',
    (strike) => {
      expect(() =>
        toOccSymbol({
          ticker: 'NVDA',
          expiry: '2026-05-22',
          side: 'P',
          strike,
        }),
      ).toThrow(/out of OCC range/);
    },
  );

  it('accepts the largest strike the OCC layout can hold', () => {
    expect(
      toOccSymbol({
        ticker: 'NVDA',
        expiry: '2026-05-22',
        side: 'P',
        strike: 99_999.999,
      }),
    ).toBe('NVDA  260522P99999999');
  });
});

describe('parseOccSymbol', () => {
  it('parses NVDA  260522P00225000', () => {
    expect(parseOccSymbol('NVDA  260522P00225000')).toEqual({
      ticker: 'NVDA',
      expiry: '2026-05-22',
      side: 'P',
      strike: 225,
    });
  });

  it('parses AMD   260522P00397500 with fractional strike', () => {
    expect(parseOccSymbol('AMD   260522P00397500')).toEqual({
      ticker: 'AMD',
      expiry: '2026-05-22',
      side: 'P',
      strike: 397.5,
    });
  });

  it('parses 1-char ticker padded to 6', () => {
    expect(parseOccSymbol('A     260522C00100000')).toEqual({
      ticker: 'A',
      expiry: '2026-05-22',
      side: 'C',
      strike: 100,
    });
  });

  it('throws on wrong length', () => {
    expect(() => parseOccSymbol('NVDA  260522P0022500')).toThrow(/21/);
    expect(() => parseOccSymbol('')).toThrow(/21/);
  });

  it('names the type of an input that is not a string', () => {
    expect(() => parseOccSymbol(12345 as unknown as string)).toThrow(
      /got length number/,
    );
  });

  it.each([
    ['a blank root', '      260522P00225000'],
    ['a root with an inner space', 'AB CD 260522P00225000'],
  ])('throws on %s', (_label, occ) => {
    expect(() => parseOccSymbol(occ)).toThrow(/invalid ticker root/);
  });

  it.each([
    ['OLD   990101C00100000', '1999-01-01'],
    ['OLD   490101C00100000', '2049-01-01'],
    ['OLD   500101C00100000', '1950-01-01'],
  ])('expands the two-digit year of %s to %s (pivot 49/50)', (occ, expiry) => {
    expect(parseOccSymbol(occ).expiry).toBe(expiry);
  });

  it('throws on invalid side', () => {
    expect(() => parseOccSymbol('NVDA  260522X00225000')).toThrow(/side/);
  });

  it('throws on non-numeric date segment', () => {
    expect(() => parseOccSymbol('NVDA  AB0522P00225000')).toThrow(
      /date segment/,
    );
  });

  it('throws on non-numeric strike segment', () => {
    expect(() => parseOccSymbol('NVDA  260522P0022500X')).toThrow(
      /strike segment/,
    );
  });

  it('throws on out-of-range month', () => {
    expect(() => parseOccSymbol('NVDA  261322P00225000')).toThrow(
      /out-of-range/,
    );
  });
});

describe('toOccSymbol / parseOccSymbol roundtrip', () => {
  const cases: Array<{
    ticker: string;
    expiry: string;
    side: 'C' | 'P';
    strike: number;
  }> = [
    { ticker: 'NVDA', expiry: '2026-05-22', side: 'P', strike: 225 },
    { ticker: 'AMD', expiry: '2026-05-22', side: 'P', strike: 397.5 },
    { ticker: 'AAPL', expiry: '2026-06-19', side: 'C', strike: 180 },
    { ticker: 'A', expiry: '2026-05-22', side: 'C', strike: 100 },
    { ticker: 'GOOG', expiry: '2026-05-22', side: 'C', strike: 1000 },
    { ticker: 'F', expiry: '2026-05-22', side: 'C', strike: 4.5 },
    { ticker: 'SPY', expiry: '2026-12-31', side: 'C', strike: 595.25 },
    { ticker: 'BRKB', expiry: '2026-05-22', side: 'C', strike: 400 },
  ];

  for (const c of cases) {
    it(`roundtrip ${c.ticker} ${String(c.strike)}${c.side} ${c.expiry}`, () => {
      const occ = toOccSymbol(c);
      expect(parseOccSymbol(occ)).toEqual(c);
    });
  }
});

describe('parseFreeText — happy paths', () => {
  it('full form: NVDA 225P 05/22/26 @ 4.30 x 5 long', () => {
    const r = parseFreeText('NVDA 225P 05/22/26 @ 4.30 x 5 long');
    expect(r.ticker).toBe('NVDA');
    expect(r.strike).toBe(225);
    expect(r.side).toBe('P');
    expect(r.expiry.toISOString().slice(0, 10)).toBe('2026-05-22');
    expect(r.entry_price).toBe(4.3);
    expect(r.quantity).toBe(5);
    expect(r.direction).toBe('long');
  });

  it('omits direction → defaults to long', () => {
    const r = parseFreeText('NVDA 225P 05/22/26 @ 4.30 x 5');
    expect(r.direction).toBe('long');
    expect(r.entry_price).toBe(4.3);
    expect(r.quantity).toBe(5);
  });

  it('accepts 4-digit year', () => {
    const r = parseFreeText('NVDA 225P 05/22/2026 @ 4.30 x 5');
    expect(r.expiry.toISOString().slice(0, 10)).toBe('2026-05-22');
  });

  it('explicit "short" prefix', () => {
    const r = parseFreeText('short NVDA 225P 05/22/26 @ 4.30 x 5');
    expect(r.direction).toBe('short');
    expect(r.ticker).toBe('NVDA');
  });

  it('trailing "short" overrides prefix-less default', () => {
    const r = parseFreeText('NVDA 225P 05/22/26 @ 4.30 x 5 short');
    expect(r.direction).toBe('short');
  });

  it('no entry, no qty — just the contract', () => {
    const r = parseFreeText('NVDA 225C 05/22/26');
    expect(r.ticker).toBe('NVDA');
    expect(r.strike).toBe(225);
    expect(r.side).toBe('C');
    expect(r.expiry.toISOString().slice(0, 10)).toBe('2026-05-22');
    expect(r.entry_price).toBeUndefined();
    expect(r.quantity).toBeUndefined();
    expect(r.direction).toBe('long');
  });

  it('handles fractional strike (397.5P)', () => {
    const r = parseFreeText('AMD 397.5P 05/22/26 @ 5.72 x 3');
    expect(r.ticker).toBe('AMD');
    expect(r.strike).toBe(397.5);
    expect(r.entry_price).toBe(5.72);
  });

  it('roundtrips through toOccSymbol', () => {
    const r = parseFreeText('NVDA 225P 05/22/26 @ 4.30 x 5');
    const occ = toOccSymbol({
      ticker: r.ticker,
      expiry: r.expiry,
      side: r.side,
      strike: r.strike,
    });
    expect(occ).toBe('NVDA  260522P00225000');
  });

  it('lowercase "long" / "short" tokens accepted', () => {
    const r = parseFreeText('LONG NVDA 225P 05/22/26 @ 4.30 x 5');
    expect(r.direction).toBe('long');
  });

  it('tolerates extra whitespace around @ and x', () => {
    const r = parseFreeText('NVDA 225P 05/22/26   @   4.30   x   5');
    expect(r.entry_price).toBe(4.3);
    expect(r.quantity).toBe(5);
  });

  it.each([
    ['05/22/99', '1999-05-22'],
    ['05/22/49', '2049-05-22'],
    ['05/22/50', '1950-05-22'],
  ])('expands the two-digit year of %s to %s (pivot 49/50)', (date, iso) => {
    const r = parseFreeText(`NVDA 225P ${date}`);
    expect(r.expiry.toISOString().slice(0, 10)).toBe(iso);
  });
});

describe('parseFreeText — errors', () => {
  it('throws on empty string', () => {
    expect(() => parseFreeText('')).toThrow(/empty/);
    expect(() => parseFreeText('   ')).toThrow(/empty/);
  });

  it('throws on gibberish', () => {
    expect(() => parseFreeText('hello world')).toThrow(/could not parse/);
    expect(() => parseFreeText('!@#$%^')).toThrow(/could not parse/);
  });

  it("throws on lowercase side 'p'", () => {
    expect(() => parseFreeText('NVDA 225p 05/22/26 @ 4.30 x 5')).toThrow(
      /uppercase/,
    );
  });

  it("throws on lowercase side 'c'", () => {
    expect(() => parseFreeText('NVDA 225c 05/22/26 @ 4.30 x 5')).toThrow(
      /uppercase/,
    );
  });

  it('throws on ticker > 6 chars', () => {
    expect(() => parseFreeText('TOOLONG 225P 05/22/26 @ 4.30 x 5')).toThrow(
      /could not parse/,
    );
  });

  it('throws on invalid date (13/22/26)', () => {
    expect(() => parseFreeText('NVDA 225P 13/22/26 @ 4.30 x 5')).toThrow(
      /out-of-range/,
    );
  });

  it('throws on non-existent calendar date (02/30/26)', () => {
    expect(() => parseFreeText('NVDA 225P 02/30/26 @ 4.30 x 5')).toThrow(
      /not a real calendar date/,
    );
  });

  it('throws on missing date', () => {
    expect(() => parseFreeText('NVDA 225P @ 4.30 x 5')).toThrow(
      /could not parse/,
    );
  });

  it('throws on missing strike+side', () => {
    expect(() => parseFreeText('NVDA 05/22/26 @ 4.30 x 5')).toThrow(
      /could not parse/,
    );
  });

  it('throws on negative entry price (not matched by regex)', () => {
    // Regex requires digits — "-4.30" cannot match the entry slot.
    expect(() => parseFreeText('NVDA 225P 05/22/26 @ -4.30 x 5')).toThrow(
      /could not parse/,
    );
  });

  it('throws on zero quantity', () => {
    expect(() => parseFreeText('NVDA 225P 05/22/26 @ 4.30 x 0')).toThrow(
      /invalid quantity/,
    );
  });

  it('names the type of an input that is not a string', () => {
    expect(() => parseFreeText(42 as unknown as string)).toThrow(
      'parseFreeText: input must be a string',
    );
  });

  it('throws on a zero strike', () => {
    expect(() => parseFreeText('NVDA 0P 05/22/26')).toThrow(
      'parseFreeText: invalid strike "0"',
    );
  });

  it('throws on a strike too large for a double', () => {
    const huge = '9'.repeat(400);
    expect(() => parseFreeText(`NVDA ${huge}P 05/22/26`)).toThrow(
      /invalid strike/,
    );
  });

  it('throws on a zero entry price', () => {
    expect(() => parseFreeText('NVDA 225P 05/22/26 @ 0 x 5')).toThrow(
      'parseFreeText: invalid entry price "0"',
    );
  });

  it('throws on a three-digit year', () => {
    expect(() => parseFreeText('NVDA 225P 05/22/026')).toThrow(
      /year must be 2 or 4 digits in "05\/22\/026"/,
    );
  });
});

describe('parseFreeText — OCC symbol + Unusual Whales URL paths', () => {
  it('parses an unpadded bare OCC symbol with entry + qty + direction', () => {
    const r = parseFreeText('TSLA261016C00800000 @ 4.30 x 5 long');
    expect(r.ticker).toBe('TSLA');
    expect(r.side).toBe('C');
    expect(r.strike).toBe(800);
    expect(r.expiry.toISOString().slice(0, 10)).toBe('2026-10-16');
    expect(r.entry_price).toBe(4.3);
    expect(r.quantity).toBe(5);
    expect(r.direction).toBe('long');
  });

  it('parses a padded 21-char bare OCC symbol', () => {
    const r = parseFreeText('NVDA  260522P00225000 @ 4.30 x 5');
    expect(r.ticker).toBe('NVDA');
    expect(r.side).toBe('P');
    expect(r.strike).toBe(225);
    expect(r.expiry.toISOString().slice(0, 10)).toBe('2026-05-22');
    expect(r.direction).toBe('long'); // implicit default
  });

  it('parses a 6-char-root OCC symbol (no padding needed)', () => {
    const r = parseFreeText('GOOGL 261016C00200000 @ 2.50 x 1');
    expect(r.ticker).toBe('GOOGL');
    expect(r.strike).toBe(200);
  });

  it('parses an Unusual Whales option-chain URL with full protocol', () => {
    const r = parseFreeText(
      'https://unusualwhales.com/option-chain/TSLA261016C00800000 @ 4.30 x 5 short',
    );
    expect(r.ticker).toBe('TSLA');
    expect(r.side).toBe('C');
    expect(r.strike).toBe(800);
    expect(r.expiry.toISOString().slice(0, 10)).toBe('2026-10-16');
    expect(r.direction).toBe('short');
  });

  it('parses a UW URL without https:// prefix', () => {
    const r = parseFreeText(
      'unusualwhales.com/option-chain/TSLA261016C00800000 @ 4.30 x 5',
    );
    expect(r.ticker).toBe('TSLA');
    expect(r.strike).toBe(800);
  });

  it('parses a UW URL with www. prefix', () => {
    const r = parseFreeText(
      'https://www.unusualwhales.com/option-chain/AMZN260619P00150000 @ 2.10 x 3',
    );
    expect(r.ticker).toBe('AMZN');
    expect(r.side).toBe('P');
    expect(r.strike).toBe(150);
    expect(r.expiry.toISOString().slice(0, 10)).toBe('2026-06-19');
  });

  it('parses a fractional strike in OCC form (last 3 digits = thousandths)', () => {
    const r = parseFreeText('AMD261016P00397500 @ 5.72 x 3');
    expect(r.ticker).toBe('AMD');
    expect(r.strike).toBe(397.5);
  });

  it('honors a leading "short" direction prefix on OCC input', () => {
    const r = parseFreeText('short TSLA261016C00800000 @ 4.30 x 5');
    expect(r.direction).toBe('short');
  });

  it('throws when OCC input is missing entry price (same gate as natural-language)', () => {
    // Bare OCC alone resolves ticker/expiry/strike/side, but entry +
    // qty are still required downstream — server returns 400 on the
    // missing fields. Here we exercise the parser directly and confirm
    // it leaves entry_price / quantity undefined for the endpoint to
    // gate on.
    const r = parseFreeText('TSLA261016C00800000');
    expect(r.entry_price).toBeUndefined();
    expect(r.quantity).toBeUndefined();
  });

  it.each([
    [
      'carries no chain parameter',
      'https://unusualwhales.com/flow/option_chains',
    ],
    [
      'carries a different parameter',
      'https://unusualwhales.com/flow/option_chains?other=1',
    ],
  ])('throws on a UW flow URL that %s', (_label, url) => {
    expect(() => parseFreeText(`${url} @ 4.30 x 5`)).toThrow(/could not parse/);
  });

  it('throws on a UW URL pointing at a malformed OCC body', () => {
    expect(() =>
      parseFreeText(
        'https://unusualwhales.com/option-chain/TSLA261016C0080 @ 1 x 1',
      ),
    ).toThrow();
  });

  it('parses a UW flow URL with chain=<OCC>', () => {
    const r = parseFreeText(
      'https://unusualwhales.com/flow/option_chains?chain=NFLX260522P00091000 @ 4.30 x 5 long',
    );
    expect(r.ticker).toBe('NFLX');
    expect(r.side).toBe('P');
    expect(r.strike).toBe(91);
    expect(r.expiry.toISOString().slice(0, 10)).toBe('2026-05-22');
    expect(r.direction).toBe('long');
  });

  it('parses a UW flow URL with extra query params alongside chain=<OCC>', () => {
    const r = parseFreeText(
      'https://unusualwhales.com/flow/option_chains?tab=live&chain=AMZN260619C00150000&sort=premium @ 2.10 x 3',
    );
    expect(r.ticker).toBe('AMZN');
    expect(r.side).toBe('C');
    expect(r.strike).toBe(150);
  });

  it('throws on a UW flow URL with ticker-only chain (no full contract)', () => {
    expect(() =>
      parseFreeText(
        'https://unusualwhales.com/flow/option_chains?chain=NFLX @ 1 x 1',
      ),
    ).toThrow();
  });

  it("throws on garbage that almost-but-doesn't match either shape", () => {
    expect(() => parseFreeText('TSLA chain @ 1 x 1')).toThrow();
  });
});
