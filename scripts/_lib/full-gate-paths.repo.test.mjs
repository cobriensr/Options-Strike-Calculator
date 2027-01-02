// @vitest-environment node
// Holds the list of full-gate-paths.mjs to this repository's own files.
// gate-plan.mjs has RULES rows that select this file for a change to api/ or to
// a listed app or scripts file.
// full-gate-paths.test.mjs covers what the module says of a change.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  listBlocksOf,
  LOCAL_ONLY_PATTERNS,
  localReasonOf,
} from './full-gate-paths.mjs';
import { matchesPath, rulesFor } from './gate-plan.mjs';

// The module runs git, and nothing here calls it. With child_process replaced
// this file starts no process, so it is no spawn test: as one, its RULES row
// would keep every api/ gate out of the small lane.
vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

const ROOT = process.cwd();
const THIS_TEST = 'scripts/_lib/full-gate-paths.repo.test.mjs';

/** The folders whose every comparison of a secret must be on the list. */
const SERVER_FOLDERS = ['api', 'sidecar', 'uw-stream', 'nightly'];
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py)$/;
/** A test folder, a Vitest or Playwright name, and a pytest file. */
const TEST_FILES = [
  /(?:^|\/)(?:__tests__|tests)\//,
  /\.(?:test|spec)\./,
  /(?:^|\/)(?:conftest|test_[^/]*)\.py$/,
];
/** The repo's comparisons: api/'s two, the sidecar's two and the libraries'. */
const COMPARES_A_SECRET =
  /\b(?:secretEquals|bearerMatches|bearer_ok|token_ok|timingSafeEqual|compare_digest)\b/;
/** Installed or generated folders, which are not this repository's code. */
const SKIPPED_FOLDER = /^(?:\..*|node_modules|__pycache__|venv)$/;

/** The files under a repo-relative folder, with forward slashes. */
function filesUnder(folder) {
  return readdirSync(path.join(ROOT, folder), { withFileTypes: true }).flatMap(
    (entry) => {
      const file = `${folder}/${entry.name}`;
      if (!entry.isDirectory()) return [file];
      return SKIPPED_FOLDER.test(entry.name) ? [] : filesUnder(file);
    },
  );
}

/** The files and folders of the repository that match the pattern. */
function namedBy(pattern) {
  const [stem] = pattern.split('*');
  const slash = stem.lastIndexOf('/');
  const folder = slash < 0 ? '' : stem.slice(0, slash);
  // readdir, not existsSync: Windows would find a file in another letter case.
  return readdirSync(path.join(ROOT, folder), {
    recursive: pattern.includes('**'),
  })
    .map((name) => path.posix.join(folder, name.replaceAll('\\', '/')))
    .filter((file) => matchesPath(file, pattern));
}

describe('the list of what stays on the PC', () => {
  it('holds every server file that compares a secret', () => {
    const found = SERVER_FOLDERS.flatMap(filesUnder)
      .filter(
        (file) =>
          CODE_FILE.test(file) && !TEST_FILES.some((form) => form.test(file)),
      )
      .filter((file) =>
        COMPARES_A_SECRET.test(readFileSync(path.join(ROOT, file), 'utf8')),
      );
    // A search that finds nothing would pass the check below for free.
    expect(found.some((file) => file.endsWith('.ts'))).toBe(true);
    expect(found.some((file) => file.endsWith('.py'))).toBe(true);
    expect(
      found.filter((file) => localReasonOf(file) !== 'secret'),
      'these files compare a secret, so a change to one must not go to GitHub: ' +
        'add them to LOCAL_ONLY_PATTERNS.secret in scripts/_lib/full-gate-paths.mjs',
    ).toEqual([]);
  });

  it('names only files that exist, so a renamed one cannot drop off unnoticed', () => {
    const patterns = Object.values(LOCAL_ONLY_PATTERNS).flat();
    expect(patterns).toContain('api/_lib/schwab.ts');
    expect(patterns).toContain('package.json');
    expect(patterns.filter((pattern) => namedBy(pattern).length === 0)).toEqual(
      [],
    );
  });

  // A path is matched in lower case, so an entry with a capital must be too.
  it('gives the reason secret to every file a secret entry names', () => {
    const named = LOCAL_ONLY_PATTERNS.secret.flatMap(namedBy);
    expect(named.filter((file) => localReasonOf(file) !== 'secret')).toEqual(
      [],
    );
    const { inPart } = LOCAL_ONLY_PATTERNS;
    expect(inPart).toEqual(inPart.map((file) => file.toLowerCase()));
  });

  // The module reads git's blob, which holds LF. A checkout may not.
  it("can read the blocks of today's gate-plan.mjs, and no rule is in them", () => {
    const file = path.join(ROOT, 'scripts/_lib/gate-plan.mjs');
    const blocks = listBlocksOf(
      readFileSync(file, 'utf8').replaceAll('\r\n', '\n'),
    );
    expect(blocks).toHaveLength(2);
    const [area, matcher] = blocks;
    expect(area).toContain("import path from 'node:path';");
    expect(area).toContain("'full-gate',");
    expect(area).toContain("'.githooks/pre-commit',");
    // What matchesPath reads. One moved out of the block would be free to edit.
    for (const part of [
      "const LIB_DIR = 'scripts/_lib/';",
      'const PREFIX_FORM =',
      'const CHILD_FORM =',
      'const EXTENSION_FORM =',
      'const FOLDER_EXTENSIONS_FORM =',
      'const LAST_SEGMENT_FORM =',
      'function baseName(',
      'export function matchesPath(',
    ]) {
      expect(matcher).toContain(part);
    }
    expect(blocks.join('\n')).not.toContain('const RULES');
    expect(blocks.join('\n')).not.toContain('export function classifyPath(');
  });

  it('is checked by the local gate for a change to api/ or to a listed app or scripts file', () => {
    for (const file of [
      'api/new.ts',
      'api/_lib/new.ts',
      'src/utils/auth.ts',
      'scripts/_lib/schwab-local.mjs',
      'scripts/_lib/backfill-cli.mjs',
      'scripts/_lib/db-host.ts',
      'scripts/_lib/tastytrade-probe.ts',
    ]) {
      expect(rulesFor([file]), file).toContain(THIS_TEST);
    }
  });
});
