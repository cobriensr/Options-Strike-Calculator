// @vitest-environment node

/**
 * The pure helpers of the tastytrade market-data probe
 * (scripts/_probe-tastytrade.ts), one table per helper. Every symbol, price and
 * secret here is made up. Spec:
 * docs/superpowers/specs/2026-12-23-tastytrade-probe-design.md.
 */

import { describe, expect, it } from 'vitest';

import {
  atRequestedStart,
  BarTimeBudget,
  buildCandleRequests,
  CANDIDATE_INDEX_SYMBOLS,
  CandleAccumulator,
  changeBudgetWaitMs,
  coverageAt,
  etDateTime,
  fieldListDifferences,
  filledFieldNames,
  findSymbolMatches,
  FirstEventTracker,
  FirstQualifying,
  fromTimeVerdict,
  lagStats,
  maskOptionSymbols,
  medianUpdatesPerMinute,
  mergeFeedConfig,
  mergeIndexKinds,
  nameIndexFlags,
  normalizeCandleSymbol,
  occRoot,
  parseCompactFeedData,
  parseDecimal,
  pickExpiration,
  pickSpot,
  redactSecrets,
  RestStopRules,
  startGapDays,
  subscriptionFrames,
  summarizeDiscovery,
  valueStats,
  type CandleDepth,
  type CandleLike,
  type FeedEvent,
} from './tastytrade-probe.js';

const TRADE_FIELDS = ['eventType', 'eventSymbol', 'price', 'dayVolume', 'size'];
const QUOTE_FIELDS = [
  'eventType',
  'eventSymbol',
  'bidPrice',
  'askPrice',
  'bidSize',
  'askSize',
];
const FIELDS = { Trade: TRADE_FIELDS, Quote: QUOTE_FIELDS };

describe('parseCompactFeedData', () => {
  it('parses a single event into a record keyed by field name', () => {
    const out = parseCompactFeedData(
      ['Trade', ['Trade', 'AAA', 101.5, 2000, 5]],
      FIELDS,
    );
    expect(out.events).toEqual([
      {
        type: 'Trade',
        values: {
          eventType: 'Trade',
          eventSymbol: 'AAA',
          price: 101.5,
          dayVolume: 2000,
          size: 5,
        },
      },
    ]);
    expect(out.anomalies).toEqual([]);
    expect(out.unknownTypes).toEqual({});
  });

  it('splits two events packed into one values array', () => {
    const out = parseCompactFeedData(
      ['Trade', ['Trade', 'AAA', 1.5, 10, 1, 'Trade', 'BBB', 2.5, 20, 2]],
      FIELDS,
    );
    expect(out.events.map((e) => e.values.eventSymbol)).toEqual(['AAA', 'BBB']);
    expect(out.events.map((e) => e.values.price)).toEqual([1.5, 2.5]);
    expect(out.anomalies).toEqual([]);
  });

  it('reads two event types out of one data array, in order', () => {
    const out = parseCompactFeedData(
      [
        'Trade',
        ['Trade', 'AAA', 1.5, 10, 1],
        'Quote',
        ['Quote', 'AAA', 1.4, 1.6, 3, 4],
      ],
      FIELDS,
    );
    expect(out.events.map((e) => e.type)).toEqual(['Trade', 'Quote']);
    expect(out.events[1]?.values.askPrice).toBe(1.6);
  });

  it('turns NaN strings, a JS NaN, null and a missing value into null', () => {
    const out = parseCompactFeedData(
      ['Trade', ['Trade', 'AAA', 'NaN', Number.NaN, null]],
      FIELDS,
    );
    expect(out.events[0]?.values).toEqual({
      eventType: 'Trade',
      eventSymbol: 'AAA',
      price: null,
      dayVolume: null,
      size: null,
    });
    const sparse = parseCompactFeedData(
      ['Trade', ['Trade', 'AAA', 1, undefined, 3]],
      FIELDS,
    );
    expect(sparse.events[0]?.values.dayVolume).toBeNull();
  });

  it('turns "Infinity" and "-Infinity" (and a JS Infinity) into null', () => {
    const out = parseCompactFeedData(
      ['Quote', ['Quote', 'AAA', 'Infinity', '-Infinity', Infinity, 4]],
      FIELDS,
    );
    expect(out.events[0]?.values).toMatchObject({
      bidPrice: null,
      askPrice: null,
      bidSize: null,
      askSize: 4,
    });
  });

  it('returns the whole events of a ragged array, plus one anomaly', () => {
    const out = parseCompactFeedData(
      ['Trade', ['Trade', 'AAA', 1.5, 10, 1, 'Trade', 'BBB']],
      FIELDS,
    );
    expect(out.events).toHaveLength(1);
    expect(out.events[0]?.values.eventSymbol).toBe('AAA');
    expect(out.anomalies).toHaveLength(1);
    expect(out.anomalies[0]?.kind).toBe('ragged-values');
    expect(out.anomalies[0]?.eventType).toBe('Trade');
  });

  it('counts an unknown event type and does not parse it', () => {
    const out = parseCompactFeedData(
      [
        'Mystery',
        [1, 2, 3],
        'Mystery',
        [4, 5],
        'Trade',
        ['Trade', 'A', 1, 2, 3],
      ],
      FIELDS,
    );
    expect(out.unknownTypes).toEqual({ Mystery: 2 });
    expect(out.events).toHaveLength(1);
  });

  it('returns nothing for an empty data array', () => {
    expect(parseCompactFeedData([], FIELDS)).toEqual({
      events: [],
      anomalies: [],
      unknownTypes: {},
    });
  });

  it('parses by a configured field order that differs from the requested one', () => {
    const configured = {
      Trade: ['eventSymbol', 'eventType', 'size', 'price', 'dayVolume'],
    };
    const out = parseCompactFeedData(
      ['Trade', ['AAA', 'Trade', 5, 101.5, 2000]],
      configured,
    );
    expect(out.anomalies).toEqual([]);
    expect(out.events[0]?.values).toEqual({
      eventSymbol: 'AAA',
      eventType: 'Trade',
      size: 5,
      price: 101.5,
      dayVolume: 2000,
    });
  });

  it('flags an eventType value that differs from its label, without leaking the value', () => {
    // The requested order puts eventType first, but the server sent the symbol
    // first: the "eventType" slot holds a price-like number.
    const out = parseCompactFeedData(
      ['Trade', [4567.25, 'AAA', 1, 2, 3]],
      FIELDS,
    );
    expect(out.events).toEqual([]);
    expect(out.anomalies).toHaveLength(1);
    expect(out.anomalies[0]?.kind).toBe('event-type-mismatch');
    expect(JSON.stringify(out.anomalies)).not.toContain('4567');
  });

  it('never throws on malformed feed data', () => {
    for (const bad of [
      'oops',
      null,
      42,
      ['Trade'],
      [5, [1, 2]],
      ['Trade', 'not an array'],
      [{}],
    ]) {
      const out = parseCompactFeedData(bad, FIELDS);
      expect(out.events).toEqual([]);
      expect(out.anomalies.length).toBeGreaterThan(0);
      expect(out.anomalies.every((a) => a.kind === 'malformed-data')).toBe(
        true,
      );
    }
  });
});

describe('mergeFeedConfig', () => {
  it('merges two configs that name different types', () => {
    const first = mergeFeedConfig(
      {},
      {
        type: 'FEED_CONFIG',
        eventFields: { Quote: ['eventSymbol', 'bidPrice'] },
      },
    );
    const second = mergeFeedConfig(first, {
      type: 'FEED_CONFIG',
      eventFields: { Trade: ['eventType', 'price'] },
    });
    expect(second).toEqual({
      Quote: ['eventSymbol', 'bidPrice'],
      Trade: ['eventType', 'price'],
    });
  });

  it('lets a later config for the same type replace the earlier one', () => {
    const first = { Quote: ['eventType', 'bidPrice'] };
    const next = mergeFeedConfig(first, {
      type: 'FEED_CONFIG',
      eventFields: { Quote: ['bidPrice', 'eventType'] },
    });
    expect(next).toEqual({ Quote: ['bidPrice', 'eventType'] });
    expect(first).toEqual({ Quote: ['eventType', 'bidPrice'] });
  });

  it('changes nothing for a config without eventFields', () => {
    const current = { Quote: ['eventType', 'bidPrice'] };
    for (const frame of [
      { type: 'FEED_CONFIG', dataFormat: 'COMPACT', aggregationPeriod: 0.1 },
      { type: 'FEED_CONFIG', eventFields: null },
      { type: 'FEED_CONFIG', eventFields: 'nope' },
      null,
      'nope',
    ]) {
      expect(mergeFeedConfig(current, frame)).toEqual(current);
    }
  });

  it('ignores an entry that is not a list of strings', () => {
    expect(
      mergeFeedConfig(
        {},
        {
          type: 'FEED_CONFIG',
          eventFields: { Quote: 'x', Trade: [1, 2], Greeks: ['eventType'] },
        },
      ),
    ).toEqual({ Greeks: ['eventType'] });
  });
});

describe('fieldListDifferences', () => {
  it('reports every type whose configured list differs from the requested one', () => {
    const diffs = fieldListDifferences(
      { Quote: ['a', 'b'], Trade: ['a', 'b'], Greeks: ['a'] },
      { Quote: ['b', 'a'], Trade: ['a', 'b'], Candle: ['x'] },
    );
    expect(diffs).toEqual([
      { eventType: 'Candle', requested: null, configured: ['x'] },
      { eventType: 'Quote', requested: ['a', 'b'], configured: ['b', 'a'] },
    ]);
  });

  it('is empty when every named type matches', () => {
    expect(fieldListDifferences({ Quote: ['a'] }, {})).toEqual([]);
    expect(fieldListDifferences({ Quote: ['a'] }, { Quote: ['a'] })).toEqual(
      [],
    );
  });
});

describe('occRoot', () => {
  it.each([
    ['a padded SPXW symbol', 'SPXW  261224C06000000', 'SPXW'],
    ['a padded SPX symbol', 'SPX   261224P05900000', 'SPX'],
    ['a six-letter root with no padding', 'ABCDEF261224C00100000', 'ABCDEF'],
    ['a short root with no padding', 'SPXW261224C06000000', 'SPXW'],
  ])('%s', (_label, symbol, root) => {
    expect(occRoot(symbol)).toBe(root);
  });

  it.each([
    ['an empty string', ''],
    ['a bare root', 'SPXW'],
    ['a streamer symbol', '.SPXW261224C6000'],
    ['a bad side letter', 'SPXW  261224X06000000'],
    ['a short strike field', 'SPXW  261224C0600000'],
    ['leading padding', '  SPXW261224C06000000'],
    ['trailing text', 'SPXW  261224C06000000X'],
  ])('returns null for %s', (_label, symbol) => {
    expect(occRoot(symbol)).toBeNull();
  });
});

/** One strike row, shaped like tastytrade's nested chain. */
function strikeRow(root: string, yymmdd: string, strike: string | number) {
  const text = typeof strike === 'number' ? String(strike) : strike;
  const eight = String(Math.round(Number(text) * 1000)).padStart(8, '0');
  return {
    'strike-price': text,
    call: `${root.padEnd(6)}${yymmdd}C${eight}`,
    'call-streamer-symbol': `.${root}${yymmdd}C${text}`,
    put: `${root.padEnd(6)}${yymmdd}P${eight}`,
    'put-streamer-symbol': `.${root}${yymmdd}P${text}`,
  };
}

function expirationRow(
  date: string,
  root: string,
  strikes: Array<string | number>,
) {
  const yymmdd = date.slice(2).replaceAll('-', '');
  return {
    'expiration-date': date,
    'expiration-type': 'Weekly',
    'days-to-expiration': 0,
    'settlement-type': 'PM',
    strikes: strikes.map((s) => strikeRow(root, yymmdd, s)),
  };
}

const chain = (root: string, ...expirations: unknown[]) => ({
  'root-symbol': root,
  expirations,
});

describe('pickExpiration', () => {
  const items = [
    chain(
      'SPX',
      expirationRow('2026-12-23', 'SPXW', [6000, 6005]),
      expirationRow('2026-12-24', 'SPXW', [6000, 6005, 6010]),
      expirationRow('2026-12-28', 'SPXW', [6000]),
    ),
  ];

  it('picks today when it is present and includeToday is set', () => {
    const picked = pickExpiration(items, '2026-12-24', true);
    expect(picked?.expirationDate).toBe('2026-12-24');
    expect(picked?.root).toBe('SPXW');
    expect(picked?.contracts).toHaveLength(6);
    expect(picked?.contracts[0]).toEqual({
      strike: 6000,
      side: 'call',
      occSymbol: 'SPXW  261224C06000000',
      streamerSymbol: '.SPXW261224C6000',
    });
    expect(picked?.contracts[1]?.side).toBe('put');
    expect(picked?.skippedStrikes).toBe(0);
  });

  it('picks the next date when today is present but includeToday is false', () => {
    expect(pickExpiration(items, '2026-12-24', false)?.expirationDate).toBe(
      '2026-12-28',
    );
  });

  it('picks the nearest later date when today is absent', () => {
    expect(pickExpiration(items, '2026-12-25', true)?.expirationDate).toBe(
      '2026-12-28',
    );
  });

  it('prefers SPXW over SPX on the same date, whichever chain lists it', () => {
    const both = [
      chain('SPX', expirationRow('2026-12-24', 'SPX', [6000])),
      chain('SPXW', expirationRow('2026-12-24', 'SPXW', [6000])),
    ];
    expect(pickExpiration(both, '2026-12-24', true)?.root).toBe('SPXW');
    expect(pickExpiration([...both].reverse(), '2026-12-24', true)?.root).toBe(
      'SPXW',
    );
  });

  it('falls back to SPX when only SPX is listed', () => {
    const spxOnly = [chain('SPX', expirationRow('2026-12-24', 'SPX', [6000]))];
    expect(pickExpiration(spxOnly, '2026-12-24', true)?.root).toBe('SPX');
  });

  it('takes the root from the OCC call symbol, not the chain item', () => {
    // An SPX nested chain whose expiration holds SPXW contracts.
    const nested = [
      chain('SPX', expirationRow('2026-12-24', 'SPXW', [6000])),
      chain('SPX', expirationRow('2026-12-24', 'SPX', [6000])),
    ];
    const picked = pickExpiration(nested, '2026-12-24', true);
    expect(picked?.root).toBe('SPXW');
    expect(picked?.contracts.every((c) => c.occSymbol.startsWith('SPXW'))).toBe(
      true,
    );
  });

  it('returns null when nothing qualifies', () => {
    expect(pickExpiration([], '2026-12-24', true)).toBeNull();
    expect(pickExpiration('nope', '2026-12-24', true)).toBeNull();
    // Only past dates.
    expect(pickExpiration(items, '2026-12-29', true)).toBeNull();
    // Only another root.
    const other = [chain('XSP', expirationRow('2026-12-24', 'XSP', [600]))];
    expect(pickExpiration(other, '2026-12-24', true)).toBeNull();
    // Malformed rows.
    expect(
      pickExpiration([null, 3, { expirations: 'x' }], '2026-12-24', true),
    ).toBeNull();
  });

  it('skips malformed strike prices and counts them', () => {
    const messy = [
      chain(
        'SPXW',
        expirationRow('2026-12-24', 'SPXW', ['6000', 'abc', '', '-5', '6010']),
      ),
    ];
    const picked = pickExpiration(messy, '2026-12-24', true);
    expect(picked?.skippedStrikes).toBe(3);
    expect(picked?.contracts.map((c) => c.strike)).toEqual([
      6000, 6000, 6010, 6010,
    ]);
  });

  it('counts a contract whose OCC symbol is malformed and leaves it out', () => {
    const row = expirationRow('2026-12-24', 'SPXW', [6000, 6010]);
    const first = row.strikes[0];
    if (first) first.call = 'garbage';
    const picked = pickExpiration([chain('SPXW', row)], '2026-12-24', true);
    expect(picked?.malformedContracts).toBe(1);
    expect(picked?.contracts).toHaveLength(3);
  });
});

describe('subscriptionFrames', () => {
  const entries = Array.from({ length: 120 }, (_, i) => ({
    type: 'Greeks',
    symbol: `.SPXW261224C${6000 + i}`,
  }));
  const size = (frame: unknown) =>
    new TextEncoder().encode(JSON.stringify(frame)).length;

  it('splits many entries into frames of at most maxBytes, with reset on the first only', () => {
    const out = subscriptionFrames(3, entries, 1024, true);
    expect(out.frames.length).toBeGreaterThan(2);
    for (const frame of out.frames) {
      expect(size(frame)).toBeLessThanOrEqual(1024);
      expect(frame.type).toBe('FEED_SUBSCRIPTION');
      expect(frame.channel).toBe(3);
    }
    expect(out.frames[0]?.reset).toBe(true);
    for (const frame of out.frames.slice(1)) {
      expect('reset' in frame).toBe(false);
    }
    expect(out.frames.flatMap((f) => f.add)).toEqual(entries);
    expect(out.oversized).toBe(0);
  });

  it('puts no reset on any frame when withReset is false', () => {
    const out = subscriptionFrames(5, entries, 1024, false);
    expect(out.frames.length).toBeGreaterThan(2);
    expect(out.frames.every((f) => !('reset' in f))).toBe(true);
  });

  it('keeps every frame under maxBytes at the production size too', () => {
    const many = Array.from({ length: 2400 }, (_, i) => ({
      type: i % 2 === 0 ? 'Greeks' : 'Quote',
      symbol: `.SPXW261224C${5000 + i}`,
    }));
    const out = subscriptionFrames(3, many, 8192, true);
    expect(out.frames.every((f) => size(f) <= 8192)).toBe(true);
    expect(out.frames.filter((f) => 'reset' in f)).toHaveLength(1);
    expect(out.frames.flatMap((f) => f.add)).toHaveLength(2400);
  });

  it.each([
    ['a small frame size', 1024, 120],
    ['the production frame size', 8192, 2400],
  ])(
    'packs every frame full at %s: adding the next entry to any but the last would exceed maxBytes',
    (_label, maxBytes, count) => {
      const many = Array.from({ length: count }, (_, i) => ({
        type: i % 2 === 0 ? 'Greeks' : 'Quote',
        symbol: `.SPXW261224C${5000 + i}`,
      }));
      const out = subscriptionFrames(3, many, maxBytes, true);
      expect(out.frames.length).toBeGreaterThan(1);
      out.frames.slice(0, -1).forEach((frame, i) => {
        const next = out.frames[i + 1]?.add[0];
        expect(next).toBeDefined();
        const grown = { ...frame, add: [...frame.add, next] };
        expect(size(grown)).toBeGreaterThan(maxBytes);
      });
    },
  );

  it('gives empty entries with withReset exactly one clear frame', () => {
    expect(subscriptionFrames(3, [], 8192, true)).toEqual({
      frames: [{ type: 'FEED_SUBSCRIPTION', channel: 3, reset: true, add: [] }],
      oversized: 0,
    });
  });

  it('gives empty entries without withReset no frames', () => {
    expect(subscriptionFrames(3, [], 8192, false)).toEqual({
      frames: [],
      oversized: 0,
    });
  });

  it('gives an oversized single entry its own frame and notes it', () => {
    const huge = { type: 'Quote', symbol: 'X'.repeat(500) };
    const small = { type: 'Quote', symbol: 'AAA' };
    const out = subscriptionFrames(3, [small, huge, small], 200, true);
    expect(out.oversized).toBe(1);
    expect(out.frames.map((f) => f.add.length)).toEqual([1, 1, 1]);
    expect(out.frames[1]?.add[0]).toEqual(huge);
    expect(out.frames[0]?.reset).toBe(true);
    expect('reset' in (out.frames[1] ?? {})).toBe(false);
  });

  it('carries fromTime through on candle entries', () => {
    const out = subscriptionFrames(
      5,
      [{ type: 'Candle', symbol: 'AAA{=d}', fromTime: 1_700_000_000 }],
      8192,
      true,
    );
    expect(out.frames[0]?.add[0]).toEqual({
      type: 'Candle',
      symbol: 'AAA{=d}',
      fromTime: 1_700_000_000,
    });
  });
});

describe('changeBudgetWaitMs', () => {
  const NOW = 1_000_000;

  it('waits 0 while the last 60 s stay under the limit', () => {
    expect(changeBudgetWaitMs([], NOW, 500, 9000)).toBe(0);
    expect(
      changeBudgetWaitMs([{ atMs: NOW - 5_000, count: 8000 }], NOW, 1000, 9000),
    ).toBe(0);
  });

  it('waits until the oldest entry that has to age out is 60 s old', () => {
    const log = [
      { atMs: NOW - 50_000, count: 5000 },
      { atMs: NOW - 20_000, count: 4000 },
    ];
    // 9000 sent; 500 more needs 500 to age out: the 5000 sent 50 s ago.
    expect(changeBudgetWaitMs(log, NOW, 500, 9000)).toBe(10_000);
    // 5000 more needs 5000 out: still only the first entry.
    expect(changeBudgetWaitMs(log, NOW, 5000, 9000)).toBe(10_000);
    // 5001 more needs both entries out: the second ages out at 40 s.
    expect(changeBudgetWaitMs(log, NOW, 5001, 9000)).toBe(40_000);
  });

  it('ignores entries that are 60 s old or older', () => {
    const log = [
      { atMs: NOW - 60_000, count: 9000 },
      { atMs: NOW - 120_000, count: 9000 },
    ];
    expect(changeBudgetWaitMs(log, NOW, 9000, 9000)).toBe(0);
  });

  it('does not depend on the log order', () => {
    const log = [
      { atMs: NOW - 20_000, count: 4000 },
      { atMs: NOW - 50_000, count: 5000 },
    ];
    expect(changeBudgetWaitMs(log, NOW, 500, 9000)).toBe(10_000);
  });

  it('waits for the whole window when one frame alone exceeds the limit', () => {
    const log = [{ atMs: NOW - 10_000, count: 100 }];
    expect(changeBudgetWaitMs(log, NOW, 9500, 9000)).toBe(50_000);
  });
});

const greeks = (
  volatility: number | null,
  delta: number | null,
): FeedEvent => ({
  type: 'Greeks',
  values: { eventType: 'Greeks', eventSymbol: 'C1', volatility, delta },
});

describe('FirstQualifying', () => {
  it('records the first qualifying event, not a NaN-volatility one before it', () => {
    const tracker = new FirstQualifying();
    expect(tracker.note('greeks', 'C1', 1000, greeks(null, 0.5))).toBe(false);
    expect(tracker.note('greeks', 'C1', 2000, greeks(0.2, 0.5))).toBe(true);
    expect(tracker.firstMs('greeks').get('C1')).toBe(2000);
  });

  it('does not overwrite the first record with a later qualifying event', () => {
    const tracker = new FirstQualifying();
    tracker.note('greeks', 'C1', 2000, greeks(0.2, 0.5));
    expect(tracker.note('greeks', 'C1', 3000, greeks(0.3, 0.4))).toBe(false);
    expect(tracker.firstMs('greeks').get('C1')).toBe(2000);
  });

  it('keeps one record per metric and per symbol', () => {
    const tracker = new FirstQualifying();
    tracker.note('greeks', 'C1', 100, greeks(0.2, 0.5));
    tracker.note('greeks', 'C2', 200, greeks(0.2, 0.5));
    expect(tracker.firstMs('greeks').size).toBe(2);
    expect(tracker.firstMs('quote').size).toBe(0);
  });

  it.each([
    [
      'summary with a numeric openInterest',
      'summary',
      { type: 'Summary', values: { openInterest: 12 } },
      true,
    ],
    [
      'summary with a null openInterest',
      'summary',
      { type: 'Summary', values: { openInterest: null } },
      false,
    ],
    [
      'quote with a numeric bid and ask',
      'quote',
      { type: 'Quote', values: { bidPrice: 1, askPrice: 2 } },
      true,
    ],
    [
      'quote with a null ask',
      'quote',
      { type: 'Quote', values: { bidPrice: 1, askPrice: null } },
      false,
    ],
    [
      'trade with a numeric price',
      'trade',
      { type: 'Trade', values: { price: 3 } },
      true,
    ],
    [
      'trade with a null price',
      'trade',
      { type: 'Trade', values: { price: null } },
      false,
    ],
    [
      'a Quote event offered to the greeks metric',
      'greeks',
      { type: 'Quote', values: { volatility: 0.2, delta: 0.5 } },
      false,
    ],
    [
      'greeks with a null delta',
      'greeks',
      { type: 'Greeks', values: { volatility: 0.2, delta: null } },
      false,
    ],
  ] as const)('%s', (_label, metric, event, expected) => {
    const tracker = new FirstQualifying();
    expect(tracker.note(metric, 'S', 1, event)).toBe(expected);
  });
});

describe('coverageAt', () => {
  const contracts = [
    { strike: 100, streamerSymbol: 'A' },
    { strike: 110, streamerSymbol: 'B' },
    { strike: 200, streamerSymbol: 'C' },
  ];
  const subscribedAtMs = new Map([
    ['A', 0],
    ['B', 0],
    ['C', 0],
  ]);

  it('reads 0 before any arrival and the full share after all arrivals', () => {
    const early = coverageAt({
      firstMs: new Map(),
      subscribedAtMs,
      contracts,
      checkpointsS: [5, 10],
      spot: null,
      maxDistance: null,
    });
    expect(early).toMatchObject({
      status: 'ok',
      contracts: 3,
      byCheckpoint: [
        { checkpointS: 5, covered: 0, share: 0 },
        { checkpointS: 10, covered: 0, share: 0 },
      ],
    });
    const late = coverageAt({
      firstMs: new Map([
        ['A', 3000],
        ['B', 8000],
        ['C', 20_000],
      ]),
      subscribedAtMs,
      contracts,
      checkpointsS: [5, 10, 30],
      spot: null,
      maxDistance: null,
    });
    expect(late).toMatchObject({
      byCheckpoint: [
        { checkpointS: 5, covered: 1 },
        { checkpointS: 10, covered: 2 },
        { checkpointS: 30, covered: 3, share: 1 },
      ],
    });
  });

  it("measures from each contract's own subscribe time", () => {
    const out = coverageAt({
      firstMs: new Map([
        ['A', 3000],
        ['B', 52_000],
      ]),
      subscribedAtMs: new Map([
        ['A', 0],
        ['B', 50_000],
        ['C', 50_000],
      ]),
      contracts,
      checkpointsS: [5],
      spot: null,
      maxDistance: null,
    });
    // B arrived 52 s into the run but only 2 s after its own frame.
    expect(out).toMatchObject({
      byCheckpoint: [{ checkpointS: 5, covered: 2 }],
    });
  });

  it('keeps only contracts within maxDistance of spot', () => {
    const out = coverageAt({
      firstMs: new Map([
        ['A', 1000],
        ['C', 1000],
      ]),
      subscribedAtMs,
      contracts,
      checkpointsS: [5],
      spot: 105,
      maxDistance: 10,
    });
    expect(out).toMatchObject({
      contracts: 2,
      byCheckpoint: [{ checkpointS: 5, covered: 1, share: 0.5 }],
    });
  });

  it('returns no-spot for a distance filter with no spot', () => {
    expect(
      coverageAt({
        firstMs: new Map(),
        subscribedAtMs,
        contracts,
        checkpointsS: [5],
        spot: null,
        maxDistance: 50,
      }),
    ).toEqual({ status: 'no-spot' });
  });

  it('leaves unsubscribed contracts out of the share and counts them', () => {
    const out = coverageAt({
      firstMs: new Map([['A', 1000]]),
      subscribedAtMs: new Map([['A', 0]]),
      contracts,
      checkpointsS: [5],
      spot: null,
      maxDistance: null,
    });
    expect(out).toMatchObject({
      contracts: 1,
      notSubscribed: 2,
      byCheckpoint: [{ checkpointS: 5, covered: 1, share: 1 }],
    });
  });

  it('gives a null share when no contract is in range', () => {
    const out = coverageAt({
      firstMs: new Map(),
      subscribedAtMs,
      contracts,
      checkpointsS: [5],
      spot: 5000,
      maxDistance: 50,
    });
    expect(out).toMatchObject({
      contracts: 0,
      byCheckpoint: [{ checkpointS: 5, covered: 0, share: null }],
    });
  });
});

describe('pickSpot', () => {
  const dx = (
    name: string,
    tradePrice: number | null,
    bid: number | null,
    ask: number | null,
  ) => ({ name, tradePrice, bid, ask });

  it('uses a DXLink trade price first', () => {
    expect(
      pickSpot({
        dxlink: [dx('SPX', 6000, 5990, 6010)],
        rest: { last: 5000, mark: 5001 },
        callDeltas: [{ strike: 5500, delta: 0.5 }],
      }),
    ).toEqual({ spot: 6000, source: 'dxlink-trade', name: 'SPX' });
  });

  it('uses a DXLink quote mid when there is no trade price', () => {
    expect(pickSpot({ dxlink: [dx('$SPX', null, 5990, 6010)] })).toEqual({
      spot: 6000,
      source: 'dxlink-quote-mid',
      name: '$SPX',
    });
  });

  it('takes the first DXLink name that has a usable value', () => {
    expect(
      pickSpot({
        dxlink: [dx('SPX', null, null, null), dx('$SPX', 6001, null, null)],
      }),
    ).toMatchObject({ spot: 6001, name: '$SPX' });
  });

  it('treats a zero price and a half quote as unusable', () => {
    expect(
      pickSpot({
        dxlink: [dx('SPX', 0, 0, 6010), dx('$SPX', null, 5990, null)],
        rest: { last: 5000, mark: 5001 },
      }),
    ).toEqual({ spot: 5000, source: 'rest-last' });
  });

  it('falls back to the REST last, then the REST mark', () => {
    expect(pickSpot({ rest: { last: 5000, mark: 5001 } })).toEqual({
      spot: 5000,
      source: 'rest-last',
    });
    expect(pickSpot({ rest: { last: null, mark: 5001 } })).toEqual({
      spot: 5001,
      source: 'rest-mark',
    });
  });

  it('falls back to the strike whose call delta is closest to 0.5', () => {
    expect(
      pickSpot({
        dxlink: [],
        rest: { last: null, mark: null },
        callDeltas: [
          { strike: 5900, delta: 0.8 },
          { strike: 6000, delta: 0.52 },
          { strike: 6100, delta: 0.3 },
          { strike: 6200, delta: Number.NaN },
        ],
      }),
    ).toEqual({ spot: 6000, source: 'call-delta-nearest-half' });
  });

  it('returns null when no source is usable', () => {
    expect(pickSpot({})).toBeNull();
    expect(
      pickSpot({
        dxlink: [dx('SPX', null, null, null)],
        rest: { last: null, mark: null },
        callDeltas: [{ strike: 6000, delta: Number.NaN }],
      }),
    ).toBeNull();
  });
});

describe('medianUpdatesPerMinute', () => {
  it.each([
    ['an odd count', [2, 4, 6], 60, 4],
    ['an even count', [2, 4], 30, 6],
    ['a zero among them', [0, 0, 3], 60, 0],
  ])('%s', (_label, counts, windowS, expected) => {
    expect(medianUpdatesPerMinute(counts, windowS)).toBe(expected);
  });

  it('returns null for empty input or a bad window', () => {
    expect(medianUpdatesPerMinute([], 60)).toBeNull();
    expect(medianUpdatesPerMinute([1, 2], 0)).toBeNull();
    expect(medianUpdatesPerMinute([1, 2], Number.NaN)).toBeNull();
  });
});

describe('lagStats', () => {
  const lag = (receivedMs: number, eventTimeMs: number) => ({
    receivedMs,
    eventTimeMs,
  });

  it.each([
    ['an odd count', [lag(1000, 400), lag(2000, 1500), lag(3000, 2000)], 600],
    ['an even count', [lag(1000, 400), lag(2000, 1500)], 550],
  ])('takes the median of %s', (_label, samples, expected) => {
    expect(lagStats(samples).medianMs).toBe(expected);
  });

  it('keeps a negative lag (clock skew)', () => {
    expect(lagStats([lag(1000, 1500)]).medianMs).toBe(-500);
  });

  it('drops a zero event time and non-finite lags', () => {
    expect(
      lagStats([
        lag(1000, 0),
        lag(1000, Number.NaN),
        lag(Number.POSITIVE_INFINITY, 5),
        lag(2000, 1500),
      ]),
    ).toEqual({ samples: 1, medianMs: 500 });
  });

  it('counts only the samples that reach the median', () => {
    // Event time 0 (unknown) and a non-finite lag are dropped from both.
    expect(
      lagStats([
        lag(1000, 0),
        lag(1000, Number.NaN),
        lag(2000, 1500),
        lag(3000, 1000),
      ]),
    ).toEqual({ samples: 2, medianMs: 1250 });
  });

  it('keeps a negative lag in the count', () => {
    expect(lagStats([lag(1000, 1500), lag(2000, 1500)])).toEqual({
      samples: 2,
      medianMs: 0,
    });
  });

  it('gives zero samples and a null median for nothing usable', () => {
    expect(lagStats([])).toEqual({ samples: 0, medianMs: null });
    expect(lagStats([lag(1000, 0)])).toEqual({ samples: 0, medianMs: null });
  });
});

describe('FirstEventTracker', () => {
  it('is true the first time a type and symbol are seen, false after', () => {
    const tracker = new FirstEventTracker();
    expect(tracker.isFirst('Greeks', 'AAA')).toBe(true);
    expect(tracker.isFirst('Greeks', 'AAA')).toBe(false);
    expect(tracker.isFirst('Greeks', 'AAA')).toBe(false);
  });

  it('keeps one flag per type and per symbol', () => {
    const tracker = new FirstEventTracker();
    expect(tracker.isFirst('Greeks', 'AAA')).toBe(true);
    expect(tracker.isFirst('Quote', 'AAA')).toBe(true);
    expect(tracker.isFirst('Greeks', 'BBB')).toBe(true);
    expect(tracker.isFirst('Quote', 'AAA')).toBe(false);
  });

  it('does not mix up a type and a symbol that join to the same text', () => {
    const tracker = new FirstEventTracker();
    expect(tracker.isFirst('A', 'B|C')).toBe(true);
    expect(tracker.isFirst('A|B', 'C')).toBe(true);
  });
});

describe('valueStats', () => {
  it('reports min, max, median and the negative and zero counts', () => {
    expect(valueStats([-3, 0, 4, 0, 10, -1])).toEqual({
      min: -3,
      max: 10,
      median: 0,
      negativeCount: 2,
      zeroCount: 2,
      count: 6,
    });
  });

  it('handles all zeros', () => {
    expect(valueStats([0, 0, 0])).toEqual({
      min: 0,
      max: 0,
      median: 0,
      negativeCount: 0,
      zeroCount: 3,
      count: 3,
    });
  });

  it('takes the middle of an odd list and ignores nulls and non-finite values', () => {
    expect(valueStats([5, null, 1, Number.NaN, 3, undefined])).toEqual({
      min: 1,
      max: 5,
      median: 3,
      negativeCount: 0,
      zeroCount: 0,
      count: 3,
    });
  });

  it('returns null for empty input', () => {
    expect(valueStats([])).toBeNull();
    expect(valueStats([null, Number.NaN])).toBeNull();
  });
});

const REMOVE = 0x02;
const BEGIN = 0x04;
const END = 0x08;
const SNIP = 0x10;

const bar = (time: number, eventFlags = 0, close: number | null = 1) => ({
  eventFlags,
  time,
  close,
});

/** The depth of a list of Candle events, with no cap. */
const candleDepth = (events: readonly CandleLike[]): CandleDepth => {
  const accumulator = new CandleAccumulator(Number.POSITIVE_INFINITY);
  for (const event of events) accumulator.add(event);
  return accumulator.depth();
};

describe('the depth of a list of Candle events', () => {
  it('de-duplicates bars by time', () => {
    const out = candleDepth([
      bar(1000, BEGIN),
      bar(2000),
      bar(2000),
      bar(3000, END),
    ]);
    expect(out).toMatchObject({
      bars: 3,
      earliestMs: 1000,
      latestMs: 3000,
      complete: true,
    });
  });

  it('drops a REMOVE_EVENT bar and a bar without a numeric close', () => {
    const out = candleDepth([
      bar(1000, BEGIN),
      bar(500, REMOVE),
      bar(600, 0, null),
      bar(3000, END),
    ]);
    expect(out).toMatchObject({ bars: 2, earliestMs: 1000, latestMs: 3000 });
  });

  it('reads an empty snapshot (BEGIN, END and REMOVE in one event) as complete with zero bars', () => {
    const out = candleDepth([bar(0, BEGIN | END | REMOVE, null)]);
    expect(out).toMatchObject({
      bars: 0,
      earliestMs: null,
      latestMs: null,
      complete: true,
    });
    expect(out.flags).toMatchObject({
      snapshotBegin: true,
      snapshotEnd: true,
      removeEvent: true,
    });
  });

  it('records the snapshot flags of a removed event', () => {
    const out = candleDepth([bar(1000, BEGIN), bar(2000, END | REMOVE, null)]);
    expect(out.flags.snapshotEnd).toBe(true);
    expect(out.complete).toBe(true);
    expect(out.bars).toBe(1);
  });

  it('is incomplete when a SNIP was seen, even with SNAPSHOT_END', () => {
    const out = candleDepth([bar(1000, BEGIN | SNIP), bar(2000, END)]);
    expect(out.flags.snapshotSnip).toBe(true);
    expect(out.complete).toBe(false);
  });

  it('is incomplete without SNAPSHOT_END', () => {
    const out = candleDepth([bar(1000, BEGIN), bar(2000)]);
    expect(out.flags.snapshotEnd).toBe(false);
    expect(out.complete).toBe(false);
    expect(out.bars).toBe(2);
  });

  it('reads nothing as zero bars and incomplete', () => {
    expect(candleDepth([])).toMatchObject({
      bars: 0,
      earliestMs: null,
      latestMs: null,
      complete: false,
    });
  });

  it('ignores a bar with no numeric time', () => {
    const out = candleDepth([
      { eventFlags: 0, time: null, close: 1 },
      bar(1000, END),
    ]);
    expect(out.bars).toBe(1);
  });
});

describe('CandleAccumulator', () => {
  it('counts the bars past its cap without storing them, and still sees the flags', () => {
    const acc = new CandleAccumulator(3);
    for (let i = 1; i <= 5; i += 1) acc.add(bar(i * 1000, i === 1 ? BEGIN : 0));
    acc.add(bar(500, END));
    const out = acc.depth();
    expect(out.bars).toBe(6);
    expect(out.capped).toBe(true);
    expect(out.complete).toBe(true);
    // The earliest and latest stay exact even past the cap.
    expect(out.earliestMs).toBe(500);
    expect(out.latestMs).toBe(5000);
  });

  it('reports capped false below the cap', () => {
    const acc = new CandleAccumulator(10);
    acc.add(bar(1000, BEGIN | END));
    expect(acc.depth().capped).toBe(false);
  });

  it('counts a repeat of an unstored time again, so a capped bar count is an upper bound', () => {
    const acc = new CandleAccumulator(2);
    acc.add(bar(1000));
    acc.add(bar(2000));
    // Three real bars. Past the cap a time is not remembered, so 3000 twice
    // counts twice and the count reads 4: never below the real one.
    acc.add(bar(3000));
    acc.add(bar(3000));
    const out = acc.depth();
    expect(out.capped).toBe(true);
    expect(out.bars).toBeGreaterThanOrEqual(3);
    expect(out.latestMs).toBe(3000);
  });

  it('does not count a repeat of a stored time as overflow', () => {
    const acc = new CandleAccumulator(2);
    acc.add(bar(1000));
    acc.add(bar(2000));
    acc.add(bar(2000));
    acc.add(bar(1000));
    expect(acc.depth()).toMatchObject({ bars: 2, capped: false });
  });
});

describe('BarTimeBudget', () => {
  it('hands out its slots and then refuses', () => {
    const budget = new BarTimeBudget(2);
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(false);
    expect(budget.take()).toBe(false);
  });

  it('caps the stored times of several accumulators together', () => {
    const budget = new BarTimeBudget(3);
    const first = new CandleAccumulator(10, budget);
    const second = new CandleAccumulator(10, budget);
    for (const t of [1000, 2000]) first.add(bar(t, t === 1000 ? BEGIN : 0));
    for (const t of [5000, 6000, 7000])
      second.add(bar(t, t === 7000 ? END : 0));

    expect(first.depth()).toMatchObject({ bars: 2, capped: false });
    // One slot was left: the second accumulator stores 5000 and counts the rest.
    const out = second.depth();
    expect(out).toMatchObject({ bars: 3, capped: true });
    // The earliest, the latest and the flags stay exact past the global cap.
    expect(out.earliestMs).toBe(5000);
    expect(out.latestMs).toBe(7000);
    expect(out.complete).toBe(true);
  });

  it('does not spend a slot on a repeat of a stored time', () => {
    const budget = new BarTimeBudget(2);
    const acc = new CandleAccumulator(10, budget);
    for (const t of [1000, 1000, 1000, 2000]) acc.add(bar(t));
    expect(acc.depth()).toMatchObject({ bars: 2, capped: false });
  });
});

const depthOf = (over: Partial<CandleDepth>): CandleDepth => ({
  bars: 0,
  earliestMs: null,
  latestMs: null,
  complete: true,
  capped: false,
  flags: {
    txPending: false,
    removeEvent: false,
    snapshotBegin: true,
    snapshotEnd: true,
    snapshotSnip: false,
  },
  ...over,
});

describe('fromTimeVerdict', () => {
  const NOW_S = 1_800_000_000;
  const FROM_S = NOW_S - 10 * 86_400;
  const DAY_MS = 86_400_000;

  it('reads 7 bars inside the window as seconds', () => {
    const control = depthOf({
      bars: 7,
      earliestMs: FROM_S * 1000 + DAY_MS,
      latestMs: NOW_S * 1000,
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe('seconds');
  });

  it('allows a first bar up to a day before the requested start', () => {
    const control = depthOf({
      bars: 8,
      earliestMs: FROM_S * 1000 - DAY_MS + 1000,
      latestMs: NOW_S * 1000,
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe('seconds');
  });

  it('reads 300 bars as milliseconds-or-ignored', () => {
    const control = depthOf({
      bars: 300,
      earliestMs: FROM_S * 1000 - 400 * DAY_MS,
      latestMs: NOW_S * 1000,
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe(
      'milliseconds-or-ignored',
    );
  });

  it('reads 12 bars as seconds and 13 bars, both inside the window, as milliseconds-or-ignored', () => {
    const inside = {
      earliestMs: FROM_S * 1000,
      latestMs: NOW_S * 1000,
    };
    expect(
      fromTimeVerdict(depthOf({ bars: 12, ...inside }), FROM_S, NOW_S),
    ).toBe('seconds');
    expect(
      fromTimeVerdict(depthOf({ bars: 13, ...inside }), FROM_S, NOW_S),
    ).toBe('milliseconds-or-ignored');
  });

  it('reads an earliest bar a month early as milliseconds-or-ignored', () => {
    const control = depthOf({
      bars: 9,
      earliestMs: FROM_S * 1000 - 30 * DAY_MS,
      latestMs: NOW_S * 1000,
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe(
      'milliseconds-or-ignored',
    );
  });

  it('reads 300 bars with a SNIP as milliseconds-or-ignored: a dump of all history is incomplete by nature', () => {
    const control = depthOf({
      bars: 300,
      complete: false,
      earliestMs: FROM_S * 1000 - 400 * DAY_MS,
      latestMs: NOW_S * 1000,
      flags: {
        txPending: false,
        removeEvent: false,
        snapshotBegin: true,
        snapshotEnd: true,
        snapshotSnip: true,
      },
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe(
      'milliseconds-or-ignored',
    );
  });

  it('reads 300 bars with no SNAPSHOT_END before the window closed as milliseconds-or-ignored', () => {
    const control = depthOf({
      bars: 300,
      complete: false,
      earliestMs: FROM_S * 1000 - 400 * DAY_MS,
      latestMs: NOW_S * 1000,
      flags: {
        txPending: false,
        removeEvent: false,
        snapshotBegin: true,
        snapshotEnd: false,
        snapshotSnip: false,
      },
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe(
      'milliseconds-or-ignored',
    );
  });

  it('reads an incomplete control with a far-too-early first bar as milliseconds-or-ignored, even with few bars', () => {
    const control = depthOf({
      bars: 5,
      complete: false,
      earliestMs: FROM_S * 1000 - 30 * DAY_MS,
      latestMs: NOW_S * 1000,
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe(
      'milliseconds-or-ignored',
    );
  });

  it('still needs a complete control to say seconds', () => {
    const control = depthOf({
      bars: 7,
      complete: false,
      earliestMs: FROM_S * 1000 + DAY_MS,
      latestMs: NOW_S * 1000,
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe('unknown');
  });

  it('reads no bars, or an incomplete control, as unknown', () => {
    expect(fromTimeVerdict(depthOf({}), FROM_S, NOW_S)).toBe('unknown');
    expect(
      fromTimeVerdict(
        depthOf({
          bars: 7,
          complete: false,
          earliestMs: FROM_S * 1000,
          latestMs: NOW_S * 1000,
        }),
        FROM_S,
        NOW_S,
      ),
    ).toBe('unknown');
    expect(fromTimeVerdict(null, FROM_S, NOW_S)).toBe('unknown');
  });

  it('reads a first bar one to three days early with few bars as unknown', () => {
    const control = depthOf({
      bars: 8,
      earliestMs: FROM_S * 1000 - 2 * DAY_MS,
      latestMs: NOW_S * 1000,
    });
    expect(fromTimeVerdict(control, FROM_S, NOW_S)).toBe('unknown');
  });
});

describe('atRequestedStart', () => {
  const FROM_S = 1_700_000_000;
  const DAY_S = 86_400;
  const at = (earliestMs: number, fromS = FROM_S) =>
    atRequestedStart(depthOf({ bars: 5, earliestMs }), fromS);

  it('is true when the earliest bar sits at the requested start', () => {
    expect(at(FROM_S * 1000)).toBe(true);
  });

  it('is true a few minutes either side of the start', () => {
    expect(at((FROM_S + 240) * 1000)).toBe(true);
    expect(at((FROM_S - 240) * 1000)).toBe(true);
  });

  it('is false for an earliest bar well after the start', () => {
    expect(at((FROM_S + 30 * DAY_S) * 1000)).toBe(false);
  });

  it('is false for an earliest bar well before the start', () => {
    expect(at((FROM_S - 30 * DAY_S) * 1000)).toBe(false);
  });

  it('allows 4 calendar days, for every period (a weekend plus a holiday)', () => {
    expect(at((FROM_S + 3 * DAY_S) * 1000)).toBe(true);
    expect(at((FROM_S + 5 * DAY_S) * 1000)).toBe(false);
  });

  it('is true for a 1-minute request that starts on a weekend, whose first bar is Monday morning', () => {
    // Saturday 15:00 UTC; the first session bar is Monday 9:30 ET, 14:30 UTC:
    // 1 day 23.5 hours later. No server limit is involved.
    const saturdayS = Date.parse('2026-12-19T15:00:00Z') / 1000;
    expect(at(Date.parse('2026-12-21T14:30:00Z'), saturdayS)).toBe(true);
  });

  it('is false for a 1-minute request whose first bar is a week after the start', () => {
    const saturdayS = Date.parse('2026-12-19T15:00:00Z') / 1000;
    expect(at(Date.parse('2026-12-26T15:00:00Z'), saturdayS)).toBe(false);
  });

  it('is false when there are no bars', () => {
    expect(atRequestedStart(depthOf({}), FROM_S)).toBe(false);
  });
});

describe('startGapDays', () => {
  const FROM_S = 1_700_000_000;
  const DAY_S = 86_400;
  const gap = (earliestMs: number) =>
    startGapDays(depthOf({ bars: 5, earliestMs }), FROM_S);

  it.each([
    ['at the start', 0, 0],
    ['two days after', 2 * DAY_S, 2],
    ['a weekend and a bit after', 2 * DAY_S + 0.5 * DAY_S, 2.5],
    ['a day and a quarter after', 1.26 * DAY_S, 1.3],
    ['three days before', -3 * DAY_S, -3],
  ])('is the first bar %s, in days to one decimal', (_label, offsetS, days) => {
    expect(gap((FROM_S + offsetS) * 1000)).toBe(days);
  });

  it('is a plain zero, not a negative zero, for a first bar a few minutes early', () => {
    expect(gap((FROM_S - 240) * 1000)).toBe(0);
  });

  it('is null when there are no bars', () => {
    expect(startGapDays(depthOf({}), FROM_S)).toBeNull();
  });
});

describe('redactSecrets', () => {
  const SECRET = 'sk-live-0123456789';

  it('masks each secret value of 8 or more characters', () => {
    const out = redactSecrets(`value=${SECRET} again ${SECRET}`, [SECRET]);
    expect(out).toBe('value=[redacted] again [redacted]');
  });

  it('masks the JSON-escaped form of a secret', () => {
    const tricky = 'ab"cd\\efghij';
    const text = JSON.stringify({ note: tricky });
    expect(redactSecrets(text, [tricky])).not.toContain('efghij');
  });

  it('leaves a value shorter than 8 characters alone', () => {
    expect(redactSecrets('pin 1234567 here', ['1234567', '', undefined])).toBe(
      'pin 1234567 here',
    );
  });

  it('masks Bearer tokens', () => {
    expect(redactSecrets('Authorization: Bearer abc.def-123_x', [])).toBe(
      'Authorization: Bearer [redacted]',
    );
  });

  it.each([
    'token',
    'access_token',
    'refresh_token',
    'client_secret',
    'userId',
  ])('masks the JSON value of %s', (key) => {
    const text = `{"${key}":"some-value-12","keep":"visible"}`;
    expect(redactSecrets(text, [])).toBe(
      `{"${key}":"[redacted]","keep":"visible"}`,
    );
  });

  it('masks a spaced or numeric JSON value too', () => {
    expect(redactSecrets('{"userId" : 12345,"x":1}', [])).toBe(
      '{"userId" : "[redacted]","x":1}',
    );
    expect(redactSecrets('{"token":"a\\"b","x":1}', [])).toBe(
      '{"token":"[redacted]","x":1}',
    );
  });

  it('is idempotent', () => {
    const once = redactSecrets(`Bearer abc123 {"token":"zzzz"} ${SECRET}`, [
      SECRET,
    ]);
    expect(redactSecrets(once, [SECRET])).toBe(once);
  });

  it('never truncates a long input', () => {
    const long = `${'x'.repeat(200_000)} ${SECRET} ${'y'.repeat(200_000)}`;
    const out = redactSecrets(long, [SECRET]);
    expect(out).toHaveLength(long.length - SECRET.length + '[redacted]'.length);
  });
});

describe('parseDecimal', () => {
  it.each([
    [6000, 6000],
    ['6000.25', 6000.25],
    ['-1.5', -1.5],
    ['1e3', 1000],
  ])('reads %j as %j', (value, expected) => {
    expect(parseDecimal(value)).toBe(expected);
  });

  it.each([null, undefined, '', 'abc', '12abc', 'NaN', Number.NaN, {}, true])(
    'reads %j as null',
    (value) => {
      expect(parseDecimal(value)).toBeNull();
    },
  );
});

describe('normalizeCandleSymbol', () => {
  it.each([
    ['SPY{=d}', 'SPY{=d}'],
    ['SPY{=1d}', 'SPY{=d}'],
    ['SPY{=1m}', 'SPY{=m}'],
    ['SPY{=5m}', 'SPY{=5m}'],
    ['$SPX{=5M}', '$SPX{=5m}'],
    ['SPY{=1d,tho=true}', 'SPY{=d,tho=true}'],
    ['SPY', 'SPY'],
    ['SPY{price=mark}', 'SPY{price=mark}'],
  ])('%s -> %s', (symbol, expected) => {
    expect(normalizeCandleSymbol(symbol)).toBe(expected);
  });
});

describe('CANDIDATE_INDEX_SYMBOLS', () => {
  it('lists the twelve names and the four breadth components', () => {
    expect(CANDIDATE_INDEX_SYMBOLS).toHaveLength(16);
    for (const name of [
      'SPX',
      'NDX',
      'RUT',
      'VIX',
      'VIX1D',
      'VIX9D',
      'VIX3M',
      'VVIX',
      'TICK',
      'ADD',
      'VOLD',
      'TRIN',
      'ADVN',
      'DECN',
      'UVOL',
      'DVOL',
    ]) {
      expect(CANDIDATE_INDEX_SYMBOLS).toContain(name);
    }
  });
});

describe('buildCandleRequests', () => {
  const NOW_S = 1_800_000_000;
  const DAY = 86_400;

  const symbolsOf = (requests: ReadonlyArray<{ symbol: string }>) =>
    requests.map((r) => r.symbol);

  it('uses every form when nothing delivered, and stays under 100', () => {
    const { requests, droppedForCap } = buildCandleRequests({
      nowS: NOW_S,
      deliveredNames: new Set(),
      namesTried: {},
    });
    expect(droppedForCap).toBe(0);
    expect(requests.length).toBeLessThan(100);
    const symbols = symbolsOf(requests);
    expect(symbols).toContain('SPX{=1m}');
    expect(symbols).toContain('$SPX{=1m}');
    expect(symbols).toContain('SPY{=1m}');
    expect(symbols).not.toContain('$SPY{=1m}');
    expect(symbols).toContain('AAPL{=1m}');
    expect(symbols).toContain('$VIX3M{=d}');
    expect(symbols).toContain('TICK{=1m}');
    expect(symbols).toContain('$DVOL{=1m}');
    expect(new Set(symbols).size).toBe(symbols.length);
  });

  it('uses only the names that delivered for an index entry', () => {
    const { requests } = buildCandleRequests({
      nowS: NOW_S,
      deliveredNames: new Set(['$SPX', 'VIX']),
      namesTried: {},
    });
    const symbols = symbolsOf(requests);
    expect(symbols).toContain('$SPX{=5m}');
    expect(symbols).not.toContain('SPX{=5m}');
    expect(symbols).toContain('VIX{=d}');
    expect(symbols).toContain('VIX{=1d}');
    expect(symbols).not.toContain('$VIX{=d}');
    // The breadth row always tries every form.
    expect(symbols).toContain('TRIN{=1m}');
    expect(symbols).toContain('$TRIN{=1m}');
  });

  it('includes the discovered streamer symbols of a name that delivered', () => {
    const { requests } = buildCandleRequests({
      nowS: NOW_S,
      deliveredNames: new Set(['SPX.X']),
      namesTried: { SPX: ['SPX', '$SPX', 'SPX.X'] },
    });
    expect(symbolsOf(requests)).toContain('SPX.X{=5m}');
    expect(symbolsOf(requests)).not.toContain('SPX{=5m}');
  });

  it("marks the control row and sets each row's start and period", () => {
    const { requests } = buildCandleRequests({
      nowS: NOW_S,
      deliveredNames: new Set(),
      namesTried: {},
    });
    const control = requests.filter((r) => r.control);
    expect(control).toHaveLength(1);
    expect(control[0]).toMatchObject({
      symbol: 'SPY{=d}',
      fromS: NOW_S - 10 * DAY,
    });
    const spx1m = requests.find((r) => r.symbol === 'SPX{=1m}');
    expect(spx1m).toMatchObject({ fromS: NOW_S - 400 * DAY, period: '1m' });
    const aapl = requests.find((r) => r.symbol === 'AAPL{=1m}');
    expect(aapl?.fromS).toBe(NOW_S - 30 * DAY);
    const daily = requests.find((r) => r.symbol === 'SPX{=1d}');
    expect(daily).toMatchObject({ period: '1d' });
    expect(NOW_S - (daily?.fromS ?? 0)).toBeGreaterThanOrEqual(7300 * DAY);
    expect(requests.every((r) => Number.isInteger(r.fromS))).toBe(true);
  });

  it('carries the name form each request used, next to its logical symbol', () => {
    const { requests } = buildCandleRequests({
      nowS: NOW_S,
      deliveredNames: new Set(),
      namesTried: { TRIN: ['TRIN', '$TRIN', 'TRIN.X'] },
    });
    const forms = requests
      .filter((r) => r.logical === 'TRIN')
      .map((r) => [r.name, r.symbol]);
    expect(forms).toEqual([
      ['TRIN', 'TRIN{=1m}'],
      ['$TRIN', '$TRIN{=1m}'],
      ['TRIN.X', 'TRIN.X{=1m}'],
    ]);
    const spy = requests.find((r) => r.symbol === 'SPY{=d}');
    expect(spy).toMatchObject({ name: 'SPY', logical: 'SPY' });
  });

  it('drops rows past the 100-subscription cap and says how many', () => {
    const many = Array.from({ length: 80 }, (_, i) => `SPX.${i}`);
    const { requests, droppedForCap } = buildCandleRequests({
      nowS: NOW_S,
      deliveredNames: new Set(),
      namesTried: { SPX: ['SPX', '$SPX', ...many] },
    });
    expect(requests).toHaveLength(100);
    expect(droppedForCap).toBeGreaterThan(0);
    expect(requests.some((r) => r.control)).toBe(true);
  });
});

describe('etDateTime', () => {
  it.each([
    ['standard time', '2026-12-24T15:00:00.000Z', '2026-12-24', 10, 0],
    ['daylight time', '2026-07-01T13:45:00.000Z', '2026-07-01', 9, 45],
    [
      'the evening before UTC midnight',
      '2026-12-24T04:30:00.000Z',
      '2026-12-23',
      23,
      30,
    ],
    ['midnight as hour 0', '2026-12-24T05:00:00.000Z', '2026-12-24', 0, 0],
  ])('%s', (_label, iso, date, hour, minute) => {
    expect(etDateTime(Date.parse(iso))).toEqual({ date, hour, minute });
  });
});

describe('findSymbolMatches', () => {
  it('collects the streamer symbols of items whose symbol is the name', () => {
    const body = {
      data: {
        items: [
          { symbol: 'SPX', 'streamer-symbol': 'SPX', 'is-index': true },
          { symbol: 'SPXL', 'streamer-symbol': 'SPXL', 'is-index': false },
          { symbol: 'SPX', 'streamer-symbol': 'SPX.X', 'is-index': true },
        ],
      },
    };
    expect(findSymbolMatches(body, 'SPX')).toEqual({
      matched: 2,
      streamerSymbols: ['SPX', 'SPX.X'],
      streamerKinds: { SPX: 'index', 'SPX.X': 'index' },
      indexKind: 'index',
    });
  });

  it('files each streamer symbol under the is-index of the item that listed it, merged when two items list the same one', () => {
    const body = {
      data: {
        items: [
          { symbol: 'SPX', 'streamer-symbol': 'SPX', 'is-index': true },
          // A $ item with no flag: its streamer symbol is unknown, not the form's.
          { symbol: '$SPX', 'streamer-symbol': 'SPX.X' },
          { symbol: 'SPX', 'streamer-symbol': 'SPX.Y', 'is-index': false },
          // Lists SPX again, with the opposite flag: the two readings conflict.
          {
            symbol: '$SPX',
            'underlying-streamer-symbol': 'SPX',
            'is-index': false,
          },
        ],
      },
    };
    expect(findSymbolMatches(body, 'SPX').streamerKinds).toEqual({
      SPX: 'conflict',
      'SPX.X': null,
      'SPX.Y': 'not-index',
    });
  });

  it('collects underlying-streamer-symbol next to streamer-symbol, distinct, from matches only', () => {
    const body = {
      data: {
        items: [
          {
            symbol: 'SPX',
            'streamer-symbol': 'SPX',
            'underlying-streamer-symbol': 'SPX.X',
          },
          // Same value again, an empty value and a non-string value: none add a name.
          {
            symbol: '$SPX',
            'streamer-symbol': '',
            'underlying-streamer-symbol': 'SPX.X',
          },
          { symbol: 'SPX', 'underlying-streamer-symbol': 12 },
          // A look-alike's names must not become SPX's, or its prices would be
          // read as the index's.
          {
            symbol: 'SPXL',
            'streamer-symbol': 'SPXL',
            'underlying-streamer-symbol': 'SPXL.U',
          },
        ],
      },
    };
    expect(findSymbolMatches(body, 'SPX')).toEqual({
      matched: 3,
      streamerSymbols: ['SPX', 'SPX.X'],
      streamerKinds: { SPX: null, 'SPX.X': null },
      indexKind: null,
    });
  });

  it('reads underlying-streamer-symbol from a single-object body too', () => {
    const body = {
      data: { symbol: 'VIX', 'underlying-streamer-symbol': 'VIX.X' },
    };
    expect(findSymbolMatches(body, 'VIX').streamerSymbols).toEqual(['VIX.X']);
  });

  it('matches a name with or without the $ prefix, in either direction', () => {
    const body = { data: { symbol: '$VIX', 'streamer-symbol': 'VIX.X' } };
    expect(findSymbolMatches(body, 'VIX').streamerSymbols).toEqual(['VIX.X']);
    expect(findSymbolMatches(body, '$VIX').matched).toBe(1);
    expect(findSymbolMatches(body, 'vix').matched).toBe(1);
  });

  it('reads is-index false as not an index', () => {
    const body = { data: [{ symbol: 'ABC', 'is-index': false }] };
    expect(findSymbolMatches(body, 'ABC')).toEqual({
      matched: 1,
      streamerSymbols: [],
      streamerKinds: {},
      indexKind: 'not-index',
    });
  });

  it('takes is-index only from an item whose symbol is exactly the form: the $ counts, the case does not', () => {
    const body = {
      data: [
        { symbol: '$TRIN', 'is-index': true, 'streamer-symbol': '$TRIN' },
        { symbol: 'TRIN', 'is-index': false, 'streamer-symbol': 'TRIN' },
      ],
    };
    // Both items match by name, so both streamer symbols are listed, but each
    // form reads the flag of its own item alone.
    expect(findSymbolMatches(body, 'TRIN')).toEqual({
      matched: 2,
      streamerSymbols: ['$TRIN', 'TRIN'],
      streamerKinds: { $TRIN: 'index', TRIN: 'not-index' },
      indexKind: 'not-index',
    });
    expect(findSymbolMatches(body, '$TRIN').indexKind).toBe('index');
    expect(findSymbolMatches(body, 'trin').indexKind).toBe('not-index');
  });

  it('leaves is-index unknown when only a $-prefixed look-alike of the form carries it', () => {
    const body = { data: { symbol: '$TRIN', 'is-index': true } };
    const read = findSymbolMatches(body, 'TRIN');
    expect(read.matched).toBe(1);
    expect(read.indexKind).toBeNull();
  });

  it('reads exact items that disagree on is-index as a conflict', () => {
    const body = {
      data: [
        { symbol: 'XYZ', 'is-index': true },
        { symbol: 'XYZ', 'is-index': false },
      ],
    };
    expect(findSymbolMatches(body, 'XYZ').indexKind).toBe('conflict');
  });

  it('returns nothing for no match or a body that is not an object', () => {
    const none = {
      matched: 0,
      streamerSymbols: [],
      streamerKinds: {},
      indexKind: null,
    };
    expect(findSymbolMatches({ data: { items: [] } }, 'SPX')).toEqual(none);
    expect(findSymbolMatches(null, 'SPX')).toEqual(none);
    expect(findSymbolMatches('SPX', 'SPX')).toEqual(none);
  });
});

describe('mergeIndexKinds', () => {
  it.each([
    [null, null, null],
    [null, 'index', 'index'],
    ['not-index', null, 'not-index'],
    ['index', 'index', 'index'],
    ['not-index', 'not-index', 'not-index'],
    ['index', 'not-index', 'conflict'],
    ['not-index', 'index', 'conflict'],
    ['conflict', 'index', 'conflict'],
    ['conflict', null, 'conflict'],
    [null, 'conflict', 'conflict'],
  ] as const)('%s with %s gives %s', (a, b, expected) => {
    expect(mergeIndexKinds(a, b)).toBe(expected);
  });
});

describe('summarizeDiscovery', () => {
  // What the three discovery endpoints say about the form TRIN: the index
  // search lists the $TRIN index, the symbol search names TRIN, and the equities
  // endpoint returns the Nasdaq stock TRIN. The index and the stock are two
  // different instruments with prices on different scales.
  const indexSearch = {
    data: {
      items: [
        { symbol: '$TRIN', 'is-index': true, 'streamer-symbol': '$TRIN' },
      ],
    },
  };
  const symbolSearch = { data: [{ symbol: 'TRIN' }] };
  const equities = {
    data: { symbol: 'TRIN', 'is-index': false, 'streamer-symbol': 'TRIN' },
  };

  it('reads the bare form from its own exact match, the stock, though the index search lists $TRIN as an index', () => {
    const bare = summarizeDiscovery('TRIN', [
      indexSearch,
      symbolSearch,
      equities,
    ]);
    expect(bare).toEqual({
      matched: [1, 1, 1],
      streamerSymbols: ['$TRIN', 'TRIN'],
      streamerKinds: { $TRIN: 'index', TRIN: 'not-index' },
      indexKind: 'not-index',
    });
  });

  it('merges what each body says about a streamer symbol, whichever body comes first', () => {
    const flagged = {
      data: {
        items: [
          { symbol: '$VIX', 'streamer-symbol': 'VIX.X', 'is-index': true },
        ],
      },
    };
    const unflagged = {
      data: [{ symbol: '$VIX', 'streamer-symbol': 'VIX.X' }],
    };
    expect(
      summarizeDiscovery('$VIX', [flagged, unflagged, null]).streamerKinds,
    ).toEqual({ 'VIX.X': 'index' });
    expect(
      summarizeDiscovery('$VIX', [unflagged, flagged, null]).streamerKinds,
    ).toEqual({ 'VIX.X': 'index' });
  });

  // The index search lists the $TRIN index but sets no is-index on it, while the
  // equities endpoint returns the stock TRIN with is-index false. The bare row
  // is the stock's; nothing says anything about the index or its streamer symbol.
  it('keeps the $ index unknown when its item carries no is-index and has its own streamer symbol', () => {
    const search = {
      data: { items: [{ symbol: '$TRIN', 'streamer-symbol': 'TRIN.X' }] },
    };
    const bare = summarizeDiscovery('TRIN', [search, symbolSearch, equities]);
    const dollar = summarizeDiscovery('$TRIN', [
      search,
      { data: [{ symbol: '$TRIN' }] },
      { error: { code: 'not_found' } },
    ]);
    const flags = nameIndexFlags([
      { form: 'TRIN', ...bare },
      { form: '$TRIN', ...dollar },
    ]);
    expect(Object.fromEntries(flags)).toEqual({
      TRIN: 'not-index',
      $TRIN: null,
      'TRIN.X': null,
    });
  });

  it('keeps the $ index unknown when its item carries no is-index and its streamer symbol is the $ form', () => {
    const search = {
      data: { items: [{ symbol: '$TRIN', 'streamer-symbol': '$TRIN' }] },
    };
    const bare = summarizeDiscovery('TRIN', [search, symbolSearch, equities]);
    const dollar = summarizeDiscovery('$TRIN', [
      search,
      { data: [{ symbol: '$TRIN' }] },
      null,
    ]);
    const flags = nameIndexFlags([
      { form: 'TRIN', ...bare },
      { form: '$TRIN', ...dollar },
    ]);
    expect(Object.fromEntries(flags)).toEqual({
      TRIN: 'not-index',
      $TRIN: null,
    });
  });

  it('reads the $ form as the index', () => {
    const dollar = summarizeDiscovery('$TRIN', [
      indexSearch,
      { data: [{ symbol: '$TRIN' }] },
      { error: { code: 'not_found' } },
    ]);
    expect(dollar.indexKind).toBe('index');
    expect(dollar.matched).toEqual([1, 1, 0]);
  });

  it('marks the stock and not the index when the name flags are built from both rows', () => {
    const bare = summarizeDiscovery('TRIN', [
      indexSearch,
      symbolSearch,
      equities,
    ]);
    const dollar = summarizeDiscovery('$TRIN', [
      indexSearch,
      { data: [{ symbol: '$TRIN' }] },
      null,
    ]);
    const flags = nameIndexFlags([
      { form: 'TRIN', ...bare },
      { form: '$TRIN', ...dollar },
    ]);
    expect(flags.get('TRIN')).toBe('not-index');
    expect(flags.get('$TRIN')).toBe('index');
  });

  it('reports a conflict when two exact sources disagree about the same form', () => {
    const search = { data: { items: [{ symbol: 'TRIN', 'is-index': true }] } };
    const read = summarizeDiscovery('TRIN', [search, null, equities]);
    expect(read.indexKind).toBe('conflict');
  });

  it('is unknown, with nothing matched, when no endpoint knows the form', () => {
    expect(summarizeDiscovery('NOPE', [null, { data: [] }, {}])).toEqual({
      matched: [0, 0, 0],
      streamerSymbols: [],
      streamerKinds: {},
      indexKind: null,
    });
  });
});

describe('nameIndexFlags', () => {
  type Kind = 'index' | 'not-index' | 'conflict' | null;
  const row = (
    form: string,
    indexKind: Kind,
    streamerKinds: Record<string, Kind> = {},
  ) => ({ form, streamerKinds, indexKind });

  it('files a name form under the row kind, and each streamer symbol it listed under its own kind', () => {
    const flags = nameIndexFlags([
      row('SPX', 'index', { SPX: 'index', 'SPX.X': 'index' }),
      row('TRIN', 'not-index', { TRIN: 'not-index' }),
    ]);
    expect(flags.get('SPX')).toBe('index');
    expect(flags.get('SPX.X')).toBe('index');
    expect(flags.get('TRIN')).toBe('not-index');
  });

  it('does not give a streamer symbol the kind of the row that listed it', () => {
    // The bare TRIN row is the stock's, but it also listed streamer symbols of
    // the $TRIN index item, which carried no is-index.
    const flags = nameIndexFlags([
      row('TRIN', 'not-index', { 'TRIN.X': null, $TRIN: null }),
    ]);
    expect(flags.get('TRIN')).toBe('not-index');
    expect(flags.get('TRIN.X')).toBeNull();
    expect(flags.get('$TRIN')).toBeNull();
  });

  it('leaves a form with no is-index flag unknown, and a name nobody listed absent', () => {
    const flags = nameIndexFlags([row('$TRIN', null)]);
    expect(flags.get('$TRIN')).toBeNull();
    expect(flags.has('TRIN')).toBe(false);
  });

  it("lets a form's own row speak for the form, whatever another row says about it as a streamer symbol", () => {
    const flags = nameIndexFlags([
      row('TRIN', 'not-index', { $TRIN: 'not-index', TRIN: 'not-index' }),
      row('$TRIN', 'index', { $TRIN: 'index' }),
    ]);
    expect(flags.get('TRIN')).toBe('not-index');
    expect(flags.get('$TRIN')).toBe('index');
  });

  it('lets a flag beat unknown for a streamer symbol, and rows that disagree conflict', () => {
    const flags = nameIndexFlags([
      row('VIX', 'index', { 'VIX.X': 'index' }),
      row('$VIX', 'index', { 'VIX.X': 'index' }),
      row('NDX', null, { 'NDX.X': null }),
      row('$NDX', 'not-index', { 'NDX.X': 'not-index' }),
      row('RUT', 'index', { 'RUT.X': 'index' }),
      row('$RUT', 'not-index', { 'RUT.X': 'not-index' }),
    ]);
    expect(flags.get('VIX.X')).toBe('index');
    expect(flags.get('NDX.X')).toBe('not-index');
    expect(flags.get('RUT.X')).toBe('conflict');
  });

  it("uses a streamer symbol's own form row when it has a flag, and falls back to the listing rows when it has none", () => {
    const flags = nameIndexFlags([
      row('SPX', 'index', { SPX: 'index' }),
      row('XSP', null, { SPX: null }),
      row('ZZZ', null, {}),
      row('YYY', 'not-index', { ZZZ: 'not-index' }),
    ]);
    expect(flags.get('SPX')).toBe('index');
    expect(flags.get('ZZZ')).toBe('not-index');
  });
});

describe('RestStopRules', () => {
  const call = (
    over: Partial<{ auth: boolean; status: number | null; timedOut: boolean }>,
  ) => ({ auth: true, status: 200, timedOut: false, ...over });

  it('lets every call through at the start', () => {
    const rules = new RestStopRules();
    expect(rules.skipReason(true)).toBeNull();
    expect(rules.skipReason(false)).toBeNull();
  });

  it('skips every later authenticated call after the first 401', () => {
    const rules = new RestStopRules();
    rules.record(call({ status: 401 }));
    expect(rules.skipReason(true)).toMatch(/401/);
    expect(rules.skipReason(false)).toBeNull();
  });

  it('does not stop for a 401 on a call that sent no token', () => {
    const rules = new RestStopRules();
    rules.record(call({ auth: false, status: 401 }));
    expect(rules.skipReason(true)).toBeNull();
  });

  it('does not stop for a 403 or a 500', () => {
    const rules = new RestStopRules();
    rules.record(call({ status: 403 }));
    rules.record(call({ status: 500 }));
    expect(rules.skipReason(true)).toBeNull();
  });

  it('stops everything after 5 timeouts in a row', () => {
    const rules = new RestStopRules();
    for (let i = 0; i < 4; i += 1) {
      rules.record(call({ status: null, timedOut: true }));
    }
    expect(rules.skipReason(true)).toBeNull();
    rules.record(call({ status: null, timedOut: true }));
    expect(rules.skipReason(true)).toMatch(/5 .*timed out/);
    expect(rules.skipReason(false)).toMatch(/5 .*timed out/);
  });

  it('starts the timeout count over after any call that answered', () => {
    const rules = new RestStopRules();
    for (let i = 0; i < 4; i += 1) {
      rules.record(call({ status: null, timedOut: true }));
    }
    rules.record(call({ status: 200 }));
    for (let i = 0; i < 4; i += 1) {
      rules.record(call({ status: null, timedOut: true }));
    }
    expect(rules.skipReason(true)).toBeNull();
  });

  it('does not count a network error that is not a timeout', () => {
    const rules = new RestStopRules();
    for (let i = 0; i < 8; i += 1) rules.record(call({ status: null }));
    expect(rules.skipReason(true)).toBeNull();
  });
});

describe('maskOptionSymbols', () => {
  it.each([
    ['an OCC symbol', 'bad symbol SPXW  261224C06000000 in frame'],
    ['an OCC symbol with no padding', 'bad symbol SPX261224P06000000 in frame'],
    ['a streamer symbol', 'unknown symbol .SPXW261224C6000 on channel 3'],
    ['a streamer symbol with a decimal strike', 'x .SPXW261224P5987.5 y'],
  ])('masks %s', (_label, text) => {
    const out = maskOptionSymbols(text);
    expect(out).toContain('[option]');
    expect(out).not.toMatch(/\d{6}[CP]/);
  });

  it.each([
    'candle SPX{=5m} and $VIX and VIX.X',
    'index SPX, equity SPY, root SPXW, 2026-12-24',
    'HTTP 429 after 15 s',
  ])('leaves %s alone', (text) => {
    expect(maskOptionSymbols(text)).toBe(text);
  });

  it('masks every symbol in a line, and its own output unchanged', () => {
    const once = maskOptionSymbols(
      'a SPXW  261224C06000000 b .SPXW261224C6000',
    );
    expect(once).toBe('a [option] b [option]');
    expect(maskOptionSymbols(once)).toBe(once);
  });
});

describe('filledFieldNames', () => {
  it("splits an object's leaf paths into filled and empty, names only", () => {
    const out = filledFieldNames({
      symbol: 'SPX',
      'implied-volatility-index': '0.15',
      'implied-volatility-percentile': null,
      'option-expiration-implied-volatilities': [
        { 'expiration-date': '2026-12-24', 'implied-volatility': '0.2' },
        { 'expiration-date': '2026-12-28', 'implied-volatility': null },
      ],
      nested: { a: '', b: 0 },
    });
    expect(out.filled).toEqual([
      'implied-volatility-index',
      'nested.b',
      'option-expiration-implied-volatilities[].expiration-date',
      'option-expiration-implied-volatilities[].implied-volatility',
      'symbol',
    ]);
    expect(out.empty).toEqual(['implied-volatility-percentile', 'nested.a']);
  });

  it('handles a non-object and an empty array', () => {
    expect(filledFieldNames(null)).toEqual({ filled: [], empty: [] });
    expect(filledFieldNames({ a: [] })).toEqual({ filled: [], empty: ['a'] });
  });
});
