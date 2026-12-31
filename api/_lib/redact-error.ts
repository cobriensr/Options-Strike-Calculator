/**
 * Keeps Upstash request bodies and Schwab tokens out of logs and Sentry.
 *
 * `@upstash/redis` puts the request body in the message of the error it throws
 * on a non-2xx reply, and a token write's body holds both Schwab tokens.
 *
 * Pure, with no imports, so the logger, the Sentry scrubber and any error path
 * can share it. Keep it free of runtime imports: scripts/_lib/schwab-local.mjs
 * imports this file under plain Node, which strips its types but finds no
 * `.ts` source behind an `api/` import's `.js` path.
 */

const FILTERED = '[Filtered]';

/**
 * The value after `accessToken` or `refreshToken`, at any depth of JSON
 * escaping. Group 1 is everything before the value: the run of backslashes
 * before the key's opening quote (group 2) comes again before its closing
 * quote and before the value's opening quote. The value ends at the next quote
 * or backslash, or at the end of a text that was cut off. The lookbehind starts
 * a match only where a run starts, so a long run is scanned once, not once per
 * backslash.
 */
export const TOKEN_VALUE =
  /((?<!\\)(\\*)"(?:accessToken|refreshToken)\2":\2")[^"\\]+/g;

/** The request body in an `UpstashError` message: the marker to the end of its line. */
const COMMAND_BODY = /, command was:[^\n]*/g;

/**
 * The whole message of a redacted `UpstashJSONParseError`. The original quotes
 * the reply it could not parse, which can hold the stored token record.
 */
export const PARSE_BODY_WITHHELD =
  'Upstash response was not valid JSON (body withheld)';

/** Filter the token values alone. Safe on a finished JSON line: it stays valid. */
export function redactTokenValues(text: string): string {
  return text.replace(TOKEN_VALUE, `$1${FILTERED}`);
}

/** Cut the request body, then filter any token value left. */
export function redactErrorText(text: string): string {
  // The second layer holds if a later package version rewords the marker.
  return redactTokenValues(text.replace(COMMAND_BODY, ''));
}

/** One `redactError` call. */
interface Walk {
  /** Errors already copied, so a chain that loops back ends at the copy. */
  copies: Map<Error, Error>;
  /** Whether anything in the whole chain had to be redacted. */
  changed: boolean;
}

/** A string or an `Error` redacted. Anything else as is. */
function redactMember(value: unknown, walk: Walk): unknown {
  if (value instanceof Error) return copyError(value, walk);
  if (typeof value !== 'string') return value;
  const redacted = redactErrorText(value);
  if (redacted !== value) walk.changed = true;
  return redacted;
}

function define(
  target: Error,
  key: string,
  value: unknown,
  enumerable = false,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable,
    writable: true,
    configurable: true,
  });
}

/**
 * The fixed header, then only the original stack's frame lines. The message is
 * skipped first: the quoted reply can span lines, and one can read `  at …`.
 */
function withheldStack({ message, stack = '' }: Error): string {
  const start = stack.indexOf(message);
  const rest = start < 0 ? stack : stack.slice(start + message.length);
  const frames = rest.split('\n').filter((line) => /^\s+at /.test(line));
  return [`UpstashJSONParseError: ${PARSE_BODY_WITHHELD}`, ...frames].join(
    '\n',
  );
}

/** A redacted copy of `err` that keeps its class and fields. */
function copyError(err: Error, walk: Walk): Error {
  const known = walk.copies.get(err);
  if (known) return known;
  // The same prototype keeps `instanceof` and `constructor.name`, which pino
  // logs as the error's `type`.
  const copy = Object.create(Object.getPrototypeOf(err)) as Error;
  walk.copies.set(err, copy);

  // Every field pino logs: it reads with `for…in`, so inherited ones count.
  // Each is read from the original and made the copy's own, because a
  // `DOMException` getter throws on anything but a real one.
  const fields = err as unknown as Record<string, unknown>;
  for (const key in fields) {
    if (key !== 'cause') {
      define(copy, key, redactMember(fields[key], walk), true);
    }
  }
  // An `AggregateError` holds `errors` as a non-enumerable field.
  const { errors } = err as { errors?: unknown };
  if (Array.isArray(errors)) {
    define(
      copy,
      'errors',
      errors.map((entry) => redactMember(entry, walk)),
      Object.prototype.propertyIsEnumerable.call(err, 'errors'),
    );
  }

  if (err.name === 'UpstashJSONParseError') {
    // No cause: a `JSON.parse` message can quote the text it failed on.
    walk.changed = true;
    define(copy, 'message', PARSE_BODY_WITHHELD);
    define(copy, 'stack', withheldStack(err));
    return copy;
  }
  define(copy, 'message', redactMember(err.message, walk));
  // Set explicitly: the copy has no stack, and V8 would not rebuild one.
  define(copy, 'stack', redactMember(err.stack, walk));
  if (err.cause !== undefined) {
    // Enumerable when it was assigned as a field, which pino then logs as one.
    define(
      copy,
      'cause',
      redactMember(err.cause, walk),
      Object.prototype.propertyIsEnumerable.call(err, 'cause'),
    );
  }
  return copy;
}

/**
 * `value`, an `Error` or a string, redacted. In an `Error` that covers the
 * message, the stack, string and `Error` fields, `errors` entries and the cause
 * chain, and nothing else: an object-valued field is not walked. An input that
 * needs no redaction comes back as is, so it is logged exactly as before. So
 * does anything that is neither.
 *
 * A redacted error never holds the original as `cause`: `util.inspect`, and so
 * Node's uncaught-error print, shows a cause in full.
 */
export function redactError(value: unknown): unknown {
  const walk: Walk = { copies: new Map(), changed: false };
  const redacted = redactMember(value, walk);
  return walk.changed ? redacted : value;
}
