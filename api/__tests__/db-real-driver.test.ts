// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// db.test.ts replaces the driver with a mock, so what it checks is what its
// mock was told to do. Since @neondatabase/serverless 1.2.x (installed 1.2.2)
// `neon()` no longer rejects a malformed URL: the first query does, and every
// mocked test stayed green while getDb lost its redaction. This file runs the
// real package, so it is the canary for the check in getDb: that check copies
// what the driver's first query does with the URL (`hi()` in the package's
// index.mjs). Each row is one fixed string, run through getDb and through the
// real driver, and pins what the two do with it:
//   - a URL getDb refuses is one the driver's first query rejects with a
//     message that holds the URL's secret, so the driver would leak it;
//   - a URL getDb lets through is one the driver sends, except the
//     slice-offset row, which the driver's second check refuses without naming
//     the URL.
// A driver upgrade that changes `hi()` fails the row of any of these strings
// it changes the outcome for, and no other string is covered.
// Nothing is sent: `fetchFunction` below throws before a request is made, and
// the suite's network block refuses a connection to any other host.
vi.mock('@neondatabase/serverless', () =>
  vi.importActual('@neondatabase/serverless'),
);
vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { neon, neonConfig } from '@neondatabase/serverless';
import { _resetDb, getDb, isRetryableDbError } from '../_lib/db.js';

const URL_REJECTED = 'DATABASE_URL is not a URL the database driver accepts';
const STOPPED = 'stopped before sending';
// What the driver's second check throws for a URL it cannot read back: it
// names no part of the URL.
const DRIVER_SCHEME_REFUSAL =
  'Wrong URL scheme or missing user, host or database in connection parameters';
const VALID =
  'postgresql://owner:s3cret@ep-plan.neon.tech/neondb?sslmode=require';

// The driver calls it as (endpoint, init); init holds the request's headers.
const stopBeforeSend = vi.fn<
  (endpoint: string, init: { headers: Record<string, string> }) => never
>(() => {
  throw new Error(STOPPED);
});

/** What `run` throws or rejects with. Fails the test if it does neither. */
async function failureOf(run: () => unknown): Promise<Error> {
  try {
    await run();
  } catch (err) {
    return err as Error;
  }
  throw new Error('it neither threw nor rejected');
}

/**
 * What a caller sees when it gets a client and runs one query: getDb's own
 * throw, or the first query's.
 */
function failureOfFirstQuery(): Promise<Error> {
  return failureOf(() => getDb()`SELECT 1`);
}

/** What the real driver does with `url` when it runs its first query. */
function driverFailureOfFirstQuery(url: string): Promise<Error> {
  return failureOf(() => neon(url)`SELECT 1`);
}

describe('getDb with the real driver', () => {
  beforeEach(() => {
    stopBeforeSend.mockClear();
    neonConfig.fetchFunction = stopBeforeSend;
    _resetDb();
  });

  afterEach(() => {
    neonConfig.fetchFunction = undefined;
    vi.unstubAllEnvs();
    _resetDb();
  });

  // The driver parses the URL when it runs the first query, and its error
  // message holds the whole string, password included. A caller prints or
  // reports what getDb throws, so a fixed message has to replace it. Each of
  // these is a URL the driver cannot parse, so it leaks: the row runs the
  // driver on the same string and needs its first query to reject with a
  // message that holds the row's secret. If a driver upgrade starts accepting
  // one of these URLs, that row fails, and getDb is refusing a URL the driver
  // would send.
  it.each([
    [
      'a backslash in the password',
      String.raw`postgres://owner:s3\cret@ep-plan.neon.tech/neondb`,
      String.raw`s3\cret`,
    ],
    [
      'a port that is not a number',
      'postgres://owner:s3cret@ep-plan:x/neondb',
      's3cret',
    ],
    [
      'no scheme: a path that reads like a socket address',
      '/owner:s3cret@ep-plan.neon.tech/neondb',
      's3cret',
    ],
    [
      'a backslash in the password and a space in the query, which the encoding of the whole string hides',
      String.raw`postgres://owner:s3\cret@ep-plan.neon.tech/neondb?a=b c`,
      String.raw`s3\cret`,
    ],
    ['a space before the scheme', ` ${VALID}`, 's3cret'],
  ])(
    'throws the fixed message, with no cause, for %s, where the driver would leak the secret',
    async (_label, url, secret) => {
      vi.stubEnv('DATABASE_URL', url);

      const failure = await failureOfFirstQuery();

      expect(failure.message).toBe(URL_REJECTED);
      expect('cause' in failure).toBe(false);
      for (const part of ['owner', 's3', 'cret', 'ep-plan']) {
        expect(failure.message).not.toContain(part);
      }

      const driverFailure = await driverFailureOfFirstQuery(url);

      expect(driverFailure.message).toContain(secret);
      expect(stopBeforeSend).not.toHaveBeenCalled();
    },
  );

  // `new URL` trims whitespace at both ends, but getDb and the driver both cut
  // the untrimmed string at the protocol's length. Two or more leading
  // whitespace characters leave a tail that parses behind `http:`
  // (` \tpostgresql://...` leaves `l://...`), so the string passes getDb's
  // check, as it passes the driver's first. The driver's second check, on the
  // URL it rebuilt, then refuses it with a message that names no part of the
  // URL, and it does not leak. This row pins that outcome, so a change in
  // either parse on its own shows here.
  it('lets a URL with two leading whitespace characters through getDb, and the driver refuses it without naming the URL', async () => {
    vi.stubEnv('DATABASE_URL', ` \t${VALID}\t \n`);

    const sql = getDb();
    expect(sql).toBeTypeOf('function');
    const failure = await failureOf(() => sql`SELECT 1`);

    expect(failure.message).toBe(DRIVER_SCHEME_REFUSAL);
    for (const part of ['owner', 's3cret', 'ep-plan']) {
      expect(failure.message).not.toContain(part);
    }
    expect(stopBeforeSend).not.toHaveBeenCalled();
  });

  // `echo "$URL" | vercel env add` leaves a newline after the value. The
  // driver drops it when it parses the URL, so such a URL works and getDb must
  // not refuse it. The last two rows are URLs the driver sends although the
  // parser it uses for a Pool or Client refuses them (the fs call its
  // `sslrootcert` option needs does not exist in the driver's build, and
  // `%zz` is not valid percent-encoding): getDb must follow the first query,
  // not that parser.
  it.each([
    ['no line break', VALID],
    ['one trailing line feed', `${VALID}\n`],
    ['a trailing CR LF', `${VALID}\r\n`],
    [
      'sslmode=verify-full and sslrootcert=system',
      'postgresql://owner:s3cret@ep-plan.neon.tech/neondb?sslmode=verify-full&sslrootcert=system',
    ],
    [
      'a database name that is not valid percent-encoding',
      'postgresql://owner:s3cret@ep-plan.neon.tech/neondb%zz?sslmode=require',
    ],
  ])(
    'accepts a valid URL with %s: the first query reaches fetch',
    async (_label, url) => {
      vi.stubEnv('DATABASE_URL', url);

      await expect(getDb()`SELECT 1`).rejects.toThrow(STOPPED);

      expect(stopBeforeSend).toHaveBeenCalledTimes(1);
      const { headers } = stopBeforeSend.mock.calls[0]![1];
      expect(headers['Neon-Connection-String']).not.toMatch(/[\r\n]/);
    },
  );
});

// `writeNetFlowRepair` (api/_lib/net-flow-repair-store.ts) bounds its one
// statement with `sql.query(text, params, { fetchOptions: { signal } })`: an
// `AbortSignal.timeout(60_000)`. Its own test sees only the call. This one runs
// the real driver, so it is the canary if an upgrade stops merging
// `fetchOptions` into the request: the write would then have no timeout, and
// nothing else would say so. Nothing is sent: `fetchFunction` stands in for
// `fetch` and rejects when the signal aborts, as `fetch` does.
describe('a signal in the fetchOptions of a query, with the real driver', () => {
  afterEach(() => {
    neonConfig.fetchFunction = undefined;
  });

  it('reaches the request, and aborting it rejects the query', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    let reached: () => void = () => undefined;
    const fetchCalled = new Promise<void>((resolve) => {
      reached = resolve;
    });
    neonConfig.fetchFunction = (
      _endpoint: string,
      init: { signal?: AbortSignal },
    ) =>
      new Promise((_resolve, reject) => {
        seen.push(init.signal);
        init.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason),
          { once: true },
        );
        reached();
      });
    const controller = new AbortController();

    const pending = failureOf(() =>
      neon(VALID).query('SELECT 1', [], {
        fetchOptions: { signal: controller.signal },
      }),
    );
    await fetchCalled;
    // Checked before the abort: a driver that dropped the signal would leave
    // the query pending for good.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(controller.signal);
    controller.abort(new Error('timed out by the test'));
    const failure = await pending;

    // The driver rethrows a rejected fetch as its own error, not a
    // TransientDbError, so no retry wrapper would treat it as a Neon blip.
    expect(failure.message).toMatch(
      /^Error connecting to database: .*timed out by the test/,
    );
  });

  // The write's own abort is `AbortSignal.timeout(60_000)`, whose reason is a
  // `TimeoutError`, not an error a test makes up. The repair cron sorts a
  // rejected write with `isRetryableDbError`: retryable is `write_uncertain`
  // (the save may have landed, so the run stops its later checks), anything
  // else is `failed` (the run goes on). So the real abort must stay retryable
  // through the driver's own message wrapping, and a hand-made reason like the
  // one above would not show it (it says "timed out", which the pattern does
  // not match). A short timeout stands in for the 60 s one: the reason is the
  // same.
  it('a timeout abort rejects the query with an error isRetryableDbError accepts', async () => {
    neonConfig.fetchFunction = (
      _endpoint: string,
      init: { signal?: AbortSignal },
    ) =>
      new Promise((_resolve, reject) => {
        const { signal } = init;
        if (signal?.aborted === true) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });

    const failure = await failureOf(() =>
      neon(VALID).query('SELECT 1', [], {
        fetchOptions: { signal: AbortSignal.timeout(10) },
      }),
    );

    expect(failure.message).toMatch(
      /^Error connecting to database: TimeoutError: /,
    );
    expect(isRetryableDbError(failure)).toBe(true);
  });
});
