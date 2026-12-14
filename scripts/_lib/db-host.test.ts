// @vitest-environment node

/**
 * `dbHost` names the database host in the first line a script prints, before
 * any query has run, so it works from the raw DATABASE_URL and must never print
 * the user or any part of the password. A URL with an `@`, or a `/`, `?` or `#`,
 * in the wrong place parses so that the user or part of the password lands in
 * the "host" (`postgres://owner:12/34@host/db` gives the host `owner`), so the
 * parsed host is trusted only when it is exactly what follows the last `@`.
 */

import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  NO_DATABASE,
  dbHost,
  readableUrl,
  requireSameDatabase,
  requireUsableDatabase,
} from './db-host.js';

const UNREADABLE = '(DATABASE_URL not readable)';

describe('dbHost', () => {
  it.each([
    [
      'a Neon URL with query parameters',
      'postgresql://owner:s3cret@ep-plan-123.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require',
      'ep-plan-123.us-east-2.aws.neon.tech',
    ],
    [
      'a port',
      'postgres://owner:pw@ep-plan.neon.tech:5432/neondb',
      'ep-plan.neon.tech',
    ],
    [
      'a mixed-case host, left as it is',
      'postgres://owner:pw@EP-Plan.Neon.Tech/neondb',
      'EP-Plan.Neon.Tech',
    ],
    ['an IPv6 host', 'postgres://owner:pw@[::1]:5432/neondb', '[::1]'],
    [
      'an @ in the password, the host after the last one',
      'postgres://owner:p@ss@ep-plan.neon.tech/neondb',
      'ep-plan.neon.tech',
    ],
    [
      'a percent-encoded password',
      'postgres://owner:p%40ss@ep-plan.neon.tech/neondb',
      'ep-plan.neon.tech',
    ],
    [
      'a user and no password',
      'postgres://owner@ep-plan.neon.tech/neondb',
      'ep-plan.neon.tech',
    ],
    [
      'a password and no user',
      'postgres://:pw@ep-plan.neon.tech/neondb',
      'ep-plan.neon.tech',
    ],
    [
      'no credentials at all',
      'postgres://ep-plan.neon.tech/neondb',
      'ep-plan.neon.tech',
    ],
    [
      'text after the database name (the host is still the host, and only it is printed)',
      'postgres://owner:pw@ep-plan.neon.tech/neondb;password=x',
      'ep-plan.neon.tech',
    ],
  ])('gives the host, and only it, for %s', (_label, url, host) => {
    const result = dbHost(url);

    expect(result).toBe(host);
    expect(result).not.toMatch(/owner|s3cret|pw|p@ss|%40|password/);
  });

  it.each([
    [
      'a slash after a numeric password prefix',
      'postgres://owner:12/34@ep-plan.neon.tech/neondb',
      ['owner', '12', '34'],
    ],
    [
      'an @ in the password, then a slash',
      'postgres://owner:p@ss/34@ep-plan.neon.tech/neondb',
      ['owner', 'ss', '34'],
    ],
    [
      'an @ in the password, then a question mark',
      'postgres://owner:p@ss?34@ep-plan.neon.tech/neondb',
      ['owner', 'ss', '34'],
    ],
    [
      'an @ in the password, then a hash',
      'postgres://owner:p@ss#34@ep-plan.neon.tech/neondb',
      ['owner', 'ss', '34'],
    ],
    [
      'an @ in the user',
      'postgres://ow@ner/34@ep-plan.neon.tech/neondb',
      ['ow', 'ner', '34'],
    ],
    [
      'an @ after the database name',
      'postgres://owner:pw@ep-plan.neon.tech/neondb@x',
      ['owner', 'pw', '@x'],
    ],
    [
      'an @ in a query parameter, which the last-@ rule cannot place',
      'postgres://owner:pw@ep-plan.neon.tech/neondb?options=a@b',
      ['owner', 'pw'],
    ],
    ['no host after the scheme', 'postgres:owner:pw/neondb', ['owner', 'pw']],
    [
      'a host the parser lower-cases, since nothing is case-folded to match it',
      'https://owner:pw@EP-Plan.Neon.Tech/neondb',
      ['owner', 'pw'],
    ],
  ])(
    'gives the placeholder, none of the user or password, for %s',
    (_label, url, tokens) => {
      const result = dbHost(url);

      expect(result).toBe(UNREADABLE);
      for (const token of tokens) expect(result).not.toContain(token);
    },
  );

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['not a URL', 'not a url'],
  ])('gives the placeholder when DATABASE_URL is %s', (_label, url) => {
    expect(dbHost(url)).toBe(UNREADABLE);
  });
});

/**
 * `readableUrl` is the predicate `dbHost` and the stale-range tool's
 * `databaseOf` share: the parsed URL, when its host is what the raw string
 * says it is, else null. `dbHost` and `databaseOf` read the host and the path
 * from what it returns, so `databaseOf` refuses everything `dbHost` refuses.
 * It also keeps one check of its own, an `@` with no user and no password
 * parsed, so `postgres://@ep-plan.neon.tech/neondb` gives `dbHost` the host and
 * `databaseOf` the sentinel: the safe way round.
 */
describe('readableUrl', () => {
  it.each([
    ['one trailing line feed', 'postgres://ep-plan.neon.tech/neondb\n'],
    ['a trailing CR LF', 'postgres://owner:pw@ep-plan.neon.tech/neondb\r\n'],
    [
      'spaces and tabs at both ends',
      ' \tpostgres://owner:pw@ep-plan.neon.tech/neondb\t \n',
    ],
  ])(
    'still reads a URL with %s: a trailing newline is what `vercel env add` leaves',
    (_label, url) => {
      expect(readableUrl(url)?.hostname).toBe('ep-plan.neon.tech');
      expect(dbHost(url)).toBe('ep-plan.neon.tech');
    },
  );

  it.each([
    ['a line feed', 'postgres://owner:s3\ncret@ep-plan.neon.tech/neondb'],
    ['a carriage return', 'postgres://owner:s3\rcret@ep-plan.neon.tech/neondb'],
    ['a tab', 'postgres://owner:s3\tcret@ep-plan.neon.tech/neondb'],
    ['a NUL', 'postgres://owner:s3\0cret@ep-plan.neon.tech/neondb'],
    [
      'a line feed in the host',
      'postgres://owner:pw@ep-plan.neon\n.tech/neondb',
    ],
    [
      'a NUL at the end, which is not trimmed',
      'postgres://ep-plan.neon.tech/neondb\0',
    ],
  ])(
    'gives null, and the placeholder from dbHost, for %s inside: the parser drops it, so what it parsed is not what the string says',
    (_label, url) => {
      expect(readableUrl(url)).toBeNull();
      expect(dbHost(url)).toBe(UNREADABLE);
    },
  );

  it.each([
    [
      'postgresql://owner:s3cret@ep-plan-123.us-east-2.aws.neon.tech/neondb?sslmode=require',
      'ep-plan-123.us-east-2.aws.neon.tech',
      '/neondb',
    ],
    [
      'postgres://owner:p@ss@ep-plan.neon.tech/neondb',
      'ep-plan.neon.tech',
      '/neondb',
    ],
    ['postgres://ep-plan.neon.tech/neondb', 'ep-plan.neon.tech', '/neondb'],
    [
      'postgres://owner:pw@ep-plan.neon.tech/neondb;password=x',
      'ep-plan.neon.tech',
      '/neondb;password=x',
    ],
  ])('gives the parsed URL of %s', (url, hostname, pathname) => {
    const parsed = readableUrl(url);

    expect(parsed?.hostname).toBe(hostname);
    expect(parsed?.pathname).toBe(pathname);
  });

  it.each([
    undefined,
    '',
    'not a url',
    'postgres:owner:pw/neondb',
    'postgres://owner:12/34@ep-plan.neon.tech/neondb',
    'postgres://owner:p@ss/34@ep-plan.neon.tech/neondb',
    'postgres://owner:p@ss?34@ep-plan.neon.tech/neondb',
    'postgres://owner:p@ss#34@ep-plan.neon.tech/neondb',
    'postgres://ow@ner/34@ep-plan.neon.tech/neondb',
    'postgres://owner:pw@ep-plan.neon.tech/neondb@x',
    'https://owner:pw@EP-Plan.Neon.Tech/neondb',
  ])('gives null for %j', (url) => {
    expect(readableUrl(url)).toBeNull();
  });
});

/**
 * The two refusals a repair tool makes before it connects: a file written for
 * another database, and a run with no usable DATABASE_URL. They read
 * `process.env.DATABASE_URL`, so each test sets it and the hooks put it back.
 * Nothing here connects to a database.
 */
describe('the database refusals', () => {
  const URL_OF_THIS = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
  const THIS = 'ep-test.neon.tech/neondb';
  const OTHER = 'ep-other.neon.tech/neondb';
  const FILE = join(tmpdir(), 'plans', 'dry-run-all-x.json');
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.DATABASE_URL;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  const refusal = (run: () => void): string => {
    try {
      run();
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '';
  };

  describe('requireSameDatabase', () => {
    it('passes when the file recorded the database DATABASE_URL names', () => {
      process.env.DATABASE_URL = URL_OF_THIS;

      expect(() => requireSameDatabase(FILE, THIS)).not.toThrow();
    });

    it('refuses a file written for another database, naming the file and the recorded name only', () => {
      process.env.DATABASE_URL = URL_OF_THIS;

      const message = refusal(() => requireSameDatabase(FILE, OTHER));

      expect(message).toBe(
        `${FILE} was written for the database ${OTHER}, and DATABASE_URL names a different database or is not a usable URL. Nothing was written.`,
      );
      expect(message).not.toContain(THIS);
      expect(message).not.toContain('pw-secret');
    });

    it('refuses a file that records no usable name, even when DATABASE_URL gives none either', () => {
      // Two unusable names must not count as a match.
      delete process.env.DATABASE_URL;

      const message = refusal(() => requireSameDatabase(FILE, NO_DATABASE));

      expect(message).toBe(
        `${FILE} records no usable database name, so it cannot be matched to DATABASE_URL. Nothing was written.`,
      );
    });

    it.each([
      ['unset', undefined],
      ['not a URL', 'not a url'],
      [
        'a URL whose host parses as the password',
        'postgres://owner:p@ss/34@h/db',
      ],
    ])('refuses when DATABASE_URL is %s', (_label, url) => {
      if (url === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = url;

      const message = refusal(() => requireSameDatabase(FILE, THIS));

      expect(message).toContain(`was written for the database ${THIS}`);
      expect(message).not.toContain(url ?? 'unset');
    });

    it('names a relative file by its absolute path, the working directory being what the run started in', () => {
      const cwd = join(tmpdir(), 'repair-run');
      vi.spyOn(process, 'cwd').mockReturnValue(cwd);
      process.env.DATABASE_URL = URL_OF_THIS;
      const where = resolve(cwd, 'plans', 'p.json');

      expect(
        refusal(() => requireSameDatabase('plans/p.json', OTHER)),
      ).toContain(`${where} was written for the database ${OTHER}`);
      expect(
        refusal(() => requireSameDatabase('plans/p.json', NO_DATABASE)),
      ).toContain(`${where} records no usable database name`);
    });
  });

  describe('requireUsableDatabase', () => {
    it('passes for a URL that names a database', () => {
      process.env.DATABASE_URL = URL_OF_THIS;

      expect(() => requireUsableDatabase()).not.toThrow();
    });

    it.each([
      ['unset', undefined],
      ['empty', ''],
      ['not a URL', 'not a url'],
      [
        'a URL whose host parses as the password',
        'postgres://owner:p@ss/34@h/db',
      ],
    ])(
      'refuses when DATABASE_URL is %s, saying nothing was read or written',
      (_label, url) => {
        if (url === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = url;

        const message = refusal(() => requireUsableDatabase());

        expect(message).toBe(
          'DATABASE_URL is missing or is not a usable database URL. Nothing was read or written.',
        );
      },
    );
  });
});
