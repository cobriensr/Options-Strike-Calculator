// PostToolUse hook on Edit, Write and Bash: tells the session when a project line in the memory index
// (MEMORY.md) has grown past 150 characters after the dash, so it moves the status into the topic file.
// Design: docs/superpowers/specs/2026-12-31-memory-index-hook-design.md.
// Tests: .claude/hooks/tests/memory-index-check.test.mjs.
// Configured in .claude/settings.json as: PostToolUse, matchers Edit, Write and Bash, each with an `if`
// that names MEMORY.md, timeout 30.
//
// A Bash call doesn't say what it changed, so the hook keeps the index's long lines in the temp folder and
// names only the lines that weren't there at the last call: a read finds nothing new.
// It never blocks and never edits the index. It always exits 0; a crash prints nothing.
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const LIMIT = 150;
const LINK = /\]\(([^)]*)\)/g;
// What may stand between a link and the dash that opens its line's text: spaces and a closing `**`.
const DASH = /^\s*(?:\*\*)?\s*\u2014/;

const slashes = (p) => p.replaceAll('\\', '/');

// The index this call may have changed, with forward slashes, or null.
function indexPath(p) {
  if (p.tool_name === 'Edit' || p.tool_name === 'Write') {
    const path = slashes(String(p.tool_input?.file_path));
    return path.endsWith('/memory/MEMORY.md') ? path : null;
  }
  if (p.tool_name === 'Bash') {
    // The project's folder. A subagent's call carries its parent session's transcript path, and its own
    // transcript would sit deeper in the same folder.
    const project = /^.*\/projects\/[^/]+(?=\/)/.exec(
      slashes(String(p.transcript_path)),
    );
    return project ? `${project[0]}/memory/MEMORY.md` : null;
  }
  return null;
}

// A project line's slug and the length of its text, or null for any other line. The text follows the first
// dash that comes right after one of the links, else the first link, so a dash in a title or late in the
// status doesn't move the start.
function projectLine(line) {
  if (!line.startsWith('- ')) return null;
  const links = [...line.matchAll(LINK)].map((m) => ({
    title: line.slice(line.lastIndexOf('[', m.index) + 1, m.index),
    note: m[1].split('/').at(-1),
    end: m.index + m[0].length,
  }));
  const project = links.find((l) => /^project_.*\.md$/.test(l.note));
  // A line that also links a feedback note holds the owner's rule.
  if (!project || links.some((l) => /^feedback_.*\.md$/.test(l.note)))
    return null;
  let text = line.slice(links[0].end);
  for (const { end } of links) {
    const dash = DASH.exec(line.slice(end));
    if (dash) {
      text = line.slice(end + dash[0].length);
      break;
    }
  }
  // Spread counts code points, where .length counts UTF-16 units.
  return { line, slug: project.title, length: [...text.trim()].length };
}

const longLines = (index) =>
  readFileSync(index, 'utf8')
    .split(/\r?\n/)
    .map(projectLine)
    .filter((p) => p && p.length > LIMIT);

// One file for each index, named by a hash of its path (a file name, not a security hash). The path is
// lower-cased first, since Windows sends one path in either case.
function snapshotPath(index) {
  const key = createHash('sha1').update(index.toLowerCase()).digest('hex');
  return join(tmpdir(), 'claude-memory-index', `${key.slice(0, 12)}.json`);
}

// The long lines at the last call. Null when there is no snapshot or it can't be used: it is then
// replaced, because a damaged one left in place would silence the hook for good.
function readSnapshot(file) {
  try {
    const lines = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(lines) ? new Set(lines) : null;
  } catch {
    return null;
  }
}

// Written beside and renamed over, so a reader never sees half a file. A failed save is dropped, and the
// next call compares with the old snapshot.
function saveSnapshot(file, lines) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temporary, JSON.stringify(lines));
    renameSync(temporary, file);
  } catch {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // the folder itself can't be used
    }
  }
}

function message(lines) {
  const one = lines.length === 1;
  const names = lines.map((l) => `${l.slug} (${l.length})`).join(', ');
  return [
    `MEMORY.md: ${lines.length} project ${one ? 'line is' : 'lines are'} now over ${LIMIT} characters after the dash: ${names}.`,
    `If ${one ? 'it' : 'one'} is your project's, move the status into its topic file and rewrite the line as a short pointer: what's open, what waits on the owner, or a warning.`,
    "Replace the text, don't add to it.",
    `If another session owns ${one ? 'it' : 'one'}, leave it.`,
  ].join(' ');
}

function reminder(raw) {
  if (!raw.includes('MEMORY.md')) return null; // most calls that start the hook end here
  const index = indexPath(JSON.parse(raw));
  if (!index) return null;
  const long = longLines(index);
  const snapshot = snapshotPath(index);
  const seen = readSnapshot(snapshot);
  saveSnapshot(
    snapshot,
    long.map((l) => l.line),
  );
  const fresh = seen ? long.filter((l) => !seen.has(l.line)) : [];
  return fresh.length > 0 ? message(fresh) : null;
}

try {
  const text = reminder(readFileSync(0, 'utf8'));
  if (text) {
    process.stdout.write(
      `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } })}\n`,
    );
  }
} catch {
  // a hook must never break the tool call it follows
}
