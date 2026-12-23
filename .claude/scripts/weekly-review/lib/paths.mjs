// Path guard: the review reads ~/.claude/projects and must never write there.

import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** The real path of `p`, resolving links for the part that exists and keeping the rest as written. */
function realish(p) {
  const abs = resolve(p);
  const tail = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) return abs;
    tail.unshift(cur.slice(up.length).replace(/^[\\/]+/, ''));
    cur = up;
  }
  return join(realpathSync(cur), ...tail);
}

export function isInside(child, parent) {
  const rel = relative(realish(parent), realish(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Throws if `out` is, or is under, any of `roots` (compared after resolving links). */
export function assertNotUnder(out, roots) {
  for (const root of roots) {
    if (isInside(out, root))
      throw new Error(
        `refusing to write the report under ${root}: that folder holds the transcripts and is read-only to the review`,
      );
  }
}
