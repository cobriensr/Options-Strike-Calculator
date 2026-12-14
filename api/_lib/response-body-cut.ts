/**
 * The vendor-neutral half of retrying a response body that was cut off
 * mid-stream: the predicate over undici's rejection (`isBodyCutOff`) and the
 * base class the retry check matches (`ResponseBodyCutError`). Two vendors
 * extend it: `UwBodyReadError` (`uw-fetch.ts`, `readUwBody`) and
 * `GexbotBodyReadError` (`gexbot-client.ts`, `gexbotFetch`); `withRetry`
 * (`uw-fetch.ts`, `classifyRetryDelay`) retries on it. A third consumer uses
 * the predicate alone: `isSocketTerminatedError` (`anthropic-call.ts`) tests
 * the `cause` of an SDK `APIConnectionError` with it.
 *
 * A leaf module with no imports: `gexbot-client.ts` extends the class at module
 * load, and importing it from `uw-fetch.ts` would also load `uw-rate-limit.ts`
 * and `uw-concurrency.ts` (and through them `redis.ts`, which builds two Upstash
 * clients on import), `logger.ts` and `sentry.ts`. That would make the GEXBot
 * client depend on the UW module, and a test that factory-mocks `uw-fetch.js`
 * would break the class the GEXBot client extends.
 */

/**
 * Whether `err` is undici's rejection of a response-body read when the
 * connection is lost while the body streams: a `TypeError` whose message is
 * exactly `terminated` (cause `read ECONNRESET`, or a `SocketError`
 * `UND_ERR_SOCKET`). Any other rejection, such as a `SyntaxError` from
 * malformed JSON or the timeout `DOMException`, is not it.
 *
 * Use it only where repeating the request is safe. Around a read of an
 * idempotent GET's body, convert a match to a `ResponseBodyCutError`: a bare
 * `terminated` is not retryable in general (see `classifyRetryDelay`).
 * `readUwBody` and `gexbotFetch` do this. `isSocketTerminatedError`
 * (`anthropic-call.ts`) is the one other consumer: it checks the `cause` of an
 * SDK `APIConnectionError` and retries a cut streamed generation once. That is
 * safe because a generation writes nothing.
 */
export function isBodyCutOff(err: unknown): err is TypeError {
  return err instanceof TypeError && err.message === 'terminated';
}

/**
 * The body of an idempotent GET was cut off mid-stream: the peer reset the
 * connection after the headers went out, and the body read rejected with
 * `TypeError: terminated` (`isBodyCutOff`). The same reset during connect
 * reads `fetch failed`, which `classifyRetryDelay` retries by message;
 * `terminated` carries no such token, so `classifyRetryDelay` retries this
 * class instead. Its subclasses are `UwBodyReadError` (`readUwBody`) and
 * `GexbotBodyReadError` (`gexbotFetch`). Each is thrown only for a read that
 * is safe to repeat, which is why the check is a class and not a message.
 *
 * `cause` is the original `TypeError`, so Sentry keeps the socket error behind
 * it. `name` stays `Error`: V8 leaves a subclass constructor's frame off the
 * stack by itself.
 */
export abstract class ResponseBodyCutError extends Error {
  constructor(message: string, cause: TypeError) {
    super(message, { cause });
  }
}
