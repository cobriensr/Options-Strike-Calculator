import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * The files a module reaches through its relative imports, read from the text
 * of each file. Its users are the two guards that follow imports (the one in
 * gate-plan.test.mjs that checks every script the gate runs is `global`, and
 * the spawned-script guard, spawn-closure-guard.test.mjs) and spawn-reach.mjs,
 * which follows the scripts each spawn test runs to say which tests a change
 * reaches. That last one drives test selection: an import a walk misses is a
 * test a gate can leave out. Builtin-only, no TypeScript parser: a walk runs
 * for every spawn test, and a text read is far cheaper than a parse of each
 * file.
 *
 * A walk follows the static imports of the entry files it is given, and
 * nothing else. The `global` guard starts from the gate's top-level scripts.
 * The spawned-script guard starts from each spawn test (`SPAWN_TEST_FILES` in
 * vite.config.ts, `SCRIPTS_SPAWN_TEST_FILES` in vitest.scripts.config.ts) and
 * from each script such a test runs. So it reads the `src/` and `api/` files
 * those entries reach, not the whole of either tree. spawn-reach.mjs starts
 * from a spawn test, for its fixture modules, and from each script it runs.
 *
 * It is not value-imports.mjs, which the two api/ and src/ tests use: that one
 * parses with TypeScript and resolves to `.ts` and `.tsx` files only, so it
 * can't follow a script's `.mjs` imports.
 */

/**
 * A relative import in source: `from './x'`, `import './x'`, `import('./x')`,
 * `require('./x')`.
 */
const RELATIVE_IMPORT =
  /\b(?:from|import|require)[\s(]+['"](\.{1,2}\/[^'"]+)['"]/g;

/**
 * An import the transform drops: `import type ... from './x'`, and the
 * `export type ... from` form. The span between the keywords can run over
 * lines.
 */
const TYPE_ONLY_IMPORT =
  /\b(?:import|export)\s+type\b[^;'"]*?\bfrom\s+['"][^'"]*['"]/g;

/** A file the walk reads for imports of its own. */
const SOURCE_FILE = /\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx)$/;

/** What a compiled extension can stand for in source, when the compiled file is not there. */
const SOURCE_OF = {
  '.js': ['.ts', '.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
  '.jsx': ['.tsx'],
};

/** The suffixes an import with no extension may take, in the order tried. */
const IMPORT_SUFFIXES = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
];

/** `source` without its comment lines: a line that starts `*`, `//` or `/*`. */
export function withoutCommentLines(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
    .join('\n');
}

/** Whether a repo-relative path is a file under `root`. */
function isFileIn(root, file) {
  try {
    return statSync(path.join(root, file)).isFile();
  } catch {
    return false;
  }
}

/**
 * The file a relative import of `importer` names, as Vite finds it: the path
 * as written; the source file a compiled extension stands for (`.js` is
 * `.ts` or `.tsx`) when the compiled file isn't there; the path with each
 * suffix added; a folder's index file. Undefined when none is a file.
 *
 * @param {string} root
 * @param {string} importer Repo-relative.
 * @param {string} specifier Starts with `./` or `../`.
 * @returns {string | undefined}
 */
function resolveImport(root, importer, specifier) {
  const base = path.posix.join(path.posix.dirname(importer), specifier);
  const extension = path.posix.extname(base);
  const stem = base.slice(0, base.length - extension.length);
  return [
    base,
    ...(SOURCE_OF[extension] ?? []).map((suffix) => `${stem}${suffix}`),
    ...IMPORT_SUFFIXES.map((suffix) => `${base}${suffix}`),
    ...IMPORT_SUFFIXES.map((suffix) => `${base}/index${suffix}`),
  ].find((candidate) => isFileIn(root, candidate));
}

/**
 * The files reached from `entries` (repo-relative, forward slashes) by
 * relative imports, followed through every source file they import. Lines that
 * are only a comment are skipped, and an import is read wherever it ends, so a
 * multi-line `import {\n a,\n} from './x.mjs'` counts. An import is resolved
 * the way Vite does (`resolveImport`), and one that is type-only (`import
 * type`) is not an edge. A data file (`.json`) is reached and not read.
 *
 * An edge's `target` is the file the import resolved to. An import that
 * resolves to no file is an edge to the path as written and is also in
 * `missing`.
 *
 * @param {string} root
 * @param {string[]} entries
 * @returns {{ reached: string[], edges: Array<{ importer: string, target: string }>, missing: string[] }}
 */
export function walkImports(root, entries) {
  const seen = new Set();
  const edges = [];
  const missing = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!SOURCE_FILE.test(file)) continue;
    const code = withoutCommentLines(
      readFileSync(path.join(root, file), 'utf8'),
    ).replaceAll(TYPE_ONLY_IMPORT, '');
    for (const [, specifier] of code.matchAll(RELATIVE_IMPORT)) {
      const resolved = resolveImport(root, file, specifier);
      const target =
        resolved ?? path.posix.join(path.posix.dirname(file), specifier);
      edges.push({ importer: file, target });
      if (resolved === undefined) missing.push(target);
      else queue.push(target);
    }
  }
  return { reached: [...seen].sort(), edges, missing };
}

/**
 * The chain of imports from `entry` to `file`, by the first import of each
 * file that `edges` (in the order `walkImports` found them) lists: the entry,
 * each file between, then `file`. Just `[file]` when no edge leads to it.
 *
 * @param {Array<{ importer: string, target: string }>} edges
 * @param {string} entry
 * @param {string} file
 * @returns {string[]}
 */
export function importChain(edges, entry, file) {
  const via = new Map();
  for (const { importer, target } of edges) {
    if (!via.has(target)) via.set(target, importer);
  }
  const chain = [file];
  while (chain[0] !== entry && chain.length <= edges.length) {
    const importer = via.get(chain[0]);
    if (importer === undefined) break;
    chain.unshift(importer);
  }
  return chain;
}
