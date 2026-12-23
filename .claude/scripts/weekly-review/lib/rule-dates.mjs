// The date a rule took effect, as a CT calendar day.
//
// Order of preference, most exact first:
//   1. a date set in the data file (rule.date), with its reason: for a memory file
//      that holds several rules, whose own `modified` date is the latest edit to any
//      of them rather than the day this rule was written;
//   2. a memory file's `modified` frontmatter (top level or under `metadata:`);
//   3. a CLAUDE.md rule: the last commit that touched its lines, from `git log -L`;
//   4. the file's modification time. This is a fallback and is labelled as one: a
//      later touch (a bulk edit, a new link) moves it forward, which only shortens
//      the "since" window.
// Reads only. The memory folder is never written to.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ctDate } from './time.mjs';

const GIT_TIMEOUT_MS = 20_000;

const none = (note) => ({ day: null, source: 'none', fallback: false, note });
const found = (day, source, note = null) => ({
  day,
  source,
  fallback: source === 'mtime',
  note,
});

/** The `modified` value in a memory file's frontmatter, or null. */
function modifiedOf(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (!block) return null;
  const value = /^[ \t]*modified:[ \t]*(\S+)/m.exec(block)?.[1];
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

const mtimeDate = (path, what) =>
  found(
    ctDate(statSync(path).mtimeMs),
    'mtime',
    `fallback: ${what} modification time, not a recorded date; a later touch moves it forward`,
  );

function memoryDate(file, memoryDir) {
  const path = memoryDir ? join(memoryDir, file) : null;
  if (!path || !existsSync(path)) return none(`memory file not found: ${file}`);
  const modified = modifiedOf(readFileSync(path, 'utf8'));
  if (modified !== null) return found(ctDate(modified), 'frontmatter');
  return mtimeDate(
    path,
    `${file} has no usable \`modified\` frontmatter, so its file`,
  );
}

/**
 * The committer date of the newest commit that touched the rule's lines: { day }, or
 * { noMatch } when git ran and the anchor is not in the file, or { failed } with the
 * reason when git itself did not run or did not finish.
 */
function lastCommitDay(repoDir, anchor, lines) {
  try {
    const out = execFileSync(
      'git',
      ['log', '-L', `/${anchor}/,+${lines}:CLAUDE.md`, '--format=%cI', '-s'],
      {
        cwd: repoDir,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const first = out.split('\n').find((l) => l.trim());
    const ms = first ? Date.parse(first.trim()) : Number.NaN;
    return Number.isFinite(ms) ? { day: ctDate(ms) } : { noMatch: true };
  } catch (err) {
    const stderr = String(err?.stderr ?? '');
    if (/No match/.test(stderr)) return { noMatch: true };
    return {
      failed:
        err?.code ??
        stderr
          .split('\n')
          .find((l) => l.trim())
          ?.trim() ??
        err?.message ??
        'unknown error',
    };
  }
}

function claudeMdDate({ anchor, lines = 1 }, repoDir) {
  if (!repoDir)
    return none('no repository given, so CLAUDE.md history was not read');
  const result = lastCommitDay(repoDir, anchor, lines);
  if (result.day) return found(result.day, 'git-log');
  const why = result.failed
    ? `git log -L failed (${result.failed})`
    : 'git log -L found no match for the rule';
  const path = join(repoDir, 'CLAUDE.md');
  if (!existsSync(path))
    return none(`${why}, and CLAUDE.md was not found in the repository`);
  return mtimeDate(path, `${why}, so CLAUDE.md`);
}

/**
 * @returns {{ day: string|null, source: 'data-file'|'frontmatter'|'git-log'|'mtime'|'none', fallback: boolean, note: string|null }}
 */
export function ruleDate(rule, { memoryDir = null, repoDir = null } = {}) {
  if (rule.date) return found(rule.date.value, 'data-file', rule.date.why);
  // A file that cannot be read or stat'ed costs this rule its date, with the reason, not every rule its verdict.
  try {
    const { kind } = rule.source ?? {};
    if (kind === 'memory') return memoryDate(rule.source.file, memoryDir);
    if (kind === 'claude-md') return claudeMdDate(rule.source, repoDir);
    return none(`unknown rule source "${kind}"`);
  } catch (err) {
    return none(
      `could not read the date: ${err?.code ?? err?.message ?? 'unknown error'}`,
    );
  }
}
