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
  parseHistoryArgs,
  runUndo,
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
  await pg.query(
    'ALTER TABLE index_candles_1m DROP CONSTRAINT IF EXISTS reject_volume',
  );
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
async function runDay({ commit }: { commit: boolean }): Promise<string> {
  const { manifestFile } = await backupIndexDay(sql, {
    kind: 'h1',
    symbol: SYMBOL,
    date: DAY,
    plannedMinutes: PLANNED,
  });
  await writeIndexRows(
    sql,
    PLANNED.map((_, i) => bar(i, 6000 + i)),
    { fence: HISTORY_FENCE, writer: HISTORY_WRITERS.h1 },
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

  it('refuses a Schwab fetch at 13:00-22:59 UTC on a weekday', () => {
    at('2026-12-09T12:59:00Z');
    expect(historyGuard({ fetchesSchwab: true })).toBeNull();
    // 07:00 CT is before the market-hours window: only the Schwab one applies.
    at('2026-12-09T13:00:00Z');
    expect(historyGuard({ fetchesSchwab: true })).toMatch(
      /13:00.22:59 UTC.*Schwab crons/,
    );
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

  it('refuses a step field that would overwrite a manifest field', async () => {
    await expect(
      backupIndexDay(sql, {
        kind: 'h2',
        symbol: SYMBOL,
        date: DAY,
        plannedMinutes: PLANNED,
        extra: { committed: true },
      }),
    ).rejects.toThrow(/extra.*committed/);
    expect(existsSync(historyBackupDir())).toBe(false);
  });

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
    // Undo does not commit or otherwise touch the manifest.
    expect(readManifest(manifestFile)).toEqual(manifest);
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
    // A kind no task has added yet, and one that is not a kind at all.
    for (const kind of ['classify', 'h5', 'h9']) {
      writeFileSync(manifestFile, JSON.stringify({ ...manifest, kind }));
      for (const apply of [false, true]) {
        await expect(undoHistory(sql, manifestFile, { apply })).rejects.toThrow(
          new RegExp(`does not know the manifest kind "${kind}"`),
        );
      }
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

    const days = await changedDays(dir, ['h1', 'h2', 'h4', 'h5']);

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
    // Sorted, not in the order the files were found.
    expect([...days.keys()]).toEqual(['NDX', 'SPX']);
    expect([...days.get('SPX')!.keys()]).toEqual(['2026-11-12', '2026-11-13']);
  });

  it('skips uncommitted manifests', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'a', { date: '2026-11-12', committed: false });
    writeManifest(dir, 'b', { date: '2026-11-13', committed: true });

    const days = await changedDays(dir, ['h1']);

    expect([...days.get('SPX')!.keys()]).toEqual(['2026-11-13']);
  });

  it('keeps only the kinds asked for', async () => {
    const dir = path.join(tmp, 'history');
    writeManifest(dir, 'a', { date: '2026-11-12', kind: 'h1' });
    writeManifest(dir, 'b', { date: '2026-11-13', kind: 'classify' });
    writeManifest(dir, 'c', { date: '2026-11-14', kind: 'h4' });

    expect([
      ...(await changedDays(dir, ['h1', 'h2', 'h4', 'h5'])).get('SPX')!.keys(),
    ]).toEqual(['2026-11-12', '2026-11-14']);
    expect(await changedDays(dir, ['h2'])).toEqual(new Map());
  });

  it('is empty before any run has made the folder', async () => {
    expect(await changedDays(path.join(tmp, 'nothing-yet'), ['h1'])).toEqual(
      new Map(),
    );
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

  it('lists a run the module itself made, once it is committed', async () => {
    const { manifestFile } = await backupIndexDay(sql, {
      kind: 'h4',
      symbol: 'NDX',
      date: DAY,
      plannedMinutes: PLANNED,
    });
    const dir = historyBackupDir();
    expect(await changedDays(dir, ['h4'])).toEqual(new Map());

    await commitManifest(manifestFile);

    expect(await changedDays(dir, ['h4'])).toEqual(
      new Map([['NDX', new Map([[DAY, ['h4']]])]]),
    );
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

  it('prints one line a day, symbol first', () => {
    expect(changedDaysLines(days, null)).toEqual([
      'NDX 2026-11-12 h1',
      'SPX 2026-11-12 h1,h4',
      'SPX 2026-11-13 h2',
    ]);
  });

  it('keeps one symbol', () => {
    expect(changedDaysLines(days, 'NDX')).toEqual(['NDX 2026-11-12 h1']);
  });

  it('says so when no day changed', () => {
    expect(changedDaysLines(new Map(), null)).toEqual([
      'no committed history run in the folder',
    ]);
  });
});

// ── The flags ──────────────────────────────────────────────

describe('parseHistoryArgs', () => {
  it('reads undo with its manifest, a dry run unless --apply', () => {
    expect(parseHistoryArgs(['undo', 'a.manifest.json'])).toMatchObject({
      command: 'undo',
      manifest: 'a.manifest.json',
      apply: false,
    });
    expect(
      parseHistoryArgs(['undo', 'a.manifest.json', '--apply']),
    ).toMatchObject({ apply: true });
    expect(
      parseHistoryArgs(['undo', '--apply', 'a.manifest.json']),
    ).toMatchObject({ manifest: 'a.manifest.json', apply: true });
  });

  it('reads changed-days with its kinds and symbol, every price kind by default', () => {
    expect(parseHistoryArgs(['changed-days'])).toMatchObject({
      command: 'changed-days',
      kinds: ['h1', 'h2', 'h4', 'h5'],
      symbol: null,
    });
    expect(
      parseHistoryArgs(['changed-days', '--kinds', 'h1,h4', '--symbol', 'NDX']),
    ).toMatchObject({ kinds: ['h1', 'h4'], symbol: 'NDX' });
  });

  it.each([
    ['no command', [], /command/],
    ['an unknown command', ['frobnicate'], /unknown command "frobnicate"/],
    ['undo with no manifest', ['undo'], /needs a manifest/],
    ['undo with two manifests', ['undo', 'a', 'b'], /one manifest/],
    ['an unknown flag', ['undo', 'a', '--force'], /unknown flag "--force"/],
    [
      'a flag the command does not take',
      ['undo', 'a', '--kinds', 'h1'],
      /undo does not take --kinds/,
    ],
    [
      'changed-days with --apply',
      ['changed-days', '--apply'],
      /changed-days does not take --apply/,
    ],
    ['a flag with no value', ['changed-days', '--symbol'], /--symbol needs a/],
    [
      'a symbol that is not stored',
      ['changed-days', '--symbol', 'SPY'],
      /--symbol must be SPX or NDX/,
    ],
    [
      'a kind that does not exist',
      ['changed-days', '--kinds', 'h1,h9'],
      /--kinds .*"h9"/,
    ],
    [
      'a flag given twice',
      ['changed-days', '--symbol', 'SPX', '--symbol', 'NDX'],
      /--symbol given twice/,
    ],
    [
      'a positional on changed-days',
      ['changed-days', 'x'],
      /takes no argument/,
    ],
  ])('refuses %s', (_name, argv, message) => {
    expect(() => parseHistoryArgs(argv)).toThrow(message);
  });
});
