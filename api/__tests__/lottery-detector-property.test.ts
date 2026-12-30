// @vitest-environment node
/**
 * Seeded property test: `detectChainFires` equals the frozen copy of the batch
 * loop (fixtures/detect-chain-fires-oracle.ts) on random tick streams. Every
 * stream is made up, and a seed always gives the same one.
 */
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  detectChainFires,
  LOTTERY_SPEC_V4,
  type OptionTradeTick,
} from '../_lib/lottery-finder.js';
import {
  detectChainFiresOracle,
  type OracleFire,
} from './fixtures/detect-chain-fires-oracle.js';

const SEEDS = Array.from({ length: 2000 }, (_, i) => i + 1);
const START_MS = Date.UTC(2026, 10, 4, 14, 30);
const OTHER_SIDES = ['bid', 'mid', 'no_side'] as const;

/** mulberry32: a small seeded PRNG, so a failing seed replays exactly. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One chain's made-up day. Times fall on whole seconds, so that two ticks, or
 * a tick and the prior fire, are sometimes exactly 5:00 apart: the edge of
 * both the rolling window and the cooldown.
 */
function makeRandomTickStream(seed: number): {
  ticks: OptionTradeTick[];
  oi: number;
  dte: number;
  priorLastFireMs: number | null;
} {
  const rand = mulberry32(seed);
  const int = (min: number, max: number): number =>
    min + Math.floor(rand() * (max - min + 1));
  const oneIn = (n: number): boolean => int(1, n) === 1;

  const optionType = oneIn(2) ? 'C' : 'P';
  const deltaSign = optionType === 'C' ? 1 : -1;
  const oi = oneIn(20) ? 0 : int(1, 3000);
  const dte = int(0, 8);
  const count = int(5, 80);
  // One stream in four trades small lots, so that a vol/OI gate can be what
  // stops a trigger. One in eight tops out near the IV gate and one in eight
  // near the delta gate, for the same reason; the rest clear both almost
  // every time.
  const maxSize = oneIn(4) ? 20 : 400;
  const maxIv = oneIn(8) ? 500 : 1200;
  const maxDelta = oneIn(8) ? 210 : 450;
  /** Null on one print in 8, 0 on one in 25, else a spot. */
  const drawSpot = (): number | null => {
    const roll = int(1, 200);
    if (roll <= 25) return null;
    if (roll <= 33) return 0;
    return int(9500, 10_500) / 100;
  };
  const ticks: OptionTradeTick[] = [];
  let atMs = START_MS;
  for (let i = 0; i < count; i++) {
    if (i > 0 && !oneIn(5)) atMs += int(1, 90) * 1000;
    ticks.push({
      executedAt: new Date(atMs),
      optionChain: `TEST261104${optionType}00100000`,
      optionType,
      strike: 100,
      expiry: new Date(Date.UTC(2026, 10, 4)),
      price: oneIn(25) ? 0 : int(5, 500) / 100,
      size: oneIn(25) ? 0 : int(1, maxSize),
      underlyingPrice: drawSpot(),
      side: int(1, 100) <= 60 ? 'ask' : OTHER_SIDES[int(0, 2)]!,
      impliedVolatility: oneIn(10) ? null : int(200, maxIv) / 1000,
      delta: oneIn(10) ? null : (deltaSign * int(50, maxDelta)) / 1000,
      gamma: oneIn(10) ? null : int(1, 100) / 1000,
      openInterest: oi,
    });
  }
  const spanSec = (atMs - START_MS) / 1000;
  const priorLastFireMs = oneIn(2) ? null : START_MS + int(0, spanSec) * 1000;
  return { ticks, oi, dte, priorLastFireMs };
}

/**
 * The last tick fired, and no other tick shares its time: its entry is the
 * trigger print itself, as there is no next print.
 */
function lastTickFired(ticks: OptionTradeTick[], fires: OracleFire[]): boolean {
  const lastMs = ticks.at(-1)?.executedAt.getTime();
  return (
    ticks.filter((t) => t.executedAt.getTime() === lastMs).length === 1 &&
    fires.some((f) => f.triggerTimeCt.getTime() === lastMs)
  );
}

/**
 * Whether relieving a gate changed the fires. `rewritten` names the fields the
 * relief changes on every fire by itself; comparing them would count each seed
 * that fires at all, whether or not the gate ever stopped a trigger.
 */
function gateDecided(
  fires: OracleFire[],
  relieved: OracleFire[],
  rewritten: (keyof OracleFire)[],
): boolean {
  const strip = (list: OracleFire[]) =>
    list.map((fire) => {
      const kept: Partial<OracleFire> = { ...fire };
      for (const field of rewritten) delete kept[field];
      return kept;
    });
  return !isDeepStrictEqual(strip(fires), strip(relieved));
}

/**
 * The stream with one print of `oi` lots ten minutes ahead of it, which eases
 * the cumulative gate alone. It can't fire (a window of one print), it has left
 * the window before the first real print, its side, IV, delta and gamma add
 * nothing, and it carries the first print's spot.
 */
function easeCumulativeGate(
  ticks: OptionTradeTick[],
  oi: number,
): OptionTradeTick[] {
  const first = ticks[0]!;
  const early: OptionTradeTick = {
    ...first,
    executedAt: new Date(first.executedAt.getTime() - 600_000),
    size: oi,
    side: 'mid',
    impliedVolatility: null,
    delta: null,
    gamma: null,
  };
  return [early, ...ticks];
}

/**
 * The stream with `oi` extra lots on each print from the first at which the
 * day's volume clears the cumulative gate, which eases the window gate alone.
 * Each of those prints now clears the window gate by its own size, and no
 * print changes sides of the cumulative one. So a tick that both gates stop
 * stays stopped, and only the window gate's own decisions count.
 */
function easeWindowGate(
  ticks: OptionTradeTick[],
  oi: number,
): OptionTradeTick[] {
  let dayVol = 0;
  return ticks.map((t) => {
    dayVol += t.size;
    return dayVol / oi >= LOTTERY_SPEC_V4.volToOiCumMin
      ? { ...t, size: t.size + oi }
      : t;
  });
}

describe('detectChainFires against the frozen oracle', () => {
  it('property: detectChainFires equals the frozen oracle on 2,000 seeded streams', () => {
    for (const seed of SEEDS) {
      const { ticks, oi, dte, priorLastFireMs } = makeRandomTickStream(seed);
      // The oracle predates the `streaming` day count, which `slice` leaves
      // null.
      const expected = detectChainFiresOracle(
        ticks,
        oi,
        dte,
        priorLastFireMs,
      ).map((fire) => ({ ...fire, triggerVolToOiDay: null }));
      expect(
        detectChainFires(ticks, oi, dte, priorLastFireMs),
        `seed ${seed}`,
      ).toStrictEqual(expected);
    }
  });

  it('property: the streams reach the cases that matter', () => {
    let withFire = 0;
    let withTwoFires = 0;
    let seedBlocked = 0;
    let lastTickTrigger = 0;
    let priceZeroMattered = 0;
    let cumDecided = 0;
    let windowDecided = 0;
    let ivDecided = 0;
    let deltaDecided = 0;
    let withSizeZero = 0;
    let withSpotZero = 0;

    for (const seed of SEEDS) {
      const { ticks, oi, dte, priorLastFireMs } = makeRandomTickStream(seed);
      const fires = detectChainFiresOracle(ticks, oi, dte, priorLastFireMs);
      if (fires.length >= 1) withFire++;
      if (fires.length >= 2) withTwoFires++;
      if (lastTickFired(ticks, fires)) lastTickTrigger++;

      const unseeded = detectChainFiresOracle(ticks, oi, dte, null);
      if (!isDeepStrictEqual(fires, unseeded)) seedBlocked++;

      const repriced = detectChainFiresOracle(
        ticks.map((t) => (t.price === 0 ? { ...t, price: 0.05 } : t)),
        oi,
        dte,
        priorLastFireMs,
      );
      if (!isDeepStrictEqual(fires, repriced)) priceZeroMattered++;

      // Each relief moves one input so far that its gate can't stop a tick the
      // other gates would let through: extra volume for each vol/OI gate, then
      // IV and |delta| at the top of the generator's range.
      const cumEased = detectChainFiresOracle(
        easeCumulativeGate(ticks, oi),
        oi,
        dte,
        priorLastFireMs,
      );
      if (gateDecided(fires, cumEased, ['triggerVolToOiCum'])) cumDecided++;

      const windowEased = detectChainFiresOracle(
        easeWindowGate(ticks, oi),
        oi,
        dte,
        priorLastFireMs,
      );
      const rewrittenByVolume: (keyof OracleFire)[] = [
        'triggerVolToOiWindow',
        'triggerVolToOiCum',
        'triggerWindowSize',
      ];
      if (gateDecided(fires, windowEased, rewrittenByVolume)) windowDecided++;

      const highIv = detectChainFiresOracle(
        ticks.map((t) => ({ ...t, impliedVolatility: 1.2 })),
        oi,
        dte,
        priorLastFireMs,
      );
      if (gateDecided(fires, highIv, ['triggerIv'])) ivDecided++;

      const highDelta = detectChainFiresOracle(
        ticks.map((t) => ({
          ...t,
          delta: t.optionType === 'C' ? 0.45 : -0.45,
        })),
        oi,
        dte,
        priorLastFireMs,
      );
      if (gateDecided(fires, highDelta, ['triggerDelta'])) deltaDecided++;

      if (ticks.some((t) => t.size === 0)) withSizeZero++;
      if (ticks.some((t) => t.underlyingPrice === 0)) withSpotZero++;
    }

    expect(withFire, 'seeds with a fire').toBeGreaterThanOrEqual(400);
    expect(withTwoFires, 'seeds with 2+ fires').toBeGreaterThanOrEqual(100);
    expect(seedBlocked, 'seeds the prior fire changed').toBeGreaterThanOrEqual(
      50,
    );
    expect(
      lastTickTrigger,
      'seeds that fire on the last tick',
    ).toBeGreaterThanOrEqual(20);
    expect(
      priceZeroMattered,
      'seeds a price-0 print changed',
    ).toBeGreaterThanOrEqual(20);
    expect(
      cumDecided,
      'seeds the cumulative vol/OI gate decided',
    ).toBeGreaterThanOrEqual(50);
    expect(
      windowDecided,
      'seeds the window vol/OI gate decided',
    ).toBeGreaterThanOrEqual(50);
    expect(ivDecided, 'seeds the IV gate decided').toBeGreaterThanOrEqual(20);
    expect(deltaDecided, 'seeds the delta gate decided').toBeGreaterThanOrEqual(
      20,
    );
    expect(withSizeZero, 'seeds with a size-0 print').toBeGreaterThanOrEqual(
      50,
    );
    expect(withSpotZero, 'seeds with a spot-0 print').toBeGreaterThanOrEqual(
      50,
    );
  });
});
