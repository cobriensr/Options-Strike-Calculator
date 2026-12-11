// @vitest-environment node

/**
 * The index-candle history module (index-candle-history.ts): the guards, the
 * date check, the exact-window backup and manifest of a day, the undo of a run,
 * and the changed-days list. The statements run in pglite (real Postgres in
 * WASM) on index_candles_1m and index_candles_1m_revisions as the real
 * migrations #52, #54, #112-#114 and #216 build them, so the fence, the
 * revision log and the restore of a NULL `source` are real.
 *
 * What a history step does around its write is composed here from the same
 * calls Tasks 4-8 make (`backupIndexDay`, `writeIndexRows`, `commitManifest`):
 * the module owns the pieces, not the order, and the tests pin what each piece
 * leaves behind at each point a run can stop.
 *
 * Mocked at the module boundary: `node:child_process` (so the main checkout's
 * backup folder is found without git: `spawnSync` answers with a temp folder's
 * `.git`), the Neon retry wrapper (a passthrough), and `node:fs/promises`,
 * which is real except where a test asks a read or a write to go wrong (the
 * only way to make a backup not read back, or the commit's write fail).
 * The backup and manifest files go to a temp folder per test.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  applyMigration,
  neonOverPglite,
} from '../../api/__tests__/pglite-migrations';

const mocks = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  // A file a test wants read wrong or written wrong, by path. Null: none.
  corruptRead: null as RegExp | null,
  failWrite: null as RegExp | null,
  // The base names of every file written, in order.
  writes: [] as string[],
}));

vi.mock('node:child_process', () => ({ spawnSync: mocks.spawnSync }));

vi.mock('../../api/_lib/db.js', () => ({
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: ((file: string, ...rest: unknown[]) =>
      mocks.corruptRead?.test(String(file))
        ? Promise.resolve('{"truncated')
        : (actual.readFile as (...args: unknown[]) => unknown)(
            file,
            ...rest,
          )) as typeof actual.readFile,
    writeFile: (async (file: string, data: unknown, ...rest: unknown[]) => {
      mocks.writes.push(path.basename(String(file)));
      const write = actual.writeFile as (...args: unknown[]) => Promise<void>;
      if (mocks.failWrite?.test(String(file))) {
        // A torn write: the first half of the text lands, then the disk is full.
        const text = String(data);
        await write(file, text.slice(0, Math.floor(text.length / 2)), ...rest);
        throw Object.assign(
          new Error('ENOSPC: no space left on device, write'),
          { code: 'ENOSPC' },
        );
      }
      await write(file, data, ...rest);
    }) as typeof actual.writeFile,
  };
});

import type { NeonQueryFunction } from '@neondatabase/serverless';

import type { BarSource } from '../../api/_lib/index-bar-rules.js';
import {
  LIVE_WRITER,
  writeIndexRows,
  type HistoryIndexRow,
} from '../../api/_lib/index-candles-write.js';
import {
  CLIP_FENCE,
  HISTORY_FENCE,
  HISTORY_WRITERS,
  backupIndexDay,
  changedDays,
  changedDaysLines,
  checkDates,
  commitManifest,
  historyBackupDir,
  historyGuard,
  runLog,
  runUndo,
  SCHWAB_FENCE_CAUSE,
  shortOfPlanLines,
  standingRuns,
  strandedLines,
  strandedRuns,
  undoHistory,
  type HistoryManifest,
} from './index-candle-history.js';

type Sql = NeonQueryFunction<false, false>;

let pg: PGlite;
let sql: Sql;
let tmp: string;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 216]) await applyMigration(pg, id);
  await pg.query(`SET TimeZone = 'UTC'`);
  sql = neonOverPglite(pg) as unknown as Sql;
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions RESTART IDENTITY',
  );
  tmp = mkdtempSync(path.join(tmpdir(), 'index-candle-history-'));
  // `git rev-parse --git-common-dir` from a worktree names the main checkout's
  // .git: here, the temp folder's.
  mocks.spawnSync.mockReset().mockReturnValue({
    status: 0,
    stdout: `${path.join(tmp, '.git')}\n`,
    stderr: '',
  });
  mocks.corruptRead = null;
  mocks.failWrite = null;
  mocks.writes = [];
});

afterEach(async () => {
  vi.useRealTimers();
  // The failure fixtures of the tests that make a statement fail.
  await pg.query(
    'ALTER TABLE index_candles_1m DROP CONSTRAINT IF EXISTS reject_volume',
  );
  await pg.query(
    'ALTER TABLE index_candles_1m DROP CONSTRAINT IF EXISTS reject_close',
  );
  await pg.query(
    'DROP TRIGGER IF EXISTS reject_history_delete ON index_candles_1m',
  );
  await pg.query('DROP FUNCTION IF EXISTS reject_history_delete()');
  rmSync(tmp, { recursive: true, force: true });
});

// ── Fixtures ───────────────────────────────────────────────

const SYMBOL = 'SPX';
const DAY = '2026-12-02'; // EST: the regular session is 14:30Z-20:59Z
const OPEN_MS = Date.parse(`${DAY}T14:30:00.000Z`);
/** Start of regular minute `i` of DAY, ISO. */
const ts = (i: number): string => new Date(OPEN_MS + i * 60_000).toISOString();
const PRE_MARKET = `${DAY}T13:00:00.000Z`; // 08:00 ET
const POST_MARKET = `${DAY}T21:30:00.000Z`; // 16:30 ET
const CREATED = '2026-05-03T23:30:00.123456Z';

/** The history writer's row for minute `i`. */
function bar(
  i: number,
  close: number,
  symbol: 'SPX' | 'NDX' = SYMBOL,
): HistoryIndexRow {
  return {
    symbol,
    date: DAY,
    timestamp: ts(i),
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
    volume: 100 + i,
    market_time: 'r',
    source: 'schwab',
  };
}

/** Store the bar at `timestamp` as an earlier writer left it. */
async function seed(
  timestamp: string,
  close: number,
  source: BarSource | null,
  {
    marketTime = 'r',
    symbol = SYMBOL,
    spxPrice = null,
  }: { marketTime?: string; symbol?: string; spxPrice?: number | null } = {},
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time,
        source, spx_schwab_price, created_at)
     VALUES ($1, $2, $3, $4, $4, $4, $4, 7, $5, $6, $7, $8)`,
    [symbol, DAY, timestamp, close, marketTime, source, spxPrice, CREATED],
  );
}

interface StoredRow {
  id: number;
  timestamp: string;
  close: number;
  volume: number;
  source: string | null;
  market_time: string;
  spx_schwab_price: number | null;
  created_at: string;
}

/** Every stored row of `symbol` on DAY, oldest first, with all it holds. */
async function stored(symbol = SYMBOL): Promise<StoredRow[]> {
  const { rows } = await pg.query<StoredRow>(
    `SELECT id,
            to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
            close::float8 AS close, volume::float8 AS volume, source,
            market_time, spx_schwab_price::float8 AS spx_schwab_price,
            created_at::text AS created_at
     FROM index_candles_1m
     WHERE symbol = $1 AND date = $2
     ORDER BY timestamp`,
    [symbol, DAY],
  );
  return rows;
}

async function revisions(writer: string) {
  const { rows } = await pg.query<{
    timestamp: string;
    close: number;
    source: string | null;
    market_time: string;
    is_first: boolean;
  }>(
    `SELECT to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
            close::float8 AS close, source, market_time, is_first
     FROM index_candles_1m_revisions
     WHERE writer = $1
     ORDER BY id`,
    [writer],
  );
  return rows;
}

/** The stored row at regular minute `i` of `rows`. */
const atMinute = (rows: StoredRow[], i: number): StoredRow | undefined =>
  rows.find((r) => r.timestamp === ts(i));

/** The scenario most tests share: four stored rows, five planned minutes. */
async function seedScenario(): Promise<void> {
  await seed(ts(0), 5000, null, { spxPrice: 6000.5 }); // written before #216
  await seed(ts(1), 5001, 'etf_live');
  await seed(ts(2), 5002, 'schwab'); // the history fence keeps this one
  await seed(ts(3), 5003, 'etf_fit');
  // Pre- and post-market rows, at minutes no run plans.
  await seed(PRE_MARKET, 4000, null, { marketTime: 'pr' });
  await seed(POST_MARKET, 4001, 'etf_fit', { marketTime: 'po' });
  // The other symbol on the same day.
  await seed(ts(0), 9000, 'schwab', { symbol: 'NDX' });
}
const PLANNED = [0, 1, 2, 3, 4].map(ts);

/**
 * One history day as Tasks 4-8 run it: the backup and manifest, the writes,
 * then (when `commit`) the commit. Returns the manifest's file.
 */
async function runDay({
  commit,
  kind = 'h1',
  fence = HISTORY_FENCE,
  base = 6000,
}: {
  commit: boolean;
  kind?: 'h1' | 'h2' | 'h4';
  /** A second run on the same day passes `'TRUE'`, so its write changes the first run's rows. */
  fence?: string;
  /** The close of minute 0; minute `i` closes at `base + i`. */
  base?: number;
}): Promise<string> {
  const { manifestFile } = await backupIndexDay(sql, {
    kind,
    symbol: SYMBOL,
    date: DAY,
    plannedMinutes: PLANNED,
  });
  await writeIndexRows(
    sql,
    PLANNED.map((_, i) => bar(i, base + i)),
    { fence, writer: HISTORY_WRITERS[kind] },
  );
  if (commit) await commitManifest(manifestFile);
  return manifestFile;
}

function readManifest(file: string): HistoryManifest {
  return JSON.parse(readFileSync(file, 'utf8')) as HistoryManifest;
}

function readBackup(file: string): Record<string, string | null>[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, string | null>);
}

/** Write a manifest by hand, for the changed-days and refusal cases. */
function writeManifest(
  dir: string,
  name: string,
  fields: Record<string, unknown>,
): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.manifest.json`);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      kind: 'h1',
      symbol: 'SPX',
      date: '2026-11-12',
      backup: path.join(dir, `${name}.jsonl`),
      backedUpMinutes: [],
      insertedMinutes: [],
      marker: '2026-12-10T00:00:00.000Z',
      committed: true,
      ...fields,
    }),
  );
  return file;
}

// ── Constants ──────────────────────────────────────────────

describe('the writers and fences', () => {
  it('are the values the plan names', () => {
    expect(HISTORY_WRITERS).toEqual({
      h1: 'history-h1',
      h2: 'history-h2',
      h4: 'history-h4',
      h5: 'history-h5',
      undo: 'history-undo',
    });
    expect(Object.values(HISTORY_WRITERS)).not.toContain(LIVE_WRITER);
    expect(HISTORY_FENCE).toBe(
      "index_candles_1m.source IS DISTINCT FROM 'schwab'",
    );
    expect(CLIP_FENCE).toBe("index_candles_1m.source = 'etf_fit'");
  });
});

// ── The guards ─────────────────────────────────────────────

describe('historyGuard', () => {
  const at = (iso: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
  };

  it('refuses 08:15-15:30 CT on a weekday', () => {
    // Wednesday 2026-12-09, CST (UTC-6): 08:15 CT is 14:15Z.
    at('2026-12-09T14:14:00Z');
    expect(historyGuard({ fetchesSchwab: false })).toBeNull();
    at('2026-12-09T14:15:00Z');
    expect(historyGuard({ fetchesSchwab: false })).toMatch(/08:15.15:30 CT/);
    at('2026-12-09T21:29:00Z');
    expect(historyGuard({ fetchesSchwab: false })).toMatch(/08:15.15:30 CT/);
    at('2026-12-09T21:30:00Z');
    expect(historyGuard({ fetchesSchwab: false })).toBeNull();
  });

  it('refuses a Schwab fetch at 13:00-22:59 UTC on a weekday, naming the window in CT', () => {
    at('2026-12-09T12:59:00Z');
    expect(historyGuard({ fetchesSchwab: true })).toBeNull();
    // 07:00 CT is before the market-hours window: only the Schwab one applies.
    at('2026-12-09T13:00:00Z');
    expect(historyGuard({ fetchesSchwab: true })).toMatch(
      /7:00 AM.4:59 PM CT.*8:00 AM.5:59 PM CT in daylight time.*Schwab crons/,
    );
    expect(historyGuard({ fetchesSchwab: true })).not.toContain('UTC');
    expect(historyGuard({ fetchesSchwab: false })).toBeNull();
    // 16:59 CT is after it.
    at('2026-12-09T22:59:00Z');
    expect(historyGuard({ fetchesSchwab: true })).toMatch(/Schwab crons/);
    expect(historyGuard({ fetchesSchwab: false })).toBeNull();
    at('2026-12-09T23:00:00Z');
    expect(historyGuard({ fetchesSchwab: true })).toBeNull();
  });

  it('names no flag to lift either refusal', () => {
    at('2026-12-09T15:00:00Z');
    expect(historyGuard({ fetchesSchwab: true })).not.toMatch(/--allow/);
    at('2026-12-09T22:00:00Z');
    expect(historyGuard({ fetchesSchwab: true })).not.toMatch(/--allow/);
  });

  it('allows a weekend', () => {
    // Saturday 2026-12-12 and Sunday 2026-12-13, mid-session hours.
    for (const iso of ['2026-12-12T16:00:00Z', '2026-12-13T16:00:00Z']) {
      at(iso);
      expect(historyGuard({ fetchesSchwab: true })).toBeNull();
      expect(historyGuard({ fetchesSchwab: false })).toBeNull();
    }
  });
});

describe('checkDates', () => {
  it('refuses the switch day', () => {
    const refusal = checkDates(['2026-12-08', '2026-12-09'], '2026-12-09');
    expect(refusal).toMatch(/2026-12-09/);
    expect(refusal).toMatch(/switch floor/);
  });

  it('refuses a date after the switch day', () => {
    expect(checkDates(['2026-12-11'], '2026-12-09')).toMatch(/2026-12-11/);
  });

  it('refuses when there is no floor', () => {
    expect(checkDates(['2026-11-12'], null)).toMatch(/no switch floor/);
  });

  it('passes dates before the floor', () => {
    expect(checkDates(['2026-11-12', '2026-12-08'], '2026-12-09')).toBeNull();
    expect(checkDates([], '2026-12-09')).toBeNull();
  });
});

// ── The backup folder ──────────────────────────────────────

describe('historyBackupDir', () => {
  it("is the main checkout's docs/tmp/spx-candle-repair/history", () => {
    expect(historyBackupDir()).toBe(
      path.join(tmp, 'docs', 'tmp', 'spx-candle-repair', 'history'),
    );
    // Asked of git from this module's own folder, with --git-common-dir so a
    // worktree names the main checkout.
    expect(mocks.spawnSync).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['rev-parse', '--git-common-dir']),
      expect.anything(),
    );
  });

  it('throws when git cannot name the main checkout', () => {
    mocks.spawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr: 'fatal: not a git repository',
    });
    expect(() => historyBackupDir()).toThrow(/not a git repository/);
  });
});

// ── The backup of a day ────────────────────────────────────

describe('backupIndexDay', () => {
  it('backs up the day with source before any write', async () => {
    await seedScenario();
    const before = await stored();

    const { manifestFile, manifest } = await backupIndexDay(sql, {
      kind: 'h1',
      symbol: SYMBOL,
      date: DAY,
      plannedMinutes: PLANNED,
      extra: { ratio: 1.0001 },
    });

    // The files are in the history folder, backup first, then the manifest.
    const dir = historyBackupDir();
    expect(path.dirname(manifestFile)).toBe(dir);
    expect(mocks.writes).toHaveLength(2);
    expect(mocks.writes[0]).toMatch(/^SPX-2026-12-02-h1-.*\.jsonl$/);
    expect(mocks.writes[1]).toMatch(/^SPX-2026-12-02-h1-.*\.manifest\.json$/);

    // The day's regular rows and nothing else: the four seeded rows, with the
    // NULL source kept as NULL, every column as text. Not the pre- or
    // post-market rows, not the other symbol.
    const backup = readBackup(manifest.backup);
    expect(backup.map((r) => r.timestamp)).toEqual([0, 1, 2, 3].map(ts));
    expect(backup.map((r) => r.source)).toEqual([
      null,
      'etf_live',
      'schwab',
      'etf_fit',
    ]);
    expect(backup[0]).toEqual({
      id: String(atMinute(before, 0)!.id),
      symbol: 'SPX',
      date: DAY,
      timestamp: ts(0),
      open: '5000',
      high: '5000',
      low: '5000',
      close: '5000',
      volume: '7',
      market_time: 'r',
      source: null,
      spx_schwab_price: '6000.5',
      ndx_schwab_price: null,
      created_at: '2026-05-03T23:30:00.123456Z',
    });

    // The manifest: what was backed up, what the run will insert (the planned
    // minute with no stored row), uncommitted, with the step's own fields.
    expect(manifest).toEqual({
      version: 1,
      kind: 'h1',
      symbol: 'SPX',
      date: DAY,
      backup: manifest.backup,
      backedUpMinutes: [0, 1, 2, 3].map(ts),
      insertedMinutes: [ts(4)],
      marker: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
      committed: false,
      ratio: 1.0001,
    });
    expect(readManifest(manifestFile)).toEqual(manifest);

    // Nothing was written to the table or the log.
    expect(await stored()).toEqual(before);
    expect(await revisions(HISTORY_WRITERS.h1)).toEqual([]);
  });

  it("backs up the day's regular rows at minutes the run does not plan, and leaves them as they are", async () => {
    // The window is the whole regular session, not only the planned minutes:
    // a step that plans one minute still has the day's other rows on file.
    await seed(ts(0), 5000, 'etf_fit');
    await seed(ts(10), 5010, 'etf_live');
    const before = await stored();

    const { manifest, manifestFile } = await backupIndexDay(sql, {
      kind: 'h4',
      symbol: SYMBOL,
      date: DAY,
      plannedMinutes: [ts(0)],
    });
    await writeIndexRows(sql, [bar(0, 6000)], {
      fence: CLIP_FENCE,
      writer: HISTORY_WRITERS.h4,
    });
    expect(atMinute(await stored(), 0)).toMatchObject({ close: 6000 });
    await undoHistory(sql, manifestFile, { apply: true });

    expect(manifest.backedUpMinutes).toEqual([ts(0), ts(10)]);
    expect(manifest.insertedMinutes).toEqual([]);
    expect(await stored()).toEqual(before);
  });

  it('backs up a day with no stored row, every planned minute to be inserted', async () => {
    const { manifest } = await backupIndexDay(sql, {
      kind: 'h2',
      symbol: SYMBOL,
      date: DAY,
      plannedMinutes: PLANNED,
    });

    expect(readBackup(manifest.backup)).toEqual([]);
    expect(manifest.backedUpMinutes).toEqual([]);
    expect(manifest.insertedMinutes).toEqual(PLANNED);
  });

  it('normalizes, sorts and de-duplicates the planned minutes', async () => {
    const { manifest } = await backupIndexDay(sql, {
      kind: 'h2',
      symbol: SYMBOL,
      date: DAY,
      plannedMinutes: [ts(2), '2026-12-02T14:30:00Z', ts(2)],
    });

    expect(manifest.insertedMinutes).toEqual([ts(0), ts(2)]);
  });

  it('leaves pre- and post-market rows alone', async () => {
    await seedScenario();
    const rowsOf = async () =>
      (await stored()).filter((r) => r.market_time !== 'r');
    const before = await rowsOf();
    expect(before).toHaveLength(2);

    const manifestFile = await runDay({ commit: true });
    const manifest = readManifest(manifestFile);
    await undoHistory(sql, manifestFile, { apply: true });

    // Not in the backup, not touched by the write, not logged by either writer.
    expect(readBackup(manifest.backup).map((r) => r.market_time)).toEqual([
      'r',
      'r',
      'r',
      'r',
    ]);
    expect(await rowsOf()).toEqual(before);
    for (const writer of [HISTORY_WRITERS.h1, HISTORY_WRITERS.undo]) {
      const logged = await revisions(writer);
      expect(logged.map((r) => r.market_time)).not.toContain('pr');
      expect(logged.map((r) => r.market_time)).not.toContain('po');
    }
  });

  it('backs up a non-regular row at a planned minute and restores it on undo', async () => {
    // A post-market row stored at minute 1 (a mislabeled minute): the write
    // turns it into a regular row, so the backup must hold it as it was.
    await seed(ts(0), 5000, 'etf_fit');
    await seed(ts(1), 4999, null, { marketTime: 'po' });
    const before = await stored();

    const manifestFile = await runDay({ commit: true });

    const manifest = readManifest(manifestFile);
    expect(manifest.backedUpMinutes).toEqual([ts(0), ts(1)]);
    expect(manifest.insertedMinutes).toEqual([ts(2), ts(3), ts(4)]);
    const backedUp = readBackup(manifest.backup);
    expect(backedUp.map((r) => r.market_time)).toEqual(['r', 'po']);
    expect(atMinute(await stored(), 1)).toMatchObject({
      market_time: 'r',
      close: 6001,
      source: 'schwab',
    });

    await undoHistory(sql, manifestFile, { apply: true });

    expect(await stored()).toEqual(before);
  });

  it('stops before writing when the backup does not read back', async () => {
    await seedScenario();
    const before = await stored();
    mocks.corruptRead = /\.jsonl$/;

    await expect(runDay({ commit: true })).rejects.toThrow(
      /backup .*\.jsonl line 1 is malformed JSON/,
    );

    // No manifest, so nothing can be undone and nothing was done: no write.
    expect(
      readdirSync(historyBackupDir()).filter((f) => f.endsWith('.json')),
    ).toEqual([]);
    expect(await stored()).toEqual(before);
    expect(await revisions(HISTORY_WRITERS.h1)).toEqual([]);
  });

  it('stops before writing when the manifest does not read back', async () => {
    await seedScenario();
    const before = await stored();
    mocks.corruptRead = /\.manifest\.json$/;

    await expect(runDay({ commit: true })).rejects.toThrow(
      /manifest .*\.manifest\.json is not valid JSON/,
    );

    expect(await stored()).toEqual(before);
    expect(await revisions(HISTORY_WRITERS.h1)).toEqual([]);
  });

  // `undone` too: a run that came with `undone: true` would be invisible to
  // the newest-first check.
  it.each(['committed', 'undone'])(
    'refuses a step field that would set the manifest field %s',
    async (field) => {
      await expect(
        backupIndexDay(sql, {
          kind: 'h2',
          symbol: SYMBOL,
          date: DAY,
          plannedMinutes: PLANNED,
          extra: { [field]: true },
        }),
      ).rejects.toThrow(new RegExp(`extra.*${field}`));
      expect(existsSync(historyBackupDir())).toBe(false);
    },
  );

  it.each([
    ['a date that is not a date', { date: '2026-13-45' }],
    ['a symbol that is not stored', { symbol: 'SPY' }],
    ['a planned minute that is not a time', { plannedMinutes: ['noon'] }],
    [
      'a planned minute on another ET day',
      { plannedMinutes: ['2026-12-03T14:30:00.000Z'] },
    ],
  ])(
    'refuses %s before touching the database or the disk',
    async (_name, bad) => {
      const spec = {
        kind: 'h1' as const,
        symbol: SYMBOL as 'SPX',
        date: DAY,
        plannedMinutes: PLANNED,
        ...bad,
      };
      await expect(backupIndexDay(sql, spec as never)).rejects.toThrow();
      expect(existsSync(historyBackupDir())).toBe(false);
    },
  );
});

// ── commitManifest ─────────────────────────────────────────

describe('commitManifest', () => {
  it('rewrites the manifest committed, keeping every other field', async () => {
    const { manifestFile, manifest } = await backupIndexDay(sql, {
      kind: 'h1',
      symbol: SYMBOL,
      date: DAY,
      plannedMinutes: PLANNED,
      extra: { ratio: 1.5 },
    });
    expect(readManifest(manifestFile).committed).toBe(false);

    await commitManifest(manifestFile);

    expect(readManifest(manifestFile)).toEqual({
      ...manifest,
      committed: true,
    });
    // No temp file is left behind.
    expect(readdirSync(path.dirname(manifestFile)).sort()).toEqual([
      path.basename(manifest.backup),
      path.basename(manifestFile),
    ]);
  });

  it('leaves the manifest as it was when its rewrite fails', async () => {
    const { manifestFile, manifest } = await backupIndexDay(sql, {
      kind: 'h1',
      symbol: SYMBOL,
      date: DAY,
      plannedMinutes: PLANNED,
    });
    mocks.failWrite = /\.manifest\.json/;

    await expect(commitManifest(manifestFile)).rejects.toThrow(/ENOSPC/);

    // A torn manifest would make the run impossible to undo.
    expect(readManifest(manifestFile)).toEqual(manifest);
  });

  it('refuses a file that is not a manifest', async () => {
    const file = path.join(tmp, 'x.manifest.json');
    writeFileSync(file, '{"version":2}');
    await expect(commitManifest(file)).rejects.toThrow(
      /not a history manifest/,
    );
  });
});

// ── undoHistory ────────────────────────────────────────────

describe('undoHistory', () => {
  it('undoes a committed run: values and NULL source restored, inserted minutes deleted, writer history-undo logged', async () => {
    await seedScenario();
    const before = await stored();
    const manifestFile = await runDay({ commit: true });
    expect(readManifest(manifestFile).committed).toBe(true);
    // The run changed what it should: three rows overwritten, the schwab row
    // fenced out, one minute inserted.
    expect((await stored()).map((r) => [r.close, r.source])).toEqual([
      [4000, null], // pre-market
      [6000, 'schwab'],
      [6001, 'schwab'],
      [5002, 'schwab'],
      [6003, 'schwab'],
      [6004, 'schwab'],
      [4001, 'etf_fit'], // post-market
    ]);

    const report = await undoHistory(sql, manifestFile, { apply: true });

    // The same rows, ids, created_at, anchor price, values and sources, as
    // before the run: the NULL source is NULL again, the inserted minute gone.
    expect(await stored()).toEqual(before);
    expect(report).toEqual({
      manifestFile,
      kind: 'h1',
      symbol: 'SPX',
      date: DAY,
      committed: true,
      apply: true,
      backedUp: 4,
      inserted: 1,
      restored: 3,
      removed: 1,
    });
    // The undo is logged as history-undo, for the three rows it changed.
    expect(await revisions(HISTORY_WRITERS.undo)).toEqual([
      expect.objectContaining({ timestamp: ts(0), close: 5000, source: null }),
      expect.objectContaining({
        timestamp: ts(1),
        close: 5001,
        source: 'etf_live',
      }),
      expect.objectContaining({
        timestamp: ts(3),
        close: 5003,
        source: 'etf_fit',
      }),
    ]);
    // The other symbol was never in the run.
    expect((await stored('NDX')).map((r) => r.close)).toEqual([9000]);
    // The run is marked undone, and is still the committed run it was.
    expect(readManifest(manifestFile)).toMatchObject({
      committed: true,
      undone: true,
    });
  });

  it('undoes an uncommitted run', async () => {
    await seedScenario();
    const before = await stored();
    // The run dies after its writes, before the commit.
    const manifestFile = await runDay({ commit: false });
    const manifest = readManifest(manifestFile);
    expect(manifest.committed).toBe(false);
    expect(atMinute(await stored(), 0)).toMatchObject({ close: 6000 });

    const report = await undoHistory(sql, manifestFile, { apply: true });

    expect(await stored()).toEqual(before);
    expect(report).toMatchObject({
      committed: false,
      restored: 3,
      removed: 1,
    });
    // Undo marks the manifest undone; it does not commit it.
    expect(readManifest(manifestFile)).toEqual({ ...manifest, undone: true });
  });

  it('leaves the manifest uncommitted when the write is rejected', async () => {
    await seedScenario();
    const before = await stored();
    // Postgres refuses the statement for one row, so none of its rows land.
    await pg.query(
      'ALTER TABLE index_candles_1m ADD CONSTRAINT reject_volume CHECK (volume <> 777)',
    );
    const { manifestFile } = await backupIndexDay(sql, {
      kind: 'h1',
      symbol: SYMBOL,
      date: DAY,
      plannedMinutes: PLANNED,
    });
    const rows = PLANNED.map((_, i) => ({
      ...bar(i, 6000 + i),
      volume: i === 4 ? 777 : 100,
    }));

    await expect(
      writeIndexRows(sql, rows, {
        fence: HISTORY_FENCE,
        writer: HISTORY_WRITERS.h1,
      }),
    ).rejects.toThrow(/reject_volume/);

    // The step stops there, so the manifest was never committed, the table is
    // as it was, and the undo of that manifest is a safe no-op.
    expect(readManifest(manifestFile).committed).toBe(false);
    expect(await stored()).toEqual(before);
    expect(await revisions(HISTORY_WRITERS.h1)).toEqual([]);
    const report = await undoHistory(sql, manifestFile, { apply: true });
    expect(report).toMatchObject({ restored: 0, removed: 0 });
    expect(await stored()).toEqual(before);
  });

  it('is a dry run without apply: it reports and writes nothing', async () => {
    await seedScenario();
    const manifestFile = await runDay({ commit: true });
    const after = await stored();
    const logged = await revisions(HISTORY_WRITERS.undo);

    const report = await undoHistory(sql, manifestFile, { apply: false });

    expect(report).toMatchObject({
      apply: false,
      backedUp: 4,
      inserted: 1,
      restored: 0,
      removed: 0,
    });
    expect(await stored()).toEqual(after);
    expect(await revisions(HISTORY_WRITERS.undo)).toEqual(logged);
    // A dry run does not mark the run undone.
    expect(readManifest(manifestFile).undone).toBeUndefined();
  });

  it('rejects when the restore is rejected: the run stays as it was, unmarked, and a rerun after the cause is gone puts the day back', async () => {
    await seedScenario();
    const before = await stored();
    const manifestFile = await runDay({ commit: true });
    const afterRun = await stored();
    // Postgres refuses the restore for the one backed-up row that closed at
    // 5001, and a rejected statement leaves every row of it as it was.
    await pg.query(
      'ALTER TABLE index_candles_1m ADD CONSTRAINT reject_close CHECK (close <> 5001) NOT VALID',
    );

    await expect(
      undoHistory(sql, manifestFile, { apply: true }),
    ).rejects.toThrow(/reject_close/);

    // The restore changed nothing, and the delete never ran: the run's rows
    // and the minute it inserted are all still there, and nothing is logged.
    expect(await stored()).toEqual(afterRun);
    expect(atMinute(await stored(), 4)).toMatchObject({ close: 6004 });
    expect(await revisions(HISTORY_WRITERS.undo)).toEqual([]);
    expect(readManifest(manifestFile).undone).toBeUndefined();

    await pg.query('ALTER TABLE index_candles_1m DROP CONSTRAINT reject_close');
    const report = await undoHistory(sql, manifestFile, { apply: true });

    expect(report).toMatchObject({ restored: 3, removed: 1 });
    expect(await stored()).toEqual(before);
    expect(readManifest(manifestFile).undone).toBe(true);
  });

  it('says what to do when the delete is rejected after the restore: the rows are back, the inserted minute is not removed, run it again', async () => {
    await seedScenario();
    const before = await stored();
    const manifestFile = await runDay({ commit: true });
    await pg.query(
      `CREATE FUNCTION reject_history_delete() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'delete_blocked_for_test'; END $$`,
    );
    await pg.query(
      `CREATE TRIGGER reject_history_delete BEFORE DELETE ON index_candles_1m
         FOR EACH ROW EXECUTE FUNCTION reject_history_delete()`,
    );

    const error = await undoHistory(sql, manifestFile, { apply: true }).then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(Error);
    const { message, cause } = error as Error;
    expect(message).toContain(manifestFile);
    expect(message).toMatch(/rows are restored/i);
    expect(message).toMatch(/inserted minutes are not (yet )?removed/i);
    expect(message).toMatch(/run the undo again/i);
    // The database's own error is kept, not replaced.
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toMatch(/delete_blocked_for_test/);
    // The restore landed and the delete did not: the first rows are back, the
    // inserted minute is still there, and the run is not marked undone.
    const afterFailure = await stored();
    expect(afterFailure.filter((r) => r.timestamp !== ts(4))).toEqual(before);
    expect(atMinute(afterFailure, 4)).toMatchObject({ close: 6004 });
    expect(readManifest(manifestFile).undone).toBeUndefined();

    await pg.query('DROP TRIGGER reject_history_delete ON index_candles_1m');
    const report = await undoHistory(sql, manifestFile, { apply: true });

    expect(report).toMatchObject({ restored: 0, removed: 1 });
    expect(await stored()).toEqual(before);
    expect(readManifest(manifestFile).undone).toBe(true);
  });

  it('leaves the manifest as it was when marking it undone fails, and says the rows are already back', async () => {
    await seedScenario();
    const before = await stored();
    const manifestFile = await runDay({ commit: true });
    const committed = readManifest(manifestFile);
    mocks.failWrite = /\.manifest\.json/;

    const error = await undoHistory(sql, manifestFile, { apply: true }).then(
      () => null,
      (err: unknown) => err,
    );

    expect((error as Error).message).toMatch(/rows are restored/i);
    expect((error as Error).message).toMatch(/not marked undone/i);
    expect(((error as Error).cause as Error).message).toMatch(/ENOSPC/);
    // The database is put back, and the manifest is whole, not torn.
    expect(await stored()).toEqual(before);
    expect(readManifest(manifestFile)).toEqual(committed);

    mocks.failWrite = null;
    const again = await undoHistory(sql, manifestFile, { apply: true });
    expect(again).toMatchObject({ restored: 0, removed: 0 });
    expect(readManifest(manifestFile).undone).toBe(true);
  });

  it('changes nothing the second time', async () => {
    await seedScenario();
    const manifestFile = await runDay({ commit: true });
    await undoHistory(sql, manifestFile, { apply: true });
    const once = await stored();
    const logged = await revisions(HISTORY_WRITERS.undo);

    const again = await undoHistory(sql, manifestFile, { apply: true });

    expect(again).toMatchObject({ restored: 0, removed: 0 });
    expect(await stored()).toEqual(once);
    expect(await revisions(HISTORY_WRITERS.undo)).toEqual(logged);
  });

  it('refuses an unknown manifest kind', async () => {
    await seedScenario();
    const before = await stored();
    const { manifestFile } = await backupIndexDay(sql, {
      kind: 'h1',
      symbol: SYMBOL,
      date: DAY,
      plannedMinutes: PLANNED,
    });
    const manifest = readManifest(manifestFile);
    // A kind that is not one at all (`classify` has its own undo, tested with
    // the classification in index-candle-classify.test.ts).
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, kind: 'h9' }));
    for (const apply of [false, true]) {
      await expect(undoHistory(sql, manifestFile, { apply })).rejects.toThrow(
        /does not know the manifest kind "h9"/,
      );
    }
    expect(await stored()).toEqual(before);
  });

  it('refuses a backup that does not match its manifest, before any write', async () => {
    await seedScenario();
    const manifestFile = await runDay({ commit: true });
    const after = await stored();
    const manifest = readManifest(manifestFile);
    // One backed-up row dropped: the manifest says four.
    const lines = readFileSync(manifest.backup, 'utf8').split('\n');
    writeFileSync(manifest.backup, `${lines.slice(1).join('\n')}`);

    await expect(
      undoHistory(sql, manifestFile, { apply: true }),
    ).rejects.toThrow(/does not match its manifest/);

    expect(await stored()).toEqual(after);
  });

  it('refuses a backup row with a source the table does not allow', async () => {
    await seedScenario();
    const manifestFile = await runDay({ commit: true });
    const after = await stored();
    const manifest = readManifest(manifestFile);
    const rows = readBackup(manifest.backup).map((r, i) =>
      i === 0 ? { ...r, source: 'made-up' } : r,
    );
    writeFileSync(
      manifest.backup,
      rows.map((r) => `${JSON.stringify(r)}\n`).join(''),
    );

    await expect(
      undoHistory(sql, manifestFile, { apply: true }),
    ).rejects.toThrow(/source "made-up"/);

    expect(await stored()).toEqual(after);
  });

  it('refuses a manifest that is not valid JSON, naming the file', async () => {
    const file = path.join(tmp, 'broken.manifest.json');
    writeFileSync(file, '{"version":1,');

    await expect(undoHistory(sql, file, { apply: false })).rejects.toThrow(
      /broken\.manifest\.json is not valid JSON/,
    );
  });
});

// ── The undo command ───────────────────────────────────────

describe('runUndo', () => {
  async function committedRun(): Promise<string> {
    await seedScenario();
    return runDay({ commit: true });
  }

  const at = (iso: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
  };
  const SATURDAY = '2026-12-12T16:00:00Z';

  /** The live cron wrote from `date` on: the switch floor. */
  async function setFloor(date: string): Promise<void> {
    await pg.query(
      `INSERT INTO index_candles_1m_revisions
         (symbol, date, timestamp, open, high, low, close, volume,
          market_time, source, writer, is_first)
       VALUES ('SPX', $1, $2, 1, 1, 1, 1, 1, 'r', 'schwab', $3, true)`,
      [date, `${date}T14:30:00.000Z`, LIVE_WRITER],
    );
  }

  it('applies the undo off the market-hours window and before the floor', async () => {
    const manifestFile = await committedRun();
    await setFloor('2026-12-09');
    at(SATURDAY);

    const out = await runUndo(sql, manifestFile, { apply: true });

    expect(out.exitCode).toBe(0);
    expect(out.lines.join('\n')).toMatch(/restored 3 .*removed 1/);
    expect(atMinute(await stored(), 0)).toMatchObject({
      close: 5000,
      source: null,
    });
  });

  it('refuses --apply 08:15-15:30 CT on a weekday, and writes nothing', async () => {
    const manifestFile = await committedRun();
    await setFloor('2026-12-09');
    const after = await stored();
    at('2026-12-09T16:00:00Z'); // 10:00 CT on a Wednesday

    const out = await runUndo(sql, manifestFile, { apply: true });

    expect(out.exitCode).toBe(3);
    expect(out.lines.join('\n')).toMatch(/08:15.15:30 CT/);
    expect(await stored()).toEqual(after);
  });

  it('refuses --apply for a manifest dated on or after the switch floor', async () => {
    const manifestFile = await committedRun();
    await setFloor(DAY); // the live cron's first day is the manifest's day
    const after = await stored();
    at(SATURDAY);

    const out = await runUndo(sql, manifestFile, { apply: true });

    expect(out.exitCode).toBe(3);
    expect(out.lines.join('\n')).toMatch(/2026-12-02.*switch floor/);
    expect(await stored()).toEqual(after);
  });

  it('refuses --apply when there is no switch floor at all', async () => {
    const manifestFile = await committedRun();
    const after = await stored();
    at(SATURDAY);

    const out = await runUndo(sql, manifestFile, { apply: true });

    expect(out.exitCode).toBe(3);
    expect(out.lines.join('\n')).toMatch(/no switch floor/);
    expect(await stored()).toEqual(after);
  });

  it('a dry run needs neither the clock nor the floor, and writes nothing', async () => {
    const manifestFile = await committedRun();
    const after = await stored();
    at('2026-12-09T16:00:00Z'); // inside the market-hours window, no floor

    const out = await runUndo(sql, manifestFile, { apply: false });

    expect(out.exitCode).toBe(0);
    expect(out.lines.join('\n')).toMatch(/DRY RUN/);
    expect(out.lines.join('\n')).toMatch(/restore 4 backed-up rows/);
    expect(await stored()).toEqual(after);
  });

  it('rejects (exit 1 in the CLI) for a manifest it cannot undo', async () => {
    const file = writeManifest(tmp, 'odd', { kind: 'h9' });
    at(SATURDAY);
    await setFloor('2026-12-09');

    await expect(runUndo(sql, file, { apply: true })).rejects.toThrow(
      /manifest kind "h9"/,
    );
  });

  // A manifest's backup is the whole day's regular rows, restored unfenced, so
  // undoing an older run while a newer one stands would revert the newer one.
  describe('newest first', () => {
    /** An H1 run, then an H2 run on the same day, with the guards open. */
    async function twoRuns({ commitSecond = true } = {}) {
      await seedScenario();
      const before = await stored();
      const h1 = await runDay({ commit: true });
      const afterH1 = await stored();
      const h2 = await runDay({
        commit: commitSecond,
        kind: 'h2',
        fence: 'TRUE',
        base: 7000,
      });
      const afterH2 = await stored();
      await setFloor('2026-12-09');
      at(SATURDAY);
      return { before, h1, afterH1, h2, afterH2 };
    }

    it('refuses to undo H1 while H2 stands, naming H2, and writes nothing; a dry run warns and goes on', async () => {
      const { h1, h2, afterH2 } = await twoRuns();

      const refused = await runUndo(sql, h1, { apply: true });

      expect(refused.exitCode).toBe(3);
      expect(refused.lines.join('\n')).toContain(h2);
      expect(refused.lines.join('\n')).toMatch(/undo these first/i);
      expect(await stored()).toEqual(afterH2);
      expect(await revisions(HISTORY_WRITERS.undo)).toEqual([]);
      expect(readManifest(h1).undone).toBeUndefined();

      const dry = await runUndo(sql, h1, { apply: false });

      expect(dry.exitCode).toBe(0);
      expect(dry.lines.join('\n')).toMatch(/WARNING/);
      expect(dry.lines.join('\n')).toContain(h2);
      expect(dry.lines.join('\n')).toMatch(/DRY RUN/);
      expect(await stored()).toEqual(afterH2);
    });

    it('allows H2 first, then H1, and ends at the first "before"', async () => {
      const { before, h1, afterH1, h2 } = await twoRuns();

      const first = await runUndo(sql, h2, { apply: true });

      expect(first.exitCode).toBe(0);
      expect(await stored()).toEqual(afterH1);
      const second = await runUndo(sql, h1, { apply: true });
      expect(second.exitCode).toBe(0);
      expect(await stored()).toEqual(before);
      expect(readManifest(h2)).toMatchObject({ committed: true, undone: true });
      expect(readManifest(h1)).toMatchObject({ committed: true, undone: true });
    });

    it('refuses for a newer run that never committed too, since it may have written', async () => {
      const { h1, h2, afterH2 } = await twoRuns({ commitSecond: false });

      const refused = await runUndo(sql, h1, { apply: true });

      expect(refused.exitCode).toBe(3);
      expect(refused.lines.join('\n')).toContain(h2);
      expect(refused.lines.join('\n')).toMatch(/not committed/);
      expect(await stored()).toEqual(afterH2);
    });

    it('lists every newer run, newest first', async () => {
      const manifestFile = await committedRun();
      await setFloor('2026-12-09');
      const dir = path.dirname(manifestFile);
      const mid = writeManifest(dir, 'mid', {
        date: DAY,
        marker: '2098-01-01T00:00:00.000000Z',
      });
      const last = writeManifest(dir, 'last', {
        date: DAY,
        marker: '2099-01-01T00:00:00.000000Z',
      });
      at(SATURDAY);

      const refused = await runUndo(sql, manifestFile, { apply: true });

      const text = refused.lines.join('\n');
      expect(refused.exitCode).toBe(3);
      expect(text.indexOf(last)).toBeGreaterThan(-1);
      expect(text.indexOf(last)).toBeLessThan(text.indexOf(mid));
    });

    it("ignores another day's, another symbol's, an older and an undone newer manifest", async () => {
      const manifestFile = await committedRun();
      await setFloor('2026-12-09');
      const dir = path.dirname(manifestFile);
      const later = '2099-01-01T00:00:00.000000Z';
      writeManifest(dir, 'other-day', { date: '2026-12-01', marker: later });
      writeManifest(dir, 'other-symbol', {
        symbol: 'NDX',
        date: DAY,
        marker: later,
      });
      writeManifest(dir, 'older', {
        date: DAY,
        marker: '2000-01-01T00:00:00.000000Z',
      });
      writeManifest(dir, 'undone', { date: DAY, marker: later, undone: true });
      at(SATURDAY);

      const out = await runUndo(sql, manifestFile, { apply: true });

      expect(out.exitCode).toBe(0);
      expect(atMinute(await stored(), 0)).toMatchObject({ close: 5000 });
    });

    it('refuses to undo a run that was already undone, writing nothing; a dry run says so and goes on', async () => {
      const manifestFile = await committedRun();
      await setFloor('2026-12-09');
      at(SATURDAY);
      await runUndo(sql, manifestFile, { apply: true });
      const once = await stored();
      const text = readFileSync(manifestFile, 'utf8');

      const again = await runUndo(sql, manifestFile, { apply: true });

      expect(again.exitCode).toBe(3);
      expect(again.lines.join('\n')).toMatch(/already undone/);
      expect(await stored()).toEqual(once);
      expect(readFileSync(manifestFile, 'utf8')).toBe(text);

      const dry = await runUndo(sql, manifestFile, { apply: false });

      expect(dry.exitCode).toBe(0);
      expect(dry.lines.join('\n')).toMatch(/WARNING.*already undone/);
      expect(dry.lines.join('\n')).toMatch(/DRY RUN/);
      expect(await stored()).toEqual(once);
    });

    it("does not bring an older run's output back: A, B, undo B, undo A, then undo B again is refused", async () => {
      // B's backup is the day as A left it, so undoing B after A is undone
      // would put A's output back over the first "before".
      const { before, h1: a, h2: b } = await twoRuns();
      expect((await runUndo(sql, b, { apply: true })).exitCode).toBe(0);
      expect((await runUndo(sql, a, { apply: true })).exitCode).toBe(0);
      expect(await stored()).toEqual(before);

      const again = await runUndo(sql, b, { apply: true });

      expect(again.exitCode).toBe(3);
      expect(again.lines.join('\n')).toMatch(/already undone/);
      expect(await stored()).toEqual(before);
    });

    it('fails closed when a manifest beside it cannot be read: rejects naming the file, with --apply and in a dry run, and writes nothing', async () => {
      // An unreadable manifest may be a newer run, so the order check cannot
      // be skipped past it.
      const manifestFile = await committedRun();
      await setFloor('2026-12-09');
      const after = await stored();
      writeFileSync(
        path.join(path.dirname(manifestFile), 'x.manifest.json'),
        '{"version":1,',
      );
      at(SATURDAY);

      for (const apply of [true, false]) {
        await expect(runUndo(sql, manifestFile, { apply })).rejects.toThrow(
          /x\.manifest\.json is not valid JSON/,
        );
      }

      expect(await stored()).toEqual(after);
      expect(await revisions(HISTORY_WRITERS.undo)).toEqual([]);
      expect(readManifest(manifestFile).undone).toBeUndefined();
    });

    it('refuses a manifest whose undone flag is not a boolean', async () => {
      const file = writeManifest(tmp, 'odd', { undone: 'yes' });

      await expect(runUndo(sql, file, { apply: false })).rejects.toThrow(
        /not a history manifest/,
      );
    });
  });
});

// ── changedDays ────────────────────────────────────────────

describe('changedDays', () => {
  it('lists committed manifests by symbol and date with their kinds', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'a', { symbol: 'SPX', date: '2026-11-13', kind: 'h2' });
    writeManifest(dir, 'b', { symbol: 'SPX', date: '2026-11-12', kind: 'h1' });
    writeManifest(dir, 'c', { symbol: 'SPX', date: '2026-11-12', kind: 'h4' });
    writeManifest(dir, 'd', { symbol: 'NDX', date: '2026-11-12', kind: 'h1' });
    writeManifest(dir, 'e', { symbol: 'SPX', date: '2026-11-12', kind: 'h1' });
    writeFileSync(path.join(dir, 'a.jsonl'), '{}\n'); // a backup, not a manifest

    const { days, uncommitted } = await changedDays(dir, [
      'h1',
      'h2',
      'h4',
      'h5',
    ]);

    expect(days).toEqual(
      new Map([
        ['NDX', new Map([['2026-11-12', ['h1']]])],
        [
          'SPX',
          new Map([
            ['2026-11-12', ['h1', 'h4']],
            ['2026-11-13', ['h2']],
          ]),
        ],
      ]),
    );
    expect(uncommitted).toEqual([]);
    // Sorted, not in the order the files were found.
    expect([...days.keys()]).toEqual(['NDX', 'SPX']);
    expect([...days.get('SPX')!.keys()]).toEqual(['2026-11-12', '2026-11-13']);
  });

  it('lists the day of an uncommitted run that was not undone like any other day, and returns the run for the note', async () => {
    const dir = path.join(tmp, 'history');
    const dead = writeManifest(dir, 'a', {
      date: '2026-11-12',
      committed: false,
    });
    writeManifest(dir, 'b', { date: '2026-11-13', committed: true });

    const { days, uncommitted } = await changedDays(dir, ['h1']);

    // The run may have written before it died: its day is on the list.
    expect([...days.get('SPX')!.keys()]).toEqual(['2026-11-12', '2026-11-13']);
    expect(days.get('SPX')!.get('2026-11-12')).toEqual(['h1']);
    expect(uncommitted).toEqual([
      { file: dead, symbol: 'SPX', date: '2026-11-12', kind: 'h1' },
    ]);
  });

  it('adds the kind of an uncommitted run to a day another run committed', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'a', { kind: 'h1' });
    writeManifest(dir, 'b', { kind: 'h4', committed: false });

    const { days } = await changedDays(dir, ['h1', 'h4']);

    expect(days).toEqual(
      new Map([['SPX', new Map([['2026-11-12', ['h1', 'h4']]])]]),
    );
  });

  it('returns only the uncommitted runs of the kinds asked for, and not one that was undone', async () => {
    const dir = path.join(tmp, 'history');
    const asked = writeManifest(dir, 'a', { committed: false, kind: 'h1' });
    writeManifest(dir, 'b', { committed: false, kind: 'h4' }); // not asked for
    writeManifest(dir, 'c', { committed: false, kind: 'h1', undone: true }); // put back

    const { days, uncommitted } = await changedDays(dir, ['h1']);

    expect(uncommitted.map((u) => u.file)).toEqual([asked]);
    expect(days).toEqual(new Map([['SPX', new Map([['2026-11-12', ['h1']]])]]));
  });

  it('does not list the day of an uncommitted run that was undone, nor one of a kind not asked for', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'a', {
      date: '2026-11-12',
      committed: false,
      undone: true,
    });
    writeManifest(dir, 'b', {
      date: '2026-11-13',
      committed: false,
      kind: 'h4',
    });

    expect((await changedDays(dir, ['h1'])).days).toEqual(new Map());
  });

  it('keeps only the kinds asked for', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'a', { date: '2026-11-12', kind: 'h1' });
    writeManifest(dir, 'b', { date: '2026-11-13', kind: 'classify' });
    writeManifest(dir, 'c', { date: '2026-11-14', kind: 'h4' });

    const all = await changedDays(dir, ['h1', 'h2', 'h4', 'h5']);

    expect([...all.days.get('SPX')!.keys()]).toEqual([
      '2026-11-12',
      '2026-11-14',
    ]);
    expect((await changedDays(dir, ['h2'])).days).toEqual(new Map());
  });

  it('is empty before any run has made the folder', async () => {
    expect(await changedDays(path.join(tmp, 'nothing-yet'), ['h1'])).toEqual({
      days: new Map(),
      uncommitted: [],
    });
  });

  it('throws, naming the file, on a manifest it cannot read', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'good', { date: '2026-11-12' });
    writeFileSync(path.join(dir, 'torn.manifest.json'), '{"version":1,');

    // Skipping it would leave a changed day off the list.
    await expect(changedDays(dir, ['h1'])).rejects.toThrow(
      /torn\.manifest\.json is not valid JSON/,
    );
  });

  it('lists a run the module itself made as a day with a note while it is uncommitted, and with no note once it is committed', async () => {
    const { manifestFile } = await backupIndexDay(sql, {
      kind: 'h4',
      symbol: 'NDX',
      date: DAY,
      plannedMinutes: PLANNED,
    });
    const dir = historyBackupDir();
    expect(await changedDays(dir, ['h4'])).toEqual({
      days: new Map([['NDX', new Map([[DAY, ['h4']]])]]),
      uncommitted: [
        { file: manifestFile, symbol: 'NDX', date: DAY, kind: 'h4' },
      ],
    });

    await commitManifest(manifestFile);

    expect(await changedDays(dir, ['h4'])).toEqual({
      days: new Map([['NDX', new Map([[DAY, ['h4']]])]]),
      uncommitted: [],
    });
  });

  it('still lists a day whose run was undone: its outputs may have been rebuilt since', async () => {
    await seedScenario();
    const manifestFile = await runDay({ commit: true });
    await undoHistory(sql, manifestFile, { apply: true });
    expect(readManifest(manifestFile).undone).toBe(true);

    const { days } = await changedDays(historyBackupDir(), ['h1']);

    expect(days).toEqual(new Map([['SPX', new Map([[DAY, ['h1']]])]]));
  });
});

// ── standingRuns ───────────────────────────────────────────

describe('standingRuns', () => {
  const ASKED = { kinds: ['h4'], symbol: 'SPX', date: '2026-11-12' } as const;

  it('lists a committed run and an uncommitted one of the symbol, day and kinds asked for', async () => {
    const dir = path.join(tmp, 'history');
    const committed = writeManifest(dir, 'a', { kind: 'h4' });
    const dead = writeManifest(dir, 'b', { kind: 'h4', committed: false });

    expect(await standingRuns(dir, ASKED)).toEqual([
      { file: committed, kind: 'h4', committed: true },
      { file: dead, kind: 'h4', committed: false },
    ]);
  });

  it('leaves out a run that was undone, committed or not: the undo put the day back', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'a', { kind: 'h4', undone: true });
    writeManifest(dir, 'b', { kind: 'h4', committed: false, undone: true });
    const standing = writeManifest(dir, 'c', { kind: 'h4' });

    expect((await standingRuns(dir, ASKED)).map((r) => r.file)).toEqual([
      standing,
    ]);
  });

  it('leaves out another symbol, another day and another kind', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'a', { kind: 'h4', symbol: 'NDX' });
    writeManifest(dir, 'b', { kind: 'h4', date: '2026-11-13' });
    writeManifest(dir, 'c', { kind: 'h1' });
    const asked = writeManifest(dir, 'd', { kind: 'h4' });

    expect((await standingRuns(dir, ASKED)).map((r) => r.file)).toEqual([
      asked,
    ]);
  });

  it('is empty before any run has made the folder', async () => {
    expect(await standingRuns(path.join(tmp, 'nothing-yet'), ASKED)).toEqual(
      [],
    );
  });

  it('throws, naming the file, on a manifest it cannot read: it may be a clip', async () => {
    const dir = path.join(tmp, 'history');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'torn.manifest.json'), '{"version":1,');

    await expect(standingRuns(dir, ASKED)).rejects.toThrow(
      /torn\.manifest\.json is not valid JSON/,
    );
  });
});

// ── strandedRuns ───────────────────────────────────────────

describe('strandedRuns', () => {
  const ASKED = { kind: 'h1', symbol: 'SPX' } as const;
  const dir = (): string => path.join(tmp, 'history');
  // A marker is the database clock when a backup was read: text order is time order.
  const at = (n: number): string => `2026-12-10T00:00:0${n}.000000Z`;

  it('names a run that never committed, was not undone and has no later run of its kind on the day that stands', async () => {
    const dead = writeManifest(dir(), 'a', { committed: false, marker: at(1) });

    expect(await strandedRuns(dir(), ASKED)).toEqual([
      {
        file: dead,
        kind: 'h1',
        symbol: 'SPX',
        date: '2026-11-12',
        marker: at(1),
      },
    ]);
  });

  it.each([
    ['a committed run', { committed: true }],
    ['an uncommitted run that was undone', { committed: false, undone: true }],
  ])('does not name %s', async (_name, fields) => {
    writeManifest(dir(), 'a', fields);

    expect(await strandedRuns(dir(), ASKED)).toEqual([]);
  });

  it.each([
    // A later run that stands read the day as the earlier one left it: the earlier one is not the last word.
    ['a committed run', { committed: true }, []],
    // Only the last run of a kind on a day can stand: the later one is named, not the first.
    ['an uncommitted run', { committed: false }, [2]],
    // An undone run put its backup back, which is the day as the earlier run left it: that run still stands.
    ['a committed run that was undone', { committed: true, undone: true }, [1]],
    [
      'an uncommitted run that was undone',
      { committed: false, undone: true },
      [1],
    ],
  ])(
    'once a later run of its kind on the day exists, names the earlier one only if the later one does not stand: %s',
    async (_name, later, named) => {
      writeManifest(dir(), 'a', { committed: false, marker: at(1) });
      writeManifest(dir(), 'b', { marker: at(2), ...later });

      const stranded = await strandedRuns(dir(), ASKED);

      expect(stranded.map((r) => r.marker)).toEqual(named.map(at));
    },
  );

  it('looks past every undone run to the last one that stands', async () => {
    writeManifest(dir(), 'a', { committed: false, marker: at(1) });
    writeManifest(dir(), 'b', {
      committed: false,
      undone: true,
      marker: at(2),
    });
    writeManifest(dir(), 'c', { committed: true, undone: true, marker: at(3) });
    expect((await strandedRuns(dir(), ASKED)).map((r) => r.marker)).toEqual([
      at(1),
    ]);

    // A later run that stands, committed or not, covers the first again.
    writeManifest(dir(), 'd', { committed: true, marker: at(4) });
    expect(await strandedRuns(dir(), ASKED)).toEqual([]);
  });

  it('still names a run when the later runs are of another kind, symbol or day, or are older', async () => {
    const dead = writeManifest(dir(), 'a', { committed: false, marker: at(5) });
    writeManifest(dir(), 'b', { kind: 'h4', marker: at(6) });
    writeManifest(dir(), 'c', { symbol: 'NDX', marker: at(7) });
    writeManifest(dir(), 'd', { date: '2026-11-13', marker: at(8) });
    writeManifest(dir(), 'e', { marker: at(1) }); // an older committed run

    expect((await strandedRuns(dir(), ASKED)).map((r) => r.file)).toEqual([
      dead,
    ]);
  });

  it('takes the later run by marker, not by file name', async () => {
    // File "z" sorts last but was backed up first.
    const early = writeManifest(dir(), 'z', {
      committed: false,
      marker: at(1),
    });
    writeManifest(dir(), 'a', { committed: true, marker: at(2) });
    expect(await strandedRuns(dir(), ASKED)).toEqual([]);

    rmSync(early);
    writeManifest(dir(), 'm', { committed: false, marker: at(3) });
    expect((await strandedRuns(dir(), ASKED)).map((r) => r.marker)).toEqual([
      at(3),
    ]);
  });

  it('keeps one symbol and kind, one date when asked, and lists oldest day first', async () => {
    const d13 = writeManifest(dir(), 'a', {
      committed: false,
      date: '2026-11-13',
    });
    const d12 = writeManifest(dir(), 'b', {
      committed: false,
      date: '2026-11-12',
    });
    writeManifest(dir(), 'c', { committed: false, symbol: 'NDX' });
    writeManifest(dir(), 'd', { committed: false, kind: 'h4' });

    expect((await strandedRuns(dir(), ASKED)).map((r) => r.file)).toEqual([
      d12,
      d13,
    ]);
    expect(
      (await strandedRuns(dir(), { ...ASKED, date: '2026-11-13' })).map(
        (r) => r.file,
      ),
    ).toEqual([d13]);
  });

  it('is empty before any run has made the folder', async () => {
    expect(await strandedRuns(path.join(tmp, 'nothing-yet'), ASKED)).toEqual(
      [],
    );
  });

  it('throws, naming the file, on a manifest it cannot read: it may be the one that stranded', async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(path.join(dir(), 'torn.manifest.json'), '{"version":1,');

    await expect(strandedRuns(dir(), ASKED)).rejects.toThrow(
      /torn\.manifest\.json is not valid JSON/,
    );
  });
});

describe('strandedLines', () => {
  const run = (file: string) => ({
    file,
    kind: 'h1',
    symbol: 'SPX',
    date: '2026-11-12',
    marker: '2026-12-10T00:00:01.000000Z',
  });

  it('names the manifest and gives its undo command', () => {
    expect(
      strandedLines('SPX 2026-11-12 (saved file)', [run('/h/a.manifest.json')]),
    ).toEqual([
      'SPX 2026-11-12 (saved file): STRANDED: a run of this day never committed and was not undone, so it may have written',
      '  manifest /h/a.manifest.json is not committed. Undo the day with: undo /h/a.manifest.json --apply',
    ]);
  });

  it('says how many when more than one stands', () => {
    const lines = strandedLines('SPX 2026-11-12', [
      run('/h/a.manifest.json'),
      run('/h/b.manifest.json'),
    ]);

    expect(lines[0]).toContain(
      '2 runs of this day never committed and were not undone',
    );
    expect(lines.slice(1)).toHaveLength(2);
  });
});

describe('shortOfPlanLines', () => {
  it('says how many rows, of how many planned, in how many days, and why they were kept', () => {
    expect(
      shortOfPlanLines({ rows: 5, planned: 780, days: 2 }, SCHWAB_FENCE_CAUSE),
    ).toEqual([
      '  short of the plan: 5 of 780 planned row(s), in 2 day(s) (a row another writer made schwab after the day was read is kept as it is)',
    ]);
  });

  it.each([
    ['no day fell short', { rows: 0, planned: 780, days: 0 }],
    ['nothing was planned', { rows: 0, planned: 0, days: 0 }],
  ])('says nothing when %s', (_name, short) => {
    expect(shortOfPlanLines(short, 'any cause')).toEqual([]);
  });
});

describe('runLog', () => {
  it('keeps every line in order and hands each reported batch to emit as it comes', () => {
    const emitted: string[][] = [];
    const log = runLog((batch) => emitted.push([...batch]));

    log.report(['day 1', 'day 1 detail']);
    expect(emitted).toEqual([['day 1', 'day 1 detail']]);
    log.report(['summary']);

    expect(log.lines).toEqual(['day 1', 'day 1 detail', 'summary']);
    expect(emitted).toEqual([['day 1', 'day 1 detail'], ['summary']]);
  });

  it('works with no emit', () => {
    const log = runLog();
    log.report(['a']);
    expect(log.lines).toEqual(['a']);
  });
});

describe('changedDaysLines', () => {
  const days = new Map([
    ['NDX', new Map([['2026-11-12', ['h1']]])],
    [
      'SPX',
      new Map([
        ['2026-11-12', ['h1', 'h4']],
        ['2026-11-13', ['h2']],
      ]),
    ],
  ]);
  const run = (file: string, symbol: string) => ({
    file,
    symbol,
    date: '2026-11-14',
    kind: 'h1',
  });

  it('prints one line a day, symbol first', () => {
    expect(changedDaysLines({ days, uncommitted: [] }, null)).toEqual([
      'NDX 2026-11-12 h1',
      'SPX 2026-11-12 h1,h4',
      'SPX 2026-11-13 h2',
    ]);
  });

  it('keeps one symbol', () => {
    expect(changedDaysLines({ days, uncommitted: [] }, 'NDX')).toEqual([
      'NDX 2026-11-12 h1',
    ]);
  });

  it('says so when no day changed', () => {
    expect(
      changedDaysLines({ days: new Map(), uncommitted: [] }, null),
    ).toEqual(['no committed history run in the folder']);
  });

  it('ends with a note naming the manifests that never committed', () => {
    const uncommitted = [
      run('/h/a.manifest.json', 'SPX'),
      run('/h/b.manifest.json', 'NDX'),
    ];

    expect(changedDaysLines({ days, uncommitted }, null)).toEqual([
      'NDX 2026-11-12 h1',
      'SPX 2026-11-12 h1,h4',
      'SPX 2026-11-13 h2',
      'NOTE: 2 uncommitted manifest(s): /h/a.manifest.json, /h/b.manifest.json',
    ]);
  });

  it("names only the asked symbol's uncommitted manifests, and still says so when no day changed", () => {
    const uncommitted = [
      run('/h/a.manifest.json', 'SPX'),
      run('/h/b.manifest.json', 'NDX'),
    ];

    expect(changedDaysLines({ days: new Map(), uncommitted }, 'SPX')).toEqual([
      'no committed history run for SPX',
      'NOTE: 1 uncommitted manifest(s): /h/a.manifest.json',
    ]);
    // None for the asked symbol: no note.
    expect(
      changedDaysLines(
        { days, uncommitted: [run('/h/b.manifest.json', 'NDX')] },
        'SPX',
      ),
    ).toEqual(['SPX 2026-11-12 h1,h4', 'SPX 2026-11-13 h2']);
  });
});
