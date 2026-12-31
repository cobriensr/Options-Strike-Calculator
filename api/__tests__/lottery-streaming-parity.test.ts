// @vitest-environment node
/**
 * `streaming` mode against the study's `streaming_fires` (scripts/_cumvol_engine.py) on made-up
 * prints. The fixture holds each day's raw prints and the fires Python gives on them;
 * scripts/gen_streaming_parity_fixture.py writes it.
 *
 * The prints are pushed in file order and then `finish()`ed, never `expire`d: the study's entry is
 * always the next print.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  classifyMode,
  createChainDetector,
  type OptionTradeTick,
} from '../_lib/lottery-finder.js';
import { cronScanEnds } from '../_lib/lottery-tick-scan.js';

type Print = [
  execMs: number,
  price: number,
  size: number,
  spot: number | null,
  iv: number | null,
  delta: number | null,
  gamma: number | null,
  oi: number | null,
  side: OptionTradeTick['side'],
];

interface FixtureChain {
  chain: string;
  ticker: string;
  optionType: 'C' | 'P';
  strike: number;
  expiry: string;
  dte: number;
  prints: Print[];
}

interface FixtureFire {
  chain: string;
  triggerMs: number;
  entryMs: number;
  entryPrice: number;
  oi: number;
  volToOiDay: number;
  mode: string;
}

interface FixtureDay {
  date: string;
  scanEndsMs: number[];
  chains: FixtureChain[];
  fires: FixtureFire[];
}

const { days } = JSON.parse(
  readFileSync(
    new URL('./fixtures/lottery-streaming-parity.json', import.meta.url),
    'utf8',
  ),
) as { days: FixtureDay[] };

const tickOf = (
  chain: FixtureChain,
  [execMs, price, size, spot, iv, delta, gamma, oi, side]: Print,
): OptionTradeTick => ({
  executedAt: new Date(execMs),
  optionChain: chain.chain,
  optionType: chain.optionType,
  strike: chain.strike,
  expiry: new Date(`${chain.expiry}T00:00:00Z`),
  price,
  size,
  underlyingPrice: spot,
  side,
  impliedVolatility: iv,
  delta,
  gamma,
  openInterest: oi,
});

/** The fires `streaming` mode gives over one day, less the ones out of the universe. */
function detectorFires(day: FixtureDay): FixtureFire[] {
  const scanEndsMs = cronScanEnds(day.date);
  return day.chains.flatMap((chain) => {
    const detector = createChainDetector({
      mode: 'streaming',
      dte: chain.dte,
      scanEndsMs,
    });
    const events = chain.prints.flatMap((print) =>
      detector.push(tickOf(chain, print)),
    );
    events.push(...detector.finish());

    return events.flatMap(({ kind, fire }) => {
      const mode = classifyMode(
        chain.ticker,
        chain.dte,
        fire.triggerAskPct,
        chain.strike,
        fire.spotAtFirst,
      );
      if (kind !== 'fire' || mode === 'OUT_OF_UNIVERSE') return [];
      return [
        {
          chain: chain.chain,
          triggerMs: fire.triggerTimeCt.getTime(),
          entryMs: fire.entryTimeCt.getTime(),
          entryPrice: fire.entryPrice,
          oi: fire.openInterest,
          volToOiDay: fire.triggerVolToOiDay!,
          mode,
        },
      ];
    });
  });
}

const keyOf = (fire: FixtureFire): string => `${fire.chain} ${fire.triggerMs}`;

describe('lottery streaming parity with the study', () => {
  it("cronScanEnds matches the study's cron_scan_ends on both fixture days", () => {
    expect(days.map((day) => day.date)).toEqual(['2026-11-04', '2026-11-27']);
    for (const day of days) {
      expect(cronScanEnds(day.date), day.date).toEqual(day.scanEndsMs);
    }
  });

  it('streaming mode reproduces every fixture fire', () => {
    for (const day of days) {
      expect(day.fires.length, day.date).toBeGreaterThan(0);
      const actual = new Map(
        detectorFires(day).map((fire) => [keyOf(fire), fire]),
      );
      for (const { volToOiDay, ...expected } of day.fires) {
        const key = `${expected.chain} ${expected.triggerMs}`;
        const found = actual.get(key);
        expect(found, key).toMatchObject(expected);
        expect(Math.abs(found!.volToOiDay - volToOiDay), key).toBeLessThan(
          1e-12,
        );
      }
    }
  });

  it('streaming mode emits no fire the fixture lacks', () => {
    for (const day of days) {
      const expected = new Set(day.fires.map(keyOf));
      const actual = detectorFires(day).map(keyOf);
      expect(
        actual.filter((key) => !expected.has(key)),
        day.date,
      ).toEqual([]);
      expect(new Set(actual).size, `${day.date}: a fire twice`).toBe(
        actual.length,
      );
    }
  });
});
