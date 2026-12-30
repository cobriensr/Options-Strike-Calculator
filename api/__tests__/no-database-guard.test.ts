// @vitest-environment node

/**
 * Self-tests for the no-database guard (src/__tests__/db-guard.ts, wired in
 * src/__tests__/setup.ts). Each block is proven by provoking it on purpose.
 * The test that provokes an attempt discards its own entries, because the
 * `afterEach` in setup.ts fails any test that leaves one behind.
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { Client, neon, Pool } from '@neondatabase/serverless';
import { _resetDb, getDb, safeDb } from '../_lib/db.js';
import * as guard from '../../src/__tests__/db-guard.js';

// The real spawnSync, wrapped so that one test can make a nested run stall.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const { BLOCK_MESSAGE, BLOCKED_ENV_NAMES, dbAttempts, trackDbAttempts } = guard;
const DSN = 'postgres://user:hunter2@invalid.invalid/db';

// Created before the first test so the setup.ts afterEach, which runs after
// every test body, is seen calling the check.
const checkSpy = vi.spyOn(guard, 'assertNoDbAttempts');

afterEach(() => {
  vi.unstubAllEnvs();
  _resetDb();
});

afterAll(() => {
  checkSpy.mockRestore();
});

describe('the global @neondatabase/serverless mock', () => {
  it('neon() throws the block message and records the attempt', () => {
    const attempts = trackDbAttempts();
    expect(() => neon(DSN)).toThrow(BLOCK_MESSAGE);
    expect(attempts.made).toEqual(['neon']);
    attempts.discard();
  });

  it.each([
    ['Pool', Pool],
    ['Client', Client],
  ])('new %s() throws the block message and records it', (name, Ctor) => {
    const attempts = trackDbAttempts();
    expect(() => new Ctor({ connectionString: DSN })).toThrow(BLOCK_MESSAGE);
    expect(attempts.made).toEqual([name]);
    attempts.discard();
  });

  it('never echoes the connection string', () => {
    const attempts = trackDbAttempts();
    let message = '';
    try {
      neon(DSN);
    } catch (err) {
      message = (err as Error).message;
    }
    attempts.discard();
    expect(message).toContain(BLOCK_MESSAGE);
    expect(message).not.toContain('hunter2');
  });

  it('blocks the production path: getDb() with a URL set', () => {
    const attempts = trackDbAttempts();
    vi.stubEnv('DATABASE_URL', DSN);
    _resetDb();
    expect(() => getDb()).toThrow(BLOCK_MESSAGE);
    expect(attempts.made).toEqual(['neon']);
    attempts.discard();
  });
});

describe('a swallowed attempt', () => {
  it('is recorded even when safeDb eats the throw, and the check names it', async () => {
    const attempts = trackDbAttempts();
    const result = await safeDb(async () => {
      neon(DSN);
      return 'connected';
    }, 'fell back');
    expect(result).toBe('fell back');
    expect(attempts.made).toEqual(['neon']);

    expect(() => guard.assertNoDbAttempts()).toThrow(
      new RegExp(`${BLOCK_MESSAGE}.*neon`),
    );
    // The check clears the log, so one attempt fails one test only.
    expect(dbAttempts).toEqual([]);
  });

  it('passes when nothing tried', () => {
    expect(() => guard.assertNoDbAttempts()).not.toThrow();
  });
});

describe('the setup.ts afterEach', () => {
  let callsWhenThePreviousTestEnded = 0;

  it('runs the check after a test (part 1: any test, note the count)', () => {
    callsWhenThePreviousTestEnded = checkSpy.mock.calls.length;
  });

  it('ran the check after the previous test (part 2)', () => {
    // Only the hook can have called it between the two bodies.
    expect(checkSpy.mock.calls.length).toBeGreaterThan(
      callsWhenThePreviousTestEnded,
    );
  });
});

describe('trackDbAttempts', () => {
  it('discards only the attempts made after it, not an earlier offender', () => {
    // 'earlier' stands for an attempt a beforeAll swallowed before this test.
    dbAttempts.push('earlier');
    const attempts = trackDbAttempts();
    expect(() => neon(DSN)).toThrow(BLOCK_MESSAGE);
    expect(attempts.made).toEqual(['neon']);

    attempts.discard();

    expect(dbAttempts).toEqual(['earlier']);
    // Remove the sentinel this test pushed, or the afterEach would fail it.
    dbAttempts.splice(0);
  });
});

// The setup.ts afterAll cannot be observed from inside the file it guards: it
// runs after the file's own hooks. So each case runs a one-file Vitest project
// that loads the real setup.ts, under node_modules/.cache so that `vitest` and
// the Neon package resolve. The probe's own afterAll runs first (hooks run in
// stack order) and makes an attempt that a try/catch swallows, the way safeDb
// would. The same runner probes the afterEach for a package first imported
// after vi.resetModules(), which this file cannot do: it has already imported
// every package at the top.
//
// The test limit is the nested run's (120 s), then runProbe's removal retries
// (about 66 s at most), then a margin. spawnSync blocks the worker, so vitest
// checks a test's time only after it returns; a lower limit would hide an EPERM
// that the retries were still riding out.
describe('the setup.ts hooks, run in a one-file project', () => {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  const vitestBin = path.join(
    path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
    'vitest.mjs',
  );

  function runProbe(testSource: string) {
    const cache = path.join(repoRoot, 'node_modules', '.cache');
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(path.join(cache, 'no-db-afterall-'));
    try {
      const setup = path
        .join(repoRoot, 'src', '__tests__', 'setup.ts')
        .split(path.sep)
        .join('/');
      writeFileSync(
        path.join(dir, 'vitest.config.mjs'),
        `export default { test: { globals: true, environment: 'node', ` +
          `include: ['probe.test.ts'], setupFiles: [${JSON.stringify(setup)}] } };
`,
      );
      writeFileSync(path.join(dir, 'probe.test.ts'), testSource);
      // A nested run must not think it is a worker of this one. Nor may it add
      // to a CI runner's job summary: its github-actions reporter would.
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !key.startsWith('VITEST') &&
            key !== 'NODE_OPTIONS' &&
            key !== 'GITHUB_STEP_SUMMARY',
        ),
      );
      // The run's cwd is the repo root, with the project passed by absolute
      // path: a process that outlives spawnSync (a worker, esbuild) would
      // otherwise hold `dir` as its cwd, and Windows refuses to delete it.
      const args = [
        vitestBin,
        'run',
        '--root',
        dir,
        '--config',
        path.join(dir, 'vitest.config.mjs'),
      ];
      const timeout = 120_000;
      const result = spawnSync(process.execPath, args, {
        cwd: repoRoot,
        env,
        encoding: 'utf8',
        timeout,
      });
      // A stalled run comes back as `status: null`, which fails as "expected
      // null to be 0". Name the limit instead, as spawnChild does
      // (scripts/_lib/spawn-timeout.fixtures.mjs).
      const error: NodeJS.ErrnoException | undefined = result.error;
      if (error?.code === 'ETIMEDOUT') {
        const command = `${path.basename(process.execPath)} ${args.join(' ')}`;
        throw new Error(
          `child process timed out after ${timeout / 1000} s: ${command}`,
          { cause: error },
        );
      }
      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
      };
    } finally {
      // Backstop for a process that still has a file open in `dir`: EPERM on
      // Windows, retried with a linear back-off until that process lets go:
      // Node sleeps retryDelay * k before retry k and makes maxRetries + 1
      // sleeps, so 1 s + 2 s + ... + 11 s, about 66 s (measured on Node 24
      // for Windows). A run under full-suite load held the directory for
      // about 41 s (2026-11-19).
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 1000,
      });
    }
  }

  const probe = (body: string) => `
    import { neon } from '@neondatabase/serverless';
    afterAll(() => {
      try {
        ${body}
      } catch {
        // swallowed, as safeDb would
      }
    });
    it('passes on its own', () => {});
  `;

  it('fails the file for an attempt a swallowed afterAll made', () => {
    const { status, output } = runProbe(
      probe("neon('postgres://user:hunter2@invalid.invalid/db');"),
    );
    expect(status, output).not.toBe(0);
    expect(output).toContain(BLOCK_MESSAGE);
    expect(output).toContain('this test tried: neon');
    expect(output).not.toContain('hunter2');
  }, 240_000);

  // The gate-runs ledger counts a time limit by this message's first words
  // (scripts/_lib/gate-time-limits-reporter.mjs).
  it('names the limit when a nested run stalls, not a null status', () => {
    vi.mocked(spawnSync).mockReturnValueOnce({
      pid: 0,
      output: [],
      stdout: '',
      stderr: '',
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('spawnSync node ETIMEDOUT'), {
        code: 'ETIMEDOUT',
      }),
    });

    expect(() => runProbe(probe('void neon;'))).toThrow(
      /^child process timed out after 120 s: node(\.exe)? .*vitest\.mjs run /,
    );
  });

  it('passes the same file when nothing tried, and adds no job summary', () => {
    // As on a CI runner, where Vitest adds its github-actions reporter and
    // that one appends a job summary for every run, pass or fail.
    const dir = mkdtempSync(path.join(tmpdir(), 'no-db-summary-'));
    const summary = path.join(dir, 'summary.md');
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summary);
    try {
      const { status, output } = runProbe(probe('void neon;'));
      expect(status, output).toBe(0);
      expect(existsSync(summary), 'the job summary').toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  // The import after the reset runs the setup.ts mock factory afresh, which
  // imports a new db-guard instance. A swallowed attempt must still land in
  // the log that the afterEach (bound to the first instance) reads.
  const afterReset = (pkg: string, call: string) => `
    it('swallows an attempt made after a module reset', async () => {
      vi.resetModules();
      const mod = await import(${JSON.stringify(pkg)});
      try {
        ${call}
      } catch {
        // swallowed, as a best-effort wrapper would
      }
    });
  `;

  it.each([
    [
      'Neon',
      '@neondatabase/serverless',
      "mod.neon('postgres://user:hunter2@invalid.invalid/db');",
      'neon',
      BLOCK_MESSAGE,
    ],
    [
      'Redis',
      '@upstash/redis',
      "await new mod.Redis({ url: 'https://example.invalid', token: 'hunter2' }).get('k');",
      'redis',
      guard.STORE_BLOCK_MESSAGE,
    ],
    [
      'Blob',
      '@vercel/blob',
      "await mod.list({ prefix: 'ml/' });",
      'blob.list',
      guard.STORE_BLOCK_MESSAGE,
    ],
    [
      'R2',
      '@aws-sdk/client-s3',
      `await new mod.S3Client({ region: 'auto', endpoint: 'https://example.invalid', credentials: { accessKeyId: 'a', secretAccessKey: 'hunter2' } }).send(new mod.HeadObjectCommand({ Bucket: 'b', Key: 'k' }));`,
      's3',
      guard.STORE_BLOCK_MESSAGE,
    ],
  ])(
    'fails the test for a %s attempt made after vi.resetModules()',
    (_name, pkg, call, kind, message) => {
      const { status, output } = runProbe(afterReset(pkg, call));
      expect(status, output).not.toBe(0);
      expect(output).toContain(message);
      expect(output).toContain(`this test tried: ${kind}`);
      expect(output).not.toContain('hunter2');
    },
    240_000,
  );

  it('passes a reset-and-import that makes no call', () => {
    const { status, output } = runProbe(
      afterReset('@neondatabase/serverless', 'void mod;'),
    );
    expect(status, output).toBe(0);
  }, 240_000);
});

describe('the env scrub', () => {
  it('removes every blocked name, whether or not it was set', () => {
    for (const name of BLOCKED_ENV_NAMES) {
      vi.stubEnv(name, 'set-by-the-test');
    }
    guard.scrubDbEnv();
    for (const name of BLOCKED_ENV_NAMES) {
      expect(process.env[name], name).toBeUndefined();
    }
  });

  it('covers the database URLs and the writable stores', () => {
    expect(BLOCKED_ENV_NAMES).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'DATABASE_URL_UNPOOLED',
        'POSTGRES_URL',
        'NEON_DATABASE_URL',
        'KV_REST_API_TOKEN',
        'UPSTASH_REDIS_REST_URL',
        'BLOB_READ_WRITE_TOKEN',
        'R2_SECRET_ACCESS_KEY',
      ]),
    );
  });

  it('ran at setup: a shell that exports the names does not reach tests', () => {
    // Meaningful when the shell exports them, e.g.
    //   DATABASE_URL=x BLOB_READ_WRITE_TOKEN=x npx vitest run <this file>
    // and a clean no-op check otherwise. The mutation check removes the
    // scrubDbEnv() call in setup.ts and reruns with the names exported.
    for (const name of BLOCKED_ENV_NAMES) {
      expect(process.env[name], name).toBeUndefined();
    }
  });
});
