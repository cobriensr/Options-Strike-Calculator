// @vitest-environment node

/**
 * REAL-SQL test for the net-flow repair's database access after the close: the
 * two reads, the websocket's 30-second buckets and no-tick stretches for one
 * ticker and window (`readWsNetFlow`) and the stored `flow_data` labels for one
 * date and source (`readStoredLabels`), the write
 * (`writeNetFlowRepair`: one upsert into `flow_data` with its revisions in
 * `flow_data_revisions`), and the read build-features makes before a daily run
 * (`repairedDaysToRebuild`: which earlier days a repair rewrote after the ET
 * midnight that ends look 3). The statements run against
 * pglite (real Postgres in WASM) on tables built by the real migrations: #121
 * (`ws_net_flow_per_ticker`), #4 and #48 (`flow_data`), #206
 * (`flow_data_revisions`).
 *
 * The session zone is America/Chicago on purpose, so a read that depended on
 * the session zone (UTC on Neon) would show up here as a wrong bucket.
 *
 * Spec: docs/superpowers/specs/2026-12-16-net-flow-repair-design.md.
 *
 * Only the DB handle is replaced: `getDb` returns the pglite-backed client and
 * `withDbRetry` runs its function once (a spy, so the retry wrapper is pinned:
 * the reads use it and the write must not).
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
import type { RepairRow } from '../_lib/net-flow-repair.js';
import { NET_FLOW_SOURCES } from '../_lib/net-flow-labels.js';
import {
  REPAIR_WRITER,
  SEED_WRITER,
  readStoredLabels,
  repairedDaysToRebuild,
  readWsNetFlow,
  writeNetFlowRepair,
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
  await applyMigration(pg, 206);
  await pg.query(`SET TimeZone = 'America/Chicago'`);
  realSql = neonOverPglite(pg);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  mocks.sql = realSql;
  mocks.withDbRetry.mockClear();
  await pg.query(
    'TRUNCATE ws_net_flow_per_ticker, flow_data, flow_data_revisions RESTART IDENTITY',
  );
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

// ── writeNetFlowRepair ───────────────────────────────────────

// Three labels of DATE: 10:00, 10:05 and 10:10 ET.
const L1 = '2026-12-15T15:00:00.000Z';
const L2 = '2026-12-15T15:05:00.000Z';
const L3 = '2026-12-15T15:10:00.000Z';

/** The ISO instant `seconds` after `iso`. */
const plus = (iso: string, seconds: number) =>
  new Date(Date.parse(iso) + seconds * 1000).toISOString();

/** One repair row: premiums in cents, the cutoff in seconds past the label. */
const repairRow = (
  label: string,
  ncp: number,
  npp: number,
  netVolume: number,
  cutoffS = 90,
): RepairRow => ({ label, cutoffS, ncp, npp, netVolume });

/** A stored `flow_data` row, with the `created_at` the rollup would have stamped. */
async function storeLabel(
  date: string,
  label: string,
  source: string,
  ncp: string,
  npp: string,
  netVolume: number,
  createdAt: string,
) {
  await pg.query(
    `INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume, created_at)
     VALUES ($1::date, $2::timestamptz, $3, $4, $5, $6, $7::timestamptz)`,
    [date, label, source, ncp, npp, netVolume, createdAt],
  );
}

interface FlowRow {
  id: number;
  label: string;
  ncp: string | null;
  npp: string | null;
  net_volume: number | null;
  created_ms: number;
}

/** Every `flow_data` row of one source, by label, with `created_at` as epoch ms. */
async function flowRows(source: string, date = DATE): Promise<FlowRow[]> {
  const result = await pg.query<FlowRow>(
    `SELECT id, to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"') AS label,
            ncp::text AS ncp, npp::text AS npp, net_volume,
            (extract(epoch FROM created_at) * 1000)::float8 AS created_ms
     FROM flow_data WHERE date = $1::date AND source = $2 ORDER BY timestamp`,
    [date, source],
  );
  return result.rows;
}

interface Revision {
  writer: string;
  is_first: boolean;
  seen_ms: number;
  ncp: string | null;
  npp: string | null;
  net_volume: number | null;
}

/** The revision log of one label of `spy_flow`, in the order readers take it: (seen_at, id). */
async function revisionsOf(label: string): Promise<Revision[]> {
  const result = await pg.query<Revision>(
    `SELECT writer, is_first, (extract(epoch FROM seen_at) * 1000)::float8 AS seen_ms,
            ncp::text AS ncp, npp::text AS npp, net_volume
     FROM flow_data_revisions
     WHERE source = 'spy_flow' AND timestamp = $1::timestamptz
     ORDER BY seen_at, id`,
    [label],
  );
  return result.rows;
}

async function revisionCount(): Promise<number> {
  const result = await pg.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM flow_data_revisions',
  );
  return result.rows[0]?.n ?? -1;
}

describe('writeNetFlowRepair', () => {
  it('the two writer names are the ones the spec fixes', () => {
    expect(REPAIR_WRITER).toBe('fetch-net-flow-history');
    expect(SEED_WRITER).toBe('uw-stream-rollup');
  });

  it('an insert stamps created_at = label + cutoff', async () => {
    // A 90-s label and a 300-s one (a label whose window closed by 09:26 ET):
    // the prior-day reader takes the newest created_at as the day's close.
    const outcome = await writeNetFlowRepair(DATE, 'spy_flow', [
      repairRow(L1, 123_456_789_012, -5, 9, 90),
      repairRow(L2, 100, 200, 3, 300),
    ]);

    const rows = await flowRows('spy_flow');
    expect(rows.map((r) => [r.label, r.created_ms])).toEqual([
      [L1, Date.parse(plus(L1, 90))],
      [L2, Date.parse(plus(L2, 300))],
    ]);
    // Integer cents become exact dollars-and-cents text: no float in between.
    expect(rows.map((r) => [r.ncp, r.npp, r.net_volume])).toEqual([
      ['1234567890.12', '-0.05', 9],
      ['1.00', '2.00', 3],
    ]);
    expect(outcome).toEqual({
      inserted: expect.arrayContaining([L1, L2]),
      updated: [],
    });
    expect(outcome.inserted).toHaveLength(2);
  });

  it('an update changes ncp, npp and net_volume and leaves created_at and id alone', async () => {
    // Not label + the row's cutoff (90 s): a write that set created_at would
    // change it, which a stored value equal to the proposed one would hide.
    const oldCreated = plus(L1, 120);
    await storeLabel(DATE, L1, 'spy_flow', '10.00', '20.00', 4, oldCreated);
    // The same label under another source and under another date: neither is touched.
    await storeLabel(DATE, L1, 'qqq_flow', '10.00', '20.00', 4, oldCreated);
    await storeLabel(
      '2026-12-14',
      L1,
      'spy_flow',
      '10.00',
      '20.00',
      4,
      oldCreated,
    );
    const [before] = await flowRows('spy_flow');

    const outcome = await writeNetFlowRepair(DATE, 'spy_flow', [
      repairRow(L1, 5000, -300, 12, 90),
    ]);

    const [after] = await flowRows('spy_flow');
    expect(after).toEqual({
      id: before?.id,
      label: L1,
      ncp: '50.00',
      npp: '-3.00',
      net_volume: 12,
      created_ms: Date.parse(oldCreated),
    });
    expect(outcome).toEqual({ inserted: [], updated: [L1] });
    expect((await flowRows('qqq_flow'))[0]).toMatchObject({
      ncp: '10.00',
      npp: '20.00',
      net_volume: 4,
    });
    expect((await flowRows('spy_flow', '2026-12-14'))[0]).toMatchObject({
      ncp: '10.00',
      npp: '20.00',
      net_volume: 4,
    });
  });

  it('an update seeds the original once, as uw-stream-rollup at its old created_at, then logs the new row', async () => {
    const oldCreated = plus(L1, 90);
    await storeLabel(DATE, L1, 'spy_flow', '10.00', '20.00', 4, oldCreated);
    // The same label under another source and another date has other values:
    // the seed is read from the row being updated, never from these.
    await storeLabel(DATE, L1, 'qqq_flow', '77.00', '88.00', 9, oldCreated);
    await storeLabel(
      '2026-12-14',
      L1,
      'spy_flow',
      '55.00',
      '66.00',
      8,
      oldCreated,
    );

    await writeNetFlowRepair(DATE, 'spy_flow', [
      repairRow(L1, 5000, -300, 12, 90),
    ]);

    // Ordered by (seen_at, id), the order the as-of readers use. The ids are
    // not asserted: Postgres runs the two log inserts in no set order.
    expect(await revisionsOf(L1)).toEqual([
      {
        writer: 'uw-stream-rollup',
        is_first: true,
        seen_ms: Date.parse(oldCreated),
        ncp: '10.00',
        npp: '20.00',
        net_volume: 4,
      },
      {
        writer: 'fetch-net-flow-history',
        is_first: false,
        seen_ms: expect.any(Number),
        ncp: '50.00',
        npp: '-3.00',
        net_volume: 12,
      },
    ]);
  });

  it('an insert is logged with is_first true and seeds nothing', async () => {
    await writeNetFlowRepair(DATE, 'spy_flow', [
      repairRow(L1, 12_345, -678, 9, 90),
    ]);

    expect(await revisionsOf(L1)).toEqual([
      {
        writer: 'fetch-net-flow-history',
        is_first: true,
        seen_ms: expect.any(Number),
        ncp: '123.45',
        npp: '-6.78',
        net_volume: 9,
      },
    ]);
  });

  it('a row that already has a revision is not seeded again', async () => {
    const oldCreated = plus(L1, 90);
    await storeLabel(DATE, L1, 'spy_flow', '10.00', '20.00', 4, oldCreated);
    // An earlier writer already logged this label: its original is in the log.
    await pg.query(
      `INSERT INTO flow_data_revisions (date, timestamp, source, ncp, npp, net_volume, seen_at, writer, is_first)
       VALUES ($1::date, $2::timestamptz, 'spy_flow', 10, 20, 4, $3::timestamptz, 'earlier-writer', true)`,
      [DATE, L1, oldCreated],
    );

    await writeNetFlowRepair(DATE, 'spy_flow', [
      repairRow(L1, 5000, -300, 12, 90),
    ]);

    const log = await revisionsOf(L1);
    expect(log.map((r) => [r.writer, r.is_first])).toEqual([
      ['earlier-writer', true],
      ['fetch-net-flow-history', false],
    ]);
  });

  it('a second run with the same rows writes and logs nothing', async () => {
    await storeLabel(DATE, L2, 'spy_flow', '10.00', '20.00', 4, plus(L2, 90));
    const rows = [
      repairRow(L1, 12_345, -678, 9, 90), // an insert
      repairRow(L2, 5000, -300, 12, 90), // an update
    ];

    const first = await writeNetFlowRepair(DATE, 'spy_flow', rows);
    const logAfterFirst = await revisionCount();
    const flowAfterFirst = await flowRows('spy_flow');
    const second = await writeNetFlowRepair(DATE, 'spy_flow', rows);

    expect(first).toEqual({ inserted: [L1], updated: [L2] });
    // The insert logs one row, the update a seed and a row.
    expect(logAfterFirst).toBe(3);
    expect(second).toEqual({ inserted: [], updated: [] });
    expect(await revisionCount()).toBe(logAfterFirst);
    expect(await flowRows('spy_flow')).toEqual(flowAfterFirst);
  });

  it('an unchanged row in the batch writes no revision', async () => {
    await storeLabel(DATE, L1, 'spy_flow', '10.00', '20.00', 4, plus(L1, 90));
    await storeLabel(DATE, L2, 'spy_flow', '10.00', '20.00', 4, plus(L2, 90));

    const outcome = await writeNetFlowRepair(DATE, 'spy_flow', [
      repairRow(L1, 1000, 2000, 4, 90), // equal to what is stored
      repairRow(L2, 5000, -300, 12, 90),
    ]);

    expect(outcome).toEqual({ inserted: [], updated: [L2] });
    expect(await revisionsOf(L1)).toEqual([]);
    expect(await revisionsOf(L2)).toHaveLength(2);
  });

  describe('a rejected log insert rejects the write and flow_data does not change (R4)', () => {
    it('when the log table is gone', async () => {
      await storeLabel(DATE, L1, 'spy_flow', '10.00', '20.00', 4, plus(L1, 90));
      const unchanged = await flowRows('spy_flow');
      await pg.query('DROP TABLE flow_data_revisions');
      try {
        await expect(
          writeNetFlowRepair(DATE, 'spy_flow', [
            repairRow(L1, 5000, -300, 12, 90), // an update
            repairRow(L2, 100, 200, 3, 90), // an insert
          ]),
        ).rejects.toThrow(/flow_data_revisions/);

        expect(await flowRows('spy_flow')).toEqual(unchanged);
      } finally {
        await applyMigration(pg, 206);
      }
    });

    it('when the log insert fails while the statement runs, the upsert is rolled back with it', async () => {
      // The table exists, so the statement plans; the trigger fails the log
      // insert mid-statement, after the upsert has changed flow_data. One
      // statement is all or nothing, so the upsert must not survive.
      await storeLabel(DATE, L1, 'spy_flow', '10.00', '20.00', 4, plus(L1, 90));
      const unchanged = await flowRows('spy_flow');
      await pg.exec(`
        CREATE FUNCTION reject_revision() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'revision rejected'; END
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER reject_revision BEFORE INSERT ON flow_data_revisions
          FOR EACH ROW EXECUTE FUNCTION reject_revision();
      `);
      try {
        await expect(
          writeNetFlowRepair(DATE, 'spy_flow', [
            repairRow(L1, 5000, -300, 12, 90), // an update
            repairRow(L2, 100, 200, 3, 90), // an insert
          ]),
        ).rejects.toThrow(/revision rejected/);

        expect(await flowRows('spy_flow')).toEqual(unchanged);
        expect(await revisionCount()).toBe(0);
      } finally {
        await pg.exec(`
          DROP TRIGGER reject_revision ON flow_data_revisions;
          DROP FUNCTION reject_revision();
        `);
      }
    });
  });

  it('returns the labels the statement inserted and updated, as ISO strings', async () => {
    await storeLabel(DATE, L2, 'spy_flow', '10.00', '20.00', 4, plus(L2, 90));

    const outcome = await writeNetFlowRepair(DATE, 'spy_flow', [
      repairRow(L3, 300, 400, 5, 90),
      repairRow(L1, 100, 200, 3, 90),
      repairRow(L2, 5000, -300, 12, 90),
    ]);

    // RETURNING comes back in no set order.
    expect([...outcome.inserted].sort()).toEqual([L1, L3]);
    expect(outcome.updated).toEqual([L2]);
  });

  it('an empty batch runs no query', async () => {
    const query = vi.fn();
    mocks.sql = { query };

    const outcome = await writeNetFlowRepair(DATE, 'spy_flow', []);

    expect(outcome).toEqual({ inserted: [], updated: [] });
    expect(query).not.toHaveBeenCalled();
  });

  it('does not run inside withDbRetry: a retried attempt could find every value equal and send no alert', async () => {
    await writeNetFlowRepair(DATE, 'spy_flow', [
      repairRow(L1, 100, 200, 3, 90),
    ]);

    expect(mocks.withDbRetry).not.toHaveBeenCalled();
  });

  describe('a hung request is cut off after 60 s (R4)', () => {
    it('the statement is sent with a 60-second abort signal in the fetchOptions of the driver', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      const query = vi.fn().mockResolvedValue([]);
      mocks.sql = { query };
      try {
        await writeNetFlowRepair(DATE, 'spy_flow', [
          repairRow(L1, 100, 200, 3, 90),
        ]);

        expect(query).toHaveBeenCalledTimes(1);
        // The third argument of `query(text, params, queryOpts)`: the driver
        // merges `fetchOptions` into the options it passes to `fetch`.
        const opts = query.mock.calls[0]?.[2] as {
          fetchOptions: { signal: AbortSignal };
        };
        expect(timeout).toHaveBeenCalledTimes(1);
        expect(timeout).toHaveBeenCalledWith(60_000);
        expect(opts).toEqual({
          fetchOptions: { signal: expect.any(AbortSignal) },
        });
        expect(opts.fetchOptions.signal).toBe(timeout.mock.results[0]?.value);
      } finally {
        timeout.mockRestore();
      }
    });

    it('an aborted request rejects the write as it comes, and is not retried', async () => {
      // What the driver throws when `fetch` rejects on the signal.
      const aborted = new Error(
        'Error connecting to database: TimeoutError: The operation was aborted due to timeout',
      );
      mocks.sql = { query: vi.fn().mockRejectedValue(aborted) };

      await expect(
        writeNetFlowRepair(DATE, 'spy_flow', [repairRow(L1, 100, 200, 3, 90)]),
      ).rejects.toBe(aborted);
      expect(mocks.withDbRetry).not.toHaveBeenCalled();
    });
  });

  describe('a returned row of a shape the write does not expect throws and names what was wrong (R4)', () => {
    it.each<[string, Record<string, unknown>, RegExp]>([
      [
        'a label_ms of text',
        { label_ms: 'noon', is_first: true },
        /label_ms is not a finite number/,
      ],
      [
        'a label_ms of NaN',
        { label_ms: Number.NaN, is_first: true },
        /label_ms is not a finite number/,
      ],
      [
        'an is_first of text',
        { label_ms: 1_000, is_first: 'yes' },
        /is_first is not a boolean/,
      ],
      [
        'an is_first that is null',
        { label_ms: 1_000, is_first: null },
        /is_first is not a boolean/,
      ],
    ])('%s', async (_name, bad, message) => {
      // The bad row comes last, so a check of the first row alone would pass it.
      answerWith([{ label_ms: 1_000, is_first: false }, bad]);

      await expect(
        writeNetFlowRepair(DATE, 'spy_flow', [repairRow(L1, 100, 200, 3, 90)]),
      ).rejects.toThrow(message);
    });
  });
});

// ── repairedDaysToRebuild ────────────────────────────────────

/**
 * One revision row of `date`'s label at 15:00 UTC, seen at `seenAt`. Only the
 * columns the read looks at vary: the day, the source, the writer and the
 * instant.
 */
async function insertRevision(
  date: string,
  seenAt: string,
  source = 'spy_flow',
  writer: string = REPAIR_WRITER,
) {
  await pg.query(
    `INSERT INTO flow_data_revisions
       (date, timestamp, source, ncp, npp, net_volume, seen_at, writer, is_first)
     VALUES ($1::date, $2::timestamptz, $3, 1, 1, 1, $4::timestamptz, $5, false)`,
    [date, `${date}T15:00:00Z`, source, seenAt, writer],
  );
}

// ── repairedDaysToRebuild ────────────────────────────────────

/**
 * `repairedDaysToRebuild(sinceDay, today)`: the days before `today` that the
 * repair rewrote at or after the ET midnight that ends `sinceDay` (look 3 of
 * the run build-features is making). `insertRevision` (above) writes the
 * revisions. 2026-12-17 to 2026-12-22 is EST (ET is UTC-5): the midnight that
 * ends 2026-12-17 is 2026-12-18 05:00Z.
 */
describe('repairedDaysToRebuild', () => {
  it('returns a day repaired by a later run, seen after the midnight that ends look 3', async () => {
    await insertRevision('2026-12-18', '2026-12-22T21:30:00Z');

    expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([
      '2026-12-18',
    ]);
  });

  it('includes a revision seen at that midnight and not one a minute before it', async () => {
    await insertRevision('2026-12-17', '2026-12-18T04:59:00Z');
    expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([]);

    await insertRevision('2026-12-17', '2026-12-18T05:00:00Z');
    expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([
      '2026-12-17',
    ]);
  });

  it('has no lower bound on the day: a look-3 repair by the run of 2026-12-18 is still returned on 2026-12-22 (finding 1)', async () => {
    // 2026-12-15 was look 3 of the 2026-12-18 run, which repaired it at 21:30Z
    // that day. Build-features' runs of 12-18, 12-21 and 12-22 each see it
    // (the bound reaches back to the end of 12-17).
    await insertRevision('2026-12-15', '2026-12-18T21:30:00Z');

    expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([
      '2026-12-15',
    ]);
  });

  it('excludes today, a repair seen before the bound, another writer and a source that is not a net-flow source', async () => {
    // Today: the day build-features is building anyway.
    await insertRevision('2026-12-22', '2026-12-22T21:30:00Z');
    // Seen well before the bound: made by a run whose build-features already ran.
    await insertRevision('2026-12-16', '2026-12-16T21:30:00Z');
    // The seed (the original value) and another writer, both after the bound.
    await insertRevision(
      '2026-12-18',
      '2026-12-22T21:30:00Z',
      'spy_flow',
      SEED_WRITER,
    );
    await insertRevision(
      '2026-12-18',
      '2026-12-22T21:30:00Z',
      'spy_flow',
      'another-writer',
    );
    await insertRevision('2026-12-18', '2026-12-22T21:30:00Z', 'spy_etf_tide');

    expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([]);

    // The same table with one row that qualifies: the read does see it.
    await insertRevision('2026-12-21', '2026-12-21T21:30:00Z');
    expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([
      '2026-12-21',
    ]);
  });

  it('returns the days oldest first, each once however many labels and sources were rewritten', async () => {
    // Inserted newest first, with two sources and two labels on one day.
    await insertRevision('2026-12-21', '2026-12-21T21:30:00Z');
    await insertRevision('2026-12-21', '2026-12-22T21:30:00Z', 'qqq_flow');
    await insertRevision('2026-12-21', '2026-12-22T21:31:00Z');
    await insertRevision('2026-12-18', '2026-12-22T21:30:00Z');
    await insertRevision('2026-12-15', '2026-12-18T21:30:00Z');

    expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([
      '2026-12-15',
      '2026-12-18',
      '2026-12-21',
    ]);
  });

  it.each(Object.keys(NET_FLOW_SOURCES))(
    'counts a %s revision (every net-flow source, spx_flow too)',
    async (source) => {
      await insertRevision('2026-12-18', '2026-12-22T21:30:00Z', source);

      expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([
        '2026-12-18',
      ]);
    },
  );

  it("returns the Wednesday for a revision made on Thanksgiving's run (a holiday run, look 3 = 2026-11-23)", async () => {
    // Thursday 2026-11-26 has no build-features run. Its repair of Wednesday
    // 2026-11-25 (21:30Z, 16:30 ET) is seen by Friday's run, whose look 3 is
    // Monday 2026-11-23: the bound is the midnight that ends the 23rd, so the
    // repair is after it.
    await insertRevision('2026-11-25', '2026-11-26T21:30:00Z');

    expect(await repairedDaysToRebuild('2026-11-23', '2026-11-27')).toEqual([
      '2026-11-25',
    ]);
  });

  it('uses the EDT midnight in summer', async () => {
    // 2026-10-29 is EDT (UTC-4): the midnight that ends it is 2026-10-30 04:00Z,
    // whatever zone the session (Chicago) runs in.
    await insertRevision('2026-10-29', '2026-10-30T03:59:59Z');
    expect(await repairedDaysToRebuild('2026-10-29', '2026-11-02')).toEqual([]);

    await insertRevision('2026-10-29', '2026-10-30T04:00:00Z');
    expect(await repairedDaysToRebuild('2026-10-29', '2026-11-02')).toEqual([
      '2026-10-29',
    ]);
  });

  it('is empty when there are no revisions at all', async () => {
    expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([]);
  });

  it('runs inside withDbRetry with 2 retries and a 10 s attempt timeout, and asks with the days, the sources and the writer in order', async () => {
    const query = vi.fn().mockResolvedValue([]);
    mocks.sql = { query };

    await repairedDaysToRebuild('2026-12-17', '2026-12-22');

    expect(mocks.withDbRetry).toHaveBeenCalledTimes(1);
    expect(mocks.withDbRetry).toHaveBeenCalledWith(
      expect.any(Function),
      2,
      10_000,
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]).toEqual([
      '2026-12-17',
      '2026-12-22',
      Object.keys(NET_FLOW_SOURCES),
      REPAIR_WRITER,
    ]);
  });

  it('throws when the read is rejected (R4)', async () => {
    mocks.sql = {
      query: () => Promise.reject(new Error('connection lost')),
    };

    await expect(
      repairedDaysToRebuild('2026-12-17', '2026-12-22'),
    ).rejects.toThrow('connection lost');
  });

  describe('a row whose day is not a YYYY-MM-DD string throws and names the column (R4)', () => {
    it.each<[string, unknown]>([
      ['a number', 20_261_218],
      ['null', null],
      ['a Date', new Date('2026-12-18T00:00:00Z')],
      ['text in another format', '12/18/2026'],
      ['a timestamp', '2026-12-18T00:00:00Z'],
      ['an empty string', ''],
    ])('%s', async (_name, day) => {
      // The bad row comes last, so a check of the first row alone would pass it.
      answerWith([{ day: '2026-12-18' }, { day }]);

      await expect(
        repairedDaysToRebuild('2026-12-17', '2026-12-22'),
      ).rejects.toThrow(/day is not a YYYY-MM-DD string/);
    });

    it('returns good rows as they come', async () => {
      answerWith([{ day: '2026-12-15' }, { day: '2026-12-18' }]);

      expect(await repairedDaysToRebuild('2026-12-17', '2026-12-22')).toEqual([
        '2026-12-15',
        '2026-12-18',
      ]);
    });
  });
});
