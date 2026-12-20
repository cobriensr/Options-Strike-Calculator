// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  FMP_RECORD_SCHEMAS,
  parseRecords,
  partitionRecords,
} from '../_lib/stocks/fmp-schemas.js';
import { FmpError, FmpPayloadError } from '../_lib/stocks/fmp-types.js';
import type { FmpEndpoint } from '../_lib/stocks/fmp-types.js';

// Every record below is hand-made. No recorded FMP payload is committed
// (FMP's personal licence), so the numbers mean nothing.

const ENDPOINTS: readonly FmpEndpoint[] = [
  'profile',
  'sec-profile',
  'income-statement',
  'balance-sheet-statement',
  'cash-flow-statement',
  'splits',
  'dividends',
  'quote',
  'historical-price-eod/full',
  'earnings',
  'company-screener',
  'stock-peers',
  'financial-statement-symbol-list',
  'treasury-rates',
  'historical-employee-count',
  'shares-float',
];

/** Each statement, with one value field its schema names. */
const STATEMENTS = [
  ['income-statement', 'researchAndDevelopmentExpenses'],
  ['balance-sheet-statement', 'goodwill'],
  ['cash-flow-statement', 'stockBasedCompensation'],
] as const;

/** A record with every field the endpoint requires, and nothing else. */
const MINIMAL: Record<FmpEndpoint, Record<string, unknown>> = {
  profile: { symbol: 'ZZZ' },
  'sec-profile': { symbol: 'ZZZ' },
  'income-statement': statement(),
  'balance-sheet-statement': statement(),
  'cash-flow-statement': statement(),
  splits: { date: '2024-06-10', numerator: 10, denominator: 1 },
  dividends: { date: '2026-02-09', dividend: 0.25 },
  quote: { symbol: 'ZZZ', price: 101.5 },
  'historical-price-eod/full': { date: '2026-12-17', close: 99.5 },
  earnings: { date: '2026-10-21' },
  'company-screener': { symbol: 'ZZZ' },
  'stock-peers': { symbol: 'ZZY' },
  'financial-statement-symbol-list': { symbol: 'ZZZ' },
  'treasury-rates': { date: '2026-12-17' },
  'historical-employee-count': {
    periodOfReport: '2025-12-31',
    employeeCount: 1200,
  },
  'shares-float': { symbol: 'ZZZ', outstandingShares: 1_000_000 },
};

function statement(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    date: '2026-03-31',
    period: 'Q1',
    acceptedDate: '2026-04-30 16:05:12',
    filingDate: '2026-04-30',
    reportedCurrency: 'USD',
    ...over,
  };
}

function without(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
}

describe('FMP_RECORD_SCHEMAS', () => {
  it('has one schema for each endpoint the client can call', () => {
    expect(Object.keys(FMP_RECORD_SCHEMAS).sort()).toEqual(
      [...ENDPOINTS].sort(),
    );
  });

  it.each(ENDPOINTS)(
    '%s accepts a record with only its required fields',
    (e) => {
      expect(parseRecords(e, [MINIMAL[e]])).toEqual([MINIMAL[e]]);
    },
  );

  it('keeps fields a schema does not name (looseObject)', () => {
    const record = statement({ capitalLeaseObligations: 5, madeUpField: 'x' });
    const [out] = parseRecords<Record<string, unknown>>('income-statement', [
      record,
    ]);
    expect(out).toMatchObject({ capitalLeaseObligations: 5, madeUpField: 'x' });
  });

  it('accepts the null actuals of an upcoming earnings row', () => {
    const row = {
      symbol: 'ZZZ',
      date: '2027-01-21',
      epsActual: null,
      revenueActual: null,
      lastUpdated: '2026-12-17',
    };
    expect(parseRecords('earnings', [row])).toEqual([row]);
  });

  it('accepts a treasury-rates row with a tenor missing', () => {
    expect(
      parseRecords('treasury-rates', [
        { date: '2026-12-17', month1: 4.1, year10: 4.9, year30: null },
      ]),
    ).toHaveLength(1);
  });
});

describe('parseRecords', () => {
  it('returns the records in order', () => {
    const rows = [
      { symbol: 'AAA', price: 1 },
      { symbol: 'BBB', price: 2 },
    ];
    expect(parseRecords('quote', rows)).toEqual(rows);
  });

  it('returns an empty list for no records', () => {
    expect(parseRecords('splits', [])).toEqual([]);
  });

  it('throws FmpPayloadError naming the endpoint and the field', () => {
    let thrown: unknown;
    try {
      parseRecords('quote', [{ symbol: 'ZZZ', price: 'not a number' }]);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(FmpPayloadError);
    expect(thrown).toBeInstanceOf(FmpError);
    const err = thrown as FmpPayloadError;
    expect(err.endpoint).toBe('quote');
    expect(err.message).toContain('quote');
    expect(err.message).toContain('price');
    expect(err.issues.some((i) => i.includes('price'))).toBe(true);
  });

  it('names the position of the first bad record', () => {
    const rows = [
      { symbol: 'AAA', price: 1 },
      { symbol: 'BBB', price: 'x' },
      { symbol: 'CCC', price: 'y' },
    ];
    expect(() => parseRecords('quote', rows)).toThrow(/record 1/);
  });

  it('throws when a required field is absent or null', () => {
    expect(() => parseRecords('quote', [{ symbol: 'ZZZ' }])).toThrow(/price/);
    expect(() =>
      parseRecords('quote', [{ symbol: 'ZZZ', price: null }]),
    ).toThrow(/price/);
  });

  it.each([
    ['splits', 'numerator'],
    ['splits', 'denominator'],
    ['dividends', 'dividend'],
    ['historical-price-eod/full', 'close'],
    ['historical-employee-count', 'employeeCount'],
    ['shares-float', 'outstandingShares'],
    ['stock-peers', 'symbol'],
  ] as const)('%s without %s is malformed', (endpoint, field) => {
    const bad = without(MINIMAL[endpoint], field);
    expect(() => parseRecords(endpoint, [bad])).toThrow(FmpPayloadError);
    expect(() => parseRecords(endpoint, [bad])).toThrow(new RegExp(field));
  });

  it('names a record that is not an object', () => {
    expect(() => parseRecords('quote', ['oops'])).toThrow(FmpPayloadError);
  });

  it('keeps every issue on the error but only three in the message', () => {
    const bad = statement({
      revenue: 'a',
      costOfRevenue: 'b',
      grossProfit: 'c',
      netIncome: 'd',
      eps: 'e',
    });
    let thrown: unknown;
    try {
      parseRecords('income-statement', [bad]);
    } catch (err) {
      thrown = err;
    }
    const err = thrown as FmpPayloadError;
    expect(err.issues).toHaveLength(5);
    expect(err.message).toMatch(/\+2 more/);
  });
});

describe('partitionRecords', () => {
  it('keeps the good records and lists the bad ones with their issues', () => {
    const good1 = statement({ date: '2026-03-31', revenue: 500 });
    const good2 = statement({ date: '2025-12-31', period: 'Q4' });
    const badType = statement({ date: '2025-09-30', revenue: 'lots' });
    const badMissing = without(
      statement({ date: '2025-06-30' }),
      'acceptedDate',
    );

    const { valid, invalid } = partitionRecords('income-statement', [
      good1,
      badType,
      good2,
      badMissing,
    ]);

    expect(valid).toEqual([good1, good2]);
    expect(invalid).toHaveLength(2);
    expect(invalid[0]!.raw).toBe(badType);
    expect(invalid[0]!.issues.some((i) => i.includes('revenue'))).toBe(true);
    expect(invalid[1]!.raw).toBe(badMissing);
    expect(invalid[1]!.issues.some((i) => i.includes('acceptedDate'))).toBe(
      true,
    );
  });

  it('returns two empty lists for no records', () => {
    expect(partitionRecords('income-statement', [])).toEqual({
      valid: [],
      invalid: [],
    });
  });

  it('puts a record that is not an object in invalid', () => {
    const { valid, invalid } = partitionRecords('income-statement', [null]);
    expect(valid).toEqual([]);
    expect(invalid).toHaveLength(1);
    expect(invalid[0]!.issues.length).toBeGreaterThan(0);
  });
});

describe('statement records', () => {
  it.each(STATEMENTS)(
    '%s: a null or absent %s is valid, a string is not',
    (endpoint, field) => {
      const nullValue = statement({ [field]: null });
      const absentValue = statement();
      const stringValue = statement({ [field]: '12' });

      const { valid, invalid } = partitionRecords(endpoint, [
        nullValue,
        absentValue,
        stringValue,
      ]);

      expect(valid).toEqual([nullValue, absentValue]);
      expect(invalid.map((i) => i.raw)).toEqual([stringValue]);
    },
  );

  it.each(['date', 'period', 'acceptedDate', 'filingDate', 'reportedCurrency'])(
    'a statement record without %s is invalid',
    (field) => {
      const { valid, invalid } = partitionRecords('balance-sheet-statement', [
        without(statement(), field),
      ]);
      expect(valid).toEqual([]);
      expect(invalid).toHaveLength(1);
      expect(invalid[0]!.issues.join(' ')).toContain(field);
    },
  );

  it.each(['acceptedDate', 'filingDate', 'reportedCurrency'])(
    'a statement record with a null %s is invalid',
    (field) => {
      const { invalid } = partitionRecords('cash-flow-statement', [
        statement({ [field]: null }),
      ]);
      expect(invalid).toHaveLength(1);
    },
  );

  it('a statement record with an empty date string is invalid', () => {
    const { invalid } = partitionRecords('income-statement', [
      statement({ acceptedDate: '' }),
    ]);
    expect(invalid).toHaveLength(1);
  });

  it("keeps FMP's own field names, with no prefix for a shared one", () => {
    const cash = statement({ netIncome: 22_000, inventory: -1_400 });
    const [out] = parseRecords<Record<string, unknown>>('cash-flow-statement', [
      cash,
    ]);
    expect(out).toMatchObject({ netIncome: 22_000, inventory: -1_400 });
    expect(out).not.toHaveProperty('cfNetIncome');
  });
});
