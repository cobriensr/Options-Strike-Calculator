/**
 * The private-content guard: blocks a commit that adds the current user's
 * home-folder path (Rule A) or a Claude Code session or agent id that names a
 * transcript on this machine (Rule B). The repo is public and the `.claude/`
 * tooling is (or will be) tracked in it, so one pasted path or id would publish
 * it for good. A push is also refused for a file that the repo's own
 * `.gitignore` rules match (Rule C, push mode only): only `git add -f` gets one
 * into a commit, and what a push sends is public.
 *
 *   node scripts/_lib/private-content.mjs               scan the staged diff
 *   node scripts/_lib/private-content.mjs --files <p>…  scan whole files
 *   node scripts/_lib/private-content.mjs --push <r>    scan what a push sends
 *
 * .githooks/pre-commit runs the first form, for every commit, from the root of
 * the repository being committed. `--files` scans every line of the files it is
 * given, for a tree that is not staged yet. `--push <remote>` reads git's
 * pre-push ref lines on stdin and scans the commits the push would send (see
 * "The push scan" below); .githooks/private-content-push.sh runs it, as a
 * config hook registered once per clone (scripts/README.md, "Push scan setup").
 * Nothing is printed when the check passes. A block prints the file, line and
 * rule, with the matched name or id masked, and exits 1. There is no bypass
 * flag, and the check fails closed: a git call that fails, a folder it cannot
 * read or any other exception blocks the commit or the push, with the reason
 * on stderr.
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
 * The push scan (`--push <remote>`). Git feeds a pre-push hook one line a ref,
 * `<local ref> <local sha> <remote ref> <remote sha>`, and the remote's name as
 * its first argument. For each ref that is not a delete, it scans the commits
 * the push would send: `git rev-list <local sha> ^<remote sha> --not
 * --remotes=<remote>`, where `^<remote sha>` is there only when that commit
 * exists here. What the remote already has is left out, so a rebased and
 * force-pushed branch does not re-scan main's public history. For every commit
 * in that set, merges included, it scans:
 *  - the added lines, from `git log -p` with `--diff-merges=remerge`. A merge
 *    then shows only what the merge itself did (a conflict resolved by hand,
 *    edits made during the merge), not what the other side gained since the
 *    branch point: those commits are scanned on their own, when they are in the
 *    set, and a leak that main published before this guard would otherwise
 *    block every later merge. Git's docs say that output may change. What the
 *    scan checks of it is the framing only: the NUL-separated records group in
 *    threes with a full sha for each id, the commits listed are the commits
 *    `git rev-list` named, and the name list has its shape. A diff line it does
 *    not know it skips without a word (parseAddedLines), so the merge cases of
 *    private-content.hook.test.mjs are the canary: they run with the scripts
 *    tests on a git that has config hooks (2.54 or later), and fail first if a
 *    git release changes what a merge prints.
 *  - the added, copied and renamed file names, from a second `git log
 *    --name-only -z` call: a patch has no `+++` line for an empty file, a
 *    binary file or a pure rename.
 *  - the message, every line.
 * A commit that adds a leak and a later one that removes it are both in the
 * set, so the leak blocks: history is public too. The push is blocked, not
 * scanned, when `<remote>` is no configured remote (a URL), has no
 * remote-tracking branch here (never fetched, or empty), when a pushed ref
 * points at no commit (a tree or a blob, or a tag on one: rev-list would list
 * nothing and the push would pass unread), or when the set holds an octopus
 * merge, which remerge skips. A block prints each finding as `<short
 * sha> <file>:<line>` or `<short sha> (message):<line>`, then what to change:
 * amend, when only the last commit is affected, else `git reset --soft <sha>`
 * with the id of the commit the push starts from (never a ref name: another
 * session's push can move origin/main, and a reset to the name could then undo
 * that work). Both act on the checked-out branch, so when the pushed ref is
 * another branch, a tag or a commit expression, the remedy first says what to
 * check out (the branch) or create (a branch on the commit).
 *
 * Rule C, the ignored file (ignored-adds.mjs does the git work; its header says
 * which rules count and what they depend on). It refuses a push whose commits
 * add a file that the `.gitignore` files of the pushed tip match, in two
 * checks that share one question to git:
 *  - each commit's added, copied and renamed names (the name call above), so a
 *    file added and deleted inside one push is still refused: the commit that
 *    adds it is published;
 *  - the net change, the files the tip has and the merge base of the tip and
 *    the remote's old commit lacks, for the one case a commit's own names
 *    cannot show: a merge that keeps a file the other side deleted. For a new
 *    ref the base is the merge base with `<remote>/main`, and when the
 *    histories share nothing, the empty tree.
 * A file that is only modified is on neither list, so a tracked file that a
 * rule matches can still change. A name that a commit adds but the base already
 * holds (a tracked file that the push deletes and adds back) is dropped before
 * the rules are asked, for the same reason. A push with no new commits
 * publishes no new content and gets no rule C finding. A failure of rule C's
 * git calls, in a temporary folder or in an answer it cannot read, refuses the
 * push and says so. The finding is printed as `<short sha> <file>  rule C:
 * ignored by <.gitignore> (<pattern>)`; the remedy first keeps the file private
 * (take it out of the commits), then, by kind of rule, says to opt it in with a
 * `!` rule in the same push, or, where a folder above it is excluded and no `!`
 * rule can reach it, to move it or rewrite the rules. The reset it advises
 * starts from the same base as the net check (`netBase`).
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
 *    resolved, or at a rebase edit stop. The push scan reads both when they
 *    are pushed from a clone where it is registered: a merge through its
 *    remerge diff, a rebased commit like any other.
 *  - A commit made where this script is absent (a branch cut before it landed)
 *    or with the hooks skipped is never checked at commit time, and a clean
 *    merge, rebase or cherry-pick that brings it in does not run pre-commit.
 *    The push scan checks it when it is pushed from a clone where the scan is
 *    registered, from any worktree. A push made with the hooks skipped is not
 *    checked.
 *  - Commit messages are not scanned at commit time: pre-commit cannot see
 *    them. The push scan reads them.
 *  - A clone without the push scan's setup lines, or with a git older than
 *    2.54, is not scanned on push; pre-commit says so when it is not set up.
 *  - Annotated tag messages are not scanned. The commits a tag points at are.
 *  - A push to a URL, to a remote never fetched or to a remote with no
 *    branches, a push of a ref that points at a tree or a blob (or a tag on
 *    one), and a push whose set holds an octopus merge, are blocked, not
 *    scanned.
 *  - A file with a NUL past its first 8000 bytes (git calls it text) makes the
 *    log unreadable: the push is blocked, with the advice to mark the file
 *    `binary` in .gitattributes, which also means its content is not read.
 *  - Merges are read through git's remerge diff. A change in which file names
 *    a merge lists would only narrow what the push scan sees.
 *  - Rule C matches a path as a file, with the rules of the pushed tip alone,
 *    and case-sensitively (ignored-adds.mjs lists its other limits). A file
 *    that is public already passes though a rule matches it: only the files a
 *    push adds are checked. Its net check can refuse a file that `origin/main`
 *    gained since the fork point when a rebased branch is force-pushed to its
 *    own remote branch (the base is then the old fork point): that errs toward
 *    refusing.
 *  - A file that only the net change shows is reported at the tip, and the
 *    amend clears it there. An earlier merge in the same push can still hold
 *    it: its content is already on the remote, or is a change to a tracked
 *    file, which rule C passes.
 *  - A new ref cut from a remote branch other than main: the net check compares
 *    against the merge base with `<remote>/main` (netBase). So a file that is
 *    public on `<remote>/<other>` and that a rule matches shows as net-added,
 *    and is refused. It errs toward refusing.
 *  - A new ref, or a remote commit this clone has not fetched, pushed to a
 *    remote that has tracking refs but no `<remote>/main`: netBase finds no base
 *    to compare with, so the push is refused with "the check failed: ... Not a
 *    valid object name" and no remedy. Before rule C that push was scanned. A
 *    fetch that brings in `<remote>/main` clears it.
 *
 * Node builtins, git-run.mjs and ignored-adds.mjs only: the hook runs this in
 * worktrees with no node_modules, and the push scan from a temporary copy of
 * the files on SCAN_FILES in .githooks/private-content-push.sh.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, GitError, hasCommit } from './git-run.mjs';
import {
  basePaths,
  EMPTY_TREE,
  ignoredPaths,
  netAddedPaths,
  netBase,
} from './ignored-adds.mjs';

/** How many findings a block lists before it says how many more there were. */
const MAX_SHOWN = 50;

/** An error's message, or the text of a thrown value that is no Error. */
const messageOf = (error) =>
  error instanceof Error ? error.message : String(error);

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

/**
 * The push scan's log call: each commit as NUL, id, NUL, message, NUL, then its
 * diff. A message cannot hold NUL, so a message line that looks like a diff
 * header cannot end the message early. `-M` pins rename detection whatever
 * `diff.renames` says (a renamed file would show its whole text as added), and
 * `--irreversible-delete` drops the text of deleted files, which add nothing.
 * Every option is on the command line, as in DIFF_ARGS. `--no-replace-objects`
 * (a global option, so before the subcommand) keeps git from reading a
 * `refs/replace/*` replacement for a pushed commit: pack-objects sends the
 * objects as they are, and the scan has to read the same ones. The same holds
 * for the name call and the rev-list call.
 */
const PUSH_LOG_ARGS = [
  '--no-replace-objects',
  '-c',
  'core.quotePath=false',
  '-c',
  'log.showRoot=true',
  'log',
  '--no-show-signature',
  '-p',
  '-U0',
  '-M',
  '--irreversible-delete',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--diff-merges=remerge',
  '--format=%x00%H%x00%B%x00',
];

/**
 * The push scan's name call: each commit as a SOH and its id, a NUL, a
 * newline, then its added, copied and renamed names, each ended by a NUL.
 */
const PUSH_NAME_ARGS = [
  '--no-replace-objects',
  '-c',
  'core.quotePath=false',
  '-c',
  'log.showRoot=true',
  'log',
  '--no-show-signature',
  '--name-only',
  '-z',
  '--diff-filter=ACR',
  '-M',
  '--diff-merges=remerge',
  '--format=%x01%H',
];

const USAGE =
  'usage: node scripts/_lib/private-content.mjs [--files <path>... | --push <remote>]';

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
 * The findings in every line of `text`, as `{ file, shown, line, rule, masked }`
 * with `file` and `shown` as given (`line` counts from 1).
 */
function scanLines(text, file, shown, scanner) {
  return text.split('\n').flatMap((lineText, index) =>
    distinct(scanner.scanLine(lineText)).map(({ rule, masked }) => ({
      file,
      shown,
      line: index + 1,
      rule,
      masked,
    })),
  );
}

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
    const findings = pathFindings(file, scannedPath);
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return findings;
    return [
      ...findings,
      ...scanLines(bytes.toString('utf8'), file, scannedPath.shown, scanner),
    ];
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

// --- The push scan --------------------------------------------------------

/** A full object id, as git prints it in a pre-push line and in the log. */
const OBJECT_ID = /^[0-9a-f]{40}$/;

/** The id git writes for "no object": a ref that is new, or one being deleted. */
const isZeroId = (id) => /^0{40}$/.test(id);

/** What a commit message is called in a finding, where a file name would be. */
const MESSAGE = '(message)';

/** What the name call prints before each commit id: a SOH (%x01 in PUSH_NAME_ARGS). */
const NAME_MARK = '\u0001';

/**
 * The refs of a push, from git's pre-push stdin: one line a ref, `<local ref>
 * <local sha> <remote ref> <remote sha>`. The local ref is what was typed, so
 * it can hold spaces (`main@{2 hours ago}`); the last three fields are the
 * rest. Throws on a line that does not have that shape.
 *
 * @param {string} stdinText
 * @returns {Array<{ localRef: string, localSha: string, remoteRef: string, remoteSha: string }>}
 */
export function parsePushRefs(stdinText) {
  const refs = [];
  for (const line of stdinText.split(/\r?\n/)) {
    if (line === '') continue;
    const fields = line.split(' ');
    const [localSha, remoteRef, remoteSha] = fields.slice(-3);
    if (
      fields.length < 4 ||
      !OBJECT_ID.test(localSha) ||
      !OBJECT_ID.test(remoteSha)
    ) {
      throw new Error(`unexpected pre-push line (${fields.length} fields)`);
    }
    refs.push({
      localRef: fields.slice(0, -3).join(' '),
      localSha,
      remoteRef,
      remoteSha,
    });
  }
  return refs;
}

/**
 * What to do about a log the scan cannot read when a file holds a NUL: git
 * reads a file as text unless a NUL is among its first 8000 bytes, so one with
 * a NUL later puts NULs in the diff, and the person who pushes would have no
 * way to act on "the fields do not group in threes".
 */
const NUL_ADVICE =
  'A file in the push probably holds a NUL byte past its first 8000 bytes: mark it `binary` (or `-diff`) in .gitattributes, then push again.';

/** The error for a log that is not the shape this scan reads: it blocks. */
const unrecognizedLog = (why, advice = '') =>
  new Error(
    advice === ''
      ? `unrecognized git log output: ${why}`
      : `unrecognized git log output: ${why}. ${advice}`,
  );

/**
 * The commits of the log call (PUSH_LOG_ARGS), as `{ sha, message, diff }`.
 * Each commit is NUL, id, NUL, message, NUL and the diff, so the output splits
 * on NUL into a leading empty field and groups of three. A file whose first NUL
 * comes after the 8000 bytes git looks at can still put NULs in a diff; they
 * shift the groups, and the parser blocks when the fields do not group in
 * threes or an id field is not a full sha, saying what to do about such a file
 * (NUL_ADVICE). Throws on any other shape.
 *
 * @param {string} text
 * @returns {Array<{ sha: string, message: string, diff: string }>}
 */
export function parsePushLog(text) {
  if (text === '') return [];
  const parts = text.split('\0');
  if (parts[0] !== '') throw unrecognizedLog('text before the first commit');
  if ((parts.length - 1) % 3 !== 0) {
    throw unrecognizedLog('the fields do not group in threes', NUL_ADVICE);
  }
  const commits = [];
  for (let at = 1; at < parts.length; at += 3) {
    const [sha, message, diff] = parts.slice(at, at + 3);
    if (!OBJECT_ID.test(sha)) {
      throw unrecognizedLog('a commit id is not a sha', NUL_ADVICE);
    }
    commits.push({ sha, message, diff });
  }
  return commits;
}

/**
 * The names of the name call (PUSH_NAME_ARGS), by commit id: each commit is a
 * SOH and its id, a NUL, then the names each ended by a NUL, the first after
 * the newline git prints. A commit with no names does not appear. Throws on a
 * shape it does not know.
 *
 * @param {string} text
 * @returns {Map<string, string[]>}
 */
export function parsePushNames(text) {
  const names = new Map();
  let current;
  let afterRecord = false;
  for (const token of text.split('\0')) {
    if (token.startsWith(NAME_MARK) && OBJECT_ID.test(token.slice(1))) {
      current = [];
      names.set(token.slice(1), current);
      afterRecord = true;
      continue;
    }
    if (token === '') continue;
    if (current === undefined)
      throw unrecognizedLog('a name before any commit');
    let name = token;
    if (afterRecord) {
      if (!name.startsWith('\n')) {
        throw unrecognizedLog('no newline before the first name');
      }
      name = name.slice(1);
      afterRecord = false;
    }
    if (name !== '') current.push(name);
  }
  for (const [id, list] of names) if (list.length === 0) names.delete(id);
  return names;
}

/**
 * Why `remote` cannot be scanned against, with what to do; undefined when it
 * can. The scan needs to know what the remote already has, and it learns that
 * from the remote-tracking refs of a configured remote. The reason never
 * repeats the name: a URL can hold a password.
 *
 * @param {string} remote
 * @returns {{ reason: string, remedy: string } | undefined}
 */
function remoteProblem(remote) {
  const configured = git(['remote'], process.env).split(/\r?\n/);
  if (!configured.includes(remote)) {
    return {
      reason:
        'the push was given a URL, or a name that is not a configured remote, so the scan cannot tell which commits are already public.',
      remedy:
        'Push through a configured remote instead (git remote lists them), for example git push origin <branch>.',
    };
  }
  const tracking = git(
    [
      'for-each-ref',
      '--count=1',
      '--format=%(refname)',
      `refs/remotes/${remote}`,
    ],
    process.env,
  );
  if (tracking.trim() === '') {
    return {
      reason: `${remote} has no remote-tracking branch in this clone (never fetched, or empty), so the scan cannot tell which commits are already public.`,
      remedy: `Run git fetch ${remote} first, then push again.`,
    };
  }
  return undefined;
}

const MADE_UP = 'with made-up names and ids';

const BRANCH_PREFIX = 'refs/heads/';

/**
 * The full name of the checked-out branch; '' for a detached HEAD (git exits 1
 * for it, a GitError here) and when git cannot say: the remedy is advice, so
 * that never hides the findings.
 */
function checkedOutRef() {
  try {
    return git(['symbolic-ref', '--quiet', 'HEAD'], process.env).trim();
  } catch (error) {
    if (error instanceof GitError) return '';
    throw error;
  }
}

/**
 * What to do before the advice of pushRemedy when the pushed ref is not what
 * is checked out: `git commit --amend` and `git reset --soft` act on the
 * checked-out branch, so after `git push origin topic` from main, or a push of
 * a tag or of `HEAD~2:refs/heads/x`, they would rewrite the wrong commits.
 * '' when the pushed ref is HEAD or the checked-out branch. The ref name is
 * what the pre-push line holds, as for the remote ref in the report.
 */
function checkoutStep(localRef, localSha) {
  if (localRef === 'HEAD' || localRef === checkedOutRef()) return '';
  if (localRef.startsWith(BRANCH_PREFIX)) {
    const branch = localRef.slice(BRANCH_PREFIX.length);
    return `These commits are on ${branch}, not on the checked-out branch: run git switch ${branch} first. `;
  }
  return `These commits are ${localRef}, not a checked-out branch: put a branch on them first (git switch -c <new-branch> ${localSha}). `;
}

/** How many ignored files a remedy names one by one, before it says how many there are. */
const MAX_NAMED = 5;

/**
 * A file name as one shell word, as it is when it needs no quoting. A name that
 * starts with `-` gets `./` in front, or `git rm --cached` would read it as an
 * option.
 */
const shellWord = (name) => {
  const word = name.startsWith('-') ? `./${name}` : name;
  return /^[\w@%+=:,./-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", "'\\''")}'`;
};

/**
 * The command that takes the rule C files out of the index, by the names a
 * report prints (`shown`: a file named after a real id is never spelled out), or
 * how many there are when the list would be long.
 */
function removeFromIndex(ignored) {
  const files = [...new Set(ignored.map(({ shown }) => shown))];
  return files.length <= MAX_NAMED
    ? `git rm --cached ${files.map(shellWord).join(' ')}`
    : `git rm --cached for each of the ${files.length} ignored files`;
}

/**
 * Rule C's last two remedies, after the one that keeps the file private: for a
 * file that a file-pattern rule excludes, a `!` rule in the same push, and for
 * one under an excluded folder, where no `!` rule can reach it, moving it or
 * rewriting the rules. Each only when a finding needs it.
 */
const RE_INCLUDE_ADVICE =
  'If a file really belongs in the repo and a file-pattern rule (such as **/*.parquet) matches it, add a ! rule for it below the rule that matches it, in the same push.';
const FOLDER_ADVICE =
  'A file in an excluded folder cannot be re-included by a ! rule, because git does not look inside an excluded folder: move the file out of the folder, or rewrite the rules so that no folder above it is excluded. `dir/*` plus `!dir/file` re-includes a file one level down; each level below that needs its own `!dir/sub/` and `dir/sub/*`.';

/**
 * The advice that follows the rewrite, one line each: rule C's `!` rule and
 * folder advice; '' for no rule C finding.
 */
function ignoredAdvice(ignored) {
  return [
    ...(ignored.some(({ folderRule }) => !folderRule)
      ? [RE_INCLUDE_ADVICE]
      : []),
    ...(ignored.some(({ folderRule }) => folderRule) ? [FOLDER_ADVICE] : []),
  ]
    .map((text) => `\n${text}`)
    .join('');
}

/**
 * How to rewrite the commits: amend when only the last one is affected, else
 * reset to the commit the push starts from (`base`, by id; '' when the push
 * shares no commit with the remote) and commit again. A private value (rule A
 * or B) is changed ahead of the
 * commit, a rule C file is taken out of the index first.
 */
function rewriteAdvice({ ignored, hasPrivate, tipOnly, base }) {
  const removal = ignored.length === 0 ? '' : removeFromIndex(ignored);
  const madeUp = hasPrivate ? ` ${MADE_UP}` : '';
  if (tipOnly) {
    if (!hasPrivate) {
      return `Only the last commit is affected: ${removal}, then git commit --amend --no-edit, then push again.`;
    }
    const first = removal === '' ? '' : `${removal}, then `;
    return `Only the last commit is affected: ${first}amend it (git commit --amend)${madeUp}, then push again.`;
  }
  const reset =
    base === ''
      ? 'git reset --soft to the last commit the remote already has'
      : `git reset --soft ${base}`;
  // The reset puts the tip's files in the index: one that a later commit of the
  // push deleted is not there to remove.
  const remove =
    removal === ''
      ? ''
      : `${removal} (leave out a file that the last commit no longer has), then `;
  const pushAgain = base === '' ? '.' : ', then push again.';
  const notEnough =
    removal === ''
      ? ''
      : ' A later commit that deletes the file is not enough: the commit that adds it is still published.';
  return `Change those commits before pushing: ${reset}, then ${remove}commit again${madeUp}${pushAgain}${notEnough}`;
}

/**
 * What to change, for the findings of one ref. `baseId` is the commit the push
 * starts from, as `netBase` gave it: the empty tree stands for "no common
 * commit", and the advice then names no id.
 */
function pushRemedy({ findings, tip, localRef, localSha, baseId }) {
  const step = checkoutStep(localRef, localSha);
  const ignored = findings.filter(({ rule }) => rule === 'C');
  const tipOnly = findings.every(({ sha }) => sha === tip);
  const base = tipOnly || baseId === EMPTY_TREE ? '' : baseId;
  return `${step}${rewriteAdvice({
    ignored,
    hasPrivate: ignored.length < findings.length,
    tipOnly,
    base,
  })}${ignoredAdvice(ignored)}`;
}

/**
 * The commits one ref of the push sends: the pushed tip first.
 *
 * @returns {{ listed: string[][], range: string[], remoteHere: boolean }}
 */
function pushedCommits(remote, { localSha, remoteSha }) {
  const remoteHere = !isZeroId(remoteSha) && hasCommit(remoteSha, process.env);
  // `^<remote sha>` goes before --not, which flips every ^ after it.
  const range = [
    localSha,
    ...(remoteHere ? [`^${remoteSha}`] : []),
    '--not',
    `--remotes=${remote}`,
    '--',
  ];
  const listed = git(
    ['--no-replace-objects', 'rev-list', '--topo-order', '--parents', ...range],
    process.env,
  )
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((line) => line.split(' '));
  return { listed, range, remoteHere };
}

/**
 * The names a push's commits add, copy or rename to (PUSH_NAME_ARGS), by commit
 * id: the name call of `scanPushedRef`, which rule C reads too.
 *
 * @param {string[]} range What follows PUSH_NAME_ARGS: the tip, `^<remote sha>`,
 *   `--not --remotes=<remote>` and `--`, as `pushedCommits` builds it.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Map<string, string[]>}
 */
export function pushedNames(range, env) {
  return parsePushNames(git([...PUSH_NAME_ARGS, ...range], env));
}

/** `text` with what the scanner finds in it masked: a path or a rule can hold an id. */
const maskedWith = (text, scanner) => maskedText(text, scanner.scanLine(text));

/**
 * The rule C findings of a push, as `{ sha, file, shown, line: null, rule: 'C',
 * masked, source, folderRule }`: a file that the `.gitignore` files of the
 * pushed tip match. `masked` is the matching pattern and `source` the
 * `.gitignore` it is in, both as `shown` is: with a transcript id masked, so a
 * report never prints one. `folderRule` is true when no `!` rule could
 * re-include the file, because a folder above it is excluded. Two kinds:
 *  - one for each commit that adds the file (an added, copied or renamed name
 *    in `names`, so a file added and deleted in one push is still found: that
 *    commit is published);
 *  - one for each file the tip has and `base` lacks (`netAddedPaths`) that no
 *    commit's finding names, at the tip: a merge that keeps a file the other
 *    side deleted adds nothing per commit, and the tip still holds it.
 * A modified file is on neither list, so a file that is public already can
 * change.
 *
 * A name that a commit adds but `base` holds is no add: the file is tracked
 * already, and the push deleted it and added it back. It is dropped before the
 * rules are asked (`basePaths`, read only when a commit adds a name). A file
 * that the base lacks stays, though a later commit deletes it again; so does a
 * rename into an ignored path whose new name the base lacks. A name that holds
 * U+FFFD stays, whatever the base holds: two different invalid names decode to
 * the same text. The net list needs no such filter: the base lacks every file
 * on it.
 *
 * One `ignoredPaths` call, over every candidate once, and none when there are
 * none. Throws what `netAddedPaths`, `basePaths` and `ignoredPaths` throw: the
 * caller must refuse the push on any throw.
 *
 * @param {object} push
 * @param {Map<string, string[]>} push.names `pushedNames` of the commits sent.
 * @param {string} push.tip The pushed tip, by id.
 * @param {string} push.base What `netBase` gives for this push.
 * @param {NodeJS.ProcessEnv} push.env
 * @param {ReturnType<typeof createScanner>} push.scanner
 */
export function ruleCFindings({ names, tip, base, env, scanner }) {
  const netAdded = netAddedPaths(base, tip, env);
  const added = [...new Set([...names.values()].flat())];
  const held = added.length === 0 ? new Set() : basePaths(base, env);
  // A name with U+FFFD is never cleared: git() decodes names as UTF-8, so two
  // different invalid names read the same text, and the base holding one proves
  // nothing about the other.
  const candidates = [
    ...new Set([
      ...added.filter((file) => file.includes('�') || !held.has(file)),
      ...netAdded,
    ]),
  ];
  if (candidates.length === 0) return [];
  const hits = new Map(
    ignoredPaths(tip, candidates, env).map((hit) => [hit.path, hit]),
  );
  const finding = (sha, { path: file, pattern, source, folderRule }) => ({
    sha,
    file,
    shown: scanPath(file, scanner).shown,
    line: null,
    rule: 'C',
    masked: maskedWith(pattern, scanner),
    source: maskedWith(source, scanner),
    folderRule,
  });
  const addedByCommit = [...names].flatMap(([sha, files]) =>
    [...new Set(files)].flatMap((file) =>
      hits.has(file) ? [finding(sha, hits.get(file))] : [],
    ),
  );
  const named = new Set(addedByCommit.map(({ file }) => file));
  const netOnly = netAdded.flatMap((file) =>
    hits.has(file) && !named.has(file) ? [finding(tip, hits.get(file))] : [],
  );
  return [...addedByCommit, ...netOnly];
}

/**
 * Rule C for one ref, with the base `netBase` gives, which is also the commit
 * the remedy resets to (`baseId`). A failure of any kind (a git call, a
 * temporary folder that cannot be made, an answer it cannot read) is rethrown
 * naming rule C: the push is refused before any remedy is built, and the
 * reason says which check could not run.
 *
 * @returns {{ findings: object[], baseId: string }}
 */
function pushRuleC({
  remote,
  localSha,
  remoteSha,
  remoteHere,
  tip,
  names,
  scanner,
}) {
  try {
    const baseId = netBase(
      remote,
      localSha,
      remoteHere ? remoteSha : null,
      process.env,
    );
    return {
      findings: ruleCFindings({
        names,
        tip,
        base: baseId,
        env: process.env,
        scanner,
      }),
      baseId,
    };
  } catch (error) {
    throw new Error(
      `rule C (a pushed file that .gitignore matches) could not be checked: ${messageOf(error)}`,
      { cause: error },
    );
  }
}

/** The findings in one ref of the push, as a list of blocks (none when it is clean). */
function scanPushedRef(remote, ref, scanner) {
  const { localRef, localSha, remoteRef, remoteSha } = ref;
  // rev-list prints nothing, and exits 0, for a tree, a blob or a tag on one:
  // the push would pass with its content unread. `^{commit}` peels a tag on a
  // commit, so a normal tag is still scanned.
  if (!hasCommit(localSha, process.env)) {
    return [
      {
        kind: 'problem',
        ref: remoteRef,
        reason: `${remoteRef} would send an object that is not a commit (a tree or a blob, or a tag on one), which the scan cannot read.`,
        remedy: 'Push a commit, or a tag on a commit.',
      },
    ];
  }
  const { listed, range, remoteHere } = pushedCommits(remote, ref);
  if (listed.length === 0) return [];
  // sha plus three parents: git's remerge diff skips an octopus merge.
  if (listed.some((ids) => ids.length > 3)) {
    return [
      {
        kind: 'problem',
        ref: remoteRef,
        reason: `${remoteRef} would send an octopus merge (three or more parents), whose own edits git's remerge diff cannot show, so the scan cannot read it.`,
        remedy: 'Redo that merge as two-parent merges, then push again.',
      },
    ];
  }
  const commits = parsePushLog(git([...PUSH_LOG_ARGS, ...range], process.env));
  const names = pushedNames(range, process.env);
  const expected = new Set(listed.map(([id]) => id));
  if (
    commits.length !== expected.size ||
    [...commits.map(({ sha }) => sha), ...names.keys()].some(
      (id) => !expected.has(id),
    )
  ) {
    throw new Error(
      `git log listed commits that are not the commits git rev-list named. ${NUL_ADVICE}`,
    );
  }
  const [tip] = listed[0];
  const privateFindings = commits.flatMap(({ sha, message, diff }) =>
    [
      ...scanDiff(diff, scanner),
      ...scanPaths(names.get(sha) ?? [], scanner),
      ...scanLines(message, MESSAGE, MESSAGE, scanner),
    ].map((finding) => ({ sha, ...finding })),
  );
  const ruleC = pushRuleC({
    remote,
    localSha,
    remoteSha,
    remoteHere,
    tip,
    names,
    scanner,
  });
  const findings = [...privateFindings, ...ruleC.findings];
  if (findings.length === 0) return [];
  const remedy = pushRemedy({
    findings,
    tip,
    localRef,
    localSha,
    baseId: ruleC.baseId,
  });
  return [{ kind: 'findings', ref: remoteRef, findings, remedy }];
}

/**
 * The blocks for a push: what stops it, in two kinds. `{ kind: 'problem', ref?,
 * reason, remedy }` is a push it cannot scan (a URL, a remote with nothing
 * fetched, an octopus merge, a ref that points at a tree, a blob or a tag on
 * one). `{ kind: 'findings', ref, findings, remedy }` is
 * a ref whose commits hold a private value (rule A or B) or add a file that
 * the ignore rules match (rule C); each finding is `{ sha, file, shown, line,
 * rule, masked }`, and a rule C one also has `source` and `folderRule` (see
 * `ruleCFindings`). None when the push is clean. Throws on a git failure or a
 * line or log it cannot read, and on a failure of rule C's git calls (naming
 * rule C).
 *
 * @param {string} remote The remote's name, git's first argument to the hook.
 * @param {string} stdinText Git's pre-push lines.
 * @param {ReturnType<typeof createScanner>} scanner
 */
export function scanPush(remote, stdinText, scanner) {
  const refs = parsePushRefs(stdinText).filter(
    ({ localSha }) => !isZeroId(localSha),
  );
  if (refs.length === 0) return [];
  const problem = remoteProblem(remote);
  if (problem) return [{ kind: 'problem', ...problem }];
  return refs.flatMap((ref) => scanPushedRef(remote, ref, scanner));
}

// --- The command ----------------------------------------------------------

/** What each rule found: a value (A, B) or the rule that excludes a file (C). */
const WHAT = {
  A: 'home-folder path',
  B: 'Claude Code transcript id',
  C: 'ignored by',
};

/**
 * A finding as one report line, without its indent. A rule C finding names the
 * `.gitignore` and the pattern that exclude the file (`masked` is the pattern).
 */
const describeFinding = ({ line, rule, masked, shown, source }) => {
  if (rule === 'C') return `${shown}  rule C: ${WHAT.C} ${source} (${masked})`;
  return line === null
    ? `${shown}  rule ${rule}: ${WHAT[rule]} (${masked}), in the file name`
    : `${shown}:${line}  rule ${rule}: ${WHAT[rule]} (${masked})`;
};

/** `1 private value`, `2 ignored files` or both: what a push block counts. */
function countFindings(findings) {
  const ignored = findings.filter(({ rule }) => rule === 'C').length;
  const values = findings.length - ignored;
  return [
    ...(values > 0
      ? [`${values} private value${values === 1 ? '' : 's'}`]
      : []),
    ...(ignored > 0
      ? [`${ignored} ignored file${ignored === 1 ? '' : 's'}`]
      : []),
  ].join(' and ');
}

/** `  ... and N more` when the list was cut at MAX_SHOWN, else nothing. */
const moreLines = (count) =>
  count > MAX_SHOWN ? [`  ... and ${count - MAX_SHOWN} more`] : [];

/** The report of a block: one line a finding, at most MAX_SHOWN of them. */
function report(findings) {
  const count = findings.length;
  return [
    `private-content: commit blocked, ${count} private value${count === 1 ? '' : 's'} found:`,
    ...findings
      .slice(0, MAX_SHOWN)
      .map((finding) => `  ${describeFinding(finding)}`),
    ...moreLines(count),
    'Use made-up names and ids, then commit again.',
  ].join('\n');
}

/** The report of one push block, as `scanPush` returns it. */
function pushBlockReport(block) {
  if (block.kind === 'problem') {
    return `private-content: push blocked, ${block.reason}\n${block.remedy}`;
  }
  const count = block.findings.length;
  return [
    `private-content: push blocked, ${countFindings(block.findings)} found in what it sends to ${block.ref}:`,
    ...block.findings
      .slice(0, MAX_SHOWN)
      .map(
        ({ sha, ...finding }) =>
          `  ${sha.slice(0, 10)} ${describeFinding(finding)}`,
      ),
    ...moreLines(count),
    block.remedy,
  ].join('\n');
}

/**
 * What argv asks for: the staged diff, `--files <path>...` or `--push
 * <remote>`; undefined for anything else.
 */
function parseMode(argv) {
  if (argv.length === 0) return { kind: 'staged' };
  if (argv[0] === '--files' && argv.length > 1) {
    return { kind: 'files', files: argv.slice(1) };
  }
  if (argv[0] === '--push' && argv.length === 2 && argv[1] !== '') {
    return { kind: 'push', remote: argv[1] };
  }
  return undefined;
}

/**
 * Run the check for `argv` (the arguments after the script name); returns the
 * exit code. Prints nothing when it passes. `--push` reads git's ref lines from
 * stdin.
 *
 * @param {string[]} argv
 * @returns {number}
 */
export function main(argv) {
  const mode = parseMode(argv);
  if (mode === undefined) {
    process.stderr.write(`private-content: ${USAGE}\n`);
    return 1;
  }
  try {
    const scanner = createScanner();
    if (mode.kind === 'push') {
      const blocks = scanPush(mode.remote, readFileSync(0, 'utf8'), scanner);
      if (blocks.length === 0) return 0;
      process.stderr.write(`${blocks.map(pushBlockReport).join('\n')}\n`);
      return 1;
    }
    const findings =
      mode.kind === 'files'
        ? scanFiles(mode.files, scanner)
        : scanStaged(scanner);
    if (findings.length === 0) return 0;
    process.stderr.write(`${report(findings)}\n`);
    return 1;
  } catch (error) {
    const what = mode.kind === 'push' ? 'push' : 'commit';
    process.stderr.write(
      `private-content: ${what} blocked, the check failed: ${messageOf(error)}\n`,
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
