// @vitest-environment node

import { describe, it, expect } from 'vitest';
import {
  decodeStrikeIvs,
  decodeStrikes,
  decodeStrikesWithHistory,
  type GexbotStatePayload,
} from '../_lib/periscope-gexbot';

/**
 * Helper: minimal `mini_contracts` row in GEXBot's documented shape.
 * Row layout: [strike, call_val, put_val, value, [t-5m,t-15m,t-30m], 0, null]
 */
function row(strike: number, value: number, prev: unknown = []): unknown[] {
  return [strike, 0, 0, value, prev, 0, null];
}

describe('decodeStrikes (back-compat)', () => {
  it('returns parsed rows in input order with rounded strikes', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [row(5950.4, -1234), row(5960.7, 500)],
    };
    expect(decodeStrikes(payload)).toEqual([
      { strike: 5950, value: -1234 },
      { strike: 5961, value: 500 },
    ]);
  });

  it('drops rows where strike or position-3 is null / non-finite', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [
        [null, 0, 0, 100, [], 0, null],
        [5950, 0, 0, null, [], 0, null],
        [5950, 0, 0, 'nope', [], 0, null],
        ['NaN', 0, 0, 100, [], 0, null],
        row(5970, 200),
      ],
    };
    expect(decodeStrikes(payload)).toEqual([{ strike: 5970, value: 200 }]);
  });

  it('returns [] when mini_contracts is absent or not an array', () => {
    expect(decodeStrikes({})).toEqual([]);
    expect(
      decodeStrikes({ mini_contracts: 'oops' as unknown as unknown[][] }),
    ).toEqual([]);
  });
});

describe('decodeStrikesWithHistory', () => {
  it('populates prev5m / prev15m / prev30m from position-4 when fully filled', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [row(5950, -1234, [-1200, -1100, -1000])],
    };
    expect(decodeStrikesWithHistory(payload)).toEqual([
      {
        strike: 5950,
        value: -1234,
        prev5m: -1200,
        prev15m: -1100,
        prev30m: -1000,
      },
    ]);
  });

  it('maps row[4] = [a, b, c] to prev5m = a, prev15m = b, prev30m = c (vendor windows t-5 / t-15 / t-30)', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [row(5950, 100, [11, 22, 33])],
    };
    const [decoded] = decodeStrikesWithHistory(payload);
    expect(decoded?.prev5m).toBe(11);
    expect(decoded?.prev15m).toBe(22);
    expect(decoded?.prev30m).toBe(33);
    expect(decoded).not.toHaveProperty('prev1m');
    expect(decoded).not.toHaveProperty('prev10m');
  });

  it('returns all prev fields null when position-4 is missing entirely', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [[5950, 0, 0, 200]],
    };
    const decoded = decodeStrikesWithHistory(payload);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]).toMatchObject({
      strike: 5950,
      value: 200,
      prev5m: null,
      prev15m: null,
      prev30m: null,
    });
  });

  it('returns all prev fields null when position-4 is not an array', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [row(5950, 200, null as unknown as unknown[])],
    };
    expect(decodeStrikesWithHistory(payload)).toEqual([
      { strike: 5950, value: 200, prev5m: null, prev15m: null, prev30m: null },
    ]);
  });

  it('fills the missing slots with null when position-4 is shorter than 3', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [row(5950, 200, [-1200])],
    };
    expect(decodeStrikesWithHistory(payload)).toEqual([
      {
        strike: 5950,
        value: 200,
        prev5m: -1200,
        prev15m: null,
        prev30m: null,
      },
    ]);
  });

  it('maps null / NaN / undefined entries inside position-4 to null', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [row(5950, 200, [null, 'NaN', undefined])],
    };
    expect(decodeStrikesWithHistory(payload)).toEqual([
      { strike: 5950, value: 200, prev5m: null, prev15m: null, prev30m: null },
    ]);
  });

  it('propagates literal 0 in position-4 as 0 (not null)', () => {
    // Locks the null-vs-0 distinction: `Number(null)` is 0 and `0` is
    // a perfectly valid prior value. We must not coalesce them.
    const payload: GexbotStatePayload = {
      mini_contracts: [[5950, 100, 100, 200, [0, 0, 0], 0, null]],
    };
    expect(decodeStrikesWithHistory(payload)).toEqual([
      { strike: 5950, value: 200, prev5m: 0, prev15m: 0, prev30m: 0 },
    ]);
  });

  it('applies the same row-validity gates as decodeStrikes', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [
        [null, 0, 0, 100, [1, 2, 3], 0, null],
        [5950, 0, 0, null, [1, 2, 3], 0, null],
        row(5970, 200, [-1, -2, -3]),
      ],
    };
    expect(decodeStrikesWithHistory(payload)).toEqual([
      {
        strike: 5970,
        value: 200,
        prev5m: -1,
        prev15m: -2,
        prev30m: -3,
      },
    ]);
  });

  it('returns [] when mini_contracts is absent', () => {
    expect(decodeStrikesWithHistory({})).toEqual([]);
  });
});

// A `gexbot_api_capture.raw_response` is NOT NULL jsonb, and JSON `null` (or
// any other non-object value) satisfies that. Both decoders must read such a
// capture as "no strikes", not throw: a throw is a 500 from the panel
// endpoints and aborts the Periscope cron's whole run.
const NON_OBJECT_PAYLOADS: [string, unknown][] = [
  ['null', null],
  ['undefined', undefined],
  ['a string', 'oops'],
  ['an array', []],
  ['an empty object', {}],
  ['a non-array mini_contracts', { mini_contracts: 'oops' }],
];

describe.each([
  ['decodeStrikes', decodeStrikes],
  ['decodeStrikesWithHistory', decodeStrikesWithHistory],
])('%s on a malformed payload', (_name, decode) => {
  it.each(NON_OBJECT_PAYLOADS)('returns [] for %s', (_label, payload) => {
    expect(decode(payload)).toEqual([]);
  });
});

describe('decodeStrikeIvs', () => {
  it('lifts call IV (position 1) and put IV (position 2), strike unrounded', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [
        [632.5, 0.21, 0.24, 5, [], 0, null],
        [6310, 0.126, 0.137, 52.36, [51.41, 57.72, 30.76], 0, null],
      ],
    };
    expect(decodeStrikeIvs(payload)).toEqual([
      { strike: 632.5, callIv: 0.21, putIv: 0.24 },
      { strike: 6310, callIv: 0.126, putIv: 0.137 },
    ]);
  });

  it('maps a 0, negative, non-finite or missing IV to null', () => {
    // The vendor writes 0 where it has no quote (far-OTM puts below).
    const payload: GexbotStatePayload = {
      mini_contracts: [
        [6510, 0.426, 0, 0, [0, 0, 0], 0, null],
        [6000, null, 'x', 1, [], 0, null],
        [6005, -0.1, Number.NaN, 1, [], 0, null],
        [6010, undefined, Number.POSITIVE_INFINITY, 1, [], 0, null],
      ],
    };
    expect(decodeStrikeIvs(payload)).toEqual([
      { strike: 6510, callIv: 0.426, putIv: null },
      { strike: 6000, callIv: null, putIv: null },
      { strike: 6005, callIv: null, putIv: null },
      { strike: 6010, callIv: null, putIv: null },
    ]);
  });

  it('treats an IV above 10 (1000%) as absent', () => {
    // The vendor's own EOD files write such values as 0.
    const payload: GexbotStatePayload = {
      mini_contracts: [[6400, 10.01, 10, 1, [], 0, null]],
    };
    expect(decodeStrikeIvs(payload)).toEqual([
      { strike: 6400, callIv: null, putIv: 10 },
    ]);
  });

  it('keeps a row whose Greek (position 3) is null: IV does not need it', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [[6325, 0.11, 0.12, null, [], 0, null]],
    };
    expect(decodeStrikeIvs(payload)).toEqual([
      { strike: 6325, callIv: 0.11, putIv: 0.12 },
    ]);
  });

  it('drops non-array rows, rows shorter than 3 and rows with no usable strike', () => {
    const payload: GexbotStatePayload = {
      mini_contracts: [
        'nope' as unknown as unknown[],
        [6325, 0.11],
        [null, 0.11, 0.12, 1, [], 0, null],
        ['abc', 0.11, 0.12, 1, [], 0, null],
        [6330, 0.1, 0.1, 1, [], 0, null],
      ],
    };
    expect(decodeStrikeIvs(payload)).toEqual([
      { strike: 6330, callIv: 0.1, putIv: 0.1 },
    ]);
  });

  it('returns [] when mini_contracts is absent or not an array', () => {
    expect(decodeStrikeIvs({})).toEqual([]);
    expect(
      decodeStrikeIvs({ mini_contracts: 'x' as unknown as unknown[][] }),
    ).toEqual([]);
  });
});
