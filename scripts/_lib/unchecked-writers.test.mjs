// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Guard: a script that writes production must be type-checked or waived.
 *
 * `tsconfig.scripts.json` lists the TypeScript scripts it type-checks. Before
 * this guard, a backfill that wrote to Neon sat outside that list unless
 * someone remembered to add it, and a type error in it (a column the row type
 * lacks, a renamed helper) surfaced only when the script ran against the
 * production database. This scans every non-test `scripts/**` .ts, .mts and
 * .mjs file for the signs of a production writer (a *candidate*) and fails
 * when a candidate is neither
 *
 *   - a .ts or .mts file in the `tsconfig.scripts.json` program (a root in its
 *     `include` list, or a file a root imports), nor
 *   - waived, with a reason, in `unchecked-writers-waivers.json`.
 *
 * No tsconfig checks .mjs, so an .mjs candidate can only be waived. Port it to
 * TypeScript and the waiver goes.
 *
 * What makes a candidate (any one):
 *   - a write keyword in uppercase SQL (see WRITE_SIGNALS), or `bulkUpsert` /
 *     `bulk_insert`. Case-sensitive on purpose: lowercase "truncate" appears
 *     in prose and helper names. Dynamic SQL and lowercase SQL are missed, and
 *     a keyword in a comment is flagged: a false flag costs one waiver line.
 *   - a value import of an S3 `PutObjectCommand` / `DeleteObjectCommand`, or
 *     of an `@vercel/blob` `put` / `del`. Importing `@neondatabase/serverless`
 *     alone is not a signal: read-only probes do that.
 *   - a value import from `api/` or `src/`, which is production code.
 *   - a value import of another candidate, transitively. This is what catches
 *     the thin CLI wrappers (`backfill-nope.mjs`) whose writes live in a
 *     `scripts/_lib` helper.
 * A type-only import is erased at compile time, so it makes nothing a
 * candidate.
 *
 * The scan and `ts.createProgram` run once, in `beforeAll` (T1 of the spec):
 * about 1 s idle, but a loaded gate has stretched work like this from 0.6 s to
 * 19 s, past the 15 s `testTimeout` of vitest.scripts.config.ts. The test
 * bodies only assert. Everything the checks read goes in as plain data (a file
 * map, a set of program files, the waiver list), so the fixture tests below
 * run the real functions on made-up trees and never write under `scripts/`.
 *
 * Spec: docs/superpowers/specs/2026-11-28-agent-error-guards-design.md, P4.
 */

// vitest runs from the repo root (same convention as eslint-api-guard.test.mjs).
const ROOT = process.cwd();
const SCRIPTS_DIR = 'scripts';
const TSCONFIG = 'tsconfig.scripts.json';
const WAIVERS_FILE = 'scripts/_lib/unchecked-writers-waivers.json';
const MIN_REASON_LENGTH = 10;

/** Uppercase SQL and helper names that write. Case-sensitive on purpose. */
const WRITE_SIGNALS = [
  ['INSERT INTO', /\bINSERT\s+INTO\b/],
  // The table is one token (a name, a quoted name or `${table}`), then an
  // optional alias.
  ['UPDATE … SET', /\bUPDATE\s+(?:ONLY\s+)?\S+(?:\s+(?:AS\s+)?\w+)?\s+SET\b/],
  ['DELETE FROM', /\bDELETE\s+FROM\b/],
  ['TRUNCATE', /\bTRUNCATE\b/],
  ['ALTER TABLE', /\bALTER\s+TABLE\b/],
  ['DROP TABLE', /\bDROP\s+TABLE\b/],
  ['bulkUpsert', /\bbulkUpsert\b/],
  ['bulk_insert', /\bbulk_insert\b/],
];

/** Module -> the exports that write. A namespace import counts as all of them. */
const WRITE_IMPORTS = {
  '@aws-sdk/client-s3': ['PutObjectCommand', 'DeleteObjectCommand'],
  '@vercel/blob': ['put', 'del'],
};

const SCANNED_EXTENSIONS = ['.ts', '.mts', '.mjs'];
const TYPESCRIPT_EXTENSIONS = ['.ts', '.mts'];

/** Posix path of an absolute one, relative to `base` (the repo root). */
function toRepoPath(absolute, base = ROOT) {
  return path.relative(base, absolute).split(path.sep).join('/');
}

/** A test file: `*.test.*`, `test_*`, or anything under `__tests__/`. */
function isTestFile(repoPath) {
  const base = path.posix.basename(repoPath);
  return (
    /\.test\.[^.]+$/.test(base) ||
    base.startsWith('test_') ||
    repoPath.split('/').includes('__tests__')
  );
}

/** Repo-relative path -> source of every non-test .ts/.mts/.mjs under scripts/. */
function readScriptSources(dir = path.join(ROOT, SCRIPTS_DIR)) {
  const files = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      for (const [file, source] of readScriptSources(absolute)) {
        files.set(file, source);
      }
      continue;
    }
    const repoPath = toRepoPath(absolute);
    if (
      SCANNED_EXTENSIONS.includes(path.extname(entry.name)) &&
      !isTestFile(repoPath)
    ) {
      files.set(repoPath, readFileSync(absolute, 'utf8'));
    }
  }
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Names a write-listed module's import brings in at runtime, or null for "all
 * of them". An inline `type` specifier brings in nothing at runtime.
 */
function importedNames(clause) {
  const bindings = clause?.namedBindings;
  if (clause?.name || bindings == null || ts.isNamespaceImport(bindings)) {
    return null;
  }
  return bindings.elements
    .filter((el) => !el.isTypeOnly)
    .map((el) => (el.propertyName ?? el.name).text);
}

/** True when the import brings in nothing at runtime. */
function isTypeOnlyImport(clause) {
  if (clause == null) return false;
  if (clause.isTypeOnly) return true;
  const bindings = clause.namedBindings;
  return (
    !clause.name &&
    bindings != null &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((el) => el.isTypeOnly)
  );
}

/**
 * The value imports of one file: every specifier of a static import, a
 * re-export or a dynamic `import('…')` with a literal argument, wherever it
 * sits. `writes` names the write-listed modules among them whose write export
 * (or a namespace/default/dynamic binding that could be one) is imported.
 */
function valueImports(file, source) {
  const kind = file.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const specifiers = [];
  const writes = [];
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      if (!isTypeOnlyImport(node.importClause)) {
        specifiers.push(spec);
        const exported = WRITE_IMPORTS[spec];
        if (exported) {
          const names = importedNames(node.importClause);
          if (names == null || names.some((n) => exported.includes(n))) {
            writes.push(spec);
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const spec = node.arguments[0].text;
      specifiers.push(spec);
      if (WRITE_IMPORTS[spec]) writes.push(spec);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { specifiers, writes };
}

/**
 * Where a relative specifier lands: a scanned script (`file`), `api/` or
 * `src/` (`production`), or nowhere we scan (both null: a package, a JSON
 * file, a test file).
 */
function resolveSpecifier(from, spec, files) {
  if (!spec.startsWith('.')) return { file: null, production: false };
  const target = path.posix.join(path.posix.dirname(from), spec);
  if (/^(api|src)(\/|$)/.test(target)) return { file: null, production: true };
  const swapped = /^(.*)\.(m?)js$/.exec(target);
  const tries = [
    target,
    ...(swapped ? [`${swapped[1]}.${swapped[2]}ts`, `${swapped[1]}.tsx`] : []),
    ...SCANNED_EXTENSIONS.map((ext) => target + ext),
    ...SCANNED_EXTENSIONS.map((ext) => `${target}/index${ext}`),
  ];
  return { file: tries.find((t) => files.has(t)) ?? null, production: false };
}

/**
 * The candidates among `files` (repo-relative path -> source): a Map from
 * path to `{ reasons, transitive }`. `transitive` is true when only the
 * import-of-a-candidate rule found it.
 */
function findCandidates(files) {
  const direct = new Map();
  const imports = new Map();
  for (const [file, source] of files) {
    const reasons = [];
    for (const [label, pattern] of WRITE_SIGNALS) {
      if (pattern.test(source)) reasons.push(`write keyword ${label}`);
    }
    const { specifiers, writes } = valueImports(file, source);
    for (const mod of writes) reasons.push(`imports ${mod}'s write API`);
    const edges = new Set();
    for (const spec of specifiers) {
      const hit = resolveSpecifier(file, spec, files);
      if (hit.production) reasons.push(`imports production code (${spec})`);
      else if (hit.file && hit.file !== file) edges.add(hit.file);
    }
    imports.set(file, edges);
    if (reasons.length > 0) direct.set(file, reasons);
  }

  const candidates = new Map(
    [...direct].map(([file, reasons]) => [
      file,
      { reasons, transitive: false },
    ]),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const [file, edges] of imports) {
      if (candidates.has(file)) continue;
      const via = [...edges].filter((e) => candidates.has(e));
      if (via.length === 0) continue;
      candidates.set(file, {
        reasons: via.map((e) => `imports candidate ${e}`),
        transitive: true,
      });
      grew = true;
    }
  }
  return new Map([...candidates].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Every way the candidates and the waivers break the rule, as
 * `{ rule, message }`. Rules: `unchecked-ts` (a), `unwaived-mjs` (b),
 * `stale-waiver` (c), `malformed-waiver` (d and the entry's shape).
 *
 * @param {Map<string, unknown>} candidates from findCandidates
 * @param {Set<string>} files every scanned file
 * @param {Set<string>} inProgram repo paths of the tsconfig.scripts.json program
 * @param {unknown} waivers the parsed waivers file
 */
function findViolations({ candidates, files, inProgram, waivers }) {
  const out = [];
  const entries = Array.isArray(waivers?.waivers) ? waivers.waivers : null;
  if (entries == null) {
    return [
      {
        rule: 'malformed-waiver',
        message: `${WAIVERS_FILE} must be { "waivers": [{ "file", "reason" }, ...] }`,
      },
    ];
  }
  const waived = new Set();
  for (const entry of entries) {
    const file = typeof entry?.file === 'string' ? entry.file : null;
    const reason = typeof entry?.reason === 'string' ? entry.reason.trim() : '';
    if (file == null) {
      out.push({
        rule: 'malformed-waiver',
        message: `${WAIVERS_FILE}: an entry has no "file" string: ${JSON.stringify(entry)}`,
      });
      continue;
    }
    if (reason.length < MIN_REASON_LENGTH) {
      out.push({
        rule: 'malformed-waiver',
        message: `${file}: its waiver reason is shorter than ${MIN_REASON_LENGTH} characters. Say why it stays unchecked.`,
      });
    }
    if (waived.has(file)) {
      out.push({
        rule: 'malformed-waiver',
        message: `${file}: waived twice in ${WAIVERS_FILE}. Keep one entry.`,
      });
    }
    waived.add(file);
    if (!files.has(file)) {
      out.push({
        rule: 'stale-waiver',
        message: `${file}: its waiver is stale. The file is gone, renamed, or not a non-test .ts/.mts/.mjs under scripts/. Delete the waiver.`,
      });
    } else if (!candidates.has(file)) {
      out.push({
        rule: 'stale-waiver',
        message: `${file}: its waiver is stale. The file no longer looks like a production writer. Delete the waiver.`,
      });
    } else if (inProgram.has(file)) {
      out.push({
        rule: 'stale-waiver',
        message: `${file}: its waiver is stale. ${TSCONFIG} now type-checks it. Delete the waiver.`,
      });
    }
  }

  for (const [file, { reasons }] of candidates) {
    if (waived.has(file)) continue;
    const why = reasons.join('; ');
    if (TYPESCRIPT_EXTENSIONS.includes(path.posix.extname(file))) {
      if (!inProgram.has(file)) {
        out.push({
          rule: 'unchecked-ts',
          message: `${file} writes production (${why}) but ${TSCONFIG} does not type-check it. Add it to the "include" list in ${TSCONFIG}, or waive it with a reason in ${WAIVERS_FILE}.`,
        });
      }
    } else {
      out.push({
        rule: 'unwaived-mjs',
        message: `${file} writes production (${why}) and no tsconfig checks .mjs. Waive it with a reason in ${WAIVERS_FILE}, or port it to TypeScript and add it to the "include" list in ${TSCONFIG}.`,
      });
    }
  }
  return out;
}

/**
 * Paths, relative to `root`, of every file in the program of the
 * tsconfig.scripts.json under `root`: its `include` roots and every file they
 * import. Builds the program and does not type-check it.
 */
function programFiles(root = ROOT) {
  const read = ts.readConfigFile(path.join(root, TSCONFIG), ts.sys.readFile);
  if (read.error) throw new Error(`cannot read ${TSCONFIG} under ${root}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
  });
  return new Set(
    program.getSourceFiles().map((sf) => toRepoPath(sf.fileName, root)),
  );
}

describe('unchecked-writers: the scan (fixtures)', () => {
  const scan = (files) => findCandidates(new Map(Object.entries(files)));

  it.each([
    ['INSERT INTO', 'await sql`INSERT INTO t (a) VALUES (1)`;'],
    ['UPDATE … SET', 'await sql`UPDATE fires SET score = 1`;'],
    ['UPDATE … SET with an alias', 'await sql`UPDATE fires f SET score = 1`;'],
    ['UPDATE … SET on a line of its own', 'sql`UPDATE\n  fires\n  SET x = 1`;'],
    [
      'UPDATE … SET on an interpolated table',
      'sql`UPDATE ${table} SET x = 1`;',
    ],
    ['DELETE FROM', 'await sql`DELETE FROM fires WHERE id = 1`;'],
    ['TRUNCATE', 'await sql`TRUNCATE fires`;'],
    ['ALTER TABLE', 'await sql`ALTER TABLE fires ADD COLUMN c int`;'],
    ['DROP TABLE', 'await sql`DROP TABLE fires`;'],
    ['bulkUpsert', 'await bulkUpsert(sql, rows);'],
    ['bulk_insert', 'const bulk_insert = 1;'],
  ])('flags the write signal %s', (_name, source) => {
    expect([...scan({ 'scripts/w.mjs': source }).keys()]).toEqual([
      'scripts/w.mjs',
    ]);
  });

  it.each([
    ['lowercase sql', 'await sql`insert into t values (1)`;'],
    ['lowercase truncate in prose', '// truncate the label to 8 chars'],
    ['a read-only SELECT', 'await sql`SELECT * FROM fires`;'],
    ['UPDATE without SET', '// UPDATE the notes below'],
    [
      'a neon import alone',
      "import { neon } from '@neondatabase/serverless';\nneon('x');",
    ],
    ['a package import', "import { z } from 'zod';"],
    [
      'a type-only import of production code',
      "import type { Row } from '../src/types/row.js';",
    ],
    [
      'an all-type import of production code',
      "import { type Row } from '../src/types/row.js';",
    ],
    [
      'a type-only re-export of production code',
      "export type { Row } from '../api/_lib/db.js';",
    ],
  ])('does not flag %s', (_name, source) => {
    expect(scan({ 'scripts/r.ts': source }).size).toBe(0);
  });

  it.each([
    [
      'PutObjectCommand',
      "import { PutObjectCommand } from '@aws-sdk/client-s3';",
    ],
    [
      'DeleteObjectCommand under an alias',
      "import { DeleteObjectCommand as Del } from '@aws-sdk/client-s3';",
    ],
    ['@vercel/blob put', "import { put } from '@vercel/blob';"],
    ['@vercel/blob del', "import { list, del } from '@vercel/blob';"],
    [
      '@vercel/blob del beside an inline type put',
      "import { type put, del } from '@vercel/blob';",
    ],
    [
      'a @vercel/blob namespace import',
      "import * as blob from '@vercel/blob';",
    ],
    [
      'a dynamic @vercel/blob import',
      "const b = await import('@vercel/blob');",
    ],
  ])('flags an import of %s', (_name, source) => {
    expect(scan({ 'scripts/u.mjs': source }).size).toBe(1);
  });

  it.each([
    [
      'an S3 GetObjectCommand',
      "import { GetObjectCommand } from '@aws-sdk/client-s3';",
    ],
    ['@vercel/blob list', "import { list } from '@vercel/blob';"],
    [
      'a type-only @vercel/blob put',
      "import type { put } from '@vercel/blob';",
    ],
    [
      'an inline type @vercel/blob put alone',
      "import { type put } from '@vercel/blob';",
    ],
    [
      'an inline type @vercel/blob put beside a value list',
      "import { type put, list } from '@vercel/blob';",
    ],
    [
      'an inline type S3 PutObjectCommand beside a value GetObjectCommand',
      "import { type PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';",
    ],
  ])('does not flag %s', (_name, source) => {
    expect(scan({ 'scripts/g.ts': source }).size).toBe(0);
  });

  it.each([
    ['a static import of api/', "import { getDb } from '../api/_lib/db.js';"],
    ['a static import of src/', "import { f } from '../src/utils/f.js';"],
    ['a re-export from src/', "export { f } from '../src/utils/f.js';"],
    [
      'a dynamic import of api/',
      "const m = await import('../api/_lib/db.js');",
    ],
  ])('flags %s', (_name, source) => {
    const found = scan({ 'scripts/p.ts': source });
    expect(found.get('scripts/p.ts')?.reasons[0]).toMatch(
      /^imports production code/,
    );
  });

  it('flags a wrapper through the helper it imports, transitively', () => {
    const found = scan({
      'scripts/backfill-thing.mjs':
        "import { run } from './_lib/thing-backfill.mjs';\nrun();",
      'scripts/_lib/thing-backfill.mjs':
        "import { store } from './store.mjs';\nexport const run = store;",
      'scripts/_lib/store.mjs':
        'export const store = () => sql`INSERT INTO t VALUES (1)`;',
      'scripts/_lib/pure.mjs': 'export const add = (a, b) => a + b;',
      'scripts/other.mjs': "import { add } from './_lib/pure.mjs';",
    });
    expect([...found.keys()]).toEqual([
      'scripts/_lib/store.mjs',
      'scripts/_lib/thing-backfill.mjs',
      'scripts/backfill-thing.mjs',
    ]);
    expect(found.get('scripts/_lib/store.mjs')?.transitive).toBe(false);
    expect(found.get('scripts/_lib/thing-backfill.mjs')).toEqual({
      reasons: ['imports candidate scripts/_lib/store.mjs'],
      transitive: true,
    });
    expect(found.get('scripts/backfill-thing.mjs')?.transitive).toBe(true);
  });

  it('follows a .js specifier to its .ts file and a .mjs one to its .mts', () => {
    const found = scan({
      'scripts/a.ts': "import { w } from './_lib/w.js';",
      'scripts/_lib/w.ts': 'export const w = () => sql`DELETE FROM t`;',
      'scripts/b.mts': "import { v } from './_lib/v.mjs';",
      'scripts/_lib/v.mts': 'export const v = () => sql`DELETE FROM t`;',
      'scripts/c.mjs': "import { u } from './_lib';",
      'scripts/_lib/index.mjs': 'export const u = () => sql`DELETE FROM t`;',
    });
    expect([...found.keys()]).toEqual([
      'scripts/_lib/index.mjs',
      'scripts/_lib/v.mts',
      'scripts/_lib/w.ts',
      'scripts/a.ts',
      'scripts/b.mts',
      'scripts/c.mjs',
    ]);
  });

  it('stops on an import cycle', () => {
    const found = scan({
      'scripts/a.mjs': "import './b.mjs';",
      'scripts/b.mjs': "import './a.mjs';\nsql`DELETE FROM t`;",
    });
    expect([...found.keys()]).toEqual(['scripts/a.mjs', 'scripts/b.mjs']);
  });

  it('treats an import of a test file or a package as an edge to nothing', () => {
    expect(
      scan({
        'scripts/a.mjs': "import './a.test.mjs';\nimport 'dotenv/config';",
      }).size,
    ).toBe(0);
  });
});

describe('unchecked-writers: the guard (fixtures)', () => {
  /** A tree with one candidate of each kind, all handled, for the tests to break. */
  const base = () => {
    const files = new Set([
      'scripts/checked.ts',
      'scripts/waived-ts.ts',
      'scripts/legacy.mjs',
      'scripts/quiet.mjs',
    ]);
    const candidates = new Map(
      ['scripts/checked.ts', 'scripts/waived-ts.ts', 'scripts/legacy.mjs'].map(
        (f) => [
          f,
          { reasons: ['write keyword DELETE FROM'], transitive: false },
        ],
      ),
    );
    return {
      candidates,
      files,
      inProgram: new Set(['scripts/checked.ts']),
      waivers: {
        waivers: [
          { file: 'scripts/waived-ts.ts', reason: 'fails type-check: see E1' },
          {
            file: 'scripts/legacy.mjs',
            reason: 'legacy .mjs; port to TypeScript',
          },
        ],
      },
    };
  };
  const rules = (input) => findViolations(input).map((v) => v.rule);

  it('passes a tree where every candidate is checked or waived', () => {
    expect(findViolations(base())).toEqual([]);
  });

  it('fails a new .ts writer that no tsconfig program holds, and says how to fix it', () => {
    const input = base();
    input.files.add('scripts/new-backfill.ts');
    input.candidates.set('scripts/new-backfill.ts', {
      reasons: ['write keyword INSERT INTO'],
      transitive: false,
    });
    const [violation, ...rest] = findViolations(input);
    expect(rest).toEqual([]);
    expect(violation?.rule).toBe('unchecked-ts');
    expect(violation?.message).toContain('scripts/new-backfill.ts');
    expect(violation?.message).toContain('INSERT INTO');
    expect(violation?.message).toContain('tsconfig.scripts.json');
    expect(violation?.message).toContain('waive it with a reason');
  });

  it('accepts a new .ts writer once the program holds it', () => {
    const input = base();
    input.files.add('scripts/new-backfill.mts');
    input.candidates.set('scripts/new-backfill.mts', {
      reasons: ['write keyword INSERT INTO'],
      transitive: false,
    });
    input.inProgram.add('scripts/new-backfill.mts');
    expect(findViolations(input)).toEqual([]);
  });

  it('fails a new .mjs writer, which no tsconfig can cover', () => {
    const input = base();
    input.files.add('scripts/new-backfill.mjs');
    input.candidates.set('scripts/new-backfill.mjs', {
      reasons: ['imports production code (../api/_lib/db.js)'],
      transitive: false,
    });
    input.inProgram.add('scripts/new-backfill.mjs');
    const [violation, ...rest] = findViolations(input);
    expect(rest).toEqual([]);
    expect(violation?.rule).toBe('unwaived-mjs');
    expect(violation?.message).toContain('scripts/new-backfill.mjs');
    expect(violation?.message).toContain('Waive it with a reason');
  });

  it('fails when the waiver of an .mjs writer is removed', () => {
    const input = base();
    input.waivers.waivers = input.waivers.waivers.filter(
      (w) => w.file !== 'scripts/legacy.mjs',
    );
    expect(rules(input)).toEqual(['unwaived-mjs']);
  });

  it('fails when the waiver of a .ts writer is removed', () => {
    const input = base();
    input.waivers.waivers = input.waivers.waivers.filter(
      (w) => w.file !== 'scripts/waived-ts.ts',
    );
    expect(rules(input)).toEqual(['unchecked-ts']);
  });

  it('fails a waiver whose file is gone', () => {
    const input = base();
    input.waivers.waivers.push({
      file: 'scripts/deleted.mjs',
      reason: 'it was a legacy backfill',
    });
    const violations = findViolations(input);
    expect(violations.map((v) => v.rule)).toEqual(['stale-waiver']);
    expect(violations[0]?.message).toContain('scripts/deleted.mjs');
    expect(violations[0]?.message).toContain('gone');
  });

  it('fails a waiver for a file that is no longer a candidate', () => {
    const input = base();
    input.waivers.waivers.push({
      file: 'scripts/quiet.mjs',
      reason: 'it used to write production',
    });
    const violations = findViolations(input);
    expect(violations.map((v) => v.rule)).toEqual(['stale-waiver']);
    expect(violations[0]?.message).toContain('no longer looks like');
  });

  it('fails a waiver for a .ts file the program now type-checks', () => {
    const input = base();
    input.inProgram.add('scripts/waived-ts.ts');
    const violations = findViolations(input);
    expect(violations.map((v) => v.rule)).toEqual(['stale-waiver']);
    expect(violations[0]?.message).toContain('now type-checks');
  });

  it.each([
    ['empty', ''],
    ['nine characters', '123456789'],
    ['whitespace padding', '   short   '],
    ['not a string', 42],
  ])('fails a waiver reason that is %s', (_name, reason) => {
    const input = base();
    input.waivers.waivers[1].reason = reason;
    expect(rules(input)).toEqual(['malformed-waiver']);
  });

  it('accepts a waiver reason of exactly 10 characters', () => {
    const input = base();
    input.waivers.waivers[1].reason = '1234567890';
    expect(findViolations(input)).toEqual([]);
  });

  it('fails a file waived twice, an entry without a file, and a malformed file', () => {
    const twice = base();
    twice.waivers.waivers.push({ ...twice.waivers.waivers[1] });
    expect(rules(twice)).toEqual(['malformed-waiver']);

    const noFile = base();
    noFile.waivers.waivers.push({ reason: 'a reason long enough' });
    expect(rules(noFile)).toEqual(['malformed-waiver']);

    expect(rules({ ...base(), waivers: [] })).toEqual(['malformed-waiver']);
    expect(rules({ ...base(), waivers: { waivers: 'x' } })).toEqual([
      'malformed-waiver',
    ]);
  });
});

describe('unchecked-writers: the program (a temp tree)', () => {
  let dir;
  let program;

  beforeAll(() => {
    // A tree under the OS temp dir, never under scripts/. noLib and no
    // @types keep its program to the three files, so this stays fast.
    dir = mkdtempSync(path.join(tmpdir(), 'unchecked-writers-'));
    mkdirSync(path.join(dir, 'scripts'));
    writeFileSync(
      path.join(dir, TSCONFIG),
      JSON.stringify({
        compilerOptions: {
          noLib: true,
          types: [],
          noEmit: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
        },
        include: ['scripts/root.ts'],
      }),
    );
    writeFileSync(
      path.join(dir, 'scripts/root.ts'),
      "import { helper } from './helper.js';\nexport const x = helper;\n",
    );
    writeFileSync(
      path.join(dir, 'scripts/helper.ts'),
      'export const helper = 1;\n',
    );
    writeFileSync(
      path.join(dir, 'scripts/loose.ts'),
      'export const loose = 1;\n',
    );
    program = programFiles(dir);
  }, 300_000);

  afterAll(() => {
    // dir is unset when mkdtempSync itself threw; removing nothing keeps that
    // error, not a TypeError from here, as the one the run reports.
    if (dir != null) rmSync(dir, { recursive: true, force: true });
  });

  it('holds an include root and the file it imports, not a file nothing reaches', () => {
    expect(program.has('scripts/root.ts')).toBe(true);
    expect(program.has('scripts/helper.ts')).toBe(true);
    expect(program.has('scripts/loose.ts')).toBe(false);
  });
});

describe('unchecked-writers: the real tree', () => {
  let candidates;
  let violations;
  let waivers;

  beforeAll(() => {
    const sources = readScriptSources();
    candidates = findCandidates(sources);
    waivers = JSON.parse(readFileSync(path.join(ROOT, WAIVERS_FILE), 'utf8'));
    violations = findViolations({
      candidates,
      files: new Set(sources.keys()),
      inProgram: programFiles(),
      waivers,
    });
  }, 300_000);

  const messages = (rule) =>
    violations.filter((v) => v.rule === rule).map((v) => v.message);

  it('finds the writers it should, so an empty scan cannot pass', () => {
    // A direct writer, a thin wrapper reached only through a helper, and an
    // .mjs one. If the scan stops matching, these fail before the guard
    // below can pass on an empty candidate list.
    expect(candidates.get('scripts/_lib/anchor-backfill.ts')).toBeDefined();
    expect(candidates.get('scripts/backfill-anchor-legs.ts')).toBeDefined();
    expect(candidates.get('scripts/backfill-nope.mjs')?.transitive).toBe(true);
    expect(candidates.size).toBeGreaterThan(100);
  });

  it('type-checks or waives every .ts/.mts production writer', () => {
    expect(messages('unchecked-ts')).toEqual([]);
  });

  it('waives every .mjs production writer', () => {
    expect(messages('unwaived-mjs')).toEqual([]);
  });

  it('keeps no stale waiver', () => {
    expect(messages('stale-waiver')).toEqual([]);
  });

  it('gives every waiver a reason and lists no file twice', () => {
    expect(messages('malformed-waiver')).toEqual([]);
  });
});
