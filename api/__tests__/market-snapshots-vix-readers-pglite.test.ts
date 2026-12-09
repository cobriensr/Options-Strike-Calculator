// @vitest-environment node

/**
 * REAL-SQL tests for the readers that take the VIX from market_snapshots:
 * the VIX/SPX divergence check (vix-divergence.ts getVixAt, via
 * computeVixSpxDivergence), the Periscope lottery's fetchLatestVix, and the
 * day's OHLC (getVixOhlcFromSnapshots, behind /api/vix-ohlc).
 *
 * A replay of an earlier slot (a backtest save) is created now but carries
 * that slot's VIX, so created_at alone reads a replayed VIX as the current
 * one. So both key on the row's slot, the instant its entry_time label names
 * on its date (slotMsOf), and drop a row whose label doesn't parse
 * ("pre-market"):
 *   - getVixAt is a point-in-time read: rows of its window's own ET date(s),
 *     created at or before the read, whose slot lies in the 10 min up to it;
 *     the latest slot wins, a tie goes to the newer created_at.
 *   - fetchLatestVix takes the most recent date on or before its
 *     timestamp's ET date that has a row with a slot at or before the
 *     timestamp (looking at the two newest dates with rows), then that
 *     date's latest slot: yesterday's close stands in until today's first
 *     save, and neither an older date's replay nor an after-close replay of
 *     yesterday's morning wins over it.
 * The flag can't be the filter: is_backtest was inverted before 2026-10-28,
 * and on 2026-11-24 every live save of the session (78 rows) was stored
 * true (11-11: 4 rows, 11-16: 1), so a filter on it would blank the VIX all
 * day on such a day.
 *
 * pglite is real Postgres in WASM. Only the Neon driver is replaced:
 * getDb() gets a Neon-shaped tagged template over pglite. market_snapshots
 * comes from the real initDb(); index_candles_1m is a minimal fixture for
 * the divergence check's SPX side, which is not under test here.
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

const holder = vi.hoisted(() => ({ sql: null as unknown }));

vi.mock('@neondatabase/serverless', () => ({ neon: () => holder.sql }));

import { _resetDb, getVixOhlcFromSnapshots, initDb } from '../_lib/db.js';
import {
  computeVixSpxDivergence,
  formatVixDivergenceForClaude,
} from '../_lib/vix-divergence.js';
import { fetchLatestVix } from '../_lib/periscope-lottery-finder.js';

let pg: PGlite;
const originalUrl = process.env.DATABASE_URL;

/** Neon-shaped tagged template over pglite: resolves to the rows. */
function taggedSql(db: PGlite) {
  return async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, i) => `${acc}$${i}${part}`);
    return (await db.query(text, values)).rows;
  };
}

beforeAll(async () => {
  pg = await PGlite.create();
  holder.sql = taggedSql(pg);
  process.env.DATABASE_URL = 'postgres://pglite';
  _resetDb();
  await initDb();
  await pg.query(`
    CREATE TABLE index_candles_1m (
      symbol    TEXT NOT NULL,
      date      DATE NOT NULL,
      timestamp TIMESTAMPTZ NOT NULL,
      close     NUMERIC NOT NULL
    )
  `);
});

afterAll(async () => {
  await pg.close();
  _resetDb();
  process.env.DATABASE_URL = originalUrl;
});

beforeEach(async () => {
  await pg.query('TRUNCATE market_snapshots RESTART IDENTITY CASCADE');
  await pg.query('TRUNCATE index_candles_1m');
});

// 11:30 EDT on Tue 2026-03-10.
const NOW = new Date('2026-03-10T15:30:00.000Z');
const TODAY = '2026-03-10';
const PAST = '2026-02-02';

const minutesBefore = (d: Date, min: number) =>
  new Date(d.getTime() - min * 60_000);

const CT_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** The entry_time label the app writes for the CT clock at `at`. */
function ctLabel(at: Date): string {
  const parts = Object.fromEntries(
    CT_CLOCK.formatToParts(at).map((p) => [p.type, p.value]),
  );
  const hour24 = Number(parts.hour) % 24;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${parts.minute} ${hour24 >= 12 ? 'PM' : 'AM'} CT`;
}

interface SnapshotOpts {
  /** The slot label; defaults to the CT clock at `at`, a live save's. */
  entryTime?: string;
  isBacktest?: boolean;
}

/**
 * Insert a market_snapshots row for `date` with VIX `vix`, created at `at`.
 * Without `entryTime` it is a live save: labelled with its own creation time.
 */
async function snapshot(
  date: string,
  vix: number,
  at: Date,
  opts: SnapshotOpts = {},
): Promise<void> {
  await pg.query(
    `INSERT INTO market_snapshots (date, entry_time, vix, is_backtest, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      date,
      opts.entryTime ?? ctLabel(at),
      vix,
      opts.isBacktest ?? false,
      at.toISOString(),
    ],
  );
}

/** A CT wall-clock instant on a date in CDT (UTC−5), 2026-03-09 and 03-10. */
const ctAt = (day: string, hhmmss: string): Date =>
  new Date(`${day}T${hhmmss}-05:00`);

async function spxBar(at: Date, close: number): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m (symbol, date, timestamp, close)
     VALUES ('SPX', $1, $2, $3)`,
    [TODAY, at.toISOString(), close],
  );
}

describe('computeVixSpxDivergence VIX side against Postgres (pglite)', () => {
  it('ignores a newer-created row for another date', async () => {
    await snapshot(TODAY, 20, minutesBefore(NOW, 6)); // prior window
    await snapshot(TODAY, 20.4, minutesBefore(NOW, 2)); // now window
    // Replays of a past date, saved later in each window.
    await snapshot(PAST, 10, minutesBefore(NOW, 5.5));
    await snapshot(PAST, 35, minutesBefore(NOW, 0.5));

    const result = await computeVixSpxDivergence(NOW);

    // 20.4 / 20 − 1, not 35 / 10 − 1.
    expect(result?.vixRet).toBeCloseTo(0.02, 10);
    // From the 15:24 slot to the 15:28 one.
    expect(result?.vixGapMinutes).toBe(4);
  });

  it("uses today's latest row in each window", async () => {
    await snapshot(TODAY, 18, minutesBefore(NOW, 9));
    await snapshot(TODAY, 19, minutesBefore(NOW, 6)); // latest ≤ now − 5 min
    await snapshot(TODAY, 19.5, minutesBefore(NOW, 3));
    await snapshot(TODAY, 19.95, minutesBefore(NOW, 1)); // latest ≤ now

    const result = await computeVixSpxDivergence(NOW);

    expect(result?.vixRet).toBeCloseTo(19.95 / 19 - 1, 10);
    // The 15:29 slot against the 15:24 one.
    expect(result?.vixGapMinutes).toBe(5);
  });

  it('reports the VIX return as N/A, not 0, when only another date has rows', async () => {
    await snapshot(PAST, 30, minutesBefore(NOW, 6));
    await snapshot(PAST, 31, minutesBefore(NOW, 1));
    await spxBar(minutesBefore(NOW, 6), 6800);
    await spxBar(minutesBefore(NOW, 1), 6801);

    const result = await computeVixSpxDivergence(NOW);

    expect(result).not.toBeNull();
    expect(result!.vixRet).toBeNull();
    expect(result!.vixGapMinutes).toBeNull();
    expect(result!.triggered).toBe(false);
    const text = formatVixDivergenceForClaude(result)!;
    expect(text).toContain('VIX return: N/A');
    expect(text).toContain('Divergence check could not run');
    expect(text).not.toContain('No divergence');
  });

  it('returns null, dropping the section, when neither side has data for today', async () => {
    await snapshot(PAST, 30, minutesBefore(NOW, 6));
    await snapshot(PAST, 31, minutesBefore(NOW, 1));

    expect(await computeVixSpxDivergence(NOW)).toBeNull();
  });
});

describe('fetchLatestVix against Postgres (pglite)', () => {
  const YESTERDAY = '2026-03-09';
  /** 14:55 and 15:55 EDT on 2026-03-09, yesterday's last live saves. */
  const yesterdayRows = async () => {
    await snapshot(YESTERDAY, 18.5, new Date('2026-03-09T18:55:00.000Z'));
    await snapshot(YESTERDAY, 19, new Date('2026-03-09T19:55:00.000Z'));
  };

  it('ignores a newer-created row for another date', async () => {
    await yesterdayRows();
    await snapshot(TODAY, 21.5, minutesBefore(NOW, 20));
    // A replay of an old date, created after yesterday's and today's rows.
    await snapshot(PAST, 33, minutesBefore(NOW, 1));

    expect(await fetchLatestVix(NOW)).toBeCloseTo(21.5, 10);
  });

  it("uses the fire date's latest row at or before the fire time", async () => {
    await snapshot(TODAY, 20, minutesBefore(NOW, 30));
    await snapshot(TODAY, 21, minutesBefore(NOW, 2));
    await snapshot(TODAY, 25, minutesBefore(NOW, -3)); // after the fire

    expect(await fetchLatestVix(NOW)).toBeCloseTo(21, 10);
  });

  it("falls back to the last trading day's latest row when today has none", async () => {
    // Pre-market, or a day the app is never opened: no calculator row yet.
    await yesterdayRows();
    // A replay of an old date, created this morning after yesterday's rows,
    // must not stand in for yesterday's close.
    await snapshot(PAST, 33, minutesBefore(NOW, 1));

    expect(await fetchLatestVix(NOW)).toBeCloseTo(19, 10);
  });

  it("prefers yesterday's own rows over a replay of yesterday created today", async () => {
    // Pre-market: today has no row yet, so yesterday stands in. A replay of
    // yesterday's 10:00 saved this morning carries the VIX of 10:00; created_at
    // alone would make it yesterday's "last" row, the slot ranks it below the
    // 14:55 and 15:55 ET saves.
    await yesterdayRows();
    await snapshot(YESTERDAY, 25, minutesBefore(NOW, 1), {
      entryTime: '10:00 AM CT',
    });

    expect(await fetchLatestVix(NOW)).toBeCloseTo(19, 10);
  });

  it('ranks a late-evening slot above an earlier-slot replay across the UTC date roll', async () => {
    // 22:30 CDT on 03-09 is 03:30Z on 03-10: the UTC date has rolled, the
    // row's date and slot have not.
    await yesterdayRows();
    await snapshot(YESTERDAY, 19.5, new Date('2026-03-10T03:30:00.000Z'));
    await snapshot(YESTERDAY, 25, minutesBefore(NOW, 1), {
      entryTime: '10:00 AM CT', // a replay of the morning
    });

    expect(await fetchLatestVix(NOW)).toBeCloseTo(19.5, 10);
  });

  it('ranks the date before the tie-break: a replay of yesterday beats an older live row', async () => {
    // Yesterday has only a replay; 03-06 has its own live row. Yesterday's
    // VIX, even replayed, is the more recent one.
    await snapshot('2026-03-06', 17, new Date('2026-03-06T19:55:00.000Z'));
    await snapshot(YESTERDAY, 25, minutesBefore(NOW, 1));

    expect(await fetchLatestVix(NOW)).toBeCloseTo(25, 10);
  });

  it('still reads a date whose rows are all replays saved later', async () => {
    // Nothing on yesterday was saved on yesterday: the latest slot of the
    // replays is all there is.
    await snapshot(YESTERDAY, 24, minutesBefore(NOW, 30), {
      entryTime: '10:00 AM CT',
    });
    await snapshot(YESTERDAY, 25, minutesBefore(NOW, 1), {
      entryTime: '10:05 AM CT',
    });

    expect(await fetchLatestVix(NOW)).toBeCloseTo(25, 10);
  });

  it('ignores a future-dated row', async () => {
    await snapshot(TODAY, 21, minutesBefore(NOW, 10));
    // A tab left on a future date once saved live data under it.
    await snapshot('2026-03-12', 40, minutesBefore(NOW, 1));

    expect(await fetchLatestVix(NOW)).toBeCloseTo(21, 10);
  });

  it('returns null when no row is on or before the fire date', async () => {
    await snapshot('2026-03-12', 40, minutesBefore(NOW, 1));

    expect(await fetchLatestVix(NOW)).toBeNull();
  });

  it("reads a past fire's own date first, as the fire backfill does", async () => {
    // scripts/backfill-periscope-lottery-fires.ts replays old fire times.
    const fire = new Date('2026-03-02T15:00:00.000Z');
    await snapshot('2026-03-02', 17.25, minutesBefore(fire, 5));
    await snapshot('2026-02-27', 26, minutesBefore(fire, 2)); // a replay
    await snapshot('2026-03-02', 30, new Date('2026-03-02T16:00:00.000Z')); // later

    expect(await fetchLatestVix(fire)).toBeCloseTo(17.25, 10);
  });

  it('keys on the ET date, not the UTC date, in the evening', async () => {
    // 21:30 EDT on 03-10 is 01:30Z on 03-11, so the UTC date is already
    // 03-11, a future date in ET.
    const fire = new Date('2026-03-11T01:30:00.000Z');
    await snapshot(TODAY, 22, new Date('2026-03-11T01:00:00.000Z'));
    await snapshot('2026-03-11', 41, new Date('2026-03-11T01:10:00.000Z'));

    expect(await fetchLatestVix(fire)).toBeCloseTo(22, 10);
  });
});

describe('computeVixSpxDivergence VIX side reads by slot time (pglite)', () => {
  // 13:05 CDT on Tue 2026-03-10: the read, and 13:00 for its 5-min-prior read.
  const AT_1305 = ctAt(TODAY, '13:05:00');

  /**
   * Live saves every 5 min from 12:00 to 13:00 CT, each created 5 s after its
   * slot: VIX 20.0 at 12:00, rising 0.1 a slot to 21.2 at 13:00.
   */
  async function liveRun(opts: SnapshotOpts = {}): Promise<void> {
    for (let i = 0; i <= 12; i += 1) {
      const minute = 12 * 60 + i * 5;
      const hh = String(Math.floor(minute / 60)).padStart(2, '0');
      const mm = String(minute % 60).padStart(2, '0');
      await snapshot(TODAY, 20 + i / 10, ctAt(TODAY, `${hh}:${mm}:05`), opts);
    }
  }

  // The 13:00 row's VIX over the 12:55 row's: the 13:00 row is created at
  // 13:00:05, so the 5-min-prior read (as of 13:00:00) takes 12:55.
  const LIVE_RET = 21.2 / 21.1 - 1;

  it('reads the live slot, not a replay of an earlier slot saved after it', async () => {
    await liveRun();
    // 10:00 was never saved live; replayed at 13:00:30, after the 13:00 row.
    await snapshot(TODAY, 35, ctAt(TODAY, '13:00:30'), {
      entryTime: '10:00 AM CT',
    });

    const result = await computeVixSpxDivergence(AT_1305);

    expect(result?.vixRet).toBeCloseTo(LIVE_RET, 10);
    // The 13:00 slot against the 12:55 one: the replay's slot (10:00) is not
    // the read's, so it is not the gap's end either.
    expect(result?.vixGapMinutes).toBe(5);
  });

  it('still reads a day whose live saves are all stored as backtest (2026-11-24)', async () => {
    await liveRun({ isBacktest: true });

    const result = await computeVixSpxDivergence(AT_1305);

    expect(result?.vixRet).toBeCloseTo(LIVE_RET, 10);
    expect(result?.vixGapMinutes).toBe(5);
  });

  it.each(['pre-market', 'not a time', '25:00 PM CT', ''])(
    'drops a newer row whose label %j is not a clock time',
    async (label) => {
      await liveRun();
      await snapshot(TODAY, 99, ctAt(TODAY, '13:02:00'), { entryTime: label });

      const result = await computeVixSpxDivergence(AT_1305);

      expect(result?.vixRet).toBeCloseTo(LIVE_RET, 10);
      expect(result?.vixGapMinutes).toBe(5);
    },
  );

  it('drops a replay whose slot is older than the 10-min window', async () => {
    await snapshot(TODAY, 20, ctAt(TODAY, '12:52:05')); // slot 12:52
    // Replayed at 13:03 for 10:00: created inside the window, slot far outside.
    await snapshot(TODAY, 35, ctAt(TODAY, '13:03:00'), {
      entryTime: '10:00 AM CT',
    });
    await spxBar(ctAt(TODAY, '12:59:00'), 6800);
    await spxBar(ctAt(TODAY, '13:04:00'), 6801);

    const result = await computeVixSpxDivergence(AT_1305);

    // 12:52 is 13 min back from 13:05, and the replay's slot is 10:00.
    expect(result).not.toBeNull();
    expect(result!.vixRet).toBeNull();
  });

  it('drops a row whose slot is after the read, though it was saved before it', async () => {
    await liveRun();
    // Labelled 13:30 but saved at 13:02 (a time typed ahead of the clock).
    await snapshot(TODAY, 40, ctAt(TODAY, '13:02:00'), {
      entryTime: '1:30 PM CT',
    });

    const result = await computeVixSpxDivergence(AT_1305);

    expect(result?.vixRet).toBeCloseTo(LIVE_RET, 10);
    expect(result?.vixGapMinutes).toBe(5);
  });

  it('takes the newer save when two rows share a slot', async () => {
    await liveRun();
    // 2:00 PM ET is 1:00 PM CT: the same slot as the 13:00 row, saved later.
    await snapshot(TODAY, 33, ctAt(TODAY, '13:01:00'), {
      entryTime: '2:00 PM ET',
    });

    const result = await computeVixSpxDivergence(AT_1305);

    expect(result?.vixRet).toBeCloseTo(33 / 21.1 - 1, 10);
    expect(result?.vixGapMinutes).toBe(5);
  });

  it('reads the one snapshot both reads find as no VIX return, not 0%', async () => {
    // Saved at 12:57 and the only row: the 13:05 read and its 13:00 prior
    // both take it, so there is no pair. The old reading was +0.00% with "No
    // divergence", which is no reading at all.
    await snapshot(TODAY, 21, ctAt(TODAY, '12:57:05'));
    await spxBar(ctAt(TODAY, '12:59:00'), 6800);
    await spxBar(ctAt(TODAY, '13:04:00'), 6801);

    const result = await computeVixSpxDivergence(AT_1305);

    expect(result).not.toBeNull();
    expect(result!.vixRet).toBeNull();
    expect(result!.vixGapMinutes).toBeNull();
    const text = formatVixDivergenceForClaude(result)!;
    expect(text).toContain('VIX return: N/A');
    expect(text).toContain('Divergence check could not run');
    expect(text).not.toContain('No divergence');
  });

  it('keeps a slot exactly 10 min before the prior read', async () => {
    // 12:50 is 10 min before the 13:00 prior read, which is the edge of its
    // window; the 13:05 read's window starts at 12:55, so only the 13:03 row
    // is its read. The pair is 13 min apart.
    await snapshot(TODAY, 21, ctAt(TODAY, '12:50:05'));
    await snapshot(TODAY, 21.42, ctAt(TODAY, '13:03:05'));

    const result = await computeVixSpxDivergence(AT_1305);

    expect(result?.vixRet).toBeCloseTo(21.42 / 21 - 1, 10);
    expect(result?.vixGapMinutes).toBe(13);
  });

  it('drops a slot 11 min before the read', async () => {
    // 12:54 is in the prior read's window (12:50 to 13:00) but not the
    // read's (12:55 to 13:05).
    await snapshot(TODAY, 21, ctAt(TODAY, '12:54:05'));
    await spxBar(ctAt(TODAY, '12:59:00'), 6800);
    await spxBar(ctAt(TODAY, '13:04:00'), 6801);

    const result = await computeVixSpxDivergence(AT_1305);

    expect(result).not.toBeNull();
    expect(result!.vixRet).toBeNull();
  });

  it("reads a row saved at the read's own instant, labelled for that instant", async () => {
    await snapshot(TODAY, 21, ctAt(TODAY, '12:55:05'));
    await snapshot(TODAY, 22.05, ctAt(TODAY, '13:05:00'), {
      entryTime: '1:05 PM CT',
    });

    const result = await computeVixSpxDivergence(AT_1305);

    expect(result?.vixRet).toBeCloseTo(22.05 / 21 - 1, 10);
    // The 13:05 slot against the 12:55 one.
    expect(result?.vixGapMinutes).toBe(10);
  });
});

describe('fetchLatestVix reads by slot time (pglite)', () => {
  const YESTERDAY = '2026-03-09';

  it("takes yesterday's 15:00 row over an after-close replay of 10:00", async () => {
    // Yesterday's last live save, and a replay of its morning saved after the
    // close (17:30 CT): created_at alone ranks the replay above the close row.
    await snapshot(YESTERDAY, 19.1, ctAt(YESTERDAY, '15:00:05'));
    await snapshot(YESTERDAY, 24, ctAt(YESTERDAY, '17:30:00'), {
      entryTime: '10:00 AM CT',
    });

    // A fire at 08:05 CT today, before any save of today.
    expect(await fetchLatestVix(ctAt(TODAY, '08:05:00'))).toBeCloseTo(19.1, 10);
  });

  it('takes the newest live row saved at or before the fire, not a same-day replay', async () => {
    await snapshot(TODAY, 20, ctAt(TODAY, '11:50:05'));
    await snapshot(TODAY, 35, ctAt(TODAY, '12:00:00'), {
      entryTime: '10:00 AM CT', // a replay of the morning, saved at noon
    });
    await snapshot(TODAY, 21, ctAt(TODAY, '12:05:05'));
    // Saved at the fire's own instant: the bound is inclusive.
    await snapshot(TODAY, 21.5, ctAt(TODAY, '12:10:00'), {
      entryTime: '12:10 PM CT',
    });
    // Saved a second after the fire: not yet there.
    await snapshot(TODAY, 99, ctAt(TODAY, '12:10:01'), {
      entryTime: '12:15 PM CT',
    });

    expect(await fetchLatestVix(ctAt(TODAY, '12:10:00'))).toBeCloseTo(21.5, 10);
  });

  it('takes the live row over a same-day replay that is the newest save', async () => {
    await snapshot(TODAY, 20, ctAt(TODAY, '11:50:05')); // slot 11:50
    // Replayed at noon for 10:00: the newest save on the date, an old slot.
    await snapshot(TODAY, 35, ctAt(TODAY, '12:00:00'), {
      entryTime: '10:00 AM CT',
    });

    expect(await fetchLatestVix(ctAt(TODAY, '12:10:00'))).toBeCloseTo(20, 10);
  });

  it('falls to the earlier date when the newest date has only slots after the fire', async () => {
    await snapshot(YESTERDAY, 19.1, ctAt(YESTERDAY, '15:00:05'));
    // Today's only row is a replay of 14:00, saved at noon: slot after the
    // fire at 12:10.
    await snapshot(TODAY, 35, ctAt(TODAY, '12:00:00'), {
      entryTime: '2:00 PM CT',
    });

    expect(await fetchLatestVix(ctAt(TODAY, '12:10:00'))).toBeCloseTo(19.1, 10);
  });

  it('falls to the earlier date when the newest date has only labels that are not clock times', async () => {
    await snapshot(YESTERDAY, 19.1, ctAt(YESTERDAY, '15:00:05'));
    await snapshot(TODAY, 35, ctAt(TODAY, '07:30:00'), {
      entryTime: 'pre-market',
    });

    expect(await fetchLatestVix(ctAt(TODAY, '08:05:00'))).toBeCloseTo(19.1, 10);
  });

  it('answers null when every row has an unreadable label', async () => {
    await snapshot(TODAY, 35, ctAt(TODAY, '07:30:00'), {
      entryTime: 'pre-market',
    });

    expect(await fetchLatestVix(ctAt(TODAY, '08:05:00'))).toBeNull();
  });

  it("reads yesterday's close on a day whose live saves are all stored as backtest", async () => {
    await snapshot(YESTERDAY, 18.9, ctAt(YESTERDAY, '14:55:05'), {
      isBacktest: true,
    });
    await snapshot(YESTERDAY, 19.1, ctAt(YESTERDAY, '15:00:05'), {
      isBacktest: true,
    });

    expect(await fetchLatestVix(ctAt(TODAY, '08:05:00'))).toBeCloseTo(19.1, 10);
  });

  it('takes the newer save when two rows of a date share a slot', async () => {
    await snapshot(YESTERDAY, 19.1, ctAt(YESTERDAY, '15:00:05'));
    // 4:00 PM ET is 3:00 PM CT: the same slot, saved later.
    await snapshot(YESTERDAY, 19.4, ctAt(YESTERDAY, '15:20:00'), {
      entryTime: '4:00 PM ET',
    });

    expect(await fetchLatestVix(ctAt(TODAY, '08:05:00'))).toBeCloseTo(19.4, 10);
  });

  it('ranks the date before the slot', async () => {
    // "12:30 AM ET" is 11:30 PM CT the evening before: today's row has a slot
    // earlier than yesterday's 11:45 PM CT row, but its date is newer.
    await snapshot(YESTERDAY, 19.1, ctAt(YESTERDAY, '23:45:05'));
    await snapshot(TODAY, 22, ctAt(TODAY, '00:35:00'), {
      entryTime: '12:30 AM ET',
    });

    expect(await fetchLatestVix(ctAt(TODAY, '08:05:00'))).toBeCloseTo(22, 10);
  });

  it('reads only the two newest dates that have rows', async () => {
    // Both of the two newest dates hold nothing usable; a third has a close.
    await snapshot('2026-03-06', 17, ctAt('2026-03-06', '15:00:05'));
    await snapshot(YESTERDAY, 35, ctAt(YESTERDAY, '12:00:00'), {
      entryTime: 'garbled',
    });
    await snapshot(TODAY, 36, ctAt(TODAY, '07:30:00'), {
      entryTime: 'pre-market',
    });

    expect(await fetchLatestVix(ctAt(TODAY, '08:05:00'))).toBeNull();
  });
});

describe('getVixOhlcFromSnapshots against Postgres (pglite)', () => {
  const DAY = '2026-03-10';
  const ownDay = (hhmmZ: string) => new Date(`${DAY}T${hhmmZ}:00.000Z`);

  /** A row labelled the way the app writes it, saved at `createdAt`. */
  async function labelled(
    date: string,
    entryTime: string,
    vix: number,
    createdAt: Date,
    isBacktest: boolean | null,
  ): Promise<void> {
    await pg.query(
      `INSERT INTO market_snapshots (date, entry_time, vix, is_backtest, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [date, entryTime, vix, isBacktest, createdAt.toISOString()],
    );
  }

  it("takes the OHLC of a date's rows saved on that date", async () => {
    await labelled(DAY, '10:00 AM CT', 18.5, ownDay('15:00'), false);
    await labelled(DAY, '9:35 AM CT', 17.8, ownDay('14:35'), false);
    await labelled(DAY, '2:30 PM ET', 19.2, ownDay('19:30'), false);

    expect(await getVixOhlcFromSnapshots(DAY)).toEqual({
      open: 17.8,
      high: 19.2,
      low: 17.8,
      close: 19.2,
      count: 3,
    });
  });

  it('keeps a backtest row created after its date: a replay is saved later', async () => {
    await labelled(DAY, '9:35 AM CT', 17.8, ownDay('14:35'), false);
    // Replayed on 03-14 for 03-10: created four days late, and the good row.
    await labelled(
      DAY,
      '2:30 PM CT',
      19.2,
      new Date('2026-03-14T15:00:00.000Z'),
      true,
    );

    expect(await getVixOhlcFromSnapshots(DAY)).toMatchObject({
      open: 17.8,
      close: 19.2,
      count: 2,
    });
  });

  it('excludes a live row saved under another date', async () => {
    await labelled(DAY, '9:35 AM CT', 17.8, ownDay('14:35'), false);
    // A tab left on 03-10 saved live quotes there on 03-12.
    await labelled(
      DAY,
      '2:30 PM CT',
      35,
      new Date('2026-03-12T19:30:00.000Z'),
      false,
    );

    expect(await getVixOhlcFromSnapshots(DAY)).toEqual({
      open: 17.8,
      high: 17.8,
      low: 17.8,
      close: 17.8,
      count: 1,
    });
  });

  it('answers null when every row of the date is a live row saved under another date', async () => {
    await labelled(
      DAY,
      '9:35 AM CT',
      35,
      new Date('2026-03-12T14:35:00.000Z'),
      false,
    );

    expect(await getVixOhlcFromSnapshots(DAY)).toBeNull();
  });

  it('excludes a live row saved before its date', async () => {
    // A tab left on a future date once saved live data under it.
    await labelled(
      DAY,
      '9:35 AM CT',
      40,
      new Date('2026-03-09T20:00:00.000Z'),
      false,
    );

    expect(await getVixOhlcFromSnapshots(DAY)).toBeNull();
  });

  it('excludes a row whose flag is unset and which was saved under another date', async () => {
    await labelled(
      DAY,
      '9:35 AM CT',
      40,
      new Date('2026-03-12T14:35:00.000Z'),
      null,
    );

    expect(await getVixOhlcFromSnapshots(DAY)).toBeNull();
  });

  it('counts a late-evening save as created on its own ET date', async () => {
    // 23:30 EDT on 03-10 is 03:30Z on 03-11: the UTC date has rolled, the ET
    // date (the row's date) has not.
    await labelled(
      DAY,
      '10:30 PM CT',
      21,
      new Date('2026-03-11T03:30:00.000Z'),
      false,
    );

    expect(await getVixOhlcFromSnapshots(DAY)).toMatchObject({
      close: 21,
      count: 1,
    });
  });

  it('skips the pre-market row, whose label is not a clock time', async () => {
    await labelled(DAY, 'pre-market', 25, ownDay('12:00'), false);
    await labelled(DAY, '9:35 AM CT', 17.8, ownDay('14:35'), false);

    expect(await getVixOhlcFromSnapshots(DAY)).toMatchObject({
      open: 17.8,
      close: 17.8,
      count: 1,
    });
  });
});
