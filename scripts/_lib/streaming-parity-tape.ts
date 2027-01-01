/**
 * One saved websocket tape for the streaming parity run
 * (scripts/streaming-parity-dump.ts): the day it is of, its prints under the
 * study's cut, and the fires the detector's `streaming` mode gives on a chain.
 *
 * It keeps the prints `load_ws_jsonl_day` keeps (scripts/_cumvol_engine.py),
 * pushes each chain's in time order with ties in file order, and calls `finish`,
 * never `expire`: the study's entry is always the next print. It drops fires out
 * of the universe, as the study does.
 */
import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import {
  classifyMode,
  createChainDetector,
  type OptionTradeTick,
} from '../../api/_lib/lottery-finder.js';
import { cronScanEnds } from '../../api/_lib/lottery-tick-scan.js';
import { etWallClockToUtcIso } from '../../src/utils/timezone.js';
import { inCutStudy } from './streaming-parity-cut.js';

/** A tape line's 14 slots. */
type TapeRow = [
  ticker: string,
  chain: string,
  optionType: 'C' | 'P',
  strike: number | null,
  expiry: string,
  execMs: number | null,
  price: number | null,
  size: number | null,
  spot: number | null,
  side: string,
  iv: number | null,
  delta: number | null,
  gamma: number | null,
  oi: number | null,
];
const SLOTS = 14;

/** A kept print, all numbers so a day fits in memory: a null is NaN. */
type Print = [
  execMs: number,
  price: number,
  size: number,
  spot: number,
  iv: number,
  delta: number,
  gamma: number,
  oi: number,
  side: number,
];
const STRIDE = 9;
const SIDES = ['ask', 'bid', 'mid', 'no_side'] as const;

interface TapeChain {
  chain: string;
  ticker: string;
  optionType: 'C' | 'P';
  strike: number;
  expiry: string;
  dte: number;
  /** `STRIDE` numbers a kept print, in file order. */
  prints: number[];
}

interface Tape {
  chains: Map<string, TapeChain>;
  rowsKept: number;
  badSizeRows: number;
  offDateRows: number;
}

const dayNumber = (date: string): number =>
  Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/** Epoch ms of the start of `date` in New York. */
const etMidnightMs = (date: string): number =>
  Date.parse(etWallClockToUtcIso(date, 0)!);

/**
 * The session day in a tape's file name, and the day's scan ends. Throws for a
 * name without a date, and for a date with no session.
 */
export function tapeSession(path: string): {
  date: string;
  scanEndsMs: number[];
} {
  const date = /\d{4}-\d{2}-\d{2}/.exec(basename(path))?.[0];
  if (date == null) throw new Error('no date in the tape name');
  const scanEndsMs = cronScanEnds(date);
  if (scanEndsMs.length === 0) throw new Error(`${date} has no session`);
  return { date, scanEndsMs };
}

/** Read `path` with `load_ws_jsonl_day`'s cut, grouped by chain. */
export async function readTape(path: string, date: string): Promise<Tape> {
  const tape: Tape = {
    chains: new Map(),
    rowsKept: 0,
    badSizeRows: 0,
    offDateRows: 0,
  };
  const nextDate = new Date((dayNumber(date) + 1) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const startMs = etMidnightMs(date);
  const endMs = etMidnightMs(nextDate);
  const gunzip = createGunzip();
  // `pipeline`, not `.pipe`, which leaves a read error on the file stream: it
  // destroys `gunzip` with the error, and the iteration below throws it.
  pipeline(createReadStream(path), gunzip, () => {
    // Nothing to do here: the iteration reports the error.
  });
  const lines = createInterface({ input: gunzip, crlfDelay: Infinity });

  let lineNo = 0;
  for await (const line of lines) {
    lineNo += 1;
    if (line.trim() === '') continue;
    let row: TapeRow;
    try {
      row = JSON.parse(line) as TapeRow;
    } catch {
      throw new Error(`tape line ${lineNo}: not JSON`);
    }
    if (!Array.isArray(row) || row.length !== SLOTS) {
      throw new Error(`tape line ${lineNo}: expected ${SLOTS} slots`);
    }
    const [ticker, chain, optionType, strike, expiry, execMs] = row;
    const [, , , , , , price, size, spot, side, iv, delta, gamma, oi] = row;
    if ((optionType !== 'C' && optionType !== 'P') || execMs == null) {
      throw new Error(`tape line ${lineNo}: no option type or time`);
    }
    const dte = dayNumber(expiry) - dayNumber(date);
    if (Number.isNaN(dte)) throw new Error(`tape line ${lineNo}: bad expiry`);
    if (!inCutStudy(ticker, dte) || price == null || price <= 0) continue;
    if (size == null || size <= 0) {
      tape.badSizeRows += 1;
      continue;
    }
    const timeMs = Math.trunc(execMs);
    if (timeMs < startMs || timeMs >= endMs) {
      tape.offDateRows += 1;
      continue;
    }

    let kept = tape.chains.get(chain);
    if (kept == null) {
      kept = {
        chain,
        ticker,
        optionType,
        strike: strike ?? Number.NaN,
        expiry,
        dte,
        prints: [],
      };
      tape.chains.set(chain, kept);
    }
    const sideCode = (SIDES as readonly string[]).indexOf(side);
    kept.prints.push(
      timeMs,
      price,
      Math.trunc(size),
      spot ?? Number.NaN,
      iv ?? Number.NaN,
      delta ?? Number.NaN,
      gamma ?? Number.NaN,
      oi ?? Number.NaN,
      sideCode === -1 ? SIDES.indexOf('no_side') : sideCode,
    );
    tape.rowsKept += 1;
  }
  return tape;
}

const orNull = (value: number): number | null =>
  Number.isNaN(value) ? null : value;

/** The print that starts at `start` in the chain's numbers, as a tick. */
function tickAt(chain: TapeChain, start: number): OptionTradeTick {
  const [execMs, price, size, spot, iv, delta, gamma, oi, side] =
    chain.prints.slice(start, start + STRIDE) as Print;
  return {
    executedAt: new Date(execMs),
    optionChain: chain.chain,
    optionType: chain.optionType,
    strike: chain.strike,
    expiry: new Date(`${chain.expiry}T00:00:00Z`),
    price,
    size,
    underlyingPrice: orNull(spot),
    side: SIDES[side]!,
    impliedVolatility: orNull(iv),
    delta: orNull(delta),
    gamma: orNull(gamma),
    openInterest: orNull(oi),
  };
}

/** The fires `streaming` mode gives on one chain's day, less any out of the universe. */
export function chainFires(chain: TapeChain, scanEndsMs: readonly number[]) {
  const detector = createChainDetector({
    mode: 'streaming',
    dte: chain.dte,
    scanEndsMs,
  });
  // Where each print starts, in time order. The sort is stable, so prints of
  // one millisecond keep their file order.
  const starts = Array.from(
    { length: chain.prints.length / STRIDE },
    (_, i) => i * STRIDE,
  ).sort((a, b) => chain.prints[a]! - chain.prints[b]!);
  const events = starts.flatMap((start) => detector.push(tickAt(chain, start)));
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
        volToOiDay: fire.triggerVolToOiDay,
        mode,
      },
    ];
  });
}
