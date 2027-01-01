// @vitest-environment node

/**
 * REAL-SQL test for the catalog read uw-stream's bulk inserts use to learn a
 * table's column types (`_TABLE_SHAPE_SQL` in `uw-stream/src/db.py`).
 *
 * pytest cannot run it: no test in uw-stream may touch a database, so its tests
 * answer the read from a mock. This file reads the shipped statement out of the
 * Python source and runs it on pglite (real Postgres in WASM) against a table
 * made here. asyncpg's `$1` is Postgres' own, so the table name is bound as it
 * is.
 *
 * What it pins, of what the insert path relies on:
 *  - the cast type of each built-in scalar column, and that `char(5)` answers
 *    `bpchar`, not `character`: a cast to `character` is `character(1)`, which
 *    cuts a longer value without an error;
 *  - the two flags, which tell an array, and a type that is not a built-in base
 *    type, apart from a built-in scalar;
 *  - a dropped column and the system columns are left out, and a table that
 *    does not exist gives no rows.
 *
 * A statement that cannot be found fails the file; it never skips.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';

const PY_SOURCE = resolve(process.cwd(), 'uw-stream/src/db.py');

function loadSql(name: string): string {
  const match = new RegExp(`${name}(?:: Final)? = """([\\s\\S]*?)"""`).exec(
    readFileSync(PY_SOURCE, 'utf8'),
  );
  if (!match?.[1]) throw new Error(`${name} not found in ${PY_SOURCE}`);
  return match[1];
}

const TABLE_SHAPE_SQL = loadSql('_TABLE_SHAPE_SQL');

const TABLE = 'shape_probe';

/** Each live column: name, declared type, cast_type, is_array, builtin_base. */
const COLUMNS = [
  ['c_integer', 'integer', 'integer', false, true],
  ['c_bigint', 'bigint', 'bigint', false, true],
  ['c_smallint', 'smallint', 'smallint', false, true],
  ['c_numeric', 'numeric(12,4)', 'numeric', false, true],
  ['c_double', 'double precision', 'double precision', false, true],
  ['c_real', 'real', 'real', false, true],
  ['c_text', 'text', 'text', false, true],
  ['c_varchar', 'varchar(20)', 'character varying', false, true],
  ['c_char', 'char(5)', 'bpchar', false, true],
  ['c_boolean', 'boolean', 'boolean', false, true],
  ['c_date', 'date', 'date', false, true],
  ['c_timestamptz', 'timestamptz(3)', 'timestamp with time zone', false, true],
  ['c_timestamp', 'timestamp', 'timestamp without time zone', false, true],
  ['c_json', 'json', 'json', false, true],
  ['c_jsonb', 'jsonb', 'jsonb', false, true],
  ['c_uuid', 'uuid', 'uuid', false, true],
  ['c_integer_array', 'integer[]', 'integer[]', true, true],
  ['c_enum', 'shape_mood', 'shape_mood', false, false],
  ['c_domain', 'shape_label', 'shape_label', false, false],
  // The enum and the domain fail both halves of builtin_base. These two fail
  // one each: a built-in type that is not a base type, and a base type that is
  // not built in.
  ['c_range', 'int4range', 'int4range', false, false],
  ['c_citext', 'citext', 'citext', false, false],
] as const;

interface ShapeRow {
  attname: string;
  cast_type: string;
  is_array: boolean;
  builtin_base: boolean;
}

let pg: PGlite;
let shape: ShapeRow[];

async function readShape(table: string): Promise<ShapeRow[]> {
  const { rows } = await pg.query<ShapeRow>(TABLE_SHAPE_SQL, [table]);
  return rows;
}

const shapeOf = (column: string) => shape.find((r) => r.attname === column);

beforeAll(async () => {
  pg = new PGlite({ extensions: { citext } });
  const declared = COLUMNS.map(([name, type]) => `${name} ${type}`).join(', ');
  await pg.exec(`
    CREATE EXTENSION citext;
    CREATE TYPE shape_mood AS ENUM ('calm', 'wild');
    CREATE DOMAIN shape_label AS text;
    CREATE TABLE ${TABLE} (c_dropped integer, ${declared});
    ALTER TABLE ${TABLE} DROP COLUMN c_dropped;
  `);
  shape = await readShape(TABLE);
});

afterAll(async () => {
  await pg.close();
});

describe('_TABLE_SHAPE_SQL', () => {
  it.each(COLUMNS)(
    'reads %s, declared %s, as cast type %s',
    (column, _declared, castType, isArray, builtinBase) => {
      expect(shapeOf(column)).toEqual({
        attname: column,
        cast_type: castType,
        is_array: isArray,
        builtin_base: builtinBase,
      });
    },
  );

  it('lists the live columns only: no dropped column and no system column', () => {
    const names = shape.map((r) => r.attname);

    expect(names).not.toContain('ctid');
    expect(names).not.toContain('xmin');
    // A dropped column is renamed by Postgres, so compare the whole list.
    expect([...names].sort()).toEqual(COLUMNS.map(([name]) => name).sort());
  });

  it('gives no rows for a table that does not exist', async () => {
    expect(await readShape('no_such_table')).toEqual([]);
  });
});

// Why the query passes -1 to format_type: what a value goes through on insert.
describe('the cast type of a char(5) column', () => {
  /** Inserts 'abcde' as the unnest statement does; what the column then holds. */
  async function storedThrough(castType: string): Promise<string[]> {
    await pg.exec(`TRUNCATE ${TABLE}`);
    await pg.query(
      `INSERT INTO ${TABLE} (c_char)
       SELECT u.c FROM unnest($1::${castType}[]) AS u(c)`,
      [['abcde']],
    );
    const { rows } = await pg.query<{ stored: string }>(
      `SELECT c_char::text AS stored FROM ${TABLE}`,
    );
    return rows.map((r) => r.stored);
  }

  it('keeps all five characters through the cast type the query answers', async () => {
    expect(await storedThrough(shapeOf('c_char')!.cast_type)).toEqual([
      'abcde',
    ]);
  });

  it('keeps one through character, which is why the query must not print it', async () => {
    expect(await storedThrough('character')).toEqual(['a']);
  });
});
