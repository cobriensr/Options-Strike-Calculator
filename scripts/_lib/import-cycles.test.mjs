// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { relativeValueImports, resolveRelative } from './value-imports.mjs';

/**
 * Fails on a new import cycle among the files of api/ and src/.
 *
 * It builds the runtime import graph (static value imports, `export … from`
 * re-exports and literal `import()` calls; `import type` is erased at compile
 * time and doesn't count) of the non-test files, finds its strongly connected
 * components, and fails on each one that holds more than one file, or one file
 * that imports itself, unless BASELINE lists it. In a cycle the load order
 * decides which module sees a half-built sibling.
 *
 * Why a test and not the ESLint rule `import-x/no-cycle`: that rule adds 31 to
 * 39 s to a 164 s lint, and the gate's `eslint . --cache --cache-strategy
 * content` caches each file on its own content. A cross-file rule under that
 * cache can stay red after a fix in another file, or miss a new cycle until CI's
 * cold cache finds it. This test is never cached, adds no gate stage and needs
 * no new dependency. Spec: docs/superpowers/specs/2026-11-28-agent-error-guards-design.md
 * (P5c).
 *
 * It also fails on a relative specifier that resolves to no file (a JSON or CSS
 * asset is exempt), because an edge it can't follow is a cycle it can't see.
 */

// vitest runs from the repo root (same convention as eslint-api-guard.test.mjs).
const ROOT = process.cwd();

const SOURCE_DIRS = ['api', 'src'];

/** A specifier that names an asset, not a module: no .ts file stands behind it. */
const ASSET_SPEC = /\.(json|css)$/;

/**
 * Cycles that stay for now. A component matches an entry only when its member
 * set is exactly the entry's `members`, so a cycle that grows or shrinks is a
 * new finding. An entry that matches no component fails too, so a fixed cycle
 * can't leave a stale entry behind.
 */
const BASELINE = [
  {
    members: [
      'api/_lib/db-analyses.ts',
      'api/_lib/db-flow.ts',
      'api/_lib/db-positions.ts',
      'api/_lib/db-snapshots.ts',
      'api/_lib/db.ts',
    ],
    reason:
      'db.ts re-exports the four db-*.ts query modules with `export * from`, and each of them imports getDb and withDbRetry back from db.ts. Left as it is, by default: open question 1 in docs/superpowers/specs/2026-11-28-agent-error-guards-design.md. The fix is a leaf module for getDb and withDbRetry that db.ts re-exports, plus re-pointing the db.js mocks of the tests that load a real sibling under that mock; that is its own task.',
  },
];

/** Non-test .ts and .tsx files under `dir`, skipping __tests__ folders. */
function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') out.push(...sourceFiles(p));
    } else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.(test|spec|d)\.tsx?$/.test(entry.name)
    ) {
      out.push(p);
    }
  }
  return out;
}

/**
 * The runtime import graph of `root`/api and `root`/src. `edges` maps each
 * root-relative file to the root-relative files it imports; a file reached
 * through an import joins the graph even when it is not a source file itself.
 * `unresolved` lists the relative specifiers that resolve to no file.
 */
function importGraph(root) {
  const rel = (file) => path.relative(root, file).split(path.sep).join('/');
  const queue = SOURCE_DIRS.flatMap((dir) => sourceFiles(path.join(root, dir)));
  const seen = new Set(queue);
  const edges = new Map();
  const unresolved = [];
  while (queue.length > 0) {
    const file = queue.shift();
    const targets = new Set();
    for (const spec of relativeValueImports(file)) {
      const target = resolveRelative(file, spec);
      if (target == null) {
        if (!ASSET_SPEC.test(spec)) {
          unresolved.push(
            `${rel(file)} imports '${spec}', which resolves to no file`,
          );
        }
        continue;
      }
      targets.add(rel(target));
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
    edges.set(rel(file), targets);
  }
  return { edges, unresolved };
}

/**
 * Tarjan's strongly connected components, keeping the ones that are cycles: more
 * than one file, or one file with an edge to itself. Each is a sorted list of
 * files, and the lists are sorted too, so the output is stable.
 */
function cyclicComponents(edges) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];
  const visit = (v) => {
    index.set(v, index.size);
    low.set(v, index.get(v));
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v)) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) !== index.get(v)) return;
    const members = [];
    let w;
    do {
      w = stack.pop();
      onStack.delete(w);
      members.push(w);
    } while (w !== v);
    if (members.length > 1 || edges.get(v).has(v)) cycles.push(members.sort());
  };
  for (const v of edges.keys()) {
    if (!index.has(v)) visit(v);
  }
  return cycles.sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * The shortest import path that leaves the component's first file and comes
 * back to it, staying inside the component: `[a, b, a]`, or `[a, a]` for a
 * file that imports itself.
 */
function cyclePath(edges, members) {
  const inside = new Set(members);
  const start = members[0];
  const previous = new Map([[start, null]]);
  const queue = [start];
  while (queue.length > 0) {
    const v = queue.shift();
    for (const w of [...edges.get(v)].sort()) {
      if (!inside.has(w)) continue;
      if (w === start) {
        const walk = [];
        for (let x = v; x != null; x = previous.get(x)) walk.unshift(x);
        return [...walk, start];
      }
      if (!previous.has(w)) {
        previous.set(w, v);
        queue.push(w);
      }
    }
  }
  return [start];
}

/**
 * What is wrong with the graph: the unresolved specifiers, each cycle that no
 * baseline entry matches (members and one path), and each baseline entry that
 * matches no cycle. An empty list is a pass.
 */
function importProblems({ edges, unresolved }, baseline) {
  const problems = [...unresolved];
  const matched = new Set();
  for (const members of cyclicComponents(edges)) {
    const entry = baseline.find(
      (b) => [...b.members].sort().join('\n') === members.join('\n'),
    );
    if (entry != null) {
      matched.add(entry);
      continue;
    }
    const noun = members.length === 1 ? 'file' : 'files';
    problems.push(
      `import cycle among ${members.length} ${noun}: ${members.join(', ')}\n` +
        `  one path: ${cyclePath(edges, members).join(' -> ')}\n` +
        '  Break it (an `import type`, or a leaf module both sides import), or list it in BASELINE with a reason.',
    );
  }
  for (const entry of baseline) {
    if (matched.has(entry)) continue;
    problems.push(
      `BASELINE entry for ${entry.members.join(', ')} matches no import cycle: the cycle is fixed or its files changed. Delete the entry or update its members.`,
    );
  }
  return problems;
}

describe('import-cycles check (fixtures)', () => {
  let fixtureDir;
  let treeCount = 0;

  beforeAll(() => {
    fixtureDir = mkdtempSync(path.join(tmpdir(), 'import-cycles-'));
  });

  afterAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  /**
   * Writes `files` (relative path → source) under a fresh tree and returns its
   * root. Every tree has an api/ and a src/.
   */
  function writeTree(files) {
    treeCount += 1;
    const root = path.join(fixtureDir, `tree-${treeCount}`);
    for (const dir of SOURCE_DIRS)
      mkdirSync(path.join(root, dir), { recursive: true });
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(root, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    }
    return root;
  }

  /** The problems the check finds in a fresh tree of `files`. */
  function problemsOf(files, baseline = []) {
    return importProblems(importGraph(writeTree(files)), baseline);
  }

  describe('cycles', () => {
    it('reports two modules that import each other through .js specifiers', () => {
      const problems = problemsOf({
        'api/a.ts': "import { b } from './b.js';\nexport const a = () => b;",
        'api/b.ts': "import { a } from './a.js';\nexport const b = () => a;",
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(
        'import cycle among 2 files: api/a.ts, api/b.ts',
      );
      expect(problems[0]).toContain(
        'one path: api/a.ts -> api/b.ts -> api/a.ts',
      );
    });

    it('does not report the same pair when one side is an import type', () => {
      expect(
        problemsOf({
          'api/a.ts': "import type { B } from './b.js';\nexport type A = B;",
          'api/b.ts': "import { a } from './a.js';\nexport const b = a;",
        }),
      ).toEqual([]);
    });

    it('does not report a type-only re-export back to the importer', () => {
      expect(
        problemsOf({
          'api/a.ts': "import { b } from './b.js';\nexport const a = b;",
          'api/b.ts': "export type { A } from './a.js';\nexport const b = 1;",
        }),
      ).toEqual([]);
    });

    it("reports a component that imports its own folder's index.tsx through '.'", () => {
      const problems = problemsOf({
        'src/c/Panel.tsx':
          "import Calculator from '.';\nexport const P = Calculator;",
        'src/c/index.tsx': "import { P } from './Panel';\nexport default P;",
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(
        'import cycle among 2 files: src/c/Panel.tsx, src/c/index.tsx',
      );
      expect(problems[0]).toContain(
        'one path: src/c/Panel.tsx -> src/c/index.tsx -> src/c/Panel.tsx',
      );
    });

    it("reports the index.tsx cycle through '.' even when a sibling file has the folder's name", () => {
      const problems = problemsOf({
        'src/Foo.tsx': 'export const Foo = 1;',
        'src/Foo/Panel.tsx': "import Foo from '.';\nexport const P = Foo;",
        'src/Foo/index.tsx': "import { P } from './Panel';\nexport default P;",
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(
        'import cycle among 2 files: src/Foo/Panel.tsx, src/Foo/index.tsx',
      );
    });

    it("reports a 3-file cycle through a barrel's export *", () => {
      const problems = problemsOf({
        'src/x/a.ts': "import { b } from './index.js';\nexport const a = b;",
        'src/x/index.ts': "export * from './b.js';",
        'src/x/b.ts': "import './a.js';\nexport const b = 1;",
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(
        'import cycle among 3 files: src/x/a.ts, src/x/b.ts, src/x/index.ts',
      );
      expect(problems[0]).toContain(
        'one path: src/x/a.ts -> src/x/index.ts -> src/x/b.ts -> src/x/a.ts',
      );
    });

    it('reports a cycle that runs through a literal import()', () => {
      const problems = problemsOf({
        'api/a.ts': "export const load = () => import('./b.js');",
        'api/b.ts': "import { load } from './a.js';\nexport const b = load;",
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(
        'one path: api/a.ts -> api/b.ts -> api/a.ts',
      );
    });

    it('reports a file that imports itself', () => {
      const problems = problemsOf({
        'api/a.ts': "import { a } from './a.js';\nexport const b = a;",
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('import cycle among 1 file: api/a.ts');
      expect(problems[0]).toContain('one path: api/a.ts -> api/a.ts');
    });

    it('reports a cycle between api/ and src/ files', () => {
      const problems = problemsOf({
        'api/a.ts': "import { s } from '../src/s.js';\nexport const a = s;",
        'src/s.ts': "import { a } from '../api/a.js';\nexport const s = a;",
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('api/a.ts, src/s.ts');
    });

    it('reports each of two separate cycles on its own', () => {
      const problems = problemsOf({
        'api/a.ts': "import './b.js';",
        'api/b.ts': "import './a.js';",
        'api/c.ts': "import './d.js';",
        'api/d.ts': "import './c.js';",
      });
      expect(problems).toHaveLength(2);
      expect(problems[0]).toContain('api/a.ts, api/b.ts');
      expect(problems[1]).toContain('api/c.ts, api/d.ts');
    });

    it('does not report a diamond that has no back edge', () => {
      expect(
        problemsOf({
          'api/a.ts': "import './b.js';\nimport './c.js';",
          'api/b.ts': "import './d.js';",
          'api/c.ts': "import './d.js';",
          'api/d.ts': 'export const d = 1;',
        }),
      ).toEqual([]);
    });

    it('does not read test files, __tests__ folders or .d.ts files', () => {
      expect(
        problemsOf({
          'api/a.ts': 'export const a = 1;',
          'api/a.test.ts': "import './missing.js';\nimport './a.test.ts';",
          'api/__tests__/x.ts': "import './y.js';",
          'api/__tests__/y.ts': "import './x.js';",
          'src/types.d.ts': "import './missing.js';",
        }),
      ).toEqual([]);
    });
  });

  describe('resolveRelative', () => {
    const FILES = {
      'src/Foo.tsx': 'export const Foo = 1;',
      'src/Foo/index.tsx': 'export const Index = 1;',
      'src/Foo/Panel.tsx': 'export const Panel = 1;',
      'src/Foo/sub/X.tsx': 'export const X = 1;',
      'src/Foo/sub/index.ts': 'export const Sub = 1;',
      'src/Foo/sub.ts': 'export const SubFile = 1;',
    };

    // TypeScript reads a specifier that is `.` or `..`, or that ends in `/`,
    // `/.` or `/..`, as a folder: only the folder's index file can answer it,
    // never a sibling file named after the folder.
    it.each([
      ['.', 'src/Foo/Panel.tsx', 'src/Foo/index.tsx'],
      ['..', 'src/Foo/sub/X.tsx', 'src/Foo/index.tsx'],
      ['./', 'src/Foo/Panel.tsx', 'src/Foo/index.tsx'],
      ['./sub/', 'src/Foo/Panel.tsx', 'src/Foo/sub/index.ts'],
      ['./sub/.', 'src/Foo/Panel.tsx', 'src/Foo/sub/index.ts'],
      ['../sub/..', 'src/Foo/sub/X.tsx', 'src/Foo/index.tsx'],
      ['./sub/../', 'src/Foo/Panel.tsx', 'src/Foo/index.tsx'],
    ])(
      'reads %j from %s as the folder, so it resolves to %s',
      (spec, from, expected) => {
        const root = writeTree(FILES);
        expect(resolveRelative(path.join(root, from), spec)).toBe(
          path.join(root, expected),
        );
      },
    );

    it('does not fall back to a sibling file when the folder has no index', () => {
      const root = writeTree({
        'src/Foo.tsx': 'export const Foo = 1;',
        'src/Foo/Panel.tsx': 'export const Panel = 1;',
      });
      expect(
        resolveRelative(path.join(root, 'src/Foo/Panel.tsx'), '.'),
      ).toBeUndefined();
    });

    it('still lets a file win over a folder for a name with no trailing dot or slash', () => {
      const root = writeTree(FILES);
      const from = path.join(root, 'src/Foo/Panel.tsx');
      expect(resolveRelative(from, './sub')).toBe(
        path.join(root, 'src/Foo/sub.ts'),
      );
      expect(resolveRelative(from, './sub.js')).toBe(
        path.join(root, 'src/Foo/sub.ts'),
      );
      expect(resolveRelative(from, './Panel')).toBe(from);
    });
  });

  describe('unresolved imports', () => {
    it('fails on a relative import that resolves to no file', () => {
      expect(
        problemsOf({
          'api/a.ts': "import './missing.js';\nexport const a = 1;",
        }),
      ).toEqual(["api/a.ts imports './missing.js', which resolves to no file"]);
    });

    it('fails on an unresolvable import() and re-export too', () => {
      expect(
        problemsOf({
          'api/a.ts':
            "export * from './gone.js';\nexport const l = () => import('../src/nowhere.js');",
        }),
      ).toEqual([
        "api/a.ts imports './gone.js', which resolves to no file",
        "api/a.ts imports '../src/nowhere.js', which resolves to no file",
      ]);
    });

    it.each([
      ['a JSON file that exists', './data.json', { 'src/data.json': '{}' }],
      ['a JSON file that does not exist', './data.json', {}],
      ['a CSS file', './style.css', {}],
    ])('does not fail on %s', (_name, spec, extra) => {
      expect(
        problemsOf({
          'src/a.ts': `import data from '${spec}';\nexport default data;`,
          ...extra,
        }),
      ).toEqual([]);
    });

    it('does not fail on a package import', () => {
      expect(
        problemsOf({
          'api/a.ts': "import { z } from 'zod';\nexport const a = z;",
        }),
      ).toEqual([]);
    });
  });

  describe('the baseline', () => {
    const PAIR = {
      'api/a.ts': "import './b.js';",
      'api/b.ts': "import './a.js';",
    };

    it('skips a cycle whose member set is exactly an entry, in any order', () => {
      expect(
        problemsOf(PAIR, [
          {
            members: ['api/b.ts', 'api/a.ts'],
            reason: 'fixture cycle, kept on purpose',
          },
        ]),
      ).toEqual([]);
    });

    it('fails on a baseline entry that matches nothing', () => {
      const problems = problemsOf({ 'api/a.ts': 'export const a = 1;' }, [
        { members: ['api/x.ts', 'api/y.ts'], reason: 'a cycle that was fixed' },
      ]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('BASELINE entry for api/x.ts, api/y.ts');
      expect(problems[0]).toContain('matches no import cycle');
    });

    it('fails on a cycle that grew past its entry, and on the entry', () => {
      const problems = problemsOf(
        {
          ...PAIR,
          'api/b.ts': "import './a.js';\nimport './c.js';",
          'api/c.ts': "import './a.js';",
        },
        [
          {
            members: ['api/a.ts', 'api/b.ts'],
            reason: 'the original two files',
          },
        ],
      );
      expect(problems).toHaveLength(2);
      expect(problems[0]).toContain('import cycle among 3 files');
      expect(problems[1]).toContain('matches no import cycle');
    });

    it('fails on a cycle that shrank below its entry, and on the entry', () => {
      const problems = problemsOf(PAIR, [
        {
          members: ['api/a.ts', 'api/b.ts', 'api/c.ts'],
          reason: 'three files, one of which broke away',
        },
      ]);
      expect(problems).toHaveLength(2);
      expect(problems[0]).toContain('import cycle among 2 files');
      expect(problems[1]).toContain('matches no import cycle');
    });

    it('still reports a different cycle beside a matching entry', () => {
      const problems = problemsOf(
        {
          ...PAIR,
          'api/c.ts': "import './d.js';",
          'api/d.ts': "import './c.js';",
        },
        [
          {
            members: ['api/a.ts', 'api/b.ts'],
            reason: 'the pair, kept on purpose',
          },
        ],
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('api/c.ts, api/d.ts');
    });
  });
});

describe('the api/ and src/ runtime import graph', () => {
  let graph;
  let problems;

  // Walking about 940 files and parsing each takes about 1 s idle, but the
  // same kind of work took 19 s in a loaded gate, past the 15 s testTimeout;
  // pay it here, under this hook's own timeout.
  beforeAll(() => {
    graph = importGraph(ROOT);
    problems = importProblems(graph, BASELINE);
  }, 300_000);

  it('walks the real graph (known files and edges are present)', () => {
    expect(graph.edges.get('api/_lib/db.ts')).toContain(
      'api/_lib/db-snapshots.ts',
    );
    expect(
      graph.edges.get('src/components/FuturesCalculator/FuturesPanel.tsx'),
    ).toContain('src/components/FuturesCalculator/index.tsx');
    expect(graph.edges.get('api/_lib/analyze-context.ts')).toContain(
      'src/utils/timezone.ts',
    );
  });

  it('has no unresolved import, no new cycle and no stale baseline entry', () => {
    expect(problems.join('\n')).toBe('');
  });
});
