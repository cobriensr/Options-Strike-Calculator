// @vitest-environment node

/**
 * REAL-SQL test for migration #220: the streaming Lottery detector's three
 * columns on lottery_finder_fires, and lottery_finder_fires_shadow (spec
 * 2026-12-29-lottery-streaming-detector-design.md, Phase 3).
 *
 * Postgres in WASM (pglite) runs every migration whose SQL names
 * lottery_finder_fires, later ones included, in id order, and then compares the
 * two tables. A mocked db.test.ts can count statements but cannot see what LIKE
 * copied. Compared, and nothing else:
 *
 * - columns: name, type, NOT NULL and the generated flag (not their order);
 * - defaults and generation expressions of every column but `id`, which has
 *   its own test: it must draw from the shadow's own sequence;
 * - CHECK, foreign key and exclusion constraints, by definition (not by name,
 *   and ignoring NOT VALID);
 * - indexes, by definition without their names;
 * - user triggers, by definition (their names included) without the table's.
 *
 * So a later migration that names the live table and changes one of these there
 * and not on the shadow fails here. LIKE copies no foreign key and no trigger,
 * so one added to the live table needs its own statement for the shadow.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { MIGRATIONS } from '../_lib/db-migrations.js';
import type { Migration } from '../_lib/db-migrations.js';
import { lotteryTakeitLookbacks } from '../_lib/lottery-fire-pipeline.js';
import type { DbClient } from '../_lib/lottery-macro-snapshot.js';
import {
  applyMigration,
  neonOverPglite,
  resetPublicSchema,
} from './pglite-migrations.js';

const LIVE = 'lottery_finder_fires';
const SHADOW = 'lottery_finder_fires_shadow';

// Migrations naming lottery_finder_fires also alter other tables. #134 creates
// silent_boom_alerts and #135 adds the `score` #159 reads there; the rest
// create the seven other tables #199 sets autovacuum options on.
const PREREQUISITES = [8, 47, 83, 109, 111, 121, 122, 134, 135];

// Migrations that name the table but cannot run in pglite: id -> why. None
// today. A listed id that runs after all, or is not replayed, fails.
const CANNOT_RUN: Readonly<Record<number, string>> = {};

interface Column {
  attname: string;
  type: string;
  attnotnull: boolean;
  attgenerated: string;
}

let pg: PGlite;
/** The migration ids to replay, in order. */
let ids: number[];
let staleExceptions: number[];

/** The SQL text of each statement of `m`, without running it. A legacy `run`
 *  migration has none, so its source is read instead. */
function sqlTexts(m: Migration): string[] {
  if (!m.statements) return [String(m.run)];
  const record = neonOverPglite(pg) as unknown as Parameters<
    typeof m.statements
  >[0];
  const queries = m.statements(record) as unknown as { text: string }[];
  return queries.map((q) => q.text);
}

/** Whether migration `id` runs on the schema as it is; rolled back either way. */
async function runsHere(id: number): Promise<boolean> {
  await pg.exec('BEGIN');
  try {
    await applyMigration(pg, id);
    return true;
  } catch {
    return false;
  } finally {
    await pg.exec('ROLLBACK');
  }
}

/** Replays the migrations with an id below `before`, on an empty schema. */
async function replay(before = Number.POSITIVE_INFINITY): Promise<void> {
  await resetPublicSchema(pg);
  staleExceptions = Object.keys(CANNOT_RUN)
    .map(Number)
    .filter((id) => !ids.includes(id));
  for (const id of ids.filter((i) => i < before)) {
    if (CANNOT_RUN[id] != null) {
      if (await runsHere(id)) staleExceptions.push(id);
      continue;
    }
    await applyMigration(pg, id).catch((err: unknown) => {
      throw new Error(
        `migration #${id} failed: ${String(err)}. Add what it needs to PREREQUISITES, or list it in CANNOT_RUN`,
      );
    });
  }
}

/** A table's live columns. #209 left dropped ones on the live table, which
 *  LIKE does not copy. */
const columnsOf = async (table: string): Promise<Column[]> =>
  (
    await pg.query<Column>(
      `SELECT attname, format_type(atttypid, atttypmod) AS type,
              attnotnull, attgenerated
         FROM pg_attribute
        WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped
        ORDER BY attname`,
      [table],
    )
  ).rows;

/** Column defaults and generation expressions (`id`'s apart), CHECK, foreign
 *  key and exclusion constraints, and user triggers. */
const rulesOf = async (table: string) => {
  const defaults = await pg.query<{ attname: string; expr: string }>(
    `SELECT a.attname, pg_get_expr(d.adbin, d.adrelid) AS expr
       FROM pg_attrdef d
       JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
      WHERE d.adrelid = $1::regclass AND a.attname <> 'id'
      ORDER BY a.attname`,
    [table],
  );
  // A CHECK added NOT VALID (#201, #202) is copied as a validated one: the
  // copy is made on an empty table, and both reject the same new rows.
  const constraints = await pg.query<{ def: string }>(
    `SELECT replace(pg_get_constraintdef(oid), ' NOT VALID', '') AS def
       FROM pg_constraint
      WHERE conrelid = $1::regclass AND contype IN ('c', 'f', 'x')
      ORDER BY 1`,
    [table],
  );
  const triggers = await pg.query<{ def: string }>(
    `SELECT pg_get_triggerdef(oid) AS def
       FROM pg_trigger
      WHERE tgrelid = $1::regclass AND NOT tgisinternal
      ORDER BY 1`,
    [table],
  );
  return {
    defaults: defaults.rows,
    constraints: constraints.rows.map((r) => r.def),
    triggers: triggers.rows.map((r) =>
      r.def.replace(`public.${table} `, '<table> '),
    ),
  };
};

/** A table's index definitions with its own names blanked, so two compare. */
const indexesOf = async (table: string): Promise<string[]> =>
  (
    await pg.query<{ indexname: string; indexdef: string }>(
      'SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1',
      [table],
    )
  ).rows
    .map((r) =>
      r.indexdef
        .replace(r.indexname, '<index>')
        .replace(`public.${table} `, '<table> '),
    )
    .sort();

/** One made-up fire, naming only the columns that have no default. */
async function insertFire(table: string, symbol = 'ZZZ'): Promise<number> {
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO ${table} (
       date, trigger_time_ct, entry_time_ct, option_chain_id,
       underlying_symbol, option_type, strike, expiry, dte,
       trigger_vol_to_oi_window, trigger_vol_to_oi_cum, trigger_iv,
       trigger_delta, trigger_ask_pct, trigger_window_size,
       trigger_window_prints, entry_price, open_interest, spot_at_first,
       alert_seq, flow_quad, tod, mode, reload_tagged, cheap_call_pm_tagged)
     VALUES ('2026-01-05', '2026-01-05 15:00Z', '2026-01-05 15:01Z',
             'MADEUPCHAIN', $1, 'C', 100, '2026-01-05', 0, 1, 1, 0.5, 0.5,
             0.5, 10, 3, 1.5, 100, 99, 1, 'call_ask', 'MID',
             'A_intraday_0DTE', false, false)
     RETURNING id::int AS id`,
    [symbol],
  );
  return rows[0]!.id;
}

const newColumnsOf = async (table: string) =>
  (
    await pg.query(
      `SELECT trigger_vol_to_oi_day, entry_provisional, fills_pending
         FROM ${table}`,
    )
  ).rows;

const DEFAULTS = {
  trigger_vol_to_oi_day: null,
  entry_provisional: false,
  fills_pending: null,
};

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  // Postgres folds an unquoted name to lower case, so match it in any case.
  const named = MIGRATIONS.filter((m) =>
    sqlTexts(m).some((text) => text.toLowerCase().includes(LIVE)),
  ).map((m) => m.id);
  ids = [...new Set([...PREREQUISITES, ...named])].sort((a, b) => a - b);
}, 120_000);

beforeEach(async () => {
  await replay();
});

afterAll(async () => {
  await pg.close();
});

describe('migration #220 (the streaming columns and the shadow table)', () => {
  it('starts with a lock timeout, so the ALTER fails fast on a busy table', () => {
    // The detect cron inserts into the live table every minute. Without this
    // the ALTER would queue behind it, and every reader behind the ALTER.
    const migration = MIGRATIONS.find((m) => m.id === 220);
    expect(migration && sqlTexts(migration)[0]).toBe(
      "SET LOCAL lock_timeout = '5s'",
    );
  });

  it('leaves out only migrations that cannot run in pglite', () => {
    expect(staleExceptions).toEqual([]);
  });

  it('adds the three columns with their types', async () => {
    const added = (await columnsOf(LIVE)).filter((c) =>
      Object.keys(DEFAULTS).includes(c.attname),
    );
    expect(added).toEqual([
      {
        attname: 'entry_provisional',
        type: 'boolean',
        attnotnull: true,
        attgenerated: '',
      },
      {
        attname: 'fills_pending',
        type: 'text[]',
        attnotnull: false,
        attgenerated: '',
      },
      {
        attname: 'trigger_vol_to_oi_day',
        type: 'numeric',
        attnotnull: false,
        attgenerated: '',
      },
    ]);
  });

  it('the new columns default as specified', async () => {
    await insertFire(LIVE);
    await insertFire(SHADOW);
    expect(await newColumnsOf(LIVE)).toEqual([DEFAULTS]);
    expect(await newColumnsOf(SHADOW)).toEqual([DEFAULTS]);
  });

  it('adds the columns to a table that already holds fires', async () => {
    // Production's case: NOT NULL without a default would fail on these rows.
    await replay(220);
    await insertFire(LIVE);
    await applyMigration(pg, 220);
    expect(await newColumnsOf(LIVE)).toEqual([DEFAULTS]);
  });

  it("the shadow table has the live table's columns and types", async () => {
    expect(await columnsOf(SHADOW)).toEqual(await columnsOf(LIVE));
  });

  it("the shadow table has the live table's defaults, constraints and triggers", async () => {
    const live = await rulesOf(LIVE);
    // Not two empty lists: the option_type CHECK and the generated score. The
    // live table has no foreign key, exclusion constraint or trigger today.
    expect(live.constraints).toContainEqual(
      expect.stringContaining('option_type'),
    );
    expect(live.defaults.map((d) => d.attname)).toContain('combined_score');
    expect(await rulesOf(SHADOW)).toEqual(live);
  });

  it("the shadow table has the live table's indexes", async () => {
    const live = await indexesOf(LIVE);
    // The one the fire INSERT's ON CONFLICT relies on.
    expect(live).toContain(
      'CREATE UNIQUE INDEX <index> ON <table> USING btree (option_chain_id, trigger_time_ct)',
    );
    expect(await indexesOf(SHADOW)).toEqual(live);
  });

  it('shadow ids come from their own sequence', async () => {
    expect(await insertFire(LIVE)).toBe(1);
    expect(await insertFire(SHADOW)).toBe(1);
  });

  it('drops the shadow sequence with the shadow table', async () => {
    await pg.exec(`DROP TABLE ${SHADOW}`);
    const { rows } = await pg.query(
      `SELECT to_regclass('${SHADOW}_id_seq') AS sequence`,
    );
    expect(rows).toEqual([{ sequence: null }]);
  });

  it('migration 220 is idempotent', async () => {
    await replay(220);
    await applyMigration(pg, 220);
    await expect(applyMigration(pg, 220)).resolves.toBeUndefined();
  });
});

describe("Take-It's same-type read on the replayed schema", () => {
  // Each table has its own statement written out, and the mock tests only match
  // their text. Here both run as SQL.
  it.each([
    [LIVE, 'LIV'],
    [SHADOW, 'SHD'],
  ] as const)(
    'gives the fires of %s inside the lookback',
    async (table, own) => {
      await insertFire(LIVE, 'LIV');
      await insertFire(SHADOW, 'SHD');
      const { fetchRecentSameType } = lotteryTakeitLookbacks(
        neonOverPglite(pg) as unknown as DbClient,
        '2026-01-05',
        '2026-01-05T15:10:00.000Z',
        table,
      );

      expect(await fetchRecentSameType(15)).toEqual([
        {
          fire_time: new Date('2026-01-05T15:00:00.000Z'),
          underlying_symbol: own,
          option_type: 'C',
        },
      ]);
      // The fire is 10 minutes old.
      expect(await fetchRecentSameType(5)).toEqual([]);
    },
  );
});
