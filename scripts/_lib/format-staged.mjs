/**
 * Format the staged JS and TS files in the git index, so a commit's own files
 * pass CI's `prettier --check`. A change in Prettier's own output, or a file it
 * can't parse, still fails CI: the spec's "What the hook can't cover".
 * scripts/format-staged.mjs runs formatStaged as the first step of
 * .githooks/pre-commit, on every commit, the owner's included.
 * Design: docs/superpowers/specs/2026-12-05-ci-test-split-design.md, "Format
 * on commit".
 *
 * It formats the staged copy of each file, not the working copy: the text git
 * will commit. The working copy is rewritten only when it matched the staged
 * copy (the whole file was staged), and is read again just before the rewrite,
 * so a partly staged file keeps its unstaged edits and a file saved while the
 * hook runs keeps that save.
 *
 * Every git call runs through git() with `-C cwd` and process.env. In a hook
 * that env carries git's GIT_INDEX_FILE, so each call reads and writes the
 * index git handed the hook. No call takes a pathspec: the two whole-tree
 * listings answer for every candidate at once, so a name with `[`, `*` or `?`
 * can't match other files, and a large commit pays no per-file git spawn
 * (50-80 ms each on Windows) or command-line length limit. The per-file calls
 * left name a file, not a pathspec.
 *
 * Node builtins and ./git-run.mjs only, at load time: `prettier` is loaded
 * with import() when there is something to format, so a docs-only commit pays
 * for Node and one git call, and a checkout with no node_modules fails inside
 * the CLI's try (the hook runs in worktrees that have none).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { git } from './git-run.mjs';

/** The extensions of Prettier's glob in `review:steps` (package.json). */
export const EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx'];

const EXTENSION_SUFFIXES = new Set(EXTENSIONS.map((ext) => `.${ext}`));

/**
 * Index modes of a regular file. A symlink (120000) holds its target's name,
 * not code, and a submodule (160000) holds a commit.
 */
const REGULAR_FILE_MODES = new Set(['100644', '100755']);

/**
 * git commit -- <paths> hands the hook a temporary index named next-index-*.
 * It updates the real index separately, so a change made to the temporary one
 * is lost (spec, "Which index").
 */
const PATHS_COMMIT_INDEX_PREFIX = 'next-index-';

/**
 * @typedef {object} FormatResult
 * @property {string[]} formatted Repo-relative paths whose staged copy changed.
 * @property {Array<{ path: string, message: string }>} failed Files that could
 *   not be formatted (Prettier could not parse the file, or a git call for it
 *   failed); `message` is the first line of the error. A file whose last git
 *   call, the working-copy checkout, failed already holds its formatted text
 *   in the index.
 * @property {boolean} skipped True for a `git commit -- <paths>`, which this
 *   step leaves alone.
 */

/** @param {string} text git -z output. */
function splitNul(text) {
  return text.split('\0').filter((name) => name !== '');
}

/** @param {unknown} err */
function firstLine(err) {
  const message = err instanceof Error ? err.message : String(err);
  return message.split(/\r?\n/, 1)[0];
}

/**
 * The stage-0 index mode of each name in `names`, from one listing of the
 * whole index. An entry is `<mode> <oid> <stage>\t<path>`.
 *
 * @param {string} cwd
 * @param {string[]} names
 * @returns {Map<string, string>}
 */
function indexModes(cwd, names) {
  const wanted = new Set(names);
  const modes = new Map();
  for (const entry of splitNul(
    git(['-C', cwd, 'ls-files', '-s', '-z'], process.env),
  )) {
    const tab = entry.indexOf('\t');
    const [mode, , stage] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    if (stage === '0' && wanted.has(name)) modes.set(name, mode);
  }
  return modes;
}

/**
 * The staged files this step may format, in git's order: added, copied,
 * modified or renamed, with a JS or TS extension and a regular file's mode.
 * Ignore rules are applied later, once Prettier is loaded.
 *
 * @param {string} cwd
 * @returns {Map<string, string>} name to index mode.
 */
function stagedCandidates(cwd) {
  const names = splitNul(
    git(
      [
        '-C',
        cwd,
        'diff',
        '--cached',
        '--name-only',
        '--diff-filter=ACMR',
        '-z',
      ],
      process.env,
    ),
  ).filter((name) => EXTENSION_SUFFIXES.has(path.extname(name)));
  const candidates = new Map();
  if (names.length === 0) return candidates;
  const modes = indexModes(cwd, names);
  for (const name of names) {
    const mode = modes.get(name);
    if (mode !== undefined && REGULAR_FILE_MODES.has(mode)) {
      candidates.set(name, mode);
    }
  }
  return candidates;
}

/**
 * Whether the working copy at `abs` still holds exactly `text`. A file that
 * can't be read (deleted, locked) answers no.
 *
 * @param {string} abs
 * @param {string} text
 */
function workingCopyIs(abs, text) {
  try {
    return readFileSync(abs, 'utf8') === text;
  } catch {
    return false;
  }
}

/**
 * Format one staged file: in the index, and in the working copy when the file
 * was staged whole and the working copy still holds the staged text. Returns
 * whether the staged copy changed. Throws when Prettier can't parse the file
 * or a git call fails; the index changes only at the update-index call.
 *
 * @param {string} cwd
 * @param {string} name Repo-relative path.
 * @param {string} mode Index mode.
 * @param {Set<string>} unstaged Names whose working copy differs from the index.
 * @param {typeof import('prettier')} prettier
 * @param {string[]} ignorePath
 * @returns {Promise<boolean>}
 */
async function formatCandidate(
  cwd,
  name,
  mode,
  unstaged,
  prettier,
  ignorePath,
) {
  const abs = path.join(cwd, name);
  if ((await prettier.getFileInfo(abs, { ignorePath })).ignored) return false;

  const text = git(['-C', cwd, 'cat-file', 'blob', `:${name}`], process.env);
  // .editorconfig too, as the Prettier CLI reads it.
  const config = await prettier.resolveConfig(abs, { editorconfig: true });
  const output = await prettier.format(text, { ...config, filepath: abs });
  if (output === text) return false;

  const oid = git(['-C', cwd, 'hash-object', '-w', '--stdin'], process.env, {
    input: output,
  }).trim();
  git(
    ['-C', cwd, 'update-index', '--cacheinfo', `${mode},${oid},${name}`],
    process.env,
  );
  // `unstaged` was read before Prettier loaded, and a save can land while it
  // formats. Read the working copy now: only a file still equal to the staged
  // text is rewritten, and the user's newer edit (or a deletion) is kept. The
  // index keeps the formatted text either way. .gitattributes forces LF on
  // js, jsx, ts and tsx only, so those compare byte for byte. .mjs and .cjs
  // fall under `* text=auto`: with core.autocrlf=true a CRLF working copy
  // never equals the staged blob, so it is left as it is, which is safe
  // because the index is still formatted.
  if (!unstaged.has(name) && workingCopyIs(abs, text)) {
    git(['-C', cwd, 'checkout-index', '-f', '--', name], process.env);
  }
  return true;
}

/**
 * Format the staged JS and TS files of the repository whose top-level folder
 * is `cwd` (a hook runs there), in the index and, for a file staged whole, in
 * the working copy. A file that fails comes back in `failed`, never also in
 * `formatted`, and the rest are still formatted. It fails when Prettier can't
 * parse it, and when one of its own git calls errors (a failed checkout-index
 * leaves the index formatted and the working copy as it was). A failure of the
 * two listings that start the run throws GitError.
 *
 * @param {string} cwd
 * @returns {Promise<FormatResult>}
 */
export async function formatStaged(cwd) {
  const indexFile = process.env.GIT_INDEX_FILE;
  if (
    indexFile &&
    path.basename(indexFile).startsWith(PATHS_COMMIT_INDEX_PREFIX)
  ) {
    return { formatted: [], failed: [], skipped: true };
  }

  const candidates = stagedCandidates(cwd);
  /** @type {FormatResult} */
  const result = { formatted: [], failed: [], skipped: false };
  if (candidates.size === 0) return result;

  // The files whose working copy differs from the index, read before the index
  // changes. A candidate in it is partly staged: its working copy keeps the
  // unstaged edit. One not in it was staged whole (see formatCandidate).
  const unstaged = new Set(
    splitNul(git(['-C', cwd, 'diff', '--name-only', '-z'], process.env)),
  );
  const prettier = await import('prettier');
  const ignorePath = [
    path.join(cwd, '.gitignore'),
    path.join(cwd, '.prettierignore'),
  ];

  for (const [name, mode] of candidates) {
    try {
      if (
        await formatCandidate(cwd, name, mode, unstaged, prettier, ignorePath)
      ) {
        result.formatted.push(name);
      }
    } catch (err) {
      result.failed.push({ path: name, message: firstLine(err) });
    }
  }
  return result;
}
