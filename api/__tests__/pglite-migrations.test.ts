// @vitest-environment node

/**
 * resetPublicSchema (api/__tests__/pglite-migrations.ts) lets a migration
 * test keep one PGlite for its whole file and start every test from the
 * schema a fresh instance has. This pins that claim against a fresh
 * instance's own catalog: the schemas with their owner, ACL and comment, the roles,
 * extensions and non-default settings, and every object a replay can leave in
 * public (tables, sequences, views, functions, types, triggers).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration, resetPublicSchema } from './pglite-migrations.js';

async function catalog(pg: PGlite) {
  const rows = async (text: string) => (await pg.query(text)).rows;
  return {
    schemas: await rows(
      `SELECT nspname, pg_get_userbyid(nspowner) AS owner, nspacl::text AS acl,
              obj_description(oid, 'pg_namespace') AS comment
         FROM pg_namespace ORDER BY nspname`,
    ),
    roles: await rows(
      'SELECT rolname, rolsuper, rolcanlogin FROM pg_roles ORDER BY rolname',
    ),
    extensions: await rows('SELECT extname FROM pg_extension ORDER BY extname'),
    settings: await rows(
      `SELECT name, setting FROM pg_settings
        WHERE source NOT IN ('default', 'override') ORDER BY name`,
    ),
    defaultAcl: await rows('SELECT defaclobjtype FROM pg_default_acl'),
    relations: await rows(
      `SELECT n.nspname, c.relname, c.relkind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        ORDER BY n.nspname, c.relname`,
    ),
    functions: await rows(
      `SELECT n.nspname, p.proname FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        ORDER BY n.nspname, p.proname`,
    ),
    types: await rows(
      `SELECT n.nspname, t.typname FROM pg_type t
         JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        ORDER BY n.nspname, t.typname`,
    ),
    triggers: await rows(
      'SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname',
    ),
  };
}

describe('resetPublicSchema', () => {
  let pg: PGlite;
  let fresh: Awaited<ReturnType<typeof catalog>>;

  beforeAll(async () => {
    pg = new PGlite();
    fresh = await catalog(pg);
  });

  afterAll(async () => {
    await pg.close();
  });

  beforeEach(async () => {
    await resetPublicSchema(pg);
  });

  it('puts back the catalog a fresh PGlite has, whatever a replay left in public', async () => {
    // Tables, serial sequences, indexes, a view, a function, a trigger and a
    // storage option: everything a migration replay might leave behind.
    await applyMigration(pg, 12);
    await applyMigration(pg, 13);
    await applyMigration(pg, 42);
    await pg.exec(`
      CREATE VIEW es_bars_v AS SELECT ts FROM es_bars;
      CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql
        AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER es_bars_touch BEFORE INSERT ON es_bars
        FOR EACH ROW EXECUTE FUNCTION touch();
      ALTER TABLE futures_bars SET (autovacuum_vacuum_scale_factor = 0.5);
    `);
    expect((await catalog(pg)).relations).not.toEqual(fresh.relations);

    await resetPublicSchema(pg);

    expect(await catalog(pg)).toEqual(fresh);
  });

  it('starts a recreated BIGSERIAL at 1 again and lets the same migration replay', async () => {
    const insert = `INSERT INTO es_bars (ts, open, high, low, close)
                    VALUES (now(), 1, 1, 1, 1) RETURNING id`;
    await applyMigration(pg, 12);
    await pg.query(insert);
    const second = await pg.query<{ id: number }>(insert);
    expect(second.rows).toEqual([{ id: 2 }]);

    await resetPublicSchema(pg);
    await applyMigration(pg, 12);

    const first = await pg.query<{ id: number }>(insert);
    expect(first.rows).toEqual([{ id: 1 }]);
  });
});
