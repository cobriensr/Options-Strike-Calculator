/**
 * The module mocks of futures-derived-recompute-pglite.part1..part6.test.ts, as
 * functions of the `hooks` object each part keeps in its own `vi.hoisted`.
 *
 * It holds no `vi.mock` call (those are hoisted per test file, so each part
 * keeps its own block of six) and imports nothing a part mocks: only
 * `vitest`, `@neondatabase/serverless` and types. That is why a `vi.mock`
 * factory, or the `vi.hoisted` that creates the hooks, can `await import()` it.
 * The fixtures sit in futures-derived-recompute.fixtures.ts instead: `reset()`
 * reaches computeSnapshot, which imports db.js, so a db.js factory that loaded
 * the fixtures would re-enter its own pending mock.
 *
 * getDb() emulates production: a plain query runs in a read-only transaction
 * (what readOnlyFetch makes of it), a transaction honours `readOnly`, and every
 * write is counted.
 */

import type { PGlite } from '@electric-sql/pglite';
import { neonConfig } from '@neondatabase/serverless';
import { vi } from 'vitest';

import type { PgliteQuery } from '../../api/__tests__/pglite-migrations';

/** What a test drives the mocks with. A part creates its own through `vi.hoisted`. */
export function createHooks() {
  return {
    pg: null as PGlite | null,
    calls: [] as {
      readOnly: boolean;
      texts: string[];
      /** neonConfig.fetchFunction when the transaction was issued. */
      fetchFn: unknown;
    }[],
    /** neonConfig.fetchFunction at each plain query. */
    plainFetch: [] as unknown[],
    beforeWrite: null as null | ((texts: string[]) => Promise<void> | void),
    /** The nth (1-based) write transaction rejects with this error. */
    failWriteAt: null as null | { nth: number; error: Error },
    /** Every read-only transaction rejects with this error. */
    failRead: null as null | Error,
    /** Write transactions resolve with no rows and run nothing. */
    dropWrites: false,
    /** A plain query runs read-only, as readOnlyFetch makes it; false models a session that can write. */
    plainReadOnly: true,
    writes: 0,
    /** The trade date the mocked cronGuard hands the pre-market cron. */
    cronToday: '2026-05-28',
    /** The tool's backup file keeps only its first line, as a short disk write would. */
    shortBackup: false,
    /** The write batch sizes (see futures-derived-batch.ts): a test shrinks them so a small step takes several transactions. */
    writeChunk: 500,
    chunksPerTransaction: 10,
  };
}

export type Hooks = ReturnType<typeof createHooks>;

// The batch sizes are the module's own constants; a test makes them small through
// the hooks, so a step of a few rows takes several write transactions.
export function batchMock(hooks: Hooks) {
  return {
    get WRITE_CHUNK() {
      return hooks.writeChunk;
    },
    get CHUNKS_PER_TRANSACTION() {
      return hooks.chunksPerTransaction;
    },
  };
}

// Only the tool's own backup-<stamp>.jsonl write is cut short.
export function fsMock(hooks: Hooks, actual: typeof import('node:fs')) {
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const [path, data, ...rest] = args;
      if (hooks.shortBackup && String(path).includes('backup-')) {
        return actual.writeFileSync(
          path,
          `${String(data).split('\n')[0]}\n`,
          ...rest,
        );
      }
      return actual.writeFileSync(path, data, ...rest);
    },
  };
}

export function dbMock(
  hooks: Hooks,
  actual: typeof import('../../api/_lib/db.js'),
) {
  return {
    ...actual,
    getDb: () => {
      const pg = hooks.pg;
      if (!pg) throw new Error('pglite not started');
      // A plain query is a read-only transaction, as readOnlyFetch makes it.
      const tag = (
        strings: TemplateStringsArray,
        ...params: unknown[]
      ): PgliteQuery => {
        const text = strings.reduce((acc, part, i) => `${acc}$${i}${part}`);
        return {
          text,
          params,
          then: (onFulfilled, onRejected) => {
            hooks.plainFetch.push(neonConfig.fetchFunction);
            return pg
              .transaction(async (tx) => {
                if (hooks.plainReadOnly) {
                  await tx.query('SET TRANSACTION READ ONLY');
                }
                return (await tx.query(text, params)).rows;
              })
              .then(onFulfilled, onRejected);
          },
        };
      };
      return Object.assign(tag, {
        transaction: async (
          queries: PgliteQuery[],
          opts?: { readOnly?: boolean },
        ) => {
          const readOnly = opts?.readOnly === true;
          hooks.calls.push({
            readOnly,
            texts: queries.map((q) => q.text),
            fetchFn: neonConfig.fetchFunction,
          });
          if (readOnly && hooks.failRead) throw hooks.failRead;
          if (!readOnly) {
            hooks.writes += 1;
            await hooks.beforeWrite?.(queries.map((q) => q.text));
            if (hooks.failWriteAt?.nth === hooks.writes)
              throw hooks.failWriteAt.error;
            if (hooks.dropWrites) return queries.map(() => []);
          }
          return pg.transaction(async (tx) => {
            if (readOnly) await tx.query('SET TRANSACTION READ ONLY');
            const results: unknown[][] = [];
            for (const q of queries) {
              results.push((await tx.query(q.text, q.params)).rows);
            }
            return results;
          });
        },
      });
    },
  };
}

// The pre-market cron, run for the identity test: only the guard that supplies
// `today` and the reporting are replaced.
export function apiHelpersMock(
  hooks: Hooks,
  actual: typeof import('../../api/_lib/api-helpers.js'),
) {
  return {
    ...actual,
    cronGuard: () => ({ today: hooks.cronToday, apiKey: '' }),
  };
}

export function axiomMock() {
  return { reportCronRun: vi.fn() };
}

export function loggerMock() {
  return {
    default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}
