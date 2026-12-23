// Diff text for a proposal. Pure string work: nothing in here reads or writes a
// file, so a proposal can show a change without making it.

const toLines = (text) =>
  String(text).replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');

/** A diff that adds a whole file. */
export function newFileDiff(path, text) {
  const body = toLines(text);
  if (body.length === 1 && body[0] === '')
    throw new Error(`nothing to add to ${path}`);
  return [
    `--- /dev/null`,
    `+++ b/${path}`,
    `@@ -0,0 +1,${body.length} @@`,
    ...body.map((l) => `+${l}`),
  ].join('\n');
}

/** The first line of `text` that `re` matches, as { line (1-based), text }, or null. Used to see whether a rule is already written down. */
export function findLine(text, re) {
  if (typeof text !== 'string' || !re) return null;
  const lines = toLines(text);
  const i = lines.findIndex((l) => re.test(l));
  return i < 0 ? null : { line: i + 1, text: lines[i].trim() };
}

/**
 * A diff that replaces `count` lines, starting at the first line `find` matches, with
 * `replacement`. When the text was not read, or nothing matches, the hunk shows
 * `fallbackContext` (what the data file says the rule is) as the line to change
 * and says so; `placed` tells which.
 */
export function rewriteDiff({
  path,
  text,
  find,
  count = 1,
  replacement,
  fallbackContext,
}) {
  const head = [`--- a/${path}`, `+++ b/${path}`];
  const hit = findLine(text, find);
  if (!hit) {
    const why =
      typeof text === 'string'
        ? 'the rule was not found in the file; the line below is how the data file states it'
        : 'file not read; the line below is how the data file states it';
    return {
      diff: [
        ...head,
        `@@ ${why} @@`,
        ` ${fallbackContext}`,
        `+${replacement}`,
      ].join('\n'),
      placed: false,
    };
  }
  const old = toLines(text).slice(hit.line - 1, hit.line - 1 + count);
  return {
    diff: [
      ...head,
      `@@ -${hit.line},${old.length} +${hit.line},1 @@`,
      ...old.map((l) => `-${l}`),
      `+${replacement}`,
    ].join('\n'),
    placed: true,
  };
}

const CONTEXT_BEFORE = 3;
const CONTEXT_AFTER = 2;

/**
 * A diff that adds one line at the end of the list under `heading` (for example
 * "## Never"). With the file's text the hunk has real line numbers and the lines
 * around it; without the text, or without the heading, it names the section and the
 * reader places the line. `placed` says which.
 */
export function addLineDiff({ path, text, heading, line }) {
  const head = [`--- a/${path}`, `+++ b/${path}`];
  const lines = typeof text === 'string' ? toLines(text) : null;
  const at = lines ? lines.findIndex((l) => l.trim() === heading) : -1;
  if (at < 0) {
    const why = lines
      ? `no "${heading}" section found, add this at the end of the file`
      : `file not read, add this under "${heading}"`;
    return {
      diff: [...head, `@@ ${why} @@`, `+${line}`].join('\n'),
      placed: false,
    };
  }
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i += 1) {
    if (/^#{1,6}\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  let last = end - 1;
  while (last > at && lines[last].trim() === '') last -= 1;
  const from = Math.max(0, last - CONTEXT_BEFORE + 1);
  const to = Math.min(lines.length, last + 1 + CONTEXT_AFTER);
  const before = lines.slice(from, last + 1);
  const after = lines.slice(last + 1, to);
  const oldLength = before.length + after.length;
  const hunk = [
    `@@ -${from + 1},${oldLength} +${from + 1},${oldLength + 1} @@`,
    ...before.map((l) => ` ${l}`),
    `+${line}`,
    ...after.map((l) => ` ${l}`),
  ];
  return { diff: [...head, ...hunk].join('\n'), placed: true };
}
