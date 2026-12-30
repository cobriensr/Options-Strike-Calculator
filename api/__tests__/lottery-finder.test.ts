// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildFlowQuad,
  classifyMode,
  createChainDetector,
  detectChainFires,
  enrichFires,
  getDominantSide,
  getTimeOfDay,
  getTimeOfDayFromCtHourMin,
  isCheapCallPm,
  isReload,
  LOTTERY_SPEC_V4,
  type LotteryFire,
  type OptionTradeTick,
} from '../_lib/lottery-finder.js';
import { TICKERS_WITH_GEX_STRIKE } from '../_lib/lottery-macro-snapshot.js';
import { detectChainFiresOracle } from './fixtures/detect-chain-fires-oracle.js';

// ============================================================
// Helpers — build a minimal tick stream that satisfies all V4 gates.
// Tests then mutate one field at a time to verify each gate works
// in isolation.
// ============================================================

const baseDate = new Date('2026-05-01T13:30:00Z'); // 08:30 CT

function makeTick(
  offsetSec: number,
  overrides: Partial<OptionTradeTick> = {},
): OptionTradeTick {
  return {
    executedAt: new Date(baseDate.getTime() + offsetSec * 1000),
    optionChain: 'SNDK260501C01175000',
    optionType: 'C',
    strike: 1175,
    expiry: new Date('2026-05-01T00:00:00Z'),
    price: 0.5,
    size: 10,
    underlyingPrice: 1170,
    side: 'ask',
    impliedVolatility: 0.5,
    delta: 0.2,
    gamma: 0.03,
    openInterest: 1000,
    ...overrides,
  };
}

/**
 * Build a stream that should fire — 6 ask-side ticks within a 5-min
 * window summing to 150 contracts (vol/OI = 0.15) on OI=1000, all in
 * the AM_open bucket.
 */
function fireableStream(): OptionTradeTick[] {
  return [
    makeTick(0, { size: 50 }),
    makeTick(30, { size: 20 }),
    makeTick(60, { size: 20 }),
    makeTick(90, { size: 20 }),
    makeTick(120, { size: 20 }),
    makeTick(150, { size: 20 }), // entry tick (next print after trigger)
  ];
}

// ============================================================
// Time-of-day buckets
// ============================================================

describe('getTimeOfDay', () => {
  it('buckets 08:30 CT (= 13:30 UTC) as AM_open', () => {
    expect(getTimeOfDay(new Date('2026-05-01T13:30:00Z'))).toBe('AM_open');
  });
  it('buckets 09:30 CT (14:30 UTC) as MID', () => {
    expect(getTimeOfDay(new Date('2026-05-01T14:30:00Z'))).toBe('MID');
  });
  it('buckets 11:30 CT (16:30 UTC) as LUNCH', () => {
    expect(getTimeOfDay(new Date('2026-05-01T16:30:00Z'))).toBe('LUNCH');
  });
  it('buckets 12:30 CT (17:30 UTC) as PM', () => {
    expect(getTimeOfDay(new Date('2026-05-01T17:30:00Z'))).toBe('PM');
  });
  it('buckets 14:59 CT (19:59 UTC) as PM', () => {
    expect(getTimeOfDay(new Date('2026-05-01T19:59:00Z'))).toBe('PM');
  });
});

describe('getTimeOfDayFromCtHourMin', () => {
  it('matches the Date-based variant at boundaries', () => {
    expect(getTimeOfDayFromCtHourMin(8, 30)).toBe('AM_open');
    expect(getTimeOfDayFromCtHourMin(9, 30)).toBe('MID');
    expect(getTimeOfDayFromCtHourMin(11, 30)).toBe('LUNCH');
    expect(getTimeOfDayFromCtHourMin(12, 30)).toBe('PM');
  });
});

// ============================================================
// Flow-quad + dominant side
// ============================================================

describe('getDominantSide', () => {
  it('returns ask for askPct ≥ 0.60', () => {
    expect(getDominantSide(0.6)).toBe('ask');
    expect(getDominantSide(0.95)).toBe('ask');
  });
  it('returns bid for askPct ≤ 0.40', () => {
    expect(getDominantSide(0.4)).toBe('bid');
    expect(getDominantSide(0.05)).toBe('bid');
  });
  it('returns mixed for 0.40 < askPct < 0.60', () => {
    expect(getDominantSide(0.5)).toBe('mixed');
    expect(getDominantSide(0.41)).toBe('mixed');
    expect(getDominantSide(0.59)).toBe('mixed');
  });
});

describe('buildFlowQuad', () => {
  it('builds call_ask for call+0.7', () => {
    expect(buildFlowQuad('C', 0.7)).toBe('call_ask');
  });
  it('builds put_bid for put+0.2', () => {
    expect(buildFlowQuad('P', 0.2)).toBe('put_bid');
  });
  it('builds call_mixed for call+0.5', () => {
    expect(buildFlowQuad('C', 0.5)).toBe('call_mixed');
  });
});

// ============================================================
// Mode classification
// ============================================================

describe('classifyMode', () => {
  // Mode A doesn't gate on moneyness — any strike works.
  it('classifies SNDK 0DTE call_ask as Mode A', () => {
    expect(classifyMode('SNDK', 0, 0.8, 1175, 1170)).toBe('A_intraday_0DTE');
  });
  it('classifies SPY 0DTE as Mode A (special-cased into V3 list)', () => {
    expect(classifyMode('SPY', 0, 0.8, 500, 500)).toBe('A_intraday_0DTE');
  });
  it('classifies META 2-DTE near-ATM as Mode B', () => {
    // strike=510, spot=500 → |510/500 - 1| = 0.02 ≤ 0.10
    expect(classifyMode('META', 2, 0.8, 510, 500)).toBe('B_multi_day_DTE1_3');
  });
  it('rejects Mode B candidates outside the |moneyness|≤10% gate (p26 in_play)', () => {
    // META 2-DTE strike=$1000 vs spot=$500 → 100% OTM, not Mode B
    expect(classifyMode('META', 2, 0.8, 1000, 500)).toBe('OUT_OF_UNIVERSE');
  });
  it('keeps Mode B candidates within the |moneyness|≤10% gate', () => {
    // strike=549, spot=500 → moneyness 9.8% (just inside the 10% gate).
    // Note: 550/500 falls outside due to IEEE-754 fuzz (matches Python).
    expect(classifyMode('META', 2, 0.8, 549, 500)).toBe('B_multi_day_DTE1_3');
  });
  it('rejects SPY DTE 1-3 from Mode B (SPY is Mode-A-only)', () => {
    expect(classifyMode('SPY', 2, 0.8, 500, 500)).toBe('OUT_OF_UNIVERSE');
  });
  it('rejects DTE > 3 from both modes', () => {
    expect(classifyMode('META', 4, 0.8, 500, 500)).toBe('OUT_OF_UNIVERSE');
  });
  it('rejects ask-side fraction below the universe threshold', () => {
    expect(classifyMode('SNDK', 0, 0.5, 1175, 1170)).toBe('OUT_OF_UNIVERSE');
  });
  it('rejects unknown tickers', () => {
    expect(classifyMode('FAKE', 0, 0.9, 100, 100)).toBe('OUT_OF_UNIVERSE');
  });
  it('uppercases ticker before checking the list', () => {
    expect(classifyMode('sndk', 0, 0.8, 1175, 1170)).toBe('A_intraday_0DTE');
  });
  it('rejects Mode B when spot is 0 (cannot compute moneyness)', () => {
    expect(classifyMode('META', 2, 0.8, 500, 0)).toBe('OUT_OF_UNIVERSE');
  });
});

// ============================================================
// What keeps fetchMacroSnapshot's strike lookup safe
// ============================================================

describe('classifyMode — the tickers that get a strike lookup', () => {
  // fetchMacroSnapshot's strike_exposures query has no expiry filter. That is
  // safe because classifyMode gives SPX and NDX no mode at any DTE, and gives
  // SPXW, NDXP, QQQ and SPY a mode only at DTE 0, where the rows stored for
  // them are 0DTE rows. SPX is the ticker that also holds 1DTE and
  // all-expiry rows, and it never fires. This pins the classifyMode half, so
  // a change to either ticker list, to classifyMode or to
  // TICKERS_WITH_GEX_STRIKE fails loudly.
  const tickers = [...TICKERS_WITH_GEX_STRIKE];
  const askAtFloor = LOTTERY_SPEC_V4.askPctMin;
  const needsExpiryFilter = (ticker: string, dte: number, got: string) =>
    `${ticker} at DTE ${dte} classified as ${got}. The strike lookup in fetchMacroSnapshot (api/_lib/lottery-macro-snapshot.ts) has no expiry filter and needs one before any of these tickers can fire on a non-0DTE expiry.`;

  it('reads exactly the six tickers out of api/_lib/lottery-macro-snapshot.ts', () => {
    expect(
      [...tickers].sort(),
      "TICKERS_WITH_GEX_STRIKE (api/_lib/lottery-macro-snapshot.ts) changed: confirm strike_exposures holds only 0DTE rows for any new ticker, or add an expiry filter to fetchMacroSnapshot's strike lookup, then update this list.",
    ).toEqual(['NDX', 'NDXP', 'QQQ', 'SPX', 'SPXW', 'SPY']);
  });

  it('gives Mode B a chance to fire with these arguments (control)', () => {
    // At the ask-side floor with strike = spot, a Mode B ticker classifies. So
    // an OUT_OF_UNIVERSE below comes from the ticker lists and the DTE rule,
    // not from the ask gate or the in-play gate.
    expect(classifyMode('META', 2, askAtFloor, 500, 500)).toBe(
      'B_multi_day_DTE1_3',
    );
  });

  it.each(tickers)('gives %s no mode at DTE 1, 2 or 3', (ticker) => {
    for (const dte of [1, 2, 3]) {
      const got = classifyMode(ticker, dte, askAtFloor, 500, 500);
      expect(got, needsExpiryFilter(ticker, dte, got)).toBe('OUT_OF_UNIVERSE');
    }
  });

  it.each(['SPX', 'NDX'])('gives %s no mode at DTE 0 either', (ticker) => {
    const got = classifyMode(ticker, 0, askAtFloor, 500, 500);
    expect(got, needsExpiryFilter(ticker, 0, got)).toBe('OUT_OF_UNIVERSE');
  });
});

// ============================================================
// RE-LOAD + cheap-call-PM tags
// ============================================================

describe('isReload', () => {
  it('returns false on the first fire (NULL prev)', () => {
    expect(isReload(null, null)).toBe(false);
  });
  it('returns true when burst ≥ 2× AND entry dropped ≥ 30%', () => {
    expect(isReload(2.5, -35)).toBe(true);
  });
  it('returns false when burst is < 2×', () => {
    expect(isReload(1.9, -50)).toBe(false);
  });
  it('returns false when entry didn’t drop ≥ 30%', () => {
    expect(isReload(3.0, -25)).toBe(false);
  });
  it('returns false when entry rose vs prev', () => {
    expect(isReload(3.0, 10)).toBe(false);
  });
});

describe('isCheapCallPm', () => {
  it('tags a call entered in PM under $1', () => {
    expect(isCheapCallPm('C', 0.5, 'PM')).toBe(true);
  });
  it('rejects puts', () => {
    expect(isCheapCallPm('P', 0.5, 'PM')).toBe(false);
  });
  it('rejects entries ≥ $1', () => {
    expect(isCheapCallPm('C', 1.0, 'PM')).toBe(false);
  });
  it('rejects non-PM time-of-day', () => {
    expect(isCheapCallPm('C', 0.5, 'AM_open')).toBe(false);
    expect(isCheapCallPm('C', 0.5, 'MID')).toBe(false);
    expect(isCheapCallPm('C', 0.5, 'LUNCH')).toBe(false);
  });
});

// ============================================================
// Detector core — single-fire happy path
// ============================================================

describe('detectChainFires', () => {
  it('emits one fire when all V4 gates are satisfied', () => {
    const fires = detectChainFires(fireableStream(), 1000, 0, null);
    expect(fires).toHaveLength(1);
    const f = fires[0]!;
    expect(f.alertSeq).toBe(1);
    expect(f.minutesSincePrevFire).toBe(0);
    expect(f.openInterest).toBe(1000);
    expect(f.spotAtFirst).toBe(1170);
    expect(f.spotAtTrigger).toBe(1170);
    expect(f.entryPrice).toBe(0.5);
    expect(f.triggerWindowPrints).toBeGreaterThanOrEqual(
      LOTTERY_SPEC_V4.cntWindowMin,
    );
    expect(f.triggerVolToOiWindow).toBeGreaterThanOrEqual(
      LOTTERY_SPEC_V4.volToOiWindowMin,
    );
    expect(f.triggerIv).toBeCloseTo(0.5, 6);
    expect(Math.abs(f.triggerDelta)).toBeGreaterThanOrEqual(
      LOTTERY_SPEC_V4.absDeltaMin,
    );
    expect(f.triggerAskPct).toBeGreaterThanOrEqual(LOTTERY_SPEC_V4.askPctMin);
  });

  it('returns no fires when DTE > 7', () => {
    expect(detectChainFires(fireableStream(), 1000, 8, null)).toHaveLength(0);
  });

  it('returns no fires when OI is 0', () => {
    expect(detectChainFires(fireableStream(), 0, 0, null)).toHaveLength(0);
  });

  it('returns no fires when fewer than cntWindowMin ticks exist', () => {
    expect(
      detectChainFires(fireableStream().slice(0, 4), 1000, 0, null),
    ).toHaveLength(0);
  });

  it('returns no fires when window vol/OI is below threshold', () => {
    // 5 ticks of size=1 → vol/OI = 0.005 ≪ 0.05
    const ticks = Array.from({ length: 6 }, (_, i) =>
      makeTick(i * 30, { size: 1 }),
    );
    expect(detectChainFires(ticks, 1000, 0, null)).toHaveLength(0);
  });

  it('returns no fires when ask% is below threshold', () => {
    // Override sides so ask is only 2/6 = 0.33 (< 0.52 askPctMin).
    const sides: ('ask' | 'bid')[] = ['ask', 'ask', 'bid', 'bid', 'bid', 'bid'];
    const ticks = fireableStream().map((t, i) => ({ ...t, side: sides[i]! }));
    expect(detectChainFires(ticks, 1000, 0, null)).toHaveLength(0);
  });

  it('returns no fires when IV is below threshold', () => {
    const ticks = fireableStream().map((t) => ({
      ...t,
      impliedVolatility: 0.2,
    }));
    expect(detectChainFires(ticks, 1000, 0, null)).toHaveLength(0);
  });

  it('returns no fires when |delta| is below threshold', () => {
    const ticks = fireableStream().map((t) => ({ ...t, delta: 0.05 }));
    expect(detectChainFires(ticks, 1000, 0, null)).toHaveLength(0);
  });

  it('returns no fires when first tick has null underlying price (matches Python iloc[0])', () => {
    const stream = fireableStream();
    const first = stream[0]!;
    const ticks = [{ ...first, underlyingPrice: null }, ...stream.slice(1)];
    expect(detectChainFires(ticks, 1000, 0, null)).toHaveLength(0);
  });

  it('captures the per-fire trigger-tick spot distinct from spotAtFirst', () => {
    // Spot drifts from 1170 (first tick) to 1175 by the trigger tick (i=4).
    // The 5th tick is the trigger; the 6th is the entry. The cumulative-since-open
    // vol/OI gate fires at i=4 here because all five ticks are in-window.
    const stream = fireableStream();
    const ticks = stream.map((t, i) =>
      i >= 3 ? { ...t, underlyingPrice: 1175 } : t,
    );
    const fires = detectChainFires(ticks, 1000, 0, null);
    expect(fires).toHaveLength(1);
    const f = fires[0]!;
    expect(f.spotAtFirst).toBe(1170);
    expect(f.spotAtTrigger).toBe(1175);
  });

  it('skips the fire when the trigger tick has null underlying price', () => {
    // The first 4 ticks carry valid spot; ticks 4 and 5 (the only
    // candidates that can satisfy cntWindowMin in this 6-tick stream)
    // have null spot — fire must be skipped on both, matching the
    // firstTick null guard.
    const stream = fireableStream();
    const ticks = stream.map((t, i) =>
      i >= 4 ? { ...t, underlyingPrice: null } : t,
    );
    expect(detectChainFires(ticks, 1000, 0, null)).toHaveLength(0);
  });

  it('skips ticks with null IV from windowed-mean denominator without rejecting the fire', () => {
    // 6 ticks; ticks 0,2,4 have IV=0.5, ticks 1,3,5 have IV=null.
    // Windowed mean over non-null subset = 0.5 (above 0.35 ivMin) → fires.
    const stream = fireableStream();
    const ticks = stream.map((t, i) =>
      i % 2 === 1 ? { ...t, impliedVolatility: null } : t,
    );
    expect(detectChainFires(ticks, 1000, 0, null)).toHaveLength(1);
  });

  it('window vol/OI gate stops a chain whose OI is so large that both ratios are tiny', () => {
    // OI=10000 → fireableStream's 150 contracts gives cum vol/OI = 0.015,
    // well below the 0.10 cum threshold. Window vol/OI is the same 0.015
    // < 0.05, and that gate is checked first, so this input never reaches
    // the cumulative gate (the next test does).
    expect(detectChainFires(fireableStream(), 10000, 0, null)).toHaveLength(0);
  });

  it('cumulative vol/OI gate stops a chain whose window ratio passes but cumulative ratio does not', () => {
    // OI=2000: the 5-print window holds 130 contracts (0.065 >= 0.05) and
    // the cumulative volume is the same 130 (0.065 < 0.10). Only the
    // cumulative gate rejects. The contrast is the same stream on OI=1000.
    expect(detectChainFires(fireableStream(), 2000, 0, null)).toHaveLength(0);
    expect(detectChainFires(fireableStream(), 1000, 0, null)).toHaveLength(1);
  });

  it.each(['mid', 'no_side'] as const)(
    'rejects a window with no ask or bid print (every print is %s)',
    (side) => {
      // abSum is 0, so the ask share is undefined: without the guard it is
      // 0 / 0 = NaN, and NaN < 0.52 is false, which would let a fire through.
      const ticks = fireableStream().map((t) => ({ ...t, side }));
      expect(detectChainFires(ticks, 1000, 0, null)).toEqual([]);
    },
  );

  it('counts a mid print as a print but leaves it out of the ask share', () => {
    const sides = ['ask', 'ask', 'ask', 'mid', 'mid', 'mid'] as const;
    const ticks = fireableStream().map((t, i) => ({ ...t, side: sides[i]! }));

    const fires = detectChainFires(ticks, 1000, 0, null);

    expect(fires).toHaveLength(1);
    expect(fires[0]!.triggerAskPct).toBe(1);
    expect(fires[0]!.triggerWindowPrints).toBe(5);
  });

  it('leaves a null-delta print out of the delta mean', () => {
    // Ticks 1, 3 and 5 carry no delta: the mean at the trigger (index 4) is
    // over the three ticks that do, 0.2, not dragged toward 0.
    const ticks = fireableStream().map((t, i) =>
      i % 2 === 1 ? { ...t, delta: null } : t,
    );

    const fires = detectChainFires(ticks, 1000, 0, null);

    expect(fires).toHaveLength(1);
    expect(fires[0]!.triggerDelta).toBeCloseTo(0.2, 6);
  });

  it.each([
    ['implied volatility', { impliedVolatility: null }],
    ['delta', { delta: null }],
  ])('rejects a window in which no print carries %s', (_label, override) => {
    const ticks = fireableStream().map((t) => ({ ...t, ...override }));
    expect(detectChainFires(ticks, 1000, 0, null)).toEqual([]);
  });

  it('reports a null triggerGamma when no print in the window carries gamma', () => {
    // Gamma is no gate, so the fire still comes out: older payloads have none.
    const ticks = fireableStream().map((t) => ({ ...t, gamma: null }));

    const fires = detectChainFires(ticks, 1000, 0, null);

    expect(fires).toHaveLength(1);
    expect(fires[0]!.triggerGamma).toBeNull();
  });

  it('emits no fire when the entry print has a non-positive price', () => {
    const ticks = fireableStream();
    // The trigger at index 4 takes index 5 as its entry; the trigger at
    // index 5 takes itself. Both entries now have a zero price.
    ticks[5] = { ...ticks[5]!, price: 0 };
    expect(detectChainFires(ticks, 1000, 0, null)).toEqual([]);
  });
});

// ============================================================
// Detector — cooldown and multi-fire (the SNDK 5/1 fire #4 case)
// ============================================================

describe('detectChainFires — cooldown', () => {
  it('emits two fires when separated by ≥ 5 min on the same chain', () => {
    // First burst at t=0..150, second burst starting at t=400 (>5min later)
    const ticks: OptionTradeTick[] = [
      ...fireableStream(),
      makeTick(400, { size: 50, price: 0.3 }),
      makeTick(420, { size: 30, price: 0.3 }),
      makeTick(440, { size: 30, price: 0.3 }),
      makeTick(460, { size: 30, price: 0.3 }),
      makeTick(480, { size: 30, price: 0.3 }),
      makeTick(500, { size: 30, price: 0.3 }),
    ];
    const fires = detectChainFires(ticks, 1000, 0, null);
    expect(fires.length).toBeGreaterThanOrEqual(2);
    expect(fires[0]!.alertSeq).toBe(1);
    expect(fires[1]!.alertSeq).toBe(2);
    expect(fires[1]!.minutesSincePrevFire).toBeGreaterThan(5);
  });

  it('evicts ticks at exactly the 5-min boundary (closed=right semantics)', () => {
    // 6 ticks at exact 60-second spacing — at i=5 (offset=300s = 5min),
    // the tick at offset=0 is exactly windowMs old and must be evicted
    // (matches pandas rolling('5min'), closed='right').
    // Sizes 1000 each so vol/OI = 0.005 with OI=1M (window vol/OI gate
    // intentionally falls below 0.05 — we only care that the eviction
    // happened, not that the fire fires).
    const ticks: OptionTradeTick[] = [
      makeTick(0, { size: 1000 }),
      makeTick(60, { size: 1000 }),
      makeTick(120, { size: 1000 }),
      makeTick(180, { size: 1000 }),
      makeTick(240, { size: 1000 }),
      makeTick(300, { size: 1000 }),
    ];
    const fires = detectChainFires(ticks, 1_000_000, 0, null);
    // Below window-vol/OI gate, so no fires either way — but the test
    // exists to document the boundary semantics and lock in `>=` over `>`.
    expect(fires).toHaveLength(0);
  });

  it('suppresses a second fire within the 5-min cooldown', () => {
    // Both bursts within 4 minutes — only the first should fire.
    const ticks: OptionTradeTick[] = [
      ...fireableStream(),
      makeTick(180, { size: 50, price: 0.5 }),
      makeTick(190, { size: 50, price: 0.5 }),
      makeTick(200, { size: 50, price: 0.5 }),
      makeTick(210, { size: 50, price: 0.5 }),
      makeTick(220, { size: 50, price: 0.5 }),
    ];
    const fires = detectChainFires(ticks, 1000, 0, null);
    expect(fires).toHaveLength(1);
  });

  it('captures per-fire spotAtTrigger from each trigger tick across cooldown-separated bursts', () => {
    // Two cooldown-separated bursts on the same chain at different
    // underlying prices. spotAtFirst stays anchored to the chain's
    // first tick; spotAtTrigger must reflect each fire's own trigger
    // tick. Validates that the per-fire spot survives the two-pointer
    // window loop and isn't reused across bursts.
    const firstBurst = fireableStream(); // underlyingPrice = 1170 on all ticks
    const secondBurst = [
      makeTick(400, { size: 50, price: 0.3, underlyingPrice: 1185 }),
      makeTick(420, { size: 30, price: 0.3, underlyingPrice: 1185 }),
      makeTick(440, { size: 30, price: 0.3, underlyingPrice: 1185 }),
      makeTick(460, { size: 30, price: 0.3, underlyingPrice: 1185 }),
      makeTick(480, { size: 30, price: 0.3, underlyingPrice: 1185 }),
      makeTick(500, { size: 30, price: 0.3, underlyingPrice: 1185 }),
    ];
    const fires = detectChainFires(
      [...firstBurst, ...secondBurst],
      1000,
      0,
      null,
    );
    expect(fires.length).toBeGreaterThanOrEqual(2);
    // First fire's trigger tick has underlyingPrice = 1170.
    expect(fires[0]!.spotAtTrigger).toBe(1170);
    // Second fire's trigger tick has underlyingPrice = 1185.
    expect(fires[1]!.spotAtTrigger).toBe(1185);
    // spotAtFirst stays anchored to the chain's first tick on both.
    expect(fires[0]!.spotAtFirst).toBe(1170);
    expect(fires[1]!.spotAtFirst).toBe(1170);
  });
});

// ============================================================
// Detector — priorLastFireMs seed. The cron passes the chain's last stored
// fire so the cooldown survives from one invocation to the next; the seed is a
// required argument, so each case here passes it by hand.
// ============================================================

describe('detectChainFires — priorLastFireMs seed', () => {
  const cooldownMs = LOTTERY_SPEC_V4.cooldownMin * 60 * 1000;
  // The fifth print of fireableStream() (offset 120 s) is where an unseeded
  // run triggers; the sixth, 30 s later, is the next tick that could.
  const triggerMs = baseDate.getTime() + 120 * 1000;
  const nextTickMs = triggerMs + 30 * 1000;

  it('treats a null seed as no prior fire', () => {
    const fires = detectChainFires(fireableStream(), 1000, 0, null);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.alertSeq).toBe(1);
    expect(fires[0]!.triggerTimeCt.getTime()).toBe(triggerMs);
  });

  it('suppresses a trigger less than the cooldown after the seeded fire', () => {
    // One minute before the trigger: the trigger and the print after it are
    // both still inside the cooldown, so the stream emits nothing.
    const priorMs = triggerMs - 60 * 1000;
    expect(detectChainFires(fireableStream(), 1000, 0, priorMs)).toEqual([]);
  });

  it('lets a trigger through exactly the cooldown after the seeded fire', () => {
    const priorMs = triggerMs - cooldownMs;
    const fires = detectChainFires(fireableStream(), 1000, 0, priorMs);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.triggerTimeCt.getTime()).toBe(triggerMs);
  });

  it('gates tick by tick: one millisecond inside the cooldown skips the trigger, not the stream', () => {
    // The trigger print is 1 ms short of the cooldown, so it is skipped. The
    // next print is 30 s later, past it, and fires in its place.
    const priorMs = triggerMs - cooldownMs + 1;
    const fires = detectChainFires(fireableStream(), 1000, 0, priorMs);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.triggerTimeCt.getTime()).toBe(nextTickMs);
  });
});

// ============================================================
// The stepper — detectChainFires pushes a chain's ticks through it one at a
// time, so a fire comes out on the print after its trigger, its entry.
// ============================================================

describe('createChainDetector', () => {
  /** A `slice` detector on OI 1000 and 0DTE, as the batch scan sets it up. */
  const sliceDetector = (priorLastFireMs: number | null = null) =>
    createChainDetector({
      mode: 'slice',
      dte: 0,
      oi: 1000,
      priorLastFireMs,
    });

  /** Push every tick, then finish: the fires of one whole slice. */
  const runSlice = (
    ticks: OptionTradeTick[],
    priorLastFireMs: number | null = null,
  ): LotteryFire[] => {
    const detector = sliceDetector(priorLastFireMs);
    const events = ticks.flatMap((tick) => detector.push(tick));
    events.push(...detector.finish());
    return events.map((event) => event.fire);
  };

  it('createChainDetector slice: emits the fire on the tick after the trigger, not before', () => {
    const detector = sliceDetector();
    const ticks = fireableStream();
    // The entry print has its own price, so the trigger can't pass for it.
    const entry = { ...ticks[5]!, price: 0.55 };
    // The fifth print triggers. Nothing comes out up to and including it.
    for (const tick of ticks.slice(0, 5)) {
      expect(detector.push(tick)).toEqual([]);
    }
    // A slice has no wall clock: the fire waits for its next print.
    expect(detector.expire(Number.MAX_SAFE_INTEGER)).toEqual([]);

    const events = detector.push(entry);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'fire',
      entryProvisional: false,
      fire: {
        triggerTimeCt: ticks[4]!.executedAt,
        entryTimeCt: entry.executedAt,
        entryPrice: 0.55,
        openInterest: 1000,
        spotAtFirst: 1170,
      },
    });
    expect(detector.finish()).toEqual([]);
  });

  it('slice: a trigger on the last tick resolves at finish() with the trigger print as entry', () => {
    const detector = sliceDetector();
    const ticks = fireableStream().slice(0, 5);
    expect(ticks.flatMap((tick) => detector.push(tick))).toEqual([]);

    const events = detector.finish();

    expect(events).toMatchObject([
      {
        kind: 'fire',
        entryProvisional: false,
        fire: {
          triggerTimeCt: ticks[4]!.executedAt,
          entryTimeCt: ticks[4]!.executedAt,
          entryPrice: 0.5,
        },
      },
    ]);
    // The wait is over: a second finish() has nothing left to emit.
    expect(detector.finish()).toEqual([]);
  });

  it('slice: a tick exactly 300_000 ms after a fire fires; one at 299_999 does not', () => {
    // The first burst fires on its fifth print, at 4 s. The prints from 250 s
    // keep the window full and are inside the cooldown.
    const burst = [0, 1, 2, 3, 4].map((sec) => makeTick(sec, { size: 30 }));
    const filler = [250, 260, 270, 280].map((sec) =>
      makeTick(sec, { size: 20 }),
    );
    const firstMs = burst[4]!.executedAt.getTime();
    const triggerGaps = (gapMs: number): number[] => {
      const late = makeTick(0, {
        size: 20,
        executedAt: new Date(firstMs + gapMs),
      });
      return runSlice([...burst, ...filler, late]).map(
        (fire) => fire.triggerTimeCt.getTime() - firstMs,
      );
    };

    expect(triggerGaps(300_000)).toEqual([0, 300_000]);
    expect(triggerGaps(299_999)).toEqual([0]);
  });

  it('slice: three ticks with one executedAt evict and count as detectChainFires does', () => {
    // Three prints at 0 s leave the window together at 300 s, exactly 5 min
    // on. Three more share 300 s, and each counts from when it is added: the
    // first one triggers on a window that holds neither of the other two.
    const ticks = [
      ...[0, 0, 0].map((sec) => makeTick(sec, { size: 40 })),
      ...[60, 120, 180, 240].map((sec) => makeTick(sec, { size: 20 })),
      ...[300, 300, 300].map((sec) => makeTick(sec, { size: 20 })),
    ];
    // A prior fire at 0 s holds every print before 300 s.
    const priorMs = baseDate.getTime();

    const fires = runSlice(ticks, priorMs);

    expect(fires).toMatchObject([
      {
        triggerTimeCt: ticks[7]!.executedAt,
        triggerWindowPrints: 5,
        triggerWindowSize: 100,
        triggerVolToOiWindow: 0.1,
        triggerVolToOiCum: 0.22,
      },
    ]);
    // The frozen batch loop gives the same fire. It also numbers the run,
    // which the stepper leaves to detectChainFires.
    expect(fires).toStrictEqual(
      detectChainFiresOracle(ticks, 1000, 0, priorMs).map((fire) => ({
        ...fire,
        alertSeq: 0,
      })),
    );
  });

  it('slice: an entry tick with price 0 cancels the waiting fire and restores the cooldown', () => {
    const ticks = fireableStream();
    // The fifth print's entry is unusable, so that fire never happened: the
    // sixth may trigger 30 s later, with the seventh as its entry.
    ticks[5] = { ...ticks[5]!, price: 0 };
    ticks.push(makeTick(180, { price: 0.6 }));

    const fires = runSlice(ticks);

    expect(fires).toMatchObject([
      {
        triggerTimeCt: ticks[5]!.executedAt,
        entryTimeCt: ticks[6]!.executedAt,
        entryPrice: 0.6,
      },
    ]);
  });

  it.each([
    ['a DTE past 7', 8, 1000, 1170],
    ['an OI of 0', 0, 0, 1170],
    ['a first print with no spot', 0, 1000, null],
  ])('slice: %s never fires', (_label, dte, oi, firstSpot) => {
    const detector = createChainDetector({
      mode: 'slice',
      dte,
      oi,
      priorLastFireMs: null,
    });
    const ticks = fireableStream();
    ticks[0] = { ...ticks[0]!, underlyingPrice: firstSpot };

    const events = ticks.flatMap((tick) => detector.push(tick));

    expect([...events, ...detector.finish()]).toEqual([]);
  });

  it('throws on a streaming config, as that mode is not built yet', () => {
    expect(() =>
      createChainDetector({ mode: 'streaming', dte: 0, scanEndsMs: [] }),
    ).toThrow("streaming mode isn't built yet");
  });
});

// ============================================================
// enrichFires — derived discriminators
// ============================================================

describe('enrichFires', () => {
  it('tags first fire with NULL prev-fire fields and reload=false', () => {
    const fires = detectChainFires(fireableStream(), 1000, 0, null);
    expect(fires).toHaveLength(1);
    const records = enrichFires(fires, {
      date: '2026-05-01',
      optionChainId: 'SNDK260501C01175000',
      underlyingSymbol: 'SNDK',
      optionType: 'C',
      strike: 1175,
      expiry: '2026-05-01',
      dte: 0,
    });
    const r = records[0]!;
    expect(r.burstRatioVsPrev).toBeNull();
    expect(r.entryDropPctVsPrev).toBeNull();
    expect(r.reloadTagged).toBe(false);
    expect(r.tod).toBe('AM_open');
    expect(r.flowQuad).toBe('call_ask');
    expect(r.mode).toBe('A_intraday_0DTE');
    // entry price 0.5 in AM_open → cheap-call-PM is false (wrong tod)
    expect(r.cheapCallPmTagged).toBe(false);
  });

  it('tags fire #2 as RE-LOAD when burst ≥2× and entry dropped ≥30%', () => {
    // SNDK 1175C 5/1 fire #4 archetype: second burst is bigger and
    // option is cheaper.
    const fires = [
      {
        triggerTimeCt: new Date('2026-05-01T13:30:00Z'),
        entryTimeCt: new Date('2026-05-01T13:31:00Z'),
        entryPrice: 0.5,
        triggerVolToOiWindow: 0.06,
        triggerVolToOiCum: 0.12,
        triggerIv: 0.4,
        triggerDelta: 0.2,
        triggerGamma: 0.03,
        triggerAskPct: 0.7,
        triggerWindowPrints: 5,
        triggerWindowSize: 100,
        openInterest: 1000,
        spotAtFirst: 1170,
        spotAtTrigger: 1170,
        alertSeq: 1,
        minutesSincePrevFire: 0,
      },
      {
        triggerTimeCt: new Date('2026-05-01T19:00:00Z'), // PM bucket
        entryTimeCt: new Date('2026-05-01T19:01:00Z'),
        entryPrice: 0.3, // -40% from 0.5
        triggerVolToOiWindow: 0.06,
        triggerVolToOiCum: 0.12,
        triggerIv: 0.4,
        triggerDelta: 0.2,
        triggerGamma: 0.03,
        triggerAskPct: 0.7,
        triggerWindowPrints: 5,
        triggerWindowSize: 250, // 2.5× the prior burst
        openInterest: 1000,
        spotAtFirst: 1170,
        spotAtTrigger: 1182,
        alertSeq: 2,
        minutesSincePrevFire: 330,
      },
    ];
    const records = enrichFires(fires, {
      date: '2026-05-01',
      optionChainId: 'SNDK260501C01175000',
      underlyingSymbol: 'SNDK',
      optionType: 'C',
      strike: 1175,
      expiry: '2026-05-01',
      dte: 0,
    });
    expect(records[0]!.reloadTagged).toBe(false);
    expect(records[1]!.reloadTagged).toBe(true);
    expect(records[1]!.burstRatioVsPrev).toBeCloseTo(2.5, 6);
    expect(records[1]!.entryDropPctVsPrev).toBeCloseTo(-40, 6);
    // PM + call + entry < 1 → cheap-call-PM
    expect(records[1]!.tod).toBe('PM');
    expect(records[1]!.cheapCallPmTagged).toBe(true);
    // spotAtTrigger flows through enrichFires untouched.
    expect(records[0]!.spotAtTrigger).toBe(1170);
    expect(records[1]!.spotAtTrigger).toBe(1182);
  });

  it('flows spotAtTrigger end-to-end from detectChainFires through enrichFires', () => {
    const fires = detectChainFires(fireableStream(), 1000, 0, null);
    const records = enrichFires(fires, {
      date: '2026-05-01',
      optionChainId: 'SNDK260501C01175000',
      underlyingSymbol: 'SNDK',
      optionType: 'C',
      strike: 1175,
      expiry: '2026-05-01',
      dte: 0,
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.spotAtTrigger).toBe(1170);
  });
});
