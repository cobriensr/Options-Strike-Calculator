/**
 * The database host of DATABASE_URL, for the first line a script prints, and
 * the one test of whether a raw DATABASE_URL parses as it reads.
 *
 * That line comes before any query has run, so the host is read off the raw
 * URL, and a parse of a raw URL is not proof. An `@` inside the password, or a
 * `/`, `?` or `#` after it, can end the parsed userinfo early, so that the user
 * or part of the password lands where the host should be:
 * `postgres://owner:12/34@host/db` parses with the host `owner`, and
 * `postgres://owner:p@ss/34@host/db` with the host `ss`. A database driver
 * that takes such a URL would connect to that host and send the whole
 * connection string to it.
 *
 * So the parsed host is trusted only when it is exactly what follows the last
 * `@` in the raw string (or follows the scheme's `//`, when there is no `@`).
 * That is true of every URL whose userinfo parsed as written, including a
 * password with an `@` in it or a percent-encoded one. Anything else, and a URL
 * that does not parse or has no host, is not readable. The rule can refuse a URL
 * that is fine (an `@` in a query parameter after the host); a refused banner
 * costs nothing, and a leaked password does. No case folding: the host is
 * compared as the parser gave it.
 *
 * The parser also drops a tab, CR and LF inside a string without a word, so a
 * string that holds one parses as something it is not (a password with a line
 * break in it reads as one without). A tab, CR, LF or NUL anywhere but the two
 * ends is not readable either. A tab, LF, CR or space AT the ends is: a trailing
 * newline is what `echo "$URL" | vercel env add` leaves.
 *
 * `readableUrl` is that test. `databaseOf` (below) takes it and keeps one check
 * of its own (an `@` with no user and no password parsed), so
 * `databaseOf` refuses everything `dbHost` refuses, and `postgres://@host/db`
 * besides: the host for `dbHost`, the sentinel for `databaseOf`, which is the
 * safe way round. This file imports one pure helper (`trimUrlEnds`), `resolve`
 * from `node:path` and no database client, so a script and its CLI test can
 * take it without one.
 *
 * The repair tools' two refusals, `requireSameDatabase` (a plan or backup file
 * written for another database) and `requireUsableDatabase` (no usable
 * DATABASE_URL), are at the end, beside the `databaseOf` they wrap.
 */

import { resolve } from 'node:path';

import { trimUrlEnds } from '../../api/_lib/url-ends.js';

/**
 * What `dbHost` returns for a URL it will not read a host from. A script that
 * records or compares the host must treat it as matching nothing, itself
 * included: two unreadable URLs are not the same database.
 */
export const DB_HOST_UNREADABLE = '(DATABASE_URL not readable)';

/**
 * The parsed URL, when its host is what the raw string says it is; null for a
 * URL that is missing, does not parse, has no host, holds a tab, CR, LF or NUL
 * away from its two ends, or parses so that its host is not what follows the
 * last `@`.
 */
export function readableUrl(databaseUrl: string | undefined): URL | null {
  const raw = databaseUrl ?? '';
  if (/[\t\r\n\0]/.test(trimUrlEnds(raw))) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.hostname === '') return null;
    const lastAt = raw.lastIndexOf('@');
    const rest =
      lastAt === -1 ? raw.slice(raw.indexOf('//') + 2) : raw.slice(lastAt + 1);
    return rest.startsWith(parsed.host) ? parsed : null;
  } catch {
    return null;
  }
}

export function dbHost(databaseUrl: string | undefined): string {
  return readableUrl(databaseUrl)?.hostname ?? DB_HOST_UNREADABLE;
}

/** What `databaseOf` returns for a URL that is missing or does not parse. */
export const NO_DATABASE = '(DATABASE_URL missing or not a URL)';

/**
 * The database a URL names, `host/name`, for a file to record and a report to
 * name. A Neon project can hold several databases on one host, so the host
 * alone does not say which one a file was written for.
 *
 * It is read off a parse of the raw URL, and it is `NO_DATABASE` for a URL that
 * is missing, does not parse, holds a tab, CR, LF or NUL away from its ends, or
 * parses so that its host is not what the string says (`readableUrl`, the test
 * `dbHost` shares): `postgres://owner:p@ss/34@h/db` parses with the host `ss`,
 * which a driver would send the whole connection string to. The guard below
 * also takes the form with no user and no password parsed but an `@` in the
 * string, so `databaseOf` refuses everything `dbHost` refuses, and
 * `postgres://@host/db` besides. That screens the shapes known to put the user
 * or part of the password where the host should be, and no more: the path is the
 * database name and is whatever follows the host (`/neondb;password=x`), so this
 * function cannot promise that nothing of the URL is in what it returns.
 *
 * The safety rests on where the value is used. A value derived from the current
 * DATABASE_URL is printed or written only after a query on that URL has
 * succeeded, and before any connection the refusals print only the name a file
 * recorded. `NO_DATABASE` never matches.
 *
 * It lives here, next to `readableUrl`, so the repair tools that name their
 * database in a plan or backup file (the stale opening range, the options
 * volume) share one rule.
 */
export function databaseOf(url: string | undefined): string {
  const parsed = readableUrl(url);
  if (parsed === null) return NO_DATABASE;
  if (parsed.username === '' && parsed.password === '' && url?.includes('@')) {
    return NO_DATABASE;
  }
  return `${parsed.hostname}${parsed.pathname}`;
}

/**
 * Refuse a file written for another database than DATABASE_URL names, before
 * any connection. The message carries the name the file recorded and never the
 * one derived from DATABASE_URL, which no query has confirmed yet. A file that
 * records no usable name, or a DATABASE_URL that gives none, never matches. The
 * file is named by its absolute path.
 */
export function requireSameDatabase(file: string, recorded: string): void {
  const where = resolve(file);
  if (recorded === NO_DATABASE) {
    throw new Error(
      `${where} records no usable database name, so it cannot be matched to DATABASE_URL. Nothing was written.`,
    );
  }
  if (databaseOf(process.env.DATABASE_URL) !== recorded) {
    throw new Error(
      `${where} was written for the database ${recorded}, and DATABASE_URL names a different database or is not a usable URL. Nothing was written.`,
    );
  }
}

/** Refuse a dry run, before `getDb()`, when DATABASE_URL names no usable database. */
export function requireUsableDatabase(): void {
  if (databaseOf(process.env.DATABASE_URL) === NO_DATABASE) {
    throw new Error(
      'DATABASE_URL is missing or is not a usable database URL. Nothing was read or written.',
    );
  }
}
