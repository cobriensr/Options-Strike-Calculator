// @vitest-environment node
/**
 * The parity dump's side of a tape (scripts/streaming-parity-dump.ts), on made-up tapes written
 * to a temp folder. The fires are held to the fixture's `days[].fires`, which are Python's
 * (scripts/gen_streaming_parity_fixture.py), and the cut to `load_ws_jsonl_day`'s in
 * scripts/_cumvol_engine.py.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as finder from '../../api/_lib/lottery-finder.js';
import { chainFires, readTape, tapeSession } from './streaming-parity-tape.js';

// The real detector, unless a test wraps it for one chain.
vi.mock('../../api/_lib/lottery-finder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof finder>();
  return {
    ...actual,
    createChainDetector: vi.fn(actual.createChainDetector),
  };
});

type FixturePrint = [
  execMs: number,
  price: number,
  size: number,
  spot: number | null,
  iv: number | null,
  delta: number | null,
  gamma: number | null,
  oi: number | null,
  side: string,
];

interface FixtureDay {
  date: string;
  scanEndsMs: number[];
  chains: {
    chain: string;
    ticker: string;
    optionType: string;
    strike: number;
    expiry: string;
    prints: FixturePrint[];
  }[];
  fires: { chain: string; triggerMs: number; volToOiDay: number }[];
}

const { days } = JSON.parse(
  readFileSync(
    new URL(
      '../../api/__tests__/fixtures/lottery-streaming-parity.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as { days: FixtureDay[] };

let dir: string;
let tapes = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'streaming-parity-tape-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The lines as a gzip tape: an array as its JSON, a string as it is. */
function writeTape(lines: readonly (unknown[] | string)[]): string {
  tapes += 1;
  const path = join(dir, `tape-${tapes}.jsonl.gz`);
  const text = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
  writeFileSync(path, gzipSync(`${text}\n`));
  return path;
}

const firesOf = async (path: string, date: string) => {
  const { chains } = await readTape(path, date);
  const { scanEndsMs } = tapeSession(`tape-${date}.jsonl.gz`);
  return [...chains.values()].flatMap((chain) => chainFires(chain, scanEndsMs));
};

const byKey = <T extends { chain: string; triggerMs: number }>(
  fires: readonly T[],
): T[] =>
  [...fires].sort(
    (a, b) => a.chain.localeCompare(b.chain) || a.triggerMs - b.triggerMs,
  );

const DAY = '2026-11-04';
// New York's midnights around DAY, which is on standard time.
const DAY_START = Date.parse('2026-11-04T05:00:00Z');
const DAY_END = Date.parse('2026-11-05T05:00:00Z');
const TEN_CT = Date.parse('2026-11-04T16:00:00Z');

interface RowFields {
  ticker: string;
  optionType: string;
  expiry: string;
  execMs: number | null;
  price: number | null;
  size: number | null;
}

/** A tape line: a 25-lot ask print of an SPY 0DTE call at 10:00 CT, less what `fields` changes. */
function row(fields: Partial<RowFields> = {}): unknown[] {
  const { ticker, optionType, expiry, execMs, price, size } = {
    ticker: 'SPY',
    optionType: 'C',
    expiry: DAY,
    execMs: TEN_CT,
    price: 1,
    size: 25,
    ...fields,
  };
  return [
    ticker,
    `${ticker}261104C00600000`,
    optionType,
    600,
    expiry,
    execMs,
    price,
    size,
    600.5,
    'ask',
    0.5,
    0.3,
    0.01,
    1000,
  ];
}

describe('chainFires over readTape', () => {
  it.each(days)(
    "gives the study's fires from the fixture's chains of $date written as a tape",
    async (day) => {
      // Latest first, so only the sort by time puts a chain's prints in order.
      const lines = day.chains
        .flatMap((chain) =>
          chain.prints.map(
            ([execMs, price, size, spot, iv, delta, gamma, oi, side]) => [
              chain.ticker,
              chain.chain,
              chain.optionType,
              chain.strike,
              chain.expiry,
              execMs,
              price,
              size,
              spot,
              side,
              iv,
              delta,
              gamma,
              oi,
            ],
          ),
        )
        .sort((a, b) => (b[5] as number) - (a[5] as number));

      expect(tapeSession(`tape-${day.date}.jsonl.gz`)).toEqual({
        date: day.date,
        scanEndsMs: day.scanEndsMs,
      });
      const fires = await firesOf(writeTape(lines), day.date);

      expect(day.fires.length).toBeGreaterThan(0);
      expect(byKey(fires)).toEqual(
        byKey(day.fires).map(({ volToOiDay, ...fire }) => ({
          ...fire,
          volToOiDay: expect.closeTo(volToOiDay, 12),
        })),
      );
    },
  );

  it.each([
    [1.1, 1.2],
    [1.2, 1.1],
  ])(
    'takes the first in the file of two prints in one millisecond: %f, then %f',
    async (first, second) => {
      const lines = [
        ...[0, 1, 2, 3, 4].map((k) => row({ execMs: TEN_CT + k * 10_000 })),
        row({ execMs: TEN_CT + 50_000, price: first }),
        row({ execMs: TEN_CT + 50_000, price: second }),
      ];
      const fires = await firesOf(writeTape(lines), DAY);
      expect(fires.map((fire) => fire.entryPrice)).toEqual([first]);
    },
  );

  it("gives no row for the detector's `entry` event", async () => {
    // `chainFires` never calls `expire`, so its detector makes no `entry`
    // event. This one is expired after every print: the fire comes out with its
    // trigger print as its entry, and the next print re-makes it in an `entry`.
    const actual = await vi.importActual<typeof finder>(
      '../../api/_lib/lottery-finder.js',
    );
    vi.mocked(finder.createChainDetector).mockImplementationOnce((config) => {
      const detector = actual.createChainDetector(config);
      return {
        ...detector,
        push: (tick) => [
          ...detector.push(tick),
          ...detector.expire(tick.executedAt.getTime() + actual.ENTRY_WAIT_MS),
        ],
      };
    });
    const lines = [
      ...[0, 1, 2, 3, 4].map((k) => row({ execMs: TEN_CT + k * 10_000 })),
      row({ execMs: TEN_CT + 50_000, price: 1.2 }),
    ];

    const fires = await firesOf(writeTape(lines), DAY);

    expect(fires.map((fire) => [fire.triggerMs, fire.entryPrice])).toEqual([
      [TEN_CT + 40_000, 1],
    ]);
  });
});

describe('readTape', () => {
  it("keeps what the study's loader keeps and counts what it drops", async () => {
    const path = writeTape([
      // Kept: the first and the last millisecond of the day in New York.
      row({ execMs: DAY_START }),
      row({ execMs: DAY_END - 1 }),
      // Off the day, one on each side.
      row({ execMs: DAY_START - 1 }),
      row({ execMs: DAY_END }),
      // A bad size. The size is looked at before the day.
      row({ size: 0 }),
      row({ size: null }),
      row({ size: 0, execMs: DAY_START - 1 }),
      // Dropped and not counted: the price is looked at before the size.
      row({ price: 0 }),
      row({ price: null, size: 0 }),
      // Out of the cut: an unknown root, SPY past 0 DTE, and an expiry past 3 DTE.
      row({ ticker: 'ZZZZ' }),
      row({ expiry: '2026-11-05' }),
      row({ ticker: 'NVDA', expiry: '2026-11-09' }),
      '',
    ]);
    const { chains, ...counts } = await readTape(path, DAY);
    expect(counts).toEqual({ rowsKept: 2, badSizeRows: 3, offDateRows: 2 });
    expect(chains.size).toBe(1);
  });

  it.each([
    ['a line that is not JSON', '["SPY",', 'not JSON'],
    ['a line of 13 slots', row().slice(1), 'expected 14 slots'],
    ['a line that is not an array', '{"length":14}', 'expected 14 slots'],
    [
      'an option type that is not C or P',
      row({ optionType: 'X' }),
      'no option type or time',
    ],
    ['no time', row({ execMs: null }), 'no option type or time'],
    ['an expiry that is not a date', row({ expiry: 'soon' }), 'bad expiry'],
  ])('refuses %s, naming the line', async (_what, bad, message) => {
    await expect(readTape(writeTape([row(), bad]), DAY)).rejects.toThrow(
      `tape line 2: ${message}`,
    );
  });

  it('rejects for a tape that is not there', async () => {
    await expect(readTape(join(dir, 'missing.jsonl.gz'), DAY)).rejects.toThrow(
      'ENOENT',
    );
  });

  it('rejects for a file that is not gzip', async () => {
    const path = join(dir, 'plain.jsonl.gz');
    writeFileSync(path, 'not gzip\n');
    await expect(readTape(path, DAY)).rejects.toThrow('incorrect header check');
  });
});

describe('tapeSession', () => {
  it.each([
    ['tape.jsonl.gz', 'no date in the tape name'],
    // The day is the file's, not a folder's.
    ['tapes/2026-11-04/tape.jsonl.gz', 'no date in the tape name'],
    ['tape-2026-11-07.jsonl.gz', '2026-11-07 has no session'], // a Saturday
    ['tape-2026-11-26.jsonl.gz', '2026-11-26 has no session'], // a holiday
  ])('refuses %s', (path, message) => {
    expect(() => tapeSession(path)).toThrow(message);
  });
});
