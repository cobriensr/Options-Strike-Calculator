// The one writer. Every file the review produces goes through here, so masking
// cannot be skipped by a new file or a new field: text is passed through redact(),
// anything else is treated as a JSON value, masked with maskDeep() (keys included)
// and then stringified. Running redact() over already-serialized JSON would
// mistake a key named "tokens" holding a count for a secret, so JSON never takes
// that route.
//
// A test fails if any other file under lib/, signals/ or run.mjs writes a file.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { maskDeep, redact } from './redact.mjs';

/** The bytes of one output file. */
export function serialize(content) {
  if (typeof content === 'string') return redact(content);
  if (
    content === undefined ||
    typeof content === 'function' ||
    typeof content === 'symbol'
  ) {
    throw new Error('an output file needs text or a JSON value');
  }
  return `${JSON.stringify(maskDeep(content), null, 2)}\n`;
}

/** { name: content } -> { name: final text }. */
export function serializeAll(files) {
  return Object.fromEntries(
    Object.entries(files).map(([name, content]) => [name, serialize(content)]),
  );
}

/** Write { name: content } into `dir` (created if missing). Returns the paths written. */
export function writeOutputs(dir, files) {
  const final = serializeAll(files); // serialise everything first: a bad value writes nothing
  mkdirSync(dir, { recursive: true });
  return Object.entries(final).map(([name, text]) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  });
}
