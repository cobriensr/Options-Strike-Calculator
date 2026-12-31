/**
 * Structured JSON logger for API routes.
 *
 * Uses pino for structured output that Vercel function logs can
 * parse and filter. In local dev, set LOG_LEVEL=debug for verbose output.
 *
 * Request bodies are cut from each top-level value; token values are filtered
 * anywhere in the finished line. A body inside a plain object is not cut.
 * Vercel drains every line to Axiom and Sentry Logs, past `scrubEvent` in
 * `sentry.ts`, so these hooks are the lines' only guard (`redact-error.ts`).
 */

import pino from 'pino';
import { optionalEnv } from './env.js';
import { redactError, redactTokenValues } from './redact-error.js';

/** Logged in place of a value that cannot be redacted. The raw one never is. */
const REDACTION_FAILED = '[redaction failed]';

/** `redactError`, which a hook must not let throw. */
function redactArg(value: unknown): unknown {
  try {
    return redactError(value);
  } catch {
    return REDACTION_FAILED;
  }
}

/**
 * Each top-level value of a merge object, redacted. When none changed the
 * object itself comes back, so its line is what it would have been.
 */
function redactFields(fields: object): object {
  let changed = false;
  const safe: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) {
    let raw: unknown;
    try {
      raw = (fields as Record<string, unknown>)[key];
      safe[key] = redactError(raw);
    } catch {
      safe[key] = REDACTION_FAILED;
    }
    changed ||= safe[key] !== raw;
  }
  return changed ? safe : fields;
}

/** The first argument of a log call: an error, a merge object or the message. */
function redactFirst(first: unknown): unknown {
  // pino logs a bare error as `{ err }`. Wrapping it here changes no line, and
  // puts a placeholder under `err` instead of in the message's place.
  const merge = first instanceof Error ? { err: first } : first;
  return typeof merge === 'object' && merge !== null
    ? redactFields(merge)
    : redactArg(merge);
}

const logger = pino({
  level: optionalEnv('LOG_LEVEL') ?? 'info',
  // Vercel captures stdout as structured logs — no transport needed
  formatters: {
    level: (label) => ({ level: label }),
  },
  // Omit hostname/pid in serverless (not meaningful)
  base: null,
  hooks: {
    // Runs before pino reads the arguments, so it also covers the `msg` pino
    // copies from `err.message` when a call passes no message.
    logMethod(args, method) {
      const [first, ...rest] = args as unknown[];
      method.apply(this, [
        redactFirst(first),
        ...rest.map(redactArg),
      ] as Parameters<typeof method>);
    },
    // The last guard, for what the arguments hide, such as a string nested in
    // a logged object. Token values only: cutting a request body to the end of
    // a line would break its JSON.
    streamWrite: redactTokenValues,
  },
});

export default logger;
