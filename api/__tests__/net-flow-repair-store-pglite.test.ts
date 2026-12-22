// @vitest-environment node

/**
 * REAL-SQL test for the two reads the net-flow repair makes after the close:
 * the websocket's 30-second buckets and no-tick stretches for one ticker and
 * window (`readWsNetFlow`), and the stored `flow_data` labels for one date and
 * source (`readStoredLabels`). The statements run against pglite (real
 * Postgres in WASM) on tables built by the real migrations: #121
 * (`ws_net_flow_per_ticker`), #4 and #48 (`flow_data`).
 *
 * The session zone is America/Chicago on purpose, so a read that depended on
 * the session zone (UTC on Neon) would show up here as a wrong bucket.
 *
 * Spec: docs/superpowers/specs/2026-12-16-net-flow-repair-design.md.
 *
 * Only the DB handle is replaced: `getDb` returns the pglite-backed client and
 * `withDbRetry` runs its function once (a spy, so the retry wrapper is pinned).
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration, neonOverPglite } from './pglite-migrations';

const mocks = vi.hoisted(() => ({
  sql: null as unknown,
  withDbRetry: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => fn()),
}));

vi.mock('../_lib/db.js', () => ({
  getDb: () => mocks.sql,
  withDbRetry: mocks.withDbRetry,
}));

import { BUCKET_S } from '../_lib/net-flow-repair.js';
import {
  readStoredLabels,
  readWsNetFlow,
} from '../_lib/net-flow-repair-store.js';

const DATE = '2026-12-15'; // EST: ET is UTC-5
/** An ET clock time on DATE as an ISO instant. */
const iso = (hms: string) => `${DATE}T${hms}-05:00`;
/** An ET clock time on DATE as epoch ms. */
const at = (hms: string) => Date.parse(iso(hms));

let pg: PGlite;
let realSql: unknown;

beforeAll(async () => {
  pg = await PGlite.create();
  await applyMigration(pg, 121);
  await applyMigration(pg, 4);
  // #48 adds otm_ncp and otm_npp to flow_data, so the table is the production one.
  await applyMigration(pg, 48);
  await pg.query(`SET TimeZone = 'America/Chicago'`);
  realSql = neonOverPglite(pg);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  mocks.sql = realSql;
  mocks.withDbRetry.mockClear();
  await pg.query('TRUNCATE ws_net_flow_per_ticker, flow_data RESTART IDENTITY');
});

/** Answer the next read with these rows instead of asking the database. */
function answerWith(rows: unknown[]) {
  mocks.sql = { query: () => Promise.resolve(rows) };
}

/** One websocket tick (a per-tick delta); premiums as text so no float blurs them. */
async function insertTick(
  ticker: string,
  time: string,
  ncp: string,
  npp: string,
  callVol = 1,
  putVol = 1,
) {
  await pg.query(
    `INSERT INTO ws_net_flow_per_ticker
       (ticker, ts, net_call_prem, net_call_vol, net_put_prem, net_put_vol, raw_payload)
     VALUES ($1, $2::timestamptz, $3, $4, $5, $6, '{}'::jsonb)`,
    [ticker, iso(time), ncp, callVol, npp, putVol],
  );
}

describe('readWsNetFlow', () => {
  it('sums each 30-s bucket in exact cents', async () => {
    await insertTick('SPY', '10:00:05', '0.10', '-0.05', 5, -2);
    await insertTick('SPY', '10:00:25', '0.20', '-0.10', 7, 4);
    await insertTick('SPY', '10:00:31', '0.30', '0.25', -1, 9);

    const { buckets } = await readWsNetFlow(
      ['SPY'],
      iso('10:00:00'),
      iso('10:01:00'),
    );

    // 0.10 + 0.20 is 0.30000000000000004 in binary floating point: the sum is
    // taken in NUMERIC and read as text, so it is exactly 30 cents.
    expect(buckets).toEqual([
      { startMs: at('10:00:00'), ncp: 30, npp: -15, callVol: 12, putVol: 2 },
      { startMs: at('10:00:30'), ncp: 30, npp: 25, callVol: -1, putVol: 9 },
    ]);
    // The statement's hard-coded 30 is BUCKET_S: if either changes without the
    // other, the buckets are no longer BUCKET_S seconds apart.
    const [first, second] = buckets;
    expect(second?.startMs).toBe(
      (first?.startMs ?? Number.NaN) + BUCKET_S * 1000,
    );
  });

  it('puts a tick at :29.999 in the earlier bucket and one at :30.000 in the later', async () => {
    await insertTick('SPY', '10:00:29.999', '1.00', '0.00');
    await insertTick('SPY', '10:00:30.000', '2.00', '0.00');

    const { buckets } = await readWsNetFlow(
      ['SPY'],
      iso('10:00:00'),
      iso('10:01:00'),
    );

    expect(buckets.map((b) => [b.startMs, b.ncp])).toEqual([
      [at('10:00:00'), 100],
      [at('10:00:30'), 200],
    ]);
  });

  it('keeps cents exact on a large sum', async () => {
    await insertTick('SPY', '10:00:01', '123456789012.34', '-98765432109.87');
    await insertTick('SPY', '10:00:02', '0.01', '0.01');

    const { buckets } = await readWsNetFlow(
      ['SPY'],
      iso('10:00:00'),
      iso('10:01:00'),
    );

    expect(buckets).toHaveLength(1);
    expect(buckets[0]?.ncp).toBe(12345678901235);
    expect(buckets[0]?.npp).toBe(-9876543210986);
  });

  it('reads [start, end): a tick at start is in, a tick at end is out, another ticker is out', async () => {
    await insertTick('SPY', '09:59:59.999', '8.00', '0.00'); // 1 ms before start: out
    await insertTick('SPY', '10:00:00.000', '1.00', '0.00'); // at start: in
    await insertTick('SPY', '10:00:59.999', '2.00', '0.00'); // 1 ms before end: in
    await insertTick('SPY', '10:01:00.000', '4.00', '0.00'); // at end: out
    await insertTick('QQQ', '10:00:30', '16.00', '0.00'); // another ticker: out

    const spy = await readWsNetFlow(['SPY'], iso('10:00:00'), iso('10:01:00'));
    const qqq = await readWsNetFlow(['QQQ'], iso('10:00:00'), iso('10:01:00'));

    expect(spy.buckets.map((b) => [b.startMs, b.ncp])).toEqual([
      [at('10:00:00'), 100],
      [at('10:00:30'), 200],
    ]);
    expect(qqq.buckets.map((b) => [b.startMs, b.ncp])).toEqual([
      [at('10:00:30'), 1600],
    ]);
  });

  it('returns the stretch from the window start to the first tick, between ticks, and from the last tick to the end', async () => {
    await insertTick('SPY', '10:00:20', '1.00', '0.00');
    await insertTick('SPY', '10:00:23', '1.00', '0.00'); // 3 s after the last: no stretch
    await insertTick('SPY', '10:00:50', '1.00', '0.00');
    await insertTick('SPY', '10:01:30', '1.00', '0.00');

    const { gaps } = await readWsNetFlow(
      ['SPY'],
      iso('10:00:00'),
      iso('10:02:00'),
    );

    expect(gaps).toEqual([
      { startMs: at('10:00:00'), endMs: at('10:00:20') }, // start to the first tick
      { startMs: at('10:00:23'), endMs: at('10:00:50') }, // between ticks
      { startMs: at('10:00:50'), endMs: at('10:01:30') }, // between ticks
      { startMs: at('10:01:30'), endMs: at('10:02:00') }, // last tick to the end
    ]);
  });

  it('keeps a stretch of exactly 10 s and drops one of 9.999 s', async () => {
    // Start to the first tick is exactly 10 s: kept. The next stretch is
    // 9.999 s and the last, to the window end, is 1 ms: both dropped.
    await insertTick('SPY', '10:00:10.000', '1.00', '0.00');
    await insertTick('SPY', '10:00:19.999', '1.00', '0.00');

    const { gaps } = await readWsNetFlow(
      ['SPY'],
      iso('10:00:00'),
      iso('10:00:20'),
    );

    expect(gaps).toEqual([
      { startMs: at('10:00:00'), endMs: at('10:00:10.000') },
    ]);
  });

  it('a window with no ticks is one stretch from start to end and no buckets', async () => {
    await insertTick('QQQ', '10:00:30', '1.00', '0.00'); // another ticker only

    const read = await readWsNetFlow(['SPY'], iso('10:00:00'), iso('10:01:00'));

    expect(read).toEqual({
      buckets: [],
      gaps: [{ startMs: at('10:00:00'), endMs: at('10:01:00') }],
    });
  });

  describe('a list of tickers (spx_flow sums SPX and SPXW)', () => {
    // Window 10:00:00 to 10:01:00. SPX ticks at :02, :20 and :50; SPXW at :11, :35
    // and, with SPX, at :50. SPY ticks too, and is never in the list.
    async function seedSpx() {
      await insertTick('SPX', '10:00:02', '1.00', '-0.50', 3, -1);
      await insertTick('SPX', '10:00:20', '0.10', '0.20', 2, 2);
      await insertTick('SPX', '10:00:50', '4.00', '1.00', 5, -3);
      await insertTick('SPXW', '10:00:11', '0.20', '-0.10', 7, 1);
      await insertTick('SPXW', '10:00:35', '8.00', '2.00', 1, 1);
      await insertTick('SPXW', '10:00:50', '0.50', '0.00', 1, 1);
      await insertTick('SPY', '10:00:25', '100.00', '100.00', 99, 99);
    }

    it('sums each bucket over the tickers, in exact cents', async () => {
      await seedSpx();

      const { buckets } = await readWsNetFlow(
        ['SPX', 'SPXW'],
        iso('10:00:00'),
        iso('10:01:00'),
      );

      // :00 bucket: 1.00 + 0.10 + 0.20 = 1.30 and -0.50 + 0.20 - 0.10 = -0.40.
      // :30 bucket: 4.00 + 8.00 + 0.50 = 12.50 and 1.00 + 2.00 + 0.00 = 3.00.
      expect(buckets).toEqual([
        { startMs: at('10:00:00'), ncp: 130, npp: -40, callVol: 12, putVol: 2 },
        {
          startMs: at('10:00:30'),
          ncp: 1250,
          npp: 300,
          callVol: 7,
          putVol: -1,
        },
      ]);
    });

    it('has a stretch only where neither ticker ticks, and none for two ticks at one instant', async () => {
      await seedSpx();

      const { gaps } = await readWsNetFlow(
        ['SPX', 'SPXW'],
        iso('10:00:00'),
        iso('10:01:00'),
      );

      // SPX alone is silent from :02 to :20 (18 s), but SPXW's tick at :11 cuts that
      // into 9 s and 9 s, both under the 10 s floor. Both tick at :50, so the zero-length
      // stretch between them is no stretch at all.
      expect(gaps).toEqual([
        { startMs: at('10:00:20'), endMs: at('10:00:35') },
        { startMs: at('10:00:35'), endMs: at('10:00:50') },
        { startMs: at('10:00:50'), endMs: at('10:01:00') },
      ]);
    });

    it('reads a one-ticker list as the ticker alone, whatever the other tickers did', async () => {
      await seedSpx();

      const spx = await readWsNetFlow(
        ['SPX'],
        iso('10:00:00'),
        iso('10:01:00'),
      );
      const spxw = await readWsNetFlow(
        ['SPXW'],
        iso('10:00:00'),
        iso('10:01:00'),
      );

      expect(spx.buckets).toEqual([
        { startMs: at('10:00:00'), ncp: 110, npp: -30, callVol: 5, putVol: 1 },
        { startMs: at('10:00:30'), ncp: 400, npp: 100, callVol: 5, putVol: -3 },
      ]);
      expect(spx.gaps).toEqual([
        { startMs: at('10:00:02'), endMs: at('10:00:20') },
        { startMs: at('10:00:20'), endMs: at('10:00:50') },
        { startMs: at('10:00:50'), endMs: at('10:01:00') },
      ]);
      expect(spxw.buckets).toEqual([
        { startMs: at('10:00:00'), ncp: 20, npp: -10, callVol: 7, putVol: 1 },
        { startMs: at('10:00:30'), ncp: 850, npp: 200, callVol: 2, putVol: 2 },
      ]);
      expect(spxw.gaps).toEqual([
        { startMs: at('10:00:00'), endMs: at('10:00:11') },
        { startMs: at('10:00:11'), endMs: at('10:00:35') },
        { startMs: at('10:00:35'), endMs: at('10:00:50') },
        { startMs: at('10:00:50'), endMs: at('10:01:00') },
      ]);
    });

    it('is one stretch from start to end when no listed ticker ticks', async () => {
      await insertTick('SPY', '10:00:30', '1.00', '0.00');

      const read = await readWsNetFlow(
        ['SPX', 'SPXW'],
        iso('10:00:00'),
        iso('10:01:00'),
      );

      expect(read).toEqual({
        buckets: [],
        gaps: [{ startMs: at('10:00:00'), endMs: at('10:01:00') }],
      });
    });

    it('throws on an empty list instead of reading it as a silent day (R4)', async () => {
      await insertTick('SPX', '10:00:30', '1.00', '0.00');

      await expect(
        readWsNetFlow([], iso('10:00:00'), iso('10:01:00')),
      ).rejects.toThrow(/no tickers/);
    });

    it('names every ticker of the list in a bad row error', async () => {
      answerWith([
        {
          kind: 'bucket',
          start_ms: 1_000,
          end_ms: null,
          ncp: null,
          npp: '2.00',
          call_vol: 3,
          put_vol: 4,
        },
      ]);

      await expect(
        readWsNetFlow(['SPX', 'SPXW'], iso('10:00:00'), iso('10:01:00')),
      ).rejects.toThrow(/SPX\+SPXW ws row 0: ncp/);
    });
  });

  it('returns buckets and stretches each sorted by start, whatever order the rows come in', async () => {
    // The statement has no ORDER BY (its text is the one Phase 0 replayed), so
    // Postgres may return the groups in any order.
    const bucket = (startMs: number) => ({
      kind: 'bucket',
      start_ms: startMs,
      end_ms: null,
      ncp: '0.01',
      npp: '0.02',
      call_vol: 1,
      put_vol: 2,
    });
    const gap = (startMs: number, endMs: number) => ({
      kind: 'gap',
      start_ms: startMs,
      end_ms: endMs,
      ncp: null,
      npp: null,
      call_vol: null,
      put_vol: null,
    });
    answerWith([
      bucket(60_000),
      gap(300_000, 320_000),
      bucket(0),
      gap(100_000, 120_000),
      bucket(30_000),
    ]);

    const read = await readWsNetFlow(['SPY'], iso('10:00:00'), iso('10:01:00'));

    expect(read.buckets.map((b) => b.startMs)).toEqual([0, 30_000, 60_000]);
    expect(read.gaps).toEqual([
      { startMs: 100_000, endMs: 120_000 },
      { startMs: 300_000, endMs: 320_000 },
    ]);
  });

  it('runs inside withDbRetry with 2 retries and a 10 s attempt timeout', async () => {
    await readWsNetFlow(['SPY'], iso('10:00:00'), iso('10:01:00'));

    expect(mocks.withDbRetry).toHaveBeenCalledTimes(1);
    expect(mocks.withDbRetry).toHaveBeenCalledWith(
      expect.any(Function),
      2,
      10_000,
    );
  });

  it('throws when the read is rejected (R4)', async () => {
    await pg.query('DROP TABLE ws_net_flow_per_ticker');
    try {
      await expect(
        readWsNetFlow(['SPY'], iso('10:00:00'), iso('10:01:00')),
      ).rejects.toThrow(/ws_net_flow_per_ticker/);
    } finally {
      await applyMigration(pg, 121);
    }
  });

  describe('a row of a shape the read does not expect throws and names what was wrong (R4)', () => {
    const BUCKET = {
      kind: 'bucket',
      start_ms: 1_000,
      end_ms: null,
      ncp: '1.00',
      npp: '2.00',
      call_vol: 3,
      put_vol: 4,
    };
    const GAP = {
      kind: 'gap',
      start_ms: 1_000,
      end_ms: 20_000,
      ncp: null,
      npp: null,
      call_vol: null,
      put_vol: null,
    };

    it.each<[string, Record<string, unknown>, RegExp]>([
      ['an unknown kind', { ...BUCKET, kind: 'tick' }, /unknown kind.*tick/],
      [
        'a bucket start_ms of text',
        { ...BUCKET, start_ms: 'soon' },
        /start_ms/,
      ],
      [
        'a bucket start_ms of NaN',
        { ...BUCKET, start_ms: Number.NaN },
        /start_ms/,
      ],
      ['a bucket ncp that is null', { ...BUCKET, ncp: null }, /ncp/],
      ['a bucket npp that is a number', { ...BUCKET, npp: 2 }, /npp/],
      [
        'a bucket call_vol that is null',
        { ...BUCKET, call_vol: null },
        /call_vol/,
      ],
      ['a bucket put_vol of text', { ...BUCKET, put_vol: '4' }, /put_vol/],
      [
        'a bucket call_vol that is not an integer',
        { ...BUCKET, call_vol: 1.5 },
        /call_vol is not an integer: 1\.5/,
      ],
      [
        'a bucket put_vol that is not an integer',
        { ...BUCKET, put_vol: 1.5 },
        /put_vol is not an integer: 1\.5/,
      ],
      ['a gap start_ms that is null', { ...GAP, start_ms: null }, /start_ms/],
      ['a gap end_ms of text', { ...GAP, end_ms: 'later' }, /end_ms/],
    ])('%s', async (_name, bad, message) => {
      // The bad row comes last, so a read that only checked the first row
      // would pass it.
      answerWith([BUCKET, GAP, bad]);

      await expect(
        readWsNetFlow(['SPY'], iso('10:00:00'), iso('10:01:00')),
      ).rejects.toThrow(message);
    });
  });
});

/** One stored label. `date` is the label's session date; `timestamp` the label instant. */
async function insertLabel(
  date: string,
  timestamp: string,
  source: string,
  ncp: string | null,
  npp: string | null,
  netVolume: number | null,
) {
  await pg.query(
    `INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume)
     VALUES ($1::date, $2::timestamptz, $3, $4, $5, $6)`,
    [date, timestamp, source, ncp, npp, netVolume],
  );
}

describe('readStoredLabels', () => {
  it('returns the date and source asked for, in cents, with label_ms', async () => {
    // Inserted out of order: the read returns them by label time.
    await insertLabel(
      DATE,
      '2026-12-15T12:35:00Z',
      'spy_flow',
      '1234.56',
      '-78.90',
      12,
    );
    await insertLabel(
      DATE,
      '2026-12-15T12:30:00Z',
      'spy_flow',
      '0.10',
      '0.20',
      -3,
    );
    await insertLabel(
      DATE,
      '2026-12-15T12:30:00Z',
      'qqq_flow',
      '999.00',
      '999.00',
      9,
    );
    await insertLabel(
      '2026-12-16',
      '2026-12-16T12:30:00Z',
      'spy_flow',
      '5.00',
      '5.00',
      5,
    );

    const labels = await readStoredLabels(DATE, 'spy_flow');

    expect(labels).toEqual([
      {
        labelMs: Date.parse('2026-12-15T12:30:00Z'),
        ncp: 10,
        npp: 20,
        netVolume: -3,
      },
      {
        labelMs: Date.parse('2026-12-15T12:35:00Z'),
        ncp: 123456,
        npp: -7890,
        netVolume: 12,
      },
    ]);
  });

  it('keeps a NULL ncp, npp or net_volume as null', async () => {
    await insertLabel(
      DATE,
      '2026-12-15T12:30:00Z',
      'spy_flow',
      null,
      '5.00',
      7,
    );
    await insertLabel(
      DATE,
      '2026-12-15T12:35:00Z',
      'spy_flow',
      '1.00',
      null,
      8,
    );
    await insertLabel(
      DATE,
      '2026-12-15T12:40:00Z',
      'spy_flow',
      '2.00',
      '3.00',
      null,
    );

    const labels = await readStoredLabels(DATE, 'spy_flow');

    expect(labels.map((l) => [l.ncp, l.npp, l.netVolume])).toEqual([
      [null, 500, 7],
      [100, null, 8],
      [200, 300, null],
    ]);
  });

  it('returns an empty list for a day and source with no rows', async () => {
    await insertLabel(
      DATE,
      '2026-12-15T12:30:00Z',
      'qqq_flow',
      '1.00',
      '1.00',
      1,
    );

    expect(await readStoredLabels(DATE, 'spy_flow')).toEqual([]);
  });

  it('runs inside withDbRetry with 2 retries and a 10 s attempt timeout', async () => {
    await readStoredLabels(DATE, 'spy_flow');

    expect(mocks.withDbRetry).toHaveBeenCalledTimes(1);
    expect(mocks.withDbRetry).toHaveBeenCalledWith(
      expect.any(Function),
      2,
      10_000,
    );
  });

  it('throws when the read is rejected (R4)', async () => {
    mocks.sql = {
      query: () => Promise.reject(new Error('connection lost')),
    };

    await expect(readStoredLabels(DATE, 'spy_flow')).rejects.toThrow(
      'connection lost',
    );
  });

  describe('a row of a shape the read does not expect throws and names what was wrong (R4)', () => {
    const LABEL = {
      label_ms: 1_000,
      ncp: '1.00',
      npp: '2.00',
      net_volume: 3,
    };

    it.each<[string, Record<string, unknown>, RegExp]>([
      ['a label_ms of text', { ...LABEL, label_ms: 'noon' }, /label_ms/],
      ['a label_ms of NaN', { ...LABEL, label_ms: Number.NaN }, /label_ms/],
      ['an ncp that is a number', { ...LABEL, ncp: 1 }, /ncp/],
      ['an npp that is a number', { ...LABEL, npp: 2 }, /npp/],
      ['a net_volume of text', { ...LABEL, net_volume: '3' }, /net_volume/],
      [
        'a net_volume that is not an integer',
        { ...LABEL, net_volume: 1.5 },
        /net_volume is not an integer: 1\.5/,
      ],
    ])('%s', async (_name, bad, message) => {
      answerWith([LABEL, bad]);

      await expect(readStoredLabels(DATE, 'spy_flow')).rejects.toThrow(message);
    });
  });
});
