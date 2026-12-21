/**
 * The private-content guard: blocks a commit that adds the current user's
 * home-folder path (Rule A) or a Claude Code session or agent id that names a
 * transcript on this machine (Rule B). The repo is public and the `.claude/`
 * tooling is (or will be) tracked in it, so one pasted path or id would publish
 * it for good.
 *
 *   node scripts/_lib/private-content.mjs               scan the staged diff
 *   node scripts/_lib/private-content.mjs --files <p>…  scan whole files
 *
 * .githooks/pre-commit runs the first form, for every commit, from the root of
 * the repository being committed. `--files` scans every line of the files it is
 * given, for a tree that is not staged yet. Nothing is printed when the check
 * passes. A block prints the file, line and rule, with the matched name or id
 * masked, and exits 1. There is no bypass flag, and the check fails closed: a
 * git call that fails, a folder it cannot read or any other exception blocks
 * the commit, with the reason on stderr.
 *
 * What it reads. The added lines of the staged diff (`git diff --cached -U0`,
 * with every option that git config could change set on the command line) and
 * the path of each added, copied or renamed file. It leaves GIT_INDEX_FILE in
 * the environment, so `commit -a` and `commit -- <paths>` are scanned as they
 * will be committed: gitEnv() in git-run.mjs strips that variable, and this
 * module passes process.env through instead. It skips a commit that replays
 * commits already made (merge, cherry-pick, revert, rebase), as step 1 of the
 * hook does: those lines were checked only if their own commit was made where
 * this script existed and the hook ran (see the limits below).
 *
 * Rule A, the home-folder path. The user name comes from os.userInfo() and from
 * the last segment of os.homedir(), both read when the scanner is made, so this
 * public file holds no name. Matching ignores letter case and covers
 * `X:\Users\<name>`, `X:/Users/<name>` and the doubled-backslash form of JSON,
 * `/x/Users/<name>` (Git Bash), `/Users/<name>` and `/home/<name>`, Claude
 * Code's project-folder slug (`X--Users-<name>` on Windows, `-Users-<name>` on
 * macOS, `-home-<name>` on Linux), and the split form, `Users` then 1 to 6
 * quote, comma, space or slash characters, then the whole word `<name>`
 * (`('C:', 'Users', '<name>')`).
 *
 * Rule B, a real transcript id. Candidates are UUIDs and any run of exactly 16
 * hex digits, with an optional `a` in front: the end of an agent id Claude
 * Code writes, with or without `agent-` or a name before it. A candidate blocks
 * only if it names a transcript under ~/.claude/projects: a `<uuid>.jsonl` file
 * or `<uuid>/` folder, or an `agent-<id>.jsonl` file under `<uuid>/subagents/`,
 * which is indexed by the last 16 hex digits of its id. That folder is read
 * once per run and only when a candidate shows up. A made-up id passes, and so
 * does any id on a machine with no such folder. A run that is part of a longer
 * run of hex digits (a commit id, say) is not a candidate.
 *
 * Limits. A clean pass is not more than this:
 *  - Prompt, task and tool-use ids are not checked: they name no file on disk.
 *  - An id whose transcript Claude Code has already cleaned up passes.
 *  - An agent file whose id does not end in 16 hex digits is not indexed, so
 *    its id passes.
 *  - A UUID written without dashes (32 hex digits) is not a candidate.
 *  - A path split in some other way passes.
 *  - The contents of a file git treats as binary are not read, UTF-16 text and
 *    `-diff`/`binary` attributes included.
 *  - Copied session text with no id or path in it passes. The rule in
 *    CLAUDE.md covers that, not this check.
 *  - The replay skip also passes lines written while a conflicted merge is
 *    resolved, or at a rebase edit stop.
 *  - A commit made where this script is absent (a branch cut before it landed)
 *    or with the hooks skipped is never checked, and a clean merge, rebase or
 *    cherry-pick that brings it in does not run pre-commit.
 *  - Commit messages are not scanned: pre-commit cannot see them.
 *
 * Node builtins and git-run.mjs only: the hook runs this in worktrees with no
 * node_modules.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './git-run.mjs';

/** How many findings a block lists before it says how many more there were. */
const MAX_SHOWN = 50;

/** Files git keeps in its dir while it replays commits (step 1 of the hook). */
const REPLAY_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
];

/**
 * The added lines of the staged diff. Every option is on the command line, so
 * the user's git config cannot change the shape the parser reads:
 * diff.noprefix and diff.mnemonicPrefix (the explicit prefixes), a textconv or
 * external diff driver, color, and core.quotePath (names arrive unquoted).
 */
const DIFF_ARGS = [
  '-c',
  'core.quotePath=false',
  'diff',
  '--cached',
  '-U0',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/** The paths the commit adds, copies or renames to, NUL separated. */
const NAME_ARGS = [
  '-c',
  'core.quotePath=false',
  'diff',
  '--cached',
  '--name-only',
  '-z',
  '--diff-filter=ACR',
];

const USAGE =
  'usage: node scripts/_lib/private-content.mjs [--files <path>...]';

// --- Rule A ---------------------------------------------------------------

/** What may follow a name: anything but a letter, a digit or an underscore. */
const NAME_END = String.raw`(?![\p{L}\p{N}_])`;

/** The 1 to 6 characters of the split form: quotes, comma, space, slashes. */
const SPLIT_SEPARATORS = String.raw`['"\x60,\s/\\]{1,6}`;

const escapeRegex = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The last segment of a folder path, either kind of slash. */
const lastSegment = (folder) => folder.split(/[\\/]+/).findLast(Boolean);

/** What `read` returns, or undefined when the OS cannot answer. */
function tryRead(read) {
  try {
    return read();
  } catch {
    // os.userInfo() throws for a uid with no passwd entry; the other source may still answer.
    return undefined;
  }
}

/**
 * The names the home folder can go by, from os.userInfo() and os.homedir().
 * Throws when neither answers: with no name to look for, a pass would be a
 * guess.
 */
function userNames() {
  const found = [
    tryRead(() => userInfo().username),
    tryRead(() => lastSegment(homedir())),
  ].filter((name) => typeof name === 'string' && name !== '');
  if (found.length === 0) {
    throw new Error(
      'cannot read the user name: os.userInfo() and os.homedir() both failed',
    );
  }
  const seen = new Set();
  return found.filter((name) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The patterns of Rule A for one name. Each ends right after the name, which
 * is the `name` group, so a report can mask it. Claude Code writes a folder
 * slug with every character that is not a letter or digit turned into `-`, so
 * `C:\Users\<name>` is `C--Users-<name>`, `/Users/<name>` is `-Users-<name>`
 * and `/home/<name>` is `-home-<name>`. The slug pattern starts at the dash
 * before `Users` or `home`, which the Windows form has as its second dash.
 */
function homePathPatterns(name) {
  const literal = escapeRegex(name);
  const slug = escapeRegex(name.replaceAll(/[^A-Za-z0-9]/g, '-'));
  return [
    `Users${SPLIT_SEPARATORS}(?<name>${literal})${NAME_END}`,
    `-(?:Users|home)-(?<name>${slug})${NAME_END}`,
    `/home/(?<name>${literal})${NAME_END}`,
  ].map((source) => new RegExp(source, 'giu'));
}

const maskName = (name) => `${[...name][0]}***`;

// --- Rule B ---------------------------------------------------------------

const UUID = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
const UUID_CANDIDATE = new RegExp(
  String.raw`(?<![0-9a-f])${UUID}(?![0-9a-f])`,
  'gi',
);
/**
 * A run of exactly 16 hex digits, with an optional `a` in front (a whole bare
 * agent id). `agent-`, a name or a suffix may touch it; a hex digit on either
 * side makes it part of a longer run (a commit id), which rules it out.
 */
const AGENT_CANDIDATE = /(?<![0-9a-f])a?[0-9a-f]{16}(?![0-9a-f])/gi;
/** The 16 hex digits that end an agent id: `a` and 16, or a name, `-` and 16. */
const AGENT_TAIL = /[0-9a-f]{16}$/i;
const SESSION_FILE = new RegExp(String.raw`^(${UUID})\.jsonl$`, 'i');
const SESSION_DIR = new RegExp(`^${UUID}$`, 'i');
const SUBAGENT_FILE = /^agent-(.+)\.jsonl$/i;

const maskId = (id) => `${id.slice(0, 4)}…`;

/** Entries of a folder; none when there is no such folder. */
function listDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

/**
 * The ids ~/.claude/projects names, lower case: `sessions` (UUIDs) and
 * `agents` (the last 16 hex digits of the id in `agent-<id>.jsonl`, whatever
 * name comes before them; a file whose id has no such end is left out). Any
 * read error but a missing folder throws.
 */
function loadTranscriptIds(projects) {
  const sessions = new Set();
  const agents = new Set();
  for (const slug of listDir(projects)) {
    // A file among the folders lists as nothing (ENOTDIR).
    const slugDir = path.join(projects, slug.name);
    for (const entry of listDir(slugDir)) {
      const sessionFile = entry.isFile() && SESSION_FILE.exec(entry.name);
      if (sessionFile) sessions.add(sessionFile[1].toLowerCase());
      if (!entry.isDirectory()) continue;
      if (SESSION_DIR.test(entry.name)) sessions.add(entry.name.toLowerCase());
      const subagents = path.join(slugDir, entry.name, 'subagents');
      for (const file of listDir(subagents)) {
        const agent = file.isFile() && SUBAGENT_FILE.exec(file.name);
        const tail = agent && AGENT_TAIL.exec(agent[1]);
        if (tail) agents.add(tail[0].toLowerCase());
      }
    }
  }
  return { sessions, agents };
}

// --- The scanner ----------------------------------------------------------

/**
 * A scanner for one run: the names are read now, the transcript folder at the
 * first candidate id (and then kept for the run).
 *
 * `scanLine(text)` returns the matches in a line, left to right and without
 * overlap, as `{ rule, masked, index, length }`: `masked` is the match with
 * the name or id hidden, `index` and `length` place it in `text`. It never
 * returns the name or id itself.
 */
export function createScanner() {
  const homePatterns = userNames().flatMap(homePathPatterns);
  let transcripts;
  const known = () => {
    transcripts ??= loadTranscriptIds(
      path.join(homedir(), '.claude', 'projects'),
    );
    return transcripts;
  };

  return {
    scanLine(text) {
      const hits = [];
      for (const pattern of homePatterns) {
        for (const match of text.matchAll(pattern)) {
          const name = match.groups.name;
          hits.push({
            rule: 'A',
            masked:
              match[0].slice(0, match[0].length - name.length) + maskName(name),
            index: match.index,
            length: match[0].length,
          });
        }
      }
      const candidates = [
        ...[...text.matchAll(AGENT_CANDIDATE)].map((match) => ({
          match,
          // The last 16 characters: the `a` of a bare id is left off.
          id: match[0].slice(-16),
          set: 'agents',
          masked: maskId(match[0]),
        })),
        ...[...text.matchAll(UUID_CANDIDATE)].map((match) => ({
          match,
          id: match[0],
          set: 'sessions',
          masked: maskId(match[0]),
        })),
      ];
      for (const { match, id, set, masked } of candidates) {
        if (known()[set].has(id.toLowerCase())) {
          hits.push({
            rule: 'B',
            masked,
            index: match.index,
            length: match[0].length,
          });
        }
      }
      return withoutOverlaps(hits);
    },
  };
}

/** The hits left to right, a hit that starts inside an earlier one dropped. */
function withoutOverlaps(hits) {
  const kept = [];
  let end = 0;
  for (const hit of hits.toSorted(
    (a, b) => a.index - b.index || b.length - a.length,
  )) {
    if (hit.index < end) continue;
    kept.push(hit);
    end = hit.index + hit.length;
  }
  return kept;
}

/** One finding per rule and masked value, for a line that repeats itself. */
function distinct(hits) {
  const seen = new Set();
  return hits.filter(({ rule, masked }) => {
    const key = `${rule} ${masked}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// --- What to scan ---------------------------------------------------------

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The path on a `+++ ` header line: no prefix, no quotes, no trailing tab. */
function headerPath(raw) {
  let name = raw.replace(/\t$/, '');
  if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1);
  return name.startsWith('b/') ? name.slice(2) : name;
}

/**
 * The added lines of a unified diff made with the options in DIFF_ARGS, as
 * `{ file, line, text }` (`line` is the new line number). A hunk header says
 * how many removed and added lines follow, so a line inside a hunk is content
 * even when it starts like a header (`++++ x` is an added `+++ x`). Context
 * lines, which GIT_DIFF_OPTS can make git print, are counted but not returned.
 * A binary file has no hunk, so it adds nothing.
 *
 * @param {string} diffText
 * @returns {Array<{ file: string, line: number, text: string }>}
 */
export function parseAddedLines(diffText) {
  const added = [];
  let file = '(unknown file)';
  let removedLeft = 0;
  let addedLeft = 0;
  let line = 0;
  for (const row of diffText.split('\n')) {
    if (removedLeft > 0 || addedLeft > 0) {
      const sign = row[0];
      if (sign === '+' && addedLeft > 0) {
        added.push({ file, line, text: row.slice(1) });
        line += 1;
        addedLeft -= 1;
        continue;
      }
      if (sign === '-' && removedLeft > 0) {
        removedLeft -= 1;
        continue;
      }
      // A blank context line has no space when diff.suppressBlankEmpty is set.
      if ((sign === ' ' || row === '') && removedLeft > 0 && addedLeft > 0) {
        removedLeft -= 1;
        addedLeft -= 1;
        line += 1;
        continue;
      }
      if (sign === '\\') continue;
      // Not a line of the hunk: its counts were wrong, so read this as a header.
      removedLeft = 0;
      addedLeft = 0;
    }
    if (row.startsWith('+++ ')) {
      file = headerPath(row.slice(4));
      continue;
    }
    const hunk = HUNK_HEADER.exec(row);
    if (hunk) {
      removedLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      addedLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      line = Number(hunk[3]);
    }
  }
  return added;
}

/** `text` with each hit replaced by its masked form. */
function maskedText(text, hits) {
  let out = '';
  let cursor = 0;
  for (const { index, length, masked } of hits) {
    out += text.slice(cursor, index) + masked;
    cursor = index + length;
  }
  return out + text.slice(cursor);
}

/**
 * The hits in a file path and `shown`, the path with each hit masked: what a
 * report prints for it, because a file may be named after a real id.
 */
function scanPath(file, scanner) {
  const hits = scanner.scanLine(file);
  return { hits, shown: maskedText(file, hits) };
}

/** The findings for the hits in a path, as `scanPaths` returns them. */
const pathFindings = (file, { hits, shown }) =>
  distinct(hits).map(({ rule, masked }) => ({
    file,
    line: null,
    rule,
    masked,
    shown,
  }));

/**
 * The findings in the added lines of a diff, as `{ file, shown, line, rule,
 * masked }`. `shown` is the file path with the name or id masked, which is
 * what a report prints.
 *
 * @param {string} diffText
 * @param {ReturnType<typeof createScanner>} scanner
 */
export function scanDiff(diffText, scanner) {
  const shownOf = new Map();
  return parseAddedLines(diffText).flatMap(({ file, line, text }) =>
    distinct(scanner.scanLine(text)).map(({ rule, masked }) => {
      if (!shownOf.has(file)) shownOf.set(file, scanPath(file, scanner).shown);
      return { file, shown: shownOf.get(file), line, rule, masked };
    }),
  );
}

/**
 * The findings in file paths, as `{ file, line: null, rule, masked, shown }`.
 * `shown` is the path with the name or id masked, which is what a report prints.
 *
 * @param {string[]} paths
 * @param {ReturnType<typeof createScanner>} scanner
 */
export function scanPaths(paths, scanner) {
  return paths.flatMap((file) => pathFindings(file, scanPath(file, scanner)));
}

/** Bytes of a file git looks at for a NUL before it calls the file binary. */
const BINARY_SNIFF_BYTES = 8000;

/**
 * The findings in whole files: each path, and every line of each text file.
 * A binary file's contents are skipped. Throws, naming the file, for one that
 * cannot be read.
 *
 * @param {string[]} files
 * @param {ReturnType<typeof createScanner>} scanner
 */
export function scanFiles(files, scanner) {
  return files.flatMap((file) => {
    let bytes;
    try {
      bytes = readFileSync(file);
    } catch (error) {
      throw new Error(`cannot read ${file}: ${error.message}`, {
        cause: error,
      });
    }
    const scannedPath = scanPath(file, scanner);
    const { shown } = scannedPath;
    const findings = pathFindings(file, scannedPath);
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return findings;
    bytes
      .toString('utf8')
      .split('\n')
      .forEach((text, index) => {
        for (const { rule, masked } of distinct(scanner.scanLine(text))) {
          findings.push({ file, shown, line: index + 1, rule, masked });
        }
      });
    return findings;
  });
}

/** Whether git is replaying commits that already exist (see the header's limits). */
function isReplaying() {
  // A relative answer (`.git`) is relative to this folder, the one git ran in.
  const gitDir = git(['rev-parse', '--git-dir'], process.env).trim();
  return REPLAY_MARKERS.some((marker) => existsSync(path.join(gitDir, marker)));
}

/**
 * The findings in what is staged: the added lines, then the added file names.
 * None while git replays commits. Throws on a git call that fails.
 *
 * @param {ReturnType<typeof createScanner>} scanner
 */
export function scanStaged(scanner) {
  if (isReplaying()) return [];
  const diff = git(DIFF_ARGS, process.env);
  const names = git(NAME_ARGS, process.env).split('\0').filter(Boolean);
  return [...scanDiff(diff, scanner), ...scanPaths(names, scanner)];
}

// --- The command ----------------------------------------------------------

const WHAT = { A: 'home-folder path', B: 'Claude Code transcript id' };

/** The report of a block: one line a finding, at most MAX_SHOWN of them. */
function report(findings) {
  const count = findings.length;
  const lines = [
    `private-content: commit blocked, ${count} private value${count === 1 ? '' : 's'} found:`,
    ...findings
      .slice(0, MAX_SHOWN)
      .map(({ line, rule, masked, shown }) =>
        line === null
          ? `  ${shown}  rule ${rule}: ${WHAT[rule]} (${masked}), in the file name`
          : `  ${shown}:${line}  rule ${rule}: ${WHAT[rule]} (${masked})`,
      ),
  ];
  if (count > MAX_SHOWN) lines.push(`  ... and ${count - MAX_SHOWN} more`);
  lines.push('Use made-up names and ids, then commit again.');
  return lines.join('\n');
}

/**
 * Run the check for `argv` (the arguments after the script name); returns the
 * exit code. Prints nothing when it passes.
 *
 * @param {string[]} argv
 * @returns {number}
 */
export function main(argv) {
  const filesMode = argv[0] === '--files';
  const files = filesMode ? argv.slice(1) : [];
  if ((filesMode && files.length === 0) || (!filesMode && argv.length > 0)) {
    process.stderr.write(`private-content: ${USAGE}\n`);
    return 1;
  }
  try {
    const scanner = createScanner();
    const findings = filesMode
      ? scanFiles(files, scanner)
      : scanStaged(scanner);
    if (findings.length === 0) return 0;
    process.stderr.write(`${report(findings)}\n`);
    return 1;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `private-content: commit blocked, the check failed: ${reason}\n`,
    );
    return 1;
  }
}

/** Whether node started this file, and not a test or another module. */
function isEntryPoint() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return (
      realpathSync.native(entry) ===
      realpathSync.native(fileURLToPath(import.meta.url))
    );
  } catch {
    // Fail closed: a run that cannot tell blocks loudly instead of passing quietly.
    return true;
  }
}

if (isEntryPoint()) process.exitCode = main(process.argv.slice(2));
