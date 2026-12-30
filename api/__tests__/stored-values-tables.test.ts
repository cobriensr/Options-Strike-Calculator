// @vitest-environment node

/**
 * The nightly stored-values check reads its list of tables from
 * `nightly/src/stored_values_tables.py`: every table in the database, either
 * checked (`TABLES`) or skipped with a reason (`SKIPPED`). Nothing imports that
 * file from TypeScript, so this test reads it as text, beside the two files that
 * create tables, and fails when they disagree. The gate runs it for an edit to
 * any of the three (RULES in scripts/_lib/gate-plan.mjs).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const LIST = 'nightly/src/stored_values_tables.py';

/**
 * The three statements that change which tables exist, in either case. It reads
 * text whose runs of white space are one space each.
 */
const TABLE_STATEMENT =
  /\bCREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?(\w+)|\bDROP TABLE (?:IF EXISTS )?(\w+)|\bALTER TABLE (?:IF EXISTS )?(\w+) RENAME TO (\w+)/gi;

/** A line that is only a comment, TypeScript or SQL. */
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|--).*$/gm;

/**
 * The tables the database has after `initDb` and every migration: the
 * statements applied in file order, the base tables first. Views don't count.
 */
function tablesIn(migrations: string, db: string): Set<string> {
  const tables = new Set<string>();
  const sql = `${db}\n${migrations}`
    .replace(COMMENT_LINE, '')
    .replace(/\s+/g, ' ');
  for (const match of sql.matchAll(TABLE_STATEMENT)) {
    const [, created, dropped, renamed, newName] = match;
    if (created != null) tables.add(created);
    if (dropped != null) tables.delete(dropped);
    if (renamed != null && newName != null && tables.delete(renamed)) {
      tables.add(newName);
    }
  }
  return tables;
}

/**
 * The names in `TABLES` and in `SKIPPED`, read from the Python source. An entry
 * is a `Table(` that starts its line, so a mention in a docstring or a comment
 * isn't one.
 */
function listedIn(python: string): Set<string> {
  const code = python.replace(/^\s*#.*$/gm, '');
  const checked = [...code.matchAll(/^\s*Table\(\s*"(\w+)"/gm)];
  const skippedDict = /^SKIPPED\b[^{]*\{([^}]*)\}/m.exec(code)?.[1] ?? '';
  const skipped = [...skippedDict.matchAll(/^\s*"(\w+)"\s*:/gm)];
  return new Set([...checked, ...skipped].map((match) => match[1]!));
}

/** One line per table that only one side names. */
function mismatches(tables: Set<string>, listed: Set<string>): string[] {
  return [
    ...[...tables]
      .filter((name) => !listed.has(name))
      .map((name) => `Add "${name}" to TABLES or SKIPPED in ${LIST}`),
    ...[...listed]
      .filter((name) => !tables.has(name))
      .map((name) => `"${name}" is listed but no migration creates it`),
  ];
}

const read = (file: string): string =>
  readFileSync(resolve(__dirname, '../..', file), 'utf8');

describe('the stored-values table list', () => {
  it('names every table the database has, and no other', () => {
    const tables = tablesIn(
      read('api/_lib/db-migrations.ts'),
      read('api/_lib/db.ts'),
    );

    expect(mismatches(tables, listedIn(read(LIST)))).toEqual([]);
  });
});

describe('tablesIn', () => {
  it.each([
    [
      'counts a base table from db.ts and a table from a migration',
      'sql`CREATE TABLE made_up (id INT)`',
      'CREATE TABLE IF NOT EXISTS base_table (id INT)',
      ['base_table', 'made_up'],
    ],
    [
      'leaves out a table that is created and then dropped',
      `sql\`CREATE TABLE IF NOT EXISTS made_up (id INT)\`,
       sql\`DROP TABLE IF EXISTS made_up CASCADE\``,
      '',
      [],
    ],
    [
      'keeps a table that is dropped and created again',
      `sql\`CREATE TABLE made_up (id INT)\`,
       sql\`DROP TABLE made_up\`,
       sql\`CREATE TABLE made_up (id INT, note TEXT)\``,
      '',
      ['made_up'],
    ],
    [
      'gives a renamed table its new name',
      `sql\`CREATE TABLE old_name (id INT)\`,
       sql\`ALTER TABLE old_name
              RENAME TO new_name\``,
      '',
      ['new_name'],
    ],
    [
      'reads a statement written in lower case',
      'sql`create table made_up (id INT)`',
      '',
      ['made_up'],
    ],
    [
      'counts an unlogged table',
      'sql`CREATE UNLOGGED TABLE made_up (id INT)`',
      '',
      ['made_up'],
    ],
    [
      'renames through ALTER TABLE IF EXISTS',
      `sql\`CREATE TABLE old_name (id INT)\`,
       sql\`ALTER TABLE IF EXISTS old_name RENAME TO new_name\``,
      '',
      ['new_name'],
    ],
    [
      'does not count the rename of a name it never saw created',
      `sql\`CREATE TABLE made_up (id INT)\`,
       sql\`ALTER TABLE old_view RENAME TO new_view\``,
      '',
      ['made_up'],
    ],
    [
      'does not count a view, nor a renamed column',
      `sql\`CREATE TABLE made_up (id INT)\`,
       sql\`CREATE OR REPLACE VIEW made_up_view AS SELECT * FROM made_up\`,
       sql\`ALTER TABLE made_up RENAME COLUMN id TO key\``,
      '',
      ['made_up'],
    ],
    [
      'does not read a comment as a statement',
      `// CREATE TABLE from_a_line_comment would be wrong
       /* CREATE TABLE from_a_block_comment
        * DROP TABLE made_up
        */
       sql\`
         -- CREATE TABLE from_a_sql_comment
         CREATE TABLE made_up (id INT)\``,
      '',
      ['made_up'],
    ],
  ])('%s', (_case, migrations, db, expected) => {
    expect([...tablesIn(migrations, db)].sort()).toEqual(expected);
  });
});

describe('listedIn', () => {
  it('reads the checked entries and the skipped ones, but no mention', () => {
    const python = [
      '"""Each entry is written Table("in_the_docstring", ...)."""',
      'from dataclasses import dataclass',
      'class Table:',
      '    name: str',
      '_ENTRIES = (',
      '    Table("on_one_line", "feed"),',
      '    Table(',
      '        "on_its_own_line",',
      '        "daily",',
      '        ignore={"column": "a reason"},',
      '    ),',
      '    # Table("commented_out", "feed"),',
      ')',
      'TABLES: dict[str, Table] = {table.name: table for table in _ENTRIES}',
      'SKIPPED: dict[str, str] = {',
      '    "skipped_one": "user action: a reason with a colon",',
      '    # "commented_skip": "a brace } in a comment must not end the dict",',
      '    "skipped_two": "another",',
      '}',
    ].join('\n');

    expect([...listedIn(python)].sort()).toEqual([
      'on_its_own_line',
      'on_one_line',
      'skipped_one',
      'skipped_two',
    ]);
  });
});

describe('mismatches', () => {
  it('asks for a new table by name', () => {
    const tables = tablesIn('sql`CREATE TABLE brand_new (id INT)`', '');

    expect(mismatches(tables, new Set())).toEqual([
      `Add "brand_new" to TABLES or SKIPPED in ${LIST}`,
    ]);
  });

  it('names a listed table that no migration creates', () => {
    expect(mismatches(new Set(), new Set(['gone_table']))).toEqual([
      '"gone_table" is listed but no migration creates it',
    ]);
  });
});
