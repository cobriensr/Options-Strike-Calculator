/**
 * Which of a snapshot's changes may not be sent to GitHub, for a full gate that
 * runs there. The snapshot goes to a public repository before the owner has read
 * the change. Two kinds of file stay on the PC: the gate's own machinery, whose
 * full gate here is also its live test, and the files that check a login, token
 * or secret, or keep one out of logs or records.
 * Spec: docs/superpowers/specs/2026-12-31-github-full-gates-design.md, "What
 * stays on the PC".
 *
 * Node builtins and this repo's builtin scripts/_lib modules only.
 */
import { isDeepStrictEqual } from 'node:util';
import { AREA_PATTERNS, matchesPath } from './gate-plan.mjs';
import { git } from './git-run.mjs';
import { AS_PUSHED } from './pushed-paths.mjs';

/**
 * The `scripts` of a package.json: the gate's chain. Undefined when there are
 * none to read.
 *
 * @param {string | undefined} text
 * @returns {object | undefined}
 */
function scriptsOf(text) {
  let scripts;
  try {
    scripts = JSON.parse(text)?.scripts;
  } catch {
    return undefined;
  }
  const isBlock = typeof scripts === 'object' && !Array.isArray(scripts);
  return isBlock && scripts !== null ? scripts : undefined;
}

/** A workflow's top-level `on` key, in each way YAML lets it be written. */
const ON_KEY = /^(?:on|"on"|'on')\s*:(?:\s|$)/;
/** YAML ends a line at a lone carriage return and at the three after it too. */
const LINE_BREAK = /\r\n|[\r\n\u0085\u2028\u2029]/;
/**
 * The next key at the left margin, which ends the block. A list may sit at the
 * margin too, so a `-` line does not end it.
 */
const TOP_LEVEL_KEY = /^[A-Za-z_][\w-]*:(?:\s|$)/;

/**
 * The lines of a workflow's `on:` block, without comment and blank lines: what
 * starts it. Undefined when the file has no `on:` line, or more than one.
 *
 * @param {string | undefined} text
 * @returns {string[] | undefined}
 */
function triggersOf(text) {
  const lines = text?.split(LINE_BREAK) ?? [];
  const start = lines.findIndex((line) => ON_KEY.test(line));
  if (start < 0 || lines.findLastIndex((line) => ON_KEY.test(line)) !== start) {
    return undefined;
  }
  const next = lines.findIndex(
    (line, at) => at > start && TOP_LEVEL_KEY.test(line),
  );
  return lines
    .slice(start, next < 0 ? lines.length : next)
    .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));
}

/** Where the `global` area of gate-plan.mjs starts and ends. */
const GLOBAL_AREA = ['global: Object.freeze([', '\n  ]),'];
/** The same for matchesPath with what it reads, which is further down. */
const MATCHER = ['const LIB_DIR = ', 'matchesGlob(filePath, pattern);\n}'];

/**
 * The text from `start` to the next `end`. Undefined unless `start` is there
 * exactly once and `end` follows it.
 *
 * @param {string} text
 * @param {string} start
 * @param {string} end
 * @returns {string | undefined}
 */
function sliceOf(text, start, end) {
  const from = text.indexOf(start);
  if (from < 0 || text.includes(start, from + 1)) return undefined;
  const to = text.indexOf(end, from + start.length);
  return to < 0 ? undefined : text.slice(from, to + end.length);
}

/**
 * The two blocks of a gate-plan.mjs that decide what is the gate's own. The
 * first runs from the top of the file to the end of the `global` area, so the
 * imports, the gate modules' prefixes and whatever is done to them are in it.
 * The rules, the other areas and the later code are outside both. Undefined
 * when a block can't be cut out.
 *
 * @param {string} [text]
 * @returns {string[] | undefined}
 */
export function listBlocksOf(text = '') {
  const area = sliceOf(text, ...GLOBAL_AREA);
  const matcher = sliceOf(text, ...MATCHER);
  if (area === undefined || matcher === undefined) return undefined;
  return [text.slice(0, text.indexOf(area) + area.length), matcher];
}

/** The files that stay only when a part of them differs, and that part. */
const PARTS = new Map([
  ['package.json', scriptsOf],
  ['.github/workflows/ci.yml', triggersOf],
  // A branch that takes a file off the list there is judged by its own list.
  ['scripts/_lib/gate-plan.mjs', listBlocksOf],
]);

/**
 * The list, as gate-plan.mjs's matchesPath reads it. `inPart` files count by
 * their content (PARTS), the others by name. A name on `mayGo` is free of the
 * `gate` list.
 */
export const LOCAL_ONLY_PATTERNS = Object.freeze({
  gate: Object.freeze([
    // Taken from the gate's own list, so a script added there stays too.
    ...AREA_PATTERNS.global.filter(
      (pattern) =>
        pattern.startsWith('scripts/') || pattern.startsWith('.githooks/'),
    ),
    // A pushed tag runs the workflows it carries.
    '.github/workflows/**',
  ]),
  // gate-plan's own tests: most edits to gate-plan.mjs add a path or a test
  // rule and bring a test with it. PARTS judges gate-plan.mjs itself.
  mayGo: Object.freeze(['scripts/_lib/gate-plan*.test.mjs']),
  inPart: Object.freeze([...PARTS.keys()]),
  // Files that check a login, token or secret, and shared modules that keep one
  // out of logs or records. A private redact inside a single script stays off.
  secret: Object.freeze([
    'api/auth/**',
    'api/_lib/auth-*.ts',
    'api/_lib/cron-helpers.ts',
    'api/_lib/cron-instrumentation.ts',
    'api/_lib/guest-auth.ts',
    'api/_lib/logger.ts',
    'api/_lib/redact-*.ts',
    'api/_lib/request-scope.ts',
    'api/_lib/schwab.ts',
    'api/_lib/schwab-fetch.ts',
    'api/_lib/secret-*.ts',
    'api/_lib/sentry.ts',
    'api/ml/analyze-plots.ts',
    'api/push/notify.ts',
    'src/utils/auth.ts',
    'scripts/_lib/schwab-local.mjs',
    'scripts/_lib/backfill-cli.mjs',
    'scripts/_lib/db-host.ts',
    'scripts/_lib/tastytrade-probe.ts',
    'ml/src/research_ledger/envfiles.py',
    'ml/src/research_ledger/redact.py',
    'sidecar/src/auth.py',
    'sidecar/src/health.py',
    'sidecar/src/takeit_server.py',
    'sidecar/src/sentry_setup.py',
    'uw-stream/src/auth.py',
    'uw-stream/src/health.py',
    'uw-stream/src/logger_setup.py',
    'uw-stream/src/sentry_setup.py',
    'nightly/src/monitoring.py',
  ]),
});

/**
 * Which list a path is on by its name, or null. The `inPart` files are judged by
 * localOnlyPaths, not here.
 *
 * The path and the pattern are both matched in lower case: on Windows another
 * spelling names the same file, and git keeps the one it was given. gate-plan's
 * own match folds case only in the segments of a pattern that hold a wildcard.
 *
 * @param {string} file A repo-relative path, as git prints it.
 * @returns {'gate' | 'secret' | null}
 */
export function localReasonOf(file) {
  const name = file.toLowerCase();
  const isOn = (patterns) =>
    patterns.some((pattern) => matchesPath(name, pattern.toLowerCase()));
  if (isOn(LOCAL_ONLY_PATTERNS.secret)) return 'secret';
  const isGate =
    isOn(LOCAL_ONLY_PATTERNS.gate) && !isOn(LOCAL_ONLY_PATTERNS.mayGo);
  return isGate ? 'gate' : null;
}

/**
 * Git on the objects as a push sends them, whatever replaces them here, in the
 * current directory.
 *
 * @param {string[]} args
 * @param {{ okStatuses?: number[] }} [options]
 * @returns {string}
 */
function read(args, options) {
  return git([AS_PUSHED, ...args], process.env, options);
}

/**
 * The text of `file` in `rev`, or undefined when there is none.
 *
 * @param {string} rev A commit or a tree.
 * @param {string} file
 * @returns {string | undefined}
 */
function textAt(rev, file) {
  // Exit 1 is git's answer for a path the tree does not hold.
  const oid = read(['rev-parse', '--verify', '--quiet', `${rev}:${file}`], {
    okStatuses: [0, 1],
  }).trim();
  return oid === '' ? undefined : read(['cat-file', 'blob', oid]);
}

/**
 * The changes from `mergeBase` to `tree` that must not go to GitHub, and why:
 * `gate` for the gate's own machinery, `secret` for a file that checks a login,
 * token or secret, or keeps one out of logs or records. Every path that differs
 * counts, changed, added or deleted. Empty when the snapshot may go.
 *
 * Throws a GitError when git can't answer; the caller refuses then.
 *
 * @param {string} mergeBase The merge-base with origin/main.
 * @param {string} tree The snapshot's tree.
 * @returns {Array<{ path: string, reason: 'gate' | 'secret' }>}
 */
export function localOnlyPaths(mergeBase, tree) {
  // diff-tree looks for no renames unless asked, so a rename is both its paths.
  // It does leave out a submodule that .gitmodules or the config says to ignore,
  // unless it is told to ignore none.
  const changed = read([
    'diff-tree',
    '-r',
    '--name-only',
    '--ignore-submodules=none',
    '-z',
    mergeBase,
    tree,
    '--',
  ])
    .split('\0')
    .filter((file) => file !== '');
  return changed.flatMap((file) => {
    const partOf = PARTS.get(file.toLowerCase());
    if (partOf === undefined) {
      const reason = localReasonOf(file);
      return reason === null ? [] : [{ path: file, reason }];
    }
    const before = partOf(textAt(mergeBase, file));
    const after = partOf(textAt(tree, file));
    // A side that is missing or can't be read counts as different.
    const same =
      before !== undefined &&
      after !== undefined &&
      isDeepStrictEqual(before, after);
    return same ? [] : [{ path: file, reason: 'gate' }];
  });
}
