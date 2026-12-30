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
      size: int(1, 400),
      underlyingPrice: oneIn(8) ? null : int(9500, 10_500) / 100,
      side: int(1, 100) <= 60 ? 'ask' : OTHER_SIDES[int(0, 2)]!,
      impliedVolatility: oneIn(10) ? null : int(200, 1200) / 1000,
      delta: oneIn(10) ? null : (deltaSign * int(50, 450)) / 1000,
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

describe('detectChainFires against the frozen oracle', () => {
  it('property: detectChainFires equals the frozen oracle on 2,000 seeded streams', () => {
    for (const seed of SEEDS) {
      const { ticks, oi, dte, priorLastFireMs } = makeRandomTickStream(seed);
      const expected = detectChainFiresOracle(ticks, oi, dte, priorLastFireMs);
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
  });
});
