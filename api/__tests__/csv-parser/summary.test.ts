// @vitest-environment node

/**
 * Unit tests for api/_lib/csv-parser/summary.ts.
 *
 * Focus: the summary-string builder and the greedy short-to-long matcher.
 * Most cases drive `buildFullSummary` through a parsed CSV produced by
 * `parseFullCSV` so the test exercises the end-to-end positions path,
 * not just the summary in isolation.
 *
 * Parsing-only tests live in `./parse.test.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  parseFullCSV,
  type ClosedSpread,
  type ParsedCSV,
  type ParsedTrade,
} from '../../_lib/csv-parser/parse.js';
import {
  buildFullSummary,
  pairShortsWithLongs,
  usd,
} from '../../_lib/csv-parser/summary.js';
import type { PositionLeg } from '../../_lib/db.js';

// Data builders for the cases that need a precise bucket shape. They fill
// every field of the shape so a case names only what it varies.

function trade(overrides: Partial<ParsedTrade> = {}): ParsedTrade {
  return {
    putCall: 'PUT',
    strike: 6500,
    expiration: '2026-04-07',
    quantity: -1,
    price: 3,
    netPrice: 2,
    posEffect: 'TO OPEN',
    execTime: '4/07/26 09:30:00',
    spreadType: 'VERTICAL',
    ...overrides,
  };
}

function parsed(overrides: Partial<ParsedCSV> = {}): ParsedCSV {
  return {
    openLegs: [],
    closedSpreads: [],
    allTrades: [],
    dayPnl: null,
    ytdPnl: null,
    netLiquidatingValue: null,
    startingBalance: null,
    hasOptionsSection: false,
    ...overrides,
  };
}

function closedSpread(overrides: Partial<ClosedSpread> = {}): ClosedSpread {
  return {
    type: 'PUT CREDIT SPREAD',
    shortStrike: 6500,
    longStrike: 6490,
    width: 10,
    contracts: 1,
    openCredit: 1,
    closeDebit: 0.5,
    realizedPnl: 50,
    openTime: '4/07/26 09:30:00',
    closeTime: '4/07/26 14:00:00',
    ...overrides,
  };
}

/** A PUT credit spread 6500/6400 opened at 09:30:00, as two TO OPEN legs. */
function openPutSpread(): ParsedTrade[] {
  return [
    trade({ quantity: -1, strike: 6500 }),
    trade({ quantity: 1, strike: 6400, price: 1, netPrice: 1 }),
  ];
}

// ── buildFullSummary ─────────────────────────────────────────────────

describe('buildFullSummary', () => {
  it('shows NO OPEN positions message when flat', () => {
    const csv = `Cash Balance
DATE,TIME,TYPE,REF #,DESCRIPTION,Misc Fees,Commissions & Fees,AMOUNT,BALANCE
4/07/26,00:00:00,BAL,,Cash balance at the start of business day,,,,"100,000.00"
`;
    const parsed = parseFullCSV(csv);
    const summary = buildFullSummary(parsed);
    expect(summary).toContain('NO OPEN SPX 0DTE POSITIONS');
  });

  it('shows NO OPEN positions message when openLegs is empty (synthetic ParsedCSV)', () => {
    // Direct fixture — parsed.openLegs.length === 0 and parsed.allTrades is
    // empty too. This is the "trader is flat and uploaded a thin CSV"
    // path that buildFullSummary needs to handle without crashing.
    const summary = buildFullSummary({
      openLegs: [],
      closedSpreads: [],
      allTrades: [],
      dayPnl: null,
      ytdPnl: null,
      netLiquidatingValue: null,
      startingBalance: null,
      hasOptionsSection: false,
    });
    expect(summary).toContain('NO OPEN SPX 0DTE POSITIONS');
    // No P&L section either since dayPnl is null
    expect(summary).not.toContain("Today's P&L");
  });

  it('includes closed spread P&L when spreads were closed today', () => {
    const csv = `Account Trade History
,Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Order Type
,4/07/26 14:00:00,VERTICAL,BUY,+10,TO CLOSE,SPX,7 APR 26,6500,PUT,.10,.05,LMT
,,,SELL,-10,TO CLOSE,SPX,7 APR 26,6400,PUT,.05,DEBIT,
,4/07/26 09:30:00,VERTICAL,SELL,-10,TO OPEN,SPX,7 APR 26,6500,PUT,3.00,2.00,LMT
,,,BUY,+10,TO OPEN,SPX,7 APR 26,6400,PUT,1.00,CREDIT,

Profits and Losses
Symbol,Description,Qty,Trade Price,P/L Day,P/L YTD,Mark Value
SPX,SPX INDEX,,,"1,900.00","1,900.00",
`;
    const parsed = parseFullCSV(csv);
    const summary = buildFullSummary(parsed);
    expect(summary).toContain('Closed Today');
    expect(summary).toContain('PCS closed');
    expect(summary).toContain("Today's P&L");
  });

  it('shows open VERTICAL spreads from trade history', () => {
    const csv = `Account Trade History
,Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Order Type
,4/07/26 09:30:00,VERTICAL,SELL,-10,TO OPEN,SPX,7 APR 26,6500,PUT,3.00,2.00,LMT
,,,BUY,+10,TO OPEN,SPX,7 APR 26,6400,PUT,1.00,CREDIT,
`;
    const parsed = parseFullCSV(csv);
    const summary = buildFullSummary(parsed, 6600);
    expect(summary).toContain('OPEN SPX 0DTE Positions');
    expect(summary).toContain('PCS');
    expect(summary).toContain('6500');
    // SPX price provided → should show cushion
    expect(summary).toContain('pts cushion');
  });

  it('falls back to flat legs display when allTrades is empty but openLegs exist', () => {
    // Build a parsed object manually with openLegs but no allTrades
    // (simulates importing a positions-only CSV with no trade history)
    const csv = `Symbol,Option Code,Exp,Strike,Type,Qty,Trade Price,Mark
SPX,.SPXW260407P6480,7 APR 26,6480,PUT,-10,1.50,0.80
SPX,.SPXW260407P6430,7 APR 26,6430,PUT,+10,0.50,0.20
`;
    const parsed = parseFullCSV(csv);
    const summary = buildFullSummary(parsed, 6600);
    // Should show PUT CREDIT SPREADS in the fallback display
    expect(summary).toContain('OPEN SPX 0DTE Positions');
    expect(summary).toContain('PUT CREDIT SPREADS');
  });

  it('shows Max Risk section when open legs exist', () => {
    const csv = `Symbol,Option Code,Exp,Strike,Type,Qty,Trade Price,Mark
SPX,.SPXW260407P6480,7 APR 26,6480,PUT,-10,1.50,0.80
SPX,.SPXW260407P6430,7 APR 26,6430,PUT,+10,0.50,0.20
`;
    const parsed = parseFullCSV(csv);
    const summary = buildFullSummary(parsed);
    expect(summary).toContain('Max Risk');
  });

  it('shows closed CCS spreads section', () => {
    const csv = `Account Trade History
,Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Order Type
,4/07/26 14:00:00,VERTICAL,SELL,-5,TO CLOSE,SPX,7 APR 26,6600,CALL,.10,.05,LMT
,,,BUY,+5,TO CLOSE,SPX,7 APR 26,6650,CALL,.05,DEBIT,
,4/07/26 09:30:00,VERTICAL,BUY,+5,TO OPEN,SPX,7 APR 26,6600,CALL,3.00,2.00,LMT
,,,SELL,-5,TO OPEN,SPX,7 APR 26,6650,CALL,1.00,CREDIT,
`;
    const parsed = parseFullCSV(csv);
    const summary = buildFullSummary(parsed);
    expect(summary).toContain('CCS closed');
  });
});

// ── buildFullSummary — closed spreads and P&L ───────────────────────

describe('buildFullSummary — closed spreads and P&L', () => {
  it('pluralises the closed-spread header and totals both sides', () => {
    const summary = buildFullSummary(
      parsed({
        closedSpreads: [
          closedSpread({ type: 'CALL CREDIT SPREAD', realizedPnl: 100 }),
          closedSpread({ type: 'PUT CREDIT SPREAD', realizedPnl: 250 }),
        ],
      }),
    );
    expect(summary).toContain(
      '=== Closed Today: 2 spreads | Realized P&L: $350 ===',
    );
    expect(summary).toContain('CCS closed (1):');
    expect(summary).toContain('PCS closed (1):');
  });

  // G03-S5: parse.ts used to read a P&L of exactly 0 as null, so a flat day
  // dropped this line from the analyze context.
  it('prints a flat day as "Day P&L (SPX): $0"', () => {
    const csv = `Profits and Losses
Symbol,Description,Qty,Trade Price,P/L Day,P/L YTD,Mark Value
SPX,SPX INDEX,,,0.00,0.00,
`;
    const summary = buildFullSummary(parseFullCSV(csv));
    expect(summary).toContain("=== Today's P&L ===");
    expect(summary).toContain('  Day P&L (SPX): $0');
  });

  // Repo-wide call 6: the sign of a printed dollar figure goes before the $.
  it('puts the minus before the $ on a losing day and a losing spread', () => {
    // A negative credit and debit are odd for a credit spread, but they are
    // the only way to reach the sign on each price figure from a fixture.
    const summary = buildFullSummary(
      parsed({
        dayPnl: -1050,
        closedSpreads: [
          closedSpread({
            type: 'CALL CREDIT SPREAD',
            openCredit: -0.1,
            closeDebit: -0.05,
            realizedPnl: -1250.5,
          }),
          closedSpread({
            type: 'PUT CREDIT SPREAD',
            openCredit: -0.1,
            closeDebit: -0.05,
            realizedPnl: -300,
          }),
        ],
      }),
    );
    expect(summary).toContain(
      '=== Closed Today: 2 spreads | Realized P&L: -$1,550.5 ===',
    );
    expect(summary).toContain(
      '    6500/6490C | 1 contracts | Credit: -$0.10 → Closed: -$0.05 | P&L: -$1,250.5',
    );
    expect(summary).toContain(
      '    6500/6490P | 1 contracts | Credit: -$0.10 → Closed: -$0.05 | P&L: -$300',
    );
    expect(summary).toContain('  Day P&L (SPX): -$1,050');
    expect(summary).not.toContain('$-');
  });

  it('prints a spread that nets flat as $0 in its row and in the total', () => {
    // Open 1.00/0.10 and close 1.10/0.20 net the same cents, but the float
    // residue rounds to -0, which used to print as "$-0".
    const csv = `Account Trade History
,Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Order Type
,4/07/26 14:00:00,VERTICAL,BUY,+1,TO CLOSE,SPX,7 APR 26,6500,PUT,1.10,.05,LMT
,,,SELL,-1,TO CLOSE,SPX,7 APR 26,6490,PUT,0.20,DEBIT,
,4/07/26 09:30:00,VERTICAL,SELL,-1,TO OPEN,SPX,7 APR 26,6500,PUT,1.00,2.00,LMT
,,,BUY,+1,TO OPEN,SPX,7 APR 26,6490,PUT,0.10,CREDIT,
`;
    const summary = buildFullSummary(parseFullCSV(csv));
    expect(summary).toContain('| Realized P&L: $0 ===');
    expect(summary).toContain(
      '    6500/6490P | 1 contracts | Credit: $0.90 → Closed: $0.90 | P&L: $0',
    );
    expect(summary).not.toMatch(/\$-0\b/);
  });
});

// ── buildFullSummary — open spreads from trade history ──────────────

describe('buildFullSummary — open spreads from trade history', () => {
  it('lists a lone open leg as no position (known gap, owner decision 2026-12-06)', () => {
    // A bucket of one leg is skipped, so a naked short is invisible here.
    const summary = buildFullSummary(
      parsed({ allTrades: [trade({ quantity: -1, strike: 6500 })] }),
    );
    expect(summary).toContain('NO OPEN SPX 0DTE POSITIONS');
    expect(summary).not.toContain('6500');
  });

  it('says "NO naked legs" while a naked short is open (known gap, owner decision 2026-12-06)', () => {
    const nakedShort: PositionLeg = {
      putCall: 'PUT',
      symbol: 'SPX_6300P',
      strike: 6300,
      expiration: '2026-04-07',
      quantity: -1,
      averagePrice: 1,
      marketValue: 0,
      delta: undefined,
      theta: undefined,
      gamma: undefined,
    };
    const summary = buildFullSummary(
      parsed({ allTrades: openPutSpread(), openLegs: [nakedShort] }),
    );
    expect(summary).toContain('(1 defined-risk spread, NO naked legs)');
    expect(summary).not.toContain('6300');
  });

  it('leaves out a three-leg bucket that is neither a butterfly nor a pair', () => {
    const summary = buildFullSummary(
      parsed({
        allTrades: [
          trade({ quantity: -1, strike: 6500 }),
          trade({ quantity: -1, strike: 6490 }),
          trade({ quantity: 1, strike: 6480 }),
        ],
      }),
    );
    expect(summary).toContain('NO OPEN SPX 0DTE POSITIONS');
    expect(summary).not.toMatch(/BFLY|BWB/);
  });

  it('labels a butterfly with unequal wings a BWB and prints its max profit', () => {
    const summary = buildFullSummary(
      parsed({
        allTrades: [
          trade({ quantity: 1, strike: 6480, spreadType: 'BUTTERFLY' }),
          trade({
            quantity: -2,
            strike: 6500,
            netPrice: 1.5,
            spreadType: 'BUTTERFLY',
          }),
          trade({ quantity: 1, strike: 6530, spreadType: 'BUTTERFLY' }),
        ],
      }),
    );
    expect(summary).toContain('(1 defined-risk spread, NO naked legs)');
    expect(summary).toContain(
      '  BWB 6480/6500/6530 PUT x1 — debit $150, max profit at 6500, wings 20/30, max profit $1,850',
    );
  });

  it('ends a butterfly line at the wings when the debit eats the whole width', () => {
    const summary = buildFullSummary(
      parsed({
        allTrades: [
          trade({ quantity: 1, strike: 6480, spreadType: 'BUTTERFLY' }),
          trade({
            quantity: -2,
            strike: 6500,
            netPrice: 20,
            spreadType: 'BUTTERFLY',
          }),
          trade({ quantity: 1, strike: 6520, spreadType: 'BUTTERFLY' }),
        ],
      }),
    );
    const line = summary.split('\n').find((l) => l.includes('BFLY'));
    expect(line).toBe(
      '  BFLY 6480/6500/6520 PUT x1 — debit $2,000, max profit at 6500, wings 20/20',
    );
  });

  it.each([
    {
      name: 'two sells and no buy',
      legs: [
        trade({ quantity: -1, strike: 6500 }),
        trade({ quantity: -1, strike: 6490 }),
      ],
    },
    {
      name: 'a PUT sell against a CALL buy',
      legs: [
        trade({ quantity: -1, strike: 6500 }),
        trade({ quantity: 1, strike: 6600, putCall: 'CALL' }),
      ],
    },
  ])('lists no spread for $name', ({ legs }) => {
    const summary = buildFullSummary(parsed({ allTrades: legs }));
    expect(summary).toContain('NO OPEN SPX 0DTE POSITIONS');
    expect(summary).not.toMatch(/PCS|CCS/);
  });

  describe('a close that does not match the open pair', () => {
    const closeAt = '4/07/26 14:00:00';

    it.each([
      {
        name: 'two sell-to-close legs and no buy-to-close',
        close: [
          trade({
            posEffect: 'TO CLOSE',
            quantity: -1,
            strike: 6500,
            execTime: closeAt,
          }),
          trade({
            posEffect: 'TO CLOSE',
            quantity: -1,
            strike: 6400,
            execTime: closeAt,
          }),
        ],
      },
      {
        name: 'a buy-to-close at a strike no pair was opened at',
        close: [
          trade({
            posEffect: 'TO CLOSE',
            quantity: 1,
            strike: 6600,
            execTime: closeAt,
          }),
          trade({
            posEffect: 'TO CLOSE',
            quantity: -1,
            strike: 6400,
            execTime: closeAt,
          }),
        ],
      },
      {
        name: 'a buy-to-close of the other option type',
        close: [
          trade({
            posEffect: 'TO CLOSE',
            quantity: 1,
            strike: 6500,
            putCall: 'CALL',
            execTime: closeAt,
          }),
          trade({
            posEffect: 'TO CLOSE',
            quantity: -1,
            strike: 6400,
            putCall: 'CALL',
            execTime: closeAt,
          }),
        ],
      },
    ])('keeps the pair listed after $name', ({ close }) => {
      const summary = buildFullSummary(
        parsed({ allTrades: [...openPutSpread(), ...close] }),
      );
      expect(summary).toContain('PCS 6500/6400');
    });

    it('drops the pair once, however many times it is closed', () => {
      const closePair = (execTime: string) => [
        trade({
          posEffect: 'TO CLOSE',
          quantity: 1,
          strike: 6500,
          execTime,
        }),
        trade({
          posEffect: 'TO CLOSE',
          quantity: -1,
          strike: 6400,
          execTime,
        }),
      ];
      const summary = buildFullSummary(
        parsed({
          allTrades: [
            ...openPutSpread(),
            ...closePair(closeAt),
            ...closePair('4/07/26 15:00:00'),
          ],
        }),
      );
      expect(summary).toContain('NO OPEN SPX 0DTE POSITIONS');
    });
  });

  it('prints a call credit spread cushion as the short strike minus SPX', () => {
    const summary = buildFullSummary(
      parsed({
        allTrades: [
          trade({ putCall: 'CALL', quantity: -5, strike: 6600, netPrice: 2 }),
          trade({
            putCall: 'CALL',
            quantity: 5,
            strike: 6650,
            price: 1,
            netPrice: 1,
          }),
        ],
      }),
      6580,
    );
    expect(summary).toContain(
      '  CCS 6600/6650 x5 — credit $1000, max loss $24000, 50 wide, 20 pts cushion',
    );
  });

  it('prints a cushion that rounds to zero with no sign', () => {
    // SPX 0.4 pt through the short strike: (-0.4).toFixed(0) is "-0".
    const summary = buildFullSummary(
      parsed({ allTrades: openPutSpread() }),
      6499.6,
    );
    expect(summary).toContain('100 wide, 0 pts cushion');
    expect(summary).not.toMatch(/-0 pts/);
  });

  describe('credit and max loss', () => {
    const tenWide = (netPrice: number) =>
      parsed({
        allTrades: [
          trade({ quantity: -1, strike: 6500, netPrice }),
          trade({ quantity: 1, strike: 6490, price: 1, netPrice: 1 }),
        ],
      });

    it('puts the minus before the $ on a max loss', () => {
      // A credit of 12 on a 10-wide spread: 1,000 - 1,200 = -200.
      const summary = buildFullSummary(tenWide(12));
      expect(summary).toContain(
        '  PCS 6500/6490 x1 — credit $1200, max loss -$200, 10 wide',
      );
    });

    it('prints a max loss that rounds to zero as $0', () => {
      // 1,000 - 1,000.4 = -0.4, and (-0.4).toFixed(0) is "-0".
      const summary = buildFullSummary(tenWide(10.004));
      expect(summary).toContain(
        '  PCS 6500/6490 x1 — credit $1000, max loss $0, 10 wide',
      );
      expect(summary).not.toMatch(/\$-/);
    });

    it('puts the minus before the $ on a negative credit', () => {
      const summary = buildFullSummary(tenWide(-1));
      expect(summary).toContain(
        '  PCS 6500/6490 x1 — credit -$100, max loss $1100, 10 wide',
      );
    });
  });

  it('still pairs two legs whose times cannot be read', () => {
    // Both read as time 0 and share a bucket: the documented "earliest
    // bucket" behaviour for an unparseable row.
    const summary = buildFullSummary(
      parsed({
        allTrades: [
          trade({ quantity: -1, strike: 6500, execTime: 'unknown' }),
          trade({ quantity: 1, strike: 6400, execTime: 'unknown' }),
        ],
      }),
    );
    expect(summary).toContain('PCS 6500/6400');
  });

  it.each([
    {
      name: '12 AM',
      sellAt: '4/07/26 12:59:59 AM',
      buyAt: '4/07/26 1:00:00 AM',
    },
    {
      name: '12 PM',
      sellAt: '4/07/26 12:59:59 PM',
      buyAt: '4/07/26 1:00:00 PM',
    },
  ])(
    'buckets the two legs of a vertical filled a second apart across $name',
    ({ sellAt, buyAt }) => {
      const summary = buildFullSummary(
        parsed({
          allTrades: [
            trade({ quantity: -1, strike: 6500, execTime: sellAt }),
            trade({ quantity: 1, strike: 6400, execTime: buyAt }),
          ],
        }),
      );
      expect(summary).toContain('PCS 6500/6400');
    },
  );
});

// ── buildFullSummary — flat legs from the options section ───────────

describe('buildFullSummary — flat legs from the options section', () => {
  const optionsHeader =
    'Symbol,Option Code,Exp,Strike,Type,Qty,Trade Price,Mark';

  it('prints a CALL spread with its cushion above SPX', () => {
    const csv = `${optionsHeader}
SPX,.SPXW260407C6600,7 APR 26,6600,CALL,-5,2.00,1.00
SPX,.SPXW260407C6650,7 APR 26,6650,CALL,+5,0.50,0.20
`;
    const summary = buildFullSummary(parseFullCSV(csv), 6580);
    expect(summary).toContain('CALL CREDIT SPREADS:');
    expect(summary).toContain(
      '  Short 6600C / Long 6650C | 5 contracts | Credit: $1.50 | Width: 50 pts | Cushion: 20 pts above SPX',
    );
  });

  it('prints a naked short as unpaired (the primary path would not)', () => {
    const csv = `${optionsHeader}
SPX,.SPXW260407P6480,7 APR 26,6480,PUT,-5,1.50,0.80
`;
    const summary = buildFullSummary(parseFullCSV(csv), 6600);
    expect(summary).toContain('  Short 6480P (unpaired) | 5 contracts');
  });

  it('prints the max risk with thousands separators', () => {
    const csv = `${optionsHeader}
SPX,.SPXW260407P6480,7 APR 26,6480,PUT,-10,1.50,0.80
SPX,.SPXW260407P6430,7 APR 26,6430,PUT,+10,0.50,0.20
SPX,.SPXW260407C6600,7 APR 26,6600,CALL,-5,2.00,1.00
SPX,.SPXW260407C6650,7 APR 26,6650,CALL,+5,0.50,0.20
`;
    const summary = buildFullSummary(parseFullCSV(csv));
    // Puts: (50 - 1.00) * 100 * 10 = 49,000. Calls: (50 - 1.50) * 100 * 5.
    expect(summary).toContain(
      '  Call side max risk: $24,250 | Put side max risk: $49,000',
    );
    expect(summary).toContain('  Worst-case max risk: $49,000 (only one side');
  });

  // The one-sided path reads the same figure through its own template.
  it('prints a one-sided max risk with its side', () => {
    const csv = `${optionsHeader}
SPX,.SPXW260407P6480,7 APR 26,6480,PUT,-10,1.50,0.80
SPX,.SPXW260407P6430,7 APR 26,6430,PUT,+10,0.50,0.20
`;
    expect(buildFullSummary(parseFullCSV(csv))).toContain(
      '  Put side max risk: $49,000',
    );
  });

  describe('credit', () => {
    const creditRow = (longPrice: string) => `${optionsHeader}
SPX,.SPXW260407P6480,7 APR 26,6480,PUT,-5,1.50,0.80
SPX,.SPXW260407P6430,7 APR 26,6430,PUT,+5,${longPrice},0.20
`;

    it('prints a credit that rounds to zero as $0.00', () => {
      // 1.50 - 1.504 = -0.004, and (-0.004).toFixed(2) is "-0.00".
      const summary = buildFullSummary(parseFullCSV(creditRow('1.504')), 6600);
      expect(summary).toContain('| Credit: $0.00 |');
      expect(summary).not.toContain('$-');
    });

    it('puts the minus before the $ on a negative credit', () => {
      const summary = buildFullSummary(parseFullCSV(creditRow('1.60')), 6600);
      expect(summary).toContain('| Credit: -$0.10 |');
    });
  });

  // The side word follows the printed cushion: 0 is on neither side of SPX.
  describe('cushion side word', () => {
    const spread = (putCall: 'CALL' | 'PUT') =>
      putCall === 'CALL'
        ? `${optionsHeader}
SPX,.SPXW260407C6600,7 APR 26,6600,CALL,-5,2.00,1.00
SPX,.SPXW260407C6650,7 APR 26,6650,CALL,+5,0.50,0.20
`
        : `${optionsHeader}
SPX,.SPXW260407P6480,7 APR 26,6480,PUT,-5,1.50,0.80
SPX,.SPXW260407P6430,7 APR 26,6430,PUT,+5,0.50,0.20
`;

    it.each([
      {
        name: 'a call 20 points out',
        putCall: 'CALL',
        spx: 6580,
        tail: '| Cushion: 20 pts above SPX',
      },
      {
        name: 'a put 120 points out',
        putCall: 'PUT',
        spx: 6600,
        tail: '| Cushion: 120 pts below SPX',
      },
      {
        name: 'a call 20 points through the short strike',
        putCall: 'CALL',
        spx: 6620,
        tail: '| Cushion: -20 pts above SPX',
      },
      {
        name: 'a put 20 points through the short strike',
        putCall: 'PUT',
        spx: 6460,
        tail: '| Cushion: -20 pts below SPX',
      },
    ] as const)('keeps the side word on $name', ({ putCall, spx, tail }) => {
      const summary = buildFullSummary(parseFullCSV(spread(putCall)), spx);
      expect(summary.split('\n').some((l) => l.endsWith(tail))).toBe(true);
    });

    it.each([
      {
        name: 'a call 0.2 inside the short strike',
        putCall: 'CALL',
        spx: 6599.8,
      },
      {
        name: 'a call 0.2 through the short strike',
        putCall: 'CALL',
        spx: 6600.2,
      },
      {
        name: 'a put 0.2 outside the short strike',
        putCall: 'PUT',
        spx: 6480.2,
      },
      {
        name: 'a put 0.2 through the short strike',
        putCall: 'PUT',
        spx: 6479.8,
      },
      { name: 'a put exactly at the short strike', putCall: 'PUT', spx: 6480 },
    ] as const)('drops the side word on $name', ({ putCall, spx }) => {
      const summary = buildFullSummary(parseFullCSV(spread(putCall)), spx);
      expect(
        summary.split('\n').some((l) => l.endsWith('| Cushion: 0 pts')),
      ).toBe(true);
      expect(summary).not.toMatch(/above SPX|below SPX/);
    });

    it('prints no cushion when SPX is unknown', () => {
      const summary = buildFullSummary(parseFullCSV(spread('PUT')));
      expect(summary).not.toContain('Cushion');
    });
  });
});

// ── pairShortsWithLongs (extracted helper) ──────────────────

describe('pairShortsWithLongs', () => {
  // Build a minimal PositionLeg fixture — only the fields the matcher
  // actually reads (quantity sign for short/long classification, strike
  // for the distance gate). All other PositionLeg fields are filler so
  // the test focuses on the matching algorithm.
  function leg(
    quantity: number,
    strike: number,
    putCall: 'PUT' | 'CALL' = 'CALL',
  ): PositionLeg {
    return {
      putCall,
      symbol: `SPX_${strike}${putCall[0]}`,
      strike,
      expiration: '2026-04-07',
      quantity,
      averagePrice: 1.0,
      marketValue: 0,
      delta: undefined,
      theta: undefined,
      gamma: undefined,
    };
  }

  it('returns no entries when there are no shorts', () => {
    const out = pairShortsWithLongs([leg(+1, 6500), leg(+2, 6400)]);
    expect(out.results).toEqual([]);
    expect(out.hasShorts).toBe(false);
  });

  it('returns unmatched entries when there are no longs', () => {
    const shorts = [leg(-1, 6500), leg(-1, 6510)];
    const out = pairShortsWithLongs(shorts);
    expect(out.hasShorts).toBe(true);
    expect(out.results).toHaveLength(2);
    expect(out.results[0]?.long).toBeNull();
    expect(out.results[1]?.long).toBeNull();
  });

  it('pairs each short with its nearest unused long (perfect pairing)', () => {
    // Two PCS at different strikes — each short pairs with its own long
    // 50pt away.
    const legs = [
      leg(-1, 6500, 'PUT'),
      leg(+1, 6450, 'PUT'),
      leg(-1, 6300, 'PUT'),
      leg(+1, 6250, 'PUT'),
    ];
    const out = pairShortsWithLongs(legs);
    expect(out.hasShorts).toBe(true);
    expect(out.results).toHaveLength(2);
    // Sorted ascending by short strike: 6300 first, then 6500.
    const r0 = out.results[0];
    if (!r0?.long) throw new Error('expected r0 paired');
    expect(r0.short.strike).toBe(6300);
    expect(r0.long.strike).toBe(6250);
    expect(r0.width).toBe(50);
    const r1 = out.results[1];
    if (!r1?.long) throw new Error('expected r1 paired');
    expect(r1.short.strike).toBe(6500);
    expect(r1.long.strike).toBe(6450);
  });

  it('leaves a short unpaired when no long is within the width cap', () => {
    // Width cap default = 200. 6500 short / 6000 long is 500 wide → reject.
    const legs = [leg(-1, 6500, 'PUT'), leg(+1, 6000, 'PUT')];
    const out = pairShortsWithLongs(legs);
    expect(out.hasShorts).toBe(true);
    expect(out.results).toHaveLength(1);
    expect(out.results[0]?.long).toBeNull();
  });

  it('honors a custom maxWidth override', () => {
    // Same fixture as above, but pass maxWidth: 1000 to widen the cap so
    // the 500-pt gap pairs cleanly.
    const legs = [leg(-1, 6500, 'PUT'), leg(+1, 6000, 'PUT')];
    const out = pairShortsWithLongs(legs, { maxWidth: 1000 });
    expect(out.results[0]?.long?.strike).toBe(6000);
    expect(out.results[0]?.width).toBe(500);
  });

  it('greedy: first short by strike-asc grabs the only in-range long, second short stays unpaired', () => {
    // Two shorts at 6500 and 6510, one long at 6450.
    // Sort: short 6500 first → grabs long 6450 (50pt).
    // Short 6510 has no remaining long → unpaired.
    const legs = [
      leg(-1, 6500, 'PUT'),
      leg(-1, 6510, 'PUT'),
      leg(+1, 6450, 'PUT'),
    ];
    const out = pairShortsWithLongs(legs);
    expect(out.results).toHaveLength(2);
    const first = out.results[0];
    if (!first?.long) throw new Error('expected first paired');
    expect(first.short.strike).toBe(6500);
    expect(first.long.strike).toBe(6450);
    expect(out.results[1]?.long).toBeNull();
    expect(out.results[1]?.short.strike).toBe(6510);
  });

  it('symmetric: 1 short + 1 long at identical strike pair to a zero-width spread', () => {
    // Spread-builder fills can land both legs at the same strike when a
    // hedge is rolled to the same level. The matcher must still pair
    // them (0 distance is the closest possible) — the result is a
    // degenerate zero-width "spread", which downstream consumers
    // (computeSideMaxRisk) safely treat as zero risk via `Math.max(0, …)`.
    const legs = [leg(-1, 6500, 'PUT'), leg(+1, 6500, 'PUT')];
    const out = pairShortsWithLongs(legs);
    expect(out.hasShorts).toBe(true);
    expect(out.results).toHaveLength(1);
    const r = out.results[0];
    if (!r?.long) throw new Error('expected paired');
    expect(r.short.strike).toBe(6500);
    expect(r.long.strike).toBe(6500);
    expect(r.width).toBe(0);
  });
});

// ── usd ──────────────────────────────────────────────────────

describe('usd', () => {
  it.each([
    // Default: thousands separators, up to 3 places, no trailing zeros.
    { name: 'a positive whole figure', value: 1050, expected: '$1,050' },
    { name: 'a negative figure', value: -1050, expected: '-$1,050' },
    {
      name: 'a negative figure with a fraction',
      value: -1250.5,
      expected: '-$1,250.5',
    },
    { name: 'a large figure', value: 1234567.891, expected: '$1,234,567.891' },
    { name: 'a float sum', value: 70.30000000000001, expected: '$70.3' },
    // Rounds to zero: no sign, from either side.
    { name: 'zero', value: 0, expected: '$0' },
    { name: 'negative zero', value: -0, expected: '$0' },
    { name: 'a negative that rounds to zero', value: -0.0004, expected: '$0' },
    { name: 'a positive that rounds to zero', value: 0.0004, expected: '$0' },
    // The first figure past the rounding edge keeps its sign.
    {
      name: 'a negative at the rounding edge',
      value: -0.0005,
      expected: '-$0.001',
    },
    // Fixed places, no separators (a price, a credit).
    {
      name: 'a price in cents',
      value: 1.5,
      options: { decimals: 2, grouped: false },
      expected: '$1.50',
    },
    {
      name: 'a large price, ungrouped',
      value: 12345.678,
      options: { decimals: 2, grouped: false },
      expected: '$12345.68',
    },
    {
      name: 'a negative price',
      value: -0.1,
      options: { decimals: 2, grouped: false },
      expected: '-$0.10',
    },
    {
      name: 'a negative price that rounds to zero',
      value: -0.004,
      options: { decimals: 2, grouped: false },
      expected: '$0.00',
    },
    {
      name: 'a positive price that rounds to zero',
      value: 0.004,
      options: { decimals: 2, grouped: false },
      expected: '$0.00',
    },
    {
      name: 'a negative price at the rounding edge',
      value: -0.005,
      options: { decimals: 2, grouped: false },
      expected: '-$0.01',
    },
    // Whole dollars, ungrouped (credit, max loss) and grouped (butterfly).
    {
      name: 'a whole-dollar figure, ungrouped',
      value: 24000,
      options: { decimals: 0, grouped: false },
      expected: '$24000',
    },
    {
      name: 'a negative whole-dollar figure, ungrouped',
      value: -200,
      options: { decimals: 0, grouped: false },
      expected: '-$200',
    },
    {
      name: 'a negative that rounds to zero, whole dollars',
      value: -0.4,
      options: { decimals: 0, grouped: false },
      expected: '$0',
    },
    {
      name: 'a negative at the whole-dollar rounding edge',
      value: -0.5,
      options: { decimals: 0, grouped: false },
      expected: '-$1',
    },
    {
      name: 'a whole-dollar figure, grouped',
      value: 1849.6,
      options: { decimals: 0 },
      expected: '$1,850',
    },
    {
      name: 'a grouped figure padded to its places',
      value: 1234567,
      options: { decimals: 2 },
      expected: '$1,234,567.00',
    },
  ])('prints $name', ({ value, options, expected }) => {
    expect(usd(value, options)).toBe(expected);
  });
});
