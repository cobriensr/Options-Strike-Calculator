import { describe, it, expect } from 'vitest';
import {
  computeMomentum,
  EMPTY_MOMENTUM,
  signalLabel,
  signalColor,
} from '../../utils/candle-momentum';
import type { SPXCandle } from '../../hooks/useGexTarget';

/** Helper: build a candle with the given open/close. Range = |high - low|. */
function candle(
  open: number,
  close: number,
  opts?: { high?: number; low?: number; datetime?: number },
): SPXCandle {
  const hi = opts?.high ?? Math.max(open, close) + 1;
  const lo = opts?.low ?? Math.min(open, close) - 1;
  return {
    open,
    close,
    high: hi,
    low: lo,
    volume: 1000,
    datetime: opts?.datetime ?? Date.now(),
  };
}

describe('computeMomentum', () => {
  it('returns EMPTY_MOMENTUM for < 2 candles', () => {
    expect(computeMomentum([])).toEqual(EMPTY_MOMENTUM);
    expect(computeMomentum([candle(100, 101)])).toEqual(EMPTY_MOMENTUM);
  });

  it('computes positive ROC when price rises', () => {
    const candles = [candle(100, 101), candle(101, 105)];
    const m = computeMomentum(candles);
    expect(m.roc1).toBe(4); // 105 - 101
    // roc3/roc5: not enough history → safeClose falls back to the OLDEST
    // available close (101), so they still reflect the move rather than 0.
    expect(m.roc3).toBe(4); // 105 - 101 (oldest)
    expect(m.roc5).toBe(4); // 105 - 101 (oldest)
  });

  describe('short-history ROC fallback', () => {
    it('roc3 reflects an upward move when fewer than 4 candles exist', () => {
      // Closes: [100, 105, 110] — a real +10 move over the available history.
      // Lookback of 3 exceeds history, so the oldest close (100) is used.
      const candles = [candle(99, 100), candle(100, 105), candle(105, 110)];
      const m = computeMomentum(candles);
      expect(m.roc3).toBe(10); // 110 (latest) - 100 (oldest), NOT 0
    });

    it('roc3 reflects a downward move when fewer than 4 candles exist', () => {
      // Closes: [110, 105, 100] — a real -10 move.
      const candles = [candle(111, 110), candle(110, 105), candle(105, 100)];
      const m = computeMomentum(candles);
      expect(m.roc3).toBe(-10); // 100 (latest) - 110 (oldest)
    });

    it('roc5 reflects an upward move when fewer than 6 candles exist', () => {
      // Closes: [100, 102, 104, 108] — lookback of 5 exceeds the 4 candles,
      // so the oldest close (100) anchors the ROC.
      const candles = [
        candle(99, 100),
        candle(100, 102),
        candle(102, 104),
        candle(104, 108),
      ];
      const m = computeMomentum(candles);
      expect(m.roc5).toBe(8); // 108 (latest) - 100 (oldest), NOT 0
    });
  });

  it('computes negative ROC when price falls', () => {
    const candles = [candle(105, 104), candle(104, 100)];
    const m = computeMomentum(candles);
    expect(m.roc1).toBe(-4); // 100 - 104
  });

  it('roc3/roc5 use the exact lookback close when full history exists', () => {
    // 6 candles, closes: [100, 101, 103, 106, 110, 115].
    // With full history, roc3 = close[-1] - close[-4], roc5 = close[-1] - close[-6].
    const candles = [
      candle(99, 100), // close[-6]
      candle(100, 101), // close[-5]
      candle(101, 103), // close[-4]
      candle(103, 106), // close[-3]
      candle(106, 110), // close[-2]
      candle(110, 115), // close[-1]
    ];
    const m = computeMomentum(candles);
    expect(m.roc1).toBe(5); // 115 - 110
    expect(m.roc3).toBe(12); // 115 - 103 (exact 4th-from-end, not oldest 100)
    expect(m.roc5).toBe(15); // 115 - 100 (6th-from-end == oldest here)
  });

  describe('streak detection', () => {
    it('counts consecutive green candles as positive streak', () => {
      const candles = [candle(100, 102), candle(102, 104), candle(104, 106)];
      const m = computeMomentum(candles);
      expect(m.streak).toBe(3);
    });

    it('counts consecutive red candles as negative streak', () => {
      const candles = [candle(106, 104), candle(104, 102), candle(102, 100)];
      const m = computeMomentum(candles);
      expect(m.streak).toBe(-3);
    });

    it('breaks streak on direction change', () => {
      const candles = [
        candle(100, 102), // green
        candle(102, 100), // red
        candle(100, 98), // red
      ];
      const m = computeMomentum(candles);
      expect(m.streak).toBe(-2);
    });

    it('breaks streak on doji (close === open)', () => {
      const candles = [
        candle(100, 102),
        candle(102, 102), // doji
        candle(102, 104),
      ];
      const m = computeMomentum(candles);
      expect(m.streak).toBe(1); // only the last green counts
    });

    // With a doji as the latest candle there is no streak, so the side comes
    // from the sign of roc3 alone.
    it.each([
      [
        'up',
        [
          candle(100, 101),
          candle(101, 103),
          candle(103, 104),
          candle(104, 104),
        ],
        3,
        'drift-up',
      ],
      [
        'down',
        [
          candle(105, 104),
          candle(104, 102),
          candle(102, 101),
          candle(101, 101),
        ],
        -3,
        'drift-down',
      ],
      ['flat', [candle(100, 101), candle(101, 101)], 0, 'flat'],
    ] as const)(
      'has no streak when the latest candle is a doji (%s)',
      (_label, candles, roc3, signal) => {
        const m = computeMomentum([...candles]);
        expect(m.streak).toBe(0);
        expect(m.roc3).toBe(roc3);
        expect(m.signal).toBe(signal);
      },
    );
  });

  // The candles come from the SPX candle feed; a missing entry (a hole in the
  // array, cast in here) must not throw or poison the numbers.
  describe('a candle missing from the history', () => {
    const holes = (candles: Array<SPXCandle | undefined>): SPXCandle[] =>
      candles as unknown as SPXCandle[];

    it('ends the streak at the hole', () => {
      const m = computeMomentum(
        holes([candle(100, 102), undefined, candle(104, 106)]),
      );
      expect(m.streak).toBe(1);
      // The hole is skipped by the lookback too: roc1 reads the oldest close.
      expect(m.roc1).toBe(106 - 102);
    });

    it('averages the previous range window over the candles that exist', () => {
      // Previous window (indices 0-4): three holes, then ranges 3 and 5.
      // Current window: five candles of range 2.
      const flat = (i: number) =>
        candle(100 + i, 101 + i, { high: 102 + i, low: 100 + i });
      const m = computeMomentum(
        holes([
          undefined,
          undefined,
          undefined,
          candle(100, 101, { high: 103, low: 100 }),
          candle(100, 101, { high: 105, low: 100 }),
          flat(0),
          flat(1),
          flat(2),
          flat(3),
          flat(4),
        ]),
      );
      expect(m.avgRangePrev).toBe(4); // (3 + 5) / 2
      expect(m.avgRange).toBe(2);
      expect(m.rangeExpanding).toBe(false);
    });

    it('reads a previous window with no candles at all as 0, and roc5 against a 0 close', () => {
      const flat = (i: number) =>
        candle(100 + i, 101 + i, { high: 102 + i, low: 100 + i });
      const m = computeMomentum(
        holes([
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          flat(0),
          flat(1),
          flat(2),
          flat(3),
          flat(4),
        ]),
      );
      expect(m.avgRangePrev).toBe(0);
      expect(m.rangeExpanding).toBe(false);
      // Both the 6th-last candle and the oldest are missing: close 0.
      expect(m.roc5).toBe(105);
    });
  });

  describe('range expansion', () => {
    it('detects expanding ranges', () => {
      // Previous window: 5 candles with range 2 (high-low)
      const narrow = Array.from({ length: 5 }, (_, i) =>
        candle(100 + i, 101 + i, { high: 102 + i, low: 100 + i }),
      );
      // Current window: 5 candles with range 5 (> 2 * 1.2 = 2.4)
      const wide = Array.from({ length: 5 }, (_, i) =>
        candle(100 + i, 103 + i, { high: 105 + i, low: 100 + i }),
      );
      const m = computeMomentum([...narrow, ...wide]);
      expect(m.rangeExpanding).toBe(true);
    });

    it('does not flag contracting ranges', () => {
      // Previous window: wide ranges
      const wide = Array.from({ length: 5 }, (_, i) =>
        candle(100 + i, 103 + i, { high: 105 + i, low: 100 + i }),
      );
      // Current window: narrow ranges
      const narrow = Array.from({ length: 5 }, (_, i) =>
        candle(100 + i, 101 + i, { high: 102 + i, low: 100 + i }),
      );
      const m = computeMomentum([...wide, ...narrow]);
      expect(m.rangeExpanding).toBe(false);
    });
  });

  describe('acceleration', () => {
    it('is positive when ROC is increasing', () => {
      // c0: close=100, c1: close=101 (roc1=+1), c2: close=104 (roc1=+3)
      const candles = [candle(99, 100), candle(100, 101), candle(101, 104)];
      const m = computeMomentum(candles);
      // roc1 = 104-101 = 3, prevRoc1 = 101-100 = 1, acceleration = 2
      expect(m.acceleration).toBe(2);
    });

    it('is negative when ROC is decreasing', () => {
      // c0: close=100, c1: close=104 (roc1=+4), c2: close=105 (roc1=+1)
      const candles = [candle(99, 100), candle(100, 104), candle(104, 105)];
      const m = computeMomentum(candles);
      // roc1 = 105-104 = 1, prevRoc1 = 104-100 = 4, acceleration = -3
      expect(m.acceleration).toBe(-3);
    });
  });

  describe('signal classification', () => {
    it('classifies surge-down with 3+ red candles and expanding ranges', () => {
      // 5 narrow candles (previous range window — range = 3 each)
      const prev = Array.from({ length: 5 }, (_, i) =>
        candle(100 - i, 99 - i, { high: 101 - i, low: 98 - i }),
      );
      // 5 red candles with wider ranges (fills current RANGE_WINDOW — range = 8+ each)
      const surge = [
        candle(95, 92, { high: 96, low: 88 }),
        candle(92, 88, { high: 93, low: 85 }),
        candle(88, 84, { high: 89, low: 81 }),
        candle(84, 80, { high: 85, low: 77 }),
        candle(80, 75, { high: 81, low: 72 }),
      ];
      const m = computeMomentum([...prev, ...surge]);
      expect(m.signal).toBe('surge-down');
      expect(m.streak).toBeLessThanOrEqual(-3);
      expect(m.rangeExpanding).toBe(true);
    });

    it('classifies drift-up with 2 green candles', () => {
      // roc3 stays under the 2-pt ROC threshold, so only the streak of 2
      // makes this a drift.
      const candles = [
        candle(100, 99), // red (breaks any prior streak)
        candle(99, 99.5),
        candle(99.5, 100),
      ];
      const m = computeMomentum(candles);
      expect(m.streak).toBe(2);
      expect(Math.abs(m.roc3)).toBeLessThan(2);
      expect(m.signal).toBe('drift-up');
    });

    it('classifies flat with no streak and small ROC', () => {
      const candles = [
        candle(100, 101), // green
        candle(101, 100), // red — breaks streak
      ];
      const m = computeMomentum(candles);
      expect(m.signal).toBe('flat');
    });
  });

  describe('signal and expansion thresholds', () => {
    /** A bar whose range is exactly `range`: the wicks split what the body leaves. */
    function bar(open: number, close: number, range: number): SPXCandle {
      const pad = (range - Math.abs(close - open)) / 2;
      return candle(open, close, {
        high: Math.max(open, close) + pad,
        low: Math.min(open, close) - pad,
      });
    }

    /**
     * Ten 0.5-pt-body bars: a previous window alternating up and down at
     * `prevRange`, then a current window of `curRange` bars that ends in
     * `tail` bars running `dir` (1 = up, -1 = down), preceded by bars the
     * other way so the streak is exactly `tail`.
     */
    function windowed(
      prevRange: number,
      curRange: number,
      tail: number,
      dir: 1 | -1 = 1,
    ): SPXCandle[] {
      const out: SPXCandle[] = [];
      let p = 100;
      const push = (up: boolean, range: number) => {
        const close = up ? p + 0.5 : p - 0.5;
        out.push(bar(p, close, range));
        p = close;
      };
      for (let i = 0; i < 5; i++) push(i % 2 === 0, prevRange);
      for (let i = 0; i < 5; i++) {
        const inTail = i >= 5 - tail;
        push(inTail === (dir === 1), curRange);
      }
      return out;
    }

    // prevRange 5 -> the expansion line is 5 * 1.2 = 6: 6 is not past it.
    it.each([
      ['3 up bars, ranges 1.3x the previous window', 5, 6.5, 3, 1, 'surge-up'],
      ['4 up bars, ranges 1.3x the previous window', 5, 6.5, 4, 1, 'surge-up'],
      [
        '3 down bars, ranges 1.3x the previous window',
        5,
        6.5,
        3,
        -1,
        'surge-down',
      ],
      [
        '2 up bars with expanding ranges is only a drift',
        5,
        6.5,
        2,
        1,
        'drift-up',
      ],
      [
        '2 down bars with expanding ranges is only a drift',
        5,
        6.5,
        2,
        -1,
        'drift-down',
      ],
      [
        '3 up bars, ranges exactly 1.2x (not past the line)',
        5,
        6,
        3,
        1,
        'drift-up',
      ],
      ['3 up bars, contracting ranges', 5, 4, 3, 1, 'drift-up'],
      ['3 down bars, contracting ranges', 5, 4, 3, -1, 'drift-down'],
      ['2 up bars, level ranges', 5, 5, 2, 1, 'drift-up'],
      ['1 up bar, level ranges', 5, 5, 1, 1, 'flat'],
      ['1 down bar, level ranges', 5, 5, 1, -1, 'flat'],
    ] as const)(
      '%s -> %s',
      (_label, prevRange, curRange, tail, dir, signal) => {
        const m = computeMomentum(windowed(prevRange, curRange, tail, dir));

        expect(m.streak).toBe(tail * dir);
        expect(m.signal).toBe(signal);
      },
    );

    it.each([
      ['exactly 1.2x the previous window', 6, false],
      ['just over 1.2x', 6.5, true],
      ['1.3x, between the 1.2 line and a 1.5 line', 6.5, true],
      ['level', 5, false],
      ['contracting', 4, false],
    ] as const)(
      'range expansion for a current window %s',
      (_label, curRange, expanding) => {
        const m = computeMomentum(windowed(5, curRange, 3));

        expect(m.avgRangePrev).toBe(5);
        expect(m.avgRange).toBe(curRange);
        expect(m.rangeExpanding).toBe(expanding);
      },
    );

    it('does not read expansion when the previous window has no range at all', () => {
      const m = computeMomentum(windowed(0, 6.5, 3));

      expect(m.avgRangePrev).toBe(0);
      expect(m.rangeExpanding).toBe(false);
      expect(m.signal).toBe('drift-up');
    });

    // A doji latest bar means no streak, so the signal comes from the 3-bar
    // ROC alone: 2 pts is a drift in the sign's direction, less is flat.
    it.each([
      [2, 'drift-up'],
      [-2, 'drift-down'],
      [1.5, 'flat'],
      [-1.5, 'flat'],
    ] as const)('roc3 of %s with a doji latest bar is %s', (roc3, signal) => {
      const m = computeMomentum([
        candle(100, 100 - roc3),
        candle(100, 100),
        candle(100, 100),
        candle(100, 100),
      ]);

      expect(m.streak).toBe(0);
      expect(m.roc3).toBe(roc3);
      expect(m.signal).toBe(signal);
    });
  });
});

describe('signalLabel', () => {
  it('returns correct labels', () => {
    expect(signalLabel('surge-up')).toContain('SURGE');
    expect(signalLabel('surge-down')).toContain('SURGE');
    expect(signalLabel('drift-up')).toContain('DRIFT');
    expect(signalLabel('flat')).toBe('FLAT');
  });

  it.each([
    ['surge-up', 'SURGE ▲'],
    ['drift-up', 'DRIFT ▲'],
    ['flat', 'FLAT'],
    ['drift-down', 'DRIFT ▼'],
    ['surge-down', 'SURGE ▼'],
  ] as const)('labels %s as %s', (signal, label) => {
    expect(signalLabel(signal)).toBe(label);
  });
});

describe('signalColor', () => {
  it('returns green-ish for up signals', () => {
    expect(signalColor('surge-up')).toBe('#00e676');
    expect(signalColor('drift-up')).toBe('#69f0ae');
  });

  it('returns red-ish for down signals', () => {
    expect(signalColor('surge-down')).toBe('#ff5252');
    expect(signalColor('drift-down')).toBe('#ff8a80');
  });

  it('returns a neutral white for flat', () => {
    expect(signalColor('flat')).toBe('rgba(255,255,255,0.5)');
  });
});
